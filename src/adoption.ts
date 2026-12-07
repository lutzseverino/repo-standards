import type { Accounts } from "./accounts.js";
import { concreteScope, ObservedScopeError } from "./scope.js";
import { observeWork } from "./work-observation.js";
import { adoptedReleases } from "./adopter-action.js";
import { validateAssessment } from "./assessment.js";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { externalPath, hash, type SourceObservations } from "./acquisition.js";
import { execute, operations, preflight } from "./execution.js";
import { ProductError } from "./errors.js";
import { probeFailureMessage } from "./probe.js";
import { formats } from "./formats.js";
import {
  inspect,
  inspectForStart,
  packagedSystemSkills,
} from "./inspection.js";
import type { InspectOptions } from "./inspection.js";
import { observe } from "./observation.js";
import { json, projectRoot } from "./adoption-files.js";
import { declarationTargets, installedSystemSkills } from "./targets.js";
import {
  confirmationStop,
  fixConfirmationRequired,
  withStartRun,
  withResumedRun,
} from "./adoption-run.js";
import {
  install,
  planInstallation,
  verifyInstallation,
  type Installation,
} from "./installation.js";
import { readRecordedAdoption } from "./recorded-state.js";
import { findPreservedRun } from "./preserved-run.js";
import { retainedScopeProjection } from "./scope-evidence.js";
import type {
  AdoptionRunSession,
  Run,
  StartInput,
  WorkRequest,
} from "./adoption-run.js";
import { record } from "./records.js";
import {
  declinedOverwrite,
  deferredRemoteSetup,
  headlessRemoteSetup,
  withoutDeferred,
} from "./remote-setup.js";
import { installedRules } from "./rules.js";
import {
  classifyAssessments,
  declarationSnapshot,
  reusedAssessments,
  type ReusedAnswer,
} from "./reused-answers.js";
import type { WorkObservation } from "./work-observation.js";
export { abandon, status } from "./adoption-run.js";
type Inspection = Awaited<ReturnType<typeof inspect>>;
const retainedSource = ".repo-standards/inputs/source";
const packageName = "@lutzseverino/repo-standards";

// The work request of a run at the project's current observation. Each
// contextual declaration whose recorded assessment is provably unchanged
// carries it to reuse; one whose recorded assessment is not carries it as a
// proposal, with what changed.
function workRequest(
  root: string,
  run: Run,
  installation: Installation,
  observed = observeWork(root, concreteScope(installation.report.resolved)),
): WorkRequest {
  const { report } = installation;
  const discovery = report.discovery;
  const recorded = classifyAssessments(
    installation.assessmentBases ?? [],
    observed,
    report.resolved,
    (scope, retries) => {
      try {
        return snapshotOf(observeWork(root, scope), retries);
      } catch {
        return undefined;
      }
    },
  );
  return {
    format: formats.workRequest,
    ...(discovery
      ? {
          scope: {
            inspection: run.inspection,
            afterFixes: installation.scopeAfterFixes!,
            proposal: discovery.proposal,
          },
        }
      : {}),
    run: run.id,
    selection: `sha256:${hash(json(run.selection))}`,
    snapshot: snapshotOf(observed, run.retryHistory?.length ?? 0),
    // Guidance is referenced by path and hash; its bytes are the retained input.
    // Rules are named by their installed path.
    declarations: report.guidance.map((guidance) => {
      const rules = installedRules(report.resolved.declarations).get(
        guidance.id,
      );
      const discoveryGuidance = discovery?.declarations.find(
        (entry) => entry.id === guidance.id,
      );
      const classified = recorded.get(guidance.id);
      return {
        id: guidance.id,
        guidance: {
          ...guidance,
          retained: `${retainedSource}/${guidance.source}`,
        },
        ...(rules ? { rules } : {}),
        ...(discoveryGuidance
          ? {
              discovery: {
                ...discoveryGuidance,
                retained: `${retainedSource}/${discoveryGuidance.source}`,
              },
            }
          : {}),
        allowedTargets: declarationTargets(
          report.resolved.declarations.find(
            (declaration) => declaration.id === guidance.id,
          )!,
        ),
        ...(classified
          ? "reused" in classified
            ? {
                reused: {
                  judgment: classified.answer,
                  evidence: classified.reused,
                },
              }
            : {
                proposed: {
                  judgment: classified.answer,
                  changed: classified.changed,
                },
              }
          : {}),
      };
    }),
    requiredEvidence: [
      "status",
      "explanation",
      "evidence",
      ...(discovery
        ? ["scopeValidity.afterFixes", "scopeValidity.current"]
        : []),
    ],
  };
}

