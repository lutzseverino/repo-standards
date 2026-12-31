import { spawnSync } from "node:child_process";
import {
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
} from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { gitEnvironment, gitObjects, hash } from "./acquisition.js";
import { ProductError } from "./errors.js";
import { probeFailureMessage } from "./probe.js";
import { foldPath } from "./paths.js";

// Read-only observation of the project: files and trees observed without
// following links, target boundaries validated on the way down, and Git run
// without optional locks or repository filters. Every module that reads the
// project, including the reader of a recorded adoption, observes through here.
// It also owns comparing an observed tree's inventory with a planned one.

export interface Blocker {
  code: string;
  message: string;
  path?: string;
}
export interface Content {
  sha256: string;
  executable: boolean;
  encoding: "utf8" | "base64";
  content: string;
}
export type Observation =
  | { type: "missing" }
  | ({ type: "file" } & Content)
  | { type: "directory"; entries: Record<string, Observation> }
  | { type: "symlink"; target: string }
  | { type: "unsafe"; obstacles?: Record<string, Observation> };
// The reported form of an observation. Reports and run records carry each file
// as its SHA-256 hash and executable mode, never its bytes.
export type HashInventory =
  | { type: "missing" }
  | { type: "file"; sha256: string; executable: boolean }
  | { type: "directory"; entries: Record<string, HashInventory> }
  | { type: "symlink"; target: string }
  | { type: "unsafe"; obstacles?: Record<string, HashInventory> };

function hashEntries(entries: Record<string, Observation>) {
  return Object.fromEntries(
    Object.entries(entries).map(([name, child]) => [
      name,
      hashInventory(child),
    ]),
  );
}

export function hashInventory(value: Observation): HashInventory {
  if (value.type === "file")
    return { type: "file", sha256: value.sha256, executable: value.executable };
  if (value.type === "directory")
    return { type: "directory", entries: hashEntries(value.entries) };
  if (value.type === "unsafe")
    return value.obstacles
      ? { type: "unsafe", obstacles: hashEntries(value.obstacles) }
      : { type: "unsafe" };
  return value;
}

export function content(path: string): Content {
  return bytesContent(readFileSync(path), (lstatSync(path).mode & 0o111) !== 0);
}

// Content from its bytes and executable mode, wherever they were read.
export function bytesContent(bytes: Buffer, executable: boolean): Content {
  const utf8 = bytes.toString("utf8");
  const encoding = Buffer.from(utf8).equals(bytes) ? "utf8" : "base64";
  return {
    sha256: hash(bytes),
    executable,
    encoding,
    content: encoding === "utf8" ? utf8 : bytes.toString("base64"),
  };
}

export function observe(
  path: string,
  excluded: ReadonlySet<string> = new Set(),
): Observation {
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink())
      return { type: "symlink", target: readlinkSync(path) };
    if (stat.isFile()) return { type: "file", ...content(path) };
    if (stat.isDirectory())
      return {
        type: "directory",
        entries: excluded.has(path)
          ? {}
          : Object.fromEntries(
              readdirSync(path)
                .sort()
                .flatMap((name) => {
                  const child = observe(join(path, name), excluded);
                  return excluded.has(join(path, name)) &&
                    child.type === "directory"
                    ? []
                    : [[name, child]];
                }),
            ),
      };
    return { type: "unsafe" };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return { type: "missing" };
    throw new ProductError(
      "PROJECT_READ",
      `Cannot safely read project content: ${path}.`,
    );
  }
}

function gitBase(project: string) {
  return [
    "--no-optional-locks",
    "-c",
    "core.fsmonitor=false",
    "-c",
    "core.hooksPath=/dev/null",
    "-c",
    "core.untrackedCache=false",
    "-C",
    project,
  ];
}

const gitProcessEnvironment = () => ({
  ...gitEnvironment(),
  GIT_OPTIONAL_LOCKS: "0",
  // Resolving objects in a partial clone can otherwise launch a promisor
  // fetch, even for rev-parse. The empty protocol whitelist also protects
  // supported older Git versions that do not honor GIT_NO_LAZY_FETCH.
  GIT_ALLOW_PROTOCOL: "",
  GIT_NO_LAZY_FETCH: "1",
});

