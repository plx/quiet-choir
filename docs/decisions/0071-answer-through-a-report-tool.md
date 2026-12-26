# 0071: Take typed answers through a report tool that checks them in the session

- Status: accepted, 24 December 2026
- Issues: #24 (closed by the last amendment) and #757 (closed by this record)
- Amended by #23 on 2026-12-24: a resume uses saved reports (see the
  [amendment](#amendment-a-resume-uses-saved-reports-23))
- Amended by #23 on 2026-12-24: the next attempt goes on with the session
  ([ADR 0074](0074-continue-the-last-session.md))
- Amended by #24 on 2026-12-26: the tool is the default, and what it leaves out (see the
  [amendment](#amendment-the-tool-is-the-default-24))
- Amends: [0005](0005-step-identity-and-policy.md) (one more policy option),
  [0007](0007-durable-failure-outcomes.md) (two error kinds), [0016](0016-workflow-rehearsal.md)
  (fixtures of reports), [0024](0024-stream-attempt-evidence.md) (what an attempt keeps),
  [0043](0043-checked-harness-kit-declarations-and-adapter-helpers.md) (`structuredOutput: 'tool'`)
  and [0063](0063-bound-agents-and-typed-rosters.md) (one more per-call-only key)

## Context

A typed agent call used the program's own structured output. That checks an answer against the JSON
Schema, which has no refinements. A broken refinement was found only after the session had ended,
and the only way on was a new session that did not know what was wrong (#757). A long session whose
last answer was wrong was paid for twice, or three times.

Both programs can start an MCP server and offer its tools to the agent, also in the restricted
configuration. Both run a Stop hook when the agent wants to end its turn, and both let that hook
call a tool of the server. A hook alone cannot oblige an agent: Claude Code ignores it after eight
blocks in a row and ends as a success, and Codex never ignores it, so a hook that always blocks runs
up requests without end.

## Decision

**A call may ask for its answer as a report.** `answerBy: 'report'` offers the agent two tools:
`report({ result })` hands in the answer, and `decline({ reason })` says that the task cannot be
done. `answerBy: 'native'` keeps the program's own structured output. The default was `'native'`
until a paid test had shown that real agents use the tool, and is `'report'` since
([amendment](#amendment-the-tool-is-the-default-24)). There is no fallback from one to the other,
because a fallback would hide a tool that does not work. The option is a per-call key and policy: it
is not part of a step's identity, and a finished step replays whatever it says.

**The runtime judges.** `ReportGate` checks an answer with the original Zod schema, refinements
included. The schema never leaves the process. It must still convert to JSON Schema, which is what
the agent reads, and check without a promise. A refused report comes back as a failed tool call with
one `path: message` line per broken rule, at most 20 lines of 300 characters, and the agent corrects
the answer in the same session. This replaces the retry feedback that #757 asked for, so `retry` has
no `feedback` option.

**They talk through files.** Each attempt has a private directory, `report` in the attempt's
artifacts. The server writes each call there before anybody judged it, and the adapter looks there
ten times a second, asks the runtime, and writes the verdict back. A dead runtime then needs no
second mechanism, and there is no socket, no secret and no limit on a path's length. The cost is
about a tenth of a second per report. The server is a program of its own, `report-helper`, that
knows no schema.

**A verdict is saved before the agent hears it.** The order is: the server saves the raw report, the
runtime checks it, saves the verdict in the run record, and only then answers. So the agent never
reads "Accepted" for something that can be lost. When nobody answers for 30 seconds, the server says
that the report is saved and that the agent can end its turn.

**The limits are ours.** A session gets five refused reports, or three in a row for the same rules
at the same places. The Stop hook reminds at most three times in a row. After a final verdict
(accepted, declined, or a limit) the program has 60 seconds to end; then the runtime aborts
`invocation.signal`. The first final verdict stands.

**How the program ends does not matter after a final verdict.** An answer that was accepted counts
when the program hangs, is stopped, or ends with an error, and the error becomes a warning of the
step. An accepted answer also completes the step when the run was cancelled meanwhile, as any valid
result does (0008).

**An unknown number of refused tools is not none.** `onPermissionDenied: 'fail'` still fails an
attempt whose agent had a tool refused. Claude Code gives that number only in its last event, and
Codex never does, so a program that was killed or crashed has not said it. With this policy an
accepted answer of such a program does not count: the program's own error is the outcome, and a
warning of the step says why. The attempt keeps the report. A resume that will use saved reports has
to keep this rule.

**A session without an accepted report fails.** The kind is `no-report`, with the last message as
evidence, or `schema` when the last report was refused. A refusal to answer is kind `declined`, with
the agent's reason as the message, and `retry` never repeats it. An agent that could not get the
tool is a `ConfigurationError`, because the agent is not to blame: Claude Code lists its tools in
its first event, and the adapter stops the session when the tool is not there; Codex ends by itself,
because the server is marked as required.

**Only the main agent may report.** Subagents see the tool too, and without a check a subagent's
report counted as the answer of the step on both programs. Codex sends the calling thread with each
call. Claude Code sends the ID of the call, and the event that it printed for that ID says who made
it. When neither says anything, the call is the main agent's, unless a subagent has worked in the
session.

**Other adapters take part through `invocation.report`.** An adapter that declares
`structuredOutput: 'tool'` gets this port for every call with a schema. `serveReport` in the harness
kit connects a program that speaks MCP; any other adapter calls `submit` itself. The conformance
suite has five scenarios for it.

**What each program needs** is in `src/harnesses/report-args.ts`, and `npm run test:contract:report`
checks it against the installed programs and a scripted local model. The parts that can change with
a new version of a program are:

- Codex shortens the input schema of a tool above 5,000 bytes and drops some of its rules at any
  size, so the whole JSON Schema is in the description. Claude Code shortens descriptions instead.
- Codex leaves out a tool whose schema has a tuple as JSON Schema draft 7 writes it, and says
  nothing. A tuple is therefore written with `prefixItems`, and with `items` for a program that does
  not read that key.
- Codex skips a hook that it does not trust, and says nothing. It is given the checksum of our hook.
  The flag that switches the check off would also run hooks of a repository that nobody reviewed.
- Both programs can hide a tool behind a tool search, and both run a tool without asking only when
  it is marked `readOnlyHint` or allowed by name.
- Claude Code ends right after an accepted report, through a hook after the tool call. Codex cannot,
  so every report costs it one more request.

## Consequences

- A broken refinement costs one more request instead of another session.
- A role that denies the tool, with a rule such as `mcp__*`, or a server of the same name, is
  refused when the call is planned, so a dry run shows it too.
- `disableAllHooks` in the user's or the call's settings also switches the reminder and the early
  end off. We do not switch it back on, because that would start the user's own hooks as well. The
  rule and the check for subagents need no hook.
- The raw reports of a failed attempt stay in the run's directory until the run is removed. Those of
  an attempt with an accepted answer are deleted.
- Not decided here, and to come under #23 and #24: a resume does not use a saved report yet, so a
  crash between an accepted report and the end of the step still repeats the step (decided since, in
  the amendment below), and no attempt continues an earlier session (decided since, in
  [ADR 0074](0074-continue-the-last-session.md)). The record already keeps what a resume needs:
  `report.accepted.value` while the step is unfinished, the refused report as the attempt's
  `response`, and the raw files.
- Not decided here either: whether a result also gives the agent's last message, as #24 asks. After
  an accepted report that message is only in the transcript, because `AgentResult` has no field for
  it. (Decided since: it does not, see the [amendment](#amendment-the-tool-is-the-default-24).)
- `answerBy: 'native'` has one use left once the tool is the default: many short Codex calls with a
  simple schema, where the extra request counts.

## Amendment: a resume uses saved reports (#23)

2026-12-24. Two expensive failures were left. The engine could die after "Accepted" and before the
step was saved, and a rule could be too strict for work that was fine. Both paid for a second
session, although the answer was on disk.

**The rule.** A resume finishes an unfinished agent step with the last report of its last session,
without an agent, when that report was accepted, or when the current schema accepts a report that
was refused. The value is always parsed by the current schema. `saved-report.ts` is the only place
that knows when a report counts, and `inspect`, `check-resume`, the hint and `next` ask it too. The
last session need not be the last attempt: one that failed before its session, such as while the
program was missing, says nothing about the answer.

**Only the schema may have changed.** The identity components of the attempt must be those of the
call, except `schema`, and so must the requested model and effort, as for the count of sessions
(0025). A refinement is in no JSON Schema and so in no identity. Loosening one changes only the
workflow's source, and the step looks unchanged. A refused report is therefore checked at every
resume, and not only after a redefinition. The check costs nothing.

**The old attempt is completed.** An attempt is our record of one session, and no session starts. So
no attempt is added: the one that handed the report in becomes `completed`, with its own times and
usage, and its error moves to a step warning. Its cost counts once, and stays unknown when a crash
hid it. Session limits, cost caps and the usage window (0025, 0053) do not apply. It moves behind
any later attempt that started no session, because every reader takes the last attempt for the one
that says how the step ended.

**A report is spent once.** An attempt that fails after its report was accepted has failed for good,
in its own session or in a resume that uses the report: its files could not be captured, or a tool
was refused under `onPermissionDenied: 'fail'`. The answer stays in the record as evidence, marked
as `spent` (record schema revision 37), and the next resume starts a session. Otherwise a report
whose capture always fails would stop every resume. Two ends do not spend it, because they say
nothing about the answer: a cancellation, and a transcript or record that quiet-choir could not
write.

**The files count with the report.** A call with a `worktree` is captured from the checkout that the
session left, with the same rules as after a normal end (0022). It must be on disk, and no other
effect may have used it since. For a handle the resume takes the lock before anything else in the
step waits, because another step on the handle would reset the checkout. Two facts about a checkout
were only in memory: what its preparation had put there, and the tree that a read-only call must
leave. They are now in the ledger for a call that reports, until its files are captured
(`preparedPaths` and `readTree`, record schema revision 37). A read-only call from an older record
has no `readTree`, so its report is not used: its check must not be skipped.

**The refused report is saved with its verdict,** as the attempt's `response`, and stays there
however the session ends. Before, a session that ended at a limit kept its last message instead. No
new field holds it. A report over 256 KiB is cut like any other response and cannot be used.

**What is not used.**

- An accepted report under `onPermissionDenied: 'fail'`, unless the program had said that it refused
  no tool. That is the rule above, and a crash never tells the number.
- A report before a `decline` of the same session. The refusal was the agent's last word.
- A report that nobody judged. When the engine is gone, the server still saves a report. On Claude
  Code only the printed events say whether a subagent made it, and nobody read them. Codex names the
  calling agent in the call, but it stops when nobody reads its output, so it hardly ever gets to
  report then. The next attempt goes on with the session and asks for the report again
  ([ADR 0074](0074-continue-the-last-session.md)), so the server does not promise the agent a later
  check.
- A report in a source run, by a fork. A fork copies finished steps. The checkout and the session
  belong to the source run, which can still be resumed.
- A report of a failure that `onError: 'return'` saved. That is an outcome that the workflow has
  seen (0007).

When an accepted report is not used, a run warning says why, because the operator has been told that
it would be. A resume that finds only a refused report that still does not pass says nothing.

## Amendment: the tool is the default (#24)

2026-12-26. The default waited for a test with real models. The bar was set before it: at least 9 of
10 calls accepted, and then the tool becomes the default.

**The result.** The maintainer ran `npm run experiment:report` with Claude Code 2.1.355 and Codex
0.179.0, five calls each. The schema has a rule that neither the prompt nor the JSON Schema names,
so the first report has to fail. All 10 calls were accepted, each after exactly one refusal, which
the agent corrected in the same session.

|             | Accepted | Refused reports | Time of a call | Cost or tokens of a call         |
| ----------- | -------- | --------------- | -------------- | -------------------------------- |
| Claude Code | 5 of 5   | 1 in each       | 10 to 12 s     | $0.037 to $0.067, $0.23 in all   |
| Codex       | 5 of 5   | 1 in each       | 20 to 26 s     | 36,648 to 61,390 tokens, no cost |

**The default.** A typed call of Claude Code or Codex reports when it does not say otherwise.
`answerBy: 'native'` stays, and is chosen per call, also for a call of a roster entry or a bound
agent. There is still no fallback. A review is not touched: it has its own answer (0072).

It is policy, as before. No step identity and no fingerprint changes, and a finished step replays.
An unfinished step whose last session answered natively goes on with the tool, and the other way
round. Both programs were checked: the session has its old conversation and only the new way to
answer, and the message says whether its last report or its last answer broke the rules.

**Only for adapters that know the tool.** These are `CliHarness`, `ClaudeAdapter` and
`CodexAdapter`, and a fixture or a dry run in their place, so that a rehearsal takes the way of the
real run. An adapter of the operator in the place of Claude Code or Codex may know nothing of
`invocation.report`. Its agent would work, and the call would then fail with `no-report`. So it
keeps `'native'`, which is what the two harnesses declare, unless the call asks. The runtime tells
them apart by `kind`: `'cli'`, `'fixture'` and `'dry-run'` report. An adapter of the operator that
has one of these kinds therefore gets report calls. That is wanted for a wrapper around a built-in
adapter, which forwards the kind, and a fake that borrows one has to know the tool. Registered
harnesses do what they declare.

**What it costs beyond native output,** counted with a scripted model on Claude Code 2.1.283 and
2.1.358 and Codex 0.157.1 and 0.180.0: nothing on Claude Code, whose own structured output is a tool
call too, and one request for each report on Codex. `npm run test:contract:report` counts them.

| Requests to the model                | Native | Report |
| ------------------------------------ | ------ | ------ |
| Claude Code, an answer at once       | 1      | 1      |
| Claude Code, an answer after 3 steps | 4      | 4      |
| Codex, an answer at once             | 1      | 2      |
| Codex, an answer after 3 steps       | 4      | 5      |

**What cannot report is refused before a process starts.** For a rule, a server name or a hook that
is in the way, the message names `answerBy: 'native'` as the other way out. A schema that does not
convert to JSON Schema works in neither way, so its message does not. Every schema that converts is
offered: 52 shapes, and the 189 different schemas that the packages, the standard library, the
examples, the comparisons and their tests use, were listed to the four versions above. None was left
out, and the 189 reached the model whole. New is the refusal of an asynchronous refinement, for
native output too. Zod shows it only while it checks a value, so the runtime lets it check a made-up
one before the session starts. The value has the right types and nothing more, because Zod runs a
refinement also beside a broken pattern or length. One value does not reach every branch of a union,
so a few are still found only when the answer comes, and fail the attempt.

**The doctor offers the tool.** Its argv probe (0040) has the arguments of a typed call, and fails
when the program does not start the server of the tool.

**A result does not get the agent's last message.** Claude Code ends right after an accepted report
and has none. A field would be empty for one program and full for the other. Whoever wants prose for
a person asks for it in the schema, such as in a `summary` field. There it is checked and saved like
the rest of the answer. The transcript has the closing message of Codex.

**There is no third outcome `needs-input`.** #24 proposed `{ outcome: 'needs-input', question }`
beside the answer and the refusal. A workflow can say that in its own schema: a union of an answer
and a question, whose question it passes to `ctx.ask`. The step is complete and its work is saved
either way, the author decides what a question holds and who answers it, and the tool needs no
outcome that only some workflows could handle. The recipe is
[`agent-question`](../../examples/patterns/agent-question.workflow.ts).