// A work snapshot: the observation of the concrete scope and the run's retry
// count.
function snapshotOf(observed: WorkObservation, retries: number) {
  return `sha256:${hash(json(observed) + `retry:${retries}`)}`;
}

function workSnapshot(
  root: string,
  run: Run,
  resolved: Inspection["resolved"],
) {
  return snapshotOf(
    observeWork(root, concreteScope(resolved)),
    run.retryHistory?.length ?? 0,
  );
}

// Each contextual declaration's scoped files, by identity, as the run
// completes.
function assessedScopes(
  observed: WorkObservation,
  installation: Installation,
): Record<string, string> {
  const { resolved, guidance } = installation.report;
  return Object.fromEntries(
    guidance.map(({ id }) => [
      id,
      declarationSnapshot(
        observed,
        declarationTargets(
          resolved.declarations.find((declaration) => declaration.id === id)!,
        ),
      ),
    ]),
  );
}

// The operations a run executes: every check and fix but the deferred ones,
// remote setup that is not ready, or, in a headless update, every remote
// setup, which runs neither its prerequisite nor its fix, and, once the run
// defers them, fixes whose overwrite was declined.
function executedProfile(
  report: Inspection,
  deferred = deferredRemoteSetup(report.remoteSetup),
) {
  return withoutDeferred(report.resolved, deferred);
}

const staleDiscovery =
  "Selection, project state, or the scope proposal changed since the inspection. Inspect again with the proposal, review it against the fresh discovery evidence, and start with the new identity.";

// How a start treats remote setup: false stops it when a remote setup is not
// ready, true defers each one that is not ready, and a headless update defers
// every one, ready or not, so that it never writes to the hosting platform.
export type RemoteSetupDeferral = boolean | "headless";

// A start binds to the identity of the inspection it carries out. It carries
// the maintainer's confirmation exactly when that inspection reports a
// confirmation-required change: never by habit, and never without it. A
// remote setup that is not ready stops it unless the adopter defers remote
// setup. A retry passes null for both: its run already began with them.
function verifyInspection(
  report: Inspection,
  identity: string,
  confirmed: boolean | null,
  deferRemoteSetup: RemoteSetupDeferral | null,
) {
  if (report.identity !== identity)
    throw new ProductError(
      "STALE_INSPECTION",
      report.discovery
        ? staleDiscovery
        : "Selection or project state changed. Inspect again and start with the new identity.",
    );
  if (report.start.blockers.length)
    throw new ProductError(
      "START_BLOCKED",
      "Resolve all inspection blockers before starting adoption.",
      report.start.blockers,
    );
  const deferred = deferredRemoteSetup(report.remoteSetup);
  if (deferRemoteSetup === false && deferred.length)
    throw new ProductError(
      "REMOTE_SETUP_NOT_READY",
      `Remote setup is not ready: ${deferred.map(({ declaration, id, reason }) => `${declaration}/${id}: ${reason}`).join(" ")} Resolve it and inspect again, or start again with --defer-remote-setup to complete adoption without it; every later run applies it once it is ready.`,
      deferred,
    );
  const { required, reasons } = report.confirmation;
  if (confirmed === null) return;
  if (required && !confirmed)
    throw new ProductError(
      "CONFIRMATION_REQUIRED",
      `This adoption discards edits to ${reasons.map(({ target }) => target).join(", ")}. Ask the maintainer to confirm discarding them, then start again with --identity ${identity} --confirmed.`,
      reasons,
    );
  if (!required && confirmed)
    throw new ProductError(
      "CONFIRMATION_NOT_REQUIRED",
      `This adoption makes no confirmation-required change. Start with --identity ${identity} alone.`,
    );
}