export function git(
  project: string,
  args: string[],
  input?: string,
  timeout?: number,
) {
  const base = gitBase(project);
  const options = {
    encoding: "utf8" as const,
    env: gitProcessEnvironment(),
    maxBuffer: 32 * 1024 * 1024,
    ...(timeout === undefined ? {} : { timeout }),
    ...(input === undefined ? {} : { input }),
  };
  if (args[0] === "status") {
    // Status can run clean/process filters while refreshing tracked-file hashes.
    // Ask only for configuration names; never execute repository filter commands.
    const filters = spawnSync(
      "git",
      [
        ...base,
        "config",
        "--null",
        "--name-only",
        "--get-regexp",
        "^filter\\..*\\.(clean|smudge|process|required)$",
      ],
      options,
    );
    if (filters.error || (filters.status !== 0 && filters.status !== 1))
      throw new ProductError(
        "PROJECT_READ",
        "Cannot disable Git filters for read-only observation.",
      );
    for (const key of filters.stdout.split("\0").filter(Boolean))
      base.push("-c", `${key}=${key.endsWith(".required") ? "false" : ""}`);
  }
  const result = spawnSync("git", [...base, ...args], options);
  if (result.error)
    throw new ProductError(
      "GIT_REQUIRED",
      "Install Git and inspect an existing Git working tree.",
    );
  return result;
}

// Where Git keeps a file of its own for this working tree. A command asks once:
// the location holds while it runs, and only the location is kept, never what
// the file holds.
const gitPaths = new Map<string, string>();
export function gitPath(root: string, name: string, timeout?: number) {
  const key = `${root}\0${name}`;
  let path = gitPaths.get(key);
  if (path === undefined) {
    const result = git(
      root,
      ["rev-parse", "--git-path", name],
      undefined,
      timeout,
    );
    if (result.status !== 0) return undefined;
    path = resolve(root, result.stdout.replace(/\n$/, ""));
    gitPaths.set(key, path);
  }
  return path;
}

const pathArgumentBytes = 128 * 1024;

// The files a commit holds at or under the given paths, by project path, as Git
// stores them: each regular file's bytes and executable mode, read without
// filters, and any other entry, such as a link, as unsafe.
export function committedFiles(
  project: string,
  commit: string,
  paths: string[],
): Map<string, Observation> {
  const files = new Map<string, Observation>();
  const unreadable = () =>
    new ProductError(
      "PROJECT_READ",
      `Cannot read ${paths.length === 1 ? paths[0] : `${paths.length} paths`} in commit ${commit}.`,
    );
  // Git takes the paths as arguments, whose total size the system limits.
  const queries: string[][] = [];
  let bytes = Infinity;
  for (const path of paths) {
    const size = Buffer.byteLength(path) + 1;
    if (bytes + size > pathArgumentBytes) {
      queries.push([]);
      bytes = 0;
    }
    queries.at(-1)!.push(path);
    bytes += size;
  }
  const entries = queries.flatMap((query) => {
    const listed = git(project, [
      "ls-tree",
      "-r",
      "-z",
      commit,
      "--",
      ...query,
    ]);
    if (listed.status !== 0) throw unreadable();
    return listed.stdout.split("\0").filter(Boolean);
  });
  const blobs: { path: string; object: string; executable: boolean }[] = [];
  for (const entry of entries) {
    const [mode, type, object] = entry.slice(0, entry.indexOf("\t")).split(" ");
    const path = entry.slice(entry.indexOf("\t") + 1);
    // Every path keeps Git's order, whether or not its bytes are read.
    files.set(path, { type: "unsafe" });
    if (type === "blob" && (mode === "100644" || mode === "100755"))
      blobs.push({ path, object: object!, executable: mode === "100755" });
  }
  const objects = gitObjects(
    (option, names) => {
      const result = spawnSync(
        "git",
        [...gitBase(project), "cat-file", option],
        {
          env: gitProcessEnvironment(),
          input: names,
          maxBuffer: 512 * 1024 * 1024,
        },
      );
      if (result.error || result.status !== 0) throw unreadable();
      return result.stdout;
    },
    "blob",
    blobs.map(({ object }) => object),
  );
  let position = 0;
  for (const [, bytes] of objects) {
    const { path, executable } = blobs[position++]!;
    if (!bytes)
      throw new ProductError(
        "PROJECT_READ",
        `Cannot read ${path} in commit ${commit}.`,
      );
    files.set(path, { type: "file", ...bytesContent(bytes, executable) });
  }
  return files;
}

