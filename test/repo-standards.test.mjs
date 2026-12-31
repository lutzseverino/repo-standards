import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { beforeEach, afterEach, test } from "node:test";
import { fileURLToPath } from "node:url";

const tool = fileURLToPath(new URL("../repo-standards.mjs", import.meta.url));
let root, set, project;
for (const role of ["AUTHOR", "COMMITTER"])
  Object.assign(process.env, {
    [`GIT_${role}_NAME`]: "Test",
    [`GIT_${role}_EMAIL`]: "test@example.com",
  });
process.env.GIT_CONFIG_GLOBAL = process.env.GIT_CONFIG_SYSTEM = "/dev/null";

const git = (folder, ...args) =>
  execFileSync("git", ["-C", folder, ...args], { encoding: "utf8" }).trim();
const write = (folder, files) => {
  for (const [path, body] of Object.entries(files)) {
    fs.mkdirSync(join(folder, dirname(path)), { recursive: true });
    fs.writeFileSync(join(folder, path), body);
  }
};
const commit = (folder) => {
  git(folder, "add", "-A");
  git(folder, "commit", "-qm", "change");
};
const release = (version, files = {}) => {
  write(set, files);
  commit(set);
  git(set, "tag", version);
};
const run = (args, options) => {
  const result = spawnSync(process.execPath, [tool, ...args], {
    cwd: project,
    encoding: "utf8",
    ...options,
  });
  return { ...result, out: result.stdout + result.stderr };
};
const update = (...args) => {
  const result = run(["update", ...args]);
  assert.equal(result.status, 0, result.out);
  return result.out;
};
const text = (path) => fs.readFileSync(join(project, path), "utf8");
const has = (path) => fs.existsSync(join(project, path));
const manifest = (profiles, more) => ({
  "standards.json": JSON.stringify({ profiles, ...more }),
});

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "rs-test-")));
  [set, project] = [join(root, "set"), join(root, "project")];
  for (const folder of [set, project]) git(root, "init", "-q", folder);
  write(project, { "README.md": "mine\n" });
  commit(project);
  fs.mkdirSync(join(set, "links"));
  fs.symlinkSync("../../skills/pr", join(set, "links/pr"));
  write(set, { "run.sh": "echo\n", "private.md": "not listed\n" });
  fs.chmodSync(join(set, "run.sh"), 0o755);
  release("v1.0.0", {
    ...manifest({
      basic: {
        files: ["GUIDE.md", "skills", "templates/a.yml -> .github/a.yml"],
      },
      full: { extends: "basic", files: ["run.sh", "links -> .claude/skills"] },
    }),
    "GUIDE.md": "one\ntwo\nthree\nfour\nfive\n",
    "skills/pr/SKILL.md": "pr\n",
    "skills/pr/deep/extra.md": "extra\n",
    "templates/a.yml": "a: 1\n",
  });
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

test("installs a profile with its files, folders, renames, links and programs", () => {
  update(set, "--profile", "full");
  assert.equal(text(".github/a.yml"), "a: 1\n");
  assert.equal(text("skills/pr/deep/extra.md"), "extra\n");
  assert.equal(text(".claude/skills/pr/SKILL.md"), "pr\n");
  assert.ok(fs.statSync(join(project, "run.sh")).mode & 0o100);
  assert.ok(!has("private.md") && !has("standards.json"));
  assert.equal(git(project, "log", "--oneline").split("\n").length, 1);
  commit(project);
  assert.match(update(), /Nothing changed/);
});

test("installs the first profile unless one is named, and remembers it", () => {
  assert.match(update(set), /profile basic/);
  assert.ok(!has("run.sh"));
  commit(project);
  update("--profile", "full");
  commit(project);
  release("v1.1.0", { "run.sh": "echo 2\n" });
  assert.match(update(), /v1.0.0 -> v1.1.0, profile full/);
  assert.equal(text("run.sh"), "echo 2\n");
});

