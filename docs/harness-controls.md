# Harness controls and contract checks

Both providers take one `effort` field. Claude accepts `'low' | 'medium' | 'high' | 'xhigh' | 'max'`
and maps it to `--effort`; Codex also accepts `'none'` and `'minimal'` and sends it as
`model_reasoning_effort`. A raw call's `effort` replaces one inherited from `defaults`; a roster
entry's `effort` is fixed, so a variant needs its own entry. Omission uses native defaults under the
selected configuration mode, and for Claude also `CLAUDE_CODE_EFFORT_LEVEL` in your environment,
which a named `effort` [switches off](harness-isolation.md#environment-and-diagnostics). Accepted
enum values do not guarantee support for every model. Each attempt records `requested.model` and
`requested.effort`, using `"inherited"` for omissions.

## Typed controls

| Provider | Controls                                                                                                                                                                                                                       |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Both     | `isolation`, `worktree`, `effort`, `addDirs`, `extraArgs`, `env`, alongside existing prompt/model/cwd/deadline                                                                                                                 |
| Claude   | `disallowedTools`, `permissionMode` (`dontAsk`, `acceptEdits`, `plan`), `systemPrompt`, `appendSystemPrompt`, `agent`, `agents`, `mcpServers`, `strictMcpConfig`, `settings`, `plugins`, `fallbackModel`, `onPermissionDenied` |
| Codex    | `networkAccess`, `webSearch`, `harnessProfile`, `config`, `images`, `instructions`                                                                                                                                             |

`harnessProfile` selects Codex's native configuration profile (`--profile`). Native profile names
contain letters, numbers, underscores or hyphens and start with a letter or number. `networkAccess`
requires `workspace-write`, even when false. `addDirs` resolves against the effect's cwd; Codex
makes those directories **writable**. Codex `instructions: 'none'` runs the child against a private
temporary `CODEX_HOME` holding only a copy of `auth.json`, adds `--config project_doc_max_bytes=0`
and `--config skills.include_instructions=false`, and writes a refreshed `auth.json` back under a
lock; it requires restricted isolation and owns those two config keys. It removes context and grants
nothing, so it is not a capability control. See [harness isolation](harness-isolation.md).

Codex `webSearch` sets the hosted search tool that a request offers, sent as
`--config web_search="..."`:

| `webSearch` | Tool offered                                      | Access          |
| ----------- | ------------------------------------------------- | --------------- |
| `disabled`  | none                                              | `read`          |
| `cached`    | search with `external_web_access: false`          | `read`          |
| `live`      | search with `external_web_access: true`           | adds `+network` |
| unset       | Codex's own default; quiet-choir sends no setting | `read`          |

Under restricted isolation the tested Codex versions default to `cached`, so a Codex call that sets
nothing, one from `std.codex.Text` included, is offered cached search. Add `webSearch: 'disabled'`
to an entry that must not search. With `isolation: 'inherit'` the user's `config.toml` decides an
unset mode. `npm run test:contract -- --tools` checks this table against the installed Codex.

Declare capability controls on [roster entries](roster.md), including tools, permissions,
MCP/settings, native agents, Codex `harnessProfile` and config, additional directories, environment
and escape args. `strictProfiles: true` (opt-in; the default is `false`) rejects those fields at raw
call sites and in `bind`, so they belong on a roster entry; see
[strict call sites](roster.md#strict-call-sites). Raw calls can supply role prompts, models, effort,
fallbacks and image attachments per call; a roster call fixes all of them on its entry except Codex
`images`. Native configuration/agent/escape/env controls are conservatively classified as **exec**
access, and Codex additional writable directories as write access. Enabled network access and live
Codex web search add **network** access, as Claude's WebFetch does
([access classes](roster.md#access-classes)); Claude directories alone grant no tools. Under
[`requireGrants`](roster.md#requiregrants-launch-grants-and-pins) those classes need launch grants,
and named grants pin these declared controls and require renewal when they change.

```ts
// In the roster module:
const roster = defineRoster({
  Reviewer: {
    ...std.claude.ReadOnly,
    appendSystemPrompt: 'Review for correctness. Explain evidence.',
    effort: 'high',
    disallowedTools: ['Bash(git push:*)'],
  },
});
// Inside run:
await ctx.roster.Reviewer.text('review', { prompt: 'Review src/index.ts.' });
```

`agents` is a record of native Claude agent definitions, each with required `description` and
`prompt` strings and optional JSON fields. `mcpServers` is the server-name mapping, without the
outer `mcpServers` wrapper. `settings` accepts native JSON settings except aliases of typed model,
agent, permission and MCP controls. Bypass modes are rejected. `fallbackModel` accepts one model or
a nonempty array, serialized as the native comma-separated fallback chain. Fallback changes are
semantic, not raisable limit policy.

Task prompts use stdin. Claude role prompts, agent definitions, MCP and settings use private 0600
files under a private temporary directory, removed after success, failure, timeout or cancellation.
Codex schemas and image snapshots use the same lifetime. Process arguments contain paths, not these
values. Claude's JSON Schema flag has no file variant and remains inline.

## Escape args, environment and identity

`extraArgs` accepts only `--flag` and `--flag=value`. Use attached values; positional arguments,
subcommands and short flags are rejected. A denylist rejects output/session/cwd/bypass plumbing and
every typed flag, including equals, short aliases/clusters and kebab spellings. Errors name the
owning option. Codex args precede `-- -`, which protects its stdin marker from variadic image
arguments. There is no harness-wide default-args escape hatch.

Codex `config` maps unquoted dotted keys to JSON values rendered as TOML literals. Nested objects,
arrays, booleans, numbers and strings work; `null` does not. Owned config keys (and their parent or
child tables) are rejected: approval policy, sandbox, model, effort, writable roots, network access,
web search and native profile selection belong to typed controls.

`env` accepts `{ set, unset }` edits after host-session scrubbing; the original flat set-only
overlay also works. Explicit edits are fingerprinted, while saved diagnostics retain only names and
a digest. Keep rotating secrets in the parent environment.

Public manifests (the checkpoint's `capabilities`, `workflow validate --json` and the record
`check-resume` prints; checkpoints and `check-resume` keep the full shape, while `validate` and
`list-defs` print the [compact view](cli-contract.md)) reduce every free-form native control to a
digest. Claude `settings`, `mcpServers`, `agents` (descriptions and prompts), `systemPrompt`,
`appendSystemPrompt` and Codex `config` are removed from the entry's `claude`/`codex` in the
manifest and listed under `redacted` as `{ sha256, keys? }`: `keys` are the top-level settings keys,
MCP server names, subagent names or dotted config keys, and the two prompts have only `sha256`. An
entry that sets none of them has no `redacted` member. Live calls, grant pins and step identity
still use the raw values, so a changed value invalidates a pin or a completed step even though the
manifest shows only a new digest. Reviewable controls stay plaintext: tools, permission mode,
`agent`, plugins, `addDirs`, `extraArgs`, models, limits, isolation and sandbox. Never put secret
values in `extraArgs`; use `env`. A registered harness lists its own sensitive option keys in the
declaration's `sensitiveOptions`; an entry's values for them leave `harnesses.<name>` and
`harnessCapabilities.<name>` and appear as `redacted.harnesses.<name>.<key>`, with `keys` only for
an object value. `defineHarness` rejects unknown and duplicate keys, and keys that never reach a
manifest (`prompt`, `model`, `env` and the call options entries cannot set). Other registered
options stay plaintext. A digest of a short value can be confirmed by guessing. Checkpoints written
before this change keep what they saved until the run next executes, which rewrites them. Prompts
and previews in step records are plaintext state, outside the manifest. See
[ADR 0033](decisions/0033-redact-free-form-controls-from-public-manifests.md). Configuration
defaults to `restricted`; `inherit` is an explicit exec-capability opt-out. See
[harness isolation](harness-isolation.md) for provider boundaries, native authentication, protected
writes, and verified opt-ins.

All new semantic controls participate in completed-step identity. Images use **file contents**, not
paths: the runtime snapshots bytes before fingerprinting and passes those exact bytes to the
adapter, so a later file edit cannot change the attached image. Renaming an unchanged image can
replay; changing its contents cannot. `extraArgs` fingerprints literal strings only, so a path
inside an escape arg does not fingerprint its target. Native profile/config dependencies and the
parent environment are likewise external to identity; explicit `config` values are fingerprinted.
Custom harnesses must honor `HarnessRequest.imageAttachments` rather than reopening source paths.
Attached images must be regular files that are still readable when a run resumes, because their
bytes are re-hashed for step identity; a missing, unreadable, or non-regular image (such as a FIFO)
fails that step and names it by id; the step's other image reads are cancelled first. Run
interruption cancels a pending snapshot as ordinary cancellation. Either way, an open, stat, or read
stuck on a stalled mount is abandoned rather than awaited, and its handle is closed in the
background if the operation ever returns.

## Native code review

`ctx.codex.review(id, { target, focus? })` and `ctx.claude.review(id, { target, focus? })` run the
harness's own reviewer on commits, with the options of any other call except `prompt` and `images`.
See [code review](code-review.md) for the target, the result and what a review refuses.

## Idle deadline and tool-use diagnostics

`idleTimeoutMs` ends an agent attempt whose CLI writes nothing to stdout or stderr for that many
milliseconds. It is off by default. Set it like `timeoutMs`: in workflow `defaults`, on a roster
entry, on a call, with `--profile name.idleTimeoutMs=N` (`RunOptions.profileOverrides`), or with an
agent `--policy` rule (later sources win in the same order as `timeoutMs`; `kind: 'step'` and
`'exec'` rules reject it). It is execution policy, never step identity, so a resume can raise it
without a code change; child workflows inherit the parent's value as a ceiling. The attempt records
the effective value and its source in `attemptHistory[].policy` and `sources`, and `inspect` shows
it as `idle timeout`.

The process layer enforces it. The timer starts once the prompt has been fully flushed to the CLI's
stdin, or stdin has closed (after durable process registration; a large prompt the CLI reads slowly
does not count, but CLI startup otherwise does) and restarts on every output chunk, so a call that
keeps streaming is never ended by it, however long it runs. While quiet-choir's own transcript or
parser still holds a chunk, that backpressure is not counted. On expiry the group receives SIGTERM,
then SIGKILL after the cleanup grace, as for `timeoutMs`
([process lifecycle](process-lifecycle.md#deadlines-and-cleanup)). The failure has kind
`idle-timeout`, distinct from `timeout`, and its message suggests
`--resume --profile <role>.idleTimeoutMs=<double>`, or a new run or a fork with that limit when the
failure is saved. `retry.on: ['idle-timeout']` retries only stalls, and `'transient'` includes them.
Size the deadline above the longest silent stretch: a long command under Codex, a quiet tool, or
long silent reasoning ends the same way on every retry, so a too-small deadline turns `'transient'`
retries into repeated failures.

Each attempt's `diagnostics.toolUses` counts tool calls from the parsed stream (not from the lossy
progress events): Claude assistant `tool_use` blocks by ID, and distinct Codex `command_execution`,
`file_change`, `mcp_tool_call` and `web_search` items, counted from the header when the parser skips
an oversized line. The calls that hand in the answer do not count: those of the report tool on
either program, and Claude's `StructuredOutput` with `answerBy: 'native'`. Codex 0.180.0 also shows
a `tool_call` item for each tool without an item type of its own, such as `view_image`, and that
counts too; older versions show nothing for those tools. A Codex `tool_search`, which only finds a
deferred MCP tool, does not count; the call that follows does. The `mcp_tool_call`, `tool_call` and
`web_search` item shapes are pinned by the captures in `test/fixtures/harness-tools/`. A skipped
oversized Claude assistant line leaves a zero count unknown (`null`). When the entry's
`expectsToolUse` is true and a completed attempt reports `toolUses: 0`, the step records a
`no-tool-use` warning, which the completed `agent.finished` event carries in `warnings` and the CLI
logs at warn level ([roster](roster.md#recovery-and-diagnostics)). The warning never fails the
attempt.

Custom adapters own both features. A `HarnessRequest` carries the resolved `idleTimeoutMs` in its
options when the adapter's option schema has that key (`defineHarness` adds it); pass it to
`runProcess` from `harness-kit` to get the same enforcement, and throw an error with code
`QUIET_CHOIR_IDLE_TIMEOUT` (or a `HarnessError` of kind `idle-timeout`) for a stall detected another
way. Report `toolUses` in the response diagnostics to enable the warning; without it the count is
unknown and nothing warns. See
[ADR 0042](decisions/0042-idle-deadlines-and-tool-use-diagnostics.md).

## Answers through the report tool

On Claude Code and Codex the agent hands in the answer of a call with a `schema` through a tool
([ADR 0071](decisions/0071-answer-through-a-report-tool.md)):

```ts
const plan = await ctx.claude.value('plan', { prompt, schema: Plan });
```

It gets an MCP server, `quiet-choir`, with two tools:

- `report({ result })` hands in the answer. The original Zod schema checks it at once, refinements
  (`refine`, `superRefine`) included. A refused report lists one `path: message` line per broken
  rule, and the agent corrects it in the same session.
- `decline({ reason })` says that the task cannot be done.

Both the server and the tools tell the agent what to do, so the prompt needs no change.

`answerBy: 'native'` uses the program's own structured output instead. The program checks the answer
against the JSON Schema only. Refinements run after the session has ended, and a failure then costs
another attempt. See
[when native output is the better choice](#when-native-output-is-the-better-choice).

`answerBy` is an option of a call, also of one through a roster entry or a bound agent; the entry
and `bind` cannot set it. A text call ignores it. It is policy: it is not part of the step's
identity, and a finished step replays whatever it says. An unfinished step goes on with its last
session in either way, also when the last session used the other one.

The tool is the default with `CliHarness`, `ClaudeAdapter` and `CodexAdapter`, and with the fixtures
and dry runs that stand in for them. An adapter of your own in the place of Claude Code or Codex may
not know how to offer it, and only its `kind` says so. With the kind `'cli'`, `'fixture'` or
`'dry-run'` it stands in for one of these and gets report calls. With another `kind`, or none, it
gets `'native'` calls, unless the call asks for the tool. Registered harnesses do what they declare.

A schema may have any root, such as a list, and may have tuples, records, loose objects and untyped
values on both programs. It must still convert to JSON Schema, because that is what the agent reads:
with a transform, a class value, a map, a date or a bigint the call fails before the agent starts,
also with `answerBy: 'native'`. Its refinements must be synchronous. To find an asynchronous one
before the agent starts, quiet-choir checks one made-up value, and the call fails then too. That
finds most of them, but not, for example, one in a later branch of a union. Then nobody can judge
the report, and the attempt fails.

| Limit                          | Value                                                             |
| ------------------------------ | ----------------------------------------------------------------- |
| Refused reports per session    | 5, or 3 in a row for the same rules at the same places            |
| Reminders before the turn ends | 3 in a row, from a Stop hook                                      |
| Time after the final verdict   | 60 seconds, then quiet-choir stops the program; the answer counts |
| Lines in a refusal             | 20, of 300 characters each                                        |

| How the session ends                                   | Outcome of the attempt                                                                          |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| An accepted report                                     | Success, even if the program then hangs or fails: a step warning. One exception is below        |
| `decline`                                              | Kind `declined`, with the reason as the message; never retried                                  |
| The last report was refused                            | Kind `schema`; the attempt keeps the report as `response` and the rules it broke                |
| No report                                              | Kind `no-report`; the attempt keeps the agent's last message as `response`                      |
| The agent never got the tool                           | Kind `configuration`; the session is stopped, and the failure is never saved as an outcome      |
| A time, turn or dollar limit before an accepted report | That limit's own kind                                                                           |
| The run was cancelled or interrupted                   | Before an accepted report: no answer, and a resume goes on with the session. After one: success |

The first accepted report or refusal stands, and the agent cannot revise it. What the agent still
does before the program has ended is part of the call: the files of a `worktree` are captured after
that.

Another attempt would most likely end the same way, so `retry` repeats kinds `schema` and
`no-report` of an agent call only when `retry.on` names them. It then
[goes on with the session](#go-on-with-the-last-session) and hears again which rules its report
broke.

`onPermissionDenied: 'fail'` still fails an attempt whose agent had a tool refused. Claude Code says
how many it refused only when it ends by itself, and Codex never says it. So with this setting an
accepted report counts only when the program ended well or had already said the number. If it was
killed or crashed before that, its own error is the outcome, such as kind `timeout`, and a step
warning says why the report does not count. The attempt keeps the report.

The agent's last message is not in the result of a call that reports, not even of `object`. Claude
Code ends right after an accepted report and has none; the transcript has that of Codex. If a person
should read some prose, ask for it in the schema, such as in a `summary` field. There it is checked
and saved with the answer.

The verdict is in the run record before the agent reads "Accepted": see `report` in the attempt's
history. So a report can outlive its session: see
[what a resume does with a saved report](#what-a-resume-does-with-a-saved-report).

A subagent sees the tools too, but its report is refused and does not count. Claude Code ends right
after an accepted report. On Claude Code a refused report and a reminder use a turn each, so leave
room in `maxTurns`.

The call is refused before any process starts when it could not work: a `disallowedTools` rule that
takes the tool away, such as `mcp__*`, an MCP server of your own named `quiet-choir`, or a Codex
`config` with `hooks`. The message says what is in the way, and names `answerBy: 'native'` as the
other way out. Your other servers, hooks and agent definitions stay. `disableAllHooks` in the
settings switches off the reminder too; the agent then hears of the rule only from the tools
themselves.

`npm run build && npm run test:contract:report` runs the installed Claude Code and Codex through
these cases against a scripted model on this machine, with fake keys and at no cost. Run it before
you widen the tested range of either program. `npm run experiment:report` asks real models instead,
and costs money (see [CONTRIBUTING.md](../CONTRIBUTING.md#paid-experiments)). The maintainer's run
of 26 December 2026 made the tool the default: 10 of 10 calls were accepted, each after one refused
report that the agent corrected.

### When native output is the better choice

Requests to the model, counted with a scripted model on Claude Code 2.1.283 and 2.1.358 and Codex
0.157.1 and 0.180.0:

|                                      | `answerBy: 'native'` | Report tool |
| ------------------------------------ | -------------------- | ----------- |
| Claude Code, an answer at once       | 1                    | 1           |
| Claude Code, an answer after 3 steps | 4                    | 4           |
| Codex, an answer at once             | 1                    | 2           |
| Codex, an answer after 3 steps       | 4                    | 5           |

On Claude Code the tool costs no request more, and no turn more. Codex asks its model once more
after each report, with the whole conversation, most of which the model's cache can serve. That is
little for a long session. It doubles the requests of a short one. So use `answerBy: 'native'` for
many short Codex calls with a simple schema, such as one that sorts each of 500 lines into a class:

```ts
const { label } = await ctx.codex.value(`sort/${index}`, {
  prompt: `Which class is this line?\n${line}`,
  schema: z.object({ label: z.enum(['bug', 'question', 'other']) }),
  answerBy: 'native',
});
```

Say it on each such call, because a roster entry and `bind` do not take `answerBy`. The Codex option
`structuredOutput` counts only on such a call. On one that reports it has no effect, also when the
roster entry sets it.

Keep the tool when the schema has refinements, or a shape that native output cannot take: a list or
a union at the root on Claude Code, tuples and untyped values on Codex.

### Let the agent ask a question

An agent sometimes needs a decision that only a person can make. The tool has no outcome for that,
because your schema can say it: a union of an answer and a question.

```ts
const Reply = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('plan'), steps: z.array(z.string()) }),
  z.object({ kind: z.literal('question'), question: z.string(), findings: z.string() }),
]);
const reply = await ctx.roster.Reader.value('plan/0', { prompt, schema: Reply });
if (reply.kind === 'question') {
  const answer = await ctx.ask('question/0', {
    prompt: reply.question,
    details: reply.findings,
    schema: z.string(),
  });
  // Ask the agent again under a new step ID, with the findings and the answer in its prompt.
}
```

The step is complete either way, so its work is saved while the run waits for the person, and no
session stays open. The next step is a new session. It knows only what its prompt says, so ask for
the findings together with the question.
[`agent-question.workflow.ts`](../examples/patterns/agent-question.workflow.ts) is the whole loop,
with a limit on the questions. `ctx.ask` takes one line of at most 1024 characters as its `prompt`.
When the schema says so too, the agent corrects a longer question itself. Use `decline` for a task
that cannot be done, and not for a question: it fails the step.

### What a resume does with a saved report

A resume finishes an unfinished step with the last report of its last session, without starting an
agent, in two cases:

- **The report was accepted, and then quiet-choir died,** or could not write its own files, such as
  on a full disk. The original program must be dead first; a resume refuses while it runs, unless
  you pass `--kill-orphans`.
- **The report was refused, and the schema accepts it now.** This is how a rule that was too strict
  ends: the work was fine. Loosen the schema and resume with `--accept-code-change`. It does not
  matter how that session ended, such as with kind `schema`, at a time limit or by an interruption.

The value is always parsed by the current schema. Apart from the schema, the step must be defined as
it was: the same prompt, options, directory, requested model and effort. Limits such as `maxTurns`
may change. The step then has no new attempt: the old one is completed, and a step warning says so.
No session starts, so no limit on sessions or cost applies. The cost of a session that a crash cut
off stays unknown.

For a call with a `worktree`, the files count with the report. The resume captures them from the
checkout that the session left, as after a normal end. Without its checkout a report does not count.

A session starts as usual when the report cannot finish the step. If it had been accepted, a run
warning says why:

- the current schema refuses it, or the step is defined differently now;
- its checkout was removed, or another step has used the handle since;
- `onPermissionDenied` is `'fail'`, and the program had not said that it refused no tool.

These never finish a step:

- a report of an earlier session, once a later one has started. An attempt that failed before its
  session, such as one that did not find the program, does not count as one;
- a report whose agent declined afterwards;
- an accepted report whose attempt failed for good, such as because its files could not be captured.
  The attempt keeps it as evidence, with `spent: true`;
- a report that the agent saved after quiet-choir had died. Nobody has checked it, and on Claude
  Code nobody can say whether the main agent or a subagent made it. The resume
  [goes on with the session](#go-on-with-the-last-session), and the agent reports again;
- a refused report of more than 256 KiB;
- any report in a [fork](#forks-and-saved-reports), or of a failure that `onError: 'return'` saved.

`workflow inspect`, `workflow check-resume` and the `next` commands name the steps with such a
report. They read only the record, so they cannot tell whether the schema or the step has changed.
`--dry-run --resume` uses the reports as the resume would, but captures no files.

#### Forks and saved reports

A fork copies finished steps only. An unfinished step runs live there, also when its report was
accepted, because its checkout and its session belong to the source run. To use the report, resume
the source run, and fork it after that if you still need to.

## A lost connection

A call that could not reach the provider, or lost the connection before the answer, fails with kind
`network`. It says nothing about the work, so `'transient'` retries it, `std.patterns.throwOn` keeps
it from being saved, and it counts as a session of its step only after some work. The adapter reads
it from what each program says itself:

- **Claude Code** names it in the field `api_error` of its result, as `connection_failed` or
  `computer_slept`. Version 2.1.290 and older have no such field, so there it is their fixed
  sentence, such as `API Error: Connection refused ... (ECONNREFUSED)`. By default Claude Code tries
  for about three minutes before it says so.
- **Codex** prints `stream disconnected before completion: ` and then `error sending request`,
  `Transport error: network error: error decoding response body` or
  `stream closed before response.completed`. When it cannot reach the server at all, it prints
  `Reconnecting... waiting for network (...)` again and again and does not end by itself. If that is
  the last thing it printed when `timeoutMs` or `idleTimeoutMs` stops it, the failure is `network`
  and not a timeout.

A rejected certificate and a proxy that returns a broken answer stay `unknown`. So does a Codex
answer that stalls, unless a time limit ends the call as `timeout`.

## Failures that Claude Code names itself

Claude Code also has time limits of its own on a request, such as `API_TIMEOUT_MS`, and gives up
when an answer stalls. Beside the HTTP status, the adapter reads these values of `api_error`:

| `api_error`                                             | Kind         |
| ------------------------------------------------------- | ------------ |
| `connection_failed`, `computer_slept`                   | `network`    |
| `request_timeout`, `no_response`, `stream_idle_timeout` | `timeout`    |
| `usage_limit_reached`                                   | `rate-limit` |

Every other value says nothing about the kind, also one that a later version adds. Without the field
the adapter reads the fixed sentences `Request timed out` (2.1.283) and
`API Error: stream idle: no bytes for <n>ms` (2.1.283, 2.1.335 and 2.1.358) as `timeout`. For such a
`timeout`, raising the step's `timeoutMs` does not help: the limit is Claude Code's own. Set it in
the call's `env.set`. That also changes the step, so a step with
[no session left](usage-and-budgets.md#limit-the-sessions-of-one-step) gets a new count, which a
change in your shell does not give.

## Go on with the last session

An attempt after the first goes on with the last session of its step instead of starting again
([ADR 0074](decisions/0074-continue-the-last-session.md)). This holds for Claude Code and Codex, for
a `retry`, a resume and `workflow tick`, and needs no option.
[How agent work recovers](agent-recovery.md) shows it beside the other ways, by kind of failure. The
agent keeps what it read and did. It is sent a short message in place of the prompt:

```text
quiet-choir stopped this session before a report was accepted (reason: time limit).
Files may have changed since then. Check what is already done, do only what is missing, then call report.
Your last report breaks these rules:
- items.0.id: T9 should be numbered T1
```

The reason is the real one. If the answer was good and only its files
[could not be captured](worktrees.md#when-a-session-goes-on-in-its-checkout), the message has that
error. The rules are those that the last answer breaks under the schema as it is now, also when an
earlier schema had accepted it, and the lines are left out when there are none. When the schema
changed, the message also has the new JSON Schema. A call without a schema is asked for its final
answer instead of a report.

An attempt can end before it has added anything to the conversation: the Codex login had expired,
the program did not accept its own configuration, or you interrupted it at once. The attempt after
it then goes on with the same session, so correct the cause and resume.

`retry` still decides how many attempts an execution makes, a resume adds one, and the
[limit on sessions](usage-and-budgets.md#limit-the-sessions-of-one-step) counts each of them. Turn,
dollar and time limits start again for each attempt.

Set `retry: { maxAttempts, session: 'fresh' }` to start from the prompt each time, for a call that
should not be led by its own earlier try. A policy rule can say the same for a finished package:
`{ "kind": "claude", "retry": { "maxAttempts": 1, "session": "fresh" } }`.

### When an attempt starts again

`attemptHistory[].continues` names the attempt whose session went on, with the message. When a new
session started although there was an earlier one, `attemptHistory[].newSession` says why:

- the call asks for it: `retry.session: 'fresh'`, or `transcripts: 'off'`;
- more than the schema of the step changed: the prompt, tools, model, effort or any other option;
- the program changed: another executable or version;
- the program keeps its conversations in another folder now, because `CLAUDE_CONFIG_DIR`,
  `CODEX_HOME` or `HOME` changed. It would not find the old one there;
- the last session failed with kind `invalid-request`, such as a conversation that is too long for
  the model, or that Codex cannot read;
- the conversation is no longer on disk. Claude Code deletes its own after 30 days unless you set
  another time;
- the program of the last attempt may still be running. Two programs never write to one
  conversation. A resume refuses while the old program lives, and Claude Code continues a copy with
  an ID of its own;
- the call has a `worktree`, and nothing can go on in its checkout, because it is gone, was used
  again or needs another preparation, for example: see
  [when a session goes on in its checkout](worktrees.md#when-a-session-goes-on-in-its-checkout);
- the call is a [review](code-review.md), or its harness cannot continue sessions.

A dry run never continues a session, and a fork starts unfinished steps again.

### What stays on disk, and for how long

To go on with a session, its program has to keep the conversation: the prompts, the replies, and
what the tools printed. [Transcripts](agent-streaming.md#private-transcripts-and-independent-caps)
already hold most of that; the prompts are new.

- The files stay where the program puts them: `~/.claude/projects/<folder>/<session>.jsonl` with a
  folder of the same name, and `~/.claude/tasks/<session>/`, or
  `~/.codex/sessions/<year>/<month>/<day>/rollout-…-<session>.jsonl` with one file for each
  subagent. `CLAUDE_CONFIG_DIR` and `CODEX_HOME` move them. A Codex call with `instructions: 'none'`
  uses the same folder, through a link in its temporary home.
- Only you can read them. Codex creates its files for everybody, so quiet-choir takes that away:
  from the conversation about a tenth of a second after it appears, and from those of subagents
  within five seconds.
- They are deleted when the step completes, when its failure is saved with `onError: 'return'`, when
  the execution ends and the checkout that they are about is not kept (`--worktree-keep none`), when
  an attempt starts a new session, when the run completes without the step, and when the run is
  removed with `workflow rm` or `workflow prune`. The folder that Claude Code named after a checkout
  goes with the last file in it. Until then the files stay, and `workflow inspect` lists as
  `keptSessions` the steps whose session a resume can go on with. A run that failed or was
  cancelled, and is never resumed or removed, keeps its files. When a file cannot be deleted, a
  warning says so, and `workflow rm` tries again.
- Codex also copies conversations into databases. Such a call gets databases of its own in a
  temporary folder, which goes with the process. They start as a copy of your index of conversations
  (`state_*.sqlite`), because Codex would otherwise read every conversation in its home first. When
  quiet-choir itself is killed, the folder `quiet-choir-invoke-…` stays, readable by you only, until
  something clears the temporary directory.
- Codex does not read or write its own memories (`features.memories`) in such a call, because it
  would start model calls of its own to write them. A `config` of the call can switch them on again.

`transcripts: 'off'` keeps nothing: the programs then run with `--no-session-persistence` and
`--ephemeral`, as does a call with `retry.session: 'fresh'`.

### What a continued session costs

The model reads the old conversation again. While its cache is warm, that costs a fraction of the
input price. An attempt records only what it used itself, although both programs print a total of
the whole conversation. Codex writes its count into the conversation after each request, so a Codex
session that was killed now has a count too, once its call has ended or a resume goes on. For a
killed Claude Code session it stays unknown.

A program that is killed can lose the last moments of its conversation, so the agent may repeat its
last command.

### Other harnesses

An adapter whose definition declares `sessionResume: true` takes part. It says in `sessionFiles`
where the conversation will be, keeps one when `invocation.keepSession` is set and leaves none
otherwise, and goes on with `invocation.continueFrom`. `sessionUsage` may read a count from a
conversation. Its usage must be the attempt's own. The `continue` scenario of
`assertHarnessConformance` checks all this when a test passes `sessions`. When the program cannot
open the conversation, `invoke` rejects with kind `invalid-request`, and the next attempt starts
again. After another failure without a session ID the next attempt tries the same conversation.

## Failure kinds of Codex calls

Claude reports the HTTP status of a failed call in a field. Codex prints only a message, so the
adapter reads the status from the start of that message and maps it as for Claude:

| Codex prints                                                                             | Kind                                                                                                                                                      |
| ---------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `unexpected status <n> ...` or `exceeded retry limit, last status: <n> ...`              | 401 `authentication`, 403 `permission`, 404/422 `invalid-request`, 408/504 `timeout`, 429 `rate-limit`, 500/502/503/529 `overloaded`, any other `unknown` |
| `rate limit exceeded: ...`                                                               | `rate-limit`                                                                                                                                              |
| `You’ve hit your usage limit...`: the plan's window is used up                           | `rate-limit`                                                                                                                                              |
| `Your access token could not be refreshed...`: the ChatGPT login cannot be renewed       | `authentication`                                                                                                                                          |
| `Your authentication session could not be refreshed automatically...`                    | `authentication`                                                                                                                                          |
| `Error: Not logged in...` on stderr, before any event (Codex 0.180.0)                    | `authentication`                                                                                                                                          |
| `We’re currently experiencing high demand, which may cause temporary errors.` (HTTP 500) | `overloaded`                                                                                                                                              |
| `Selected model is at capacity. Please try a different model.` (`server_is_overloaded`)  | `overloaded`                                                                                                                                              |
| One of the sentences for [a lost connection](#a-lost-connection)                         | `network`                                                                                                                                                 |
| `Codex ran out of room in the model's context window...`                                 | `invalid-request`: to send the conversation again does not help                                                                                           |
| `... thread/resume failed: failed to read thread ...` or `... no rollout found ...`      | `invalid-request`: Codex cannot open the conversation that it was to go on with. The line is on stderr, before any event                                  |
| The JSON body of an HTTP 400                                                             | `invalid-request`, when the body has `"status": 400` or the type `invalid_request_error`                                                                  |

Any other message is `unknown`, so `retry.on: ['transient']` does not retry it. An example is an
unknown model on Codex 0.170.0 and 0.180.0: they print the server's sentence for it without a
status. `stream disconnected before completion: ` with another ending is `unknown` too, because
Codex starts the server's own sentence for a failure inside the stream with the same words. A spent
API quota (`Quota exceeded. ...`) and a workspace without credits or at its spend cap are `unknown`
too, because waiting does not fix them. So is `Failed to refresh token: <status> ...`: the login
server failed, and the login may still be good. See
[ADR 0007](decisions/0007-durable-failure-outcomes.md#amendment-the-http-status-in-a-codex-message-900).

## Configuration doctor

```sh
quiet-choir configuration doctor --json
quiet-choir configuration doctor --harness codex --codex-home /path/to/.codex --codex-profile review
```

The exported `probeHarnessContracts(options)` runs the same checks for CI. It returns five checks
per requested provider: tested version, exact adapter argv, hidden/plumbing flags, enum drift and
inherited defaults. `testedHarnessVersions` is the contract-tested range, currently Claude
2.1.283..2.1.357 and Codex 0.157.1..0.180.0 (minimum and maximum are inclusive and may differ).

The version check grades what `--version` reports. Inside the range is `PASS`. Outside it but on the
same major.minor as a bound (an untested patch, such as one above the maximum) is `WARN`. Another
major.minor, an unparseable or prerelease/build-suffixed version, a nonzero exit and process or
stderr warnings are `FAIL`. Each check has `status` `pass`, `warn` or `fail` (`ok` is
`status !== 'fail'`); only the version check and the Codex enums check (below) can warn. See
[ADR 0040](decisions/0040-grade-harness-versions-against-a-tested-range.md).

Exact-argv probes use a nonexistent Claude model (404, zero cost), or for Codex both a fresh
nonexistent model (`quiet-choir-nonexistent-<uuid>`) and an invalid effort. Codex passes when the
server rejects either one first: a 400 with the supported effort list, or a 400 or 404 naming the
exact sentinel model with not-found wording (the API error code `model_not_found`, or
`does not exist` in the message). Codex 0.180.0 prints the 404 as the server's sentence without a
status; only that whole sentence about the sentinel passes. A Codex signed in with a ChatGPT account
is refused in other words,
`The '<sentinel>' model is not supported when using Codex with a ChatGPT account.`, which Codex
prints without a status; that sentence passes too, and the check names the sign-in. After a model
rejection the effort list is unavailable, so the Codex enums check reports `WARN` (enum drift
unverified; nothing was spent) and `--strict` fails it. The Codex probe passes
`features.plugins=false`, as restricted calls do: otherwise `codex exec` starts a background
curated-plugin git sync (contacting github.com) that outlives the leader in its process group and
would be reaped with a process warning, which fails the check. Other process warnings still fail it.
Three stderr notices are expected and ignored: the deprecation notices of 0.180.0 for the
`model_reasoning_effort` and `web_search` config keys, which the adapter keeps because 0.160.0 and
older lack the `--effort` and `--web-search` flags, and the notice that Codex puts no helper
binaries below the temporary directory, where the probe keeps its private `CODEX_HOME`. The probes
exercise all applicable typed flags through the production argument builder, with representative
permission/effort choices. Codex's probe layers an empty native profile over temporary private
copies of user config/auth files, sends the sentinel through the adapter's `--model` option (the
doctor fails closed if the argv does not carry it), and removes those copies afterward. It does not
modify user profile files. The inherited-defaults check reads selected native or legacy profile
defaults separately. Project/managed layers can still change actual defaults; this inspection is not
an effective-config resolver.

The probe offers the report tool, as a [typed call](#answers-through-the-report-tool) does. The argv
check fails when the program does not start it, although the rejection came as expected. The probe
leaves out one key of its Codex configuration, `tool_input_schema_max_bytes`: Codex 0.157.1 ignores
it in a call, and refuses it under the `--strict-config` of the probe.

The exact-argv probe runs whenever the binary answered `--version`, whatever the version grade, and
is reported independently of it. Authentication, transport, unknown flags, any other stderr warning,
nonzero reported tokens/cost, or an unexpected response fail the check. No ordinary agent task is
used. `zeroInference` means every attempted exact-argv probe proved a pre-inference rejection; a
probe skipped because the binary never answered `--version` is not a passing check.

Text output ends with a verdict line: `ok`; `usable with warnings: ...` naming the untested version
and the next step, or the unverified Codex effort values; or `blocked: ...`. `--json` adds `verdict`
(`ok`, `usable-with-warnings` or `blocked`) and `warnings` (one `<harness> <check>: <message>` per
warning) to the report, and `ok` is `verdict !== 'blocked'`. The exit code is 1 only when the
verdict is `blocked`, so a warning exits 0. `--strict` (`DoctorOptions.strict`) turns an untested
patch version or unverified Codex effort values into a failure, so scripts that want every fact
verified exit 1. Executable overrides are available as `--claude-binary` and `--codex-binary`.

Probing an untested CLI carries a small residual risk. The Claude probe caps spend with
`maxBudgetUsd: 0.01` and a nonexistent model. Codex has no per-request cost cap (codex-cli 0.160.0
rejects `model_max_output_tokens` and `rollout_budget.limit_tokens` under `--strict-config`), so its
probe relies on the nonexistent model and the invalid effort, either of which stops the request
before inference. `zeroInference` is still judged after the call from the observed output. The
remaining exposure is a CLI that silently substitutes a known model for the unknown one;
`npm run build && npm run test:contract:doctor` runs the installed Codex against a loopback fake API
and fails unless every request carries the sentinel model and the bogus effort. See
[ADR 0040](decisions/0040-grade-harness-versions-against-a-tested-range.md).

To widen the range after a CLI update, run `npm run build && npm run test:contract`, the same with
`-- --stream` and with `-- --review`, and `npm run test:contract:isolation` (and, for Codex,
`npm run test:contract` with `-- --tools` and `-- --usage`, and `npm run test:contract:doctor`) from
a quiet-choir checkout. These use local fake APIs and dummy keys. Keep `TMPDIR` outside
`/tmp/claude-<uid>` ([why](harness-isolation.md#verified-native-behavior)). Review the captures,
then raise `testedHarnessVersions` `maximum` (or lower `minimum`) in
`src/harnesses/tested-versions.ts`. For Claude Code, also bring the tool names in
`src/harnesses/builtins/claude-tools.ts` up to date. Request each new name alone with
`claude --print --output-format stream-json --verbose --tools NAME` against an unreachable
`ANTHROPIC_BASE_URL` with a fake key, and read `tools` in the init event. Do not copy the list of
`--tools default`: it leaves out tools that exist, such as Glob and Grep.

`CliHarness` also reads `--version` on each provider's first live use in a run invocation. Saved
`harnesses` record binary/version, and inspect shows them. Discovery failures and version changes on
resume are warnings, not identity changes. So is a discovered version outside the tested range: the
run records one `harnessWarnings` entry naming `configuration doctor --harness <name>`, once per
run. Run it with the launcher you use for quiet-choir; the saved text names none. Completed-only
replay does not launch version probes. Custom harnesses can implement optional
`metadata(request, invocation)`; the invocation supplies the run's discovery signal and
process-registration port. Older records remain readable. Discovery is shared by the run: an aborted
map scope stops waiting for it, and the run aborts `invocation.signal` and awaits it before
releasing ownership when no effect still needs the result. They can also implement optional
`projectInstructions(request, invocation)` (registered adapters:
`projectInstructions(request, signal, invocation)`), which the runtime calls once per distinct
resolved `request.cwd`, resolved isolation mode, explicit env edits and `addDirs` per run
invocation, concurrently with `metadata` and before the first live call there, with the same shared
discovery signal. An adapter can therefore be called several times for one `cwd`, such as once for
`restricted` and once for `inherit` calls, or once per `env.set` value. It returns
`{ sources, warnings? }` as paths and digests, or `undefined` to record nothing. The run stores each
result in `projectInstructions`, one entry per harness and `cwd`: the first result there in a run
invocation replaces the entry, and later ones add their files to it, deduplicated by kind and path
(at most 128 entries, oldest dropped), and adds its warnings to `harnessWarnings`; a rejection
becomes one warning and never fails the call. `CliHarness` reports Codex project `AGENTS.md` and
skill files here without spawning a process, and for an `inherit` Claude call the `CLAUDE.md`,
`AGENTS.md`, rule, import and auto-memory files it loads and the skills, commands and agent
definitions of the user, the project and its `addDirs`. A restricted Claude call reports nothing,
unless its own environment makes Claude load `CLAUDE.md` files from `addDirs`. A source's `kind` is
`agents`, `agents-override`, `skill`, `claude-md`, `rule`, `command`, `memory` or
`agent-definition`. The adapter's `metadata` reports only user-level Codex files. See
[harness isolation](harness-isolation.md) for the discovery rules and
[process lifecycle](process-lifecycle.md) for adapter migration and orphan recovery.

Doctor probes use the same first/second SIGINT, SIGTERM and SIGHUP cleanup as workflow execution,
but have only in-memory ownership because no resumable workflow run exists.

Native calls now stream bounded progress and retain private attempt evidence; see
[streaming controls](agent-streaming.md) for CLI caps, retention, and permission-denial behavior.
