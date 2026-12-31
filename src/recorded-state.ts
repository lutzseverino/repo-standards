import { parse } from "yaml";
import {
  changedAccountRoles,
  validAccounts,
  type Accounts,
} from "./accounts.js";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { validImpact, type Impact } from "./adopter-action.js";
import { dirname, join } from "node:path";
import { hash, type SourceObservations } from "./acquisition.js";
import {
  inventory,
  json,
  lockPath,
  relativePath,
  requirePinnedCli,
} from "./adoption-files.js";
import { ProductError } from "./errors.js";
import {
  excludedArchivedRun,
  formatAge,
  formats,
  newerFormat,
  readableFormat,
  recordPath,
  requireFormat,
  retiredFormat,
  retiredRun,
} from "./formats.js";
import type { Declaration } from "./model.js";
import type { DeferredFix } from "./remote-setup.js";
import type { ReusedAnswer } from "./reused-answers.js";
import {
  committedFiles,
  git,
  targetObservation,
  type Blocker,
  type Content,
  type Observation,
} from "./observation.js";
import {
  retainedScopeEvidence,
  type RetainedScopeEvidence,
} from "./scope-evidence.js";
import { linkTextAt, linkedSkillTarget } from "./targets.js";
import { retainedSource, type RetainedSource } from "./retained-source.js";
import {
  validExecutionEvidence,
  type ExecutionEvidence,
} from "./work-evidence.js";
import { dictionary, record } from "./records.js";
import { isCheckLocation, type CheckLocation } from "./check-locations.js";
import { defaultPlatform } from "./platforms.js";

// The one reader of a recorded adoption: everything the last complete adoption
// left under the product state directory, read and verified together, after the
// format gate over those records and the run records in Git's
// directory. The lock binds the durable state and every retained product file
// by hash, so nothing recorded is interpreted before it matches, and any
// mismatch fails once with the state-integrity diagnostic whichever command is
// reading. Commands that act on an active run, whose recorded adoption an
// update may be replacing, run the format gate alone after checking the pin.

export interface RecordedSelection {
  cli: { package: string; version: string };
  standards: { repository: string; version: string; commit: string };
  profile: string;
  // The hosting platform the project selected.
  platform: string;
  checks: CheckLocation;
  accounts?: Accounts;
}

type Baseline = Pick<Content, "sha256" | "executable">;
interface RecordedLock {
  format: string;
  // A lock may omit platform, which then means github.
  selection: Omit<RecordedSelection, "platform" | "checks" | "accounts"> & {
    platform?: unknown;
    checks?: unknown;
    accounts?: unknown;
  };
  inspection: string;
  files: Record<string, Baseline>;
  state: Baseline;
}
// The execution-evidence slice and its validation belong to work evidence.
interface RecordedState extends ExecutionEvidence {
  lastComplete: {
    run: string;
    inspection: string;
    completedAt: string;
    head: string;
  };
  baselines: Record<string, Baseline>;
  skills: Record<string, string[]>;
  // Each installed skill link's text, by path.
  links: Record<string, string>;
  checks: unknown[];
  assessments: unknown[];
  // The fixes the last complete run deferred. State an earlier CLI wrote has
  // none.
  deferred?: DeferredFix[];
  // The recorded answers the run reused, and each contextual declaration's
  // scoped files at completion, by identity. The previous release's state has
  // neither.
  reused?: ReusedAnswer[];
  assessedScopes?: Record<string, string>;
  // What adopters must do about the update the last complete run applied.
  // The previous release's state has none.
  impact?: Impact;
}
type RecordedFile = Extract<Observation, { type: "file" }>;

export interface RecordedAdoption {
  selection: RecordedSelection;
  // Every file the last complete adoption installed or retained, by project path.
  files: Record<string, Baseline>;
  // Last-complete evidence, installed baselines, skills, checks, assessments
  // and execution evidence.
  state: RecordedState;
  // The verified bytes of durable state, which an update keeps until it completes.
  stateFile: RecordedFile;
  resolved: { declarations: Declaration[] };
  // The retained scope evidence of the last complete run, when the adoption
  // retains any.
  scopeEvidence?: RetainedScopeEvidence;
  // Verifies that the inputs directory holds only the files the lock records,
  // whose retained scripts and resources the checks run.
  verifyInputs(): void;
  // The retained standards as a standards source, after verifying the inputs.
  // Installed exact content the inputs keep no copy of is read from its
  // verified target, or from the verified snapshot of the recorded source when
  // the target was edited, which needs the source to be reachable.
  source(observations?: SourceObservations): Promise<RetainedSource>;
}

