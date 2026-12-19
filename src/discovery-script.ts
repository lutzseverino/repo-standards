import type { RecordedSelection } from "./recorded-state.js";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  opendirSync,
  readdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { hash } from "./acquisition.js";
import {
  copyCapacityInterval,
  discoveryCapacity,
  type DiscoveryCopyHost,
} from "./discovery-capacity.js";
import { ProductError } from "./errors.js";
import { invoke, probePrerequisite, processError } from "./execution.js";
import { formats } from "./formats.js";
import type { Script } from "./model.js";
import { ObservationBudget } from "./observation-budget.js";
import { processGroupAlive } from "./run-lock.js";
import {
  parseScope,
  scopeEntryRejection,
  type ScopeProposal,
} from "./scope.js";
import {
  maxObservedFileBytes,
  readStable,
  type ScopeObservation,
} from "./scope-observation.js";

type Entry = ScopeProposal["declarations"][number];

// A discovery script drafts one declaration's scope proposal entry for review;
// it never decides scope. It runs in a copy of the files and directories the
// discovery observation holds, so the project stays unchanged, and a script
// that changes that copy fails like one that times out. A symbolic link whose
// target leaves the copy is omitted, so writing through it cannot reach the
// project.

function unstable(): never {
  throw new ProductError(
    "OBSERVATION_UNSTABLE",
    "Discovery evidence changed during inspection. Inspect again.",
  );
}

// Size only regular files within the observer's bound.
function regularFile(path: string, budget: ObservationBudget) {
  try {
    const before = lstatSync(path);
    if (before.isFile() && before.size <= maxObservedFileBytes) return before;
  } catch (error) {
    budget.allocation(error);
  }
  unstable();
}

function reread(path: string, size: number, budget: ObservationBudget) {
  const stat = regularFile(path, budget);
  if (stat.size !== size) unstable();
  try {
    return readStable(path, stat);
  } catch (error) {
    if (error instanceof ProductError) throw error;
    budget.allocation(error);
    unstable();
  }
}

// Each entry's change time is recorded once the copy is complete, so a change
// to anything about it, timestamps included, is seen.
type CopyEntry =
  | { type: "directory" }
  | { type: "symlink"; target: string }
  | { type: "file"; size: number; sha256: string; executable: boolean };
type Copied = CopyEntry & { ctime: bigint; mode: number };
const status = (path: string) => {
  const stat = lstatSync(path, { bigint: true });
  return { stat, ctime: stat.ctimeNs, mode: Number(stat.mode & 0o7777n) };
};

// Size the same entries that will be created. Directories, including any
// implicit parents, precede their children and each occupies its own inode.
function copyPlan(
  root: string,
  observation: ScopeObservation,
  to: string,
  budget: ObservationBudget,
) {
  const plan = new Map<string, CopyEntry>();
  const add = (path: string, entry: CopyEntry) => {
    plan.set(path, entry);
    budget.entries++;
    budget.bytes += entry.type === "file" ? entry.size : 0;
  };
  const directory = (path: string) => {
    budget.check();
    if (plan.has(path)) return;
    if (path !== ".") directory(dirname(path));
    add(path, { type: "directory" });
  };
  for (const path of [".", ...Object.keys(observation.inventories)])
    directory(path);
  for (const [path, state] of Object.entries(observation.files)) {
    budget.check();
    const target = join(to, path);
    directory(dirname(path));
    if (state.type === "symlink") {
      const within = relative(to, resolve(dirname(target), state.target));
      if (within.split(sep)[0] !== ".." && !isAbsolute(within))
        add(path, state);
    } else if (state.type === "file") {
      add(path, { ...state, size: regularFile(join(root, path), budget).size });
    }
  }
  return plan;
}

