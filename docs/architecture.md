# Architecture

`quiet-choir` is intended to coordinate dynamic agent workflows without coupling workflow
definitions to a particular agent harness.

## Current layout

- `src/index.ts` is the main public package entry point; `quiet-choir/harness-kit`,
  `quiet-choir/decision`, `quiet-choir/github` and `quiet-choir/std` are deliberate adapter/helper
  subpaths. Public exports need API comments.
- `src/integrations/` contains helper subpaths. They import the public entry point, never runtime
  internals; `github.ts` keeps its queries, schemas and mappers in the pure `github-model.ts`, its
  wait rules in the pure `github-wait-model.ts`, and its reconciled writes in `github-writes.ts`
  (one version-identified `ctx.step` per op) over the pure `github-write-model.ts` (marker, request
  builders, schemas and decisions; [ADR 0046](decisions/0046-reconciled-github-writes.md)),
  including the pull request writes, the head-pinned merge and the failed-run rerun
  ([ADR 0047](decisions/0047-pull-request-writes-and-head-pinned-merge.md)). The epic snapshot's
  query, schema, parsers and the `nextTicket` selector live in the pure `github-epic-model.ts`
  ([ADR 0048](decisions/0048-epic-snapshot-and-next-ticket-selector.md)). It may also import four
  cross-instance registries: error brands ([ADR 0044](decisions/0044-gh-backed-github-reads.md)),
  the internal poll-identity and poll-clock keys
  ([ADR 0045](decisions/0045-head-pinned-github-waits.md)) and the helper-refinements key that keeps
  their schemas out of the rehearsal's refinement warning
  ([ADR 0016](decisions/0016-workflow-rehearsal.md)). See
  [GitHub reads, waits and writes](github.md). `decision.ts` may also import two runtime modules
  ([ADR 0066](decisions/0066-decision-providers.md)): `ctx.decide` is core API while the authoring
  surface lives under `quiet-choir/decision`, so the pure protocol `runtime/decision-protocol.ts`
  (question constructors, `defineDecisionProvider`, structural and capability checks, the wire
  request, response validation and the one constant naming every wire field) and the branded
  `runtime/decision-error.ts` are shared contracts, like the registries above. Both stay free of
  I/O, the clock, the process and runner state; `jevCompatible` (the `fetch` transport) lives in the
  subpath.
- `src/std/` is `quiet-choir/std`, the opt-in standard library
  ([ADR 0068](decisions/0068-standard-library-scope.md)): a roster inventory (capability fragments,
  tiers, limits, personas, roles, rosters and `Bash` allowlist rules), Zod schemas for recurring
  agent outputs, lens catalogs, pure data and text helpers, durable exec and Git helpers, team-free
  control flow (`std.flow`) and the team-typed patterns (`std.patterns`). Its modules import only
  the public entry point (`../index.js`), their siblings and Node built-ins, never another package
  (`zod` included) or runtime internals, which an ESLint rule enforces, so the directory stays flat;
  `std/patterns.ts` re-exports the pattern modules. `committedArtifact`'s write step is
  version-identified (`committed-artifact/1`) through the step definition's `identity: 'version'`,
  as the built-in helpers are, so its identity does not follow the library's callback text. The
  mappers of the patterns' settled maps are identified the same way, through the internal
  `mapperVersion` of `ctx.map`. The durability lint does not read std, so its patterns follow the
  lint's rules by convention and by test.
- `src/application/` contains framework-independent execution contracts and small executors.
- `src/workflow/` contains workflow-specific plans, results, analysis, and executors.
- `src/workflow/runtime/` defines the typed workflow API and local checkpoint/replay engine.
  Decision providers ([ADR 0066](decisions/0066-decision-providers.md)) are split three ways: the
  type-only `decision-model.ts` (questions, answers, declarations, transports) that `model.ts`
  imports, the pure `decision-protocol.ts` shared with `quiet-choir/decision`, and the runner glue
  `decisions.ts` (provider resolution for the running workflow, operator configuration, lazy
  transports and the one `decision/2` step each `ctx.decide` makes). Questions and declarations are
  plain frozen data checked structurally, because a CLI workflow may build them with another module
  instance; the core never imports `src/integrations/`. See
  [decision providers](decision-providers.md) for the authoring guide.
