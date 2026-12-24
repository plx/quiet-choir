# Usage and run budgets

Inside a workflow, read spend with [`ctx.budget`](#read-spend-in-a-workflow). Use
`summarizeUsage(run)` only outside the replayed workflow body, or inspect the run without importing
its code. `workflow inspect RUN --json` adds `usageSummary`; `--json --summary` exposes the same
projection as `usage`. Text output includes attempt outcomes, known cost, unknown counts and
harness/model groups.

## Read the numbers

- Current Claude input totals sum `modelUsage` uncached input, cache reads and writes. The recorded
  2.1.283 example is 22,605 inputs, not the top-level 19. Cost remains `total_cost_usd`.
- Codex preserves total input, cached input, cache-write input, output and reasoning. A real 0.157.1
  CLI against a local fake API passed through nonzero values for all five. Its disjoint uncached
  category remains null because the cache-write partition is not established. Cost and effective
  model stay null when native output does not identify them.
- `tokens` contains `uncachedInput`, `cacheRead`, `cacheWrite`, `output`, and `reasoning`. Reasoning
  is already inside output. Never sum it twice. Null is unknown, never free work.
- `model.requested` records the resolved option; effective models come only from native evidence.
  `byModel` attributes categories and cost; `reported` retains raw usage including cache TTLs.
- Custom harnesses may omit usage/measurements. Valid JSON extensions survive; invalid known
  measurements become null with a diagnostic. Session IDs still use a value or explicit null.

`attemptHistory` retains usage from successes, protocol failures, nonzero exits, and responses which
failed local validation. Timeouts/cancellations keep whatever was available. Resume marks prior
running agent attempts `interrupted`; their actual end time and unreported spend are unknown. Every
retry is another attempt. Replaying one is not a new charge, and copied fork history is excluded
from the target's local total.

Totals are sums of known portions. `unknownUsageAttempts`, `unknownTokenAttempts` (no input or
output count), `unknownCostAttempts`, `unknownTokens` and outcomes explain gaps. A wholly unknown
metric is null; no attempts gives zero. Model-group attempt counts can overlap when one call used
several models. `(unknown)` is an explicit group. Legacy history fallback sets `undercounted` and
follows the kind recorded with each redefinition; an attempt whose earlier kind is unrecorded is
excluded from totals but still counted in `legacyAttempts`. An attempt that
[goes on with an earlier session](agent-calls.md#go-on-with-the-last-session) records only its own
share, and `reported` keeps the running total that the program printed. `legacyTokenAttempts` warns
that older input counts retain provider-specific meanings. This is not an invoice, price calculator
or subagent reconciler.

## Read spend in a workflow

`await ctx.budget(id)` saves `{ run, scope, caps }` once, as `ctx.now` saves the clock. A replay
returns the saved numbers, also after more spend or a raised cap; read again under a new ID, such as
`ctx.id('budget', round)`. `run` is the whole run with its inline children. `scope` is only the
steps under the current `ctx.scope`, `ctx.within`, `ctx.map` item or inline child, so concurrent
siblings are not in it. Each has `agentAttempts`, `costUsd`, `unknownCostAttempts`, `inputTokens`,
`outputTokens` and `unknownTokenAttempts`; `caps` has `maxRunCostUsd` and `maxRunAgentAttempts`,
null when unlimited.

- `costUsd` adds up reported costs only. It is null when no attempt reported one, and a lower bound
  while `unknownCostAttempts` is above zero. Every Codex call is unknown, and so is a call that
  still runs. There is no price list; limit Codex work by attempts, rounds or tokens. The cost cap
  also counts the `maxBudgetUsd` of each ended session that reported no cost, so it can stop a run
  while `run.costUsd` is still below it.
- Always give a budget loop a round limit too. A rehearsal reports no usage, so only the round limit
  ends the loop there, unless its fixture rules carry `usage`.
- A fork that reuses the step gets the source run's numbers; its own spend starts at zero.

```ts
import { defineWorkflow, z } from 'quiet-choir';
import * as std from 'quiet-choir/std';

export default defineWorkflow({
  name: 'budgeted-polish',
  version: '1',
  roster: std.rosters.readers,
  input: z.object({ draft: z.string(), maxRounds: z.int().min(1).max(10) }),
  output: z.object({ draft: z.string(), approved: z.boolean() }),
  run: (ctx, input) =>
    ctx.scope('polish', async () => {
      let draft = input.draft;
      for (let round = 0; round < input.maxRounds; round++) {
        const { issues } = await ctx.roster.Critic.value(ctx.id('review', round), {
          prompt: `List what keeps this draft from being clear:\n\n${draft}`,
          schema: std.types.Critique,
        });
        if (issues.length === 0) return { draft, approved: true };
        // The loop's own allocation. The attempts bound it when a cost is unknown.
        const { scope } = await ctx.budget(ctx.id('budget', round));
        if ((scope.costUsd ?? 0) >= 2 || scope.agentAttempts >= 12) break;
        draft = await ctx.roster.Writer.value(ctx.id('revise', round), {
          prompt: `Fix these issues:\n${JSON.stringify(issues)}\n\nDraft:\n\n${draft}`,
        });
      }
      return { draft, approved: false };
    }),
});
```

## Gate new work

```sh
node "$QC_CHECKOUT/bin/run.js" workflow execute review.workflow.ts --run-id review \
  --max-run-cost-usd 5 --max-run-agent-attempts 30 --max-window-utilization 0.9
node "$QC_CHECKOUT/bin/run.js" workflow inspect review --json
node "$QC_CHECKOUT/bin/run.js" workflow resume review \
  --max-run-cost-usd 10 --max-run-agent-attempts 60
```

The corresponding embedded options are `maxRunCostUsd`, `maxRunAgentAttempts` and
`maxWindowUtilization` ([the window gate](#gate-on-the-windows)). Caps are sticky run policy outside
identity: omission on resume or tick retains them, `off` (embedded null) clears one, and execute's
`--policy-reset` clears all three along with other sticky policy. A fourth limit, on
[the sessions of one step](#limit-the-sessions-of-one-step), is on by default. Zero permits replay
and local work but no new agents. A fork starts with its own caps and local spend.

A reached gate refuses new attempts without adding a step/attempt record, cancels queued admissions,
drains admitted work and throws `RunBudgetExceededError`. The run is failed (or, for the window gate
with a known reset, suspended) even if the body catches it; `onError: 'return'` and settled maps
cannot consume this operator stop. Inspect `budgetStop` and reported/unknown usage, then choose a
higher cap to continue the same run. Completed calls replay. The saved `recoveryHint` names the flag
of the cap that stopped the run.

With a run cap enabled, a limiter reservation includes durable attempt setup and native invocation;
release precedes result validation/outcome saves. This prevents queued calls crossing a newly
reached threshold. An admitted setup failure counts as an attempt even before native inference. Cost
is not a hard ceiling: active calls can overshoot. A session that ended without a reported cost
counts as its own `maxBudgetUsd` (`budgetStop.assumedCostUsd` says how much of the total is
assumed), unless a fixture or a dry run answered it; Codex has no price and no such cap, so its
sessions add nothing, and the run warns about that. Pair cost with attempts and concurrency limits.
Custom harnesses must still enforce timeouts and settle on abort so the run can drain.

Usage validation is outside the frozen prior usage schema used for identity. This upgrade preserves
fingerprints from the preceding runtime; it does not remove older isolation/diagnostics upgrade
boundaries. Do not call `summarizeUsage` or `readRun` in a workflow body: a live total changes a
branch on replay.

## Limit the sessions of one step

An agent step gets at most 3 sessions with an unchanged prompt, schema, model and effort, over all
retries, resumes, ticks and crashes of the run, also when a session goes on with the one before it.
It gets only 2 when both fail in the same way (two `no-report` or two `declined` always do; a time
or turn limit in a session that went on with another never does). After that the run fails before
another session starts:

```text
Step plan failed twice in the same way (items.*.id: should be numbered). 2 sessions, $9.40. Change the prompt or schema of plan, or pass --max-step-agent-attempts 4.
```

**When you see this, do not just resume.** Change what the message names, then resume with
`--accept-code-change`: a changed prompt, schema, model or effort starts a new count, and so does
raising the limit that ended the last session (`maxTurns`, `maxBudgetUsd`, `timeoutMs`). After two
equal failures, any accepted code change, also of only a Zod refinement, gives the step its third
session. A changed refinement alone starts no new count, so after 3 sessions it does not help. If
the cause was outside the workflow, such as an expired login, fix it and resume with the flag from
the message. The failure document's `next` has both commands.

`--max-step-agent-attempts N|off` (embedded `maxStepAgentAttempts`) on execute, start or resume
changes the limit and is saved with the run. A limit above 3, or `off`, also allows equal failures.
`retry.maxAttempts` above the limit wins, but two equal failures still end the retries. A retry that
ends this way fails with the step's own error, which `onError: 'return'` saves; a later launch of
the step is a run-budget stop, which a `catch` or a settled map cannot hide.

Not counted: an attempt in which no agent ran, also because it still waited for its turn, a rate
limit, overload, lost connection or refused login before any work, and a session that another step's
failure or `workflow cancel` stopped. Counted: everything else, also a session that Ctrl-C stopped.
Tick's deadline stops none: a running session finishes, and one that still waited does not start.
`attemptHistory[].endedBy` says what stopped an attempt from outside. A workflow that catches a
failure and goes on repeats the call at every resume and reaches the limit too; use
`onError: 'return'`. A resume that finishes a step with a
[saved report](agent-calls.md#what-a-resume-does-with-a-saved-report) starts no session and is never
refused.

## Subscription rate-limit windows

Claude Code reports the 5-hour and 7-day usage windows of a subscription login in a stream
`rate_limit_event`. quiet-choir keeps the latest valid event of an attempt in
`attemptHistory[].diagnostics.rateLimit` as `{ status, type, resetsAt, windows }`; `windows` maps a
name such as `five_hour` or `seven_day` to `{ utilization, resetsAt? }` (a 0 to 1 fraction). Every
`resetsAt` is Unix epoch seconds as reported. Strings are cut to 64 characters, at most 8 windows
are kept, the latest valid event wins, and a malformed event is ignored without failing the call.
`agent.finished` and `--progress` lines carry it (`rate-limit: 5h window 1%, 7d 84%`),
`inspect --json --summary` adds an optional per-harness `rateLimits` map (absent when nothing was
reported; the latest settled attempt wins, failed ones included), and text inspect prints
`Rate windows claude: 5h window 1%, 7d 84% (allowed_warning; seven_day resets <ISO time>)` after the
usage lines. Only Claude reports windows; Codex attempts are unchanged.

### Gate on the windows

A call that hits a used-up window fails with the kind `rate-limit`, from Claude and from Codex. Add
`throwOn: ['rate-limit', 'overloaded', 'network', 'authentication']` to every call and settled map
with `onError: 'return'`, so that this fails the run resumably instead of being saved
([failures that say "not now"](workflow-authoring.md#failures-that-say-not-now)). With the gate
below, the run waits for the window instead.

`--max-window-utilization <0..1|off>` (embedded `maxWindowUtilization`) refuses a new agent attempt
while the admitting harness's latest report has a live window at or above the cap. A window's reset
is its own `resetsAt`, or the event's when the event's `type` names it; a window whose reset has
passed (by the runtime clock) is ignored, and one with no known reset never expires. The check is
per harness: Codex and a run with no report are never refused by it, and `status` is not consulted.
A refusal latches for every harness like the other caps. An attempt that itself fails on a window at
or above the cap closes the gate at once, and its call is made again after the reset. When every
exceeded window has a known reset, the run then ends `suspended` (exit 75) with `nextWakeAt` at the
latest reset (or an earlier wait deadline), `budgetStop` naming `maxWindowUtilization`, the harness,
window, `resetsAt` and observed utilization, and a `run.suspended` message such as
`Run suspended until 2026-10-07T08:00:00.000Z: claude seven_day window at 84% reached --max-window-utilization 0.5.`
`workflow tick` resumes it after that time; an earlier `resume` suspends it again without a new
attempt. An unrelated failure alongside the stop, such as a sibling mapper that throws, still fails
the run. It suspends even under `--wait-mode block`. With an unknown reset it fails with
`RunBudgetExceededError`; resume with a higher value or `off`.