const lockFile = ".repo-standards/lock.json";
const stateFile = ".repo-standards/state.json";
const inputs = ".repo-standards/inputs";
const retainedRoot = `${inputs}/source`;
const resolvedFile = `${inputs}/resolved.json`;
const scopeFile = `${inputs}/scope-history.json`;
const manifestFile = `${inputs}/standards.yaml`;

function unreadable(): never {
  throw new ProductError(
    "STATE_INTEGRITY",
    "Recorded adoption state cannot be read. Restore the committed product state.",
  );
}

function invalid(): never {
  throw new ProductError(
    "STATE_INTEGRITY",
    "Recorded adoption state failed integrity validation. Restore the committed product state.",
  );
}

function text(value: Pick<Content, "content" | "encoding">) {
  return Buffer.from(value.content, value.encoding).toString("utf8");
}

// Every recorded link is the skill link of a recorded skill, with the text the
// product writes there.
function validLinks(links: unknown, skills: Record<string, string[]>) {
  return (
    !!links &&
    typeof links === "object" &&
    !Array.isArray(links) &&
    Object.entries(links).every(
      ([path, text]) =>
        linkTextAt(path) === text &&
        Object.hasOwn(skills, linkedSkillTarget(path)!),
    )
  );
}

// Decodes durable state in its committed format, or in the previous release's,
// which lacks the reused answers and assessed scopes.
function decodeState(
  value: Pick<Content, "content" | "encoding">,
): RecordedState {
  let state: RecordedState;
  try {
    state = JSON.parse(text(value)) as RecordedState;
  } catch {
    unreadable();
  }
  requireFormat(stateFile, state, formats.state);
  if (
    !state?.lastComplete ||
    !state.baselines ||
    !state.skills ||
    !validLinks(state.links, state.skills) ||
    !Array.isArray(state.checks) ||
    !Array.isArray(state.assessments) ||
    (state.deferred !== undefined && !Array.isArray(state.deferred)) ||
    (state.format === formats.state
      ? !Array.isArray(state.reused) ||
        !state.assessedScopes ||
        typeof state.assessedScopes !== "object" ||
        Array.isArray(state.assessedScopes) ||
        !validImpact(state.impact)
      : state.reused !== undefined ||
        state.assessedScopes !== undefined ||
        state.impact !== undefined) ||
    !validExecutionEvidence(state)
  ) {
    invalid();
  }
  return state;
}

function decode(lock: Observation, observed: Observation) {
  if (lock.type !== "file" || observed.type !== "file")
    throw new ProductError(
      "STATE_INTEGRITY",
      "Complete adoption state or integrity lock is missing.",
    );
  let pinned: RecordedLock;
  try {
    pinned = JSON.parse(text(lock)) as RecordedLock;
  } catch {
    unreadable();
  }
  const state = decodeState(observed);
  if (
    !readableFormat(pinned, formats.lock) ||
    pinned.state?.sha256 !== observed.sha256 ||
    pinned.state.executable !== observed.executable ||
    !pinned.selection ||
    (pinned.selection.platform !== undefined &&
      typeof pinned.selection.platform !== "string") ||
    !isCheckLocation(pinned.selection.checks) ||
    (pinned.selection.accounts !== undefined &&
      (pinned.format !== formats.lock ||
        !validAccounts(
          pinned.selection.accounts,
          pinned.selection.platform ?? defaultPlatform,
        ))) ||
    !pinned.files
  ) {
    invalid();
  }
  return { pinned, state, stateFile: observed };
}

// Where a recorded adoption's files are read: the working tree, or the commit
// an incomplete or abandoned run started from. Each product file is observed
// without following links, with whether it was safe to read, and so is each
// installed target, which reads as unsafe when it cannot be read safely.
interface ProductFiles {
  observe(path: string): { value: Observation; safe: boolean };
  inventory(path: string): string[];
  targets(paths: string[]): Observation[];
}

function workingTree(root: string): ProductFiles {
  return {
    observe(path) {
      const blockers: Blocker[] = [];
      const value = targetObservation(root, path, blockers);
      return { value, safe: blockers.length === 0 };
    },
    inventory: (path) => inventory(root, path),
    targets: (paths) =>
      paths.map((path) => {
        const blockers: Blocker[] = [];
        const value = targetObservation(root, path, blockers);
        return blockers.length ? { type: "unsafe" } : value;
      }),
  };
}