// The Git state that permits a new adoption, shared by inspection and
// selection-question reports that cannot inspect a profile yet.
export function observeGitStart(root: string) {
  const head = git(root, ["rev-parse", "--verify", "HEAD"]);
  const status = git(root, [
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
    "--ignore-submodules=all",
  ]);
  if (status.status !== 0)
    throw new ProductError("PROJECT_READ", "Cannot inspect Git status.");
  const blockers: Blocker[] = [];
  if (head.status !== 0)
    blockers.push({
      code: "NO_COMMIT",
      message: "Create an initial commit before starting adoption.",
    });
  if (status.stdout)
    blockers.push({
      code: "DIRTY_PROJECT",
      message:
        "Commit or reconcile all index, working tree, and untracked changes before starting adoption.",
    });
  const submodules = observeSubmodules(root, blockers);
  return { head, status, blockers, submodules };
}

// Gitlinks belong to the immediate parent's index, independently of whether
// their worktrees exist. Never use .gitmodules or checkout metadata as the
// authority for target boundaries. An observation reads the index once and
// checks every path it covers against that reading.
export interface Submodule {
  path: string;
  commit: string;
}

export function readIndex(root: string, timeout?: number) {
  const index = git(root, ["ls-files", "--stage", "-z"], undefined, timeout);
  if (index.status !== 0)
    throw new ProductError("PROJECT_READ", "Cannot inspect the Git index.");
  const entries = index.stdout.split("\0").filter(Boolean);
  const pathOf = (entry: string) => entry.slice(entry.indexOf("\t") + 1);
  return {
    stdout: index.stdout,
    paths: entries.map(pathOf),
    submodules: entries
      .filter((entry) => entry.startsWith("160000 "))
      .map((entry): Submodule => ({
        path: pathOf(entry),
        commit: entry.split(" ")[1]!,
      })),
  };
}

function observeSubmodules(root: string, blockers: Blocker[]) {
  const states: {
    path: string;
    commit: string;
    head?: string;
    index?: string;
    status?: string;
    hidden?: string[];
  }[] = [];
  function visit(parent: string, prefix: string) {
    for (const entry of readIndex(parent).submodules) {
      const path = prefix + entry.path;
      const state: (typeof states)[number] = { path, commit: entry.commit };
      states.push(state);
      const block = (message: string) =>
        blockers.push({ code: "SUBMODULE_STATE", path, message });
      try {
        const parts = entry.path.split("/");
        if (
          isAbsolute(entry.path) ||
          parts.some((part) => !part || part === "." || part === "..")
        )
          throw new Error("Unsafe gitlink path");
        let directory = parent;
        let missing = false;
        for (const part of parts) {
          directory = join(directory, part);
          const stat = lstatSync(directory, { throwIfNoEntry: false });
          if (!stat) {
            missing = true;
            break;
          }
          if (!stat.isDirectory() || stat.isSymbolicLink())
            throw new Error("Unsafe submodule worktree");
        }
        const metadata = missing
          ? undefined
          : lstatSync(join(directory, ".git"), { throwIfNoEntry: false });
        if (!metadata) {
          block(
            `Initialize submodule ${path} manually with git submodule update --init --recursive -- '${entry.path.replaceAll("'", "'\\''")}' from its parent repository, then inspect again. Adoption never initializes or fetches submodules.`,
          );
          continue;
        }
        if (
          metadata.isSymbolicLink() ||
          (!metadata.isFile() && !metadata.isDirectory())
        )
          throw new Error("Unsafe Git metadata");
        const location = git(directory, ["rev-parse", "--show-toplevel"]);
        if (
          location.status !== 0 ||
          realpathSync(location.stdout.replace(/\n$/, "")) !== directory
        )
          throw new Error("Submodule is not its own worktree");
        const head = git(directory, ["rev-parse", "--verify", "HEAD^{commit}"]);
        const index = git(directory, ["ls-files", "--stage", "-z"]);
        const status = git(directory, [
          "status",
          "--porcelain=v1",
          "-z",
          "--untracked-files=all",
          "--ignore-submodules=all",
        ]);
        if (head.status !== 0 || index.status !== 0 || status.status !== 0)
          throw new Error("Unreadable submodule Git state");
        state.head = head.stdout.trim();
        state.index = index.stdout;
        state.status = status.stdout;
        state.hidden = hiddenIndexPaths(directory);
        if (state.head !== entry.commit)
          block(
            `Check out the commit recorded by the parent gitlink for ${path}, then inspect again; adoption never resets submodules.`,
          );
        if (status.stdout)
          block(
            `Commit or reconcile staged, unstaged and non-ignored untracked changes in submodule ${path}, then inspect again.`,
          );
        if (state.hidden.length)
          block(
            `Clear assume-unchanged or skip-worktree flags in submodule ${path} and reconcile local content, then inspect again; Git status may hide changes.`,
          );
        visit(directory, path + "/");
      } catch {
        block(
          `Cannot safely establish Git state for submodule ${path}. Repair its worktree and Git metadata manually, then inspect again.`,
        );
      }
    }
  }
  visit(root, "");
  return states;
}

