# 0074: Go on with the last session of an agent step

- Status: accepted, 24 December 2026
- Issue: #23
- Amends: [0002](0002-durable-external-workflows.md) and [0007](0007-durable-failure-outcomes.md)
  (retries and resumes used fresh sessions), [0005](0005-step-identity-and-policy.md) (one more
  retry policy), [0024](0024-stream-attempt-evidence.md) (native persistence was off),
  [0025](0025-attempt-usage-and-run-budgets.md) (the usage of a continued session, and equal
  failures), [0027](0027-typed-harness-registry-and-integration-helpers.md) and
  [0043](0043-checked-harness-kit-declarations-and-adapter-helpers.md) (the adapter contract),
  [0049](0049-guard-held-run-removal.md) (what rm deletes),
  [0071](0071-answer-through-a-report-tool.md) (a report that nobody judged),
  [0022](0022-runtime-owned-worktree-isolation.md) (every attempt had a clean checkout) and
  [0031](0031-private-codex-home-for-instruction-free-calls.md) (a link in the private home)

## Context

Every attempt started from the prompt. A session of two hours that hit its time limit just before
the end, or that a crash cut off, was paid for again from the start, and often failed at the same
place. A resume or a tick did the same.

Both programs can go on with a conversation that they kept on disk, also after SIGKILL. What they do
then was measured with the real programs and a scripted model on this machine, on Claude Code
2.1.283 and 2.1.358 and Codex 0.157.1 and 0.180.0:

- Both send the old conversation again unchanged, so the model's cache is of use. Tools, hooks, the
  JSON Schema of the answer and the sandbox are those of the new call.
- Claude Code lets two processes write to one conversation. Codex refuses the second.
- Both then report a running total of the whole conversation, also for a copy. Claude Code saves its
  total when a session ends, and not when it is killed with SIGKILL. Codex saves one after every
  request.
- Codex keeps each subagent's conversation in a file of its own, whose name does not say whose it
  is. Its files are readable by everybody. It also copies conversations into databases.
- A fresh database makes Codex read every conversation in its home first: 7 seconds for 3,000 of
  them, and more than a minute for 20,000. And when the user has switched its memories on, each kept
  session starts model calls that write them.

## Decision

**An attempt after the first goes on with the last session of its step.** That is the default, for a
retry, a resume and `workflow tick`. `retry: { maxAttempts: 1, session: 'fresh' }` starts from the
prompt each time. How many attempts there are does not change: `retry` decides, an explicit resume
adds one, and a spent turn or dollar limit is not retried. So a spent limit never leads to more
spending by itself.

**The agent gets a fixed message instead of the prompt.** It says why the session ended, that files
may have changed, and to do only what is missing. It names the real reason, because Codex writes
into a conversation that was cut off that the user interrupted it on purpose. It lists the rules
that the last answer breaks under the current schema, which is the feedback that #757 asked for.
When the answer was good and only the files of its checkout could not be captured, the message has
that error, so that the agent can correct them. The message is saved with the attempt (`continues`).
An author's prompt is never edited.

**Only when it can help.** The table is what the runtime asks about the last session;
[how agent work recovers](../agent-recovery.md) has the same from the outside, by kind of failure.
Otherwise the attempt starts from the prompt, and its record says why (`newSession`).

| The last session …                                         | What is known                             | The next attempt                                                    |
| ---------------------------------------------------------- | ----------------------------------------- | ------------------------------------------------------------------- |
| never started                                              | `endedBy: 'no-session'`                   | goes on with the session before it, or starts                       |
| met a time, turn, dollar or output limit                   | the kind                                  | goes on; turns and dollars after a resume, or if `retry.on` says so |
| ended with an answer that broke the schema, or without one | the kind, the answer, the broken rules    | goes on, and hears the rules                                        |
| declined                                                   | the reason                                | goes on after a resume; never after a retry                         |
| was stopped by a signal, a cancellation or another step    | `endedBy`                                 | goes on                                                             |
| was cut off when quiet-choir died                          | the attempt is `interrupted`              | goes on, once the program is dead (`run.orphans`)                   |
| was refused (`invalid-request`), or could not be opened    | the kind                                  | starts again: the same conversation would be refused                |
| left an accepted report, or one that the schema now takes  | the report                                | none is needed ([0071](0071-answer-through-a-report-tool.md))       |
| belongs to a step that changed in more than its schema     | the identity components, model and effort | starts again                                                        |
| ran in another version of the program                      | `diagnostics.binary` and `cliVersion`     | starts again                                                        |
| left its conversation in another folder of the program     | the folders of both attempts              | starts again: the program looks only in the folder that it has now  |
| left no conversation, or it is gone                        | `conversation`, and the disk              | starts again                                                        |
| worked in a checkout where nothing can go on (0022)        | the cache entry, and the disk             | starts again in a clean one                                         |
| may still have a running program                           | the process record is not released        | starts again                                                        |

An attempt that left nothing of its own stands for the session that it was to continue, when that
conversation was not the cause. Something stopped it, the model provider was not ready or could not
be reached, the login had expired, or its program ended before it named a session, such as over its
own configuration. So a second interruption or a missing login loses nothing. The agent is told why
its own session ended, because it does not know of the attempts between. When the program says that
it cannot open the conversation, the attempt has kind `invalid-request`, and the next one starts
again. If a program fails there in words that quiet-choir does not know, every attempt fails in the
same way, the limit on sessions stops the step, and `session: 'fresh'` gets it going.

**A changed schema is no obstacle.** The message then has the new JSON Schema, because Claude Code
goes on showing the agent the old definition of the tool.

