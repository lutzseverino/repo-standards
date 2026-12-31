import assert from "node:assert/strict";
import fs, {
  Dir,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { directoryFixture, sourceFixture } from "./installed-cli.ts";
import { commit } from "./remote-fixture.ts";

const observerPath = "../dist/scope-observation.js";
const { observeScope } = (await import(
  observerPath
)) as typeof import("../src/scope-observation.ts");

function project(t: TestContext) {
  const fixture = sourceFixture("", {});
  t.after(() => fixture.close());
  return fixture.root;
}

function evidenceTree(root: string) {
  const evidence = ".github/pr-evidence";
  mkdirSync(join(root, evidence), { recursive: true });
  for (let index = 0; index < 17; index++) {
    const path = join(
      root,
      evidence,
      `${index.toString().padStart(2, "0")}.log`,
    );
    writeFileSync(path, "");
    truncateSync(path, 7 * 1024 * 1024);
  }
  return `${evidence}/16.log`;
}

test("observation binds the whole tracked tree past 64 MiB", (t) => {
  const root = project(t);
  const last = evidenceTree(root);
  commit(root);

  const first = observeScope(root);
  assert.equal(first.limits.totalBytes, 167_772_160_000);
  assert.deepEqual(
    observeScope(root, [], { execution: true }).files,
    first.files,
  );
  assert.equal(Object.keys(first.files).length, 18);
  writeFileSync(join(root, last), "changed");
  const second = observeScope(root);
  assert.notDeepEqual(second.files[last], first.files[last]);
});

function resourceFailure(
  phase: string,
  reason: string,
  counts?: [number, number],
) {
  return (error: unknown) => {
    const failure = error as {
      code: string;
      message: string;
      details: {
        phase: string;
        reason: string;
        entries: number;
        bytes: number;
      };
    };
    assert.equal(failure.code, "OBSERVATION_LIMIT", failure.message);
    assert.equal(failure.details.phase, phase);
    assert.equal(failure.details.reason, reason);
    assert.ok(failure.details.entries >= 0);
    assert.ok(failure.details.bytes >= 0);
    if (counts)
      assert.deepEqual(
        [failure.details.entries, failure.details.bytes],
        counts,
      );
    return true;
  };
}

test("directory-only observation checks its deadline during traversal and before success", (t) => {
  const root = project(t);
  mkdirSync(join(root, "docs/empty"), { recursive: true });
  let calls = 0;
  let expireAt = Infinity;
  const now = () => (++calls >= expireAt ? 30_000 : 0);
  const first = observeScope(root, [], { now: () => 10_000 });
  assert.ok(first.inventories["docs/empty"]);
  // Count a repeated observation, which takes the same steps as the next one.
  assert.deepEqual(observeScope(root, [], { now }), first);

  expireAt = calls;
  calls = 0;
  assert.throws(
    () => observeScope(root, [], { now }),
    resourceFailure("Discovery observation", "TIMEOUT"),
  );

  const read = Object.getOwnPropertyDescriptor(Dir.prototype, "readSync")!
    .value as Dir["readSync"];
  let expired = false;
  t.mock.method(Dir.prototype, "readSync", function (this: Dir) {
    const entry = read.call(this);
    if (entry?.name === "empty") expired = true;
    return entry;
  });
  assert.throws(
    () => observeScope(root, [], { now: () => (expired ? 30_000 : 0) }),
    resourceFailure("Discovery observation", "TIMEOUT"),
  );
});

const draftPath = "../dist/discovery-script.js";
const { draftScope } = (await import(
  draftPath
)) as typeof import("../src/discovery-script.ts");
type CopyOptions = Parameters<typeof draftScope>[0];
type CopyHost = NonNullable<CopyOptions["copyHost"]>;
type Filesystem = ReturnType<CopyHost["filesystem"]>;

const MiB = 1024 * 1024;
const disk = {
  type: 0xef53n,
  bsize: 4096n,
  blocks: 1_000_000n,
  bavail: 500_000n,
  files: 100_000n,
  ffree: 50_000n,
};
const btrfs = { ...disk, type: 0x9123683en };
const unreportedInodes = { files: 0n, ffree: 0n };
const diskWithoutInodeCounts = () => ({ ...btrfs, ...unreportedInodes });
const expectedDraft = {
  id: "docs",
  coverage: "Looked at the observed project.",
  candidates: [],
  unresolved: [],
  noScope: true,
};

function discovery(t: TestContext, root: string, script = "") {
  const source = directoryFixture("discovery-resource-script-");
  t.after(() => source.close());
  writeFileSync(
    join(source.root, "draft.mjs"),
    `import assert from "node:assert/strict";
     import { readFileSync, statSync } from "node:fs";
     ${script}
     console.log(JSON.stringify({format:"repo-standards/scope/v2", declarations:[${JSON.stringify(expectedDraft)}]}));`,
  );
  const observation = observeScope(root);
  let currentScratch: string | undefined;
  let samples = 0;
  function run(
    filesystem: (sample: number, path: string) => Filesystem = () => disk,
    options: {
      now?: () => number;
      hostMemory?: number;
      processMemory?: number;
    } = {},
  ) {
    currentScratch = undefined;
    samples = 0;
    return draftScope({
      root,
      observation,
      sourceRoot: source.root,
      declaration: "docs",
      optional: true,
      script: {
        run: {
          executable: process.execPath,
          script: "draft.mjs",
          resources: [],
          arguments: [],
        },
        prerequisite: { "version-arguments": ["--version"], version: ">=24" },
        "timeout-seconds": 10,
      },
      selection: {
        cli: { package: "@lutzseverino/repo-standards", version: "13.0.0" },
        standards: {
          repository: "https://github.com/alice/standards",
          version: "v1.0.0",
          commit: "a".repeat(40),
        },
        profile: "work",
        platform: "github",
        checks: "runner",
      },
      ...(options.now === undefined ? {} : { now: options.now }),
      copyHost: {
        platform: "linux",
        filesystem: (path) => {
          currentScratch = path;
          return filesystem(++samples, path);
        },
        hostMemory: () => options.hostMemory ?? 1024 * MiB,
        processMemory: () => options.processMemory ?? 1024 * MiB,
      },
    });
  }
  return {
    run,
    samples: () => samples,
    scratch: () => currentScratch,
    removed() {
      assert.ok(currentScratch);
      assert.equal(existsSync(currentScratch), false);
    },
  };
}

test("copy preflight accounts for destination rounding, every entry and both reserves", async (t) => {
  const root = project(t);
  mkdirSync(join(root, "docs/empty"), { recursive: true });
  writeFileSync(join(root, "docs/data"), Buffer.alloc(4097));
  const copy = discovery(
    t,
    root,
    'assert.equal(statSync("docs/data").size, 4097);',
  );
  for (const [bsize, allocation] of [
    [1024n, 28_672n],
    [8192n, 49_152n],
  ] as const) {
    const exact = {
      ...disk,
      bsize,
      bavail: (256n * BigInt(MiB) + allocation) / bsize,
      ffree: 1029n,
    };
    assert.deepEqual(await copy.run(() => exact), expectedDraft);
    assert.equal(copy.samples(), 4);
    copy.removed();
    await assert.rejects(
      copy.run(() => ({ ...exact, bavail: exact.bavail - 1n })),
      resourceFailure("Discovery copy", "SCRATCH_BYTES", [5, 4097]),
    );
    copy.removed();
    await assert.rejects(
      copy.run(() => ({
        ...exact,
        ...unreportedInodes,
        bavail: exact.bavail - 1n,
      })),
      resourceFailure("Discovery copy", "SCRATCH_BYTES", [5, 4097]),
    );
    copy.removed();
    await assert.rejects(
      copy.run(() => ({ ...exact, ffree: 1028n })),
      resourceFailure("Discovery copy", "SCRATCH_INODES", [5, 4097]),
    );
    copy.removed();
  }
  for (const sample of [1, 2, 4]) {
    for (const filesystem of [
      () => ({ ...diskWithoutInodeCounts(), ffree: 1n }),
      () => ({ ...diskWithoutInodeCounts(), bsize: 0n }),
      () => {
        throw new Error("unavailable");
      },
    ]) {
      await assert.rejects(
        copy.run((current) =>
          current === sample ? filesystem() : diskWithoutInodeCounts(),
        ),
        resourceFailure("Discovery copy", "CAPACITY_UNAVAILABLE"),
      );
      assert.equal(copy.samples(), sample);
      copy.removed();
    }
  }
  for (const sample of [2, 4]) {
    await assert.rejects(
      copy.run((current) =>
        current === sample ? { ...btrfs, ffree: 0n } : diskWithoutInodeCounts(),
      ),
      resourceFailure("Discovery copy", "SCRATCH_INODES"),
    );
    assert.equal(copy.samples(), sample);
    copy.removed();
  }
  assert.equal(statSync(join(root, "docs/data")).size, 4097);
});

test("tmpfs and overlay copies each require host and process memory", async (t) => {
  const root = project(t);
  const copy = discovery(t, root);
  for (const type of [0x01021994n, 0x794c7630n]) {
    const filesystem = () => ({ ...disk, ...unreportedInodes, type });
    for (const [key, label] of [
      ["hostMemory", "host"],
      ["processMemory", "process"],
    ] as const) {
      for (const [value, reason] of [
        [4096, "SCRATCH_MEMORY"],
        [0, "CAPACITY_UNAVAILABLE"],
      ] as const) {
        await assert.rejects(
          copy.run(filesystem, { [key]: value }),
          (error) => {
            assert.match(
              (error as Error).message,
              new RegExp(`available ${label} memory`),
            );
            return resourceFailure("Discovery copy", reason, [2, 0])(error);
          },
        );
        copy.removed();
      }
    }
    assert.deepEqual(
      await copy.run(filesystem, { hostMemory: 8192, processMemory: 8192 }),
      expectedDraft,
    );
    copy.removed();
  }
});

test("copy uses current inode counts at admission, each 64 MiB and before both launches", async (t) => {
  const root = project(t);
  evidenceTree(root);
  // A second round of allocations crosses the 128 MiB checkpoint.
  const path = join(root, ".github/pr-evidence");
  for (const name of ["17.log", "18.log"]) {
    writeFileSync(join(path, name), "");
    truncateSync(join(path, name), 7 * MiB);
  }
  const copy = discovery(
    t,
    root,
    'assert.equal(statSync(".github/pr-evidence/18.log").size, 7340032);',
  );
  assert.deepEqual(await copy.run(diskWithoutInodeCounts), expectedDraft);
  assert.equal(copy.samples(), 6);
  copy.removed();

  assert.deepEqual(
    await copy.run((sample) =>
      sample % 2 === 0 ? btrfs : diskWithoutInodeCounts(),
    ),
    expectedDraft,
  );
  assert.equal(copy.samples(), 6);
  copy.removed();

  for (const [sample, written, ffree] of [
    [2, 133, 1024n],
    [3, 70, 1024n],
    [4, 133, 1024n],
    [5, 133, 1023n],
    [6, 133, 1023n],
  ] as const) {
    await assert.rejects(
      copy.run((current) =>
        current === sample ? { ...btrfs, ffree } : diskWithoutInodeCounts(),
      ),
      (error) => {
        resourceFailure("Discovery copy", "SCRATCH_INODES")(error);
        assert.equal(
          (error as { details: { bytes: number } }).details.bytes,
          written * MiB,
        );
        return true;
      },
    );
    assert.equal(copy.samples(), sample);
    copy.removed();
  }
  assert.equal(statSync(join(path, "18.log")).size, 7 * MiB);
});

test("copy deadlines apply to sizing, writing and the final verification check", async (t) => {
  const root = project(t);
  mkdirSync(join(root, "dir/empty"), { recursive: true });
  writeFileSync(join(root, "dir/content"), "data");
  const copy = discovery(t, root);
  const path = join(root, "standards.yaml");
  let expired = false;
  const now = () => (expired ? 30_000 : 0);
  const lstat = fs.lstatSync;
  const sizing = t.mock.method(
    fs,
    "lstatSync",
    (...args: Parameters<typeof lstat>) => {
      const stat = lstat(...args);
      if (args[0] === path) expired = true;
      return stat;
    },
  );
  syncBuiltinESMExports();
  try {
    await assert.rejects(
      copy.run(diskWithoutInodeCounts, { now }),
      resourceFailure("Discovery copy", "TIMEOUT", [5, 4]),
    );
    copy.removed();
  } finally {
    sizing.mock.restore();
    syncBuiltinESMExports();
  }
  expired = false;
  const write = fs.writeFileSync;
  const writing = t.mock.method(
    fs,
    "writeFileSync",
    (...args: Parameters<typeof write>) => {
      write(...args);
      if (args[0] === join(copy.scratch() ?? "", "project/standards.yaml"))
        expired = true;
    },
  );
  syncBuiltinESMExports();
  try {
    await assert.rejects(
      copy.run(diskWithoutInodeCounts, { now }),
      resourceFailure("Discovery copy", "TIMEOUT", [5, 4]),
    );
    copy.removed();
  } finally {
    writing.mock.restore();
    syncBuiltinESMExports();
  }

  let calls = 0;
  let expireAt = Infinity;
  const clock = () => (++calls >= expireAt ? 30_000 : 0);
  assert.deepEqual(
    await copy.run(diskWithoutInodeCounts, { now: clock }),
    expectedDraft,
  );
  expireAt = calls;
  calls = 0;
  await assert.rejects(
    copy.run(diskWithoutInodeCounts, { now: clock }),
    resourceFailure("Discovery copy verification", "TIMEOUT", [5, 4]),
  );
  copy.removed();
  assert.equal(readFileSync(join(root, "dir/content"), "utf8"), "data");
});

test("an allocation error during copy leaves the project and removes partial scratch", async (t) => {
  const root = project(t);
  writeFileSync(join(root, "data"), "original");
  const copy = discovery(t, root);
  const write = fs.writeFileSync;
  const fault = t.mock.method(
    fs,
    "writeFileSync",
    (...args: Parameters<typeof write>) => {
      if (args[0] === join(copy.scratch() ?? "", "project/data")) {
        write(args[0], "partial");
        throw Object.assign(new Error("No space"), { code: "ENOSPC" });
      }
      write(...args);
    },
  );
  syncBuiltinESMExports();
  try {
    await assert.rejects(
      copy.run(diskWithoutInodeCounts),
      resourceFailure("Discovery copy", "ALLOCATION", [1, 0]),
    );
    copy.removed();
  } finally {
    fault.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(readFileSync(join(root, "data"), "utf8"), "original");
});

test("the observer still enforces the file size, depth and entry limits", (t) => {
  const root = project(t);
  const large = join(root, "large");
  writeFileSync(large, "");
  truncateSync(large, 8 * MiB + 1);
  assert.throws(
    () => observeScope(root),
    resourceFailure("Discovery observation", "FILE_BYTES"),
  );
  rmSync(large);

  const deep = join(root, ...Array<string>(129).fill("d"));
  mkdirSync(deep, { recursive: true });
  assert.throws(
    () => observeScope(root),
    resourceFailure("Discovery observation", "DEPTH"),
  );
  rmSync(join(root, "d"), { recursive: true });

  const files = join(root, "many");
  mkdirSync(files);
  for (let index = 0; index < 20_001; index++)
    writeFileSync(join(files, String(index)), "");
  assert.throws(
    () => observeScope(root),
    resourceFailure("Discovery observation", "ENTRIES"),
  );
});

test("discovery preserves scratch while an author process survives settlement", async (t) => {
  const root = project(t);
  writeFileSync(join(root, "data"), "original");
  const copy = discovery(
    t,
    root,
    `
    const { spawn } = await import("node:child_process");
    spawn(process.execPath, ["-e", "setTimeout(() => {}, 8000)"], {stdio:"ignore"}).unref();
  `,
  );
  const kill = process.kill.bind(process);
  let group: number | undefined;
  const signal = t.mock.method(
    process,
    "kill",
    (pid: number, sig?: NodeJS.Signals | number) => {
      if (pid < 0 && sig === "SIGKILL") {
        group = -pid;
        return true;
      }
      return kill(pid, sig);
    },
  );
  try {
    await assert.rejects(copy.run(), (error) => {
      const failure = error as {
        code: string;
        details: { group: number; copy: string };
      };
      assert.equal(failure.code, "AUTHOR_PROCESS_ACTIVE");
      assert.equal(failure.details.group, group);
      assert.equal(failure.details.copy, copy.scratch());
      assert.equal(
        readFileSync(join(failure.details.copy, "project/data"), "utf8"),
        "original",
      );
      return true;
    });
  } finally {
    signal.mock.restore();
    if (group) {
      try {
        kill(-group, "SIGKILL");
      } catch {
        // The fixture process may already have exited.
      }
    }
    const scratch = copy.scratch();
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  }
});
