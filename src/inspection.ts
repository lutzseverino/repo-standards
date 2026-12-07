import {
  applyAccounts,
  changedAccountRoles,
  type Accounts,
} from "./accounts.js";
import { satisfies } from "semver";
import { spawnSync } from "node:child_process";
import { readdirSync, realpathSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import { acquireSource, hash, type SourceObservations } from "./acquisition.js";
import { derivedAction, inspectedFacts } from "./adopter-action.js";
import { lockPath } from "./adoption-files.js";
import { ProductError } from "./errors.js";
import { probeFailureMessage } from "./probe.js";
import { formats } from "./formats.js";
import {
  content,
  git,
  hashInventory,
  hiddenIndexPaths,
  inventoryPaths,
  observe,
  observeGitStart,
  productStateObservation,
  submoduleTarget,
  targetBoundaryObservation,
  targetObservation,
} from "./observation.js";
import type { Blocker, HashInventory, Observation } from "./observation.js";
import { validateSource } from "./resolver.js";
import { isRootLicense } from "./paths.js";
import { stringify } from "yaml";
import {
  readRecordedAdoption,
  rejectUnsupportedRecords,
  type RecordedAdoption,
} from "./recorded-state.js";
import { scopeChanges } from "./scope-evidence.js";
import {
  findPreservedRun,
  preservedChanges,
  preservedStartBlockers,
  preservesSelection,
  requirePreservedCommit,
} from "./preserved-run.js";
import { observeScope } from "./scope-observation.js";
import {
  probeRemoteSetup,
  remoteSetupFixes,
  type RemoteSetup,
} from "./remote-setup.js";
import { validateScope } from "./scope.js";
import { draftScope } from "./discovery-script.js";
import {
  judgeTargetOwnership,
  type OwnedTarget,
  type TargetKind,
} from "./target-ownership.js";
import {
  declarationLink,
  declarationTargets,
  installationTarget,
  installedSystemSkills,
  linkTextAt,
  retiredSystemSkills,
  type InstallationOwner,
} from "./targets.js";
import { unifiedDiff } from "./unified-diff.js";
import { compareUpdate } from "./update-comparison.js";
import { dictionary } from "./records.js";
import {
  atCheckLocation,
  checkLocations,
  type CheckLocation,
} from "./check-locations.js";
import { defaultPlatform, onPlatform } from "./platforms.js";

// Guidance, discovery guidance and scripts are referenced by path and hash.
function fileReference(path: string) {
  const { sha256, executable } = content(path);
  return { sha256, executable };
}

// Text is lossless UTF-8 without NUL bytes; anything else is binary.
function text(value: Observation) {
  return value.type === "file" &&
    value.encoding === "utf8" &&
    !value.content.includes("\0")
    ? value.content
    : undefined;
}

// A changed exact file carries a unified diff when both sides are text, and
// only its before-and-after hashes when either side is binary.
function exactDelta(path: string, before: Observation, after: Observation) {
  if (
    (before.type !== "file" && before.type !== "missing") ||
    (after.type !== "file" && after.type !== "missing")
  )
    return {};
  if (
    before.type === "file"
      ? after.type === "file" && after.sha256 === before.sha256
      : after.type === "missing"
  )
    return {};
  const [oldText, newText] = [text(before), text(after)];
  if (
    (before.type === "file" && oldText === undefined) ||
    (after.type === "file" && newText === undefined)
  )
    return { binary: true };
  const diff = unifiedDiff(path, oldText, newText);
  return diff === undefined ? {} : { diff };
}

// The file changes that turn a target's current content into its candidate,
// down to each differing file.
function changedFiles(
  target: string,
  current: Observation,
  desired: Observation,
) {
  const files: {
    path: string;
    before: HashInventory;
    after: HashInventory;
    diff?: string;
    binary?: boolean;
  }[] = [];
  function changes(path: string, before: Observation, after: Observation) {
    if (
      before.type !== after.type &&
      before.type !== "missing" &&
      after.type !== "missing"
    ) {
      files.push({
        path,
        before: hashInventory(before),
        after: hashInventory(after),
      });
    } else if (before.type === "directory" || after.type === "directory") {
      const oldEntries = before.type === "directory" ? before.entries : {};
      const newEntries = after.type === "directory" ? after.entries : {};
      for (const name of [
        ...new Set([...Object.keys(oldEntries), ...Object.keys(newEntries)]),
      ].sort())
        changes(
          `${path}/${name}`,
          oldEntries[name] ?? { type: "missing" },
          newEntries[name] ?? { type: "missing" },
        );
    } else
      files.push({
        path,
        before: hashInventory(before),
        after: hashInventory(after),
        ...exactDelta(path, before, after),
      });
  }
  changes(target, current, desired);
  return files;
}

// The system skills this exact CLI installs, by target. Start verifies that
// the acquired runtime package carries the same inventories.
export function packagedSystemSkills(): Record<string, Observation> {
  return Object.fromEntries(
    installedSystemSkills.map(({ name, target }) => [
      target,
      observe(fileURLToPath(new URL(`../skills/${name}`, import.meta.url))),
    ]),
  );
}

export interface InspectOptions {
  source: string;
  standardsVersion: string;
  profile: string;
  // The hosting platform, which may be omitted for a profile that supports
  // only one.
  platform?: string;
  checks?: string;
  accountPatch?: Accounts;
  keepRecordedAccounts?: true;
  project: string;
  scope?: string;
}

// The platform a selection uses: the one given, which the profile must
// support, or else the profile's only platform.
function selectedPlatform(
  profile: string,
  platforms: string[],
  given: string | undefined,
) {
  if (given !== undefined && !platforms.includes(given))
    throw new ProductError(
      "UNKNOWN_PLATFORM",
      `Profile ${profile} does not support platform ${given}. Its platforms: ${platforms.join(", ")}.`,
    );
  if (given !== undefined) return given;
  if (platforms.length === 1) return platforms[0]!;
  throw new ProductError(
    "PLATFORM_REQUIRED",
    `Profile ${profile} supports several platforms: ${platforms.join(", ")}. Name the project's platform with --platform.`,
  );
}

export async function inspect(
  options: InspectOptions,
  cliVersion: string,
  observations?: SourceObservations,
) {
  return (await inspectForStart(options, cliVersion, undefined, observations))
    .report;
}

// Start reads the materials it installs from the same acquisition and
// observation as the report whose identity was confirmed, so the report itself
// needs no bytes. The project root and the Git state are recorded for
// provenance, and the Git state for detecting Git changes during the run;
// neither is part of the report or its identity, so an inspection made in any
// checkout of the same content confirms a start in another. An inspection of
// retained standards passes the recorded adoption it read them from. Committed
// product state in a retired format is not read: the inspection is a fresh
// adoption whose run removes that state, bound like an update's product state.
// Over the changes an abandoned or replaced run of the same selection left, the
// inspection adopts again in place: the last complete adoption is the one at
// the HEAD that run started from, the run's verified product state is not an
// existing adoption, and the uncommitted paths it recorded neither block the
// start nor count as untracked replacement content.
// Source observations shared with earlier acquisitions reuse their repository
// and tag resolution; the project is always observed again. A caller that
// compares or retains discovery drafts asks for them: the discovery scripts
// then draft even with a proposal, and the drafts are returned beside the
// report, which carries a draft only without a proposal.
export async function inspectForStart(
  options: InspectOptions,
  cliVersion: string,
  retained?: RecordedAdoption,
  observations?: SourceObservations,
  {
    drafts = false,
    accountsAtStart,
  }: { drafts?: boolean; accountsAtStart?: Accounts | undefined } = {},
) {
  if (!satisfies(process.versions.node, ">=24 <25 || >=26 <27"))
    throw new ProductError(
      "NODE_REQUIRED",
      "Node.js 24 or 26 is required. Select Node.js 24 or 26 with your version manager or install it from https://nodejs.org/en/download, then retry.",
    );
  const timeout = 10_000;
  const npm = spawnSync("npm", ["--version"], {
    cwd: homedir(),
    encoding: "utf8",
    timeout,
  });
  if (
    npm.error ||
    npm.status !== 0 ||
    !/^\d+\.\d+\.\d+/.test(npm.stdout.trim())
  )
    throw new ProductError(
      "NPM_REQUIRED",
      probeFailureMessage("npm --version", npm, {
        timeout,
        missingOutput: "version",
        advice:
          "npm is required. Reinstall the npm bundled with Node.js 24 or 26 from https://nodejs.org/en/download and ensure npm is on PATH.",
      }),
    );
  const location = git(resolve(options.project), [
    "rev-parse",
    "--show-toplevel",
  ]);
  if (location.status !== 0)
    throw new ProductError(
      "GIT_REQUIRED",
      "Inspection requires a Git working tree. Run git init in your project first.",
    );
  const root = realpathSync(location.stdout.trim());
  const retiredRecords = retained
    ? []
    : rejectUnsupportedRecords(root, lockPath(root), { retiredState: true });
  const lookup = findPreservedRun(root);
  const candidate = lookup.preserved;
  const patch = options.accountPatch ?? {};
  const preserved =
    candidate &&
    preservesSelection(candidate, {
      cli: cliVersion,
      source: options.source,
      version: options.standardsVersion,
      profile: options.profile,
      ...(options.platform === undefined ? {} : { platform: options.platform }),
      ...(options.checks === undefined ? {} : { checks: options.checks }),
    }) &&
    !changedAccountRoles(
      candidate.run.selection.accounts,
      accountsAtStart ??
        (options.keepRecordedAccounts
          ? candidate.previous?.selection.accounts
          : applyAccounts(
              candidate.run.selection.accounts,
              patch,
              candidate.run.selection.platform,
              candidate.previous?.selection.accounts,
            )),
    ).length
      ? candidate
      : undefined;
  // Headless and retained selections can still report the last complete
  // adoption when the abandoned candidate's accounts forbid reusing it.
  const baseline =
    preserved ?? (options.keepRecordedAccounts ? candidate : undefined);
  const previous =
    retained ??
    (baseline
      ? baseline.previous
      : retiredRecords.length
        ? undefined
        : readRecordedAdoption(root));
  const retainedSource = await retained?.source(observations);
  const source =
    retainedSource ??
    (await acquireSource(
      options.source,
      options.standardsVersion,
      root,
      observations,
    ));
  try {
    if (preserved)
      requirePreservedCommit(
        preserved,
        options.standardsVersion,
        source.identity.commit,
      );
    const start = observeGitStart(root);
    const { head, status } = start;
    const blockers = preservedStartBlockers(
      [...start.blockers],
      lookup,
      preserved,
    );
    const index = git(root, ["ls-files", "--stage", "-z"]);
    if (index.status !== 0)
      throw new ProductError("PROJECT_READ", "Cannot inspect the Git index.");
    const hidden = hiddenIndexPaths(root);
    for (const path of hidden)
      blockers.push({
        code: "HIDDEN_INDEX_STATE",
        path,
        message:
          "Clear assume-unchanged or skip-worktree flags and reconcile local content before adoption; Git status may hide changes.",
      });
    // What the preserved run recorded is its own output over a committed
    // start, as recoverable as tracked content.
    const tracked = new Set([
      ...index.stdout
        .split("\0")
        .filter(Boolean)
        .map((entry) => entry.slice(entry.indexOf("\t") + 1)),
      ...(preserved?.recorded ?? []),
    ]);
    const productSubmodule = submoduleTarget(root, ".repo-standards");
    if (productSubmodule)
      blockers.push({
        code: "UNSAFE_TARGET",
        path: ".repo-standards",
        message:
          "Product state cannot be at, inside, or contain a submodule gitlink.",
      });
    const productState = productSubmodule
      ? { type: "unsafe" as const }
      : previous || retiredRecords.length || preserved
        ? productStateObservation(root, blockers)
        : targetObservation(root, ".repo-standards", blockers);
    // Each target is observed once, keeping its safety blockers for its block;
    // a skill link is observed as a link with the text the product writes there.
    const observed = new Map<
      string,
      { value: Observation; safety: Blocker[] }
    >();
    function observeTarget(path: string, link?: string) {
      let target = observed.get(path);
      if (!target) {
        const safety: Blocker[] = [];
        const submodule = submoduleTarget(root, path);
        if (submodule)
          safety.push({
            code: "UNSAFE_TARGET",
            path,
            message:
              "Targets cannot change .gitmodules or be at, inside, or contain a submodule gitlink.",
          });
        target = {
          value: submodule
            ? { type: "unsafe" }
            : targetObservation(root, path, safety, undefined, link),
          safety,
        };
        observed.set(path, target);
      }
      return target.value;
    }
    const systemSkills = Object.fromEntries(
      installedSystemSkills.map(({ target }) => [
        target,
        observeTarget(target),
      ]),
    );
    // The skill link of every installed skill, system or author, by path.
    const skillLinks: Record<string, Observation> = dictionary();
    const observeLink = (path: string) => {
      skillLinks[path] = observeTarget(path, linkTextAt(path));
    };
    for (const { link } of installedSystemSkills) observeLink(link);
    if (
      !previous &&
      !retiredRecords.length &&
      !preserved &&
      productState.type !== "missing"
    )
      blockers.push({
        code: "EXISTING_ADOPTION",
        path: ".repo-standards",
        message:
          "Existing product state blocks initial adoption. Inspect the current selection with the project-pinned CLI and no source flags.",
      });
    const validation = validateSource(
      source.root,
      cliVersion,
      source,
      retainedSource?.manifest,
    );
    if (!validation.valid)
      throw new ProductError(
        "INVALID_STANDARDS",
        "The standards source is invalid or incompatible with this CLI.",
        validation.errors.map((error) => ({
          ...error,
          file: relative(source.root, error.file),
        })),
      );
    const sourceProfile = validation.profiles[options.profile];
    if (!sourceProfile)
      throw new ProductError(
        "UNKNOWN_PROFILE",
        `Unknown profile ${options.profile}. Available profiles: ${Object.keys(validation.profiles).join(", ")}.`,
      );
    const platform = selectedPlatform(
      options.profile,
      sourceProfile.platforms,
      options.platform,
    );
    const offeredChecks = sourceProfile["check-locations"];
    if (
      options.checks !== undefined &&
      !offeredChecks.includes(options.checks as CheckLocation)
    )
      throw new ProductError(
        "UNKNOWN_CHECK_LOCATION",
        `Profile ${options.profile} does not offer check location ${options.checks}. Its check-locations: ${offeredChecks.join(", ")}. Supported values: ${checkLocations.join(", ")}.`,
      );
    const checks =
      (options.checks as CheckLocation | undefined) ??
      (offeredChecks.length === 1 ? offeredChecks[0] : undefined);
    if (checks === undefined)
      throw new ProductError(
        "CHECK_LOCATION_REQUIRED",
        `Profile ${options.profile} offers several check-locations: ${offeredChecks.join(", ")}. Select one with --checks.`,
      );
    const recordedAccounts = preserved
      ? preserved.run.selection.accounts
      : previous?.selection.accounts;
    const accounts = applyAccounts(
      accountsAtStart ?? recordedAccounts,
      accountsAtStart ? {} : patch,
      platform,
      preserved?.previous?.selection.accounts,
    );
    // Both filters apply before scope; later stages never see excluded declarations.
    const profile = {
      description: sourceProfile.description,
      declarations: atCheckLocation(
        onPlatform(sourceProfile.declarations, platform),
        checks,
      ),
    };
    const discoveryDeclarations = profile.declarations.filter(
      (declaration) => "discovery" in declaration,
    );
    const scopeObservation = discoveryDeclarations.length
      ? observeScope(root)
      : undefined;
    // The request binds what discovery reads: the selection, the project
    // observation, and the durable product state it excludes from that
    // observation. Git HEAD, the index, and the project root are not bound.
    const requestIdentity = scopeObservation
      ? `sha256:${hash(JSON.stringify({ selection: { cliVersion, standards: source.identity, profile: options.profile, platform, checks, accounts }, productState: hashInventory(productState), observation: scopeObservation }))}`
      : undefined;
    const scope = validateScope({
      root,
      sourceResolved: profile,
      observation: scopeObservation,
      ...(options.scope ? { proposalPath: options.scope } : {}),
    });
    const { proposal, resolved, named, namedObservation, absence } = scope;
    blockers.push(...scope.blockers);
    const selection = {
      cli: { package: "@lutzseverino/repo-standards", version: cliVersion },
      standards: source.identity,
      profile: options.profile,
      platform,
      checks,
      ...(accounts === undefined ? {} : { accounts }),
    };
    // Without a proposal, each declared discovery script drafts its
    // declaration's entry for the agent or person to review and complete.
    const drafted = [];
    if (scopeObservation && (!proposal || drafts))
      for (const declaration of discoveryDeclarations)
        if (declaration["discovery-script"])
          drafted.push(
            await draftScope({
              root,
              observation: scopeObservation,
              sourceRoot: source.root,
              declaration: declaration.id,
              optional: declaration.optional === true,
              script: declaration["discovery-script"],
              selection,
            }),
          );
    const discovery = scopeObservation
      ? {
          identity: requestIdentity!,
          ...(proposal ? { proposal, absence, namedObservation } : {}),
          ...(drafted.length && !proposal
            ? { draft: { format: formats.scope, declarations: drafted } }
            : {}),
          declarations: discoveryDeclarations.map((declaration) => ({
            id: declaration.id,
            source: declaration.discovery,
            ...fileReference(join(source.root, declaration.discovery)),
          })),
          evidence: scopeObservation.evidence,
          observation: scopeObservation,
        }
      : undefined;
    // Retain a normalized source with only the selected profile on its
    // platform, which a profile retained for github alone leaves implied. The
    // resolver remains the sole interpreter when this source is used in a
    // fresh checkout.
    const inputs: Record<string, Observation> = dictionary();
    const normalized = stringify({
      ...validation.source,
      defaults: { declarations: {} },
      profiles: {
        [options.profile]: {
          description: profile.description,
          "check-locations": [checks],
          ...(platform === defaultPlatform ? {} : { platforms: [platform] }),
          declarations: Object.fromEntries(
            profile.declarations.map(({ id, ...declaration }) => [
              id,
              declaration,
            ]),
          ),
        },
      },
    });
    // Installed exact content is retained only where something else retains
    // it (ADR 0036): the installed target holds its bytes.
    for (const declaration of profile.declarations) {
      const paths = [
        ...(declaration.kind === "skill" || "exact" in declaration
          ? []
          : [declaration.guidance]),
        ...("discovery" in declaration ? [declaration.discovery] : []),
        ...("rules" in declaration && declaration.rules !== undefined
          ? [declaration.rules]
          : []),
        ...[
          ...declaration.fixes,
          ...declaration.checks,
          ...remoteSetupFixes([declaration]).map(({ probe }) => probe),
          ...("discovery-script" in declaration &&
          declaration["discovery-script"]
            ? [declaration["discovery-script"]]
            : []),
        ].flatMap((script) => [script.run.script, ...script.run.resources]),
      ];
      for (const path of paths) inputs[path] = observe(join(source.root, path));
    }
    for (const name of readdirSync(source.root).sort())
      if (isRootLicense(name)) inputs[name] = observe(join(source.root, name));
    const comparison = previous
      ? compareUpdate(
          previous,
          {
            selection,
            declarations: profile.declarations,
            resolved: resolved.declarations,
            inputs,
          },
          // The preserved run's installation was verified as its own.
          preserved ? undefined : productState,
        )
      : undefined;
    if (comparison) blockers.push(...comparison.blockers);
    // A same-CLI update keeps its installed runtime. A fresh clone must
    // restore it before a run can record an installation baseline. Product
    // state observation already reported this boundary's safety blockers.
    if (!preserved && previous?.selection.cli.version === cliVersion) {
      const path = ".repo-standards/runtime/node_modules";
      const runtime = targetBoundaryObservation(
        root,
        path,
        [],
        new Set([join(root, path)]),
      );
      if (runtime.type === "missing")
        blockers.push({
          code: "RUNTIME_MISSING",
          path,
          message: `The project-pinned CLI ${cliVersion} runtime dependencies are missing. Before starting adoption, run npm ci --ignore-scripts --prefix .repo-standards/runtime from the project root, then rerun .repo-standards/runtime/node_modules/.bin/repo-standards adopt with the same requested selection and answers. No adoption run has started.`,
        });
    }
    const guidance = [];
    const operations = [];
    const affected: Record<string, Observation> = dictionary();
    const desiredExact: Record<string, Observation> = dictionary();
    // Each declared target's type blockers, in resolved-declaration order.
    // Guidance targets are not installation targets and have no ownership.
    // A skill's link follows its skill.
    const declared: {
      path: string;
      typeBlockers: Blocker[];
      owned: boolean;
    }[] = [];
    const installed: {
      id: string;
      target: string;
      kind: "file" | "skill";
      link?: string;
    }[] = [];
    for (const declaration of resolved.declarations) {
      const { paths, directories } = declarationTargets(declaration);
      const targets = [...paths, ...directories];
      const installationPath = installationTarget(declaration);
      const link = declarationLink(declaration);
      for (const target of targets) {
        const current = observeTarget(target);
        affected[target] = current;
        const expectsDirectory = directories.includes(target);
        declared.push({
          path: target,
          owned: installationPath !== undefined,
          typeBlockers:
            (expectsDirectory && current.type === "file") ||
            (!expectsDirectory && current.type === "directory")
              ? [
                  {
                    code: "TARGET_TYPE",
                    path: target,
                    message: `This declaration requires a ${expectsDirectory ? "directory" : "file"} at its target.`,
                  },
                ]
              : [],
        });
      }
      if (link) {
        observeLink(link);
        declared.push({ path: link, owned: true, typeBlockers: [] });
      }
      if (declaration.kind === "skill" || "exact" in declaration) {
        desiredExact[installationPath!] = observe(
          join(
            source.root,
            declaration.kind === "skill"
              ? declaration.source
              : declaration.exact,
          ),
        );
        installed.push({
          id: declaration.id,
          target: installationPath!,
          kind: declaration.kind === "skill" ? "skill" : "file",
          ...(link ? { link } : {}),
        });
      } else
        guidance.push({
          id: declaration.id,
          targets,
          source: declaration.guidance,
          ...fileReference(join(source.root, declaration.guidance)),
        });
    }
    // Installation targets: the system skills, each exact file and skill the
    // selection declares, the skill link of each of those skills, and each
    // recorded target, merged by path. Target ownership decides what happens to
    // a recorded target the selection no longer installs.
    const ownedTargets = new Map<string, OwnedTarget>();
    const systemCandidates = packagedSystemSkills();
    for (const { target } of installedSystemSkills)
      ownedTargets.set(target, {
        path: target,
        kind: "system-skill",
        current: systemSkills[target]!,
        candidate: systemCandidates[target]!,
      });
    for (const { target, kind } of installed)
      ownedTargets.set(target, {
        path: target,
        kind,
        current: affected[target]!,
        candidate: desiredExact[target]!,
      });
    for (const [path, current] of Object.entries(skillLinks))
      ownedTargets.set(path, {
        path,
        kind: "skill-link",
        current,
        candidate: { type: "symlink", target: linkTextAt(path)! },
      });
    const recordedTargets: {
      path: string;
      kind: TargetKind;
      baseline: NonNullable<OwnedTarget["baseline"]>;
    }[] = [];
    if (previous) {
      const { baselines, skills, links } = previous.state;
      const directories = Object.keys(skills);
      for (const directory of directories)
        recordedTargets.push({
          path: directory,
          kind: [...installedSystemSkills, ...retiredSystemSkills].some(
            ({ target }) => target === directory,
          )
            ? "system-skill"
            : "skill",
          baseline: {
            files: Object.fromEntries(
              Object.entries(baselines).filter(([path]) =>
                path.startsWith(directory + "/"),
              ),
            ),
            inventory: skills[directory]!,
          },
        });
      for (const [path, value] of Object.entries(baselines))
        if (!directories.some((directory) => path.startsWith(directory + "/")))
          recordedTargets.push({
            path,
            kind: "file",
            baseline: { files: { [path]: value } },
          });
      for (const [path, link] of Object.entries(links))
        recordedTargets.push({
          path,
          kind: "skill-link",
          baseline: { files: {}, link },
        });
    }
    const baselineOnly = recordedTargets
      .filter(({ path }) => !ownedTargets.has(path))
      .map(({ path }) => path)
      .sort();
    for (const { path, kind, baseline } of recordedTargets) {
      const target = ownedTargets.get(path);
      if (target) target.baseline = baseline;
      else
        ownedTargets.set(path, {
          path,
          kind,
          current: observeTarget(path, baseline.link),
          baseline,
          unsafe: observed.get(path)!.safety.length > 0,
        });
    }
    const contextual = declared
      .filter(({ owned }) => !owned)
      .map(({ path }) => path);
    const ownership = new Map(
      judgeTargetOwnership({
        tracked,
        contextual,
        targets: [...ownedTargets.values()],
      }).map((verdict) => [verdict.path, verdict]),
    );
    // One block per target: its safety blockers, reported once for its path,
    // then its type blockers and its ownership blockers.
    // The targets whose replacement or removal discards edits are listed in
    // the same order.
    const reported = new Set<string>();
    const discardedEdits: string[] = [];
    for (const { path, typeBlockers, owned } of [
      ...installedSystemSkills.flatMap(({ target, link }) =>
        [target, link].map((path) => ({ path, typeBlockers: [], owned: true })),
      ),
      ...declared,
      ...baselineOnly.map((path) => ({ path, typeBlockers: [], owned: true })),
    ]) {
      if (!reported.has(path)) blockers.push(...observed.get(path)!.safety);
      const verdict = owned ? ownership.get(path) : undefined;
      if (verdict?.discardsEdits && !reported.has(path))
        discardedEdits.push(path);
      reported.add(path);
      blockers.push(...typeBlockers, ...(verdict?.blockers ?? []));
    }
    // Each skill's link is listed with its skill, by path and action.
    const linkAction = (link: string) => ({
      target: link,
      action: ownership.get(link)!.action!,
    });
    const exact = installed.map(({ id, target, link }) => ({
      id,
      target,
      action: ownership.get(target)!.action!,
      files: changedFiles(target, affected[target]!, desiredExact[target]!),
      ...(link ? { link: linkAction(link) } : {}),
    }));
    // Each removed and each kept target, including a skill link, is
    // attributed to the declaration or retired system skill that installed it.
    const installer = (target: string): InstallationOwner => {
      const declaration = previous!.resolved.declarations.find(
        (declaration) =>
          installationTarget(declaration) === target ||
          declarationLink(declaration) === target,
      );
      if (declaration) return { id: declaration.id };
      return {
        systemSkill: retiredSystemSkills.find(
          (skill) => skill.target === target || skill.link === target,
        )!.name,
      };
    };
    const removed = previous
      ? baselineOnly
          .filter((path) => ownership.get(path)!.action === "replace")
          .map((target) => ({
            ...installer(target),
            target,
            files: changedFiles(target, observed.get(target)!.value, {
              type: "missing",
            }),
          }))
      : undefined;
    const kept = previous
      ? baselineOnly
          .filter((path) => ownership.get(path)!.kept)
          .map((target) => ({ ...installer(target), target }))
      : undefined;
    if (!proposal)
      for (const declaration of discoveryDeclarations)
        guidance.push({
          id: declaration.id,
          targets: [],
          discoveryRequired: true,
          source: declaration.guidance,
          ...fileReference(join(source.root, declaration.guidance)),
        });
    // A declaration confirmed with no scope runs no operation; one awaiting
    // its scope still lists what its source declares.
    const operating = profile.declarations.map(
      (declaration) =>
        resolved.declarations.find(
          (entry) =>
            entry.id === declaration.id &&
            entry.kind === "repository" &&
            entry["no-scope"],
        ) ?? declaration,
    );
    for (const phase of ["fixes", "checks"] as const)
      for (const declaration of operating) {
        for (const operation of declaration[phase]) {
          operations.push({
            declaration: declaration.id,
            phase,
            ...operation,
            prerequisite: { ...operation.prerequisite, status: "not-checked" },
            script: {
              path: operation.run.script,
              ...fileReference(join(source.root, operation.run.script)),
            },
            resources: operation.run.resources.map((path) => ({
              path,
              ...hashInventory(observe(join(source.root, path))),
            })),
          });
        }
      }
    // Remote setup probes run once nothing blocks the start, before any write.
    const remoteSetup: RemoteSetup[] = blockers.length
      ? remoteSetupFixes(operating).map(({ declaration, fix }) => ({
          declaration,
          id: fix.id,
          status: "not-checked",
        }))
      : await probeRemoteSetup(root, source.root, selection, resolved);
    const changedScope =
      previous && (!discoveryDeclarations.length || proposal)
        ? scopeChanges(previous.scopeEvidence, {
            sourceResolved: profile,
            resolved,
          })
        : undefined;
    const report = {
      format: formats.inspection,
      ...(discovery ? { discovery, sourceResolved: profile } : {}),
      selection,
      source: validation.source,
      resolved,
      exact,
      guidance,
      operations,
      inputs: Object.fromEntries(
        Object.entries(inputs).map(([path, value]) => [
          path,
          hashInventory(value),
        ]),
      ),
      manifest: { sha256: hash(normalized), executable: false },
      project: {
        affected: Object.fromEntries(
          Object.entries(affected).map(([path, value]) => [
            path,
            hashInventory(value),
          ]),
        ),
        productState: hashInventory(productState),
        systemSkills: Object.fromEntries(
          Object.entries(systemSkills).map(([path, value]) => [
            path,
            hashInventory(value),
          ]),
        ),
        skillLinks: Object.fromEntries(
          Object.entries(skillLinks).map(([path, value]) => [
            path,
            hashInventory(value),
          ]),
        ),
      },
      systemSkills: installedSystemSkills.map(({ name, target, link }) => ({
        name,
        target,
        action: ownership.get(target)!.action!,
        link: linkAction(link),
      })),
      ...(removed ? { removed, kept } : {}),
      // The run removes the retired product state directory whole, including
      // its ignored generated content, which the identity does not bind.
      ...(retiredRecords.length
        ? {
            retiredState: {
              target: ".repo-standards",
              records: retiredRecords,
              files: inventoryPaths(productState)
                .filter((path) => !path.endsWith("/"))
                .map((path) => `.repo-standards/${path}`),
            },
          }
        : {}),
      discardedEdits,
      // Discarding a person's edits is the only confirmation-required change
      // inspection can see; it runs no fix to find others.
      confirmation: {
        required: discardedEdits.length > 0,
        reasons: discardedEdits.map((target) => ({
          change: "discarded-edit" as const,
          target,
        })),
      },
      // Each remote setup's readiness. A start defers those not ready only
      // when the adopter chooses to.
      remoteSetup,
      start: {
        eligible: blockers.length ? false : operations.length ? null : true,
        blockers,
        prerequisites: operations.length ? "not-checked" : "none",
      },
      ...comparison?.report,
      ...(changedScope ? { scopeChanges: changedScope } : {}),
      // What adopters must do: the line derived from this inspection and the
      // candidate release's author-written line.
      adopterAction: {
        derived: derivedAction(
          inspectedFacts({
            ...comparison?.report,
            guidance,
            remoteSetup,
          }),
        ),
        ...(validation.source?.["adopter-action"] === undefined
          ? {}
          : { authored: validation.source["adopter-action"] }),
      },
    };
    if (
      scopeObservation &&
      JSON.stringify(scopeObservation) !== JSON.stringify(observeScope(root))
    )
      throw new ProductError(
        "OBSERVATION_UNSTABLE",
        "Discovery observation changed during inspection. Inspect again.",
      );
    if (
      namedObservation &&
      JSON.stringify(namedObservation) !==
        JSON.stringify(observeScope(root, named))
    )
      throw new ProductError(
        "OBSERVATION_UNSTABLE",
        "Named scope observations changed during inspection. Inspect again.",
      );
    {
      const finalStart = observeGitStart(root);
      const finalIndex = git(
        root,
        ["ls-files", "--stage", "-z"],
        undefined,
        30_000,
      );
      if (finalIndex.status !== 0)
        throw new ProductError(
          "OBSERVATION_READ",
          "Cannot completely recheck Git project state.",
        );
      if (
        finalStart.head.status !== head.status ||
        finalStart.head.stdout !== head.stdout ||
        finalIndex.stdout !== index.stdout ||
        finalStart.status.stdout !== status.stdout ||
        JSON.stringify(hiddenIndexPaths(root)) !== JSON.stringify(hidden) ||
        JSON.stringify(finalStart.submodules) !==
          JSON.stringify(start.submodules) ||
        JSON.stringify(finalStart.blockers) !== JSON.stringify(start.blockers)
      )
        throw new ProductError(
          "OBSERVATION_UNSTABLE",
          "Git project or submodule state changed during inspection. Inspect again.",
        );
    }
    return {
      report: { ...report, identity: `sha256:${hash(JSON.stringify(report))}` },
      materials: {
        exact: desiredExact,
        inputs,
        manifest: normalized,
        systemSkills: systemCandidates,
      },
      root,
      git: {
        head: head.status === 0 ? head.stdout.trim() : null,
        index: hash(index.stdout),
        hidden,
      },
      drafts: drafted,
      recorded: previous,
      // A start over a preserved run carries the changes it left.
      ...(preserved
        ? {
            preserved: {
              run: preserved.run.id,
              changes: preservedChanges(preserved),
            },
          }
        : {}),
    };
  } finally {
    source.close();
  }
}