test("picks the newest release by number, or the tag, branch or commit named", () => {
  git(set, "branch", "early");
  release("v1.9.0", { "GUIDE.md": "nine\n" });
  release("v1.10.0", { "GUIDE.md": "ten\n" });
  release("v2.0.0-beta.1", { "GUIDE.md": "beta\n" });
  git(set, "tag", "-fam", "annotated", "v1.10.0", "v1.10.0^{}");
  update(set);
  assert.equal(text("GUIDE.md"), "ten\n");
  for (const [name, body] of [
    ["v1.9.0", "nine\n"],
    ["early", "one\ntwo\nthree\nfour\nfive\n"],
    [git(set, "rev-parse", "HEAD"), "beta\n"],
  ]) {
    commit(project);
    update("--version", name);
    assert.equal(text("GUIDE.md"), body);
  }
});

test("an update changes, adds and removes what the set did, and nothing else", () => {
  update(set);
  commit(project);
  fs.rmSync(join(set, "skills/pr"), { recursive: true });
  release("v2.0.0", { "GUIDE.md": "new\n", "skills/fix/SKILL.md": "fix\n" });
  update();
  assert.equal(text("GUIDE.md"), "new\n");
  assert.equal(text("skills/fix/SKILL.md"), "fix\n");
  assert.ok(!has("skills/pr"), "the emptied folder is gone too");
  assert.equal(text("README.md"), "mine\n");
  const { files, version } = JSON.parse(text(".repo-standards.json"));
  assert.equal(version, "v2.0.0");
  assert.deepEqual(Object.keys(files), [
    ".github/a.yml",
    "GUIDE.md",
    "skills/fix/SKILL.md",
  ]);
});

test("keeps an edit, merges the set's change into it, and marks a conflict", () => {
  update(set);
  write(project, { "GUIDE.md": "ONE\ntwo\nthree\nfour\nfive\n" });
  commit(project);
  release("v1.1.0", { "templates/a.yml": "a: 2\n" });
  update();
  assert.match(text("GUIDE.md"), /^ONE\n/);
  commit(project);

  fs.chmodSync(join(set, "GUIDE.md"), 0o755);
  release("v1.2.0", { "GUIDE.md": "one\ntwo\nthree\nfour\nFIVE\n" });
  assert.match(update(), /Merged with your changes:\n {2}GUIDE.md/);
  assert.equal(text("GUIDE.md"), "ONE\ntwo\nthree\nfour\nFIVE\n");
  assert.ok(fs.statSync(join(project, "GUIDE.md")).mode & 0o100);
  commit(project);

  release("v1.3.0", { "GUIDE.md": "uno\ntwo\nthree\nfour\nFIVE\n" });
  const { status, out } = run(["update"]);
  assert.equal(status, 2);
  assert.match(out, /GUIDE.md: resolve the conflict/);
  assert.match(
    text("GUIDE.md"),
    /<<<<<<< yours\nONE\n=======\nuno\n>>>>>>> v1.3.0/,
  );
});

test("keeps yours and says so when the two can't be merged", () => {
  update(set, "--profile", "full");
  fs.rmSync(join(project, "skills/pr/SKILL.md"));
  fs.rmSync(join(project, ".claude/skills/pr"));
  fs.symlinkSync("elsewhere", join(project, ".claude/skills/pr"));
  write(project, { "run.sh": "mine\n", "GUIDE.md": Buffer.from([0, 1, 2]) });
  commit(project);
  fs.rmSync(join(set, "links/pr"));
  fs.symlinkSync("../../skills/other", join(set, "links/pr"));
  release("v2.0.0", {
    ...manifest({
      full: { files: ["GUIDE.md", "skills", "links -> .claude/skills"] },
    }),
    "GUIDE.md": Buffer.from([0, 9]),
    "skills/pr/SKILL.md": "changed\n",
  });
  const { status, out } = run(["update"]);
  assert.equal(status, 2);
  assert.match(out, /run.sh: left the set, kept/);
  assert.match(out, /SKILL.md: changed in the set, but you deleted it/);
  assert.match(out, /GUIDE.md: changed in the set too, yours is kept/);
  assert.match(
    out,
    /.claude\/skills\/pr: changed in the set too, yours is kept/,
  );
  assert.equal(text("run.sh"), "mine\n");
  assert.ok(!has("skills/pr/SKILL.md"));
  assert.equal(
    fs.readlinkSync(join(project, ".claude/skills/pr")),
    "elsewhere",
  );
  assert.deepEqual([...fs.readFileSync(join(project, "GUIDE.md"))], [0, 1, 2]);
});

