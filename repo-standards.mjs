#!/usr/bin/env node
// Puts a published set of files into this repository, and updates it later.
// Git carries the set, and Git shows and undoes what changed here.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";

const LOCK = ".repo-standards.json"; // here: what is installed
const MANIFEST = "standards.json"; // in the set: what each profile installs
const OLD = ".repo-standards"; // where versions up to 13 kept their records
const usage = `repo-standards update [source] [--profile NAME] [--version NAME]
repo-standards status

The source is any Git address or local folder. Later updates remember it.`;

class Stop extends Error {}
const stop = (message) => {
  throw new Stop(message);
};
const git = (args, options) =>
  execFileSync("git", args, { maxBuffer: Infinity, ...options });
const text = (...args) => git(args).toString().trimEnd();
const paths = (output) => output.toString().split("\0").filter(Boolean);
const json = (path) => JSON.parse(fs.readFileSync(path, "utf8"));
const lstat = (path) => fs.lstatSync(path, { throwIfNoEntry: false });
const list = (title, items) => {
  if (items.length) console.log([title, ...items].join("\n  "));
};

/** The folders above a path, outermost first. */
const parents = (path) =>
  path
    .split("/")
    .slice(0, -1)
    .map((_, index, all) => all.slice(0, index + 1).join("/"));
/** The file or link that is where a path needs a folder, if there is one. */
const obstacle = (path) =>
  parents(path).find((parent) => lstat(parent)?.isDirectory() === false);

function read(path) {
  const stat = obstacle(path) ? undefined : lstat(path);
  if (!stat) return undefined;
  if (stat.isSymbolicLink())
    return { kind: "link", body: Buffer.from(fs.readlinkSync(path)) };
  if (!stat.isFile()) return { kind: "folder", body: "" };
  const kind = stat.mode & 0o100 ? "program" : "file";
  return { kind, body: fs.readFileSync(path) };
}
const sum = (body) => createHash("sha256").update(body).digest("hex");
// What the lock records for a file, such as "file 5f3a…".
const id = (file) => file && `${file.kind} ${sum(file.body)}`;

const temporary = [];
/** A commit of a source, checked out in a temporary folder. */
function fetch(source, commit) {
  const folder = fs.mkdtempSync(
    join(fs.realpathSync(tmpdir()), "repo-standards-"),
  );
  temporary.push(folder);
  git(["init", "-q", folder]);
  git(["-C", folder, "fetch", "-q", "--depth=1", "--", source, commit]);
  git(["-C", folder, "-c", "core.autocrlf=false", "checkout", "-q", commit]);
  return { folder, paths: paths(git(["-C", folder, "ls-files", "-z"])) };
}

/** A source's tags and branches with their commits, and its newest release. */
function look(source) {
  const refs = {};
  // An annotated tag's own line comes before the one for its commit, "^{}".
  for (const line of text("ls-remote", "--", source).split("\n")) {
    const [commit, ref] = line.split("\t");
    if (ref) refs[ref.replace("^{}", "")] = commit;
  }
  const [newest] = Object.keys(refs)
    .map((ref) => ref.match(/^refs\/tags\/(v?(\d+)\.(\d+)\.(\d+))$/)?.slice(1))
    .filter(Boolean)
    .sort((a, b) => b[1] - a[1] || b[2] - a[2] || b[3] - a[3]);
  return { refs, newest: newest?.[0] };
}

/** The commit a tag, branch or commit names, or else the newest release. */
function find(source, wanted) {
  const { refs, newest } = look(source);
  const version = wanted ?? newest;
  if (!version)
    stop(
      `${source} has no release, which is a tag such as v1.2.0. Name a branch with --version.`,
    );
  const commit =
    refs[`refs/tags/${version}`] ??
    refs[`refs/heads/${version}`] ??
    (/^[0-9a-f]{40}$/.test(version) ? version : undefined);
  return { version, commit: commit ?? stop(`${source} has no ${version}.`) };
}