- `src/workflow/team.ts` is the pure team helper (`defineTeam`, `TeamOf`, `Team`;
  [ADR 0067](decisions/0067-teams-as-typed-slots.md)). It takes a type-only dependency on
  `runtime/model.ts` and no core module imports it, so teams register nothing with the runtime.
- `src/workflow/prompts/` renders prompt templates
  ([ADR 0064](decisions/0064-prompt-templates-as-execution-dependencies.md)): `definePrompts`, the
  load-time checks, and the only module that knows the `minijinja-js` engine (`engine.ts`). The core
  depends on it in three places only: it replaces a `Prompt` with its text before identity, records
  the template name of a call's `prompt` in the request summary, and treats a `PromptError` as
  fatal. `describeWorkflow` runs the checks, and the CLI loader adds every file under each prompt
  root to the source fingerprint.
- `src/workflow/package/` declares workflow packages
  ([ADR 0065](decisions/0065-workflow-packages.md)): `definePackage`, a pure manifest module that
  validates its fields without touching the disk and brands its result with
  `Symbol.for('quiet-choir.package')`, and the plain-data analysis of a `*.quiet-choir` path
  (`plan.ts`). The loader (`loader/import.ts`) imports the manifest, checks its root, selects a
  workflow and resolves that workflow's module by identity; no core runtime module imports the
  package area. See [packages](packages.md).
- `src/processes/` provides shared OS process identity and synchronous live ownership helpers.
- `src/cli/` adapts oclif concerns such as inherited flags, logging, and presentation.
- `src/commands/` contains thin, filesystem-discovered oclif command adapters.
- `bin/` contains development and compiled CLI launchers.
- Generated JavaScript, declarations, and source maps go to `dist/`.
- `test/` contains behavior-focused tests. Tests consume the public entry point whenever practical.
- `docs/` contains hand-written guides. TypeDoc combines these guides with API doc comments and
  emits the publishable site to `docs/api/`.

## Dependency direction

As the engine grows, keep the workflow model and orchestration policy independent from harness,
storage, transport, and model-provider integrations. Integrations should depend on the core
contracts; the core should not import integrations. This keeps workflows portable and makes
deterministic unit testing possible.

`eslint.config.mjs` owns the import boundaries and `npm run lint` enforces them. `src/workflow/`,
the runtime included, imports neither values nor types from `src/std/`, `src/integrations/`,
`src/cli/`, `src/commands/` or oclif; the harness declarations, processes and worktrees the runtime
uses stay allowed. `test/import-boundaries.test.ts` lints forbidden and permitted cases of this
boundary and of the `src/std/` one, and fails when a later ESLint entry replaces a guard on a file
the guard names.

The modules the build emits form no static import cycle, so none runs before what it imports.
`npm run cycles:check` reads `dist/` after the build and fails on any cycle of evaluated imports and
re-exports; `import type` statements, which the compiler erases, may still point both ways.

Record consequential design choices as short architecture decision records under `docs/decisions/`.

## Workflow execution

Workflow definitions combine ordinary TypeScript control flow with durable operations on a supplied
context. Zod schemas alone infer callback types and validate workflow inputs/outputs, local step
results, and structured agent responses. Typed registered clients and the Claude/Codex shorthands
submit plain-data requests through named `HarnessAdapter` implementations or the compatibility
`Harness` port; the runtime owns step identity, replay, and validation independently of the CLI
processes that perform agent work. Direct-output `value()` calls use the same tracked effect and
checkpoint as `object()`/`text()`. Undefined object members are omitted at durable boundaries; array
holes and undefined elements remain errors. Fresh bodies and replayed results receive normalized
checkpoint copies. See [ADR 0017](decisions/0017-schema-first-values.md). Registered strict option
schemas validate explicit requests before recording an effect; adapters reuse the same validators
and apply their own defaults. Optional `Harness.policyDefaults` reports execution limits without
effects. The core resolves roster entries above adapter defaults, call-site policy, and sticky run
overrides before invoking the adapter, and records per-attempt limits and provenance. `runWorkflow`
and `readRun` share working-directory and storage resolution.

