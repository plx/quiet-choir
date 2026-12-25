# Durability and resumption

## Durable questions

`ctx.ask` saves `kind: ask`, status `waiting`, and
`question: { request, askedAt, resolution, rejections }`. `ctx.approve` uses
`{ approved: boolean, comment?: string }`. Prompt, details, choices, audience, subject, schema, and
title all enter the fingerprint. Unlike ordinary unfinished steps, a waiting question cannot be
redefined. Use revision-specific IDs/subjects. A compatible resume revalidates saved answers; new
forks ask fresh questions instead of copying approvals.

When no non-question effect, registration, or write remains active across two macrotask turns, the
runner scans the inbox and checks stability again, saves `suspended`, and releases ownership.
Started siblings are never aborted for suspension. The unanswered promise stays pending: catches
cannot select a fallback, and body `finally`/`using` cleanup does not execute. Only await context
operations; raw timers and untracked I/O can cause early suspension and lose progress. Pure promise
chains drain first. Late continuations cannot start effects after close. A blocked map worker keeps
its slot. Long sleeps also park; waits due within 1000 ms stay live by default.

If the body resolves with open questions, they become `withdrawn`, including questions abandoned by
a mapper. A body failure keeps questions waiting. Real interrupts still exit 130, saving a resumable
suspension. The embedding return is `WorkflowResult<T>`: completed typed output or suspended
`output:null` with `pending`. Narrow by `status`, or call `assertCompleted` where suspension is
unexpected.

The inbox is `<stateDir>/<runId>/inbox/` (`<stateDir>/<runId>.inbox/` for runs migrated from the
flat layout). Answer writers use private flushed temporary files, exclusive hard links, and a
directory flush, never the run lock. Filenames combine a bounded 100-character encoded prefix with
the full SHA-256 of the JSON-encoded exact ID; case variants stay distinct and quarantine suffixes
fit ordinary filesystem component limits. Migrated runs keep the format-6 filename (the encoded ID,
or `~sha256-<digest>` beyond 180 characters) so pre-upgrade and current writers share one final
path. Owners also scan the other name and inbox for older deliveries. First delivery wins; a
duplicate exits 3. Early validation uses stored JSON Schema without loading code; invalid data exits
2 and writes nothing. The owner polls at 200 ms and validates actual Zod refinements before
saving/continuing. Malformed, stale-fingerprint, or invalid answers, and answers addressed to an
earlier run with the same ID (envelope `runGeneration`, or `runCreatedAt` from older writers), move
to `.rejected.<uuid>.json`; the last 20 errors are retained in `rejections`; a schema mismatch or
attribution refusal also records `issues` (`{code, path, message}`, at most 20, as in
`answer.invalid`). Accepted files remain as audit data. A successful write is queued delivery, not
guaranteed consumption after a concurrent withdrawal. Answer envelopes are at most 1 MiB.