// The tree of committed files at a path: the file there, or the directory of
// those under it.
function committedTree(
  files: ReadonlyMap<string, Observation>,
  path: string,
): Observation {
  const found = files.get(path);
  if (found) return found;
  const tree: Observation = { type: "directory", entries: {} };
  let any = false;
  for (const [name, value] of files) {
    if (!name.startsWith(path + "/")) continue;
    any = true;
    const parts = name.slice(path.length + 1).split("/");
    let directory = tree;
    for (const part of parts.slice(0, -1)) {
      const child = (directory.entries[part] ??= {
        type: "directory",
        entries: {},
      });
      if (child.type !== "directory") return { type: "unsafe" };
      directory = child;
    }
    directory.entries[parts.at(-1)!] = value;
  }
  return any ? tree : { type: "missing" };
}

// A commit's files, read as Git stores them.
function commitFiles(root: string, commit: string): ProductFiles {
  const files = committedFiles(root, commit, [".repo-standards"]);
  return {
    observe(path) {
      const value = files.get(path) ?? { type: "missing" };
      return { value, safe: value.type !== "unsafe" };
    },
    inventory: (path) =>
      [...files.keys()]
        .filter((name) => name.startsWith(path + "/"))
        .map((name) => name.slice(path.length + 1))
        .sort(),
    targets(paths) {
      const committed = committedFiles(root, commit, paths);
      return paths.map((path) => committedTree(committed, path));
    },
  };
}

// Every product file the lock records, observed without following links and
// matched against its recorded hash and mode before anything reads it.
function verifiedProductFiles(
  product: ProductFiles,
  files: Record<string, Baseline>,
) {
  const verified: Record<string, RecordedFile> = dictionary();
  for (const [path, expected] of Object.entries(files).filter(([path]) =>
    path.startsWith(".repo-standards/"),
  )) {
    relativePath(path);
    const { value: actual, safe } = product.observe(path);
    if (
      !safe ||
      actual.type !== "file" ||
      actual.sha256 !== expected?.sha256 ||
      actual.executable !== expected.executable
    ) {
      throw new ProductError(
        "STATE_INTEGRITY",
        `Retained product material changed: ${path}. Restore it from the adopting project's committed baseline.`,
      );
    }
    verified[path] = actual;
  }
  return verified;
}

function recordedResolution(value: RecordedFile | undefined) {
  if (!value) unreadable();
  let resolved: { declarations: Declaration[] };
  try {
    resolved = JSON.parse(text(value)) as { declarations: Declaration[] };
  } catch {
    unreadable();
  }
  if (!Array.isArray(resolved?.declarations)) invalid();
  return resolved;
}

function recordedScopeEvidence(value: RecordedFile) {
  try {
    return retainedScopeEvidence(JSON.parse(text(value)));
  } catch (error) {
    // The scope-evidence module reports its own integrity failures; only a
    // file this reader cannot parse becomes unreadable scope evidence.
    if (error instanceof ProductError) throw error;
    throw new ProductError(
      "STATE_INTEGRITY",
      "Recorded discovery history cannot be read. Restore the committed product state.",
    );
  }
}

// A record's JSON, read without verification, for its pin or format alone.
function unverifiedRecord(path: string): unknown {
  try {
    return lstatSync(path, { throwIfNoEntry: false })?.isFile()
      ? JSON.parse(readFileSync(path, "utf8"))
      : undefined;
  } catch {
    return undefined;
  }
}

// All readers share the same top-level archive view. Recognizing the exact
// excluded marker uses only regular files; the old body grants no recovery
// authority. Other entries keep their owning reader's validation.
export function archivedRunRecords(directory: string) {
  return readdirSync(directory)
    .sort()
    .filter((name) => name.endsWith(".json"))
    .map((name) => join(directory, name))
    .filter((path) => !excludedArchivedRun(unverifiedRecord(path)));
}

// Read only the pin before checking any record's format or contents. An active
// run owns the pin, even while updating an adoption whose lock still names the
// former CLI. If a future schema no longer exposes this field, the format gate
// supplies the pinned-CLI diagnostic instead.
export function requireRecordedCli(
  root: string,
  runRecord: string,
  running: string,
) {
  const record = unverifiedRecord(
    existsSync(runRecord) ? runRecord : join(root, lockFile),
  ) as { selection?: { cli?: { version?: unknown } } } | undefined;
  const pinned = record?.selection?.cli?.version;
  if (typeof pinned === "string") requirePinnedCli(root, pinned, running);
}

// A committed product record in a retired format, which a fresh adoption removes
// with the rest of the product state directory.
export interface RetiredRecord {
  path: string;
  format: string;
  expected: string;
}