export function submoduleTarget(submodules: Submodule[], target: string) {
  const folded = foldPath(target);
  return (
    folded === ".gitmodules" ||
    folded.startsWith(".gitmodules/") ||
    submodules.some(({ path }) => {
      const boundary = foldPath(path);
      return (
        folded === boundary ||
        folded.startsWith(boundary + "/") ||
        boundary.startsWith(folded + "/")
      );
    })
  );
}

// Include staged, unstaged and untracked paths, and both ends of a rename.
export function uncommittedPaths(root: string) {
  const status = git(root, [
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
    "--ignore-submodules=all",
  ]);
  if (status.status !== 0)
    throw new ProductError("PROJECT_READ", "Cannot report actual Git changes.");
  const records = status.stdout.split("\0").filter(Boolean);
  const paths = new Set<string>();
  for (let index = 0; index < records.length; index++) {
    const record = records[index]!;
    paths.add(record.slice(3));
    if (/^[RC]|^.[RC]/.test(record)) paths.add(records[++index]!);
  }
  return paths;
}

// Older Git follows symbolic .gitignore files, whose referent discovery does
// not bind. Gate commands before they can observe repository state.
export function requireSupportedGit(command?: "resume") {
  const timeout = 10_000;
  const result = spawnSync("git", ["--version"], {
    encoding: "utf8",
    env: gitEnvironment(),
    timeout,
  });
  const version = result.stdout
    ?.trim()
    .match(/^git version ((\d+)\.(\d+)(?:\.[^\s]+)?)/);
  if (result.error || result.status !== 0 || !version)
    throw new ProductError(
      "GIT_REQUIRED",
      probeFailureMessage("git --version", result, {
        timeout,
        missingOutput: "version",
        advice:
          "Git 2.32 or newer is required. Install Git and ensure it is on PATH.",
      }),
    );
  if (
    Number(version[2]) < 2 ||
    (Number(version[2]) === 2 && Number(version[3]) < 32)
  ) {
    const requirement =
      command === "resume" ? "resume requires" : "inspect and start require";
    const recovery =
      command === "resume" ? "rerun the resume command" : "inspect again";
    throw new ProductError(
      "GIT_VERSION_UNSUPPORTED",
      `Installed Git ${version[1]} is unsupported; ${requirement} Git 2.32 or newer. Upgrade Git and ${recovery}.`,
    );
  }
}

