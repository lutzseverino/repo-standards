import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { parse } from "yaml";
import { fixture, question, readmeSource, source } from "./adopt-fixture.ts";
import { installCli, snapshot } from "./installed-cli.ts";

import type { ErrorReport, Lock, Run, Status } from "./json-reports.ts";
import {
  commit,
  git,
  inspectionArgs,
  manifest,
  startArgs,
} from "./remote-fixture.ts";

const cli = installCli();
after(() => cli.close());

test("adopt records one login per role with the original spelling", async (t) => {
  const f = await fixture(
    t,
    cli,
    {},
    { project: { "README.md": "Project\n" } },
  );
  const adopted = f.adopt([
    source,
    "--account",
    "runner=Runner_1",
    "--account",
    "factory=Build-Bot[bot]",
    "--account",
    "deploy-observer=Managed_User",
  ]);
  assert.equal(adopted.report.outcome, "complete", adopted.result.stdout);
  const selection = parse(
    readFileSync(join(f.root, ".repo-standards/selection.yaml"), "utf8"),
  ) as { accounts: object };
  assert.deepEqual(Object.entries(selection.accounts), [
    ["deploy-observer", "Managed_User"],
    ["factory", "Build-Bot[bot]"],
    ["runner", "Runner_1"],
  ]);
});

test("updates apply per-role patches, preserve recorded accounts headlessly, and omit an empty map", async (t) => {
  const f = await fixture(
    t,
    cli,
    {},
    { project: { "README.md": "Project\n" } },
  );
  const initial = f.adopt([
    source,
    "--account",
    "runner=Runner_1",
    "--account",
    "factory=Build-Bot[bot]",
  ]);
  assert.equal(initial.report.outcome, "complete", initial.result.stdout);
  commit(f.root);
  const update = ["--standards-version", "v1.0.0"];
  const headless = f.adopt(["--headless", ...update]);
  assert.equal(headless.report.outcome, "complete", headless.result.stdout);
  assert.deepEqual(headless.report.selection.accounts, {
    factory: "Build-Bot[bot]",
    runner: "Runner_1",
  });
  assert.equal(headless.report.changedAccounts, undefined);
  if (git(f.root, "status", "--porcelain")) commit(f.root);
  const before = snapshot(f.root);
  const reject = (args: string[], code: string) => {
    const { result, report } = f.json<ErrorReport>([
      "adopt",
      ...update,
      ...args,
      "--json",
    ]);
    assert.equal(result.status, code === "USAGE" ? 2 : 1, result.stdout);
    assert.equal(report.errors[0]?.code, code, result.stdout);
    assert.deepEqual(snapshot(f.root), before);
  };
  reject(
    ["--account", "factory=Attested", "--account", "unknown="],
    "UNKNOWN_ACCOUNT_ROLE",
  );
  reject(
    ["--account", "runner=Runner_1", "--account", "runner=Runner_1"],
    "INVALID_ACCOUNT",
  );
  for (const bad of [
    "bad_role=User",
    "runner=_User",
    "runner=User-",
    "runner=User\n",
    "runner=User[Bot]",
  ])
    reject(["--account", bad], "INVALID_ACCOUNT");
  reject(["--headless", "--account", "runner="], "USAGE");
  reject(["--headless", "--answers", f.answersPath], "USAGE");
  const replaced = f.adopt([...update, "--account", "factory=New-Builder"]);
  assert.equal(replaced.report.outcome, "complete", replaced.result.stdout);
  assert.deepEqual(replaced.report.selection.accounts, {
    factory: "New-Builder",
    runner: "Runner_1",
  });
  assert.deepEqual(replaced.report.changedAccounts, ["factory"]);
  assert.match(
    replaced.report.inspection!.summary,
    /Changed account roles: `factory`/,
  );
  commit(f.root);
  // The recorded version can be updated with retained inputs when its source
  // is unavailable. Answers and flags both contribute exactly one deletion.
  for (const url of Object.keys(f.remote.responses))
    delete f.remote.responses[url];
  f.remote.save();
  writeFileSync(
    f.answersPath,
    JSON.stringify({
      format: "repo-standards/answers/v3",
      source,
      questions: [
        { id: "version", answer: "v1.0.0" },
        { id: "profile", answer: "work" },
        { id: "accounts", answer: { runner: "" } },
      ],
    }),
  );
  const removed = f.adopt([
    "--answers",
    f.answersPath,
    "--account",
    "factory=",
  ]);
  assert.equal(removed.report.outcome, "complete", removed.result.stdout);
  assert.deepEqual(removed.report.changedAccounts, ["factory", "runner"]);
  assert.equal(removed.report.selection.accounts, undefined);
  assert.doesNotMatch(
    readFileSync(join(f.root, ".repo-standards/selection.yaml"), "utf8"),
    /accounts:/,
  );
  const { report } = f.json<Status>(["status", "--json"]);
  assert.equal(report.selection?.accounts, undefined);
});