function prepareRuntime(directory: string, version: string, project: string) {
  // npm creates its cache even for `config get`. Override it while reading
  // config, then recover the last (highest-precedence) overridden cache value.
  // Never print the configuration listing: only the cache path is needed.
  const timeout = 10_000;
  const configured = spawnSync(
    "npm",
    [
      "config",
      "list",
      "--long",
      "--json=false",
      "--prefix",
      directory,
      "--cache",
      join(directory, "config-cache"),
      "--logs-max=0",
      "--update-notifier=false",
    ],
    { cwd: directory, encoding: "utf8", timeout },
  );
  const cacheValue = [
    ...(configured.stdout?.matchAll(
      /^; cache = (.+) ; overridden by cli\s*$/gm,
    ) ?? []),
  ].at(-1)?.[1];
  if (configured.error || configured.status !== 0 || !cacheValue)
    throw new ProductError(
      "NPM_CACHE",
      probeFailureMessage("npm config list", configured, {
        timeout,
        missingOutput: "cache path",
        advice:
          "Cannot determine the configured npm cache. Check npm configuration and retry.",
      }),
    );
  const cachePath: unknown = JSON.parse(cacheValue);
  if (typeof cachePath !== "string" || !cachePath)
    throw new ProductError(
      "NPM_CACHE",
      "npm did not report a valid cache path.",
    );
  const cache = externalPath(resolve(directory, cachePath), project);
  const contentCache = join(cache, "_cacache");
  const projectWithinCache = relative(contentCache, project);
  if (
    projectWithinCache === "" ||
    (!projectWithinCache.startsWith("../") &&
      projectWithinCache !== ".." &&
      !isAbsolute(projectWithinCache))
  )
    throw new ProductError(
      "UNSAFE_CACHE",
      "The adopting project cannot be inside npm’s content cache. Configure an external cache.",
    );
  function verifyCacheTree(path: string) {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) return;
    if (stat.isSymbolicLink())
      throw new ProductError(
        "UNSAFE_CACHE",
        `npm content-cache paths cannot be symbolic links: ${path}. Configure an external cache without content-cache links.`,
      );
    if (stat.isDirectory())
      for (const entry of readdirSync(path, { withFileTypes: true })) {
        if (entry.isDirectory() || entry.isSymbolicLink())
          verifyCacheTree(join(path, entry.name));
      }
  }
  verifyCacheTree(contentCache);
  writeFileSync(
    join(directory, "package.json"),
    json({ private: true, dependencies: { [packageName]: version } }),
  );
  const result = spawnSync(
    "npm",
    [
      "install",
      "--prefix",
      directory,
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "--cache",
      cache,
      "--logs-dir",
      join(directory, "npm-logs"),
      "--update-notifier=false",
    ],
    {
      cwd: directory,
      encoding: "utf8",
      timeout: 120_000,
      maxBuffer: 8 * 1024 * 1024,
    },
  );
  if (result.error || result.status !== 0)
    throw new ProductError(
      "RUNTIME_INSTALL",
      "Cannot install the exact CLI runtime. Check npm registry or cache availability and retry after a new inspection.",
      result.stderr,
    );
  const installed = record(
    JSON.parse(
      readFileSync(
        join(directory, "node_modules", packageName, "package.json"),
        "utf8",
      ),
    ),
  );
  if (installed.name !== packageName || installed.version !== version)
    throw new ProductError(
      "RUNTIME_IDENTITY",
      "The runtime package does not match the confirmed exact CLI version.",
    );
  const expectedSkills = packagedSystemSkills();
  return Object.fromEntries(
    installedSystemSkills.map(({ name, target }) => {
      const installedSkill = observe(
        join(directory, "node_modules", packageName, "skills", name),
      );
      if (
        expectedSkills[target]!.type !== "directory" ||
        JSON.stringify(installedSkill) !==
          JSON.stringify(expectedSkills[target])
      )
        throw new ProductError(
          "RUNTIME_IDENTITY",
          `The installed runtime does not contain the matching ${name} system skill.`,
        );
      return [target, installedSkill];
    }),
  );
}

// Observations shared with the inspection that produced the identity let the
// start's first inspection reuse its tag resolution. The run records the
// answers adopt reused for its start.
export async function start(
  options: InspectOptions,
  cliVersion: string,
  identity: string,
  confirmed: boolean,
  deferRemoteSetup: RemoteSetupDeferral = false,
  observations?: SourceObservations,
  reused: ReusedAnswer[] = [],
) {
  return withStartRun(options.project, (session) =>
    startRun(
      { kind: "public", options },
      cliVersion,
      identity,
      confirmed,
      session,
      deferRemoteSetup,
      observations,
      reused,
    ),
  );
}

