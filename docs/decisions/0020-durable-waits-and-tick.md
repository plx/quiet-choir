# 0020: Resolve external readiness in one durable wait

## Status

Accepted. Extends [ADR 0018](0018-durable-questions.md), retaining question identities and inbox
ownership. Supersedes the in-process-only sleep behavior in
[ADR 0002](0002-durable-external-workflows.md). Storage format 7 and replay contract 6 remain.
Amended by #223: each poll error that `onError` tolerates appends a `wait.tolerated` run event in
the same save as `lastError`, outside the replay ledger and the wait's identity, announced after
that save. Amended by #321 ([ADR 0059](0059-keep-poll-callback-identity-as-loaded-source.md)): a
poll's `observe` or `done` identity stays its source text as the loader printed it, and the "wait
changed" refusal says when that text is the only difference.

## Context

Memoized reads are correct for branch decisions but an occurrence-indexed step per nonterminal poll
accumulates irrelevant history. Throwing to wait fails a run. Racing durable promises can choose a
different winner on replay, and live-clock sleep calculations change identity on resume. A local
periodic caller must identify due runs without paying for source imports or starting competing
writers.

## Decision

Expose `now`, `wait`, `sleepUntil`, and bounded `poll`; new `sleep` calls use the same coordinator.
One wait stores its pinned identity, deadline, count, latest bounded note, and next check. An
eligible signal wins before a poll, then deadline. A missed deadline still permits one final
current-state poll; the winner commits before its promise resolves and is never re-evaluated on
replay. A signal delivered after the pinned deadline is quarantined like any other invalid delivery,
since the deadline is fixed and the late answer can never become eligible. Polls perform read-only
observations under the nested-operation guard. Timer naps never save state. Each observation has its
own signal, aborted on cancellation, at the deadline (the wait resolves by deadline), after the
`observeTimeoutMs` policy (the wait fails like a throw) and when a body failure starts draining the
run (the observation records nothing and reruns on resume); one that ignores it is abandoned after a
fixed real-time grace with a persisted `waitWarnings` entry, so a hung observer holds a run or its
close at most one grace past its deadline or timeout. One wait also stores the latest tolerated
observation error and its consecutive count; observers receive the previous note and check count;
and an opt-in `onError` policy, which is not identity, tolerates a bounded number of consecutive
observation errors without ever tolerating cancellation or authoring errors.

Quiescent waits suspend without unwinding or cancelling siblings. Waits due within 1000 ms stay
live; explicit block mode keeps all waits live. Run-level nextWakeAt is derived from open registered
waits. Clock injection controls durable time and timers. Preserve completed legacy sleep replay and
the blocking bridge for unfinished legacy sleep records.

Tick performs plain-data due and source-byte checks, then claims the existing writer lock before
loading the stored entrypoint. It rechecks under ownership and transfers that owner to the runtime.
No second lock, background service, distributed claim, or automatic source acceptance is added. A
bounded watch combines filesystem inbox events with deadline/fallback timers. Individual run
failures remain data in batch tick results.

Tick also recovers runs whose owner is gone. A pure classifier (`recovery-decision.ts`) shared with
the derived stale display decides whether a lock is free, reclaimable, blocked by live or unverified
orphans, or held. Reclaimable locks go through the ordinary lock recovery of
[ADR 0013](0013-process-ownership.md), without killing orphans. A record still `running` under the
new ownership is a stale recovery: before resuming, tick durably saves a `staleRecovery` counter
with the completed-step baseline. Three consecutive recoveries without a new completed step stop
automatic recovery until an explicit resume; a clean suspension or completion removes the counter.
Only tick writes it, under ownership; the stale status itself stays derived.

At its deadline tick starts nothing new, lets running agent calls and commands finish, and saves a
run that has a next step as a resumable suspension that is due at once (#23, 2026-12-24). Since #955
(2026-12-24) a `ctx.step` callback with a time limit finishes too. A claim margin (default 10% of
the timeout) stops new claims near the deadline, reporting ready runs as skipped `deadline`. See
[ADR 0029](0029-persist-interruptions-as-resumable-suspensions.md).

A poll may instead declare its check as a command (#151): each observation runs it through the
observation's non-durable `context.exec.json`, owned by the wait, and a pure
`done(output, previous)` decides. Its identity adds `poll.command` to the wait request, holding the
prepared command summary (command, canonical cwd, environment and stdin digests, `inheritEnv`,
accepted exit codes) and the `output` JSON Schema, while `poll.observe` holds the digest of `done`'s
source. The key is present only for the command form, so observer-form requests and fingerprints are
unchanged; output caps, `live`, `observeTimeoutMs` and `onError` stay policy.

Operator shell hooks receive committed wait-open and run lifecycle events. A persisted notifiedAt
marker deduplicates first-open attempts; delivery is best-effort and can be lost across a crash.
Hook failures cannot change workflow outcomes. Business messages remain explicit idempotent steps.

## Consequences

Readiness checks keep one wait record regardless of count, while existing body-execution diagnostics
still grow across resumes. There is no history compaction, continuation snapshot, or revalidation of
old decisions. Signal timestamps trust the existing filesystem boundary. Actual latency depends on
clock behavior and tick frequency. Trusted code may violate read-only guidance; the engine can
prevent nested context operations, not arbitrary JavaScript side effects.

Source changes can strand parked runs until an operator performs explicit recovery. Cron/launchd and
installed harness authentication are external concerns. No process means no active polling; tick
must be invoked by an operator or external scheduler. See [wait semantics](../waits.md).