test("accounts answers are discoverable early, merge by role, and keep an active selection fixed", async (t) => {
  const f = await fixture(
    t,
    cli,
    { "project-readme": readmeSource("unused")["project-readme"] },
    {
      profiles: { work: {}, personal: {} },
    },
  );
  const template = f.adopt([source]);
  assert.equal(template.report.answers.format, "repo-standards/answers/v3");
  assert.deepEqual(template.report.missing, ["profile"]);
  assert.deepEqual(question(template.report, "accounts").details, {});
  assert.equal(question(template.report, "accounts").answer, null);
  const answers = f.answer(template.report.answers, {
    profile: "work",
    accounts: { factory: "Build-Bot[bot]" },
  });
  const conflicting = f.json<ErrorReport>([
    "adopt",
    ...answers,
    "--account",
    "factory=Another",
    "--json",
  ]);
  assert.equal(conflicting.report.errors[0]?.code, "USAGE");
  assert.equal(existsSync(join(f.root, ".repo-standards")), false);
  const original = readFileSync(f.answersPath, "utf8");
  writeFileSync(
    f.answersPath,
    original.replace(
      '"factory":"Build-Bot[bot]"',
      '"factory":"Build-Bot[bot]","factory":"Build-Bot[bot]"',
    ),
  );
  const duplicate = f.json<ErrorReport>(["adopt", ...answers, "--json"]);
  assert.equal(duplicate.report.errors[0]?.code, "ANSWERS_FORMAT");
  assert.equal(existsSync(join(f.root, ".repo-standards")), false);
  writeFileSync(f.answersPath, original);
  const started = f.adopt([
    ...answers,
    "--account",
    "factory=Build-Bot[bot]",
    "--account",
    "runner=Runner_1",
  ]);
  assert.equal(started.report.outcome, "contextual", started.result.stdout);
  const accounts = { factory: "Build-Bot[bot]", runner: "Runner_1" };
  assert.deepEqual(started.report.selection.accounts, accounts);
  assert.deepEqual(question(started.report, "accounts").details, accounts);
  assert.deepEqual(started.report.missing, ["assessment:project-readme"]);
  const active = f.json<ErrorReport>([
    "adopt",
    ...f.answer(started.report.answers, { accounts: { factory: "New" } }),
    "--json",
  ]);
  assert.equal(active.report.errors[0]?.code, "ACTIVE_RUN");
  for (const answer of [{}, null, { factory: accounts.factory }]) {
    const continuing = f.adopt(
      f.answer(started.report.answers, { accounts: answer }),
    );
    assert.equal(continuing.report.run?.id, started.report.run?.id);
    assert.deepEqual(continuing.report.selection.accounts, accounts);
  }
  writeFileSync(join(f.root, "README.md"), "# Project\n");
  const complete = f.adopt(
    f.answer(started.report.answers, {
      "assessment:project-readme": {
        status: "satisfied",
        explanation: "The README has its heading.",
        evidence: ["README.md begins with # Project."],
      },
    }),
  );
  assert.equal(complete.report.outcome, "complete", complete.result.stdout);
  assert.deepEqual(complete.report.selection.accounts, accounts);
});

