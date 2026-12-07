# Repo Standards

Canonical language for a neutral product that publishes and applies versioned
repository standards.

## Language

**Product repository**:
The repository that owns the standards format, deterministic CLI, and shared
system skills.
_Avoid_: Standards repository, author repository

**Standards repository**:
An independently authored Git repository that publishes one standards source.
_Avoid_: Product repository, registry entry, policy pack

**Adopting project**:
A project repository that selects and applies one profile from one standards
source.
_Avoid_: Consumer repository, participating repository

**Standards source**:
The versioned contents published by one standards repository through its root
`standards.yaml` and referenced material.
_Avoid_: Marketplace package, registry package

**Author preference**:
An author's confirmed choice about what their standards should express.
An observed practice or an agent recommendation is only a candidate until the
author confirms it.
_Avoid_: Inferred requirement, agent default

**Authoring notes**:
An author's record of confirmed decisions and their rationale, explicit
non-preferences, skipped topics, and unresolved questions about their standards.
The notes support continued authorship; they do not govern adoption.
_Avoid_: Adoption policy, resolved selection

**Defaults**:
The shared declarations in a standards source that form the first and only
inherited level of profile resolution.
_Avoid_: Base profile, profile chain

**Profile**:
A complete named standards selection resolved from defaults plus that profile's
replacements and exclusions.
_Avoid_: Ecosystem profile, partial selection, overlay

**Platform**:
The hosting platform an adopting project lives on, such as GitHub, named as
Postern names it. A profile lists the platforms it supports, and the project
selects its platform separately from its profile; a declaration may apply on
one platform only.
_Avoid_: Platform profile, forge, profile name as platform

**Check location**:
The one place an adopting project's checks run: hosted GitHub Actions, a
repository-named machine posting commit statuses, or the authoring agent's
sandbox, selected independently of its hosting platform.
_Avoid_: Platform, check operation, per-group location

**Declaration**:
A named, complete unit of standards material and its associated checks and
fixes that is inherited, wholly replaced, or excluded during resolution.
_Avoid_: Fragment, merge patch

**Declaration ID**:
A stable lower-case name that identifies one declaration inside a standards
source across its defaults, profiles, and published versions.
_Avoid_: Target path, global identifier

**Exact content**:
Author-owned content installed as a whole file or whole skill directory and
tracked against its installed baseline.
_Avoid_: Generated guidance, merged content

**Rules**:
The installed, human-readable statement of what a standard requires of a file
or repository area, which its checks and assessments cite. Rules outlast the
adoption run that installs them. The rules of a repository-wide declaration
govern any work in the project, not only the files a declaration covers; `rules`
with no path prints them.
_Avoid_: Guidance, when meaning lasting requirements; skill instructions

**Adoption guidance**:
A standard's one-time instructions for an adoption or update run, such as a
migration, a question for the maintainer, or how to assess a declaration. It
is kept with the run's inputs and never installed as rules.
_Avoid_: Guidance, when meaning rules

**Contextual guidance**:
The adoption guidance an agent follows during a run to assess or adapt
project-owned content, without transferring ownership of that content to the
standards source. What the content must keep satisfying afterwards is the
declaration's rules.
_Avoid_: Template, exact content, rules

**Repository guidance**:
A contextual declaration over a set of project paths or directory trees,
identified by explicit targets or project-specific discovery. One whose
confirmed scope is empty is repository-wide: its rules cover every path. One
whose discovery is optional may instead be confirmed with no scope.
_Avoid_: Global guidance, glob rule

**No scope**:
The confirmed scope of an optional discovery declaration that governs nothing
in the project: none of its rules, checks, or fixes apply, and unlike an empty
scope it is never repository-wide.
_Avoid_: Empty scope, skipped declaration

**Discovery guidance**:
Author-provided criteria for identifying where a contextual declaration
applies in an adopting project.
_Avoid_: Built-in project classification

**Discovery script**:
An author script, declared like a check, that inspection runs read-only to
draft a discovery declaration's scope proposal and the questions it cannot
answer. It never decides scope.
_Avoid_: Discovery hook, scope classifier

**System skill**:
A product-owned Agent Skill that exposes shared Repo Standards behavior
and whose reserved name cannot be replaced by an author.
_Avoid_: Author skill, adoption hook

