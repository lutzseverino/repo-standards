import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import type { Inspection } from "./json-reports.ts";
import { fixture, source } from "./adopt-fixture.ts";
import {
  directoryFixture,
  installCli,
  sourceFixture,
} from "./installed-cli.ts";
import {
  commit,
  git,
  inspectionArgs,
  manifest,
  operation,
  startArgs,
  versionArgs,
  writeInfoExclude,
} from "./remote-fixture.ts";

// Every Git process costs milliseconds, and an adoption observes the project
// and acquires its source many times. The number of processes must not follow
// the number of source files or targets.

const cli = installCli();
after(() => cli.close());

// An environment whose Git records one line for each process, and that count.
function countedGit(directory: string, env: NodeJS.ProcessEnv) {
  const real = execFileSync("sh", ["-c", "command -v git"], {
    encoding: "utf8",
  }).trim();
  const bin = join(directory, "counted-git");
  const log = join(directory, "git-processes.log");
  mkdirSync(bin);
  writeFileSync(log, "");
  writeFileSync(
    join(bin, "git"),
    `#!/bin/sh\necho started >> '${log}'\nexec '${real}' "$@"\n`,
    { mode: 0o755 },
  );
  return {
    env: { ...env, PATH: `${bin}:${env.PATH ?? process.env.PATH}` },
    count: () => readFileSync(log, "utf8").split("\n").length - 1,
  };
}

// The Git processes of each step of an adoption, an update that a check stops,
// and the start that replaces the abandoned update.
async function stepProcesses(t: TestContext, files: number) {
  const names = Array.from({ length: files }, (_, index) => `file-${index}.md`);
  const declarations = {
    ...Object.fromEntries(
      names.map((name, index) => [
        `declaration-${index}`,
        {
          kind: "file",
          target: `docs/${name}`,
          exact: `content/${name}`,
          rules: `rules/${name}`,
        },
      ]),
    ),
    checked: {
      kind: "file",
      target: "CHECKED.md",
      exact: "checked.md",
      checks: [operation("verify", { script: "check.mjs" })],
    },
  };
  const published = (version: string, status: "passed" | "failed") => ({
    ...Object.fromEntries(
      names.flatMap((name) => [
        [`content/${name}`, `${version} of ${name}\n`],
        [`rules/${name}`, `${version} rules of ${name}\n`],
      ]),
    ),
    "checked.md": `${version}\n`,
    "check.mjs": `console.log(JSON.stringify({ format: "repo-standards/result/v2", status: "${status}", message: "Checked." }));\n`,
  });
  const f = await fixture(t, cli, declarations, {
    files: published("First", "passed"),
    project: { "README.md": "# Project\n" },
  });
  const counted = countedGit(f.remote.support.root, f.env);
  const steps: Record<string, number> = {};
  const step = (name: string, args: string[], status = 0) => {
    const before = counted.count();
    const result = f.run(args, counted.env);
    assert.equal(result.status, status, result.stdout + result.stderr);
    steps[name] = counted.count() - before;
    return JSON.parse(result.stdout) as unknown;
  };
  const installed = (version: string) => {
    for (const name of names)
      assert.equal(
        readFileSync(join(f.root, "docs", name), "utf8"),
        `${version} of ${name}\n`,
      );
  };
  const adopted = step("adopt", ["adopt", source, "--json"]);
  assert.equal((adopted as { outcome: string }).outcome, "complete");
  installed("First");
  commit(f.root);

  f.remote.addVersion(
    "v1.1.0",
    manifest(declarations),
    published("Second", "failed"),
  );
  const selected = versionArgs("v1.1.0");
  const start = (name: string) => {
    const inspection = step(`${name} inspection`, selected) as Inspection;
    step(
      `${name} start`,
      startArgs(
        inspection.identity,
        selected,
        inspection.confirmation.required,
      ),
      1,
    );
    installed("Second");
  };
  start("update");
  step("abandon", ["abandon", "--json"]);
  // Without source flags, the replacement reads the committed adoption's
  // source, including the exact content it holds only as installed files.
  step("recorded inspection", ["inspect", "--json"]);
  start("replacement");
  return steps;
}

test("every step starts as many Git processes for forty targets as for four", async (t) => {
  const [few, many] = await Promise.all([
    stepProcesses(t, 4),
    stepProcesses(t, 40),
  ]);
  assert.ok(Object.values(few).every((count) => count > 0));
  assert.deepEqual(many, few);
});

test("a source larger than one object batch keeps every file's bytes, fresh and cached", async (t) => {
  // The selected file sorts after 72 MiB of other blobs in the same tree.
  const large = Object.fromEntries(
    Array.from({ length: 9 }, (_, index) => [
      `assets/${index}.bin`,
      String(index).repeat(8 * 1024 * 1024),
    ]),
  );
  const f = await fixture(
    t,
    cli,
    { last: { kind: "file", target: "LAST.md", exact: "zz/last.md" } },
    { files: { ...large, "zz/last.md": "Last\n", "zz/empty.md": "" } },
  );
  const inspect = () => {
    const result = f.run(inspectionArgs);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return JSON.parse(result.stdout) as Inspection;
  };
  const fresh = inspect();
  assert.equal(inspect().identity, fresh.identity);
  assert.match(JSON.stringify(fresh), /\+Last/);
});

