# 0025: Preserve attempt usage outside identity and gate new admissions

## Status

Accepted. Refines the budget-enabled admission window in [0012](0012-agent-admission.md). Amended by
#17 on 2026-12-24 (a workflow can read its own spend with `ctx.budget`) and by #23 on 2026-12-24 (an
agent step gets at most three sessions, and an unreported cost counts toward the cost cap); see the
last two sections. A step that a saved report finishes needs no session, so no cap or limit applies
to it, and the cost of a session that a crash cut off is recorded as unknown (#23,
[ADR 0071](0071-answer-through-a-report-tool.md#amendment-a-resume-uses-saved-reports-23)). Amended
by #950 on 2026-12-24 (a session that lost its connection before any work does not count). Amended
by #23 on 2026-12-24 ([ADR 0074](0074-continue-the-last-session.md)): an attempt that goes on with
an earlier session records only its own share of the usage, and a time or turn limit that it meets
is not an equal failure.

## Context

Provider usage shapes differ, and Claude's top-level counters are not session totals. Extending the
fingerprinted result wrapper would invalidate completed work; rejecting missing metadata would
discard paid answers. Existing attempt history can retain usage without a second ledger. Run-wide
gates must preserve paid siblings even when a map uses abort-on-failure.

## Decision

Normalize measurements independently from the frozen current usage identity schema. Preserve raw
native measurements and custom JSON extensions. Use Claude model totals; retain Codex's five
reported fields without guessing unknown partitions, effective models, or prices. Reuse
`attemptHistory`; mark prior running agent entries interrupted on owned resume. Pure exported
`summarizeUsage` computes known partial totals, unknown counts and provider/model groups, excluding
fork reuse and warning on legacy fallback. Inspection uses this projection.

Save cost/attempt limits as sticky run policy outside all fingerprints. Compare them before a new
agent attempt; replays are exempt. When caps are enabled, reserve a limiter slot before the
attempt's durable setup and check cost/count again on admission. This deliberately extends 0012's
invocation-only window to include budgeted attempt setup (metadata, transcript, and checkout
preparation). Release before output validation and outcome writes. Uncapped runs keep 0012's
existing window. A refused queued request leaves no step or attempt record.

Latch a run-level refusal, cancel only queued admissions, drain all admitted attempts through their
outcome saves, and then throw `RunBudgetExceededError`. No active scope is aborted by the budget.
The execution ends failed even if workflow code catches the refusal. Resume can raise or explicitly
clear policy without rerunning completed calls. Unknown costs never become synthetic zeros in the
summary; the cost gate can only compare reported spend.

## Consequences

The attempt cap covers missing cost and startup failures, while the cost cap permits in-flight
overshoot. Budgeted setup can occupy capacity longer than an uncapped call; generic local effects,
maps, retry delay and outcome checkpointing still do not own invocation slots. No service, pricing
engine, subagent reconciliation, billing guarantee or deterministic usage effect is introduced.
Storage 7 and replay 6 remain unchanged. Usage extensions preserve the preceding agent schema
fingerprint; older isolation/diagnostic compatibility boundaries still apply.

## Amendment: a workflow reads its own spend (#17, 2026-12-24)

The consequences above exclude a deterministic usage effect. Workflows need one: a stage may be
worth starting only while the run is cheap, and a loop may have its own allocation. Adding up
`AgentResult.usage` by hand misses failed attempts and inline children.

`ctx.budget(id)` is an ordinary local step with the versioned identity `budget/1`, as `ctx.now` is.
It adds no step kind and no record field. It saves two readings of the same ledger, and the caps:

- **`run`** is the whole run. The cost cap and `run.costUsd` come from one function, so they cannot
  disagree.
- **`scope`** is the steps under the current ID scope. This answers how a loop is charged while
  other work runs: a difference of two run totals would charge it for its siblings.

An inline child whose full ID is over 96 characters records under a hash, which does not show its
scope. The execution therefore remembers the full ID of each such child that it calls. When a resume
skips one with the settled map item or child frame that owns it, only the owner is known, so the
child counts for the owner and the scopes around it. A saved full ID would need a new record field.
It would add only two cases: a scope inside a skipped owner, and a child that a resume has not
reached yet.

Replay returns the saved numbers. A raised cap, or spend after the reading, shows only under a new
ID. A fork that reuses the step keeps the source run's numbers.

Unknown spend stays visible. `costUsd` adds up only reported costs, is null when none was reported,
and stands beside `unknownCostAttempts`. The cost cap adds an assumed cost for those (see the
amendment below), but a reading reports what is known. There is no `remaining` field, because a
remainder would count unknown spend as zero. The caller decides what unknown means.

Declined with #17:

- **A price list.** Codex reports no cost and does not say which model ran, so a price would be a
  guess from the requested model. Codex stays uncounted in dollars; use the attempt cap. Model
  tiers, which need prices, go with it.
- **Reconciling subagents inside a harness.** The totals are what the harness reports for the call.
- **A nominal cost for synthesized calls in a rehearsal.** A fixture rule can already carry `usage`.

## Amendment: a limit on the sessions of one step (#23)

2026-12-24. Every cap above was off by default, and nothing counted how often one step had failed.
Five resumes of one validation failure started five full sessions, and the advice after each was to
resume. A session costs up to $25 in the shipped packages.

**The rule.** An agent step starts at most three sessions with an unchanged definition, over all
retries, resumes, ticks and crashes of the run. `RunOptions.maxStepAgentAttempts`
(`--max-step-agent-attempts N|off`) changes the limit. It lives in `runBudget` with the other caps,
so it is sticky, it holds for tick, and it is no part of identity. A record without the field has
the default, so the rule also holds for runs that are older than it.

**What counts.** A session is an attempt in which an agent ran. An attempt does not count when no
agent ran, when another step's failure or a cancellation stopped it, or when the provider refused
it, for load or for an expired login (#791), or was out of reach (#950), before it did any work.
Everything else counts, also a rate limit in the middle of a session and a session that a signal
stopped, because those are the ways in which a run could repeat a session without an end. Tick's
deadline no longer stops a session (see
[ADR 0029](0029-persist-interruptions-as-resumable-suspensions.md)). Only attempts with the same
fingerprint, requested model and effort count, and raising the limit that ended the last session
starts a new count.

**The attempt says why it ended.** The attempts already held definition, kind, cost and limits. They
did not say why a session was stopped: tick, Ctrl-C, `workflow cancel` and a failing sibling all
left `cancelled`. `attemptHistory[].endedBy` says it. Without it, a healthy sibling of a failing
step would lose its sessions. An agent attempt is created with `no-session`, and a save removes it
just before the harness is called. So a runner that dies leaves the right reason, also for an
attempt that only waited for an agent slot.

**Two equal failures stop a step at once.** Each failure has a fingerprint: for `schema` the broken
rules and their places without list positions, for `no-report` and `declined` (#24) the kind alone,
and for other kinds the kind and the message without numbers, IDs and paths. It is computed from the
saved attempts and not stored. After two equal ones in a row, no third session starts. Rate limits,
overloads, lost connections, refused logins and stopped sessions are passed over. Raising the limit
above the default switches this rule off, because it is an order for more sessions. That way one
flag answers both refusals.

**Where it stops.** Before the first attempt of an execution, the refusal is the run-budget stop
described above, so a `catch` or a settled map cannot hide it. Inside a retry loop, the rule only
ends the retries. The step then fails with its own error, and `onError: 'return'` saves it, as when
`maxAttempts` is used up. That spends no more than a refusal would, and it keeps the author's
handling. `retry.maxAttempts` above the limit wins, because the author asked for it.

**No admission window.** The check reads only the step's own attempts, and a step never runs twice
at a time. So it needs no limiter slot, and a run without the other caps keeps ADR 0012's window.
Every agent attempt is now counted as active, capped or not, so that a refusal always waits for the
paid siblings. In a run without the other caps, an attempt waits for its slot after its record
exists. The refusal ends that wait too: the attempt is saved as `cancelled` with `no-session`, is
neither retried nor settled, and gets its session on the next resume.

**The cost cap sees unreported costs.** This changes the sentence above that the gate can only
compare reported spend. A session that ended without a reported cost counts as its own
`maxBudgetUsd`. The most expensive failures, a time limit and an interruption, report nothing, so
the cap did not see them at all. The summary still never makes up a number: reports say `unknown`,
and `budgetStop.assumedCostUsd` says how much of the total is assumed. An attempt that is still
running adds nothing, so admitted calls can still overshoot. An attempt that a fixture or a dry run
answered (`attemptHistory[].simulated`) adds nothing either: nothing was spent, and a rehearsal with
the flags of the real run must not fail on its nominal caps. Codex has no price and no such cap per
call, and a run with a cost cap says so when it starts.

**Changed on 2026-12-24 (#958).** Only sessions since the last accepted code change can be equal
failures. A Zod refinement is in no JSON Schema, so a changed refinement leaves the fingerprint as
it is, and the message told people to change a rule that they had already changed. The run already
records when a resume accepted a code change (`codeChanges[].at`), and that is compared with the
start of each attempt. Which rule changed is not known, so any accepted change counts. The earlier
sessions still count toward the limit, so an agent that edits and resumes in a loop stops at three.
A mapper that a settled map accepted (an entry with `map`) does not count: it is recorded in the
middle of an execution, together with the change of the source that contains it. The messages name
what helps in each case: after three sessions they say that a changed refinement alone starts no new
count. They say it after two equal failures as well when an embedding application passes neither
`source` nor `fingerprint`, because such a run has no code change to accept.

Counting only tick's own kills in its crash counter would have been smaller. It would do nothing
about an operator, often an agent, who follows the advice to resume.