test("a first install leaves both texts where a file already existed", () => {
  write(project, { "GUIDE.md": "my guide\n", ".gitignore": ".github/\n" });
  write(project, { ".github/a.yml": "only here\n" });
  commit(project);
  const { status, out } = run(["update", set]);
  assert.equal(status, 2);
  assert.match(text("GUIDE.md"), /my guide[^]*one\ntwo/);
  assert.match(text(".github/a.yml"), /only here/);
  assert.match(out, /Ignored by Git, so not committed:\n {2}.github\/a.yml/);
});

test("refuses before writing anything", () => {
  const refused = (message, ...args) => {
    const { status, out } = run(["update", ...args]);
    assert.equal(status, 1, out);
    assert.match(out, message);
    assert.ok(!has(".repo-standards.json") && !has(".github"));
  };
  refused(/Name a source/);
  refused(/has no v9/, set, "--version", "v9");
  refused(/no profile odd, only basic, full/, set, "--profile", "odd");
  write(project, { "draft.md": "unsaved\n" });
  refused(/Commit or put away/, set);
  commit(project);
  fs.symlinkSync(root, join(project, "skills"));
  commit(project);
  refused(/skills isn't a folder/, set);
  for (const path of [
    "../out",
    ".git/hooks/x",
    "/tmp/x",
    "a/.GIT/x",
    ".repo-standards.json",
  ]) {
    release(`v2.0.${fs.readdirSync(join(set, ".git/refs/tags")).length}`, {
      ...manifest({ basic: { files: ["templates", `GUIDE.md -> ${path}`] } }),
    });
    refused(/unsafe path/, set);
  }
  release("v3.0.0", manifest({ basic: { files: ["templates", "gone.md"] } }));
  refused(/lists gone.md but doesn't have it/, set);
  fs.rmSync(join(set, "standards.json"));
  release("v4.0.0");
  refused(/v4.0.0 has no standards.json/, set);
});

test("status shows what is installed, what changed here and what is newer", () => {
  assert.match(run(["status"]).out, /Nothing is installed/);
  update(set);
  write(project, { "GUIDE.md": "mine\n" });
  fs.rmSync(join(project, "skills/pr/SKILL.md"));
  release("v1.1.0", { "GUIDE.md": "new\n" });
  const { status, out } = run(["status"], { cwd: join(project, "skills") });
  assert.equal(status, 0);
  assert.match(out, /^v1.0.0, profile basic, from /);
  assert.match(out, /Changed here:\n {2}GUIDE.md\n {2}skills\/pr\/SKILL.md\n/);
  assert.match(out, /Newest release: v1.1.0/);
});

test("works with a branch of a set that has no release yet", () => {
  git(set, "branch", "next");
  git(set, "tag", "-d", "v1.0.0");
  update(set, "--version", "next");
  const { status, out } = run(["status"]);
  assert.equal(status, 0);
  assert.match(out, /^next, .*\nNewest release: none yet/);
});

test("follows a set that turns a link or a file into a folder", () => {
  fs.symlinkSync("skills/pr", join(set, "a"));
  const names = { basic: { files: ["a", "b", "skills"] } };
  release("v1.1.0", { ...manifest(names), b: "file\n" });
  update(set);
  commit(project);
  fs.rmSync(join(set, "a"));
  fs.rmSync(join(set, "b"));
  release("v1.2.0", { "a/SKILL.md": "pr\n", "b/c.md": "c\n" });
  update();
  assert.ok(!fs.lstatSync(join(project, "a")).isSymbolicLink());
  assert.equal(text("a/SKILL.md") + text("b/c.md"), "pr\nc\n");
});

test("never deletes through a folder that became a link", () => {
  update(set, "--profile", "full");
  fs.cpSync(join(project, "skills"), join(root, "shared"), { recursive: true });
  fs.rmSync(join(project, "skills"), { recursive: true });
  fs.symlinkSync(join(root, "shared"), join(project, "skills"));
  commit(project);
  release("v1.1.0", manifest({ full: { files: ["GUIDE.md"] } }));
  const { status, out } = run(["update"]);
  assert.equal(status, 2);
  assert.match(out, /skills\/pr\/SKILL.md: left the set, kept/);
  assert.ok(fs.existsSync(join(root, "shared/pr/SKILL.md")));
});

test("runs from standard input, prints the set's notes and leaves nothing behind", () => {
  release(
    "v1.1.0",
    manifest({ basic: { files: ["GUIDE.md"] } }, { notes: "Read this." }),
  );
  const temporary = join(root, "tmp"); // behind a link, as on macOS
  fs.mkdirSync(join(root, "real"));
  fs.symlinkSync("real", temporary);
  const { status, stdout } = spawnSync(
    process.execPath,
    ["-", "update", "../set"],
    {
      cwd: project,
      input: fs.readFileSync(tool),
      encoding: "utf8",
      env: { ...process.env, TMPDIR: temporary },
    },
  );
  assert.equal(status, 0);
  assert.match(stdout, /Read this\./);
  assert.ok(has("GUIDE.md"));
  assert.deepEqual(fs.readdirSync(temporary), []);
});

test("moves a repository over from an older Repo Standards in one update", () => {
  const sha256 = (path) =>
    createHash("sha256")
      .update(fs.readFileSync(join(set, path)))
      .digest("hex");
  const record = (path) => ({
    sha256: sha256(path),
    executable: path === "run.sh",
  });
  const old = git(set, "rev-parse", "HEAD");
  for (const path of ["GUIDE.md", "run.sh", "private.md"])
    fs.cpSync(join(set, path), join(project, path));
  fs.mkdirSync(join(project, ".claude/skills"), { recursive: true });
  for (const name of ["pr", "gone"])
    fs.symlinkSync(
      `../../skills/${name}`,
      join(project, ".claude/skills", name),
    );
  write(project, {
    ".repo-standards/lock.json": JSON.stringify({
      selection: {
        standards: { repository: set, version: "v1.0.0", commit: old },
        profile: "full",
      },
      files: {
        "GUIDE.md": record("GUIDE.md"),
        "run.sh": record("run.sh"),
        "private.md": record("private.md"),
      },
    }),
    ".repo-standards/state.json": JSON.stringify({
      links: {
        ".claude/skills/pr": "../../skills/pr",
        ".claude/skills/gone": "../../skills/gone",
      },
    }),
    ".repo-standards/.gitignore": "/runtime/\n",
    ".repo-standards/runtime/large.js": "ignored\n",
    "docs.md": "see .repo-standards/rules/x.md\n",
    "GUIDE.md": "ONE .repo-standards/x\ntwo\nthree\nfour\nfive\n",
  });
  commit(project);
  assert.match(
    run(["status"]).out,
    /Changed here:\n {2}GUIDE.md\n.*Update to move/,
  );

  const state = text(".repo-standards/state.json");
  write(project, { ".repo-standards/state.json": "{}" }); // before links
  assert.equal(run(["status"]).status, 0);
  write(project, { ".repo-standards/state.json": state });

  release("v2.0.0", { "GUIDE.md": "one\ntwo\nthree\nfour\nFIVE\n" });
  const out = update();
  assert.match(out, /v1.0.0 -> v2.0.0, profile full/);
  assert.match(out, /which is gone:\n {2}GUIDE.md\n {2}docs.md/);
  assert.match(text("GUIDE.md"), /^ONE .*\ntwo\nthree\nfour\nFIVE\n$/);
  assert.ok(!has(".repo-standards") && !has("private.md"));
  assert.deepEqual(fs.readdirSync(join(project, ".claude/skills")), ["pr"]);
  commit(project);
  assert.match(update(), /Nothing changed/);
});