export async function startRetained(
  project: string,
  cliVersion: string,
  identity: string,
  confirmed: boolean,
  scope?: string,
  deferRemoteSetup: RemoteSetupDeferral = false,
  reused: ReusedAnswer[] = [],
  accountPatch?: Accounts,
) {
  return withStartRun(project, (session) =>
    startRun(
      {
        kind: "retained",
        project,
        ...(scope ? { scope } : {}),
        ...(accountPatch ? { accountPatch } : {}),
      },
      cliVersion,
      identity,
      confirmed,
      session,
      deferRemoteSetup,
      undefined,
      reused,
    ),
  );
}

// A retry of a start that stopped before preparing its installation passes
// null for confirmation and deferral: the run began under this identity, so
// its start already carried any confirmation or deferral the identity's
// report requires.
async function startRun(
  input: StartInput,
  cliVersion: string,
  identity: string,
  confirmed: boolean | null,
  session: AdoptionRunSession,
  deferRemoteSetup: RemoteSetupDeferral | null = null,
  observations?: SourceObservations,
  reused: ReusedAnswer[] = [],
) {
  // The inspection the run installs from also drafts with the proposal, so
  // the run retains the draft each confirmed entry was decided from.
  const accountsAtStart =
    confirmed === null
      ? (session.observation.selection.accounts ?? {})
      : undefined;
  const inspectSelection = async (
    shared?: SourceObservations,
    drafts = false,
  ) => {
    try {
      return await (input.kind === "retained"
        ? retainedInspection(
            input.project,
            cliVersion,
            input.scope,
            drafts,
            input.accountPatch,
            accountsAtStart,
          )
        : inspectForStart(input.options, cliVersion, undefined, shared, {
            drafts,
            accountsAtStart,
          }));
    } catch (error) {
      // The inspected proposal fit the project it was inspected against.
      if (error instanceof ObservedScopeError)
        throw new ProductError(
          "STALE_INSPECTION",
          `${staleDiscovery} ${error.message}`,
          error.details,
        );
      throw error;
    }
  };
  const initial = await inspectSelection(observations);
  const root = initial.root;
  verifyInspection(initial.report, identity, confirmed, deferRemoteSetup);
  const proposalPath =
    input.kind === "retained" ? input.scope : input.options.scope;
  const scope =
    proposalPath === undefined
      ? {}
      : { scope: realpathSync(resolve(proposalPath)) };
  let startInput: StartInput;
  if (input.kind === "retained") {
    startInput = { kind: "retained", project: root, ...scope };
  } else {
    const { accountPatch: _accountPatch, ...options } = input.options;
    startInput = {
      kind: "public",
      options: { ...options, project: root, ...scope },
    };
  }
  session.begin(
    initial.report,
    { root, head: initial.git.head },
    identity,
    startInput,
    deferRemoteSetup === "headless"
      ? headlessRemoteSetup(initial.report.remoteSetup)
      : deferredRemoteSetup(initial.report.remoteSetup),
    initial.recorded,
    reused,
    await adoptedReleases(
      initial.report.selection,
      initial.report.previousSelection,
      initial.report.source?.["adopter-action"],
    ),
  );
  // A deferred fix runs neither its prerequisite nor its fix.
  const prerequisites = await session.prerequisites((onSpawn) =>
    preflight(
      root,
      executedProfile(initial.report, session.observation.deferred),
      onSpawn,
    ),
  );
  if (prerequisites.some((probe) => probe.code))
    throw new ProductError(
      "PREREQUISITES_BLOCKED",
      "Resolve the reported executable and version problems; prerequisites are never installed automatically.",
    );
  // Initial adoption installs the runtime; an update replaces it only when
  // the CLI pin changes and otherwise keeps the installed runtime. A start
  // over a preserved run keeps the runtime that run installed.
  const replaceRuntime =
    !initial.preserved &&
    (initial.report.update === undefined ||
      initial.report.update.includes("cli"));
  const runtime = replaceRuntime
    ? session.acquireRuntime((directory) =>
        prepareRuntime(directory, cliVersion, root),
      )
    : undefined;
  // Network/package acquisition can take time. Repeat all Git, source and
  // target checks under the lock before creating any project material,
  // observing the source's tag again so that a tag moved meanwhile is
  // rejected. The materials come from this inspection, whose identity binds
  // their hashes.
  const inspected = await inspectSelection(undefined, true);
  verifyInspection(inspected.report, identity, confirmed, deferRemoteSetup);
  if (inspected.preserved?.run !== initial.preserved?.run)
    throw new ProductError(
      "STALE_INSPECTION",
      "The preserved changes the inspection adopts over in place changed. Inspect again and start with the new identity.",
    );
  const installation = planInstallation(
    root,
    inspected,
    identity,
    runtime,
    inspected.preserved?.changes,
  );
  session.prepareInstallation(installation);
  install(root, session, installation);
  await advance(root, session, installation);
}