A harness that declares `review: 'native'` also has `review()`: its own code reviewer, run as an
ordinary agent effect. The core resolves the target to commits before the adapter is called, and
owns the result schema, the marker in the identity and the rule that a count of only zeros is
unknown (`src/workflow/runtime/review.ts` and `review-schema.ts`). The adapter owns how the reviewer
is started and read (`src/harnesses/codex-review.ts` and `claude-review.ts`). See
[ADR 0072](decisions/0072-run-a-harness-review-as-a-call.md) and [code review](code-review.md).

The plain-data roster publishes a capability manifest without running the body. Strict call sites,
an opt-in (`strictProfiles: true`), prohibit raw capability replacements. Under the opt-in
`requireGrants` layer the core preflights write, network and exec grants for roster entries, checks
elevated raw calls before invocation and bounds child roles that no run-wide grant covers by their
parent's; named grants are pinned to tools/permissions/sandbox and saved for resume. Entry names and
limits are policy; resolved semantic controls remain identity. See
[ADR 0010](decisions/0010-agent-profiles-and-grants.md), as amended by
[ADR 0063](decisions/0063-bound-agents-and-typed-rosters.md) §5.

The core resolves configuration isolation before agent identity, defaulting to `restricted`.
Adapters enforce native flags and scrub host-session environment before explicit set/unset edits.
Managed checkout selection remains above adapters. Environment values, Claude settings, MCP servers,
subagents, system prompts and Codex config stay in live requests; public manifests and checkpoint
diagnostics retain only names and hashes (see
[ADR 0033](decisions/0033-redact-free-form-controls-from-public-manifests.md)). Inherited host names
are diagnostic, not semantic identity. See
[ADR 0023](decisions/0023-restricted-harness-configuration.md).

Native output is parsed incrementally by adapters. The runtime owns private bounded transcripts,
early session saves, and per-attempt evidence; resource caps stay in policy. Progress events remain
lossy observations, while output/session callbacks apply backpressure and drain before process
ownership releases. See [ADR 0024](decisions/0024-stream-attempt-evidence.md).

Each local run has a directory containing a JSON snapshot, append-only journal, and exclusive owner
lock. Terminal named outcomes (successes or explicitly settled failures) are reused when their
identities match; unfinished steps execute again. A resumed workflow function starts from the
beginning, so everything outside a durable operation must be deterministic and free of side effects.
`ctx.map` provides locally bounded mapper concurrency, scoped cancellation, and drain-by-default
failure handling. Explicitly named settled maps also journal entire item outcomes and owned records;
resume skips committed mappers. Ordinary throwing maps have no collection journal. Named maps prefix
items by validated key or index; scope/within compose explicit leaves through a separate prefix
context, independent of cancellation ownership. A core-owned limiter independently caps live harness
invocations across all maps and composed helper workflows. The default is min(8, max(1, available
CPUs - 2)); data limits configure each run, and a shared limiter object can cap multiple runs.
Eligible FIFO admission skips providers at their own ceilings. Without run-budget caps, only
`Harness.invoke` holds a slot, released before response validation or outcome checkpoint writes.
Budgeted calls reserve before durable attempt setup so a reached cost gate can refuse queued work
without a record. See [ADR 0025](decisions/0025-attempt-usage-and-run-budgets.md). Queueing is
cancellable and outside per-call deadlines. Admission events are live status, not persisted
transitions; queued attempts remain `running`. See [ADR 0012](decisions/0012-agent-admission.md) and
[agent concurrency](agent-concurrency.md).

`ctx.sleep` records a durable wake deadline. The CLI checks canonical, project-relative source
hashes alongside explicit version and engine metadata. Strict resume remains the default. Explicit
code acceptance keeps step checks, and new-run forks copy matching terminal outcomes with provenance
(by default causal prefix reuse: a step is copied only when the source steps that settled before it
launched were copied too, and sibling named-map items are independent). Local identity includes
callback source and version; captured values and helpers remain declared dependencies. These checks
guard compatibility without claiming to identify changes in external dependencies or services. See
[ADR 0002](decisions/0002-durable-external-workflows.md) for the at-least-once execution contract,
[ADR 0005](decisions/0005-step-identity-and-policy.md) for step identity and execution policy,
[ADR 0004](decisions/0004-operation-ownership.md) for promise ownership,
[ADR 0006](decisions/0006-code-change-recovery.md) for code-change recovery,
[ADR 0007](decisions/0007-durable-failure-outcomes.md) for explicit failure outcomes,
[ADR 0008](decisions/0008-scoped-fan-out.md) for cancellation scopes and durable map items,
[ADR 0009](decisions/0009-scoped-step-ids.md) for stable scoped IDs, and
[research notes](research.md) for the comparison to Claude's dynamic workflows.

