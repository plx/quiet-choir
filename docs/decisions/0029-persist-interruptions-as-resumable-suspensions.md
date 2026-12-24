# 0029: Persist external interruptions as resumable suspensions

- Status: accepted
- Issue: #199; amended by #288 (`workflow cancel`, ADR 0039), by #23 on 2026-12-24 (tick's deadline
  lets running agent calls and commands finish), by #954 on 2026-12-24 (a refused step also counts
  for an item that only waits for it), by #956 on 2026-12-24 (a body that replaces a signal's
  interruption by its own error) and by #955 on 2026-12-24 (a callback with a time limit finishes
  too)

## Context

A run stopped by tick's own `--timeout` or by a first SIGINT, SIGTERM or SIGHUP was saved as
terminal `cancelled`, the same status as a deliberate cancel. Tick never retries `cancelled` runs,
so every such run needed a manual `resume`, and a long agent call under the documented every-minute
cron could never finish: each tick's deadline killed the in-flight attempt and stranded the run. The
abort reasons were plain `Error`s, so nothing distinguished "the host process is going away" from
"stop this run".

## Decision

An external interruption is marked, not inferred. `RunInterruptedError` is a public error class,
branded under [ADR 0028](0028-brand-public-errors-across-module-instances.md) so a second module
instance's marker still counts. The CLI's first signal aborts with
`RunInterruptedError('Workflow interrupted by <SIGNAL>.')`, and tick's deadline timer aborts with
`RunInterruptedError('Tick timeout reached.')`. Embedders opt in by aborting `RunOptions.signal`
with it; any other abort reason keeps the old behavior.

The runner keeps its existing test for an interrupt-caused failure (the run signal aborted and the
caught error is a cancellation) and its drain sequence unchanged. Only when that test holds and the
signal's reason is the marker does it save, after the drain:

- status `suspended` with `nextWakeAt` set to the clock's now, so tick's ordinary due check picks
  the run up without a new readiness rule;
- `interruptedBy: { reason, at }`, a new optional record field (no format bump, like
  `staleRecovery`), which a later execution clears when it starts;
- no `error`, `rootCause` or `recoveryHint`, because nothing failed, and a `run.suspended` lifecycle
  event and execution outcome.