// Validate the target and its ancestors while observing descendants without
// following their links. Owned runtime trees validate those descendants against
// npm's recorded inventory instead of the author-target no-symlink contract.
// The one link a target may be is the skill link a caller observes as one: the
// target itself, holding exactly the link text the caller passes. It is
// observed as a link, never followed, and its ancestors stay directories.
export function targetBoundaryObservation(
  root: string,
  target: string,
  blockers: Blocker[],
  excluded?: ReadonlySet<string>,
  link?: string,
): Observation {
  let parent = root;
  const parts = target.split("/");
  for (const [index, part] of parts.entries()) {
    try {
      const matches = readdirSync(parent)
        .filter((name) => foldPath(name) === foldPath(part))
        .sort();
      const aliases = matches.filter((name) => name !== part);
      if (aliases.length) {
        blockers.push({
          code: "CASE_CONFLICT",
          path: target,
          message: `Target spelling conflicts with existing ${aliases.join(", ")}.`,
        });
        return {
          type: "unsafe",
          obstacles: Object.fromEntries(
            matches.map((name) => [name, observe(join(parent, name))]),
          ),
        };
      }
      parent = join(parent, part);
      const stat = lstatSync(parent);
      const skillLink =
        link !== undefined &&
        index === parts.length - 1 &&
        stat.isSymbolicLink() &&
        readlinkSync(parent) === link;
      if (
        !skillLink &&
        (stat.isSymbolicLink() ||
          (!stat.isDirectory() && index < parts.length - 1) ||
          (!stat.isDirectory() && !stat.isFile()))
      ) {
        blockers.push({
          code: "UNSAFE_TARGET",
          path: target,
          message:
            "A target or ancestor is a symbolic link, special file, or non-directory ancestor.",
        });
        return {
          type: "unsafe",
          obstacles: { [parts.slice(0, index + 1).join("/")]: observe(parent) },
        };
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT")
        return { type: "missing" };
      throw new ProductError(
        "PROJECT_READ",
        `Cannot inspect target ${target}.`,
      );
    }
  }
  return observe(parent, excluded);
}

export function targetObservation(
  root: string,
  target: string,
  blockers: Blocker[],
  excluded?: ReadonlySet<string>,
  link?: string,
): Observation {
  const observed = targetBoundaryObservation(
    root,
    target,
    blockers,
    excluded,
    link,
  );
  // The boundary returns a link only for an accepted skill link.
  if (
    observed.type === "unsafe" ||
    observed.type === "missing" ||
    observed.type === "symlink"
  )
    return observed;
  function unsafe(value: Observation): boolean {
    return (
      value.type === "symlink" ||
      value.type === "unsafe" ||
      (value.type === "directory" &&
        Object.entries(value.entries).some(
          ([name, child]) => name.toLowerCase() === ".git" || unsafe(child),
        ))
    );
  }
  if (unsafe(observed))
    blockers.push({
      code: "UNSAFE_TARGET",
      path: target,
      message:
        "Target tree contains a symbolic link, special file, or nested Git metadata.",
    });
  return observed;
}

export function inventoryPaths(value: Observation | HashInventory): string[] {
  const result: string[] = [];
  function visit(prefix: string, child: Observation | HashInventory) {
    if (child.type === "file") result.push(prefix);
    else if (child.type === "directory") {
      if (prefix) result.push(prefix + "/");
      for (const [name, entry] of Object.entries<Observation | HashInventory>(
        child.entries,
      ))
        visit(prefix ? `${prefix}/${name}` : name, entry);
    }
  }
  visit("", value);
  return result.sort();
}

// Installed trees have the directories implied by their materialized files.
// An extra empty directory changes that tree even when a file-only inventory
// omits it. Use the same comparison for skills and durable product state.
export function plannedInventory(files: string[]): Set<string> {
  const expected = new Set(files);
  for (const file of files) {
    const parts = file.split("/");
    for (let length = 1; length < parts.length; length++)
      expected.add(parts.slice(0, length).join("/") + "/");
  }
  return expected;
}

export function matchesInventory(value: Observation, files: string[]) {
  return (
    JSON.stringify(inventoryPaths(value)) ===
    JSON.stringify([...plannedInventory(files)].sort())
  );
}

export function hiddenIndexPaths(root: string) {
  const flags = git(root, ["ls-files", "-v", "-z"]);
  if (flags.status !== 0)
    throw new ProductError("PROJECT_READ", "Cannot inspect Git index flags.");
  return flags.stdout
    .split("\0")
    .filter((entry) => /^[a-zS] /.test(entry))
    .map((entry) => entry.slice(2));
}

export function productStateObservation(root: string, blockers: Blocker[]) {
  const directories = ["local", "cache", "runtime/node_modules"].map(
    (path) => `.repo-standards/${path}`,
  );
  const excluded = new Set(directories.map((path) => join(root, path)));
  // Generated descendants do not bind confirmation, but each root must still
  // be a safe directory boundary. Missing ignored directories are allowed.
  for (const path of directories) {
    const value = targetBoundaryObservation(root, path, blockers, excluded);
    if (value.type === "file")
      blockers.push({
        code: "TARGET_TYPE",
        path,
        message: "Generated product state requires a directory at this path.",
      });
  }
  return targetObservation(root, ".repo-standards", blockers, excluded);
}

// The durable product state's inventory, by project path.
export function productInventory(root: string): string[] {
  return inventoryPaths(observeProductState(root)).map(
    (path) => `.repo-standards/${path}`,
  );
}

export function observeProductState(root: string) {
  const blockers: Blocker[] = [];
  const observed = productStateObservation(root, blockers);
  if (blockers.length)
    throw new ProductError(
      "FINAL_INTEGRITY",
      "Unsafe product state.",
      blockers,
    );
  return observed;
}
