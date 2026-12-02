// With no arguments, prepare a local candidate. With a version and evidence
// path, acquire the public release. Neither mode creates author decisions.
import assert from "node:assert/strict";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { release } from "node:os";
import { join, resolve } from "node:path";
import { installer, inventory, skillSession } from "./public-skill.ts";

const args = process.argv.slice(2);
const [version, evidencePath] = args;
if (
  args.length !== 0 &&
  (args.length !== 2 ||
    !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version!))
) {
  throw new Error(
    "Usage: node acceptance/prepare-author.ts [<published-version> <evidence.json>]",
  );
}
if (process.env.NODE_OPTIONS)
  throw new Error(
    "Run author acceptance without NODE_OPTIONS or acquisition fixtures.",
  );
const session = skillSession({
  helper: "acceptance/prepare-author.ts",
  prefix: "repo-standards-author-",
  version,
  evidencePath,
});
const { root, isolatedHome, workspace, commands, downloads, run } = session;
const catalog = join(root, "candidate");
const skill = session.installed("author-standards");
const source = version ? session.source("author-standards") : catalog;
const installArgs = session.installArgs(source, "author-standards");
let passed = false;
let failure: string | undefined;
let cli: string | undefined;
let distribution: unknown;
let documents: ReturnType<typeof inventory> = [];
let npmVersion: string | undefined;
try {
  npmVersion = run("npm", ["--version"]);
  run("git", ["--version"]);
  if (version) {
    await session.resolveRelease();
  } else {
    mkdirSync(catalog);
    cpSync(
      resolve("skills/author-standards"),
      join(catalog, "author-standards"),
      { recursive: true },
    );
  }
  run("npm", installArgs);
  writeFileSync(join(root, "installation.txt"), commands.at(-1)!.stdout + "\n");
  if (!version) rmSync(catalog, { recursive: true });
  for (const resource of [
    "SKILL.md",
    "references/cli.md",
    "references/profiles.md",
    "references/operations.md",
    "references/revision.md",
  ]) {
    assert.ok(
      readFileSync(join(skill, resource)).length > 0,
      `Required standalone resource: ${resource}`,
    );
  }
  assert.deepEqual(
    readdirSync(workspace),
    [],
    "Skill installation must leave the authoring workspace empty",
  );
  assert.equal(
    existsSync(join(isolatedHome, ".agents/skills/repository-standards")),
    false,
  );
  if (version) {
    // Follow the installed guide; the CLI/docs live outside both skill and workspace.
    const guide = readFileSync(join(skill, "references/cli.md"), "utf8");
    const compatibleVersion =
      /@lutzseverino\/repo-standards@(\d+\.\d+\.\d+)/.exec(guide)?.[1];
    assert.equal(
      compatibleVersion,
      version,
      "The guide must acquire this release and matching contracts",
    );
    const installation = join(root, "cli");
    const metadata = JSON.parse(
      run("npm", [
        "view",
        `@lutzseverino/repo-standards@${version}`,
        "dist",
        "--json",
      ]),
    ) as { integrity: string };
    distribution = metadata;
    run("npm", [
      "install",
      "--prefix",
      installation,
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "--save-exact",
      `@lutzseverino/repo-standards@${compatibleVersion}`,
    ]);
    cli = join(installation, "node_modules/.bin/repo-standards");
    assert.equal(run(cli, ["--version"]), version);
    const installed = join(
      installation,
      "node_modules/@lutzseverino/repo-standards",
    );
    const lock = JSON.parse(
      readFileSync(join(installation, "package-lock.json"), "utf8"),
    ) as {
      packages: {
        "node_modules/@lutzseverino/repo-standards": { integrity: string };
      };
    };
    assert.equal(
      lock.packages["node_modules/@lutzseverino/repo-standards"].integrity,
      metadata.integrity,
    );
    const bundle = (await session.downloadJson(
      `https://github.com/lutzseverino/repo-standards/releases/download/v${version}/release.json`,
    )) as { version: string; integrity: string };
    assert.equal(bundle.version, version);
    assert.equal(bundle.integrity, metadata.integrity);
    assert.deepEqual(
      inventory(skill),
      inventory(join(installed, "skills/author-standards")),
      "Conventional skill installation must match the published npm release",
    );
    for (const document of [
      "reference/author-format.md",
      "reference/script-protocol.md",
      "guides/author-a-source.md",
    ]) {
      assert.ok(
        readFileSync(join(installed, "docs/usage", document)).length > 0,
      );
    }
    documents = inventory(join(installed, "docs"));
    for (const author of ["alice", "mira"]) {
      assert.equal(
        (
          JSON.parse(
            run(cli, [
              "source",
              "validate",
              join(installed, "examples", author),
              "--json",
            ]),
          ) as { valid: boolean }
        ).valid,
        true,
      );
    }
    session.assertTagUnchanged();
    assert.deepEqual(readdirSync(workspace), []);
  }
  passed = true;
} catch (error) {
  failure = error instanceof Error ? error.message : String(error);
  throw error;
} finally {
  session.record({
    kind: version
      ? "public author-standards release installation"
      : "local author-standards candidate installation",
    passed,
    failure,
    nextAction: passed ? undefined : session.nextAction,
    root,
    workspace,
    skill,
    resources: existsSync(skill) ? inventory(skill) : [],
    installer,
    command: ["npm", ...installArgs],
    skillRevision: session.revision,
    version,
    cli,
    distribution,
    documents,
    platform: process.platform,
    arch: process.arch,
    osRelease: release(),
    node: process.version,
    npm: npmVersion,
    installedAt: new Date().toISOString(),
    commands,
    downloads,
    scope:
      "Installation, resources, matching CLI/docs and example validation only. No real-agent or skills.sh listing claim. Telemetry disabled.",
  });
}