test("a commit's files are read whole from repositories of either object format", async (t) => {
  const modulePath = "../dist/observation.js";
  const { committedFiles } = (await import(
    modulePath
  )) as typeof import("../src/observation.ts");
  for (const format of ["sha1", "sha256"]) {
    const project = directoryFixture("repo-standards-objects-");
    t.after(() => project.close());
    const root = project.root;
    git(root, "init", "--quiet", `--object-format=${format}`);
    mkdirSync(join(root, "kept/nested"), { recursive: true });
    writeFileSync(join(root, "kept/a.md"), "First\nfile\n");
    writeFileSync(join(root, "kept/empty"), "");
    writeFileSync(join(root, "kept/nested/run.bin"), Buffer.from([0, 255, 10]));
    chmodSync(join(root, "kept/nested/run.bin"), 0o755);
    symlinkSync("a.md", join(root, "kept/link"));
    writeFileSync(join(root, "other.md"), "Other\n");
    commit(root);
    const read = (paths: string[]) =>
      [...committedFiles(root, "HEAD", paths)].map(([path, value]) =>
        value.type === "file"
          ? [path, value.executable, value.encoding, value.content]
          : [path, value.type],
      );
    const kept = [
      ["kept/a.md", false, "utf8", "First\nfile\n"],
      ["kept/empty", false, "utf8", ""],
      ["kept/link", "unsafe"],
      ["kept/nested/run.bin", true, "base64", "AP8K"],
    ];
    assert.deepEqual(read(["kept"]), kept, format);
    assert.deepEqual(
      read(["kept", "other.md", "missing"]),
      [...kept, ["other.md", false, "utf8", "Other\n"]],
      format,
    );
    assert.deepEqual(read([]), [], format);
    // More path bytes than a system accepts as one command's arguments.
    const absent = Array.from(
      { length: 9_000 },
      (_, index) => `absent/${String(index).padStart(240, "0")}`,
    );
    assert.deepEqual(read(["kept", ...absent, "other.md"]), [
      ...kept,
      ["other.md", false, "utf8", "Other\n"],
    ]);
  }
});

const observerPath = "../dist/scope-observation.js";
type Observer = typeof import("../src/scope-observation.ts");

test("a repeated observation equals a first one whatever changed since the last", async (t) => {
  const project = sourceFixture("", {
    "src/a/one.txt": "one\n",
    "src/b/two.txt": "two\n",
  });
  t.after(() => project.close());
  const root = project.root;
  commit(root);
  mkdirSync(join(root, "new/deep/deeper"), { recursive: true });
  writeFileSync(join(root, "new/deep/deeper/file.log"), "log\n");
  const { observeScope } = (await import(observerPath)) as Observer;
  let copies = 0;
  // A new copy of the module has observed nothing yet.
  const same = async (change: string) => {
    const first = (await import(
      `${observerPath}?copy=${++copies}`
    )) as Observer;
    const observed = observeScope(root);
    assert.deepEqual(observed, first.observeScope(root), change);
    return observed;
  };
  const log = "new/deep/deeper/file.log";
  assert.ok((await same("nothing")).files[log]);
  assert.ok((await same("nothing again")).files[log]);

  writeFileSync(join(root, ".gitignore"), "*.log\n");
  assert.equal((await same("an ignored file")).files[log], undefined);
  writeFileSync(join(root, ".gitignore"), "");
  assert.ok((await same("a file no longer ignored")).files[log]);
  const exclude = writeInfoExclude(root, "/new/\n");
  assert.equal((await same("a directory excluded")).inventories.new, undefined);
  rmSync(exclude);
  assert.ok((await same("the exclusion removed")).inventories.new);

  // Git refuses to classify a path beyond a link.
  renameSync(join(root, "new/deep"), join(root, "moved"));
  symlinkSync("../moved", join(root, "new/deep"));
  const linked = await same("a directory replaced by a link");
  assert.equal(linked.files["new/deep"]?.type, "symlink");
  assert.ok(linked.files["moved/deeper/file.log"]);
  rmSync(join(root, "new"), { recursive: true });
  await same("a directory removed");
  git(root, "rm", "-r", "--cached", "--quiet", "src/a");
  await same("a directory untracked");

  // The last value Git reads for a setting wins, in Git's own boolean form.
  git(root, "config", "--add", "core.symlinks", "no");
  git(root, "config", "--add", "core.symlinks", "on");
  git(root, "config", "--unset-all", "core.filemode");
  const { settings } = await same("settings");
  assert.equal(settings["core.symlinks"], "true");
  assert.equal(settings["core.filemode"], null);
  assert.deepEqual(Object.keys(settings), [
    "core.ignorecase",
    "core.precomposeunicode",
    "core.filemode",
    "core.symlinks",
    "core.sparsecheckout",
    "core.sparsecheckoutcone",
  ]);
});
