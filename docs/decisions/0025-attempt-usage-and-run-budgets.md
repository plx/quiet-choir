# 0025: Preserve attempt usage outside identity and gate new admissions

## Status

Accepted. Refines the budget-enabled admission window in [0012](0012-agent-admission.md). Amended by
#17 on 2026-12-24: a workflow can read its own spend with `ctx.budget`; see the last section.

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
and stands beside `unknownCostAttempts`. There is no `remaining` field, because a remainder would
count unknown spend as zero. The caller decides what unknown means.

Declined with #17:

- **A price list.** Codex reports no cost and does not say which model ran, so a price would be a
  guess from the requested model. Codex stays uncounted in dollars; use the attempt cap. Model
  tiers, which need prices, go with it.
- **Reconciling subagents inside a harness.** The totals are what the harness reports for the call.
- **A nominal cost for synthesized calls in a rehearsal.** A fixture rule can already carry `usage`.