**Author skill**:
An ordinary-work Agent Skill supplied by a standards source as exact content.
It cannot replace or extend adoption behavior.
_Avoid_: System skill, adoption hook

**Inspection**:
A read-only evaluation of a standards selection and adopting project that
executes no author code other than readiness probes and discovery scripts,
which must leave the project unchanged.
_Avoid_: Dry-run adoption, validation

**Inspection identity**:
A content-derived identity that binds an inspection to its exact standards
selection and relevant adopting-project state.
_Avoid_: Approval token, mutable plan file

**Remote setup**:
The part of adoption that changes the hosting platform's settings for the
repository, such as its labels and merge rules, declared by a fix with a
readiness probe. It can be deferred, so that adoption completes locally
without it, and a later run applies it once it is ready. A headless update
defers all of it, even when it is ready.
_Avoid_: GitHub setup, fixes, when meaning only the remote part

**Readiness probe**:
A remote setup fix's read-only script that inspection runs before any write to
report whether the remote setup can apply, or the reason it cannot.
_Avoid_: Prerequisite, check

**Confirmation-required change**:
A change an inspection or fix reports that discards a person's work or
overwrites a setting someone chose. An agent reviews and confirms discarded
edits recoverable from Git; a remote setting overwrite waits for the maintainer,
whose decline defers the whole fix.
_Avoid_: Critical change, risky change

**Scope proposal**:
An agent's evidence-backed identification of the project paths to which
contextual guidance applies, possibly completed from a discovery script's
draft, and reviewed before authorizing that scope.
_Avoid_: Automatic project classification

**Confirmed scope**:
The scope a run authorized from its reviewed scope proposal; it does not change
within the run.

**Answers file**:
The questions an adoption asks, each with its context and choices, and the
answers an agent records from its decisions or the maintainer, from which
adoption proceeds without a terminal. A confirmation names the inspection
identity reviewed by the agent for discarded edits, or confirmed by the
maintainer for a remote setting overwrite. In an update, a reused answer is
already answered, and another recorded answer is prefilled for review. When
no question is open, nothing blocks and no confirmation is required, adoption
starts without an answers file.
_Avoid_: Configuration file, approval file

**Reused answer**:
An answer the last complete adoption recorded that an update gives again
without asking, because what it was about is provably unchanged: a scope
answer, a remote setup deferral, or an assessment. Every other recorded answer
is proposed for review, and a confirmation or a fix's overwrite answer is never
reused.
_Avoid_: Cached answer, replayed answer, default

**Headless update**:
An update of an established adoption that asks nobody, even at a terminal. It
keeps the recorded source and profile, answers only with reused answers and
the defaults a template proposes, and defers every remote setup, so it never
writes to the hosting platform. It completes in one invocation, or stops with
open questions that an answers file finishes.
_Avoid_: Unattended adoption, automatic update, CI mode

**Adoption**:
The deliberate application of one resolved profile to an adopting project,
including exact installation, contextual work, declared fixes, and checks.
_Avoid_: File copying, installation

**Adoption run**:
One recorded execution of adoption from an inspection through a complete or
incomplete result.
_Avoid_: Transaction, deployment

**Agent assessment**:
Structured agent evidence that each contextual declaration is satisfied or
blocked for the current adopting-project state.
_Avoid_: Automated check, implicit judgment

**Complete adoption**:
An adoption run in which exact installation, fixes, contextual work, agent
assessment, checks, and durable state all succeeded.
_Avoid_: Successful script run, committed change

**Incomplete adoption**:
An adoption run in which at least one required phase did not succeed, with the
actual work and a safe next action reported.
_Avoid_: Rollback, generic failure

**Preserved changes**:
The uncommitted changes an abandoned or replaced adoption run left in its
checkout, exactly as its last observation recorded them, with its verified
installation.
_Avoid_: Leftovers, dirty state

**Replacement run**:
An adoption run of the same selection that starts in place over another run's
preserved changes, with a new confirmed scope or after that run's abandonment,
and whose change set covers both runs.
_Avoid_: Scope amendment, re-adoption

**Pin**:
One of the two version components of a selection: the exact CLI version or the
standards version.
_Avoid_: Lock, requirement

