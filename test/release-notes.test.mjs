import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(
  new URL("../scripts/release-notes.mjs", import.meta.url),
);

function run(t, tag, version, changelog) {
  const cwd = mkdtempSync(join(tmpdir(), "rs-release-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, "package.json"), JSON.stringify({ version }));
  writeFileSync(join(cwd, "CHANGELOG.md"), changelog);
  return spawnSync(process.execPath, [script], {
    cwd,
    env: { ...process.env, TAG: tag },
    encoding: "utf8",
  });
}

test("passes only the matching section to GitHub as a single output", (t) => {
  const notes =
    '### Fixes\n\n- Keep "quotes" and `$HOME`.\n- Keep line breaks.';
  const result = run(
    t,
    "v0.2.0",
    "0.2.0",
    `Older releases\n\n## 0.2.0\n\n${notes}\n\n## 0.1.0\n\nEarlier.\n`,
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, `notes=${JSON.stringify(notes)}\n`);
});

test("requires a plain vX.Y.Z tag matching the manifest", (t) => {
  for (const [tag, version] of [
    ["v1.2.4", "1.2.3"],
    ["1.2.3", "1.2.3"],
    ["v1.2.3-rc.1", "1.2.3-rc.1"],
    ["v1.02.3", "1.02.3"],
  ]) {
    const result = run(t, tag, version, `## ${version}\n\nNotes.\n`);
    assert.notEqual(result.status, 0, tag);
    assert.match(result.stderr, /tag/i);
    assert.equal(result.stdout, "");
  }
});

test("requires exactly one non-empty, undated section for the tag", (t) => {
  for (const changelog of [
    "## 1.2.30\n\nAnother version.",
    "## 1.2.3 - 2026-01-01\n\nDated.",
    "## 1.2.3\n\n  \n## 1.2.2\n\nEarlier.",
    "## 1.2.3\n\nFirst.\n\n## 1.2.3\n\nSecond.",
  ]) {
    const result = run(t, "v1.2.3", "1.2.3", changelog);
    assert.notEqual(result.status, 0, changelog);
    assert.match(result.stderr, /CHANGELOG.md/);
    assert.equal(result.stdout, "");
  }
});
