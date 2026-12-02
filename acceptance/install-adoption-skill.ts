// Install `adopt-repository-standards` from a published release tag through the
// documented skills CLI route, independently of npm, and record the evidence.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { release } from "node:os";
import { join } from "node:path";
import { adoptionEntry, normalizeText } from "./adoption-entry.ts";
import { installer, inventory, skillSession } from "./public-skill.ts";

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
const releaseResources: ReturnType<typeof inventory> = [];
const metadata: {
  "disable-model-invocation"?: string | undefined;
  "policy.allow_implicit_invocation"?: string | undefined;
} = {};
try {
  npmVersion = run("npm", ["--version"]);
  run("git", ["--version"]);
  await session.resolveRelease();
  run("npm", installArgs);
  const resources = inventory(skill);
  assert.deepEqual(
    resources.map(({ path }) => path).sort(),
    [...resourcePaths].sort(),
    `The installed skill must hold exactly ${resourcePaths.join(" and ")}`,
  );
  // Compare with the skill at the commit the release tag resolved to.
  for (const { path } of resources) {
    const bytes = await session.download(
      `https://raw.githubusercontent.com/lutzseverino/repo-standards/${session.revision}/skills/${name}/${path}`,
    );
    releaseResources.push({
      path,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    });
  }
  assert.deepEqual(
    resources,
    releaseResources,
    "The installed skill must match the release's skill byte for byte",
  );
  const document = readFileSync(join(skill, "SKILL.md"), "utf8");
  const parts = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(document);
  metadata["disable-model-invocation"] =
    /^disable-model-invocation:[ \t]*(.*?)[ \t]*$/m.exec(parts?.[1] ?? "")?.[1];
  const policy = /^policy:[ \t]*\n((?:[ \t]+.*(?:\n|$))*)/m.exec(
    readFileSync(join(skill, "agents/openai.yaml"), "utf8"),
  )?.[1];
  metadata["policy.allow_implicit_invocation"] =
    /^[ \t]+allow_implicit_invocation:[ \t]*(.*?)[ \t]*$/m.exec(
      policy ?? "",
    )?.[1];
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
    resources: existsSync(skill) ? inventory(skill) : [],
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