Every effect except a question or wait starts from an `EffectSpec`, the union in
`src/workflow/runtime/effect-spec.ts` discriminated by `kind`: each kind names the metadata its call
site must supply (an agent its request summary, a command its exec summary, a local step its
definition, a sleep its deadline) and may supply, and refuses every other kind's. The union
describes construction only. Saved records keep the wider `StepRecord`, including the original
`claude` and `codex` kinds. `test/effect-spec-types.test.ts` is the table of the rules, checked by
`npm run typecheck`.

The attempt failure rules of [ADR 0007](decisions/0007-durable-failure-outcomes.md) live in one pure
function, `classifyAttemptFailure` in `src/workflow/runtime/attempt-failure.ts`. Only an aborted
signal that is not the run's own checkpoint failure is a scope cancellation. Cancellation (including
a callback's own `AbortError`), checkpoint failures and `ConfigurationError` are fatal, so they are
never retried and never settled; `ConfigurationError` is also marked fatal so it never becomes
settled map data. `retry.on` omitted retries every kind except `invalid-request` and, for an agent
call, the other kinds that a further attempt would most likely repeat (`repeatingAgentKinds`).
`declined` is never retried. The `'transient'` filter expands to `rate-limit`, `overloaded`,
`network`, `timeout` and `idle-timeout`, and `[]` disables retry. All are bounded by `maxAttempts`
and, for an agent call, by the sessions its step has left. A rate limit that closed the run's window
gate until a known reset suspends the run instead. A failure settles only when it is not fatal, is
exhausted or filtered out of retry, and the effect uses `onError: 'return'` without naming the kind
in `throwOn`. One that `throwOn` names is an ordinary failed step, which a resume runs again;
`namesErrorKind` in `step-error.ts` matches kinds for `retry.on` and for the `throwOn` of calls,
maps and child frames. The result also names the `failureOrigin` the runner saves on the attempt,
which no rule here reads: `failureOrigin` in `step-error.ts` takes it from the error's class, or
from the mark `executeCommand` left on a rejection, never from text, and `workflow fixtures` is its
only reader. The runner gathers the facts, calls the function once and keeps saves, events,
cancellation errors and backoff. An ESLint import guard keeps the module free of I/O by allowing
value imports only from `step-error.ts` and `configuration-error.ts`, and
`test/attempt-failure.test.ts` is the executable table of the rules.

