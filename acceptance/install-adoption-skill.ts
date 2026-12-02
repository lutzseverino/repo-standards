// Install `adopt-repository-standards` from a published release tag through the
// documented skills CLI route, independently of npm, and record the evidence.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { release } from "node:os";
import { join } from "node:path";
import { adoptionEntry, normalizeText } from "./adoption-entry.ts";
import { installer, skillSession } from "./public-skill.ts";

const args = process.argv.slice(2);
const [version, evidencePath] = args;
if (
  args.length !== 2 ||
  !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version!)
) {
  throw new Error(
    "Usage: node acceptance/install-adoption-skill.ts <published-version> <evidence.json>",
  );
}
if (process.env.NODE_OPTIONS)
  throw new Error(
    "Run adoption skill acceptance without NODE_OPTIONS or acquisition fixtures.",
  );
const name = "adopt-repository-standards";
const resourcePaths = ["SKILL.md", "agents/openai.yaml"];
// The only entries an installed skill may hold, with their types; "." is the skill itself.
const expectedEntries = [
  { path: ".", type: "directory" },
  { path: "agents", type: "directory" },
  ...resourcePaths.map((path) => ({ path, type: "file" })),
].sort((a, b) => a.path.localeCompare(b.path));

// List every entry under the skill without following symbolic links and hash
// its regular files. Each entry is read on its own, so an unreadable one is
// recorded with its error beside everything that could be read.
function inventory(skill: string) {
  const entries: { path: string; type: string }[] = [];
  const resources: { path: string; sha256: string }[] = [];
  const unreadable: { path: string; error: string }[] = [];
  const attempt = (path: string, read: () => void) => {
    try {
      read();
    } catch (error) {
      unreadable.push({
        path,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };
  const type = (entry: {
    isFile(): boolean;
    isDirectory(): boolean;
    isSymbolicLink(): boolean;
  }) =>
    entry.isSymbolicLink()
      ? "symlink"
      : entry.isFile()
        ? "file"
        : entry.isDirectory()
          ? "directory"
          : "other";
  const visit = (path: string, entryType: string) => {
    entries.push({ path, type: entryType });
    if (entryType === "file")
      attempt(path, () =>
        resources.push({
          path,
          sha256: createHash("sha256")
            .update(readFileSync(join(skill, path)))
            .digest("hex"),
        }),
      );
    else if (entryType === "directory")
      attempt(path, () => {
        for (const entry of readdirSync(join(skill, path), {
          withFileTypes: true,
        }))
          visit(join(path, entry.name), type(entry));
      });
  };
  attempt(".", () => visit(".", type(lstatSync(skill))));
  const byPath = (a: { path: string }, b: { path: string }) =>
    a.path.localeCompare(b.path);
  return {
    entries: entries.sort(byPath),
    resources: resources.sort(byPath),
    unreadable: unreadable.sort(byPath),
  };
}
const session = skillSession({
  helper: "acceptance/install-adoption-skill.ts",
  prefix: "repo-standards-adoption-",
  version,
  evidencePath,
});
const { root, workspace, commands, downloads, run } = session;
const skill = session.installed(name);
const installArgs = session.installArgs(session.source(name), name);
let passed = false;
let failure: string | undefined;
let npmVersion: string | undefined;
let installed: ReturnType<typeof inventory> = {
  entries: [],
  resources: [],
  unreadable: [],
};
const releaseResources: typeof installed.resources = [];
const metadata: {
  "disable-model-invocation"?: string | undefined;
  "policy.allow_implicit_invocation"?: string | undefined;
} = {};
try {
  npmVersion = run("npm", ["--version"]);
  run("git", ["--version"]);
  await session.resolveRelease();
  try {
    run("npm", installArgs);
  } finally {
    // Record what the installer left before judging it, also when it fails;
    // the installer's failure stays the one reported.
    installed = inventory(skill);
  }
  assert.deepEqual(
    installed.entries,
    expectedEntries,
    `The installed skill must be a directory holding exactly ${resourcePaths.join(" and ")} as regular files`,
  );
  assert.deepEqual(
    installed.unreadable,
    [],
    "Every installed skill entry must be readable",
  );
  // Compare with the skill at the commit the release tag resolved to.
  for (const { path } of installed.resources) {
    const bytes = await session.download(
      `https://raw.githubusercontent.com/lutzseverino/repo-standards/${session.revision}/skills/${name}/${path}`,
    );
    releaseResources.push({
      path,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    });
  }
  assert.deepEqual(
    installed.resources,
    releaseResources,
    "The installed skill must match the release's skill byte for byte",
  );
  const document = readFileSync(join(skill, "SKILL.md"), "utf8");
  const parts = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(document);
  metadata["disable-model-invocation"] =
    /^disable-model-invocation:[ \t]*(.*?)[ \t]*$/m.exec(parts?.[1] ?? "")?.[1];
  metadata["policy.allow_implicit_invocation"] = policyValue(
    readFileSync(join(skill, "agents/openai.yaml"), "utf8"),
    "allow_implicit_invocation",
  );
  assert.deepEqual(
    metadata,
    {
      "disable-model-invocation": "false",
      "policy.allow_implicit_invocation": "true",
    },
    "The installed skill must allow implicit invocation",
  );
  assert.equal(
    normalizeText(parts?.[2] ?? ""),
    adoptionEntry,
    "The installed skill body must be the approved pointer to adopt",
  );
  assert.deepEqual(
    readdirSync(workspace),
    [],
    "Skill installation must leave its working directory empty",
  );
  session.assertTagUnchanged();
  passed = true;
} catch (error) {
  failure = error instanceof Error ? error.message : String(error);
  throw error;
} finally {
  session.record({
    kind: "public adopt-repository-standards release installation",
    passed,
    failure,
    nextAction: passed ? undefined : session.nextAction,
    root,
    workspace,
    skill,
    tag: `v${version}`,
    skillRevision: session.revision,
    version,
    entries: installed.entries,
    resources: installed.resources,
    unreadable: installed.unreadable,
    releaseResources,
    metadata,
    installer,
    command: ["npm", ...installArgs],
    platform: process.platform,
    arch: process.arch,
    osRelease: release(),
    node: process.version,
    npm: npmVersion,
    installedAt: new Date().toISOString(),
    commands,
    downloads,
    scope:
      "Direct installation from the release tag, its inventory and hashes against the release's skill, invocation metadata and the entry sentence only. No real-agent or skills.sh listing claim. Telemetry disabled.",
  });
}

// Read a direct child of the top-level `policy` mapping in the block-style
// agents/openai.yaml format; a key nested deeper does not count.
function policyValue(yaml: string, key: string) {
  const lines = (
    /^policy:[ \t]*\n((?:[ \t]+.*(?:\n|$)|[ \t]*\n)*)/m.exec(yaml)?.[1] ?? ""
  )
    .split("\n")
    .filter((line) => line.trim() && !line.trimStart().startsWith("#"));
  // The first child sets the mapping's indentation.
  const indent = /^[ \t]*/.exec(lines[0] ?? "")![0];
  const child = lines.find((line) => line.startsWith(`${indent}${key}:`));
  return child?.slice(indent.length + key.length + 1).trim();
}