// After any required pin check, every command that reads product records
// rejects an unsupported format before further reads or writes, so the
// diagnostic is the same whichever record the command would have read first:
// committed state, retained scope evidence, the integrity lock, the active run
// record, or a run report archived by abandonment, apart from the exact v6
// archives excluded from the shared archive view. A newer format anywhere
// requires the pinned CLI. A retired active run record may hold unfinished
// work, so it blocks everything else. Retired committed records are returned
// to a caller that adopts fresh over them, or that continues the run doing so,
// and rejected otherwise; every committed record present must then carry its
// artifact's current or retired format. Otherwise records that cannot be read
// are left to their owners.
export function rejectUnsupportedRecords(
  root: string,
  runRecord: string,
  { retiredState = false } = {},
): RetiredRecord[] {
  const archive = join(dirname(runRecord), "repo-standards-reports");
  const archived = lstatSync(archive, { throwIfNoEntry: false })?.isDirectory()
    ? archivedRunRecords(archive)
    : [];
  const records = [
    ...(
      [
        [lockFile, formats.lock],
        [stateFile, formats.state],
        [scopeFile, formats.scopeHistory],
      ] as const
    ).map(([path, format]) => ({
      where: path,
      value: unverifiedRecord(join(root, path)),
      format,
      kind: "committed" as const,
    })),
    ...[runRecord, ...archived].map((path, index) => ({
      where: recordPath(root, path),
      value: unverifiedRecord(path),
      format: formats.run,
      kind: index ? ("archived" as const) : ("active" as const),
    })),
  ].map((record) => ({
    ...record,
    age: formatAge(record.value, record.format),
  }));
  const newer = records.find(({ age }) => age === "newer");
  if (newer) throw newerFormat(newer.where, newer.value, newer.format);
  const retired = records.filter(({ age }) => age === "retired");
  const active = retired.find(({ kind }) => kind === "active");
  if (active) throw retiredRun(active.where, active.value, active.format);
  const committed = retired.filter(({ kind }) => kind === "committed");
  const rejected = retiredState
    ? retired.find(({ kind }) => kind === "archived")
    : retired[0];
  if (rejected)
    throw retiredFormat(rejected.where, rejected.value, rejected.format);
  // Removing retired product state is confirmed only when every committed
  // record present is one of its own artifact, current or retired. Any other
  // file there fails integrity, as a malformed format does everywhere else.
  if (committed.length)
    for (const { where, value, format, kind, age } of records) {
      if (
        kind !== "committed" ||
        age ||
        !lstatSync(join(root, where), { throwIfNoEntry: false })
      )
        continue;
      if (!readableFormat(value, format)) {
        throw new ProductError(
          "STATE_INTEGRITY",
          `${where} is not a readable ${format} record or a retired version of it, so the retired product state cannot be removed. Restore the committed product state.`,
          { path: where },
        );
      }
    }
  return committed.map(({ where, value, format }) => ({
    path: where,
    format: (value as { format: string }).format,
    expected: format,
  }));
}

// An active run in the current format, which the pin check has matched with
// this CLI, may be a fresh adoption that has not yet removed the retired
// product state it confirmed. Commands that act on that run read the run,
// never that state.
export function activeRunExemption(runRecord: string) {
  return { retiredState: existsSync(runRecord) };
}

// Reads the recorded adoption of the project at root, or nothing when neither
// the lock nor durable state exists. Unsupported record formats are rejected first.
// When the checkout holds what an abandoned run left, the state-integrity
// failure names the way forward from there.
export function readRecordedAdoption(
  root: string,
): RecordedAdoption | undefined {
  try {
    return readFrom(root, workingTree(root));
  } catch (error) {
    if (!(error instanceof ProductError) || error.code !== "STATE_INTEGRITY")
      throw error;
    const preserved = abandonedOver(root);
    if (!preserved) throw error;
    throw new ProductError(
      error.code,
      `${error.message} The checkout holds the uncommitted changes that abandoned run ${preserved} left in place of the recorded adoption. Run adopt in this checkout to adopt again in place over them, or commit or discard them through the project's normal workflow.`,
      error.details,
    );
  }
}

// The recorded adoption in a commit, such as the HEAD an incomplete or
// abandoned update started from, while the working tree holds that run's
// product state. The format gate still reads the working tree's records.
export function readCommittedAdoption(
  root: string,
  commit: string,
): RecordedAdoption | undefined {
  return readFrom(root, commitFiles(root, commit));
}

