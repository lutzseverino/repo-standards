// Isolated acquisition of a product skill through the documented skills CLI
// route, shared by the public skill installation helpers. Each helper keeps
// its own skill-specific assertions and evidence fields.
// Seam (wrapped): public skill acquisition; consumers: 2 (author, adoption); a third proposes extraction.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";

// The installer version and route that the installation guide documents.
export const installer = "skills@1.5.25";
const repository = "lutzseverino/repo-standards";

export function inventory(directory: string) {
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => {
      const path = join(entry.parentPath, entry.name);
      return {
        path: path.slice(directory.length + 1),
        sha256: createHash("sha256").update(readFileSync(path)).digest("hex"),
      };
    })
    .sort((a, b) => a.path.localeCompare(b.path));
}

export function skillSession(options: {
  // The helper's path relative to the checkout, for its retry command.
  helper: string;
  prefix: string;
  version?: string | undefined;
  evidencePath?: string | undefined;
}) {
  const { helper, version, evidencePath } = options;
  // npm lockfile keys depend on a canonical prefix (macOS /var aliases /private/var).
  const root = realpathSync(mkdtempSync(join(tmpdir(), options.prefix)));
  const isolatedHome = join(root, "home");
  const workspace = join(root, "workspace");
  for (const directory of [isolatedHome, workspace]) mkdirSync(directory);
  const configuration = join(root, "empty.npmrc");
  const globalConfiguration = join(root, "global.npmrc");
  writeFileSync(configuration, "");
  writeFileSync(globalConfiguration, "");
  // These settings apply only to child processes, isolating global destinations.
  const env = {
    ...process.env,
    HOME: isolatedHome,
    CODEX_HOME: join(isolatedHome, ".codex"),
    XDG_CONFIG_HOME: join(isolatedHome, ".config"),
    XDG_CACHE_HOME: join(root, "cache"),
    npm_config_userconfig: configuration,
    npm_config_globalconfig: globalConfiguration,
    npm_config_registry: "https://registry.npmjs.org/",
    npm_config_cache: join(root, "npm-cache"),
    DISABLE_TELEMETRY: "1",
    NO_COLOR: "1",
  };
  const commands: {
    executable: string;
    args: string[];
    status: number | null;
    stdout: string;
    stderr: string;
  }[] = [];
  const downloads: {
    url: string;
    status: number | null;
    sha256?: string;
    headers: Record<string, string>;
  }[] = [];
  const retry = [
    "node",
    helper,
    ...(version
      ? [version, `${resolve(evidencePath!)}.retry-${Date.now()}.json`]
      : []),
  ]
    .map((value) => `'${value.replaceAll("'", "'\\''")}'`)
    .join(" ");
  const session = {
    root,
    isolatedHome,
    workspace,
    env,
    commands,
    downloads,
    // Replaced by a wait-until action when a public service reports a delay.
    nextAction: `Inspect the failure evidence, correct the cause, then rerun with a new evidence path: ${retry}`,
    // The commit the release tag resolved to before installation.
    revision: undefined as string | undefined,
    run: (executable: string, commandArgs: string[]) => {
      const result = spawnSync(executable, commandArgs, {
        cwd: workspace,
        env,
        encoding: "utf8",
        timeout: 300_000,
        maxBuffer: 32 * 1024 * 1024,
      });
      commands.push({
        executable,
        args: commandArgs,
        status: result.status,
        stdout: stripVTControlCharacters(result.stdout ?? ""),
        stderr: stripVTControlCharacters(result.stderr ?? ""),
      });
      if (result.error) throw result.error;
      assert.equal(result.status, 0, result.stdout + result.stderr);
      return result.stdout.trim();
    },
    // Keeps selected response headers only, never response bodies or cookies.
    download: async (url: string) => {
      let response: Response;
      try {
        response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
      } catch {
        downloads.push({ url, status: null, headers: {} });
        throw new Error(`Cannot reach public release metadata: ${url}`);
      }
      const headers = Object.fromEntries(
        [
          "date",
          "retry-after",
          "x-ratelimit-limit",
          "x-ratelimit-remaining",
          "x-ratelimit-reset",
          "x-ratelimit-resource",
          "x-github-request-id",
        ].flatMap((name) =>
          response.headers.has(name)
            ? [[name, response.headers.get(name)!]]
            : [],
        ),
      );
      const download: (typeof downloads)[number] = {
        url,
        status: response.status,
        headers,
      };
      downloads.push(download);
      if (response.status !== 200) {
        if ([403, 429].includes(response.status)) {
          const primaryReset =
            headers["x-ratelimit-remaining"] === "0" &&
            /^\d{1,10}$/.test(headers["x-ratelimit-reset"] ?? "")
              ? Number(headers["x-ratelimit-reset"]) * 1000
              : 0;
          const retryAfter = headers["retry-after"] ?? "";
          // GitHub reports delay-seconds; also accept the standard HTTP-date form.
          // Date.parse normalizes invalid calendar dates, so require a round trip.
          const parsedDate = Date.parse(retryAfter);
          const retryAt = /^\d{1,10}$/.test(retryAfter)
            ? Date.now() + Number(retryAfter) * 1000
            : Number.isFinite(parsedDate) &&
                new Date(parsedDate).toUTCString() === retryAfter
              ? parsedDate
              : NaN;
          const waitUntil = Math.max(
            primaryReset,
            Number.isFinite(retryAt) ? retryAt : 0,
          );
          if (waitUntil > 0) {
            const cause = primaryReset
              ? "Public API quota exhausted."
              : "Public service requested a retry delay.";
            session.nextAction = `${cause} Wait until ${new Date(waitUntil).toISOString()}, then retry with a new evidence path: ${retry}. Shared runner capacity may still be unavailable.`;
          }
        }
        throw new Error(
          `Cannot acquire public release metadata: HTTP ${response.status} for ${url}`,
        );
      }
      const bytes = Buffer.from(await response.arrayBuffer());
      download.sha256 = createHash("sha256").update(bytes).digest("hex");
      return bytes;
    },
    downloadJson: async (url: string) => {
      return JSON.parse(
        (await session.download(url)).toString("utf8"),
      ) as unknown;
    },
    // Resolves both lightweight and annotated public release tags without a checkout.
    tagCommit: () => {
      const tags = session.run("git", [
        "ls-remote",
        `https://github.com/${repository}.git`,
        `refs/tags/v${version}`,
        `refs/tags/v${version}^{}`,
      ]);
      return tags.trim().split("\n").at(-1)?.split(/\s/)[0];
    },
    // The tag must resolve to a published, non-draft, non-prerelease release.
    resolveRelease: async () => {
      session.revision = session.tagCommit();
      assert.match(
        session.revision ?? "",
        /^[a-f0-9]{40}$/,
        "The published skill tag must resolve",
      );
      const releaseInfo = (await session.downloadJson(
        `https://api.github.com/repos/${repository}/releases/tags/v${version}`,
      )) as { draft: boolean; prerelease: boolean };
      assert.equal(releaseInfo.draft, false);
      assert.equal(releaseInfo.prerelease, false);
    },
    assertTagUnchanged: () => {
      assert.equal(
        session.tagCommit(),
        session.revision,
        "Release tag changed during acquisition",
      );
    },
    // The public release-tag URL that the installation guide documents.
    source: (skill: string) => {
      return `https://github.com/${repository}/tree/v${version}/skills/${skill}`;
    },
    installed: (skill: string) => {
      return join(isolatedHome, ".agents/skills", skill);
    },
    installArgs: (source: string, skill: string) => {
      return [
        "exec",
        "--yes",
        "--registry=https://registry.npmjs.org",
        `--package=${installer}`,
        "--",
        "skills",
        "add",
        source,
        "--skill",
        skill,
        "--global",
        "--agent",
        "codex",
        "--copy",
        "--yes",
      ];
    },
    // Writes the record on success and on failure, inside the session root and
    // at the requested evidence path.
    record: (evidence: { passed: boolean; [field: string]: unknown }) => {
      const journey = join(root, "journey.json");
      const bytes = JSON.stringify(evidence, null, 2) + "\n";
      writeFileSync(journey, bytes);
      if (evidencePath) {
        const destination = resolve(evidencePath);
        mkdirSync(dirname(destination), { recursive: true });
        writeFileSync(destination, bytes);
      }
      console.log(journey);
      if (!evidence.passed) console.error(session.nextAction);
    },
  };
  return session;
}
