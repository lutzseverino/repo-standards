import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  opendirSync,
  readSync,
  readlinkSync,
  type Stats,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { homedir } from "node:os";
import { hash } from "./acquisition.js";
import { ProductError } from "./errors.js";
import { git, gitPath, readIndex, submoduleTarget } from "./observation.js";
import { ObservationBudget } from "./observation-budget.js";
import { foldPath } from "./paths.js";
import { dictionary } from "./records.js";

const maxPaths = 20_000;
export const maxObservedFileBytes = 8 * 1024 * 1024;
const limits = {
  paths: maxPaths,
  fileBytes: maxObservedFileBytes,
  totalBytes: maxPaths * maxObservedFileBytes,
  depth: 128,
};
// The reserved durable product-state directory, excluded from every observation.
const reservedProductState = ".repo-standards";
export interface Evidence {
  kind: "file" | "directory" | "absence";
  path: string;
  identity: string;
}
const observedSettings = [
  "core.ignorecase",
  "core.precomposeunicode",
  "core.filemode",
  "core.symlinks",
  "core.sparsecheckout",
  "core.sparsecheckoutcone",
];
// Discovery binds directory existence only; execution also observes permissions
// so an operation cannot change an existing boundary outside its authority.
export type FileState =
  | { type: "missing" }
  | { type: "file"; sha256: string; executable: boolean }
  | { type: "directory"; mode?: number }
  | { type: "symlink"; target: string };
// An ignore input's content state; an explicitly empty global excludes setting
// disables that input. A symbolic .gitignore is bound by the hash of its
// target, the content Git stores for a link, because the target itself may name
// a machine-local location.
export type IgnoreState =
  | Exclude<FileState, { type: "symlink" }>
  | { type: "symlink"; sha256: string }
  | { type: "disabled" };
// The product's observation identity: a content-derived identity for any
// observed value, shared by discovery evidence and committed work evidence.
export const observationIdentity = (value: unknown) =>
  `sha256:${hash(JSON.stringify(value))}`;

// Eligible evidence is derived from an observation's files and directory
// inventories. Retained scope evidence rebuilds it with this same derivation
// instead of committing the arrays it already implies.
export function scopeEvidence(
  files: Record<string, FileState>,
  inventories: Record<string, string[]>,
): Evidence[] {
  return [
    ...Object.entries(files)
      .filter(([, state]) => state.type === "file")
      .map(([path, state]) => ({
        kind: "file" as const,
        path,
        identity: observationIdentity(state),
      })),
    ...Object.entries(inventories).map(([path, entries]) => ({
      kind: "directory" as const,
      path,
      identity: observationIdentity(entries),
    })),
  ].sort((a, b) =>
    a.kind < b.kind
      ? -1
      : a.kind > b.kind
        ? 1
        : a.path < b.path
          ? -1
          : a.path > b.path
            ? 1
            : 0,
  );
}

// One bounded observation is compared with a second before issuing a report.
// Only eligible files and named boundaries are read, never ignored siblings.
// Reads the regular file an lstat found, without following a link, blocking
// on a special file or reading past the byte limit, and fails as unstable when
// the file is replaced or changes while it is read.
export function readStable(path: string, before: Stats) {
  const fd = openSync(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const opened = fstatSync(fd);
    if (
      !opened.isFile() ||
      opened.ino !== before.ino ||
      opened.dev !== before.dev ||
      opened.size !== before.size
    )
      throw new ProductError(
        "OBSERVATION_UNSTABLE",
        "Discovery evidence changed while opening it.",
      );
    const buffer = Buffer.alloc(
      Math.min(before.size + 1, limits.fileBytes + 1),
    );
    let length = 0;
    while (length < buffer.length) {
      const read = readSync(fd, buffer, length, buffer.length - length, null);
      if (!read) break;
      length += read;
    }
    const content = buffer.subarray(0, length);
    const after = fstatSync(fd);
    if (
      content.length !== before.size ||
      after.mtimeMs !== before.mtimeMs ||
      after.ctimeMs !== before.ctimeMs
    )
      throw new ProductError(
        "OBSERVATION_UNSTABLE",
        "Discovery evidence changed while reading it.",
      );
    return { content, mode: after.mode };
  } finally {
    closeSync(fd);
  }
}