// The abandoned run whose installation wrote the working tree's lock, read
// without verification, to name the way forward from what it left.
function abandonedOver(root: string) {
  const inspection = (
    unverifiedRecord(join(root, lockFile)) as
      { inspection?: unknown } | undefined
  )?.inspection;
  const archive = join(dirname(lockPath(root)), "repo-standards-reports");
  if (
    typeof inspection !== "string" ||
    !lstatSync(archive, { throwIfNoEntry: false })?.isDirectory()
  )
    return undefined;
  for (const path of archivedRunRecords(archive)) {
    const run = unverifiedRecord(path) as
      { id?: unknown; inspection?: unknown; abandoned?: unknown } | undefined;
    if (run?.abandoned === true && run.inspection === inspection)
      return typeof run.id === "string" ? run.id : undefined;
  }
  return undefined;
}

function readFrom(
  root: string,
  product: ProductFiles,
): RecordedAdoption | undefined {
  rejectUnsupportedRecords(root, lockPath(root));
  const lock = product.observe(lockFile).value;
  const state = product.observe(stateFile).value;
  if (lock.type === "missing" && state.type === "missing") return undefined;
  const decoded = decode(lock, state);
  const { pinned } = decoded;
  const verified = verifiedProductFiles(product, pinned.files);
  const { accounts, ...selection } = pinned.selection;
  if (pinned.format === formats.lock) {
    const selectionFile = verified[".repo-standards/selection.yaml"];
    if (!selectionFile) invalid();
    let declared: unknown;
    try {
      declared = record(parse(text(selectionFile))).accounts;
    } catch {
      invalid();
    }
    if (
      declared !== undefined &&
      !validAccounts(
        declared,
        (selection.platform as string | undefined) ?? defaultPlatform,
      )
    )
      invalid();
    if (changedAccountRoles(accounts as Accounts | undefined, declared).length)
      throw new ProductError(
        "STATE_INTEGRITY",
        "Selection accounts differ from the integrity lock. Restore the recorded adoption.",
      );
  }
  const resolved = recordedResolution(verified[resolvedFile]);
  const scope = verified[scopeFile];
  const verifyInputs = () => {
    const recorded = Object.keys(pinned.files)
      .filter((path) => path.startsWith(`${inputs}/`))
      .map((path) => path.slice(inputs.length + 1))
      .sort();
    if (json(product.inventory(inputs)) !== json(recorded))
      throw new ProductError(
        "STATE_INTEGRITY",
        "Retained input inventory changed.",
      );
  };
  return {
    selection: {
      ...selection,
      ...(accounts === undefined ? {} : { accounts: accounts as Accounts }),
      platform:
        (pinned.selection.platform as string | undefined) ?? defaultPlatform,
      checks: pinned.selection.checks as CheckLocation,
    },
    files: pinned.files,
    state: decoded.state,
    stateFile: decoded.stateFile,
    resolved,
    ...(scope ? { scopeEvidence: recordedScopeEvidence(scope) } : {}),
    verifyInputs,
    source(observations) {
      verifyInputs();
      const manifest = verified[manifestFile];
      if (!manifest) unreadable();
      const retained = new Map<string, Content>();
      for (const [path, value] of Object.entries(verified))
        if (path.startsWith(`${retainedRoot}/`))
          retained.set(path.slice(retainedRoot.length + 1), value);
      return retainedSource(
        {
          project: root,
          identity: pinned.selection.standards,
          manifest: text(manifest),
          retained,
          declarations: resolved.declarations,
          baselines: decoded.state.baselines,
          skills: decoded.state.skills,
          targets: (paths) => product.targets(paths),
        },
        observations,
      );
    },
  };
}

// An incomplete update may have replaced the retained inputs and lock already.
// Its clean HEAD at start still holds the last complete adoption's committed
// evidence. Read only that proposal, verified against that commit's lock;
// neither the active proposal nor an archived run supplies it.
export function readCommittedScopeProposal(
  root: string,
  head: string | null,
  inspection: string | undefined,
) {
  if (!inspection) return null;
  if (!head) invalid();
  const read = (path: string) => {
    const result = git(root, ["show", `${head}:${path}`]);
    if (result.status !== 0) unreadable();
    return result.stdout;
  };
  let lock: RecordedLock;
  try {
    lock = JSON.parse(read(lockFile)) as RecordedLock;
  } catch {
    unreadable();
  }
  if (
    !readableFormat(lock, formats.lock) ||
    lock.inspection !== inspection ||
    !lock.files
  )
    invalid();
  const expected = lock.files[scopeFile];
  if (!expected) return null;
  const bytes = read(scopeFile);
  if (hash(bytes) !== expected.sha256) invalid();
  let value: unknown;
  try {
    value = JSON.parse(bytes);
  } catch {
    unreadable();
  }
  const evidence = retainedScopeEvidence(value);
  if (evidence.inspection !== inspection) invalid();
  return evidence.discovery?.proposal ?? null;
}