// How a resumed run continues: with an assessment, or a refreshed work request
// when none is submitted, from the fix the maintainer confirmed overwriting, or
// after the fix whose overwrite they declined, which the run defers.
type Continuation =
  | { kind: "assessment"; assessment?: unknown }
  | {
      kind: "confirmed" | "deferred";
      fix: { declaration: string; id: string };
    };

async function advance(
  root: string,
  session: AdoptionRunSession,
  installation: Installation,
  continuation?: Continuation,
) {
  const { report } = installation;
  const resumed = continuation?.kind === "assessment";
  const assessment = resumed ? continuation.assessment : undefined;
  // A confirmed continuation skips the fixes accepted before the stop, and a
  // deferred one also the deferred fix.
  let confirmedFix =
    continuation?.kind === "confirmed" ? continuation.fix : null;
  let deferredFix = continuation?.kind === "deferred" ? continuation.fix : null;
  const deferred = session.observation.deferred;
  const verifyInstalled = () => verifyInstallation(root, installation);
  // A resumed assessment is validated before the journal's violations are checked.
  if (resumed) session.journal.continue();
  verifyInstalled();
  if (resumed) {
    session.record({ type: "assessment-started" });
    if (assessment === undefined) {
      session.journal.open();
      session.pauseForContext(
        workRequest(root, session.observation, installation),
      );
    }
    const accepted = validateAssessment(root, session.observation, assessment, {
      snapshot: workSnapshot(root, session.observation, report.resolved),
      changedPaths: session.journal.agentChanges(),
    });
    session.record({
      type: "assessment-submitted",
      assessment: accepted,
      reused: reusedAssessments(
        session.observation.workRequest!.declarations,
        (id) => accepted.declarations.find((entry) => entry.id === id),
      ),
    });
    if (
      accepted.declarations.some(
        (entry) =>
          entry.scopeValidity &&
          Object.values(entry.scopeValidity).some(
            (review) => review.status === "blocked",
          ),
      )
    )
      throw new ProductError(
        "SCOPE_INCOMPLETE",
        "Agent scope review reports incomplete coverage after fixes or at assessment. Additional files are not authorized; preserve work and reconcile the reported scope problem.",
      );
    const blocked = accepted.declarations
      .filter((entry) => entry.status === "blocked")
      .map((entry) => entry.id);
    if (blocked.length)
      throw new ProductError(
        "ASSESSMENT_BLOCKED",
        `The assessment reports blocked contextual work: ${blocked.join(", ")}. Resolve the explanation and submit renewed evidence before checks.`,
      );
    session.record({ type: "assessment-accepted" });
    session.journal.requireAuthorized();
  }
  const operationStart = session.observation.operations.length;
  const phases: ("fixes" | "checks")[] = resumed
    ? ["checks"]
    : ["fixes", "checks"];
  for (const phase of phases) {
    for (const selected of operations(executedProfile(report), phase)) {
      const matches = (fix: { declaration: string; id: string }) =>
        fix.declaration === selected.declaration &&
        fix.id === selected.operation.id;
      if (phase === "fixes" && deferredFix) {
        if (matches(deferredFix)) deferredFix = null;
        continue;
      }
      if (phase === "fixes" && deferred.some(matches)) continue;
      const overwriteAllowed =
        phase === "fixes" &&
        confirmedFix?.declaration === selected.declaration &&
        confirmedFix.id === selected.operation.id;
      if (phase === "fixes" && confirmedFix && !overwriteAllowed) continue;
      confirmedFix = null;
      const evidence = await session.authorProcess(
        { phase, declaration: selected.declaration, id: selected.operation.id },
        (onSpawn) =>
          execute(root, selected, report.selection, report.resolved, onSpawn, {
            overwriteAllowed,
          }),
        verifyInstalled,
      );
      if (evidence.error)
        throw new ProductError(
          evidence.error,
          `Operation ${selected.declaration}/${selected.operation.id} did not return a successful process and protocol result. Read its logs and preserve changes.`,
        );
      if (evidence.result?.status === "blocked")
        throw new ProductError(
          "OPERATION_BLOCKED",
          `Operation ${selected.declaration}/${selected.operation.id} is blocked: ${evidence.result.message}`,
        );
      if (evidence.result?.status === "confirmation-required") {
        // A fix that needs confirmation must have made no change.
        const changed = session.journal.operationChanges(
          session.observation.operations.length - 1,
        );
        if (changed.length)
          throw new ProductError(
            "PROTOCOL_ERROR",
            `Fix ${selected.declaration}/${selected.operation.id} returned confirmation-required after changing ${changed.join(", ")}; a fix that needs confirmation must make no change. Read its logs and preserve changes.`,
          );
        throw fixConfirmationRequired(
          { declaration: selected.declaration, id: selected.operation.id },
          evidence.result.message,
        );
      }
      session.record({
        type: "operation-accepted",
        description: `${phase}: ${selected.declaration}/${selected.operation.id} (${evidence.result!.status})`,
      });
    }
    if (phase === "fixes" && report.guidance.length) {
      if (report.discovery)
        installation.scopeAfterFixes = workSnapshot(
          root,
          session.observation,
          report.resolved,
        );
      const request = workRequest(root, session.observation, installation);
      // When every contextual declaration's recorded assessment is reused,
      // the run accepts them, bound to this run, and goes on to its checks.
      if (request.declarations.every((declaration) => declaration.reused)) {
        const accepted = validateAssessment(
          root,
          { workRequest: request },
          { format: formats.assessment, declarations: [] },
          {
            snapshot: request.snapshot,
            changedPaths: session.journal.agentChanges(),
          },
        );
        session.reuseAssessment(
          request,
          installation,
          accepted,
          reusedAssessments(request.declarations, (id) =>
            accepted.declarations.find((entry) => entry.id === id),
          ),
        );
      } else {
        session.journal.open();
        session.pauseForContext(request, installation);
      }
    }
  }
  const run = session.observation;
  const failed = run.operations
    .slice(operationStart)
    .filter((evidence) => evidence.result?.status === "failed");
  if (failed.length) {
    // Each failed check names its declaration's installed rules, if any.
    const cited = installedRules(report.resolved.declarations);
    const checks = failed.map(({ operation }) => {
      const rules = cited.get(operation.declaration);
      return `${operation.declaration}/${operation.id}${rules ? ` (rules: ${rules})` : ""}`;
    });
    throw new ProductError(
      "CHECKS_FAILED",
      `Standards checks failed: ${checks.join(", ")}. All remaining ordinary check evidence was collected.`,
    );
  }
  session.record({ type: "final-verification" });
  verifyInstalled();
  session.journal.continue();
  session.journal.requireAuthorized();
  // Only a run with contextual work observes the project as it completes.
  const observed =
    report.guidance.length || run.assessments.length
      ? observeWork(root, concreteScope(report.resolved))
      : undefined;
  if (
    observed &&
    run.assessments.length &&
    run.assessments[0]!.snapshot !==
      snapshotOf(observed, run.retryHistory?.length ?? 0)
  )
    throw new ProductError(
      "STALE_ASSESSMENT",
      "Project content changed after assessment. Refresh the work request, reassess, and rerun checks.",
    );
  session.complete(
    installation,
    operationStart,
    observed ? assessedScopes(observed, installation) : {},
  );
}