**Update**:
A deliberate adoption operation that moves an adopting project from its current
selection to a requested selection, including unchanged pins, changed pins, or a
different source or profile. An adopter who installs the update action's caller workflow has requested
every available update; invoking its executable requests one run, and merging
its pull request stays deliberate.
_Avoid_: Automatic upgrade, re-adoption, one-pin update

**Exact update**:
An update in which only exact content, skills, or the selection change, while
guidance, contextual declarations' rules, discovery guidance, operations, and
confirmed scope are unchanged.
_Avoid_: Small update, trivial update, in-ticket update

**Contextual update**:
An update that changes guidance, a contextual declaration's rules, discovery
guidance, operations, retired declarations, or confirmed scope.
_Avoid_: Large update, breaking update, separate-ticket update

**Adopter action**:
The one line that says what adopters must do about an update. The CLI derives
one from an inspection: the update class, the declarations whose contextual
work the run asks for, and any remote setup that is not ready or was deferred.
A source author may also write one in the root `adopter-action` field of
`standards.yaml`, for an action outside adoption that the CLI cannot check.
_Avoid_: Release note, upgrade notice, migration guide

**Available update**:
A published CLI or standards version newer than the corresponding pin of an
adopting project's selection.
_Avoid_: Drift, outdated adoption, stale pin

**Update notice**:
A system skill's report of available updates to an agent before other work.
It states availability; every update stays the maintainer's decision, except
those the maintainer requested through the update action.
_Avoid_: Update rule, update routing

**Update action**:
The rolling update an adopter requests through a GitHub caller workflow or
the supported off-Actions executable, keeping one pull request or, when it
stops, one issue current. Both entry points share the only part of the product
that commits.
_Avoid_: Update bot, auto-update, Dependabot

**Drift**:
Divergence of project content or remote state from what the last complete
adoption established, detectable only by running checks or fixes.
_Avoid_: Available update, staleness

**Retained inputs**:
The selected standards material and provenance committed by an adopting project
so its pinned standards remain inspectable independently of source availability.
They hold no second copy of installed exact content that nothing else retains:
the installed target is that copy while it matches its installed baseline, and
an edited one needs the source again.
_Avoid_: Cache, working copy

**Retired format**:
A record format older than the one the running CLI writes. The CLI does not
read it: a fresh adoption replaces retired product state, a retired run record
calls for the CLI that wrote it, and an archived `repo-standards/run/v6` report
is left in place unread. A newer format is not retired: it calls for the pinned CLI.
_Avoid_: Unknown format, legacy state

**Selection**:
The current CLI version, standards source, published standards version, profile,
hosting platform, check location, and optional platform accounts recorded for
an adopting project. Consumers define the account roles.
_Avoid_: Resolved selection, desired configuration

**Resolved selection**:
The normalized complete set of active declarations produced from defaults and
one selected profile.
_Avoid_: Selection, merged profile

**Installed baseline**:
The recorded bytes and executable state of exact content at the end of the last
complete adoption.
_Avoid_: Contextual assessment, source copy

**Installation target**:
A project path into which an adoption run installs an exact file, a whole
skill directory, or a skill link, including the system skills.
_Avoid_: Destination, output file

**Skill link**:
A product-installed link that exposes one installed skill at an agent's own
skill location, for an agent that does not read the shared skill directory.
Every skill an adoption run installs, system or author, gets one.
_Avoid_: Skill copy, mirror

**Target ownership**:
The product's standing over an installation target: the action a run would
take on it (match, create, or replace) and any ownership blockers that leave it
to the maintainer. The product may replace any tracked content, which Git can
recover; only untracked content leaves a target to the maintainer. An edited
target that leaves the selection is kept, and the project owns it from then on.
_Avoid_: Writeability, write permission

**Work evidence**:
The durable record of observation intervals and operation outcomes for one
adoption run.
_Avoid_: Snapshot, log

**Change set**:
The paths one adoption run changed, each recorded once at completion with the
phases that changed it: installation, fixes, or agent work.
_Avoid_: Diff, changed-path log

**Scope evidence**:
The retained discovery observations behind the current confirmed scope, with its
scope change against the previous run and the discovery-script draft each
confirmed entry was decided from.
_Avoid_: History, cache