function copyObserved(
  root: string,
  observation: ScopeObservation,
  work: string,
  to: string,
  budget: ObservationBudget,
  host?: DiscoveryCopyHost,
) {
  const capacity = discoveryCapacity(work, budget, host);
  const plan = copyPlan(root, observation, to, budget);
  const allocation = (entry: CopyEntry) =>
    capacity.allocation(
      entry.type === "file"
        ? entry.size
        : entry.type === "symlink"
          ? Buffer.byteLength(entry.target)
          : 0,
    );
  let remaining = 0n;
  for (const entry of plan.values()) {
    budget.check();
    remaining += allocation(entry);
  }
  capacity.verify(remaining, plan.size);
  budget.check();
  budget.entries = 0;
  budget.bytes = 0;

  let sinceCheck = 0n;
  for (const [path, entry] of plan) {
    budget.check();
    const target = join(to, path);
    if (entry.type === "directory") mkdirSync(target);
    else if (entry.type === "symlink") symlinkSync(entry.target, target);
    else {
      const source = join(root, path);
      const { content, mode } = reread(source, entry.size, budget);
      if (
        hash(content) !== entry.sha256 ||
        ((mode & 0o111) !== 0) !== entry.executable
      )
        unstable();
      writeFileSync(target, content, {
        mode: entry.executable ? 0o755 : 0o644,
      });
      budget.bytes += content.length;
    }
    budget.entries++;
    const bytes = allocation(entry);
    remaining -= bytes;
    sinceCheck += bytes;
    if (sinceCheck >= copyCapacityInterval) {
      capacity.verify(remaining, plan.size - budget.entries);
      sinceCheck %= copyCapacityInterval;
    }
  }

  const copied = new Map<string, Copied>();
  for (const [path, entry] of plan) {
    budget.check();
    const { ctime, mode } = status(join(to, path));
    copied.set(path, { ...entry, ctime, mode });
  }
  return {
    copied,
    beforeLaunch: () => capacity.verify(0n, 0),
  };
}

// Whether the script changed its copy, permissions and timestamps included. The scan stops
// at the first entry the copy did not hold, so it reads no more than was
// copied, and an entry it cannot read is a change.
function changed(
  to: string,
  copied: Map<string, Copied>,
  budget: ObservationBudget,
) {
  function differs(path: string): boolean {
    budget.check();
    budget.entries++;
    const copy = copied.get(path);
    if (!copy) return true;
    const { stat, ctime, mode } = status(join(to, path));
    if (ctime !== copy.ctime || mode !== copy.mode) return true;
    if (copy.type === "symlink")
      return (
        !stat.isSymbolicLink() || readlinkSync(join(to, path)) !== copy.target
      );
    if (copy.type === "file") {
      if (!stat.isFile() || stat.size !== BigInt(copy.size)) return true;
      const { content } = reread(join(to, path), copy.size, budget);
      budget.bytes += content.length;
      return hash(content) !== copy.sha256;
    }
    if (!stat.isDirectory()) return true;
    const directory = opendirSync(join(to, path));
    try {
      for (
        let entry = directory.readSync();
        entry;
        entry = directory.readSync()
      )
        if (differs(path === "." ? entry.name : `${path}/${entry.name}`))
          return true;
      return false;
    } finally {
      directory.closeSync();
    }
  }
  try {
    if (differs(".") || budget.entries !== copied.size) return true;
    budget.check();
    return false;
  } catch (error) {
    if (error instanceof ProductError && error.code === "OBSERVATION_LIMIT")
      throw error;
    budget.allocation(error);
    return true;
  }
}

// A script may take permissions away from its copy; give them back so the copy
// can be removed.
function release(directory: string) {
  chmodSync(directory, 0o700);
  for (const entry of readdirSync(directory, { withFileTypes: true }))
    if (entry.isDirectory()) release(join(directory, entry.name));
}

function remove(work: string) {
  try {
    rmSync(work, { recursive: true, force: true });
  } catch {
    release(work);
    rmSync(work, { recursive: true, force: true });
  }
}