// The entries the last observation of a root asked Git to classify. Only the
// questions are kept: Git answers them again for every observation.
const queriedEntries = new Map<string, string[]>();

export function observeScope(
  root: string,
  named: string[] = [],
  options: {
    execution?: boolean;
    directories?: string[];
    now?: () => number;
  } = {},
) {
  const budget = new ObservationBudget("Discovery observation", options.now);
  const requested = [...named, ...(options.directories ?? [])];
  // Runs a Git read within the time that remains, reporting the deadline when
  // the read overran it.
  function bounded<T>(read: (timeout: number) => T) {
    const remaining = budget.remaining();
    try {
      return read(remaining);
    } finally {
      budget.check();
    }
  }
  const index = bounded((timeout) => readIndex(root, timeout));
  for (const path of requested) {
    budget.check();
    if (submoduleTarget(index.submodules, path))
      throw new ProductError(
        "UNSAFE_TARGET",
        `Scope cannot change .gitmodules or be at, inside, or contain a submodule gitlink: ${path}.`,
      );
  }
  let count = 0;
  function file(path: string): FileState {
    budget.check();
    if (++count > limits.paths) budget.fail("PATHS", "exceeds the path limit.");
    budget.entries++;
    let present = false;
    try {
      const before = lstatSync(path);
      present = true;
      if (before.isSymbolicLink())
        return { type: "symlink", target: readlinkSync(path) };
      if (before.isDirectory())
        return {
          type: "directory",
          ...(options.execution ? { mode: before.mode & 0o777 } : {}),
        };
      if (!before.isFile())
        throw new ProductError(
          "OBSERVATION_UNSAFE",
          "Discovery encountered a special file.",
        );
      if (before.size > limits.fileBytes)
        budget.fail(
          "FILE_BYTES",
          "found a file exceeding the 8 MiB per-file byte limit.",
        );
      const { content, mode } = readStable(path, before);
      budget.bytes += content.length;
      return {
        type: "file",
        sha256: hash(content),
        executable: (mode & 0o111) !== 0,
      };
    } catch (error) {
      if (error instanceof ProductError) throw error;
      budget.allocation(error);
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        if (present)
          throw new ProductError(
            "OBSERVATION_UNSTABLE",
            "An observed discovery file disappeared during reading.",
          );
        return { type: "missing" };
      }
      throw new ProductError(
        "OBSERVATION_READ",
        "Cannot completely read required discovery evidence or ignore inputs.",
      );
    }
  }
  const observedGit = (args: string[], input?: string) =>
    bounded((timeout) => git(root, args, input, timeout));
  function command(args: string[], absent = false) {
    const result = observedGit(args);
    if (result.status !== 0 && !(absent && result.status === 1))
      throw new ProductError(
        "OBSERVATION_READ",
        "Cannot completely observe Git discovery inputs.",
      );
    return result.stdout;
  }
  function names(path: string): string[] {
    budget.check();
    if (!lstatSync(path).isDirectory())
      throw new ProductError(
        "OBSERVATION_UNSTABLE",
        "A discovery directory boundary changed.",
      );
    const directory = opendirSync(path);
    const result: string[] = [];
    try {
      for (
        let entry = directory.readSync();
        entry;
        entry = directory.readSync()
      ) {
        budget.check();
        if (result.length >= limits.paths)
          budget.fail("ENTRIES", "exceeds the named directory entry limit.");
        budget.entries++;
        result.push(entry.name);
      }
    } finally {
      directory.closeSync();
    }
    return result;
  }
  // One reading of every setting. Git lists each occurrence, and the last wins.
  const configured = new Map(
    command(
      [
        "config",
        "--null",
        "--bool",
        "--get-regexp",
        `^(${observedSettings.join("|").replaceAll(".", "\\.")})$`,
      ],
      true,
    )
      .split("\0")
      .filter(Boolean)
      .map((entry) => entry.split("\n", 2) as [string, string]),
  );
  const settings = Object.fromEntries(
    observedSettings.map((key) => [key, configured.get(key) ?? null]),
  );
  const configuredExclude = command(
    ["config", "--null", "--path", "--get", "core.excludesfile"],
    true,
  );
  const globalExclude = configuredExclude
    ? configuredExclude.slice(0, -1)
    : join(
        process.env.XDG_CONFIG_HOME || join(homedir(), ".config"),
        "git/ignore",
      );
  const infoExclude = bounded((timeout) =>
    gitPath(root, "info/exclude", timeout),
  );
  if (infoExclude === undefined)
    throw new ProductError(
      "OBSERVATION_READ",
      "Cannot completely observe Git discovery inputs.",
    );
  // Durable product state is never discovery evidence. Inspection observes the
  // whole reserved tree separately through its own product-state observation,
  // with its own inventory rules, so excluding it here keeps one exclusion
  // mechanism for every observation instead of tying it to execution.
  const included = (path: string) =>
    path !== reservedProductState &&
    !path.startsWith(reservedProductState + "/");
  const tracked = index.paths.filter(included);
  const trackedParents = new Set<string>();
  for (const path of tracked) {
    budget.check();
    let parent = dirname(path);
    while (parent !== ".") {
      trackedParents.add(parent);
      parent = dirname(parent);
    }
  }
  const known = new Set(tracked);
  const directories = new Set(["."]);
  let pending = ["."];
  let visited = 0;
  // Ask again, in one query, about every entry the last observation asked
  // about. The walk below decides which entries matter and asks about any other.
  // Git refuses a query naming a path that is now behind a link or in a
  // submodule; the walk then asks about every entry itself.
  const ignored = new Set<string>();
  const asked = new Set<string>();
  function queryIgnored(entries: string[]) {
    const result = observedGit(
      ["check-ignore", "--no-index", "--stdin", "-z"],
      entries.join("\0") + "\0",
    );
    if (result.status !== 0 && result.status !== 1) return false;
    for (const path of entries) asked.add(path);
    for (const path of result.stdout.split("\0").filter(Boolean))
      ignored.add(path);
    return true;
  }
  const previous = queriedEntries.get(root);
  if (previous) queryIgnored(previous);
  const queried: string[] = [];
  // Git omits untracked special files and empty directories from ls-files.
  // Walk eligible directory entries too, applying Git's own ignore decision.
  while (pending.length) {
    budget.check();
    const candidates = pending.flatMap((parent) =>
      names(join(root, parent))
        .filter((name) => !(parent === "." && name === ".git"))
        .map((name) => (parent === "." ? name : `${parent}/${name}`))
        .filter(included),
    );
    visited += candidates.length;
    if (visited > limits.paths)
      budget.fail("ENTRIES", "exceeds the directory entry limit.");
    queried.push(...candidates);
    const unasked = candidates.filter((path) => !asked.has(path));
    if (unasked.length && !queryIgnored(unasked))
      throw new ProductError(
        "OBSERVATION_READ",
        "Cannot completely classify discovery entries.",
      );
    pending = [];
    for (const path of candidates.sort()) {
      budget.check();
      const required =
        requested.some(
          (target) => target === path || target.startsWith(path + "/"),
        ) ||
        options.directories?.some((directory) =>
          path.startsWith(directory + "/"),
        );
      if (
        ignored.has(path) &&
        !known.has(path) &&
        !trackedParents.has(path) &&
        !required
      )
        continue;
      if (path.split("/").at(-1) === ".git")
        throw new ProductError(
          "OBSERVATION_UNSAFE",
          "Nested Git metadata prevents a complete discovery observation.",
        );
      let stat;
      try {
        stat = lstatSync(join(root, path));
      } catch {
        throw new ProductError(
          "OBSERVATION_READ",
          "A discovery directory entry cannot be observed.",
        );
      }
      if (stat.isDirectory()) {
        if (path.split("/").length > limits.depth)
          budget.fail("DEPTH", "exceeds the directory depth limit.");
        // Gitlinks are eligibility boundaries, never discovery contents.
        if (!known.has(path)) {
          directories.add(path);
          pending.push(path);
        }
      } else known.add(path);
    }
  }
  if (queried.length) queriedEntries.set(root, queried);
  const paths = [...known].sort();
  if (paths.length + named.length > limits.paths)
    budget.fail("PATHS", "exceeds the path limit.");
  const files: Record<string, FileState> = dictionary();
  const boundaries: Record<string, FileState> = dictionary();
  // Execution-phase observations additionally bind the observed root itself.
  if (options.execution) boundaries["."] = file(root);
  function observePath(path: string, eligible: boolean) {
    budget.check();
    const parts = path.split("/");
    if (
      parts.length > limits.depth ||
      parts.some((part) => !part || part === ".." || part === ".") ||
      isAbsolute(path)
    )
      throw new ProductError(
        "OBSERVATION_UNSAFE",
        "Unsafe discovery observation path.",
      );
    for (let length = 1; length < parts.length; length++) {
      const parent = parts.slice(0, length).join("/");
      const state = (boundaries[parent] ??= file(join(root, parent)));
      if (state.type !== "directory" && state.type !== "missing")
        throw new ProductError(
          "OBSERVATION_UNSAFE",
          `Unsafe discovery ancestor: ${parent}.`,
        );
      if (eligible && state.type === "directory") directories.add(parent);
      if (state.type === "missing") return { type: "missing" } as const;
    }
    return file(join(root, path));
  }
  for (const directory of [...directories]
    .filter((path) => path !== ".")
    .sort()) {
    boundaries[directory] = file(join(root, directory));
    if (boundaries[directory].type !== "directory")
      throw new ProductError(
        "OBSERVATION_UNSTABLE",
        "A discovery directory boundary changed.",
      );
  }
  for (const path of paths) files[path] = observePath(path, true);
  const targets: Record<string, FileState> = dictionary();
  for (const path of [
    ...new Set([...named, ...(options.directories ?? [])]),
  ].sort()) {
    targets[path] = observePath(path, false);
    // Check spelling at every named boundary without reading sibling contents.
    const parts = path.split("/");
    for (let length = 0; length < parts.length; length++) {
      const parent = length ? parts.slice(0, length).join("/") : ".";
      if (parent !== "." && boundaries[parent]?.type === "missing") break;
      const matches = names(join(root, parent)).filter(
        (name) => foldPath(name) === foldPath(parts[length]!),
      );
      if (matches.some((name) => name !== parts[length]))
        throw new ProductError(
          "CASE_CONFLICT",
          `Named scope path has a case-folded or Unicode alias: ${path}.`,
        );
    }
    if (
      targets[path].type !== "file" &&
      targets[path].type !== "missing" &&
      !(
        options.directories?.includes(path) &&
        targets[path].type === "directory"
      )
    )
      throw new ProductError(
        "UNSAFE_TARGET",
        `Discovered targets must be individual regular files or absent files: ${path}.`,
      );
  }
  // Ignore inputs are named by role: the global excludes, the repository's info
  // exclude, and each consulted .gitignore by its project-relative path. Their
  // content state is bound; where they are located is not, so the observation
  // is the same from any checkout of the same content.
  const ignores: Record<string, IgnoreState> = dictionary();
  for (const [role, path] of [
    ["global", globalExclude ? resolve(root, globalExclude) : ""],
    ["info", infoExclude],
  ] as const) {
    if (path === "") {
      ignores[role] = { type: "disabled" };
      continue;
    }
    const state = file(path);
    if (state.type !== "file" && state.type !== "missing")
      throw new ProductError(
        "OBSERVATION_UNSAFE",
        "Ignore inputs must be regular files or absent.",
      );
    ignores[role] = state;
  }
  for (const directory of [
    ...new Set([
      ...directories,
      ...Object.keys(boundaries).filter(
        (path) => boundaries[path]!.type === "directory",
      ),
    ]),
  ].sort()) {
    const path = directory === "." ? ".gitignore" : `${directory}/.gitignore`;
    const state = file(join(root, path));
    if (state.type === "directory")
      throw new ProductError(
        "OBSERVATION_UNSAFE",
        `Cannot read ignore input: ${path}.`,
      );
    ignores[path] =
      state.type === "symlink"
        ? { type: "symlink", sha256: hash(state.target) }
        : state;
  }
  const inventories: Record<string, string[]> = Object.fromEntries(
    [...directories].sort().map((directory) => [directory, []]),
  );
  for (const path of [...new Set([...paths, ...directories])].sort()) {
    budget.check();
    if (path !== "." && inventories[dirname(path)])
      inventories[dirname(path)]!.push(path);
  }
  const evidence = scopeEvidence(files, inventories);
  budget.check();
  return {
    files,
    inventories,
    boundaries,
    targets,
    settings,
    ignores,
    limits,
    evidence,
  };
}

// One bounded discovery observation, as its producers and its retained record
// both hold it.
export type ScopeObservation = ReturnType<typeof observeScope>;
