# 0007: Explicit durable failure outcomes

**Status:** Accepted. Extends ADR 0005/0006; supersedes their current checkpoint-format choice.
Extended by [0008](0008-scoped-fan-out.md) for durable aggregate outcomes and scoped cancellation.
Amended by #274 (invalid-request, overloaded and the transient retry alias). Amended by #144
(healed-step dependents use launch and failure stamps, with a `seq` fallback). Amended by #149
(commands and files take `onError: 'return'`; settled commands keep `ExecStepError` fields). Amended
by #109 (the `idle-timeout` kind joins the transient set; see
[0042](0042-idle-deadlines-and-tool-use-diagnostics.md)). Amended by #170 (`ctx.merge` and child
workflows take `onError: 'return'`; a settled child frame is terminal). Amended by #297 (a step that
carries a `failureStamp` takes part in the healed check after a later cancelled or interrupted
relaunch). Amended by #300 (a bounded `failureHistory` makes the check per launch across repeated
failures, with the `failureStamp` watermark as the fallback). Amended by #831 (a failed attempt
records where its error came from, for fixture export). Amended by #760, #761, #762 and #763 (a
settled command keeps whether and how long its process ran and the start of its output, and its
message names the stderr reason). Amended by #755 (a settled file failure keeps its reason, path and
found digest, and is never kind `process`) and #756 (a file path that does not resolve is the
effect's failure). Amended by #514 (an attempt that failed with a `ConfigurationError` records kind
`configuration`). Amended by #599 (a settled map item or child frame keeps the attempt's kind behind
a wrapped error; see
[ADR 0008](0008-scoped-fan-out.md#amendment-the-kind-behind-a-wrapped-error-599)). Amended by #796
(a settled merge says why it was refused). Amended by #900 (the Codex adapter reads the HTTP status
that Codex prints). Amended by #906 on 2026-12-24 (a used-up Codex plan window is `rate-limit`).
Amended by #799 on 2026-12-24 (`throwOn` names the kinds that `onError: 'return'` does not save).
Amended by #921 on 2026-12-24 (`guardFile` runs its body again after such a kind; see
[ADR 0021](0021-durable-commands-and-files.md#amendment-a-guard-body-that-fails-for-now-921-2026-12-24)).
Amended by #922 on 2026-12-24 (the healed-step check leaves out sibling items of the same map).
Amended by #24 on 2026-12-24 (the kinds `no-report` and `declined`; `declined` is never retried; see
[ADR 0071](0071-answer-through-a-report-tool.md)). Amended by #757 on 2026-12-24 (the message of a
schema failure is one `path: message` line per broken rule instead of Zod's JSON dump; a message
that is already saved replays as it was). Amended by #23 on 2026-12-24 (an agent call does not retry
what a new session would repeat, and Claude's structured-output failure is `schema`). Amended by
#791 on 2026-12-24 (an expired or missing Codex login is `authentication`, which std and the
packages do not save either). Amended by #23 on 2026-12-24 (a resume can complete a failed or
interrupted agent attempt with the report that it saved; a settled failure stays as it is; see
[ADR 0071](0071-answer-through-a-report-tool.md#amendment-a-resume-uses-saved-reports-23)). Amended
by #950 on 2026-12-24 (a connection that failed or was lost is `network`, one of the transient
kinds, and is not saved either). Amended by #962 on 2026-12-24 (Claude Code's own time limits are
`timeout`, and its used-up usage limit is `rate-limit`). Amended by #23 on 2026-12-24 (a retry goes
on with the last session instead of using a fresh one, and a Codex conversation that is too long for
the model is `invalid-request`; see [ADR 0074](0074-continue-the-last-session.md)).

## Context

A caught effect failure is not replayed by the original throwing API. When that failure heals on
resume, the body can choose a different fallback or pass different data into a completed effect.
Recording successful effects alone cannot preserve these decisions. JavaScript races introduce the
same problem through timing, and draining a losing effect does not cancel it.

## Decision

Add `onError: 'return'` to local and agent calls. Success returns `Settled<T>` with `ok: true` and
the normal validated value. Final failure, after applicable retries, commits a `settled-failed` step
with a plain `StepError` (`message`, `kind`, total `attempts`) before returning `ok: false`. Replay
returns the saved failure with no callback/harness invocation. `onError` participates in identity.
Both completed success and settled failure are terminal: their identities are immutable, they must
be visited on replay, and matching fork reuse can copy them with provenance. Prefix invalidation
provides the deliberate way to reconsider a saved failure and its downstream decisions.

Cancellation is not a settled outcome. External abort, sibling cancellation, and typed cancellation
errors reject and leave retryable failures. Authoring/identity errors occur before invocation and
reject. Configuration failures reject too, leaving the step unfinished so a corrected configuration
runs it live on resume: a missing harness, and any validation a harness adapter performs before
launch. Adapters signal the latter with the exported `ConfigurationError` (`CliHarness` does so for
a relative `cwd`, invalid options, and output schemas its provider cannot enforce); any other
adapter error is an ordinary effect failure. Checkpoint failures also reject; no uncommitted outcome
is returned to the body, and domain error precedence remains as specified in ADR 0003.

The existing runtime retry loop accepts `retry.on` categories. Omission retains opt-in retry of all
ordinary effect errors; an empty list disables retries. Filters and attempt limits remain policy,
outside identity. Save every attempt's error/category and available failed-call usage. Categories
come from structured protocol metadata, error types, or process codes; unclassified prose remains
`unknown`. Adapters can supply `HarnessErrorDetails.kind`. Retries use fresh sessions and never roll
back earlier edits.

