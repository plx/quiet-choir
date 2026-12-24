# 0071: Take typed answers through a report tool that checks them in the session

- Status: accepted, 24 December 2026
- Issues: #24 (stays open until the tool is the default) and #757 (closed by this record)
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
done. `answerBy: 'native'` keeps the program's own structured output. The default is `'native'`
until a paid test has shown that real agents use the tool. There is no fallback from one to the
other, because a fallback would hide a tool that does not work. The option is a per-call key and
policy: it is not part of a step's identity, and a finished step replays whatever it says.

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
  crash between an accepted report and the end of the step still repeats the step, and no attempt
  continues an earlier session. The record already keeps what a resume needs:
  `report.accepted.value` while the step is unfinished, the refused report as the attempt's
  `response`, and the raw files.
- Not decided here either: whether a result also gives the agent's last message, as #24 asks. After
  an accepted report that message is only in the transcript, because `AgentResult` has no field for
  it.
- `answerBy: 'native'` has one use left once the tool is the default: many short Codex calls with a
  simple schema, where the extra request counts.