**Two programs never write to one conversation.** One writer owns the run. A resume refuses while a
program of the old one lives. Within one execution, a program that nobody has seen end keeps the
next attempt from its conversation. And Claude Code continues a copy under a new session ID
(`--fork-session --session-id`), which also gives each attempt an ID of its own.

**The files stay where the program puts them, and only while they are of use.** An attempt saves
where its conversation will be before its program starts: a folder and patterns with the session ID
(`conversation`). So the files are found after any crash, and by `workflow rm`, which loads no
adapter. They are deleted when the step completes or settles, when a new session starts, when the
run completes, and when the run is removed. Only files that name the session are touched: in their
file name, or as `session_id` in their first 4 KiB, which is how Codex marks the conversations of
its subagents. quiet-choir takes away what Codex lets other users read. Codex's databases go to a
temporary folder, which starts as a copy of the user's index of conversations, and its memories are
off in such a call.

`transcripts: 'off'` also forbids a kept conversation, because whoever sets it wants nothing on
disk.

**An attempt records its own usage.** The adapter takes the earlier total off. Newer versions of
Claude Code say what the session itself used (`model_usage_since_last_result`); for older ones the
total in the conversation is subtracted. So the oldest supported version stays 2.1.283. For a Codex
attempt that was stopped, the count is read from its conversation.

**A limit in a continued session is no equal failure.** Two equal failures in a row stop a step
(0025). A time or turn limit in a session that went on with another may hide progress, so it does
not count as one. The limit of three sessions still holds.

**The adapter contract** has `sessionFiles` and `sessionUsage` on the adapter, and `keepSession` and
`continueFrom` on the invocation, for a harness that declares `sessionResume: true`. The conformance
suite has the scenario `continue`.

## Not continued

A review (0072). It hands in nothing before its end, it takes minutes and not hours, and on Codex
its home folder is temporary.

## Alternatives

- **Opt-in.** The sessions that hurt most are those whose author did not think of it.
- **Only a repair turn after a broken schema.** It leaves out crashes and time limits, and the
  report tool already corrects an answer in the session.
- **Keep the conversations in the run's folder.** Neither program has a setting for that alone. A
  home folder of our own would lose the user's login and configuration, or copy them.
- **A program that changed only its version goes on.** Both programs read older conversations. But
  the running totals and the file format are not documented, and a wrong count is worse than one new
  session.
- **Raise the oldest supported Claude Code** to a version with `model_usage_since_last_result`. Not
  needed, because older versions save their total in the conversation.

## Consequences

- While a step is unfinished, the prompts and the tool output of its sessions are in the folders of
  the programs as well as in the transcripts. A run that failed and is never resumed or removed
  keeps them. Claude Code deletes its own after a time; Codex does not.
- A Codex call in `inherit` mode no longer reads the user's memories by default.
  `config: { 'features.memories': true }` brings them back, with the model calls that write new
  ones.
- When quiet-choir itself is killed with SIGKILL, the temporary folder with Codex's databases stays
  until something clears the temporary directory, as other files of a call already did. Only the
  user can read it, and nothing records where it is.
- The format of the files is not documented. When it changes, a session starts again or a count is
  wrong, and `npm run test:contract:report` shows it before the tested range is widened.
- A killed program can lose the last moments of its conversation, so an agent may repeat its last
  command. Effects stay at least once.
- Whether real models go on well is for a person to find out, because it costs money:
  `npm run experiment:report -- --continue`. In the maintainer's run on 26 December 2026, Claude
  Code 2.1.355 and Codex 0.180.0 were each killed after ten of 15 small steps. Both went on with the
  same session, repeated none of the first eight steps, and gave the right answer. The last two
  before the kill do not count, because the agent may not have read their output. In the second
  start, 96% of Claude's tokens and 97% of Codex's came from the cache. That was seconds after the
  kill; a resume after hours was not tested, and can find the cache gone.

## Amendment: Codex calls with `instructions: 'none'`

2026-12-24. The `CODEX_HOME` of such a call is a temporary folder (0031), and the conversation went
with it. Now `sessions` in that folder is a link to the folder of the user's own home. So the
conversation is in the same place as that of any other Codex call, and the rules above hold as they
are: where an attempt says it is, how long it stays, and who deletes it.

- Codex 0.157.1 and 0.180.0 write through the link, and find the conversation again from another
  temporary home. `npm run test:contract:report` checks it.
- Codex keeps the lock that refuses a second writer in its home, and each call has a home of its
  own. So here only our own rule keeps two programs apart.
- The link needs a home that Codex can write to, and a private home did not. When `sessions` cannot
  be made or written, such as in a home that a container mounts read-only, the call runs without the
  link, with a warning, and a later attempt starts a new session. Any other Codex call fails in such
  a home, because Codex itself writes there.
- A folder in the run's directory was the alternative. Every attempt of a step would need the same
  one, the adapter does not know the run's directory, and `sessionFiles` would need a second answer
  for the same program.

## Amendment: calls with a `worktree`

2026-12-24. The first version started such a call again, because each attempt got a new checkout or
a handle that was reset. These are often the longest sessions. Now the attempt goes on in the
checkout that the session left;
[ADR 0022](0022-runtime-owned-worktree-isolation.md#amendment-a-session-goes-on-in-its-checkout-23-2026-12-24)
has the rules. A session without its checkout does not go on, not even in a copy of the snapshot: a
failed session has no snapshot, and its conversation would speak of files that are not there.

Claude Code names a folder in `projects` after each working directory. One per checkout would stay
for every isolated call, so the runtime removes that folder when the last conversation in it has
gone. It touches only a folder whose name has the ID of the run's checkouts. And when an execution
ends whose policy keeps no checkout, the conversations about it are deleted with it, because nothing
can go on with them.