test("public inspect and start bind account identity and retained commands reject overrides", async (t) => {
  const f = await fixture(
    t,
    cli,
    {},
    { project: { "README.md": "Project\n" } },
  );
  const flag = ["--account", "constructor=Build-Bot[bot]"];
  const assertError = (args: string[], code: string) => {
    const { result, report } = f.json<ErrorReport>(args);
    assert.equal(result.status, code === "USAGE" ? 2 : 1, result.stdout);
    assert.equal(report.errors[0]?.code, code, result.stdout);
  };
  for (const cmd of ["inspect", "start"]) {
    const option = cmd === "start" ? ["--identity", "sha256:example"] : [];
    assertError([cmd, ...option, ...flag, "--json"], "USAGE");
    assertError(
      [cmd, ...option, "--source", source, ...flag, "--json"],
      "USAGE",
    );
  }
  const empty = f.inspect();
  const args = [...inspectionArgs, ...flag];
  const withAccounts = f.inspect(args);
  assert.equal(empty.selection.accounts, undefined);
  assert.deepEqual(withAccounts.selection.accounts, {
    constructor: "Build-Bot[bot]",
  });
  assert.notEqual(withAccounts.identity, empty.identity);
  assertError(startArgs(empty.identity, args), "STALE_INSPECTION");
  assert.equal(existsSync(join(f.root, ".repo-standards")), false);
  const { report } = f.json<Run>(startArgs(withAccounts.identity, args));
  assert.equal(report.outcome, "complete");
  commit(f.root);
  assert.deepEqual(f.inspect(["inspect", "--json"]).selection.accounts, {
    constructor: "Build-Bot[bot]",
  });
  const lockPath = join(f.root, ".repo-standards/lock.json");
  const lock = JSON.parse(readFileSync(lockPath, "utf8")) as Lock;
  assert.equal(lock.format, "repo-standards/lock/v4");
  assert.deepEqual(lock.selection.accounts, report.selection.accounts);
  lock.selection.accounts = { constructor: "Other" };
  writeFileSync(lockPath, JSON.stringify(lock));
  const rejected = f.json<ErrorReport>(["status", "--json"]);
  assert.equal(rejected.result.status, 1, rejected.result.stdout);
  assert.equal(rejected.report.errors[0]?.code, "STATE_INTEGRITY");
  assert.match(
    rejected.report.errors[0].message,
    /accounts differ from the integrity lock/,
  );
});

test("headless keeps the complete selection after abandonment and explicit retry repeats a staged deletion", async (t) => {
  const f = await fixture(
    t,
    cli,
    {},
    { project: { "README.md": "# Project\n" } },
  );
  const initial = f.adopt([source]);
  assert.equal(initial.report.outcome, "complete", initial.result.stdout);
  const lockPath = join(f.root, ".repo-standards/lock.json");
  const lock = JSON.parse(readFileSync(lockPath, "utf8")) as Lock;
  lock.format = "repo-standards/lock/v3";
  writeFileSync(lockPath, JSON.stringify(lock));
  commit(f.root);

  const selected = f.adopt([
    "--standards-version",
    "v1.0.0",
    "--account",
    "factory=Alpha",
    "--account",
    "runner=Run1",
  ]);
  assert.equal(selected.report.outcome, "complete", selected.result.stdout);
  assert.deepEqual(selected.report.selection.accounts, {
    factory: "Alpha",
    runner: "Run1",
  });
  assert.equal(
    (JSON.parse(readFileSync(lockPath, "utf8")) as Lock).format,
    "repo-standards/lock/v4",
  );
  commit(f.root);

  f.remote.addVersion(
    "v1.1.0",
    manifest({ "project-readme": readmeSource("unused")["project-readme"] }),
  );
  f.releases("v1.1.0", "v1.0.0");
  const version = ["--standards-version", "v1.1.0"];
  const patch = ["--account", "factory=Beta", "--account", "runner="];
  const staged = f.adopt([...version, ...patch]);
  assert.equal(staged.report.outcome, "contextual", staged.result.stdout);
  assert.deepEqual(staged.report.selection.accounts, { factory: "Beta" });
  const abandon = f.json<Run>(["abandon", "--json"]);
  assert.equal(abandon.result.status, 0, abandon.result.stdout);
  const before = snapshot(f.root);

  const headless = f.adopt(["--headless", ...version]);
  assert.equal(headless.report.outcome, "blocked", headless.result.stdout);
  assert.deepEqual(headless.report.selection.accounts, {
    factory: "Alpha",
    runner: "Run1",
  });
  assert.equal(headless.report.changedAccounts, undefined);
  assert.deepEqual(snapshot(f.root), before);

  const replayed = f.adopt([...version, ...patch]);
  assert.equal(replayed.report.outcome, "contextual", replayed.result.stdout);
  assert.deepEqual(replayed.report.selection.accounts, { factory: "Beta" });
  assert.deepEqual(replayed.report.changedAccounts, ["factory", "runner"]);
  const { active } = f.json<Status>(["status", "--json"]).report;
  assert.equal(active?.startInput?.kind, "public");
  assert.doesNotMatch(JSON.stringify(active.startInput), /accountPatch/);
});
