# Usage and run budgets

`summarizeUsage(run)` reports all locally recorded agent attempts across executions, including
failures. Replay counts an attempt once; a fork excludes copied source attempts from its own spend.
`workflow inspect ID --json` adds this computed `usageSummary` to the checkpoint view. Text inspect
and `--json --summary` use the same data (`usage` in the compact view).

## Measurements

`AgentUsage.inputTokens` is total processed input for current native adapters; `outputTokens`
includes reasoning. `tokens` separates `uncachedInput`, `cacheRead`, `cacheWrite`, `output`, and
`reasoning`. The first four categories are disjoint where known. Reasoning is a subset of output, so
adding it again overcounts. Null means unavailable, including when an interrupted call might have
spent money. Zero is a reported value.

Claude token totals come from `modelUsage`, not the top-level `usage` block. The historical Claude
2.1.283 fixture has 937 uncached + 18,662 cache read + 3,006 cache write = 22,605 input tokens; the
top-level input field was only 19. `byModel` preserves each model's categories and `costUSD`; the
run-facing `costUsd` remains `total_cost_usd`. These are harness estimates, not invoices.

Codex preserves all five `turn.completed.usage` fields. The 0.157.1 local fake-API capture passes
through 100 input, 40 cached input, 20 cache-write input, 30 output and 12 reasoning tokens. The
[Responses documentation](https://developers.openai.com/api/docs/guides/prompt-caching/diagnostics#understand-the-response)
describes cached tokens within total input, and
[output accounting](https://developers.openai.com/api/docs/guides/agents-api/observability#what-contributes-to-cost)
includes reasoning. The disjoint cache-write partition is not established by that pass-through
capture, so Codex `uncachedInput` remains null. `costUsd` and effective model identity remain null
when the CLI does not report them. A requested model or alias is never assumed effective.

A typed Codex call uses the tokens of one more request than its work needs, because Codex asks its
model again after the agent
[reported its answer](harness-controls.md#answers-through-the-report-tool). Claude Code ends there.
`answerBy: 'native'` avoids the request, which pays for
[many short calls](harness-controls.md#when-native-output-is-the-better-choice).

`model.requested` records the option after policy resolution; `model.effective` comes from native
evidence. `reported` retains native usage verbatim, including cache TTLs and cost basis, for later
reinterpretation. Custom harnesses may omit usage or individual measurements: the runtime fills
missing/invalid measurements with null and preserves JSON-compatible extra fields. Invalid non-JSON
fields produce normalization warnings. A usage typo does not discard a valid paid answer.

## Attempts and totals

Each `attemptHistory` entry is saved before invocation. Available usage survives a nonzero exit,
protocol error, timeout, cancellation, or rejected local output. Without a terminal usage report,
the entry remains unknown. After owner recovery, resume marks prior running agent entries
`interrupted`; their actual end time is unknown. A later success preserves earlier evidence.

An attempt that [goes on with an earlier session](harness-controls.md#go-on-with-the-last-session)
records only what it used itself, so the totals stay right. Both programs print a running total of
the conversation there. The adapter takes off what the conversation had before: Claude Code says it
in `model_usage_since_last_result`, and versions without that field, up to about 2.1.290, save their
last total in the conversation. `reported` keeps the printed total, with the part that was taken off
as `earlier`. Codex counts in its conversation after each request, so the usage of a Codex attempt
that was stopped is read from there. A killed Claude Code session saves no total: its cost stays
unknown, and the next attempt's total leaves it out as well.

The summary includes outcomes, known cost/input/output totals, category totals, unknown-usage,
unknown-token (an attempt without an input or output count) and unknown-cost counts, per-category
unknown counts, and harness/model groups. Each metric sums its known portion; all-unknown stays null
and an empty group totals zero. Multiple effective models can share one attempt, so model-group
attempt counts are not additive. Model attribution is incomplete when evidence is missing;
`(unknown)` is an explicit bucket.

Older records fall back to saved step results and failed-attempt metadata and are flagged
`undercounted` when detailed history is absent. Such an attempt keeps the kind it ran under: each
redefinition records the earlier kind and attempt count. When an older redefinition lacks them, the
attempt is left out of provider totals but still counted in `legacyAttempts`. Old token counts
retain their historical semantics; `legacyTokenAttempts` warns against treating them as normalized
session totals. Uncheckpointed work cannot be recovered from counters. These summaries do not apply
price cards or reconcile subagents. A workflow reads its own spend with
[`ctx.budget`](#read-spend-in-a-workflow), never with `summarizeUsage`, whose live totals would
change a branch on replay.

Usage validation is separate from the frozen three-field usage schema used in agent identity. This
change preserves fingerprints from the preceding runtime. Earlier isolation and diagnostics upgrades
still have their documented compatibility boundaries; this does not make those older completed agent
calls reusable. Storage format remains 7, replay contract 6.

Integration helpers can report cumulative local attempt usage with `StepContext.reportUsage(usage)`
inside an ordinary `ctx.step` callback. Each report replaces that attempt's previous report and is
saved with its success or failure. Reports after the callback returns are rejected. Set
`StepDefinition.meta.integration` to attribute the operation; otherwise its group is `local`.
`usageSummary.integrationUsage` and `byIntegration` keep these totals separate from agent attempts.
A report whose usage names a string `provider`, as every `ctx.decide` attempt's does
([ADR 0066](decisions/0066-decision-providers.md)), is also grouped in `byProvider`: per provider
and, under `byProvider.<name>.byModel`, per served model (the single `model.effective` name, or
`'(unknown)'` when the provider reported none, never the requested alias). Decision usage carries
the provider's token counts, `costUsd: null` and its raw usage object as `reported`. An attempt is
attributed to its provider with unknown tokens as soon as its request is dispatched, so one that
fails afterwards, such as a timeout, counts under `'(unknown)'`, and one still in flight when the
process dies counts as interrupted on resume once a checkpoint saved it (any other step settling
saves one). A configuration failure before the request, such as a missing token, reports nothing.
`inspect` prints one `Provider <name> model <model>` line per group. Reported helper cost
contributes to the next agent's cost gate, while helper calls never consume agent-attempt slots.
Metadata is visible in inspection but does not change step identity.

## Read spend in a workflow

`ctx.budget(id)` saves what the run has spent so far, as `ctx.now` saves the clock. Every replay
returns the saved numbers, so a branch on them never changes. To read again, use a new ID.

```ts
const { run, scope, caps } = await ctx.budget('before-review');
```

`run` covers the whole run, inline children included. `scope` covers only the steps under the ID
scope of the call: the current `ctx.scope`, `ctx.within`, `ctx.map` item or inline child. Work that
runs at the same time in another scope is not in it. Outside every scope the two are equal. Both
have these fields:

| Field                         | Meaning                                                                      |
| ----------------------------- | ---------------------------------------------------------------------------- |
| `agentAttempts`               | Agent attempts, failed and running ones included                             |
| `costUsd`                     | The sum of the reported costs, or null when there were attempts and none did |
| `unknownCostAttempts`         | Attempts without a reported cost, which `costUsd` leaves out                 |
| `inputTokens`, `outputTokens` | The sums of the reported token counts, or null in the same way               |
| `unknownTokenAttempts`        | Attempts without a reported input or output count                            |

`caps` has the run's `maxRunCostUsd` and `maxRunAgentAttempts` at that moment, null when unlimited.
Cost and tokens include what helpers and `ctx.decide` reported. `run.agentAttempts` is the number
that the attempt cap compares. The cost cap compares `run.costUsd` plus the `maxBudgetUsd` of each
ended session that reported no cost, so it can stop a run while `run.costUsd` is still below it.

**`costUsd` is not the whole bill while `unknownCostAttempts` is above zero.** Codex reports no
cost, so every Codex call is unknown, and so are a call that is still running and one that ended
without a report. quiet-choir has no price list and does not guess. Limit Codex work by attempts,
rounds or tokens.

Stop a workflow before an expensive stage:

```ts
const { run } = await ctx.budget('before-deep-review');
if (run.costUsd === null || run.costUsd > 5 || run.unknownCostAttempts > 0)
  return { status: 'skipped', reason: 'spend is over 5 dollars or not fully known' };
```

Give one loop its own allocation, and continue after it. A round limit always goes with it:

```ts
await ctx.scope('polish', async () => {
  for (let round = 0; round < maxRounds; round++) {
    const review = await ctx.roster.Critic.value(ctx.id('review', round), { prompt, schema });
    if (review.approved) return;
    const { scope } = await ctx.budget(ctx.id('budget', round));
    if ((scope.costUsd ?? 0) >= 2 || scope.agentAttempts >= 12) return;
    await ctx.roster.Writer.value(ctx.id('revise', round), { prompt: revise(review) });
  }
});
```

- A reading is taken after the calls you awaited were saved. Calls that still run can add to it, so
  it is a check between calls and not a ceiling. The run caps below remain the operator's control.
- A raised cap does not change a saved reading. Only a reading under a new ID sees the new cap.
- A fork that reuses the step gets the source run's numbers. Its own spend and caps start fresh, so
  a new reading in the fork does not include the reused steps.
- A rehearsal reports no usage: `costUsd` is null and every attempt is unknown. The loop then ends
  at its round limit. To rehearse the other exit, give the fixture rules a `usage`.
- An inline child whose full ID is over 96 characters records under a short ID of its own, and the
  scope around it still counts it. After a resume it does so once the workflow has reached that
  child again, so read the budget after the child in the code.

## Stop new attempts after a threshold

```sh
quiet-choir workflow execute review.workflow.ts --run-id review \
  --max-run-cost-usd 5 --max-run-agent-attempts 30 --max-window-utilization 0.9
quiet-choir workflow resume review --max-run-cost-usd 10 --max-run-agent-attempts 60
```

Embedded runs use `RunOptions.maxRunCostUsd`, `maxRunAgentAttempts` and `maxWindowUtilization` (the
[subscription-window gate](#gate-new-attempts-on-the-windows)). All three default to unlimited. A
fourth limit, [the sessions of one step](#limit-the-sessions-of-one-step), is on by default. All of
them are saved as `runBudget` and stay outside identity. Omission on resume or tick retains the
saved cap; `--max-run-cost-usd off` / `--max-run-agent-attempts off` /
`--max-window-utilization off` (embedded null) clears one cap. `execute --policy-reset` clears the
three and restores the default of the fourth, along with other sticky rules. Zero allows
replay/local work but no new agent attempts (for the window gate: none while any live window is
reported). A fork starts with its own caps and excludes reused source spend.

Admission compares recorded reported cost and cumulative admitted attempts before adding an attempt.
With any cap enabled, the runtime reserves a limiter slot before the durable attempt setup,
including any metadata, transcript or worktree preparation. It releases the slot immediately after
the harness settles, before response validation and outcome saves. Reserving admission before setup
prevents queued requests from slipping past a newly reached threshold. Without run caps, the prior
invocation-only admission behavior remains unchanged. Queueing alone creates no budgeted attempt;
cancelling a queued first attempt leaves no record, and cancelling a queued retry marks the step
cancelled while keeping its failed attempts. An admitted preparation failure does count as an
attempt even if it never reaches native inference. A budgeted attempt still times from the admission
request, so its `durationMs` and `startedAt` cover any queue wait the same as an unbudgeted attempt.

A refusal creates no step/attempt record and saves a run-level `budgetStop`. It cancels queued
admissions, lets all admitted agent attempts finish, then rejects with `RunBudgetExceededError`. The
stop latches for that execution: catches, settled effects and settled maps cannot turn it into
successful completion. The cost and attempt caps fail the run rather than suspending it; the window
gate suspends it until the window resets when the reset is known. Resume with a higher cap replays
completed effects and continues; it does not reset cumulative spend or attempts. A failed run's
saved `recoveryHint` names the flag of the cap that stopped it.

This is an after-completion gate, not a hard billing ceiling, and in-flight calls can overshoot. A
session that ended without a reported cost, such as one that hit its time limit, counts as its own
`maxBudgetUsd`, because the most expensive failures report nothing. An attempt in which no agent ran
adds nothing, also when a fixture or a dry run answered it. The refusal and
`budgetStop.assumedCostUsd` say how much of the total is assumed, and the reports keep calling such
a cost unknown. Codex has neither a cost nor a `maxBudgetUsd`, so its sessions add nothing. A run
with a cost cap warns about that when it starts, if its roster has a Codex role, or else at the
first Codex call. Pair the cost gate with the attempt cap and concurrency limits. Per-call Claude
limits help bound ordinary overshoot, but are also native estimates rather than transaction limits.
Every attempt still needs ordinary timeout/cancellation handling, including custom harnesses which
must settle on abort.

## Limit the sessions of one step

An agent step gets at most 3 sessions with an unchanged definition, over the whole life of the run.
A session is one attempt in which an agent ran, also when it
[goes on with the one before it](harness-controls.md#go-on-with-the-last-session). Retries, resumes,
ticks and crashes count together. When a step has no session left, the run fails before the step
starts another one:

```text
Step plan has had 3 sessions ($22.50): schema, schema, schema. Not starting another. Change the prompt or schema of plan (a changed refinement alone starts no new count), or pass --max-step-agent-attempts 4.
```

`--max-step-agent-attempts N` on `execute`, `start` and `resume` (embedded
`RunOptions.maxStepAgentAttempts`) sets the limit, and `off` (null) removes it. It is saved with the
run like the other caps, so later resumes and ticks keep it. It is a run-budget stop like them: a
`catch`, `onError: 'return'` or a settled map cannot hide it, running agents finish first, calls
that still wait for an agent slot do not start, and tick leaves the failed run alone.

**What starts a new count:** a changed prompt, schema, model or effort, or a higher value of the
limit that ended the last session, such as `maxTurns` after a `turn-limit` failure. A new run or a
fork starts at zero. A Zod refinement is in no JSON Schema, so changing only a refinement starts no
new count.

**What does not count:**

- An attempt in which no agent ran: the program did not start, its checkout could not be prepared,
  or the attempt still waited for its turn when it was stopped or the runner died.
- A rate limit, an overload, a lost connection or a refused login before the agent did any work, so
  before any reported cost. Codex reports none, so there it is before the first finished item
  (`diagnostics.finishedItems`).
- A session that ended because another step failed, or because the run was cancelled with
  `workflow cancel` or by the embedding application.

Everything else counts. That includes a rate limit in the middle of a session, a session that Ctrl-C
stopped, and one whose runner died. The deadline of `workflow tick` stops no session: a running one
finishes and counts as it ends, and one that still waited does not start. Each attempt records what
stopped it from outside in `attemptHistory[].endedBy`: `no-session`, `interruption`, `cancellation`
or `other-failure`. A new attempt has `no-session` until its agent starts.

**`retry.maxAttempts` above the limit wins**, because the author asked for it. After such a call has
used all its attempts, the first plain resume is refused.

**Two equal failures in a row stop a step earlier.** The third session does not start, whether a
retry, a resume or tick would start it. A retry then ends with the step's own failure, which
`onError: 'return'` saves; a later launch of the step is refused:

```text
Step plan failed twice in the same way (items.*.id: should be numbered). 2 sessions, $9.40. Change the prompt or schema of plan, or pass --max-step-agent-attempts 4.
```

Two `schema` failures are equal when the same rules are broken at the same places, whatever the list
positions and numbers are. A `no-report` equals another `no-report`, and a `declined` another
`declined`, because an agent words those differently each time. Other failures are equal when their
kind and message are, without numbers, IDs and paths. Rate limits, overloads, lost connections,
refused logins and stopped sessions are passed over. So is a time or turn limit in a session that
went on with another, because it may have made progress. This rule is off while the limit is above 3
or `off`, because that asks for more sessions than a step normally gets.

Only sessions since the last accepted code change can be equal, because that change may have fixed
the rule that failed. So after you correct a refinement, a resume with `--accept-code-change` starts
the third session. The sessions from before the change still count toward the limit of 3, so a loop
of edits and resumes ends there. An embedding application that passes neither `source` nor
`fingerprint` has no such change to accept: only a change that starts a new count, or a higher
limit, helps there.

After a failure that does not pass by itself, `recoveryHint` and `next` say what to change or fix
first ([next commands](cli-contract.md#next-commands)). After a turn or dollar limit a plain resume
is enough when it can go on with the session, because the limit starts again. When the step has no
session left, they give the flag too, also for a run that was interrupted and only suspended. If the
cause is outside the workflow, such as an expired login, the run cannot see that you fixed it, so
then only the flag admits another session.

A resume that finishes a step with a
[saved report](harness-controls.md#what-a-resume-does-with-a-saved-report) starts no session, so it
is never refused, whatever limit or cap was reached.

A workflow that catches the failure and goes on makes the call again at every resume, so it reaches
the limit too. `onError: 'return'` saves the failure instead.

## Subscription rate-limit windows

Run caps measure USD and attempts, but a subscription (OAuth) login is limited by its 5-hour and
7-day usage windows. Claude Code emits a `rate_limit_event` in its stream with the window status,
reset time and per-window utilization. quiet-choir records the latest valid event of each attempt as
`attemptHistory[].diagnostics.rateLimit`, so no checkpoint schema changes:

```json
{
  "status": "allowed_warning",
  "type": "seven_day",
  "resetsAt": 1791360000,
  "windows": {
    "five_hour": { "utilization": 0.01, "resetsAt": 1791014400 },
    "seven_day": { "utilization": 0.84, "resetsAt": 1791360000 }
  }
}
```

`type` is the native `rateLimitType` and `windows` is `unifiedWindows`. `utilization` is the
fraction of the window used. Every `resetsAt` is Unix epoch seconds exactly as Claude reported it
(Claude 2.1.285 reported no per-window reset, so a window's `resetsAt` is optional); only the text
views convert it to an ISO time. Other native fields differ between CLI versions and are not stored.
Strings are cut to 64 characters with control characters replaced, at most 8 windows are kept, and a
number that is not finite and non-negative becomes null (a window without a valid `utilization` is
dropped). With several events in one call the latest valid one replaces the earlier one. A
structurally malformed event (no `rate_limit_info` object, or nothing usable in it) is ignored: it
keeps any earlier report and never fails or changes an otherwise valid call. A stream line that is
not JSON still fails the attempt as a protocol error, as for every native event.

`agent.finished` carries `diagnostics.rateLimit`, and the CLI's `--progress` line for it ends with
` rate-limit: 5h window 1%, 7d 84%`; the live progress line for the event itself reads
`Claude: rate limit allowed_warning`. `workflow inspect --json --summary` adds an optional
`rateLimits` map keyed by harness. Each entry (`stepId`, `attempt`, `finishedAt`, `status`, `type`,
`resetsAt`, `windows`) comes from the attempt that settled last and carries a valid report. A failed
attempt counts, because a `rejected` status on a 429 is the most useful report. Fork-reused steps
are excluded, as for usage. The key is absent when no attempt reported windows, so a run without
events serializes as before. Text inspect (and `--watch`) prints one line per harness after the
usage lines:

```text
  Rate windows claude: 5h window 1%, 7d 84% (allowed_warning; seven_day resets 2026-10-07T08:00:00.000Z)
```

Windows other than `five_hour` (`5h`) and `seven_day` (`7d`) print under their own names after those
two.

Only the built-in Claude adapter reports windows. Codex attempts carry no `rateLimit`, and a custom
adapter that writes the same shape into its diagnostics is displayed (and gated) too. Window
percentages are the CLI's report at the end of that call, not a reservation.

A call that hits a used-up window fails with the kind `rate-limit`, from Claude and from Codex. A
throwing call then fails the run, and `workflow resume` makes it again once the window is open. A
call or map with `onError: 'return'` saves the failure for good, unless it sets
`throwOn: ['rate-limit', 'overloaded', 'network', 'authentication']`
([ADR 0007](decisions/0007-durable-failure-outcomes.md#amendment-failures-that-must-not-be-saved-799)).
With the gate below, the run waits for the window instead.

### Gate new attempts on the windows

`--max-window-utilization <0..1|off>` (embedded `RunOptions.maxWindowUtilization`) is a third sticky
run cap. Before a new agent attempt, admission reads the latest report of the admitting harness (the
entry `rateLimits` shows for it) and refuses the attempt when a live window reports a utilization at
or above the cap. The evaluation rules:

- A window's reset is its own `resetsAt`, or the event's `resetsAt` when the event's `type` names
  that window.
- A window whose known reset is at or before now (the runtime clock) has expired and is ignored, so
  an old report never blocks after its window resets. A window with an unknown reset never expires.
- The check is per harness: Codex, which reports no windows, is never refused by Claude's windows,
  and a run with no report at all (including its first call) is never refused. `status` is not
  consulted.
- Once any admission is refused, the stop latches for every harness, as for the other caps: queued
  admissions are cancelled, admitted attempts finish, and the refused step gets no record.

An attempt that itself fails with `rate-limit` and reports a window at or above the cap closes the
gate at once, when the window's reset is known: the run waits for the reset and then makes the call
again. The failure is neither saved by `onError: 'return'` nor thrown to the workflow. The step
counts such a session if the agent did any work, so after three of them the run fails instead of
waiting again.

When every exceeded window has a known reset, the run then ends `suspended` instead of failing, with
`nextWakeAt` at the latest such reset (`resetsAt * 1000`), or at an earlier wait deadline the run
also has. The CLI exits 75 and its suspended document carries `nextWakeAt`; the `run.suspended`
notification and `--events` line read
`Run suspended until 2026-10-07T08:00:00.000Z: claude seven_day window at 84% reached --max-window-utilization 0.5.`
`workflow tick` resumes the run once that time has passed; the expired report no longer blocks and
the refused step runs. A `resume` before then refuses again before any attempt and suspends with the
same wake. The run suspends only when the stop is all that ended it: an unrelated failure alongside
it, such as a sibling mapper that throws while the gate refuses another, still fails the run. The
gate suspends even under `--wait-mode block`, which governs workflow waits only. If an exceeded
window has no known reset (Claude 2.1.285 reported none per window), the run fails with
`RunBudgetExceededError` like the other caps; resume with a higher value or `off`. The saved
`budgetStop` names the metric `maxWindowUtilization`, the `harness`, the `window`, its `resetsAt`
(null when unknown) and the `observed` utilization, which may exceed 1. `inspect` shows it as the
optional `budgetStop` summary key and a `Budget stop:` line. See
[ADR 0053](decisions/0053-window-utilization-gate-suspends-until-reset.md).