How many sessions an agent step may start is decided by `stepSessionRefusal` in
`src/workflow/runtime/step-sessions.ts`, from the step's saved attempts and the code changes that
the run accepted. The runner asks it before each attempt and before each retry. The same module
chooses what the refusal, the recovery hint and `next` tell the operator: `failedStepAdvice` for a
failed run, and `resumeAdvice` for a suspended or stale one. So none of them names only a plain
resume of a run in which an unfinished step has no session left. `test/step-sessions.test.ts` is the
table of the counting rules
([ADR 0025](decisions/0025-attempt-usage-and-run-budgets.md#amendment-a-limit-on-the-sessions-of-one-step-23)).

The replay and redefinition rules live in one pure function, `decideReplay` in
`src/workflow/runtime/replay-decision.ts`, which returns an optional format-one migration and one
outcome: refuse, replay, reuse a fork step, redefine, or run fresh. Terminal identities are
immutable: a completed or settled-failed step replays only under the same kind and fingerprint.
Questions and waits are never redefined, even while unfinished. An original format-one step migrates
only on an exact old-fingerprint match, and never for a terminal agent step, whose isolation mode
was never pinned. An agent step's old fingerprint hashes the frozen format-one result wrapper
(`output`, `sessionId`, `usage`), never the runtime result schema. Fork reuse is considered only for
an absent step in a forked run, and the source lookup runs only when the decision reaches it. For
default prefix reuse, the same module's `forkPrefixBlockers` lists the steps that keep a fork from
reusing one: source steps that settled before its source launch and were not reused, and live fork
steps that settled before its request, skipping sibling named-map items (including source steps
under a key the fork dropped, by the item scopes each source step recorded in one body execution). A
strict healed divergence permits terminal replay and fork reuse but stops before the next live
effect. The same module's `healedDependents` decides which recorded steps a healed failure may have
influenced: those launched at or after its failure settled, by launch and failure stamps, falling
back to `seq` order for a pair without stamps, and never a step in a sibling item of the same map.
The runner keeps the migration writes, saves, events, frame attribution and the divergence abort,
and the same ESLint import guard covers the module. `test/replay-decision.test.ts` is the executable
table of these rules.

A run's workflow input is parsed in one function, `prepareInput` in
`src/workflow/runtime/prepare-input.ts`. A supplied input is parsed as new data; an input omitted on
a resume or fork is the saved, already parsed value, which the current schema must parse back
unchanged, or the command is refused before the body runs. The resume gate, the body, the saved
record, a fork's differences, `checkResume` and `workflow check-resume` all use its result, and
`test/schema-values.test.ts` covers the rule ([ADR 0017](decisions/0017-schema-first-values.md)).

The recovery rules for runs whose owner may be gone live in
`src/workflow/runtime/recovery-decision.ts`. `classifyRecovery` sorts an ownership observation into
free, reclaimable, orphans or held; the inspection stale display and `workflow tick` both use it.
`decideStaleRecovery` applies tick's crash-loop cap of 3 consecutive recoveries with an unchanged
completed-step count. Tick keeps the lock recovery, the durable counter save and the resume; the
same ESLint import guard covers the module, and `test/recovery-decision.test.ts` is its executable
table. `src/workflow/runtime/harness-config-decision.ts` is the pure harness configuration rule that
`runWorkflow` and tick share, so tick can skip a mismatched run before it counts a recovery.

HarnessInvocation carries run/step/attempt identity, the captured cancellation signal and a
process-registration port. The runtime persists child/group ownership inside the run lock; adapters
report spawns and release records only after reaping. Dead-owner recovery checks those records
before replacement work, and read-only inspection reports liveness separately from checkpoints. The
CLI owns INT/TERM/HUP handling and injects a live ProcessSupervisor outside the plain-data plan. See
[ADR 0013](decisions/0013-process-ownership.md) and [process lifecycle](process-lifecycle.md).

For a call that answers through the report tool, as typed calls of the built-in adapters do by
default, it also carries `report`, the port through which an adapter hands in the agent's answer.
`ReportGate` in `src/workflow/runtime/report-gate.ts` is the runtime's side: it owns the check, the
limits of a session and the order in which a verdict is saved and told. Adapters own how the program
is offered the tool (`src/harnesses/report-args.ts`) and who called it; the carrying in between is
`serveReport` in the harness kit, and `src/harness-kit/report-helper.ts` is the program that the
agent talks to. When a resume finishes a step with a report that an earlier session left is decided
by the pure rules in `src/workflow/runtime/saved-report.ts`, which inspection, `check-resume` and
the advice after a failure read too; `test/saved-report-rules.test.ts` is their table. See
[ADR 0071](decisions/0071-answer-through-a-report-tool.md).

An attempt after the first goes on with the last session of its step
([ADR 0074](decisions/0074-continue-the-last-session.md)).
`src/workflow/runtime/continue-session.ts` holds the pure rules, for a retry and a resume alike:
which session, when not, and what the agent is told; `test/continue-session.test.ts` is their table.
`agent-conversation.ts` asks them before each attempt and writes the answer into the attempt. For a
call with a checkout the runner asks them first, because the directory of the call depends on the
answer: `RunWorktrees.reopen` gives the attempt the checkout that the session left, and only while
nothing else has used it. `conversation-files.ts` is the only code that touches the programs' own
files, which it finds by the ID of the session. An adapter says where they are (`sessionFiles`), and
starts the program so that it keeps a conversation or goes on with one; for the built-in programs
that is in `src/harnesses/session-files.ts` and `invocation.ts`.
[How agent work recovers](agent-recovery.md) shows how this and the saved reports fit together.

Phases and logs persist outside effect identity, with scoped attribution in a separate context. The
runtime owns their asynchronous saves and drains them before releasing the writer. Format 6 adds
body-execution history, per-attempt measurements, and a bounded event payload list. Inspection,
watch, and list project that record alongside ownership without source imports or lock acquisition.
See [ADR 0015](decisions/0015-observe-runs-without-changing-effect-identity.md) and
[run observability](observability.md).

## CLI execution boundary

Inline `ctx.workflow` enters a named child frame in the same run, with schema-validated I/O and
explicit delegation ceilings under `requireGrants`. Frames share admission, budgets and
cancellation, retain their own identity/status, and use compact namespaces for deep nesting. Settled
map ownership includes child frames; declared child identity is checked even when a committed mapper
is skipped. Descriptive metadata stays outside runtime fingerprints. The loader publishes schemas
and declared trees, and the directory registry caches plain metadata only; execution reimports the
selected definition. See [ADR 0026](decisions/0026-inline-children-and-definition-registry.md) and
[child workflows](child-workflows.md).

Commands follow the plan-execute pattern recorded in [ADR 0001](decisions/0001-plan-execute-cli.md):

1. Parse and analyze CLI input into a plain-data plan while constructing the executor from runtime
   configuration.
2. Hand the plan to the executor.
3. Receive a plain-data result.
4. Render that result and translate it into CLI output and an exit status.

The workflow executor preserves typed failure context as plain data. The CLI owns stable numeric
exits and JSON rendering, including parser failures and stdout redirection; see
[ADR 0014](decisions/0014-scriptable-cli-errors.md) and [CLI contract](cli-contract.md).

The application and workflow layers do not import oclif. Compiler objects, errors, filesystem
handles, loggers, and other live runtime objects must not escape through plan or result types.
Workflow definitions themselves contain schemas and callbacks; they are loaded executable code, not
serializable CLI plans. Checkpoints contain only validated JSON data. The loader imports workflow
code in its own module instance, with its own copy of `quiet-choir` and `quiet-choir/harness-kit`;
the runtime recognizes public errors and adapter evidence from that copy by registry-symbol brands,
not object identity. See [ADR 0028](decisions/0028-brand-public-errors-across-module-instances.md).

The workflow typecheck executor currently embeds the stable TypeScript 6 compiler API as a runtime
dependency. The repository itself builds with the native TypeScript 7 compiler; TypeScript 7.0's
programmatic API is explicitly unstable. Keeping the compiler behind the executor boundary allows a
later native implementation without changing the command contract. After a clean type check the
loader runs the pure durability lint (`src/workflow/typecheck/durability-lint.ts`) on the same
program, before import: findings fail `workflow validate` and are logged as warnings by every other
loading command (see [ADR 0041](decisions/0041-static-durability-lint.md)). An internal
`TypecheckProgramCache` (`src/workflow/typecheck/program-cache.ts`) lets successive checks reuse
unchanged files' parsing and, through TypeScript's `SemanticDiagnosticsBuilderProgram`, their
semantic diagnostics. A command that checks several workflows (`workflow list-defs`, execution by
name and `workflow tick`) creates one and drops it at its end; every other command checks from
scratch. Test suites share one per file.

## Rehearsal

The CLI executor selects native or fixture adapters through plain-data plans. Dry-run uses the
native pure argument planner, fixture/synthesized outputs, and temporary checkpoint storage; resume
copies source record data without acquiring its owner lock. Core rehearsal hooks preserve local
identity while optionally replacing callbacks, skipping durable sleeps, synthesizing checkouts,
`ctx.worktree` handles and unchanged merges with read-only Git reads (which also make the real run's
Git version, dirty-source and merge target checks), and previewing merges of captured commits with
the real integration code in a quarantined temporary object directory that is removed when the run
ends. Call metadata and harness-kind provenance live outside semantic fingerprints. See
[workflow rehearsal](rehearsal.md) and [ADR 0016](decisions/0016-workflow-rehearsal.md). The core
also owns one small synthesizing probe (a dry-run harness, process runner and stub-everything hooks)
for the accepted-replay preflight that `runWorkflow` runs before an accepted code change mutates a
run (ADR 0006). Under that probe alone the runtime synthesizes every worktree effect, merges of
captured commits too, without running Git. For the probe, and for the CLI's dry-run preview of an
accepted resume, it also records each accepted-replay divergence where it is thrown, so a body that
catches one is still refused (#502, #604). The probe and a dry-run resume both start from a
disposable copy that carries the run's pending answer deliveries.

## Deferred configuration discovery

Oclif's `Config` represents framework and installation metadata and provides standard user data
directories. It does not recursively discover or merge application settings from `.quiet-choir`
directories. Project, local, and user configuration precedence is therefore deliberately outside
this spike rather than being conflated with oclif configuration.

## External questions

Question registration and inbox consumption live in the runtime, behind `ask`/`approve` and the
public `writeAnswer`/`listPending` helpers. `activity.ts` counts live effects/registrations/writes;
`tracking.ts` still owns failures and container operations, but drains exclude externally waiting
questions. Stable quiescence returns a suspended result without rejecting body promises or
cancelling siblings. The owner alone writes checkpoints; answer writers use exclusive inbox links.
CLI commands translate answer/pending/resume arguments into plain plans for `WorkflowExecutor`.
Stored launch paths enable resume by ID and code-free drift hints; core execution never imports
those paths. See [ADR 0018](decisions/0018-durable-questions.md) and
[question semantics](questions.md).

## Journal storage

`RunStore` separates owned read/write/compaction/process registration from orchestration. The file
implementation coalesces concurrent saves, validates changed journal records, and commits observable
outcomes before their promises settle. Readers reconstruct the snapshot plus newer entries without a
writer lock. Storage format 7 preserves replay contract 6 and existing step identities. Default
state lives under a canonical-project XDG root; the CLI discovers projects and stored launch paths
without importing workflows. Migration retains original bytes and coordinates both lock layouts. See
[storage](storage.md) and [ADR 0019](decisions/0019-journal-storage-and-project-state.md).

## External readiness and ticking

The wait coordinator unifies question inbox consumption, read-only poll observations, and pinned
deadlines. It owns parked promises separately from active work, preserving quiescent suspension and
sibling draining. New sleeps use wait records; old sleep records retain their replay bridge.
Plain-data `workflow tick` checks readiness/source bytes, acquires the ordinary writer before
imports, and injects that owned store into the loader/runtime. Operator hooks run outside durable
effects and drain after ownership release. A marked external interruption (a CLI signal) saves a
resumable suspension that is due at once. Tick's deadline does so too, but it first lets running
agent calls, commands and callbacks with a time limit finish. See [waits](waits.md),
[ADR 0020](decisions/0020-durable-waits-and-tick.md) and
[ADR 0029](decisions/0029-persist-interruptions-as-resumable-suspensions.md).

Durable commands depend on `ProcessRunner`, injected by the CLI as `NodeProcessRunner`. The shared
`processes/run.ts` handles native child ownership and capture; core orchestration never spawns. Exec
does not consume agent admission or inherit agent grants. File effects own atomic publication and
bounded snapshots. See [ADR 0021](decisions/0021-durable-commands-and-files.md).

Worktree isolation also uses `ProcessRunner` above harness adapters. The runtime pins bases, owns
per-attempt directories, and holds shared-handle locks through snapshot persistence. Before the
first effect in a new checkout, `worktree-preparation.ts` copies ignored files and runs the hook
`worktree.created`, also through `ProcessRunner`; the pure `configuration-layers.ts` decides whether
the project file's, the workflow's, `RunOptions`' or a flag's setting counts. The runtime never
looks for a project file. The loader reads `quiet-choir.json` (`project-file.ts`) and owns the
approvals (`approvals.ts`); it passes the file in as a layer, with a callback that checks the
approval each time before the runtime starts its command
([ADR 0073](decisions/0073-project-file-and-approval.md)). Explicit merge effects checkpoint inputs
and publication intent before updating refs or a requested checkout. The source-free clean executor
acquires ordinary run ownership and removes only recorded caches and pins. See
[ADR 0022](decisions/0022-runtime-owned-worktree-isolation.md) and [worktrees](worktrees.md).

## Integration boundary

The workflow module declares package harnesses explicitly. Core execution resolves the registry,
roster and named adapters without loading native implementations. The two implicit built-in
contracts retain their revision-one identities. Adapter implementation modules use the public
harness kit; ordinary service integrations use helpers over public context methods. See
[ADR 0027](decisions/0027-typed-harness-registry-and-integration-helpers.md) for lookup precedence,
record migration, package revision policy and the deliberate departure from new service-specific
context properties.
