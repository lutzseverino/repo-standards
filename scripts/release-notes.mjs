import { readFileSync } from "node:fs";

const { version } = JSON.parse(readFileSync("package.json", "utf8"));
const tag = process.env.TAG;
if (!/^v(0|[1-9]\d*)(\.(0|[1-9]\d*)){2}$/.test(tag) || tag.slice(1) !== version)
  throw new Error(`Expected a vX.Y.Z tag matching package.json (v${version})`);

const sections = readFileSync("CHANGELOG.md", "utf8")
  .replaceAll("\r\n", "\n")
  .split(/^## /m)
  .slice(1)
  .filter((section) => section.split("\n", 1)[0] === version);
const notes = sections[0]
  ?.slice(version.length)
  .replace(/^\s*\n/, "")
  .trimEnd();
if (sections.length !== 1 || !notes)
  throw new Error(
    `Expected one non-empty "## ${version}" section in CHANGELOG.md`,
  );

console.log(`notes=${JSON.stringify(notes)}`);