Do **not** infer automatic stickiness from which Error object or cause chain escaped the body. A
wrapper error or an ordinary exhausted retry loop makes that inference ambiguous and can turn
retryable work into a permanently replayed failure. Throwing remains retryable and handled throwing
failures remain the author's responsibility. There is no `--retry-failed` or
`RunOptions.retryFailed`: explicit terminal decisions are reconsidered via a new fork and
invalidation, preserving the source.

Do **not** ship `ctx.race` in this change. Winner journaling, branch-scoped cancellation and
terminal loser rules are explicitly deferred to [#57](https://github.com/plx/quiet-choir/issues/57).
Forbid `Promise.race`/`Promise.any` over durable operations in author guidance. Use `timeoutMs` with
a settled agent call for replayable timeout decisions; tests flip the agent's would-be timing on
resume and verify the recorded timeout still selects the same downstream path.

Warn as soon as a previously failed step completes when recorded steps launched after its failure
exist, naming both the healed step and those IDs. The healed step keeps `failureStamp` (the
settlement stamp of its first terminal failure since it last completed; ADR 0006 describes the
counter) and a bounded `failureHistory` that pairs each terminal failure since then with the launch
that failed, oldest first (#300). A failed step reruns live, so the body that launched a recorded
step could observe only the failure of the healed step's latest launch at or before that launch.
With a complete history (its first entry is `failureStamp`), a recorded step therefore qualifies
only when that latest known launch has a failure that settled at or before the step's `launchStamp`.
The known launches are the history's launches plus the healed step's latest launch before this
execution; a launch without an entry (cancelled, interrupted or crashed) hides the earlier failures,
and a step launched before the first failing launch does not qualify. A sibling launched in the same
tick as a failing launch is not flagged whichever settled first, even when an earlier run's failure
preceded both. A run starts its counter one past the highest persisted stamp, so a relaunch is
stamped after every earlier failure and every earlier launch, including a completed wait that
observed the first failure without settling anything; stamps tie only within one execution, where
the latest launch at or before the step's launch is the one it ran beside. The history keeps at most
8 entries. When it is missing (records written before schema revision 12) or truncated, the recorded
step qualifies when its `launchStamp` is at least `failureStamp`, the earlier watermark; losing a
cancelled launch that a later launch overwrote only lets an earlier entry decide, which flags more,
never less. When either stamp is missing (checkpoints written before #144, or a failure saved
between retries), that pair falls back to the earlier launch-order rule: a higher `seq` qualifies.
Strict replay allows saved terminal outcomes but stops before the next live effect. The end-of-body
skipped-step error names healed steps too. Both stamp rules are conservative, not proof of
dependence: a step launched after the failure by unrelated control flow is still flagged, already
running concurrent work can finish, and a warning need not imply actual drift. `healedDependents` in
`replay-decision.ts` encodes it. The `failureStamp` and `failureHistory` survive a later
cancellation or interruption (including a `running` step left by a crashed owner) until the step
completes, so a step that failed, was cancelled or interrupted in a later run, and then succeeds is
checked when it completes (#297). A step that was only ever cancelled has no stamp and is not.

New checkpoints use format 4 because older readers cannot interpret the new terminal status. Formats
1–3 remain inspectable and are refused for resume/fork without changing their data. No implicit
migration is safe across the identity/error-mode change.

## Consequences

Explicit fallback and best-effort map results replay deterministically after failures heal. Existing
try/catch code must opt in when failures steer later work; generic JavaScript races remain unsafe. A
settled failure can let a run complete successfully and is not automatically retried even when retry
policy increases. Per-attempt diagnostics remain available independently of terminal outcome. The
upcoming map settle mode (#43) can build on the same terminal failure representation.

[ADR 0020](0020-durable-waits-and-tick.md) adds one recorded winner among signal/poll/deadline
sources. Races among arbitrary durable effects remain unsupported.

## Amendment: invalid-request, overloaded and the transient alias (#274)

Provider failures that need different responses all classified as `unknown`: a misspelled model or
invalid effort (HTTP 400/404), an overloaded provider (500/529), and a Codex rate limit reported
only as prose. `retry.on` therefore could not mean "transient failures only", and a `retry` without
`on` retried a request that can never succeed.

Two kinds join `ErrorKind`. `invalid-request` covers HTTP 400, 404 and 422; `overloaded` covers 500,
502, 503 and 529. 408/504 stay `timeout`, 429 stays `rate-limit`, and other statuses stay `unknown`.

`ProtocolFailure` gains an optional, adapter-owned `kind` for failures whose protocol metadata is
insufficient. `HarnessError.kind` is `HarnessErrorDetails.kind`, else `failure.kind`, else the
status and terminal-reason mapping. The prose exception lives in the built-in adapters' protocol
layer (`src/harnesses/protocol.ts`), never in generic runtime code: Codex's own terminal errors that
begin `rate limit exceeded`, and a notice-only failure whose last notice is a
`Reconnecting... n/m (rate limit exceeded ...)` reconnect, are `rate-limit`; a Codex
`invalid_request_error` and Claude Code's `[claude-code:unrecognized_model]` stderr tag are
`invalid-request`. These are fixed prefixes that codex-cli and Claude Code print themselves
(recorded on codex-cli 0.157.1 and Claude Code 2.1.283), so text quoted inside an unrelated error
cannot change its kind; if the CLIs change the wording, classification degrades to `unknown`.
`errorKind()` still trusts only structured kinds.

`retry.on` accepts the alias `transient`, which stands for `rate-limit`, `overloaded` and `timeout`
(and `idle-timeout` since #109). It is a filter, not a kind: saved failures and attempt kinds never
contain it, and resolved and persisted policies keep it unexpanded, so the expansion happens only in
`classifyAttemptFailure`. Omitting `on` now retries every non-fatal kind except `invalid-request`;
an explicit `on: ['invalid-request']` still retries it. Retry remains policy, so step identities do
not change.

The checkpoint format does not change. Older records validate under the widened enums; records that
contain the new kinds or the alias need this runtime, which the 0.0.0 prototype accepts.

## Amendment: idle-timeout (#109)

An agent attempt that produces no stdout or stderr for its `idleTimeoutMs` ends with the new kind
`idle-timeout`, separate from the wall-clock `timeout` so `retry.on` can target either one. It joins
the transient set: `'transient'` now stands for `rate-limit`, `overloaded`, `timeout` and
`idle-timeout`, and failure documents report it `retryable`. Older records validate under the
widened enum; records containing the new kind need this runtime. See
[ADR 0042](0042-idle-deadlines-and-tool-use-diagnostics.md).

## Amendment: commands and files (#149)

`ctx.exec`, `ctx.exec.json`, `ctx.readFile` and `ctx.writeFile` had no `onError`, so a caught
command or file failure was not a durable decision: resume ran the effect live and could take the
other branch. The only workaround, `okExitCodes: 'any'`, still threw on timeouts and signals and
lost the exit code in json mode.

The rule is now: every effect that can fail takes `onError: 'return'`. The four effects accept it
with the same two overloads as agent calls and reuse the settled-failure path above unchanged:
retries, fatal classification in `attempt-failure.ts`, terminal replay, and fork reuse and
invalidation in `replay-decision.ts`. Cancellation, a missing process adapter (`ConfigurationError`)
and checkpoint failures still reject and leave the step unfinished. Option and path validation still
rejects before any step is recorded. A command timeout settles with kind `timeout`. File failures
keep their current kinds (an oversized snapshot or an `ifMatch` conflict is `unknown`).

`EffectResult` gains a defaulted error type parameter, so the commands return
`Settled<T, ExecStepError>`. The public `ExecStepError` extends `StepError` with optional `code`,
`signal`, `stdoutTail` and `stderrTail` (1024 characters each), copied from the `ExecError`
diagnostics when the failure is an `ExecError`. For `ctx.exec.json` it also has `parsed`: stdout as
raw JSON, when the output was not truncated, at most 16384 UTF-8 bytes and valid JSON whose numbers
can be saved without loss. It is not validated against the success schema, because failure output
rarely matches it, and a parse failure never replaces the original error. `ExecError` carries the
same optional `parsed`. The fields are optional because a custom runner's plain error carries no
process result and older records lack them. Only the runner's settle branch adds them, for exec
steps; settled map items keep plain `StepError` values. `stepErrorSchema` stays non-strict and
validates the new fields, so the record format does not change.

`onError` enters the exec, read-file and write-file identities only when it is `'return'`. Omitting
it and passing `'throw'` keep the identities and fingerprints of existing calls, which
`test/builtin-identity.test.ts` pins against values captured before the change. Dropping `'return'`
from a settled call is refused as an `onError` identity change. `onError` is neither execution
policy nor part of the recorded `ExecSummary`.

`workflow fixtures` exports a settled-failed command, and one the workflow absorbed, as an ordinary
exec rule with its exit `code` and recorded output tails (#306) when a command result reproduces the
failure: an exit code outside `okExitCodes` or an `exec.json` schema failure. The replay runs that
result through the same checks, so the settled `ExecStepError` comes back with the same fields.
Spawn failures, timeouts, signal kills and output-limit failures get no exported rule: exec error
rules (#307) can describe them by hand, and since #507 export writes those.

## Amendment: merges and child workflows (#170)

After #149, `ctx.merge` and `ctx.workflow` were the effects that could not settle a failure. A
`try/catch` around a failed child frame was not a durable decision: the frame stayed `failed`, its
body ran again on resume, and a healed failure sent the parent down the other branch.

`ctx.merge` takes `onError` with the same two overloads and reuses the settled step path unchanged.
The runner removes `onError` from the merge options before it builds the merge dependencies and
before Git sees them, and passes it to the effect, so it enters identity only as the effect's error
mode: an omitted or `'throw'` merge keeps its fingerprint (pinned in
`test/builtin-identity.test.ts`) and `'return'` changes it. `classifyAttemptFailure` applies as for
any step. Ordinary Git and validation errors inside the merge settle, such as an
`onConflict: 'fail'` conflict, a dirty checkout target or a target that moved. Cancellation, a
`ConfigurationError` (such as a rehearsal Git refusal) and checkpoint failures reject; option and
input schema errors reject before any step is recorded. A settled failure replays without calling
the merge, so Git is not touched. The default `onConflict: 'report'` already returns conflicts as
data, in either mode.

`ctx.workflow` takes `onError` on both its typed and its by-name overloads. Typed calls return
`Settled<O, MapStepError>` and name dispatch returns `Settled` of the declared child's output (JSON
for a bare `WorkflowContext`). A child frame records no effect of its own, so it gets a terminal
record like a settled map item ([ADR 0008](0008-scoped-fan-out.md)): the frame gains
`onError: 'return'` and, once the body ends, `settled: { outcome, steps, maps, children }`, the
outcome plus the leaf, settled-map and child-frame IDs the frame's owner scope collected. A settled
success keeps status `completed`; a settled failure keeps `failed`, with the message in `error`. The
frame emits `child.completed` or, for a failure, `child.settled` instead of `child.failed`.

A failure settles only with the predicate a settled map item uses (shared in `settled-outcome.ts`):
the parent scope is not cancelled, the error is not a cancellation, it is not this run's checkpoint
failure, and it is not fatal (authoring guards, configuration failures and latched run-budget stops
are marked fatal). The saved `MapStepError` is attributed to the originating effect and its started
attempts, or to the body with one attempt. A save that fails while committing the outcome removes
`settled` again and rejects, so a failure snapshot never claims an uncommitted settlement. Input
validation, the depth guard, duplicate IDs and identity changes happen before the frame starts, so
they reject and leave no settled frame. Descendants of a settled frame must be declared, as inside a
settled map, because resume validates them without running the body.

On resume, after the frame identity checks, declared-tree validation and capability delegation, a
frame with `settled` returns its saved outcome without running the body or emitting `child.started`.
It claims its owned steps (each emits `step.replayed`), settled maps and child frames, so the
end-of-run visit checks and an enclosing settled map or frame see them.

The frame's error mode is identity only once it is settled. A settled frame whose current call drops
or changes `onError` is refused with the existing "Child frame ... changed" error, which names the
`onError` change; a parent change stays refused for every frame, and version, input and schema
changes stay refused for every frame outside the unfinished-identity rule that #240 added (see the
redefinition amendment in [ADR 0026](0026-inline-children-and-definition-registry.md)). An unsettled
frame (running, failed, cancelled, suspended, superseded, or completed in throw mode) may change its
mode, because its body runs again anyway and nothing about it was observed durably. This matches the
step rule above, where only a terminal identity is immutable, and keeps the usual recovery open: add
`onError: 'return'` to a child that failed and resume. The refusal for a settled frame does not
suggest `--accept-code-change`, which cannot retry it.

A settled frame is terminal for the run-level checks: an unvisited one fails the run as a
control-flow change, supersession skips it, and the steps and maps it owns count as replayable
outcomes for recovery hints, as they do for a committed map item. Inspection summaries show a
compact `settled` field (`{ ok: true }`, or `{ ok: false, error }`) without the value or owned IDs.

A fork does not copy child frames or settled-map journals: it starts with no frames and reuses only
steps. It therefore runs a settled frame's body again. Owned terminal steps are reused per step by
ordinary fork reuse, so the frame normally settles to the same outcome; an `--invalidate` glob that
matches an owned step ID re-executes that step and recomputes the frame's outcome; and a plain
failed step inside a settled-failed frame is not terminal, so the fork re-executes it. Copying
frames would need frame-level reuse and causal-prefix rules for this one feature, while rerunning
the body is consistent with settled maps and needs no new fork code.

The nested `onError` and `settled` fields change the accepted shape of `children`, so the run-record
schema revision becomes 3 ([ADR 0052](0052-run-record-schema-revision.md)): a build at revision 2
refuses to rewrite such a record instead of silently dropping `settled`. Records without the fields
load and replay as before.

## Amendment: recorded failure origins (#831)

`workflow fixtures` needs two facts that a saved failure did not state. A decision whose failure was
a `ConfigurationError` must export no entry, because an entry would replay as an ordinary failure
that can settle. A command failure exports a result rule only when `executeCommand` rejected a
result, because only then does the same result fail again. `errorKind` cannot carry either: a
configuration failure inside an attempt is `unknown` (#514 may change that), and `process` covers a
rejected exit, a spawn failure and a custom runner's own error alike. Export therefore matched the
class name heading the recorded stack and the English text of the messages. Another library's
`ConfigurationError` was left out, a subclass of ours under another name was exported, a runner's
error with the right text became a rule, and rewording a message would have changed what exports.

Both facts are known when the attempt fails, so the attempt now records them as `failureOrigin`:
`configuration`, `command-exit`, `command-no-json`, `command-schema` or `other`. Choices:

- **A closed, narrow set.** It names only what export must tell apart. It is not a second
  `ErrorKind`, and it says nothing about retry or settlement. A new value needs a reader and a
  schema revision.
- **An explicit `other`.** Every attempt that fails or is cancelled records an origin, so a failed
  attempt without one predates the field, and a new failure never reaches text matching. A scope
  cancellation is `other` whatever it interrupted, since the recorded error is the cancellation.
- **Taken from the cause, not its text.** A `ConfigurationError`, by brand (ADR 0028), is
  `configuration`. `executeCommand` marks the three rejections it makes itself. The mark is held
  beside the error in a module-level `WeakMap`, because `ExecError` is public: a property or
  constructor option would show in workflow code and would let a custom `ProcessRunner` claim a
  rejection that never happened. A step callback that lets a `context.exec` rejection escape records
  the command's origin beside the `execError` it already kept.
- **Classified with the other attempt facts, deciding nothing.** `classifyAttemptFailure` returns
  the origin and stays pure. Fatality, retry, settlement, error kinds, events and step identity are
  unchanged, and no replay, resume or fork-reuse rule reads the field.
- **The latest attempt answers.** A step's exported failure is its last attempt's, so export reads
  that attempt's origin only. A run resumed from an older record can hold attempts of both ages, and
  a fork copies reused attempts as they were saved.
- **Older attempts keep the text rules.** Nothing is backfilled, since a guess would be recorded as
  a fact. The rules for them now sit in the exporter with their own copy of the old text, so a
  reworded message changes neither which failures export, old or new, nor the rule a command failure
  gets. Agent and decision error entries still carry the recorded message as their text.
- **The guards stay.** A result rule still needs an exit code from 0 to 255 and no signal, and the
  truncation, output-tail and `parsed` size limits still apply, whatever the origin.

The fixture file format does not change. #505 and #507, which would export the failures that get no
rule today, extend the same `execFailureRule`; they can use the kind and message as they planned,
because the origin only decides whether the result path applies.

The nested field changes the accepted shape of `steps`, so the run-record schema revision becomes 22
([ADR 0052](0052-run-record-schema-revision.md)): a build at revision 21, which would show the field
without validating it, refuses to resume, fork or rewrite such a record. Revision-21 records read,
export, replay and resume as before, which a checkpoint generated by the last revision-21 main pins.

## Amendment: what a failed command keeps and says (#760, #761, #762, #763)

The #149 fields could not tell a command that never started from one that ran and failed: both
settle as kind `process`, with a null code and signal for the first. Workflows compared nulls or
message text, and one that forgets the signal reads a crashed test suite as not run. They also hid
whether the capture was cut and how long the process ran, although the step's diagnostics recorded
both.

`ExecStepError` gains `started`, `truncated` and `durationMs`. `started` is also part of
`ExecDiagnostics`. Choices:

- **A field, not a new `ErrorKind`.** A kind would also change `retry.on`, failure documents and
  every branch on `process`, and it would say nothing more.
- **Three states.** False means that the process never started, true that it did, and an absent
  field that the failure does not say. Nothing is guessed for an older record, a fixture's error
  rule or a custom runner's plain error.
- **One marker.** `NodeProcessRunner` already put `phase: 'spawn'` on launch errors for `errorKind`.
  The marker now decides both, on a custom runner's own error or on the `cause` of its `ExecError`,
  and it wins over an empty process result beside it. Errors that Node throws from `spawn()` instead
  of emitting them, such as `E2BIG` and `ENOTDIR`, get the marker too. An agent call that fails that
  way is therefore kind `process` instead of `unknown`.
- **About the command, not the Git around it.** A command in a worktree also fails when the
  runtime's own Git or the `setup` hook fails before it, or when the snapshot fails after it. That
  Git throws the same `ExecError`, whose fields would read as the command's: a failed reset would
  report exit 128 of a command that never ran. The runner therefore restates such a failure with the
  same kind and message, `started` from whether the command had run, and no process fields; Git's
  error is its `cause`.

A tail also loses the one useful line of a tool that prints its error first: a module resolution
error, or the first failure of a test suite that then hangs. `ExecDiagnostics` and `ExecStepError`
therefore gain `stdoutHead` and `stderrHead`, at most 1024 characters each, only when the tail
misses the start. The tails keep their meaning and the two never overlap, so short output is stored
once. The head is not optional: an option would be missing exactly when a failure was unexpected,
and `std.exec.check` does not cover timeouts and signals. A settled failure of one attempt stores
the streams three times (step, attempt and settled error), so it grows by about 6 KiB at most.
Fixture export writes a stream as its head followed by its tail, which a replay cuts the same way.
An `exec.json` failure without `parsed` still has no result rule when its stdout may have been cut,
which a full head now says; a record without heads is judged by its full tail as before.

A rejected exit's message was only `Command exited with <code>.`, so a run error, an event and a
failing `std.exec.git` hid the reason that `HarnessError` already shows for agents (#763). The
message now ends with the command's stderr. It keeps its old sentence as an exact prefix, so text
that matched before still matches, and it quotes only characters that the diagnostics keep, so a
replayed fixture rule says the same. Long stderr keeps its start and its end, because the last line
alone can be a usage hint and the end alone can be a stack trace.

With these fields a recorded failure is complete enough to replay, so `workflow fixtures` now writes
an exec error rule for every command failure that a result rule cannot reproduce (#507; see
[ADR 0016](0016-workflow-rehearsal.md)). An absorbed `ConfigurationError` still gets no rule.

The nested fields change the accepted shape of `steps`, so the run-record schema revision becomes 23
([ADR 0052](0052-run-record-schema-revision.md)). Revision-22 records read, replay and fork as
before, which a checkpoint generated by the last revision-22 main pins.

## Amendment: why a file effect failed (#755)

The #149 amendment left file failures with `message`, `kind` and `attempts`. The kind misled: any
error with the code `ENOENT` or `EPIPE` was `process`, the command kind, so a missing file read like
a failed command and was retried like one, while every other file failure was `unknown`. A workflow
that must tell a free path from a taken one matched the message text, which also held the absolute
path.

`ctx.readFile` and `ctx.writeFile` now settle with a `FileStepError`: a `StepError` with the
optional `reason`, `path` and `foundSha256`. Choices:

- **A field, not new `ErrorKind`s.** As for `started` (#760), a kind would change `retry.on`,
  failure documents and every branch on kinds.
- **Set where the fact is known.** The code that refuses the file names the reason. Only a failed
  filesystem call is read by its errno code: `ENOENT` of a read is `missing`, everything else is
  `io`. The message is built from that code and the path as the workflow passed it. Node's message,
  with the absolute path, stays in the recorded stack as the cause. A file that cannot be opened is
  `not-regular` when its type says so: a socket never opens, and its code differs by platform.
- **`missing` means that the path is free.** A write that fails with `ENOENT` lost its directory, so
  it is `io`.
- **`process` needs a process.** `ENOENT` and `EPIPE` are that kind only when Node says that the
  failed call was a spawn (`syscall` starts with `spawn`), or when a runner marked a launch failure.
  This also covers a step callback's own `ENOENT`: from `execFile` it is still `process`, from
  `readFile` it is `unknown`.
- **Only the runner's settle branch adds the fields**, for file steps. A settled map item keeps a
  plain `MapStepError`, as for commands.

The effects' result schemas and identities do not change. The nested fields change the accepted
shape of `steps`, `maps` and `children`, which share the failure schema, so the run-record schema
revision becomes 24 ([ADR 0052](0052-run-record-schema-revision.md)). Revision-23 records read,
replay and fork as before, which a checkpoint generated by the last revision-23 main pins.

## Amendment: a file path that does not resolve (#756)

A file effect resolves its path before it starts, because the resolved path is its identity. Any
failure there rejected the run as an authoring error, even with `onError: 'return'`: a parent that
is a regular file, a symlink loop, an unreadable directory or a dangling symlink. No step was
recorded, and the hint asked for `--accept-code-change`, although no code had to change. These are
states of the filesystem, so they are now failures of the effect. An invalid path, a path outside
cwd and a symlink target outside cwd are still refused before any step. Choices:

- **The lexical path is the identity while the path does not resolve.** It equals the resolved path
  when there is no symlink, so a settled failure replays after a repair. Identities of paths that
  resolve do not change.
- **An unresolved path is never opened.** What is behind a broken link may be outside cwd. An
  attempt resolves the path again, so a retry can succeed, but it uses the result only when it is
  the path in the identity. When the path now leads elsewhere, inside or outside cwd, the first
  failure stays.
- **`io` for a file parent, not `missing`.** `missing` reads as "free to create", and a path under a
  regular file is not. A dangling symlink is `not-regular`.
- **A completed step keeps its outcome.** Behind a symlink that broke later, the lexical path does
  not match the recorded one. `decideReplay` refuses such a step for its path, not as changed,
  because repairing the link restores the match and a fork would repeat the work. The run fails with
  recovery cause `effect`, so the hint is a plain resume.

## Amendment: configuration failures inside an attempt (#514)

A `ConfigurationError` raised before an attempt gave the root cause the kind `configuration` (#311),
but one raised inside an attempt, such as a missing harness adapter, was `unknown` on the attempt
and on the root cause. Both are never retried or settled, so the difference said nothing about what
to do, and an operator saw `unknown` for a failure that the runtime knew exactly.

`errorKind` now returns `configuration` for every `ConfigurationError`. Choices:

- **Handling does not change.** `classifyAttemptFailure` decides by the error's class, before it
  reads the retry filter. `retry.on: ['configuration']` stays valid and matches nothing, and the
  kind is never transient, so `retryable` stays false.
- **The kind stays reserved.** An adapter, a decision provider or a fixture that claims it raises an
  ordinary failure, which can be retried and settled, so it is still `unknown`.
- **A wrapper inside an attempt keeps its own kind**, because it is an ordinary failure as well.
- **`failureOrigin` stays.** Records from before this change hold `unknown` attempts whose origin
  says `configuration`. Fixture export leaves the kind out of an agent's error rule, where a replay
  could not reproduce it.

The attempt schema has accepted the kind since revision 14, so no schema revision changes.

## Amendment: reasons for settled merges (#796)

A settled `ctx.merge` had only the plain `StepError`, so a workflow could tell a conflict from a
dirty checkout or a moved target only by reading the message, and `onConflict: 'fail'` lost the
conflicting paths. `ctx.merge` now returns `Settled<MergeResult, MergeStepError>`. `MergeStepError`
extends `StepError` with an optional `reason` (one of ten `MergeRefusal` values), `conflicts`,
`target`, `expected` and `actual`.

Each refusal site in `worktree-merge.ts` marks the error it throws with these fields
(`merge-refusal.ts`), and only the runner's settle branch copies them, for merge steps. Nothing is
inferred from a message or a cause. The mark is kept beside the error and is not an error class,
because the kind comes from the class: a refusal that Git itself raised stays an `ExecError` of kind
`process` and keeps its diagnostics in the attempt. Kinds, retries, settlement and identity are
unchanged. Under `onConflict: 'fail'` the merge now tries every input before it fails, so the
refusal lists each conflict; the message still names the first.

The fields are optional, because other failures have none and older records lack them.
`stepErrorSchema` validates them, which is schema revision 25; `reason` is shared with a settled
file failure (#755), whose values differ. A dry run previews through the same checks, so it settles
with the same fields.

## Amendment: the HTTP status in a Codex message (#900)

Codex prints a failed HTTP call as text without a status field, so a 429, 401 or 5xx was `unknown`
and `retry.on: ['transient']` did not retry it. The Codex protocol layer now reads the status from
the two prefixes that Codex itself writes, `unexpected status <n>` and
`exceeded retry limit, last status: <n>`. It becomes the failure's `apiStatus`, and the mapping
above applies to it unchanged.

Two more messages are `overloaded`, only as whole messages, because they carry no status:

- `We’re currently experiencing high demand, which may cause temporary errors.` In the source of
  codex-cli 0.157.1, 0.160.0, 0.170.0 and 0.180.0, one place produces it, and only for HTTP 500.
- `Selected model is at capacity. Please try a different model.` It stands for the API error code
  `server_is_overloaded` alone, from an HTTP 503 or a failed stream.

The rule above still holds: only the start of Codex's own text counts. A message in JSON is the
server's body, and a status inside it is not read. One limit remains: Codex prints a few server
messages without a prefix of its own, such as one with the code `invalid_prompt`. If such a message
itself starts with one of these prefixes, it is read the same way, and so is a server message that
is exactly one of the two sentences, also in JSON. Everything else stays `unknown`. That includes
the 404 for an unknown model on 0.170.0 and 0.180.0, which print the server's sentence alone, and
the messages for a spent quota and an exhausted plan window. Settling does not change. (Since #906
an exhausted plan window is `rate-limit`; see the next amendment.)

## Amendment: a used-up Codex plan window (#906)

Codex answers two kinds of HTTP 429 with a sentence of its own and no status, so both were
`unknown`. They now differ:

- A message that starts with `You’ve hit your usage limit` is `rate-limit`, as the same failure of a
  Claude call is. The rest of the sentence depends on the plan and names the reset time. The start
  was the same on codex-cli 0.157.1, 0.160.0 and 0.180.0.
- `Quota exceeded. Check your plan and billing details.` stays `unknown`, and so do the messages for
  a workspace without credits or at its spend cap. Waiting does not fix them, so
  `retry.on: ['transient']` must not repeat them.

A retry in the same run cannot bridge a window that stays closed for hours. Like any `rate-limit`,
the failure is worth trying again later, not at once.

## Amendment: failures that must not be saved (#799)

With `onError: 'return'` every ordinary failure became final. For one that says "not now", that is
the wrong record. A planner hit its usage window, the workflow took its "no plan" branch, and the
run completed as `blocked`. A resume after the window opened replayed the failure without a call. A
package could not repair this itself: rethrowing after `!ok` fails every resume in the same way.

`throwOn` stands beside `onError: 'return'` and lists the kinds that are thrown instead of saved,
for example `['rate-limit', 'overloaded']`. It takes the entries of `retry.on`, and applies after
the last retry. Such a failure is an ordinary failed step: the run fails if nothing catches it, and
a resume makes the call again. The listed kinds are a choice of the author. `onError: 'return'`
alone keeps its meaning, that every failure comes back as data.

- **Where.** Agent calls, `ctx.step`, `ctx.decide`, `ctx.map` ([ADR 0008](0008-scoped-fan-out.md))
  and `ctx.workflow`. Commands, file effects and merges do not take it, because their failures are
  about the work and never of these kinds.
- **Each boundary has its own list.** A call that throws inside a settled map or a settled child is
  saved there, unless that map or child names the kind too. A settled child whose failure is thrown
  stays `failed` without a `settled` outcome, so a resume runs its body again. The kind is the one
  that would have been saved: that of the effect behind the failure.
- **Policy, not identity.** Like `retry.on`, it may be added, changed or removed on a resume, and
  completed steps, saved failures and map journals keep matching. A failure that is already saved
  still replays; a fork with `--invalidate` reconsiders it. No record holds the list, so no schema
  revision changes.
- **Only with `onError: 'return'`.** Without it, the option is refused before the effect starts. It
  could be read as "return every other kind", which it does not do.
- **The healed-step warning.** Work that had started can record steps after the failure. When the
  resumed call succeeds, those steps are reported as possible dependents, as after any thrown
  failure, and strict replay stops there. The warning now says that it matters only for a fallback.
  (Since #922, steps of sibling items of the same map are not reported.)
- **`guardFile` has no `throwOn`.** It must restore the file before it fails, and the completed
  restore replays, so its body must not run again under the same IDs. (Since #921 a resume starts a
  new guard with new IDs after `rate-limit`, `overloaded` or (#791) `authentication`; see
  [ADR 0021](0021-durable-commands-and-files.md#amendment-a-guard-body-that-fails-for-now-921-2026-12-24).)
- **Not a policy rule.** `--policy` cannot set it: a rule matches steps, not maps or children, so
  the settled map around a call would still save the failure.

The shipped packages and every pattern of `quiet-choir/std` list both kinds
([ADR 0068](0068-standard-library-scope.md)). A workflow whose fallback asks another provider leaves
`throwOn` out, because a used-up window is then a reason to take the fallback.

`classifyAttemptFailure` encodes the rule for an attempt, and `namesErrorKind` in `step-error.ts`
decides for `retry.on` and for every `throwOn` whether a list names a kind.

## Amendment: sibling items of a healed step (#922, 2026-12-24)

Since #799 a resume after a `rate-limit` or `overloaded` failure is the ordinary way to go on. When
the failed call was in a map item, the items beside it had often started more steps after the
failure. The resume listed those steps as possible dependents of the healed step, and strict replay
stopped. But the items of one map are independent by declaration
([ADR 0009](0009-scoped-step-ids.md)), and default fork reuse already relies on that
([ADR 0006](0006-code-change-recovery.md#amendment-causal-prefix-reuse-145)).

`healedDependents` now leaves out a step in another item of a map around the healed step. It uses
what each step recorded at its latest launch (`mapItems`, #302) and counts two steps as siblings in
two cases:

- **One invocation.** Both recorded the same invocation with different items. The digest of an
  invocation is per execution, so this holds only for steps that one execution launched. It tells
  the rounds of a loop over one map ID apart: a later round may well depend on the failure.
- **One settled map.** Both recorded different items of a map with `onError: 'return'`. Such a map
  runs once per run, so its items are the same ones in every execution. This matters when a resume
  came too early and failed again.

For a default map whose steps come from different executions, the check cannot tell a sibling item
from a later round, so it still reports the step. Branches of a `Promise.all` leave no trace in the
record at all, so their steps are reported as before. Neither the record nor the other replay rules
change.

## Amendment: agent retries that would only repeat (#23)

2026-12-24. `retry` without `on` repeated every kind but `invalid-request`. For an agent call that
includes failures that belong to the prompt, the schema or a limit. The next session gets the same
prompt and the same limits, pays for all the work again, and most likely ends the same way.

- **The default for agent calls.** Without `on`, an agent call no longer retries `schema`,
  `no-report`, `turn-limit`, `budget-limit`, `output-limit`, `permission` and `authentication`,
  besides `invalid-request`. Naming a kind in `on` still retries it. `unknown` is still retried,
  because a lost connection is saved as that. Commands, steps and decisions keep their default.
- **The step limit ends retries.** `classifyAttemptFailure` gets the fact that a step may start no
  further session
  ([ADR 0025](0025-attempt-usage-and-run-budgets.md#amendment-a-limit-on-the-sessions-of-one-step-23)).
  The failure is then final, as after the last attempt.
- **A third outcome.** A rate limit that closed the run's window gate until a known reset is neither
  retried nor settled: the run waits for the reset
  ([ADR 0053](0053-window-utilization-gate-suspends-until-reset.md#amendment-the-attempt-that-hits-the-window-23)).
- **Claude's structured-output failure.** Claude checks its answers against the JSON Schema itself,
  and after five wrong ones it ends with `error_max_structured_output_retries`. That was `unknown`,
  so `on: ['schema']` missed it. It is `schema` now. The attempt keeps the last answer that Claude
  refused in `response`, like any other rejected answer, and Claude's message names the broken rule.

## Amendment: an expired or missing login (#791)

An HTTP 401 is `authentication`. Codex does not always print one. When it cannot renew a ChatGPT
login, it prints a sentence of its own, so the call was `unknown`. These are `authentication` now,
by the start of Codex's own text, as in the amendments above:

- `Your access token could not be refreshed`, alone or with a reason: the refresh token has expired,
  was already used or was revoked, or the user signed in to another account.
- `Your authentication session could not be refreshed automatically.`
- `Error: Not logged in.` on stderr, only when Codex sent no event. Codex 0.180.0 prints it without
  any login. Older versions send the call and get a 401.

codex-cli 0.157.1, 0.160.0 and 0.180.0 print the first sentence, with the three reasons of the
refresh token and without one, against a loopback login server. The reason of another account and
the second sentence were read in the programs, not printed. `Failed to refresh token: <status> ...`
stays `unknown`: the login server failed, and the login may still be good.

A login says nothing about the work, and an expired one fails every call until someone signs in
again. So the shipped packages and every pattern of `quiet-choir/std` now list `authentication`
beside `rate-limit` and `overloaded`. The list is public as `std.patterns.throwOn`
([ADR 0068](0068-standard-library-scope.md)). `authentication` does not join `'transient'`: a retry
in the same run would fail in the same way. The price is that a run stops when one provider is
logged out, also when another still answers. A used-up window already does the same.

## Amendment: a connection that failed or was lost (#950, 2026-12-24)

A call without a network ended as `unknown`, although Claude Code names the reason in a field. So
`on: ['transient']` did not retry it, and a settled map saved it as a final failure. The new kind
`network` stands for a connection that could not be made or was lost before the answer.

- **A kind of its own, not `overloaded`.** The provider is well, and a person has to look somewhere
  else: at the network, the VPN or the proxy.
- **It says nothing about the work.** So it is one of the kinds behind `'transient'`, std and the
  packages do not save it, `guardFile` runs its body again after it, and a session that lost its
  connection before any work does not count
  ([ADR 0025](0025-attempt-usage-and-run-budgets.md#amendment-a-limit-on-the-sessions-of-one-step-23)).
- **Only what a program says itself.** Claude Code has the field `api_error`. Its values
  `connection_failed` and `computer_slept` are `network`. 2.1.283 and 2.1.290 have no such field, so
  their fixed sentences are read. Codex has three fixed endings of
  `stream disconnected before completion: `. It starts the server's own sentence for a failure
  inside the stream with the same words, so no other ending counts. The decision transport reads the
  error code of the connection. Everything else stays `unknown`: a rejected certificate, an answer
  that stalls, a proxy's broken answer.
- **A Codex without a network never ends.** 0.157.1, 0.160.0 and 0.180.0 print
  `Reconnecting... waiting for network (...)` and still did so after 20 minutes. quiet-choir's time
  limit then stops the call. When that notice is the last thing Codex printed, the kind is `network`
  and not `timeout`: a settled map would save a `timeout` for good. If Codex got its connection back
  and printed nothing until the limit, the kind is wrong, but both kinds are transient.

Measured with no login, no paid call and only loopback or no route: Claude Code 2.1.283, 2.1.290,
2.1.314, 2.1.339, 2.1.345, 2.1.357 and 2.1.358, and the three Codex versions above. Only
`computer_slept` was read in the program and not printed: a Claude Code that was stopped for six
minutes sent its request again by itself. The record needs schema revision 38. A failure that an
older build saved as `unknown` keeps that kind.

## Amendment: the other failures that Claude Code names (#962, 2026-12-24)

`api_error` has more values than the two for a connection. The adapter now also reads
`request_timeout`, `no_response` and `stream_idle_timeout` as `timeout`, because they are Claude
Code's own time limits, and `usage_limit_reached` as `rate-limit`. The program describes the values
itself, says that new ones are added over time, and asks readers to treat an unknown one as absent.
So only listed values count. `unexpected_response`, `gateway_content_type` and the certificate
values stay `unknown`, because waiting does not fix them.

Measured on loopback with a dummy key: 2.1.335 and 2.1.358 give `request_timeout` when a server
never answers, and `usage_limit_reached` together with HTTP 429 when a plan window is used up. When
an answer stalls, 2.1.283, 2.1.335 and 2.1.358 print `API Error: stream idle: no bytes for <n>ms`
without the field, so that sentence is read as well, and so is `Request timed out`, which 2.1.283
prints without the field. `no_response` and `stream_idle_timeout` were read in the program and not
printed. The record keeps its schema revision, because both kinds exist already.
