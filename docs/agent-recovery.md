# How agent work recovers

An agent step can fail in many ways, and most of them should not cost the work a second time. This
page has the words, what recovers from which failure, and what each program can do. The details are
in [harness controls](harness-controls.md#go-on-with-the-last-session),
[worktrees](worktrees.md#when-a-session-goes-on-in-its-checkout) and
[usage and budgets](usage-and-budgets.md#limit-the-sessions-of-one-step).

## The words

| Word                      | Meaning                                                                                                                                                              | Starts an agent          |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------ |
| Session                   | One conversation of Claude Code or Codex with its model. This is what costs money                                                                                    |                          |
| Attempt                   | The record of one try of a step, in `attemptHistory`. It has a session of its own, or goes on with an earlier one                                                    | yes                      |
| Workflow replay           | A resume runs the body of the workflow again. Completed steps return their saved results. Replay never looks inside a step                                           | no                       |
| Correction in the session | The answer breaks a rule of the schema, and the agent hears so while its session still runs ([the report tool](harness-controls.md#answers-through-the-report-tool)) | no, the same one goes on |
| Saved report              | An answer that outlived its session. A resume finishes the step with it                                                                                              | no                       |
| Continued session         | The next attempt goes on with the conversation, and in the same checkout. It is told why the session ended and which rules its answer broke                          | yes, for what is missing |
| New session               | The next attempt starts from the prompt, and in a clean checkout if the call has a `worktree`                                                                        | yes, for the whole task  |

The runtime takes the cheapest that is possible: a saved report, then the last session, then a new
one. `continues`, `newSession` and the step's `warnings` in the record say what happened. A workflow
sets this only to forbid it, with `retry: { maxAttempts, session: 'fresh' }` or
`transcripts: 'off'`.

## What recovers from which failure

`retry` acts within one execution. A resume is your decision, or that of `workflow tick` for a run
that waits. A resume always gives an unfinished step one more attempt, if it has a session left.

| What happened                                                               | How the record shows it                                    | `retry`                                     | The next attempt                                                                                              |
| --------------------------------------------------------------------------- | ---------------------------------------------------------- | ------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| A report breaks the schema                                                  | `report.rejected`                                          | not needed: the agent corrects it at once   | Only after too many refusals, as below                                                                        |
| The session ended with a wrong answer, or without one                       | kind `schema` or `no-report`, with the answer              | only if `on` names the kind                 | Goes on, and hears the broken rules. No agent starts if the schema accepts the last report now                |
| The agent declined                                                          | kind `declined`, with its reason                           | never                                       | Goes on after a resume, and is asked to try once more                                                         |
| The time limit, or no output for too long                                   | kind `timeout` or `idle-timeout`                           | yes                                         | Goes on                                                                                                       |
| The program crashed, or lost its connection                                 | kind `process`, `protocol`, `network` or `unknown`         | yes                                         | Goes on                                                                                                       |
| The turn, dollar or output limit                                            | kind `turn-limit`, `budget-limit`, `output-limit`          | only if `on` names the kind                 | Goes on after a resume, with a new limit. Nothing spends more by itself                                       |
| The provider is overloaded, or the usage window is spent                    | kind `overloaded` or `rate-limit`                          | yes; a known reset suspends the run         | Goes on                                                                                                       |
| The login expired                                                           | kind `authentication`                                      | no                                          | Sign in and resume. Goes on, also if the attempt never got to its session                                     |
| The provider or the program refused the conversation, or it became too long | kind `invalid-request`                                     | no                                          | New session. If the prompt itself was refused, change the step                                                |
| Ctrl-C, a signal, or another step failed                                    | `endedBy`; the run is `suspended`, `failed` or `cancelled` | no                                          | Goes on after a resume. Tick goes on with a `suspended` run only                                              |
| quiet-choir died while the agent worked                                     | the attempt has no end, or status `interrupted`            | no                                          | A resume or tick refuses while the program lives (`run.orphans`; `--kill-orphans` stops it), and then goes on |
| quiet-choir died, or could not write, after it had accepted the report      | `report.accepted` with its value                           | no                                          | No agent starts: the report finishes the step, with the files of its checkout                                 |
| The answer was right, but its files could not be captured                   | the kind of that error; the report is `spent`              | yes, but `permission` only if `on` names it | Goes on, and gets the error. After `access: 'read'` was broken: a new session in a clean checkout             |
| A setting is wrong, or a hook failed                                        | kind `configuration`; `endedBy: 'no-session'`              | never                                       | Correct the cause and resume. No session was used, and an earlier one is not lost                             |
| The program could not start                                                 | `endedBy: 'no-session'`                                    | yes                                         | The same                                                                                                      |
| The step failed twice in the same way, or has had three sessions            | `budgetStop`                                               | no                                          | None until you change the step or pass `--max-step-agent-attempts`                                            |

A new session starts, although there was one before, when it could not help or cannot be found: the
prompt or the program changed, the conversation or the checkout is gone, or the old program may
still run. [The whole list](harness-controls.md#when-an-attempt-starts-again). A
[review](code-review.md) and a step in a fork always start a new session.

### Four examples

- **A long session whose last answer is wrong.** The agent hears of it when it reports, and it costs
  one more request. (With `answerBy: 'native'` it costs another attempt.) If the rule itself was
  wrong, loosen the schema and resume with `--accept-code-change`: the saved report finishes the
  step for free.
- **A checkout with half of the work.** With a `worktree`, the edits stay with their session. Either
  the next attempt goes on in that checkout, or it gets a clean one. In an ordinary directory the
  edits stay as well, but a new session is not told of them. For such a call, write into the prompt
  that an earlier attempt may have done a part, as the
  [execute-epic-ticket](../packages/execute-epic-ticket.quiet-choir/README.md) package does.
- **quiet-choir is gone, and nobody knows about the agent.** The process record says which program
  it was. While it lives, a resume refuses. Afterwards a report that had been accepted counts, and
  otherwise the session goes on.
- **A session that is gone, or that is of no use.** When the conversation was deleted, the next
  attempt starts a new session by itself. When the session follows a bad idea, going on would repeat
  the idea: change the prompt, which always starts a new session, or set `session: 'fresh'` in the
  call's `retry`.

## What is saved while the agent works

The runtime saves each of these before it matters, so that it survives a crash at any point:

- before the program starts: the attempt with its limits, the place of its conversation, its
  checkout and the commit that this started from, and for Claude Code the session ID;
- as soon as it is known: the process, and the session ID that the program names;
- while it runs: the raw output (the [transcript](agent-streaming.md)), and every report with its
  verdict, before the agent hears the verdict;
- at its end: usage, diagnostics, the last answer and the broken rules, or the result.

`workflow inspect RUN` names the steps with a saved report (`savedReports`) and those whose session
can go on (`keptSessions`).

## What each program can do

Seen with Claude Code 2.1.283 and 2.1.358 and Codex 0.157.1 and 0.180.0. Only the 30 days, and what
the model server does with a schema, are from the documentation.

|                                    | Claude Code                                              | Codex                                                    |
| ---------------------------------- | -------------------------------------------------------- | -------------------------------------------------------- |
| Session ID                         | Chosen by the runtime before the start                   | Named in the first line of output                        |
| Goes on after it was killed        | Yes, as a copy under a new ID                            | Yes, under the same ID                                   |
| Opens it from another directory    | Yes                                                      | Yes, but works on in the old one                         |
| Two programs on one conversation   | Not prevented, so quiet-choir prevents it                | The second is refused, if both have the same home folder |
| Conversation on disk               | `~/.claude/projects/`; deleted by itself after 30 days   | `~/.codex/sessions/`; no known end                       |
| Checks its own structured output   | Against the JSON Schema, with a few tries in the session | The model server shapes the last message                 |
| The report tool                    | Ends right after an accepted report                      | Needs one more request for each report                   |
| Usage of a session that was killed | Unknown                                                  | Known up to its last request                             |
| Cost in dollars                    | Reported, as an estimate                                 | Not reported                                             |
| Its own limits                     | Turns and dollars                                        | None; use a time limit                                   |

Another harness takes part when its definition declares `sessionResume: true`
([adapters](harness-controls.md#other-harnesses)). Without it each attempt starts a new session.

## What limits all this

- **Sessions, not only attempts, are limited:** three for each step with an unchanged definition,
  over retries, resumes, ticks and crashes alike. The caps of the run (`--max-run-cost-usd`,
  `--max-run-agent-attempts`) count every attempt too, and a resume does not reset them.
- **Turn, dollar and time limits start again** with each attempt.
- **Each attempt records only what it used itself.** An unknown number stays unknown, and a cap
  counts it as the largest that the call allowed, where it knows one.

## What is not promised

- An effect can happen twice. A killed program can lose the last moments of its conversation, and
  then repeats its last command. Pushes, comments and other things outside the checkout are not
  undone.
- Nothing resets an ordinary directory, or protects it from your own edits between two attempts.
- A session that goes on is not proof that the agent goes on well. The message asks it to check what
  is done.
- When quiet-choir has died, it does not take up a program that still runs. Wait for its end, or
  stop it. A report that the agent hands in meanwhile is not used, and the next attempt asks for it
  again.

The reasons are in ADR [0007](decisions/0007-durable-failure-outcomes.md) (failures and retries),
[0022](decisions/0022-runtime-owned-worktree-isolation.md) (checkouts),
[0025](decisions/0025-attempt-usage-and-run-budgets.md) (limits),
[0071](decisions/0071-answer-through-a-report-tool.md) (reports) and
[0074](decisions/0074-continue-the-last-session.md) (sessions that go on, with the alternatives).