Audience defaults to `any`; `human` requires self-asserted `human:<NAME>` attribution, with the
human's real name in place of the refused `<NAME>` placeholder, and must be routed to the human.
Filesystem permissions are the trust boundary. Answers remain untrusted data. For a question with a
deadline, use the signal source on `ctx.wait`; no blocking answerer callback or automatic default is
provided. See the [task-shaped operating loop](operating-runs.md#answer-a-suspended-run).

## What survives

The run checkpoint stores input/output, workflow identity, working directory, step records, and
errors as JSON. It stores neither closures nor a call stack. A resume runs the workflow body from
the beginning: terminal outcomes replay saved results or settled failures; unfinished/failed effects
execute again, except an agent step that a
[saved report](agent-calls.md#what-a-resume-does-with-a-saved-report) finishes. A completed
compatible strict resume returns saved final output without running the workflow body or a harness.
The CLI still typechecks and imports the module first.

Use `ctx.now` for recorded time; keep randomness, filesystem/network reads, and writes inside
durable effects. Branch on input and saved results. Local effects hash explicit `input`, callback
source, an optional step `version`, and run cwd. Callback source does not reveal captured values or
helper implementations. Await operations and compose at the workflow level, never by nesting steps
inside a local effect callback. The runtime drains launched operations and effects launched by their
immediate continuations before releasing its lock. An ignored rejection fails the run regardless of
when it settles; a failure that is awaited and caught may be handled in the workflow body. Arbitrary
detached async tasks are not owned by the runner, so this protection does not replace awaiting
operations.

### Key order

The key order of a saved object depends on how the value reached the workflow body, not on the data.
The runtime saves every value with its keys sorted. A `z.object` schema gives them back in the
schema's own order. A value of a `z.record` or `z.json()` schema keeps the sorted order. So does a
value inside the outcome of a settled map or of a child called with `onError: 'return'`, even with a
`z.object` schema. A call returns the same order on its first run and on every resume, so a prompt
that prints a result with `JSON.stringify` does not change.

Two copies of the same data can still print differently. To compare or approve a value, use
`std.data.digest(value)` from `quiet-choir/std`, never a hash of its `JSON.stringify` text.

## Compatibility gates

| Scope                  | Compatibility rule                                                                                                                                                                                            |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Run                    | Name, version, source/schema/engine fingerprint, canonical cwd, and validated input still match                                                                                                               |
| Terminal step          | ID, kind, input/prompt, schema, local callback/version, onError, model/effort, capabilities, and cwd match; errors name changed components                                                                    |
| Unfinished step        | A changed identity is adopted, the old hashes remain in `redefinitions`, and `step.redefined` is emitted                                                                                                      |
| Unfinished child frame | A failed, cancelled or superseded frame that owns no completed or settled work adopts a changed name, version, input or schemas; the old identity is kept in `redefinitions` and `child.redefined` is emitted |
| Execution policy       | `timeoutMs`, `maxTurns`, `maxBudgetUsd`, and `retry` may change without invalidating any step                                                                                                                 |
| Replay path            | Every terminal step must be visited; unvisited unfinished steps and child frames become `superseded` when the body completes                                                                                  |

The CLI hashes raw bytes of compiler-discovered local source files and the nearest tsconfig, using
real paths named relative to the tsconfig directory (or nearest package root, then entrypoint
directory when neither exists). Symlink aliases share a fingerprint. Quiet-choir's own `src/` and
`dist/` implementation files are excluded, except an explicitly selected entrypoint; engine package
version and checkpoint format are recorded in `workflow.identity.engine`. A comment or formatting
edit still changes the strict **run** source hash. After import, every file under each prompt root
the static workflow tree declares joins the same map, keyed by the root's real path plus the file's
in-root path and hashed by the bytes a render reads, with no exclusions, so a template or fragment
edit is refused like a code edit (see [prompt templates](prompts.md)). `workflow.identity.files` and
schema hashes make errors identify changed components and files. `validate --json` reports the same
full fingerprint that a new run stores.

Schema identity hashes the JSON Schema that the installed zod produces (`z.toJSONSchema`, draft-7),
so a zod upgrade can change that encoding and strand completed steps. `test/schema-identity.test.ts`
pins the literal encodings and the agent-result wrapper, so a Dependabot bump of zod, or of tsx when
it alters those schema encodings, fails CI. Treat that failure as a gate, not a snapshot to refresh:
the change needs an explicit decision under ADR 0005 and ADR 0006. A tsx upgrade can also change
local callback text (see the loader paragraph above); that drift is not gated yet for user callbacks
(built-in helpers are immune; see the local callback identity paragraph below). The gate covers only
the zod instance quiet-choir itself resolves, not a different zod a workflow imports.
`record.engine` records the `quietChoir`, `node`, `zod` and `tsx` versions that wrote a run for
diagnosis only; it stays outside identity and never refuses a resume.

Dynamic imports assembled at runtime, external files, installed dependencies, environment, and
native harness configuration are not fully captured. Embedded callers supply `fingerprint`, or
`source: { hash, files }` for detailed diagnostics, never both. Use declared inputs and explicit
step/workflow versions for semantic changes these hashes cannot see. Do not edit checkpoints.

Every terminal step must still be visited on resume. Before the first live effect with unvisited
earlier terminal steps or committed settled maps (by shared `seq`), the runner emits
`replay.divergence` and records `replayWarnings`. `--strict-replay` aborts before that effect and
cancels/drains other work (with `--accept-code-change` it refuses before the run changes instead);
default mode warns and the end-of-body skipped-step/map checks remain. Launch order can vary under
`ctx.map`, so this early check is a heuristic, not proof of incompatible logic. A warning may
precede paid effects in default mode. Results are revalidated on replay; dependencies/results must
be lossless JSON.

Terminal steps are `completed` successes or `settled-failed` outcomes explicitly requested with
`onError: 'return'`. Both are immutable on resume and eligible for fork reuse. A failed/running
record is retryable; a settled failure is a saved branch decision. Invalidate it in a new prefix
fork to request another attempt. A failure of a kind in the call's `throwOn`, such as `rate-limit`,
is not settled: the step stays failed, and a resume runs it again. See
[failure handling](workflow-authoring.md#failure-handling). A child frame invoked with
`onError: 'return'` is terminal the same way once it saves its outcome: its body is skipped on
resume, and its owned steps are claimed (see [child workflows](child-workflows.md)).

When a previously failed step succeeds, the runner looks for recorded steps that may depend on its
earlier failure: those launched at or after that failure settled. A step whose terminal failure was
followed by a cancelled or interrupted relaunch (the `failureStamp` is kept through those, so the
step still counts as failed, also when a crashed owner left it `running`) is checked the same way
when it finally succeeds. A step that was only ever cancelled never failed and reports nothing. Each
step record carries `launchStamp` (a run-level settlement counter's value when the body requested
the effect), `settleStamp` (the counter after its latest terminal settlement), `failureStamp` (the
stamp of its first terminal failure since it last completed) and `failureHistory` (up to 8 recent
terminal failures since then, each with the launch that failed). A failed step reruns live, so the
body that launched a step could only observe the failure of the healed step's latest launch at or
before it; the step is flagged only when that launch failed and the failure had settled by its own
launch. Each execution starts the counter one past the highest saved stamp, so a relaunch is always
stamped after everything an earlier execution saved, such as a completed wait that observed the
first failure. A `Promise.all` sibling launched in the same tick as the failing step is not flagged,
whichever settled first, and neither is a sibling relaunched beside a later failing launch of the
healed step after an earlier run's failure. A step in a sibling item of a map around the healed step
is not flagged either, because the items of one map are independent. If any are flagged,
`replay.divergence` warns immediately, names the healed step and those IDs, and saves the warning.
`--strict-replay` then stops before the next live effect, while permitting terminal replay, or with
`--accept-code-change` refuses the resume before the run changes; `--strict-replay` works the same
with `workflow resume RUN` and with `execute --resume`. Concurrent work already in flight can still
finish. The end-of-run skipped-path error also names healed steps.

The rule is a watermark, not proof of dependence: a step launched after the failure by unrelated
control flow (for example, a step that another branch of a `Promise.all` started after the failure
had settled) is still flagged. A step records its map items at each launch, for that execution only.
For a default map (without `onError: 'return'`), a step of a sibling item is therefore recognized
only when one execution launched both steps; after a resume that failed again it can be flagged.
When the history is missing (records written before it) or has dropped entries (more than 8
failures), a step is flagged when its `launchStamp` is at least the earliest `failureStamp`, which
also flags siblings of later failing launches. Records without stamps (checkpoints written before
them, or a failure saved between retries) fall back per pair to launch order: a step with a higher
`seq` is flagged. Explicit settled outcomes prevent the branch from changing in the first place.

## Choose a recovery path

| Path                            | What stays fixed and what can change                                                                                                                                                                                                                                                                                                                           |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--resume`                      | Same run, source/schema identity, name/version, engine, cwd, and validated input; unfinished work retries                                                                                                                                                                                                                                                      |
| `--resume --accept-code-change` | Explicitly waive only source/run-schema changes; keep name/version, engine, cwd, input, terminal-step identity, and replay checks; refuse without changes when a completed step changed, a settled map's items, keys, version or cwd changed (or its journal predates per-component digests), or a completed step, settled map or child frame would be skipped |
| `--fork-from OLD`               | New run, same workflow name; source/version/input may change, terminal outcomes are copied only when their identity matches                                                                                                                                                                                                                                    |

Forks default to `--reuse prefix`, which is causal. A matching terminal source step is copied only
when every source step that had settled before it launched was copied too, and no step that ran live
in the fork settled before the fork requested it. So a missing, changed, unfinished, skipped, or
invalidated effect makes the steps launched after it settled run live, which avoids reusing later
workspace-dependent work after an earlier effect reruns, while its same-tick `Promise.all` siblings
stay reusable. Items of a named map are independent of their sibling items: an edit to one stage
re-runs that stage in every item and reuses the rest. Dropping a key from a named map does not make
later steps in the surviving items rerun, unless the source saved them before record schema revision
13 or launched them in a different execution (across a resume) than the removed key's steps; steps
after the map still rerun. Shared mutable state or files between items is not tracked; invalidate
such items explicitly. `ctx.scope`/`within` siblings are ordered by stamps alone. Sources saved
before launch stamps fall back to launch (`seq`) order. With unchanged code, a concurrent multi-step
chain outside a named map can still run a few steps live when the fork requests them in a different
order than the source settled them. `--reuse matching` explicitly reuses every matching terminal ID;
it can reuse a result whose undeclared filesystem inputs changed when an earlier effect reran.
Choose it only when dependencies are fully represented by input/prompt/schema/versions. Neither mode
reconstructs workspace edits or provides isolation by itself. Explicit
[worktree effects](worktrees.md) preserve immutable changes; forked shared handles are recreated for
the new owner. Review other workspace effects before repeating writes.

From the original launch directory, with absolute `QC_CHECKOUT` and `qc_state_dir`:

```sh
node "$QC_CHECKOUT/bin/run.js" workflow check-resume review.workflow.ts \
  --run-id review-1 --state-dir "$qc_state_dir" --json
node "$QC_CHECKOUT/bin/run.js" workflow execute review.workflow.ts \
  --run-id review-2 --state-dir "$qc_state_dir" --fork-from review-1 \
  --invalidate 'report/**'
# Alternatively, explicitly accept a tail fix on the original run, previewing it first:
node "$QC_CHECKOUT/bin/run.js" workflow execute review.workflow.ts \
  --run-id review-1 --state-dir "$qc_state_dir" --dry-run --resume --accept-code-change --json
node "$QC_CHECKOUT/bin/run.js" workflow execute review.workflow.ts \
  --run-id review-1 --state-dir "$qc_state_dir" --resume --accept-code-change
```

`check-resume` acquires no writer lock, never calls the workflow body or harness, and does not write
the checkpoint. It still typechecks/imports trusted module top-level code. Its JSON `check` (or
`error.details` for incompatibility) reports `compatible`, changed/unchanged components, file
differences, whether code acceptance is possible, and whether a failed run has only terminal
outcomes. `savedReports` names the unfinished agent steps that a resume may finish
[with a report of their last session](agent-calls.md#what-a-resume-does-with-a-saved-report). Exit 0
means the run-level gates pass; exit 3 means incompatibility or a read refusal; exit 4 means a
loading failure. Add `--accept-code-change` to check that mode. It does not predict dynamically
constructed steps, step compatibility, or replay order, and a concurrent writer can change state
after the check. For a completed run its message lists the fork first; preview step checks with
`execute --dry-run --resume --accept-code-change`.

A fork never modifies its source checkpoint. `--fork-state-dir` selects alternate source storage;
omitting `--input` inherits source input ([if the schema can restore it](#restoring-saved-input)),
while explicit input is validated for the new run. Forks do not inherit source policy overrides; the
target's rules are independent. `--invalidate` accepts repeatable step-ID globs with the same
`*`/`**` rules as policy. Invalidating a prefix effect runs it live and closes prefix reuse for the
steps launched after it settled, outside sibling named-map items. `forkedFrom` records source
identity/differences, mode, and globs; copied steps carry `reusedFrom` and emit `step.reused`.
Failed/running/superseded source records are never copied, also when a report is saved for them.
Resume the target with `--resume` alone after interruption. Reuse progress survives, because it is
the copied steps themselves; if the source snapshot changed or disappeared, existing copied results
remain and remaining work runs live with a warning instead of borrowing new source results. In
`forkedFrom`, `reuseClosed` is true only in that case (or for a target an older build closed on a
prefix miss), and `cursor` counts the steps prefix reuse copied.

Each use of `--accept-code-change` that actually changes code, schemas, or files records
`codeChanges` with old/new fingerprints, changed files, components, and time, even if execution
later fails; an accepted resume with nothing changed leaves `codeChanges` untouched. A settled map
that accepts a mapper-only change adds its own entry (`map` names the journal, `from`/`to` are map
fingerprints, `files` is empty, `components` is `['mapper']`) once, independently of the run-level
entry, so a map entry can appear when nothing changed at run level. It runs the body even for a
previously completed run, first clearing any stale output so a failed re-finalization never reports
a prior result. A fixed unfinished callback can execute again. A changed completed step (callback,
prompt, input, schema, options) can never be reused, so `runWorkflow`, and therefore the CLI, first
replays the accepted body against a disposable copy of the record, with every unfinished agent call,
local step, file effect, poll observer, command and worktree effect synthesized (no Git runs) and
the run's delivered but unconsumed answers copied in. If the copy meets such a step, the command
refuses with `run.incompatible` (exit 3) and changes nothing: status, fingerprint, output,
`codeChanges` and waiting questions stay as they were. `error.details.divergent` names the step and
its changed components (`[{stepId, components}]`), and `error.details.next` holds the replacement
command,
`quiet-choir workflow execute FILE --fork-from RUN --reuse matching --invalidate STEP --run-id <NEW_RUN_ID> --state-dir DIR`.
An accepted body that would finish without revisiting a completed step, settled map or completed or
settled child frame is refused the same way, because replay still requires every one of them: each
skipped ID gets a `{stepId, skipped}` entry (`skipped` is `step`, `map` or `child-frame`, from the
first failing check, which tests child frames, then maps, then steps), and the fork command
invalidates the first. That includes an accepted fix to a failed step whose `catch` fallback already
completed; fork to adopt such a fix. A settled map changed beyond its mapper is refused the same way
(`{stepId: MAP_ID, components, map: true}`, plus `legacy: true` and no components for a journal
saved before per-component digests), and the fork invalidates the map ID. With `--strict-replay`, a
body that strict replay would stop is refused the same way: each recorded step or settled map not
yet revisited gets `{stepId, skipped, before: LIVE_STEP}`, and a healed step
`{stepId, healed: true, dependents}`. The fork invalidates the first dependent of a healed step, so
that step runs again; for work not yet revisited it invalidates nothing and reuses it. This refusal
also offers `workflow resume RUN --accept-code-change` without strict replay, which only warns (for
an embedded run, `execute FILE --resume --run-id RUN --accept-code-change`); use it when the order
is not a problem, because the copy assumes every unfinished step succeeds at once and can refuse
concurrent branches that a live strict resume would finish. The failure's top-level `next` has the
same commands with a `why` naming what diverged: a completed or settled-failed step, a changed map,
skipped steps, maps or child frames, or the strict-replay stop.
`--dry-run --resume --accept-code-change` returns the same refusal with an empty `next`. Any other
preflight outcome lets the real resume proceed; the copy is taken under the run's writer lock, and
the workflow body (not its unfinished callbacks) runs once more. If only the body tail/output
validation failed, a tail-only fix can finish with zero repeated effects. `recoveryHint` and CLI
errors identify this case, subject to step checks. The hint follows the typed failure cause: a
grant, replay-divergence, settled-map change, run-budget stop or effect failure gets its own advice
instead. A dry-run gets none, and a run with nothing recorded gets one only for a grant failure. The
accepted source becomes the basis for later strict resumes.

Local callback identity uses the loaded function's `toString()` plus optional `version`. Under the
CLI's tsx loader, comment/formatting-only callback edits preserve that source string; logic changes
do not. Other loaders and transpiler upgrades can cause extra misses. Captured values, external
helpers, environment, and bound/native function implementations are **not** visible to this hash.
Put values in `input`, bump the step `version`, or invalidate the step in a fork when they change.
The run's source guard remains useful; callback hashing alone does not make arbitrary edits safe.

### Steps identified by version

`identity: 'version'` on `ctx.step` leaves the callback text out: the step is identified by its
`version` (then required), `input`, `schema`, `onError` and cwd. Use it for a step whose callback is
a helper of a package or library, so that a refactored or reformatted helper still replays in saved
runs. In return, no edit of the callback is noticed. Change `version`, as from `release.sync/1` to
`release.sync/2`, whenever the callback would do or return something else. If you forget, a
completed step keeps its old result: a strict resume still refuses changed source files, but
`--accept-code-change` and `--fork-from` reuse the old result without a warning. Put captured values
in `input`. Keep the default for a step written once in a workflow, because it notices the edit.
`ctx.map`, `ctx.poll` and `ctx.wait` have no such option.

### Built-in steps

Built-in steps such as `ctx.now`, `ctx.budget` and `ctx.decide` are identified by an explicit
version (`now/1`, `budget/1`, `decision/2`) instead of callback text, so refactoring quiet-choir or
changing the loader does not strand them; their versions change only for a deliberate behavior
change. A `ctx.decide` step's identity also covers its provider name and revision, requested model,
state and questions (see [decision providers](decisions.md#identity)).

Embedded equivalents are `forkFrom: { runId, stateDir?, reuse?, invalidate? }`,
`resume: true, acceptCodeChange: true`, and `strictReplay: true`. Exported
`checkResume(definition, { runId, stateDir, cwd, fingerprint?, source?, acceptCodeChange?, input? })`
checks run gates without executing the supplied definition; pass `input` to check a resume that
supplies it, and omit it to check one that does not. `forkFrom` and `resume` are mutually exclusive.
An embedded accepted resume runs the same preflight: on a changed completed or settled-failed step
it rejects with a bare `StepIdentityChangedError` (not a `WorkflowRunError`), and on a skipped
completed step, settled map or child frame with a bare `ReplaySkippedError` (`kind`, `skipped`,
`healed`), and on a settled map whose items, keys, version or cwd changed with a bare
`SettledMapChangedError` (`mapId`, `components`, `legacy`), and with `strictReplay: true` on a
strict-replay stop with a bare `ReplayDivergenceError` (`reason`, `stepId`, `steps`, `maps`), and
changes nothing. A `WorkflowRunError` whose cause is one of these errors means the preflight could
not reach it and the run did fail; a plain resume reports a skip the same way. An abort of the run's
signal during the preflight ends the run `cancelled` (or suspended and due now for a
`RunInterruptedError`) without recording the acceptance: the fingerprint, `codeChanges`, output and
steps stay as they were. The saved run gains an execution entry with that outcome and a
`run.cancelled` or `run.suspended` event, also sent to `onEvent`.

The CLI and embedded accepted-resume refusals hold even when the body catches the error and falls
back, or a settled boundary (an `onError: 'return'` child or map item) absorbs it: the preflight's
copy records each of these divergences where it is thrown, so a fallback cannot hide it. A skip is
always raised after the body returns, so a body cannot catch one. The
`--dry-run --resume --accept-code-change` preview reports the same caught divergences.

## Settled map replay

`ctx.map(id, items, { concurrency, onError: 'return', key?, version? }, mapper)` journals each
entire mapper outcome under an explicit run-unique ID. Completed items replay without invoking the
mapper, claiming their owned step and nested-map IDs as visited. A child step can remain `failed` or
`cancelled` if its containing item saved a handled outcome; inspection retains that history, while
resume returns the containing outcome. Running items retry. Cancellation, infrastructure failures,
and authoring errors never become failed item values, with one exception: with
`cancelSiblings: true` the first item failure cancels only this map's subtree, and its own
cancellation is journaled. A started sibling that resolves anyway keeps its value; one that rejects
as cancelled saves `kind: 'cancelled'` with its cancelled step's ID; an unstarted item saves
`kind: 'cancelled'`, `attempts: 0` and a null `stepId`. A resume that finds a committed failure
cancels unfinished items before scheduling them. If such an item had completed work before the
interruption, it saves `attempts: 1` instead, and its outcome owns that work, so the replay check
does not report it as skipped. A step that several items share, through a view bound outside the
map, belongs to the item that launched it. Once that item is saved, a resume refuses a later call of
the step with `Duplicate step ID`, so run a shared step before the map. An item that fails with a
kind in the map's `throwOn` saves nothing: the map stops, keeps the outcomes it has and rejects, and
a resume runs the items without one. With `cancelSiblings`, the first failure decides for the other
items: after a `throwOn` failure none of their failures is saved, and after a saved one all are,
whatever their kind. Ignored child-operation failures prevent the item from committing.

Named-map identity includes item inputs, resolved keys, original mapper source, optional version,
and cwd; it excludes concurrency, `onError`, `throwOn` and `cancelSiblings`, so a journal recorded
with the former `'settle'` spelling replays unchanged under `'return'`. Changing identity after any
item committed, duplicating a journal ID, or skipping a recorded terminal map fails replay; a
skipped map also triggers the pre-live divergence check. The journal also saves one digest per
component (`items`, `keys`, `mapper`, `version`, `cwd`), so the refusal names what changed. Explicit
code acceptance (`--accept-code-change`, `acceptCodeChange: true`) accepts a change to the `mapper`
component only: completed items keep their journaled outcomes and owned step claims, unfinished
items run with the new mapper, and `codeChanges` records the map. A change to items, keys, version
or cwd is still refused up front, with fork advice and no change to the run:
`--resume --accept-code-change` and its `--dry-run` preview return `run.incompatible`, and an
embedded accepted resume rejects with a bare `SettledMapChangedError`. `check-resume` never runs the
body, so it cannot predict this; use the dry-run preview. A journal saved before per-component
digests cannot name what changed, so any change to it after a commit is refused the same way. Only
the mapper function's own source is hashed: a thin mapper such as `(item) => handle(ctx, item)`
keeps edits to `handle` out of map identity, with no acceptance needed. Either way completed items
keep the outcomes the old code produced, and leaf step identity checks still apply to items that run
again. An accepted edit to a [prompt template](prompts.md#templates-are-execution-dependencies) also
keeps them, and warns with the map and the changed files. To make a helper or template edit change
map identity, bump `version`; after a commit that means a fork. Inputs/results must be lossless
JSON, and captured dependencies belong in items or the explicit version. Items are snapshotted when
`ctx.map` is called; settled mappers receive JSON copies of the fingerprinted snapshot, so later
caller edits cannot change the processed items. Full IDs stay run-unique; named maps prefix each
item as `mapId/key/`. Forks start fresh map journals and apply their normal per-step
reuse/invalidation rules, so mapper-body outcomes are re-evaluated in the new run.

## At-least-once effects

Effects can succeed without being saved after a crash or hard kill. A resolved action whose output
validates is persisted as `completed` even after a signal abort; resume replays it. An action that
rejects in an aborted scope is `cancelled` and can repeat on resume. Agent calls stopped by
cancellation or `timeoutMs` may already have edited files. Persistent storage failure can still
prevent any outcome from committing, as described below. Use the local step callback's or
`HarnessRequest.call`'s stable `idempotencyKey` with systems that support deduplication. Native
attempts receive it as the `QUIET_CHOIR_IDEMPOTENCY_KEY` environment variable, which does not make
the CLI deduplicate work. Workspace edits are not transactional. An unfinished agent step
[goes on with its last session](agent-calls.md#go-on-with-the-last-session), which can have lost the
last moments before it was killed. Do not assume that retrying an error is harmless or that a new
run deduplicates an old run's work.

Local and agent steps retry only when explicitly given a `retry` policy; the default is one attempt.
An explicit resume retries unfinished work. `ctx.sleep` saves a wall-clock deadline and waits only
its remaining duration after resume. Long waits suspend; `workflow tick` resumes them when due.
Cron/launchd must invoke tick to wake a stopped run; see [waits and ticking](waits.md).

## Recovery procedure

1. Inspect the run in its original state directory; identify failed/running effects and any external
   actions that may already have happened. Stop orphaned harness children after a hard kill.
2. Repair transient dependencies (for example credentials or a service outage). Retain the original
   source, run schemas, input, working directory, version, and terminal-step identity. Execution
   limits can change through policy overrides without changing the source.
3. Choose strict resume, explicit code acceptance, or a fork using the table above. A change to a
   completed effect's identity requires a new run/fork. Use `check-resume` before choosing a path.

From the checkout root, the local failure/recovery demonstration uses a fresh absolute state path:

```sh
qc_state_dir="$(mktemp -d)"
npm run cli -- workflow execute examples/local.workflow.ts \
  --run-id recovery --state-dir "$qc_state_dir" --input '{"failOnce":true}'
# Expected exit 1: the word steps succeeded, the summary failed.
npm run --silent cli -- workflow inspect recovery --state-dir "$qc_state_dir" --json
npm run cli -- workflow execute examples/local.workflow.ts \
  --run-id recovery --state-dir "$qc_state_dir" --resume
```

Omit `--input` on resume to [restore the saved value](#restoring-saved-input). Repeat
`--state-dir PATH` if the original run used alternate storage, and launch from the same directory.
The CLI has no `--cwd` flag; npm launches from the checkout, as described in
[setup](setup-and-cli.md). Completed word steps replay; the summary executes on its next attempt.

## Restoring saved input

The checkpoint saves the workflow input after its schema parsed it once; the raw input is not saved.
A supplied input is parsed as new data, and its parsed value must equal the saved one to resume. An
omitted input restores the saved value: the current schema parses it again and must return it
unchanged, or the resume or fork is refused before the body, any effect or any write. That happens
when the schema is not idempotent, or was edited to add a default, drop a member or reject the
value.

```ts
import { defineWorkflow, runWorkflow, z } from 'quiet-choir';

let offline = true; // the first attempt fails
const publish = defineWorkflow({
  name: 'publish',
  version: '1',
  input: z.object({ round: z.number().overwrite((round) => round + 1) }),
  output: z.number(),
  async run(ctx, input) {
    await ctx.step('prepare', { input, schema: z.null(), run: () => null });
    if (offline) throw new Error('offline');
    return input.round;
  },
});

// Fails after `prepare`. The body saw round 2, and the checkpoint holds round 2.
await runWorkflow(publish, { runId: 'r1', input: { round: 1 } }).catch(console.error);
offline = false;
// Refused with run.input_changed: the schema would turn the saved 2 into 3.
await runWorkflow(publish, { runId: 'r1', resume: true }).catch(console.error);
// Resumes with round 2 and reuses `prepare`.
await runWorkflow(publish, { runId: 'r1', resume: true, input: { round: 1 } });
// Forks with round 2 and records no input difference.
await runWorkflow(publish, { runId: 'r2', forkFrom: { runId: 'r1' }, input: { round: 1 } });
```

The CLI refusal is `run.input_changed` (`run.incompatible` when something else changed too, and from
`check-resume`) with `error.details.reason: "input_not_restorable"`. When `canResupplyInput` is
true, `next` starts with `execute --resume --run-id RUN --state-dir DIR --input <INPUT_JSON>` (plus
`--accept-code-change` when code or schemas changed): substitute the original input. It resumes only
when the current schema still parses that input to the saved value, and is otherwise refused without
changes. Then fork with an explicit `--input`, or restore the earlier schema. For a completed run
whose code or schemas also changed, `next` holds only that fork, as for any code change.
`--accept-code-change` accepts a schema edit but never skips this check. When a resume that did
supply its input is refused for another change, `error.details.inputRequired: true` says that the
saved input cannot be restored, and the printed commands keep `--input`.

`resume`, `tick`, `answer --resume` and `check-resume` take no `--input`. An unattended tick refuses
a due suspended run every time, without changing it. For a stale `running` run it counts each
refusal as a recovery, and after three skips the run as `crash-loop` ([waits](waits.md)); the
`workflow resume` that skip names is refused too. Resume either run with `execute --resume --input`.

A fork compares its once-parsed input with the source's: the original input is no difference, a
changed one records `input` in `forkedFrom.differences`. Prefer an idempotent input schema (trimming
or lower-casing is; incrementing or appending is not) and derive such values in the body.

## What recovers from which failure

An unfinished agent step does not pay for its work again when that can be avoided. A `retry`, a
resume and `workflow tick` use the first of these that is possible: a
[saved report](agent-calls.md#what-a-resume-does-with-a-saved-report), which needs no agent, the
[last session](agent-calls.md#go-on-with-the-last-session) with its checkout, or a new session from
the prompt. `inspect` lists what there is as `savedReports` and `keptSessions`. Follow `next` first;
this is what each kind of failure needs:

| The step failed with                                                    | What to do                                                                                                                                |
| ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `schema`, `no-report`                                                   | Resume: the agent goes on and hears which rules it broke. Was a rule too strict? Loosen the schema and resume with `--accept-code-change` |
| `declined`                                                              | Give the agent what it said it was missing, then resume                                                                                   |
| `timeout`, `idle-timeout`, `turn-limit`, `budget-limit`, `output-limit` | Resume: the session goes on, and each limit starts again. Ask before you raise a dollar limit                                             |
| `rate-limit`, `overloaded`                                              | Wait, then resume. A run that knows the time is `suspended`, and `workflow tick` resumes it                                               |
| `authentication`                                                        | Have the user sign in, then resume                                                                                                        |
| `network`, `process`, `protocol`, `unknown`                             | Read the error, then resume. If files could not be captured, the agent gets that error and can correct them                               |
| `invalid-request`                                                       | Change the model, an option or the prompt. If only the continued conversation was refused, resume: a new session starts                   |
| `permission`                                                            | Change the tools of the role. A call with `access: 'read'` that changed its checkout starts again in a clean one                          |
| `configuration`, a failed hook                                          | Correct the cause, then resume. No session was used                                                                                       |
| nothing: the run is `suspended` or stale                                | Resume. `run.orphans` means that the old program still works: wait for it, or stop it with `--kill-orphans`                               |
| the same failure twice, or no session left                              | Change the step. `--max-step-agent-attempts N` allows more sessions, and more cost, so ask first                                          |

A new session in an ordinary directory is not told of the edits that an earlier one left there. Give
such a call a `worktree`, or say in its prompt that a part may be done.

## Recovering a timeout or turn limit

From the same launch directory and with the original workflow source unchanged, raise only the
failed review's deadline:

```sh
node "$QC_CHECKOUT/bin/run.js" workflow execute review.workflow.ts \
  --run-id review-1 --state-dir "$qc_state_dir" --resume \
  --policy '{"match":"review","timeoutMs":600000}'
```

Here `QC_CHECKOUT` is the absolute checkout path and `qc_state_dir` is the original absolute state
path. A completed `plan` replays, `review` starts a new attempt that
[goes on with its last session](agent-calls.md#go-on-with-the-last-session), and later effects
proceed. A Claude turn or dollar limit starts again with each attempt, so a plain resume is often
enough; to give more, add `"maxTurns":40`, and change `maxBudgetUsd` deliberately because it
authorizes more spend. A larger limit does not undo earlier edits.

Embedded callers use `policy: [{ match: 'review', timeoutMs: 600_000 }]` in `runWorkflow`, or change
call-site limit/retry values while retaining the same caller-supplied code fingerprint. A CLI source
edit still fails the strict run-level gate unless explicitly accepted. Completed results never rerun
merely because policy changed.

Rules append to the saved `policy` array. Later matching fields win over call-site fields, which win
over adapter defaults. `retry` fields merge individually. `--policy-reset` (embedded
`policyReset: true`) clears saved rules before adding new ones. A bare resume keeps saved rules.
Globs use `*` within a slash segment and `**` across segments; `verify/**/skeptic-*` includes zero
or more intervening segments. `kind` filters `claude`, `codex`, or `step`; sleep has no overrides.
Provider-specific fields on a rule without `kind` apply only to that provider. `profile` is not a
rule field; use `--profile` for limits.

All rules are validated before effects. Unmatched rules produce saved `policyWarnings` for the
visited path, also returned/printed as warnings on successful execution. `model` and `effort`
overrides require `--allow-model-override` (`allowModelOverride: true`) when added. An `effort` rule
applies to Codex steps only; a `claude`-scoped rule cannot set it. That authorization is saved with
the rules. They change only unfinished attempts; completed results keep their original model and
never rerun. Tools, sandbox, and other capabilities cannot be changed by a policy rule. Resetting
policy also clears saved model authorization unless explicitly granted again.

Inspect `steps[id].attemptHistory` for resolved limits, `sources`, requested model/effort,
timestamps, and outcome. Sources are `runtime`, `harness`, `call-site`, or `override:N` (the
zero-based saved rule index). Custom harness defaults are recorded only when the adapter reports
them. `running` means settlement was not checkpointed, not proof that the process still lives.

## Legacy records

New checkpoints use storage format 7 while preserving replay contract 6. Compatible flat format-6
runs migrate automatically under both legacy and current locks, retaining exact `<runId>.json.v6`
backup bytes and a rejecting format-7 marker at the old filename. Original format-1 runs also
migrate with a `.json.v1` backup: their first body replay verifies original dependencies, schemas,
retries, and raw agent options before assigning current identities. Original attempt counts are
retained; unknown old timing/callback hashes are not fabricated. A changed original step still
refuses reuse.

Format 1 has only an aggregate code/schema fingerprint. A mismatch requires explicit code
acceptance; name, version, cwd, input, and old step checks remain. Old CLI hashing included absolute
paths and engine files, so an engine upgrade alone can require acceptance. Format-1 sources must
migrate before fork reuse. Intermediate private formats 2–5 remain inspectable but require their
original runtime to resume. Backups and markers are retained, never automatically deleted. An
interrupted initial migration can recover its original backup; a finished marker cannot substitute
for missing current state.

Records also carry a `schemaRevision` (absent means 1). A record written by a newer quiet-choir (a
newer revision, or top-level fields this build does not know) makes `resume`, `execute --resume`,
`answer --resume`, `tick` (skipped `incompatible`), `--fork-from`, `--dry-run` and `workflow clean`
refuse with `run.incompatible` (`details.reason: "record_schema"`) and change nothing, because a
rewrite would drop those fields; `check-resume` reports the same drift as incompatible, even with
`--accept-code-change`. `inspect` and `list` still work and warn. The only remedy is to upgrade
quiet-choir; do not edit `run.json`. Builds older than this guard still drop such fields.

## Storage, ownership, and cancellation

The target is a local POSIX filesystem. Storage resolves explicit `stateDir`, then
`QUIET_CHOIR_STATE_DIR`, then an existing run's legacy `<cwd>/.quiet-choir/runs`, then
`${XDG_STATE_HOME:-~/.local/state}/quiet-choir/<project>-<hash>/runs`. The bounded project basename
and first 12 SHA-256 characters of `realpath(cwd)` distinguish worktrees while sharing symlink
aliases. `project.json` registers default projects for `workflow list --all`. Retain the CLI's
printed absolute state path when operating from another project.

Each `<stateDir>/<runId>/` contains `run.json`, `journal.jsonl`, `lock/`, and on-demand `inbox/` and
`artifacts/<encoded-prefix>--<full-hash>/<attempt>/`. Opt-in [worktree caches](worktrees.md) default
to a separate project-state container outside the checkout, with recorded per-run ownership and
pinned Git refs. Artifact directory components are bounded and distinguish exact IDs even on
case-insensitive filesystems. Artifact writers must use 0600; diagnostic bytes need not be synced
and are never replay inputs. Native attempt transcripts now live under
`attempts/<sha256-full-step-id>/`; see [streaming and retention](agent-streaming.md).

Concurrent saves share journal appends and flushes. Completions, failures, questions, run status,
and sleep wake deadlines are durable before their promises/events become observable. Agent starts
(including predicted session IDs) are durable. Other ordinary starts are appended unsynced: process
crashes retain them, but power loss can undercount attempts. Failed writes retry without rerunning
successful actions in that process. Compaction flushes and atomically renames a snapshot, flushes
its directory, then truncates the journal. It runs on status changes or roughly 4 MiB of journal
data. Read with `readRun` or `inspect`, which apply entries newer than root `seq` and retry
compaction races; `cat run.json` alone can be stale. Readers ignore a torn final line, which the
next owner truncates. Complete corruption, sequence gaps, and missing journals refuse.

A per-run `lock/` has `owner.json` containing a PID, hostname, birth identity and token. Every lock
change is one rename: an acquire publishes a sibling directory that already holds a fsynced
`owner.json`, and release or recovery renames the verified lock to a `.gone` tombstone before
deleting it, so a SIGKILL at any step leaves a run that a plain resume recovers. The next owner
sweeps dead acquirers' `.tmp` directories and the tombstones of owners that are gone. A refusal, a
tick `locked` entry or a prune warning that says a lock "could not be put back" names a tombstone
with a displaced owner's lock: check whether the process in its `owner.json` still runs before you
resume the run. `workflow rm` and `workflow prune` refuse with `run.locked` (`details.role`
`displaced`, `details.tombstone`) while that process is alive or unverifiable; once you know that it
no longer works on the run, delete that tombstone directory and retry. Dead/released same-host
owners can be recovered only after checking child records in `processes/<pgid>.json` (PID on
Windows). One recoverer at a time holds an atomically linked `recovery.json` (PID, host, birth
identity, token) in the lock; a live, unknown or remote recoverer refuses others with "lock recovery
is in progress", and the next acquire reclaims a dead recoverer's marker. Live and foreign-host
owners are refused. Confirmed live or unverified children cause exit 3 before replacement work.
Inspect first; `--resume --kill-orphans` stops only identity-confirmed groups and verifies they are
gone. Reused PIDs are never signaled; missing identity, malformed records and leaderless surviving
groups remain for separate inspection. A lock without readable `owner.json` (damage, or an older
build's interrupted acquire), with an unreadable `recovery.json`, or owned by a foreign host that
was renamed or is gone is cleared with `workflow unlock RUN --state-dir DIR` (`--force-remote`
asserts the foreign host is this machine or gone) after confirming there is no active owner. Unlock
refuses live or unverifiable owners, recoverers and children, removes locks only by the tombstone
rename, and never signals. An older build's `recovery/` directory is ignored. Never delete lock
directories by hand, and do not unlock merely because a run looks stalled. Migrated runs acquire the
legacy guard before the current lock and hold both through release; new children belong to the
current lock. This prevents an abandoned old guard from bypassing a live new owner. Owner-only
cleanup removes recognized UUID snapshot temporary files for that run and preserves unrelated data.

Map failures default to `drain`: stop scheduling and let active mappers checkpoint without an abort
signal before rejecting with `FanOutError`. Body rejections, including `Promise.all`, close the
workflow: effects already started finish and checkpoint without a signal, but every new launch fails
with "Workflow is closed", including an active mapper's next step or a map started by a
still-running branch. A settled map item or child that was refused such a launch is not saved, also
when it caught the refusal, so a resume runs it again. Catch inside branches or use
`Promise.allSettled` to let siblings finish. Explicit map `abort` cancels only that subtree;
`ctx.signal` reads the current scope. Caught map failures leave the parent scope usable. Local
callbacks must eventually settle or draining can hang. Run interruption cancels every scope. One
Ctrl-C, SIGTERM or SIGHUP terminates owned harness groups, drains active work, saves a resumable run
status `suspended` with `nextWakeAt` = now and `interruptedBy: {reason, at}` (no `rootCause`), and
exits 130; the next tick or `resume` continues from completed steps. Tick's own --timeout saves the
same suspension, but it lets running agent calls, commands and callbacks with a `timeoutMs` finish
first. An embedder opts in by aborting `RunOptions.signal` (or, to let them finish,
`RunOptions.drainSignal`) with `RunInterruptedError`; any other abort reason, or a workflow-scoped
`CancelledError`, saves `cancelled`. A body that throws an error of its own in place of the
interruption does not change that. To end a live run on purpose use `workflow cancel RUN`, which
signals only its identity-verified local owner and makes it save `cancelled` (see
[operating runs](operating-runs.md)). stderr prints “Send again to force.” Cancelled steps record
`cancelledBy`; inspect `rootCause` to identify an initiating failure instead of reading cancellation
messages as independent root failures. A second signal synchronously SIGKILLs every tracked group,
then exits 130 without awaiting writes; the lock and an older `running` record can remain. EIO/EPIPE
from a closed terminal do not interrupt cleanup.

SIGKILL or a crash cannot run handlers. Use `workflow inspect ID --state-dir PATH --json` to see
`ownership.owner` liveness and `ownership.processes` with binary, PID/group, step, attempt and
state. The children are listed even when the owner's metadata is unreadable. To stop confirmed
survivors before retrying:

```sh
node "$QC_CHECKOUT/bin/run.js" workflow execute review.workflow.ts \
  --run-id review-1 --state-dir "$qc_state_dir" --resume --kill-orphans --kill-grace-ms 5000
```

The default TERM grace is 3000ms, configurable with `--kill-grace-ms` (not sticky). Every leader
exit, including success, reaps its group and drains pipes for at most two seconds. A 500ms backstop
after KILL settles even if another group holds stdout. An output consumer that never settles fails
the call and keeps its record. Valid results survive cleanup warnings; unreaped records retain a
released-owner lock for recovery. Windows tracks/reaps immediate children.

A crash between spawn and durable registration can still leave an unrecorded child. Descendants that
create another group/session escape ownership. OS birth checks have platform resolution and a
check-to-signal race (macOS ps start time has second resolution); they are not atomic process
handles. Unconfirmed records are retained and never authorize recovery signals. Investigate those
processes separately; once they are gone, `workflow unlock` clears the lock. Never unlock because a
checkpoint is old. No cleanup undoes edits.

Checkpoints contain plaintext workflow input/output, every completed step's full validated result
(including agent responses and files a local step read), and errors. Checkpoint files are created
0600; state/lock directories are created 0700. These modes do not repair pre-existing directory
permissions. New state containers get a non-overwriting `.gitignore` containing `*`, protecting
in-tree state from ordinary `git add -A`, `git clean -fd`, and `git stash -u`; `git clean -fdx` can
still remove it. External state avoids ordinary workspace cleanup but does not isolate same-user
unsandboxed code. There is no distributed lease, background scheduler, durable event bus, or global
spending ledger in this version.

## When checkpointing fails

The runner retries transient filesystem write errors up to three times, with 100 ms and 300 ms
between attempts. Writes stay ordered, and one failed write does not poison later saves. If writes
remain unsuccessful, the runner aborts and drains active work before releasing ownership; new
effects cannot start. A completed action is not marked failed or rerun in-process just because its
save failed. A later failure-state save may still recover the completion. If it did not, resume can
repeat the external action under the normal at-least-once contract.

A stale `running` checkpoint with `error: null` can mean storage failed, not only a crash or a long
call. Check the execution error as well as the saved record. Exported `CheckpointError` identifies
`save`, `release`, or `process` registry persistence; combined errors preserve the workflow error
first. If the state directory was removed, the runner names it and does not recreate it or silently
reacquire ownership.

After a persisted completion, lock release produces an invocation warning and preserves the
successful result when the lock directory is already gone, its removal fails with `EACCES`/`ENOENT`
after the ownership token was verified, or retained child records keep a released-owner lock. The
CLI prints the warning on stderr; embedded and JSON results expose `warnings`. These warnings are
not checkpointed. Lost ownership, and missing or unreadable `owner.json` in a remaining lock
directory, still fail, because another writer may have replaced the checkpoint. Inspect and repair
any retained lock before running again; do not repeat the effects merely to retry cleanup.