/** What a profile installs: each path here with its file in the set. */
function choose(set, version, name) {
  if (!set.paths.includes(MANIFEST))
    stop(
      `${version} has no ${MANIFEST}, so this can't install it. Name another version with --version.`,
    );
  const { profiles, notes } = json(join(set.folder, MANIFEST));
  const profile = name ?? Object.keys(profiles)[0];
  const files = {};
  const add = ({ extends: parent, files: entries }) => {
    if (parent) add(profiles[parent]);
    for (const entry of entries) {
      const [from, to = from] = entry.split(" -> ");
      const found = set.paths.filter((path) =>
        `${path}/`.startsWith(`${from}/`),
      );
      if (!found.length) stop(`${version} lists ${from} but doesn't have it.`);
      for (const path of found)
        files[to + path.slice(from.length)] = read(join(set.folder, path));
    }
  };
  add(
    profiles[profile] ??
      stop(
        `${version} has no profile ${profile}, only ${Object.keys(profiles).join(", ")}.`,
      ),
  );
  return { profile, files, notes };
}

function readLock() {
  if (fs.existsSync(LOCK)) return json(LOCK);
  if (!fs.existsSync(`${OLD}/lock.json`)) return undefined;
  const { selection, files: records } = json(`${OLD}/lock.json`);
  const { repository: source, version, commit } = selection.standards;
  const files = {};
  for (const [path, { sha256, executable }] of Object.entries(records))
    files[path] = `${executable ? "program" : "file"} ${sha256}`;
  for (const [path, to] of Object.entries(
    json(`${OLD}/state.json`).links ?? {},
  ))
    files[path] = `link ${sum(to)}`;
  return { source, version, commit, profile: selection.profile, files };
}

/** The paths a Git search prints. It exits with 1 when it finds none. */
function search(args, input) {
  try {
    return paths(git(args, { input }));
  } catch (error) {
    if (error.status === 1) return [];
    throw error;
  }
}

/** Deletes a file, and the folders that leaves empty. */
function remove(path) {
  fs.rmSync(path, { force: true });
  for (let folder = dirname(path); folder !== "."; folder = dirname(folder)) {
    if (!lstat(folder)) continue;
    if (fs.readdirSync(folder).length) return;
    fs.rmdirSync(folder);
  }
}

function status() {
  const lock = readLock() ?? stop(`Nothing is installed here.\n\n${usage}`);
  console.log(`${lock.version}, profile ${lock.profile}, from ${lock.source}`);
  const edited = Object.keys(lock.files).filter(
    (path) => id(read(path)) !== lock.files[path],
  );
  list("Changed here:", edited);
  if (!fs.existsSync(LOCK))
    console.log(
      "An older Repo Standards installed it. Update to move it over.",
    );
  console.log(`Newest release: ${look(lock.source).newest ?? "none yet"}`);
}

/** Refuses a path outside the repository, or behind a link or file in it. */
function check(path, files, leaving) {
  const parts = path.split("/");
  if (path === LOCK || parts.some((part) => /^(|\.|\.\.|\.git)$/i.test(part)))
    stop(`The set asks for an unsafe path: ${path}`);
  const blocked = obstacle(path);
  const clash = parents(path).find((parent) => files[parent]);
  if (clash || (blocked && !leaving.includes(blocked)))
    stop(`${path} can't be installed, as ${clash ?? blocked} isn't a folder.`);
}

/** Merges the set's change into an edited file, as Git merges branches. */
function merge(path, before, theirs, version) {
  const folder = temporary[0];
  const [base, next] = [join(folder, ".git/base"), join(folder, ".git/next")];
  fs.writeFileSync(base, before);
  fs.writeFileSync(next, theirs);
  const labels = ["-L", "yours", "-L", "before", "-L", version];
  const args = ["merge-file", "-q", ...labels, `./${path}`, base, next];
  try {
    git(args, { stdio: "ignore" });
    return "merged";
  } catch ({ status }) {
    return status > 0 && status < 128 ? "conflict" : "refused"; // not text
  }
}