// A process the script left running would outlive the copy it works in, so
// the group is killed and awaited; whether it is gone is returned.
async function stop(group: number) {
  try {
    process.kill(-group, "SIGKILL");
  } catch {
    return true;
  }
  for (let tries = 0; tries < 100; tries++) {
    if (!processGroupAlive(group)) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return !processGroupAlive(group);
}

function unavailable(
  declaration: string,
  reason: string,
  output: { stdout: string; stderr: string },
): never {
  throw new ProductError(
    "DISCOVERY_SCRIPT_FAILED",
    `The discovery script of ${declaration} cannot run: its prerequisite probe reports ${reason}. Install the prerequisite, then inspect again.`,
    { declaration, reason, ...output },
  );
}

function failed(
  declaration: string,
  reason: string,
  output: { stdout: string; stderr: string },
  cause = "",
): never {
  throw new ProductError(
    "DISCOVERY_SCRIPT_FAILED",
    `The discovery script of ${declaration} failed with ${reason}, and the project is unchanged.${cause ? ` ${cause}` : ""} Report the script to its standards source.`,
    { declaration, reason, ...output },
  );
}

export async function draftScope(options: {
  root: string;
  observation: ScopeObservation;
  sourceRoot: string;
  declaration: string;
  // Whether the declaration is optional, so its draft may propose no scope.
  optional: boolean;
  script: Script;
  selection: RecordedSelection;
  copyHost?: DiscoveryCopyHost;
  now?: () => number;
}): Promise<Entry> {
  const { declaration, script, observation } = options;
  const budget = new ObservationBudget("Discovery copy", options.now);
  let work: string;
  try {
    work = mkdtempSync(join(tmpdir(), "repo-standards-discovery-"));
  } catch (error) {
    budget.allocation(error);
    throw error;
  }
  // A copy a surviving process may still use is left in place.
  let kept = false;
  try {
    const project = join(work, "project");
    const { copied, beforeLaunch } = copyObserved(
      options.root,
      observation,
      work,
      project,
      budget,
      options.copyHost,
    );
    budget.check();
    beforeLaunch();
    budget.check();
    let group = 0;
    const spawned = (spawnedGroup: number) => {
      group = spawnedGroup;
    };
    const settle = async (error: string | null) => {
      if (error !== "AUTHOR_PROCESS_ACTIVE" && error !== "PROCESS_STATE")
        return;
      // Until the group is known to be gone, a process may still use the
      // copy, so it is kept if stopping fails, PROCESS_STATE included.
      kept = true;
      if (await stop(group)) {
        kept = false;
        return;
      }
      throw new ProductError(
        "AUTHOR_PROCESS_ACTIVE",
        `The discovery script of ${declaration} left author process group ${group} running after it was killed. Stop it, remove ${work}, then inspect again.`,
        { declaration, group, copy: work },
      );
    };
    const prerequisite = await probePrerequisite(project, script, spawned);
    await settle(prerequisite.process.error);
    if (prerequisite.code)
      unavailable(declaration, prerequisite.code, {
        stdout: prerequisite.stdout,
        stderr: prerequisite.stderr,
      });
    const input = {
      format: formats.discovery,
      declaration,
      projectRoot: project,
      standards: options.selection.standards,
      profile: options.selection.profile,
      platform: options.selection.platform,
      checks: options.selection.checks,
      ...(options.selection.accounts === undefined
        ? {}
        : { accounts: options.selection.accounts }),
    };
    beforeLaunch();
    const { outcome, stdout, stderr } = await invoke(
      script.run.executable,
      [join(options.sourceRoot, script.run.script), ...script.run.arguments],
      project,
      script["timeout-seconds"],
      JSON.stringify(input) + "\n",
      spawned,
    );
    await settle(outcome.error);
    const output = { stdout, stderr };
    const reason =
      processError(outcome) ??
      (changed(
        project,
        copied,
        new ObservationBudget("Discovery copy verification", options.now),
      )
        ? "PROJECT_WRITE"
        : null);
    if (reason) failed(declaration, reason, output);
    const invalid = (cause: string) =>
      failed(declaration, "PROTOCOL_ERROR", output, cause);
    let entries: Entry[] = [];
    try {
      entries = parseScope(stdout).declarations;
    } catch (error) {
      if (!(error instanceof ProductError)) throw error;
      invalid(error.message);
    }
    const [entry] = entries;
    if (entries.length !== 1 || entry!.id !== declaration)
      invalid(`Its proposal must hold exactly one entry, for ${declaration}.`);
    if (entry!.noScope && !options.optional)
      invalid(
        `Its entry proposes no scope, but ${declaration} is not optional.`,
      );
    const rejection = scopeEntryRejection(options.root, observation, entry!);
    if (rejection) invalid(rejection);
    return entry!;
  } catch (error) {
    budget.allocation(error);
    throw error;
  } finally {
    if (!kept) remove(work);
  }
}