export async function resume(
  project: string,
  cliVersion: string,
  assessmentPath?: string,
  retry = false,
  confirmed = false,
  defer = false,
) {
  return resumeRun(
    project,
    cliVersion,
    retry,
    confirmed,
    defer,
    assessmentPath === undefined
      ? undefined
      : () => {
          try {
            return JSON.parse(
              readFileSync(resolve(project, assessmentPath), "utf8"),
            ) as unknown;
          } catch {
            throw new ProductError(
              "ASSESSMENT_FORMAT",
              "Cannot read the assessment file as JSON. Correct the file and resubmit.",
            );
          }
        },
  );
}

// Submits an assessment held in memory, as `adopt` does with the one its
// answers file carries.
export async function submitAssessment(
  project: string,
  cliVersion: string,
  assessment: unknown,
) {
  return resumeRun(project, cliVersion, false, false, false, () => assessment);
}

// A resumed run continues with the assessment the reader returns, or with a
// refreshed work request without a reader.
async function resumeRun(
  project: string,
  cliVersion: string,
  retry: boolean,
  confirmed: boolean,
  defer: boolean,
  readAssessment?: () => unknown,
) {
  return withResumedRun(
    project,
    cliVersion,
    retry,
    confirmed,
    async (session, installation) => {
      if (!installation) {
        const run = session.observation;
        return startRun(
          run.startInput!,
          cliVersion,
          run.inspection,
          null,
          session,
        );
      }
      const root = projectRoot(project);
      if (retry) {
        const prerequisites = await session.prerequisites((onSpawn) =>
          preflight(
            root,
            executedProfile(installation.report, session.observation.deferred),
            onSpawn,
          ),
        );
        if (prerequisites.some((probe) => probe.code))
          throw new ProductError(
            "PREREQUISITES_BLOCKED",
            "Resolve the reported prerequisite problems before retry.",
          );
        session.record({ type: "retry-verification" });
        const progress = session.observation.installation;
        if (progress && !progress.complete)
          install(root, session, installation);
        return advance(root, session, installation);
      }
      // The session accepts confirmation and deferral only for a run stopped
      // for it.
      if (confirmed)
        return advance(root, session, installation, {
          kind: "confirmed",
          fix: confirmationStop(session.observation)!.operation,
        });
      if (defer) {
        const stop = confirmationStop(session.observation)!;
        const { declaration, id } = stop.operation;
        session.record({
          type: "fix-deferred",
          deferral: {
            declaration,
            id,
            reason: `${declinedOverwrite} ${stop.message}`,
          },
        });
        return advance(root, session, installation, {
          kind: "deferred",
          fix: stop.operation,
        });
      }
      session.record({ type: "assessment-reading" });
      await advance(root, session, installation, {
        kind: "assessment",
        assessment: readAssessment?.(),
      });
    },
    defer,
  );
}