function update(address, options) {
  if (text("status", "--porcelain", "--untracked-files"))
    stop(
      "Commit or put away your changes first, so Git can show and undo the update.",
    );
  const moving = !fs.existsSync(LOCK) && fs.existsSync(`${OLD}/lock.json`);
  const lock = readLock() ?? { files: {} };
  const source = address ?? lock.source ?? stop(`Name a source.\n\n${usage}`);
  const { version, commit } = find(source, options.version);
  const set = fetch(source, commit);
  const name = options.profile ?? lock.profile;
  const { profile, files, notes } = choose(set, version, name);

  const installed = Object.keys(lock.files);
  const edited = installed.filter(
    (path) => id(read(path)) !== lock.files[path],
  );
  const dropped = installed.filter((path) => !files[path]);
  const leaving = dropped.filter((path) => !edited.includes(path));
  for (const path of Object.keys(files)) check(path, files, leaving);
  // What the set changed since the last update and isn't the same here already.
  const due = Object.keys(files).filter((path) => {
    const wanted = id(files[path]);
    return wanted !== lock.files[path] && wanted !== id(read(path));
  });
  const before = {};
  if (due.some((path) => edited.includes(path))) {
    const old = fetch(lock.source, lock.commit);
    for (const path of old.paths) {
      const { body } = read(join(old.folder, path));
      before[sum(body)] = body;
    }
  }

  // Everything is known by now, and nothing here has been written yet.
  const merged = [];
  const attention = dropped
    .filter((path) => edited.includes(path) && lstat(path))
    .map((path) => `${path}: left the set, kept because you changed it`);
  for (const path of leaving) remove(path);
  for (const path of due) {
    const { kind, body } = files[path];
    const mine = read(path);
    if (mine && (edited.includes(path) || !lock.files[path])) {
      const base = before[lock.files[path]?.split(" ")[1]] ?? "";
      const files = [kind, mine.kind].every((one) => /file|program/.test(one));
      const result = files ? merge(path, base, body, version) : "refused";
      // Git merges the text, not whether it can be run.
      if (files && mine.kind === lock.files[path]?.split(" ")[0])
        fs.chmodSync(path, kind === "program" ? 0o755 : 0o644);
      if (result === "merged") merged.push(path);
      else if (result === "conflict")
        attention.push(`${path}: resolve the conflict`);
      else attention.push(`${path}: changed in the set too, yours is kept`);
    } else if (!mine && lock.files[path]) {
      attention.push(`${path}: changed in the set, but you deleted it`);
    } else {
      fs.mkdirSync(dirname(path), { recursive: true });
      fs.rmSync(path, { force: true });
      if (kind === "link") fs.symlinkSync(body.toString(), path);
      else
        fs.writeFileSync(path, body, { mode: kind === "file" ? 0o644 : 0o755 });
    }
  }
  const ids = Object.keys(files)
    .sort()
    .map((path) => [path, id(files[path])]);
  const next = {
    source,
    version,
    commit,
    profile,
    files: Object.fromEntries(ids),
  };
  fs.writeFileSync(LOCK, `${JSON.stringify(next, null, 2)}\n`);

  console.log(`${lock.version ?? "nothing"} -> ${version}, profile ${profile}`);
  list("Merged with your changes:", merged);
  list("Look at:", attention);
  list(
    "Ignored by Git, so not committed:",
    search(["check-ignore", "-z", "--stdin"], [LOCK, ...due].join("\0")),
  );
  if (moving) {
    // What's left is the older version's own, unless someone edited a file there.
    if (!edited.some((path) => path.startsWith(`${OLD}/`)))
      fs.rmSync(OLD, { recursive: true, force: true });
    list(
      `Still mention ${OLD}/, which is gone:`,
      search(["grep", "-lzF", `${OLD}/`]).filter(
        (path) => id(read(path)) !== id(files[path]),
      ),
    );
  }
  if (notes) console.log(notes);
  console.log(
    text("status", "--porcelain")
      ? "Review with git status and git diff. Undo with git restore . && git clean -fd"
      : "Nothing changed.",
  );
  if (attention.length) process.exitCode = 2;
}

try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      profile: { type: "string" },
      version: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  const [command, address, ...extra] = positionals;
  const source = fs.existsSync(address ?? "") ? resolve(address) : address;
  if (values.help) console.log(usage);
  else if (extra.length || !["update", "status"].includes(command)) stop(usage);
  else {
    process.chdir(text("rev-parse", "--show-toplevel"));
    if (command === "update") update(source, values);
    else status();
  }
} catch (error) {
  process.exitCode = 1;
  // A failed Git command has already printed why.
  const expected = error instanceof Stop || /^ERR_PARSE/.test(error.code);
  if (expected) console.error(error.message);
  else if (!error.status) throw error;
} finally {
  for (const folder of temporary) fs.rmSync(folder, { recursive: true });
}
