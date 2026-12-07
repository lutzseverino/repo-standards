import type { Accounts } from "./accounts.js";
import type { Impact, ReleaseAction } from "./adopter-action.js";
import type { Declaration } from "./model.js";
import type { ReusedAnswer } from "./reused-answers.js";
import type { Blocker, HashInventory } from "./observation.js";
import type { ScopeChange } from "./scope-evidence.js";
import type { ScopeProposal } from "./scope.js";
import {
  declarationTargets,
  installationTarget,
  type InstallationOwner,
} from "./targets.js";

// One renderer turns an inspection report, a status record or an outdated
// report into a Markdown summary. It is a pure function of that input, so the same input renders the
// same bytes. It describes what the input records and nothing else: it names
// no workflow and does not say what to do with an update.

interface Selection {
  cli: { version: string };
  standards: { repository: string; version: string; commit: string };
  profile: string;
  platform: string;
  checks: string;
  accounts?: Accounts;
}
interface OperationDefinition {
  declaration: string;
  phase: string;
  id: string;
  "timeout-seconds": number;
  run: { executable: string; script: string; arguments: string[] };
  prerequisite: { "version-arguments": string[]; version: string };
}
interface ChangedFile {
  path: string;
  before: HashInventory;
  after: HashInventory;
}
interface SkillLink {
  target: string;
  action: string;
}

export interface InspectionReport {
  selection: Selection;
  previousSelection?: Selection;
  update?: string[];
  changedAccounts?: string[];
  updateClass?: "exact" | "contextual";
  contextualChanges?: { id: string; changes: string[] }[];
  resolved: { declarations: Declaration[] };
  exact: {
    id: string;
    target: string;
    action: string;
    files: ChangedFile[];
    link?: SkillLink;
  }[];
  guidance: { id: string; targets: string[]; discoveryRequired?: boolean }[];
  operations: OperationDefinition[];
  systemSkills: {
    name: string;
    target: string;
    action: string;
    link: SkillLink;
  }[];
  removed?: (InstallationOwner & { target: string; files: ChangedFile[] })[];
  kept?: (InstallationOwner & { target: string })[];
  discardedEdits: string[];
  confirmation: { required: boolean };
  retiredState?: {
    target: string;
    records: { path: string; format: string; expected: string }[];
    files: string[];
  };
  discovery?: {
    declarations: { id: string }[];
    proposal?: unknown;
    draft?: ScopeProposal;
  };
  scopeChanges?: ScopeChange[];
  retired?: Declaration[];
  remoteSetup: {
    declaration: string;
    id: string;
    status: string;
    reason?: string;
  }[];
  adopterAction: { derived: string; authored?: string };
  start: { eligible: boolean | null; blockers: Blocker[] };
  identity: string;
}

interface OperationEvidence {
  operation: { declaration: string; phase: string; id: string };
  result: { status: string; message: string } | null;
  error: string | null;
}
interface DeferredRemoteSetup {
  declaration: string;
  id: string;
  reason: string;
}
interface RunRecord {
  id: string;
  inspection: string;
  selection: Selection;
  head: string | null;
  outcome: string;
  phase: string;
  reason: string;
  operations: OperationEvidence[];
  deferred: DeferredRemoteSetup[];
  reused: ReusedAnswer[];
  changes: string[];
  completed: string[];
  uncertain: string[];
  nextAction: string;
  previousComplete?: { lastComplete: { run: string } };
}
export interface StatusRecord {
  readyToCommit: boolean;
  readinessReasons: string[];
  selection: Selection | null;
  lastComplete: {
    run: string;
    inspection: string;
    completedAt: string;
    head: string;
  } | null;
  operations?: OperationEvidence[];
  deferred?: DeferredRemoteSetup[];
  reused: ReusedAnswer[];
  changeSet?: { path: string; phases: string[] }[];
  scopeChanges?: ScopeChange[];
  impact?: Impact;
  active: RunRecord | null;
  execution?: string;
  abandoned: RunRecord[];
  stateError?: { code: string; message: string };
}