export async function inspectRetained(
  project: string,
  cliVersion: string,
  scope?: string,
) {
  return (await retainedInspection(project, cliVersion, scope)).report;
}

// The retained inspection with its discovery drafts, which adopt compares
// recorded scope answers with, written even with a proposal when asked.
export async function inspectRetainedDrafted(
  project: string,
  cliVersion: string,
  scope: string | undefined,
  drafts: boolean,
  accountPatch?: Accounts,
) {
  const inspected = await retainedInspection(
    project,
    cliVersion,
    scope,
    drafts,
    accountPatch,
  );
  return { report: inspected.report, drafts: inspected.drafts };
}

async function retainedInspection(
  project: string,
  cliVersion: string,
  scope?: string,
  drafts = false,
  accountPatch?: Accounts,
  accountsAtStart?: Accounts,
) {
  const root = projectRoot(project);
  if (!existsSync(join(root, ".repo-standards/state.json")))
    throw new ProductError(
      "NO_SELECTION",
      "No complete adoption is recorded. Inspect a public source with --source, --standards-version and --profile.",
    );
  // Over a preserved update, the recorded adoption is the one at its start.
  const recorded =
    findPreservedRun(root).preserved?.previous ?? readRecordedAdoption(root)!;
  const { selection, scopeEvidence } = recorded;
  const inspected = await inspectForStart(
    {
      project: root,
      ...(scope ? { scope } : {}),
      source: selection.standards.repository,
      standardsVersion: selection.standards.version,
      profile: selection.profile,
      platform: selection.platform,
      checks: selection.checks,
      ...(accountPatch ? { accountPatch } : { keepRecordedAccounts: true }),
    },
    cliVersion,
    recorded,
    undefined,
    { drafts, accountsAtStart },
  );
  return {
    ...inspected,
    report: {
      ...inspected.report,
      retained: true,
      ...(scopeEvidence
        ? { historicalScope: retainedScopeProjection(scopeEvidence) }
        : {}),
    },
  };
}