The runner still rejects with `WorkflowRunError`, and the executor maps a saved `suspended` run with
`interruptedBy` to `workflow.interrupted` (exit 130), so `execute`, `resume` and embedders see the
same rejection and exit as before. A workflow-scoped `CancelledError`, an unmarked abort and an
explicit failure still save `cancelled` or `failed`, even when a marked signal also fired. (Narrowed
for an explicit failure by the
[#956 amendment](#amendment-a-signal-follows-the-same-rule-for-the-bodys-own-error-956).) The forced
second signal is unchanged; the `running` record it can leave is covered by tick's stale recovery.

The interrupted suspension keeps `staleRecovery`. A clean suspension or completion removes it
because they show the run can progress; an interruption shows nothing. The counter only grows on a
stale `running` recovery and resets when completed steps grow, so keeping it is conservative and
otherwise harmless.

`nextWakeAt` is always now, even for a run interrupted while it was parking a long sleep or a
question-only wait. The next tick imports it and it parks again; one extra import is simpler than
reconstructing the parked wake time on an error path.

Tick reports a resume that ends in an interruption as `suspended` with the reason as `message` (exit
75 with `--run`), including a deadline that fires after the claim but before the runtime reopens the
run. To avoid starting work only to interrupt it, tick stops claiming once less than a claim margin
of its timeout remains (`--claim-margin`, default 10% of `--timeout`, `0ms` disables it). Ready runs
seen inside the margin are left untouched and reported as skipped `deadline`, and `--watch` ends
when the margin starts. Since #205 the scan does not let those reports overrun the timeout: inside
the margin tick reads each record but skips the lock, orphan, crash-loop and source checks, and
after the deadline it reads no more records, reporting each remaining run as skipped `deadline` with
a message instead of dropping it.

## Consequences

A long step under a periodic tick makes progress across ticks only through its completed steps: an
interrupted effect is re-run by the next tick under the usual at-least-once contract, and its
partial external effects remain. Operators size `--timeout` for the longest step one tick should
finish. (Superseded for agent calls and commands by the
[#23 amendment](#amendment-ticks-deadline-lets-running-work-finish-23).) `inspect --watch` on an
interrupted run ends as suspended with exit 75, not 130. A deadline that fires between tick's
stale-recovery save and the runtime opening the run can leave a `running` record, which the next
tick counts as another stale recovery; the claim margin makes that rare. There is still no operator
`workflow cancel` (#142), so a run someone interrupted on purpose is resumed by the next tick.
(Amended by [ADR 0039](0039-cancel-a-live-run-through-a-token-bound-request.md): `workflow cancel`
now ends a live local run as `cancelled` through a request bound to its owner's lock token; a plain
signal still suspends.) See [waits](../waits.md) and the [CLI contract](../cli-contract.md).

## Amendment: tick's deadline lets running work finish (#23)

Accepted 2026-12-24.

**Problem.** Tick's deadline stopped the running agent session, and the next tick started the same
session again from the beginning. A session longer than `--timeout` was so paid for without end:
four ticks made four sessions, all killed, and the run was still due. Nothing counted or reported
it. The advice to set `--timeout` for the longest step put the burden on whoever wrote the cron
line. A command longer than the deadline had the same fate.

**Decision.** The deadline no longer interrupts. It drains: nothing new starts, and agent calls and
commands whose process has started finish within their own time limits and are saved as usual.

- `RunOptions.drainSignal` is a second signal beside `signal`. Two signals are needed because an
  `AbortSignal` fires once, and a SIGTERM or a `workflow cancel` must still stop a session that the
  deadline let run. Tick aborts it with the same `RunInterruptedError('Tick timeout reached.')`.
- An agent call and a `ctx.exec` follow the drain until right before their process starts. So a call
  that waits for an agent slot, or whose worktree is still being prepared, is refused, and a failed
  attempt is not retried.
- A `ctx.step` callback has no time limit, so it is interrupted as before. (Superseded for a
  callback with a `timeoutMs` by the
  [#955 amendment](#amendment-a-callback-with-a-time-limit-finishes-too-955).) The same holds for
  `ctx.decide`, file effects and merges, which are short and are repeated without a session.
- Questions and waits are parked and not rejected: no check starts any more, and a check in flight
  is dropped. If waits are all that is left, the run suspends until the earliest is due, also when
  that is within the second in which a wait otherwise stays in the process. If a call beside a wait
  fails, the run fails, instead of being saved as due with that session to be paid again.
- The run ends as it would have without the deadline when nothing was left out of it: it completes
  after its last step, and it fails on a call that failed. Otherwise it is saved as an interruption
  of this ADR, due now. The body may catch a refusal, so the runtime records for the run, each map
  item and each child frame whether an operation of theirs was refused or stopped. Such a scope is
  never saved as completed or settled. A body that read `ctx.signal` counts as one, because nothing
  shows whether it acted on the abort. For a child frame with `onError: 'return'` this now also
  holds after a signal: the value that a body returned after it had caught the interruption was
  saved as the frame's result.
- The body may also throw an error of its own instead of the refusal. So when work was left out, a
  failure that names no step counts as the deadline's, as a cancellation does. This holds for the
  run, an item and a frame. If the error was the body's own after all, the next tick meets it again,
  and then the run fails. A step that failed by itself still fails the run. After a signal, the run
  keeps the narrower test above: a body that throws its own error instead of a refusal ends
  `failed`. (Superseded by the
  [#956 amendment](#amendment-a-signal-follows-the-same-rule-for-the-bodys-own-error-956).)
- An item or a child with `onError: 'return'` whose session ended after the deadline is settled as
  usual, whether it succeeded or failed. A refused item of a `cancelSiblings` map does not stop its
  siblings' sessions. An operation that comes after the body has ended, because another branch was
  refused first, is refused in the same way.
- A tick entry gets `pastDeadline: { durationMs, steps }`, taken from the attempts that ran at the
  deadline and ended after it. No record shape changes.

**Consequences.** `--timeout` says when tick stops starting work, and the command can take longer:
up to the longest time limit of a call or a command, which is 2 hours in the packages here. Other
due runs of that tick wait, and are reported as skipped `deadline`; an overlapping tick skips the
busy run as `locked` and handles them. An agent that calls tick in its shell may see the shell give
up and stop the command, which interrupts the session after all. It should use
`workflow start --resume`.

Two repetitions remain. A worktree `setup` or a `ctx.step` callback that takes longer than the whole
`--timeout` is still started again by every tick; that costs time, not a session. (Since the #955
amendment, only a callback without a time limit.) And when a body branch was refused its next step
while a session in another branch still ran, a failure of that session is saved on its step, but the
run is suspended and the next tick starts the step again, because the body had already ended. A
limit on the sessions of one step, a separate part of #23, bounds that.

One gap remains. The runtime attributes a refused step to the item that started it. An item of an
`onError: 'return'` map that waits for a step of another item, catches the refusal and returns a
value is saved with that value. (Narrowed by the
[#954 amendment](#amendment-a-refused-step-counts-for-whoever-waits-for-it-954).)

**Alternatives.** Counting the deadline's kills in the crash counter would stop the loop only after
several full sessions. Letting tick start each due run in the background, as `start --resume` does,
would remove the problem, but tick could then not report how a run ended, and several runs would
spend at once, each with its own agent limit.

## Amendment: a refused step counts for whoever waits for it (#954)

Accepted 2026-12-24.

A step can be shared: two items of a map wait for the same promise, or an item waits for a step that
the body started. The deadline marked only the scope that had started the step. So an item that
waited for it, caught the refusal and returned a fallback was saved with the fallback.

The promise of every `ctx` operation now tells the runtime when it hands a rejection to a consumer,
and the scope of that consumer gets the mark too. This also covers work that is refused because the
run has failed
([ADR 0008](0008-scoped-fan-out.md#amendment-an-item-refused-more-work-after-the-run-has-failed-954-2026-12-24)).

The runtime does not see a promise that the workflow makes itself. When the items share the result
of an async helper that calls the step, only the item that called the helper is marked. Run such
shared work before the map.

## Amendment: a signal follows the same rule for the body's own error (#956)

Accepted 2026-12-24.

**Problem.** After a signal, a run was saved as interrupted only when the error that ended it was a
cancellation, or led to one through its `cause`. A body that caught the refusal of its next step and
threw an error of its own ended `failed`, so tick never resumed the run, although Ctrl-C or SIGTERM
was the reason. After `workflow cancel` it was `failed` and not `cancelled`.

**Decision.** `RunOptions.signal` gets the rule of the deadline (`failedByStop`): when work was left
out, a failure that names no step counts as the stop's. The abort reason then decides as before:
`suspended` and due now for a `RunInterruptedError`, `cancelled` for any other reason.

- A step that failed by itself before the signal still fails the run, and so does a body that throws
  when nothing was left out. A step that fails after the signal counts as stopped, as before.
- A body that read `ctx.signal` counts as one whose work was left out, as at the deadline. So a body
  that turns the abort of `ctx.signal` into an error of its own no longer ends `failed`.
- A failed checkpoint write also stops the run, and is still saved as a failure.
- The frame of a child with `onError: 'return'` follows the rule as well. It is saved `cancelled`,
  as at the deadline, and not `failed` with an error that did not count. A map that cancels its
  items does not stop the run, so nothing changes there.

**Consequences.** If the error was the body's own after all, the next execution meets it again and
then the run fails, at the cost of one more start. After `workflow cancel` nothing starts the run
again, and the error is not saved: the run reports the cancel.

## Amendment: a callback with a time limit finishes too (#955)

Accepted 2026-12-24.

**Problem.** The check suites of the packages here are commands inside a `ctx.step` callback. When a
suite took longer than tick's `--timeout`, every tick stopped it and the next one started it again,
so the run never got past that step under a plain cron line.

**Decision.** `ctx.step` takes an optional `timeoutMs`. A callback with a limit is bounded, so it
finishes after the deadline as a command does, with the commands that it runs and those that it
still starts. One without a limit is stopped as before.

- When the limit passes, the signal of the callback aborts and the attempt fails with kind
  `timeout`, whatever the callback then returns. A value that comes after the abort may be only a
  part of the work, and the runtime cannot tell. A command that is killed gives no result either.
- The runtime waits for a callback that ignores its signal, as it does after a cancellation. An
  abandoned callback could still write while its retry, or another owner of the run, works. So the
  limit bounds only a callback that heeds its signal. Synchronous work cannot be stopped at all; its
  attempt fails with `timeout` once the work has ended.
- The limit is policy, like `retry`, and no part of the step's identity. Only the call sets it. A
  policy rule for every kind of step has always left local steps alone, and would otherwise put a
  limit on callbacks that never had one.
- Commands and reported usage of a running callback are accepted until the callback ends. Before,
  they were refused as soon as the body had ended, also when another branch had failed.
- `ctx.decide`, file effects and merges are stopped as before, and so is a worktree `setup`.

**Alternative.** The packages could run each suite as a `ctx.exec` between small steps. That helps
only them, and the install, the suite and the Git checks around them belong to one result.