// Inline code that holds any text, including backticks.
export function code(value: string) {
  const longest = Math.max(
    0,
    ...[...value.matchAll(/`+/g)].map((match) => match[0].length),
  );
  const fence = "`".repeat(longest + 1);
  const padded =
    value.startsWith("`") || value.endsWith("`") ? ` ${value} ` : value;
  return fence + padded + fence;
}

// Recorded prose, such as messages and next actions, as literal Markdown text
// on one line: inline markup is escaped, and so is a leading marker that would
// start a heading, list, or quote.
export function text(value: string) {
  return value
    .replace(/\r?\n/g, " ")
    .replace(/[\\`*_<>[\]~&]/g, (character) => `\\${character}`)
    .replace(/^([#+=-])/, "\\$1")
    .replace(/^(\d+)([.)])/, "$1\\$2");
}

function cell(value: string) {
  return value.replace(/\r?\n/g, " ").replace(/\|/g, "\\|");
}

export function table(headings: string[], rows: string[][]) {
  return [
    `| ${headings.join(" | ")} |`,
    `| ${headings.map(() => "---").join(" | ")} |`,
    ...rows.map((row) => `| ${row.map(cell).join(" | ")} |`),
  ].join("\n");
}

export function section(heading: string, body: string) {
  return `## ${heading}\n\n${body}`;
}

function list(values: string[], empty: string) {
  return values.length ? values.join(", ") : empty;
}

function selectionRows(
  selection: Selection,
  includeAccounts = !!selection.accounts,
) {
  return [
    ["CLI", code(selection.cli.version)],
    ["Standards source", code(selection.standards.repository)],
    ["Standards version", code(selection.standards.version)],
    ["Standards commit", code(selection.standards.commit)],
    ["Profile", code(selection.profile)],
    ["Platform", code(selection.platform)],
    ["Check location", code(selection.checks)],
    ...(includeAccounts
      ? [
          [
            "Accounts",
            list(
              Object.entries(selection.accounts ?? {}).map(([role, login]) =>
                code(`${role}=${login}`),
              ),
              "none",
            ),
          ],
        ]
      : []),
  ];
}

function declarationTarget(declaration: Declaration) {
  const installed = installationTarget(declaration);
  if (installed !== undefined) return code(installed);
  const { paths, directories } = declarationTargets(declaration);
  return list(
    [...paths, ...directories.map((path) => `${path}/`)].map(code),
    "none",
  );
}

// A changed file's before and after hash inventories name its change.
function fileChange({ before, after }: ChangedFile) {
  if (before.type === "missing")
    return after.type === "missing" ? undefined : "created";
  if (after.type === "missing") return "deleted";
  if (before.type === "file" && after.type === "file") {
    if (before.sha256 === after.sha256)
      return before.executable === after.executable
        ? undefined
        : "mode changed";
    return before.executable === after.executable
      ? "modified"
      : "modified, mode changed";
  }
  return JSON.stringify(before) === JSON.stringify(after)
    ? undefined
    : "replaced";
}

// A confirmed declaration with no scope adds no path and says so.
function scopeTable(changes: (ScopeChange & { none?: boolean })[]) {
  return table(
    ["Declaration", "Added", "Removed"],
    changes.map((change) => [
      code(change.id),
      change.none ? "no scope" : list(change.additions.map(code), "none"),
      list(change.removals.map(code), "none"),
    ]),
  );
}

function noScope(declarations: Declaration[], id: string) {
  return declarations.some(
    (declaration) =>
      declaration.id === id &&
      declaration.kind === "repository" &&
      declaration["no-scope"],
  );
}

function draftTable(draft: ScopeProposal) {
  return table(
    ["Declaration", "Included", "Excluded", "Open questions"],
    draft.declarations.map((entry) => {
      const paths = (decision: string) =>
        list(
          entry.candidates
            .filter((candidate) => candidate.decision === decision)
            .map((candidate) => code(candidate.path)),
          "none",
        );
      return [
        code(entry.id),
        entry.noScope ? "no scope" : paths("include"),
        paths("exclude"),
        entry.unresolved.map(text).join(" ") || "none",
      ];
    }),
  );
}

// The operations that ran, then each deferred remote setup, which did not.
function evidenceTable(
  operations: OperationEvidence[],
  deferred: DeferredRemoteSetup[] = [],
) {
  if (!operations.length && !deferred.length) return "No operations ran.";
  return table(
    ["Phase", "Declaration", "Operation", "Result", "Message"],
    [
      ...operations.map((evidence) => [
        evidence.operation.phase,
        code(evidence.operation.declaration),
        code(evidence.operation.id),
        evidence.result?.status ?? evidence.error ?? "unrecorded",
        text(evidence.result?.message ?? ""),
      ]),
      ...deferred.map((entry) => [
        "fixes",
        code(entry.declaration),
        code(entry.id),
        "deferred",
        text(entry.reason),
      ]),
    ],
  );
}

// Why a reused answer was eligible, in one sentence.
export function reuseReason(answer: ReusedAnswer) {
  switch (answer.kind) {
    case "scope": {
      const { draft, paths } = answer.evidence;
      return `Its discovery guidance and rules are unchanged, ${
        draft === "none"
          ? "it has no discovery script"
          : draft === "decided-from"
            ? "its fresh draft equals the draft the answer was decided from"
            : "its fresh draft equals the recorded entry"
      }, and ${paths.length === 1 ? "the 1 path it names exists" : `all ${paths.length} paths it names exist`}.`;
    }
    case "remote-setup":
      return `The same probe still reports it not ready: ${answer.evidence.deferrals
        .map((entry) => `${entry.declaration}/${entry.id}: ${entry.reason}`)
        .join(" ")}`;
    case "assessment":
      return `Its ${answer.evidence.judgedAgainst.kind === "rules" ? "rules" : "adoption guidance"} and ${
        answer.evidence.scope.basis === "declaration"
          ? "the files in its scope"
          : "the whole project, which the previous state records,"
      } are unchanged since the last complete adoption.`;
  }
}

// The reused answers as a table, for a level-3 subsection.
export function reusedTable(reused: ReusedAnswer[]) {
  return table(
    ["Question", "Kind", "Why"],
    reused.map((answer) => [
      code(answer.id),
      answer.kind,
      text(reuseReason(answer)),
    ]),
  );
}

// Operations, followed by any reused answers in their own subsection, which
// keeps an adoption record's level-2 sections as they are.
function operationsSection(
  operations: OperationEvidence[],
  deferred: DeferredRemoteSetup[] | undefined,
  reused: ReusedAnswer[] | undefined,
) {
  return section(
    "Operations",
    [
      evidenceTable(operations, deferred),
      ...(reused?.length
        ? [`### Reused answers\n\n${reusedTable(reused)}`]
        : []),
    ].join("\n\n"),
  );
}

export function inspectionSummary(report: InspectionReport) {
  const update = report.update !== undefined;
  const parts = [`# Repo Standards ${update ? "update" : "adoption"} proposal`];
  const previous = report.previousSelection;
  const includeAccounts = !!(previous?.accounts || report.selection.accounts);
  const before = previous
    ? selectionRows(previous, includeAccounts)
    : undefined;
  parts.push(
    section(
      "Selection",
      [
        table(
          ["Component", "Before", "After"],
          selectionRows(report.selection, includeAccounts).map(
            ([name, value], index) => [
              name!,
              before ? before[index]![1]! : "none",
              value!,
            ],
          ),
        ),
        update
          ? `Changed components: ${list(report.update!, "none")}.`
          : report.retiredState
            ? "Initial adoption over retired product state."
            : "Initial adoption.",
        ...(report.changedAccounts
          ? [
              `Changed account roles: ${report.changedAccounts.map(code).join(", ")}.`,
            ]
          : []),
      ].join("\n\n"),
    ),
  );

  if (update) {
    const changes = report.contextualChanges ?? [];
    parts.push(
      section(
        "Update class",
        report.updateClass === "exact"
          ? "Exact update: guidance, contextual rules, discovery guidance, operations, retired declarations, and confirmed scope match the retained inputs."
          : [
              `Contextual update: ${changes.length === 1 ? "1 declaration differs" : `${changes.length} declarations differ`} from the retained inputs.`,
              table(
                ["Declaration", "Changes"],
                changes.map((change) => [
                  code(change.id),
                  change.changes.join(", "),
                ]),
              ),
            ].join("\n\n"),
      ),
    );
  }

  // Each changed file, then the skill's link when it changes, alongside it.
  const installed = (owner: string, target: string, action: string) =>
    action === "match"
      ? []
      : [
          [
            code(owner),
            code(target),
            action === "create" ? "created" : "replaced",
          ],
        ];
  const ownerLabel = (owner: InstallationOwner) =>
    owner.systemSkill === undefined
      ? code(owner.id)
      : `system skill ${code(owner.systemSkill)}`;
  const fileRows = (entry: InstallationOwner & { files: ChangedFile[] }) =>
    entry.files.flatMap((file) => {
      const change = fileChange(file);
      return change ? [[ownerLabel(entry), code(file.path), change]] : [];
    });
  const exactRows = [
    ...report.exact.flatMap((entry) => [
      ...fileRows(entry),
      ...(entry.link
        ? installed(entry.id, entry.link.target, entry.link.action)
        : []),
    ]),
    ...(report.removed ?? []).flatMap(fileRows),
    ...report.systemSkills.flatMap((skill) => [
      ...installed(skill.name, skill.target, skill.action),
      ...installed(skill.name, skill.link.target, skill.link.action),
    ]),
  ];
  const changedGuidance = new Map(
    (report.contextualChanges ?? []).map((change) => [
      change.id,
      change.changes,
    ]),
  );
  const guidanceRows = report.guidance
    .filter((entry) => !update || changedGuidance.has(entry.id))
    .map((entry) => [
      code(entry.id),
      entry.discoveryRequired
        ? "discovery not confirmed"
        : noScope(report.resolved.declarations, entry.id)
          ? "no scope"
          : list(entry.targets.map(code), "none"),
      update ? changedGuidance.get(entry.id)!.join(", ") : "added",
    ]);
  parts.push(
    section(
      "Changed declarations",
      [
        exactRows.length
          ? `Exact content:\n\n${table(["Owner", "Path", "Change"], exactRows)}`
          : "No exact content changes.",
        guidanceRows.length
          ? `Contextual declarations:\n\n${table(["Declaration", "Targets", "Changes"], guidanceRows)}`
          : "No contextual declaration changes.",
      ].join("\n\n"),
    ),
  );

  if (report.discardedEdits.length)
    parts.push(
      section(
        "Discarded edits",
        [
          "Replacing or removing these targets discards content that is not their installed baseline:",
          report.discardedEdits.map((path) => `- ${code(path)}`).join("\n"),
          ...(report.confirmation.required
            ? [
                "Confirmation required: starting this run needs confirmation of these discarded edits after review.",
              ]
            : []),
        ].join("\n\n"),
      ),
    );

  if (report.kept?.length)
    parts.push(
      section(
        "Kept targets",
        [
          "These targets leave the selection with edits. They stay in place, and the project now owns them:",
          table(
            ["Owner", "Path"],
            report.kept.map((entry) => [ownerLabel(entry), code(entry.target)]),
          ),
        ].join("\n\n"),
      ),
    );

  const retired = report.retiredState;
  if (retired)
    parts.push(
      section(
        "Retired product state",
        [
          `The run removes the ${code(retired.target)} directory whole, including its ignored generated content. This CLI does not read its records:`,
          table(
            ["Record", "Format", "Current format"],
            retired.records.map((record) => [
              code(record.path),
              code(record.format),
              code(record.expected),
            ]),
          ),
          `Removed files:\n\n${retired.files.map((path) => `- ${code(path)}`).join("\n")}`,
        ].join("\n\n"),
      ),
    );

  parts.push(
    section(
      "Operations",
      report.operations.length
        ? table(
            [
              "Phase",
              "Declaration",
              "Operation",
              "Command",
              "Prerequisite",
              "Timeout",
            ],
            report.operations.map((operation) => [
              operation.phase,
              code(operation.declaration),
              code(operation.id),
              code(
                JSON.stringify([
                  operation.run.executable,
                  operation.run.script,
                  ...operation.run.arguments,
                ]),
              ),
              `${code(JSON.stringify([operation.run.executable, ...operation.prerequisite["version-arguments"]]))} ${code(operation.prerequisite.version)}`,
              `${operation["timeout-seconds"]} s`,
            ]),
          )
        : "No operations.",
    ),
  );

  if (report.remoteSetup.length)
    parts.push(
      section(
        "Remote setup",
        table(
          ["Declaration", "Fix", "Readiness", "Reason"],
          report.remoteSetup.map((entry) => [
            code(entry.declaration),
            code(entry.id),
            entry.status.replace("-", " "),
            text(entry.reason ?? ""),
          ]),
        ),
      ),
    );

  const discovered =
    report.discovery?.declarations.map((declaration) => declaration.id) ?? [];
  let scope: string;
  const draft = report.discovery?.draft;
  if (discovered.length && !report.discovery!.proposal)
    scope = draft
      ? `Discovery scope is not confirmed. Discovery scripts drafted these entries; answer their open questions in the proposal.\n\n${draftTable(draft)}`
      : "Discovery scope is not confirmed.";
  else if (!update) {
    const confirmed = report.resolved.declarations
      .filter((declaration) => discovered.includes(declaration.id))
      .map((declaration) => ({
        id: declaration.id,
        additions: [...declarationTargets(declaration).paths].sort(),
        removals: [],
        none: noScope([declaration], declaration.id),
      }));
    scope = confirmed.length ? scopeTable(confirmed) : "No discovered scope.";
  } else
    scope = report.scopeChanges?.length
      ? scopeTable(report.scopeChanges)
      : "No scope changes.";
  parts.push(section("Scope changes", scope));

  if (update)
    parts.push(
      section(
        "Retired declarations",
        report.retired?.length
          ? table(
              ["Declaration", "Kind", "Target"],
              report.retired.map((declaration) => [
                code(declaration.id),
                declaration.kind,
                declarationTarget(declaration),
              ]),
            )
          : "No retired declarations.",
      ),
    );

  parts.push(
    section(
      "Adopter action",
      [
        text(report.adopterAction.derived),
        report.adopterAction.authored === undefined
          ? `The ${code(report.selection.standards.version)} release sets no author-written adopter action.`
          : `Author-written action of ${code(report.selection.standards.version)}: ${text(report.adopterAction.authored)}`,
      ].join("\n\n"),
    ),
  );

  if (report.start.blockers.length)
    parts.push(
      section(
        "Blockers",
        table(
          ["Code", "Path", "Message"],
          report.start.blockers.map((blocker) => [
            code(blocker.code),
            blocker.path === undefined ? "" : code(blocker.path),
            text(blocker.message),
          ]),
        ),
      ),
    );

  const eligibility =
    report.start.eligible === true
      ? "eligible"
      : report.start.eligible === false
        ? "blocked"
        : "eligible once prerequisites are verified";
  parts.push(
    section(
      "Identity",
      table(
        ["Record", "Value"],
        [
          ["Inspection", code(report.identity)],
          ["Start", eligibility],
        ],
      ),
    ),
  );
  return parts.join("\n\n") + "\n";
}

// The author-written lines of a record's releases that set one or could not
// be read, in release order.
function releaseActionsTable(releases: ReleaseAction[]) {
  const rows = releases.flatMap((release) =>
    release.action !== null
      ? [[code(release.version), text(release.action)]]
      : release.reason
        ? [
            [
              code(release.version),
              `Unreadable: ${code(release.reason.code)} ${text(release.reason.message)}`,
            ],
          ]
        : [],
  );
  return rows.length
    ? table(["Release", "Adopter action"], rows)
    : "No adopted release sets an author-written adopter action.";
}

// What adopters must do, and the steps in order. The two sections end an
// adoption record and always say something meaningful.
function impactSections(impact: Impact) {
  return [
    section(
      "Impact",
      [
        text(impact.derived),
        releaseActionsTable(impact.releases),
        ...(impact.skipped
          ? [
              `The releases since the previous selection could not be listed: ${code(impact.skipped.code)} ${text(impact.skipped.message)}`,
            ]
          : []),
      ].join("\n\n"),
    ),
    section(
      "Migration",
      impact.steps.length === 1
        ? text(impact.steps[0]!)
        : impact.steps
            .map((step, index) => `${index + 1}. ${text(step)}`)
            .join("\n"),
    ),
  ];
}

function activeSummary(run: RunRecord, execution: string | undefined) {
  return [
    "# Repo Standards adoption run",
    section(
      "Selection",
      table(["Component", "Value"], selectionRows(run.selection)),
    ),
    section(
      "Progress",
      [
        table(
          ["Field", "Value"],
          [
            ["Outcome", run.outcome],
            ["Phase", run.phase],
            ...(execution ? [["Execution", execution]] : []),
            ["Reason", text(run.reason)],
          ],
        ),
        run.completed.length
          ? `Completed:\n\n${run.completed.map((entry) => `- ${text(entry)}`).join("\n")}`
          : "Completed: none.",
        run.uncertain.length
          ? `Uncertain:\n\n${run.uncertain.map((entry) => `- ${text(entry)}`).join("\n")}`
          : "Uncertain: none.",
      ].join("\n\n"),
    ),
    operationsSection(run.operations, run.deferred, run.reused),
    section(
      "Changed paths",
      run.changes.length
        ? run.changes.map((path) => `- ${code(path)}`).join("\n")
        : "No changed paths.",
    ),
    section("Next action", text(run.nextAction)),
    section(
      "Identities",
      table(
        ["Record", "Value"],
        [
          ["Run", code(run.id)],
          ["Inspection", code(run.inspection)],
          ["HEAD at start", run.head ? code(run.head) : "none"],
          [
            "Previous complete run",
            run.previousComplete
              ? code(run.previousComplete.lastComplete.run)
              : "none",
          ],
        ],
      ),
    ),
  ];
}

// The availability report of `outdated`: one entry per pin, as the command
// reports it. A pin that could not be answered carries a reason instead of
// versions.
interface PinAvailability {
  pinned: string | null;
  update: string;
  reason?: { code: string; message: string };
  newest?: string;
  newerStableReleases?: number;
  checkedAt?: string;
  cached?: boolean;
}
export interface OutdatedReport {
  cli: PinAvailability & { package: string };
  standards: PinAvailability & {
    repository: string | null;
    adopterActions?: ReleaseAction[];
    updateCommand?: string;
  };
}

export function outdatedSummary(report: OutdatedReport) {
  const pins = [
    { name: "CLI", subject: report.cli.package, pin: report.cli },
    {
      name: "Standards source",
      subject: report.standards.repository,
      pin: report.standards,
    },
  ];
  const known = (value: string | number | undefined) =>
    value === undefined
      ? "unknown"
      : typeof value === "string"
        ? code(value)
        : String(value);
  const parts = [
    "# Repo Standards available updates",
    section(
      "Pins",
      table(
        [
          "Pin",
          "Subject",
          "Pinned",
          "Newest",
          "Update",
          "Newer stable releases",
          "Checked at",
          "Lookup",
        ],
        pins.map(({ name, subject, pin }) => [
          name,
          subject === null ? "not recorded" : code(subject),
          pin.pinned === null ? "not recorded" : code(pin.pinned),
          known(pin.newest),
          pin.update,
          known(pin.newerStableReleases),
          pin.checkedAt ?? "unknown",
          pin.cached === undefined
            ? "unknown"
            : pin.cached
              ? "cached"
              : "fresh",
        ]),
      ),
    ),
  ];
  if (report.standards.updateCommand !== undefined)
    parts.push(`Update command: ${code(report.standards.updateCommand)}`);
  const actions = report.standards.adopterActions ?? [];
  if (actions.length)
    parts.push(
      section(
        "Adopter actions",
        [
          table(
            ["Release", "Adopter action"],
            actions.map((release) => [
              code(release.version),
              release.reason
                ? `unreadable: ${code(release.reason.code)} ${text(release.reason.message)}`
                : release.action === null
                  ? "none"
                  : text(release.action),
            ]),
          ),
          "These are the lines the source's authors wrote for each newer release. The line derived from an update comes from `adopt` and `inspect`, which `outdated` does not run.",
        ].join("\n\n"),
      ),
    );
  const unknown = pins.filter(({ pin }) => pin.reason);
  if (unknown.length)
    parts.push(
      section(
        "Unknown results",
        table(
          ["Pin", "Code", "Message"],
          unknown.map(({ name, pin }) => [
            name,
            code(pin.reason!.code),
            text(pin.reason!.message),
          ]),
        ),
      ),
    );
  return parts.join("\n\n") + "\n";
}

export function statusSummary(record: StatusRecord) {
  let parts: string[];
  if (record.active) parts = activeSummary(record.active, record.execution);
  else if (record.lastComplete && record.selection && !record.stateError) {
    const complete = record.lastComplete;
    const changed = (record.changeSet ?? []).map((entry) => [
      code(entry.path),
      entry.phases.join(", "),
    ]);
    parts = [
      "# Repository Standards adoption record",
      section(
        "Selection",
        table(["Component", "Value"], selectionRows(record.selection)),
      ),
      operationsSection(
        record.operations ?? [],
        record.deferred,
        record.reused,
      ),
      section(
        "Changed paths",
        changed.length
          ? table(["Path", "Phases"], changed)
          : "No observed changes.",
      ),
      section(
        "Scope changes",
        record.scopeChanges?.length
          ? scopeTable(record.scopeChanges)
          : "No scope changes.",
      ),
      section(
        "Identities",
        table(
          ["Record", "Value"],
          [
            ["Run", code(complete.run)],
            ["Inspection", code(complete.inspection)],
            ["HEAD at start", code(complete.head)],
            ["Completed at", complete.completedAt],
          ],
        ),
      ),
    ];
  } else {
    parts = [
      "# Repository Standards adoption record",
      "No complete adoption is recorded.",
    ];
    if (record.stateError)
      parts.push(
        section(
          "State error",
          `${code(record.stateError.code)} ${text(record.stateError.message)}`,
        ),
      );
  }
  parts.splice(
    1,
    0,
    section(
      "Ready to commit",
      `Ready to commit: ${record.readyToCommit ? "yes" : "no"}.${
        record.readinessReasons.length
          ? "\n\n" +
            record.readinessReasons
              .map((reason) => `- ${text(reason)}`)
              .join("\n")
          : ""
      }`,
    ),
  );
  if (record.abandoned.length)
    parts.push(
      section(
        "Abandoned runs",
        table(
          ["Run", "Inspection", "Phase", "Reason"],
          record.abandoned.map((run) => [
            code(run.id),
            code(run.inspection),
            run.phase,
            text(run.reason),
          ]),
        ),
      ),
    );
  if (!record.active && record.impact && !record.stateError)
    parts.push(...impactSections(record.impact));
  return parts.join("\n\n") + "\n";
}
