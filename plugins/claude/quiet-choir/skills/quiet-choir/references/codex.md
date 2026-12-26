# Codex calls

These are quiet-choir's `CodexOptions`. The installed Codex CLI may expose more settings, but this
adapter provides typed controls and a fingerprinted escape hatch. Any agent host can author a
workflow that invokes `ctx.codex`. This plugin does not install Codex; `CliHarness` runs the first
`codex` on PATH unless an embedding caller overrides the binary.

Read [agent calls](agent-calls.md) for result methods, shared options/defaults, roster entries,
grants, usage, retries, identity, and process recovery.

## Codex controls

`effort` accepts none/minimal/low/medium/high/xhigh/max (Claude's `effort` has no none/minimal) and
is sent as `model_reasoning_effort`. `sandbox` is read-only or workspace-write.
`skipGitRepoCheck: true` permits calls outside Git. These are resolved through the shared
roster/grant rules.

| Additional option | Meaning                                                                                                                                                                                           |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `networkAccess`   | Explicit boolean under workspace-write; requires that sandbox even when false                                                                                                                     |
| `webSearch`       | Hosted web search: `'disabled'`, `'cached'` or `'live'`; unset keeps Codex's default, which is cached search under restricted isolation                                                           |
| `harnessProfile`  | Native Codex profile (`--profile`), unrelated to roster entries; requires an inherited role, since restricted isolation skips the `config.toml` that defines profiles                             |
| `config`          | JSON values rendered as TOML per dotted key; rejects null and aliases of owned controls                                                                                                           |
| `images`          | Regular files resolved against effect cwd; contents fingerprinted, snapshotted before launch and re-hashed on resume (keep readable)                                                              |
| `instructions`    | `'native'` (default) or `'none'`: a private `CODEX_HOME` with only `auth.json`, no project documents and no skill listing, so no user or project `AGENTS.md`, skills or memories; restricted only |

Effort omission uses native defaults under the selected configuration mode. Set it explicitly for
repeatable cost expectations. Model-specific support remains native CLI behavior. Capability
controls belong on roster entries under `strictProfiles: true` (opt-in). Native
profiles/config/escape/env are conservatively classified as exec access, and additional writable
directories as write access. `networkAccess: true` and `webSearch: 'live'` add network access:
`write+network` beside workspace-write, which `networkAccess` requires. Under `requireGrants` those
[classes](agent-calls.md#requiregrants-launch-grants) need grants. `config: { web_search: … }` is
refused in favor of `webSearch`. The `std.codex` fragments set no mode; use
`{ ...std.codex.Text, webSearch: 'disabled' }` for an entry that must not search. Explicit config
values enter identity; external native config files do not. `images` snapshots use 0600 files
cleaned on every outcome; renaming unchanged bytes can replay, changing bytes cannot. Escape args
fingerprint strings only, not files at paths embedded in them. Record model/effort selections under
each attempt's `requested`, with `"inherited"` for omissions.

Declare shared defaults on `defineWorkflow`, for example
`defaults: { codex: { effort: 'medium' } }`, and a Codex entry in the roster, such as
`Skeptic: { harness: 'codex', sandbox: 'read-only', effort: 'high' }`. See
[roster](agent-calls.md#roster) and [grants](agent-calls.md#requiregrants-launch-grants).

Inside a workflow whose input includes `topic`:

<!-- skills-check: fragment; reason: Inside a workflow with ctx, input.topic, and z in scope. -->

```ts
const result = await ctx.codex.object('review', {
  prompt: `Assess the clarity of this topic: ${input.topic}. Do not use tools.`,
  effort: 'low',
  schema: z.object({ accepted: z.boolean(), reason: z.string() }),
});
```

The adapter runs
`codex exec --json --sandbox read-only --config approval_policy="never" --color never --ignore-user-config --ignore-rules --config features.plugins=false -- -`
by default, with more settings when the conversation is kept (see below). It does not expose
interactive approvals or an unrestricted sandbox. Declare an editing entry with
`sandbox: 'workspace-write'` for authorized editing tasks (under `requireGrants`, launch with
`--grant Entry`). Add `worktree: true` for a checkout of the call's own, or pass a `ctx.worktree`
handle as `worktree` for serialized write/test/fix effects. Shard structurally disjoint files;
isolate overlapping targets, concurrent runners, and retries unsafe on partial edits. See
[worktrees](worktrees.md) for snapshots and explicit integration. `features.plugins=false` stops
Codex's background plugin sync, which contacts github.com; `inherit` calls keep the user's setting
and usually report a harmless `Reaping leftover process group` warning. Restricted mode skips
`config.toml` and execpolicy rules, but Codex still loads the user's `CODEX_HOME/AGENTS.md` (or
`AGENTS.override.md`), the skills under `CODEX_HOME/skills` and `$HOME/.agents/skills`, project
`AGENTS.md` or `AGENTS.override.md` and `.agents/skills` from the Git root down to `cwd`, and
`<cwd>/.codex/skills`, plus managed layers. Memories load only with `features.memories`. The run
records these files as paths and digests, warns about user-level ones, and `configuration doctor`
names those. Set `instructions: 'none'` to run a call without the `AGENTS` files and the skill
listing: the child gets a private temporary `CODEX_HOME` holding only a copy of `auth.json` (a
refreshed token is written back under a lock) and, for a kept conversation, a link to the user's
`sessions` folder, `--config project_doc_max_bytes=0` and
`--config skills.include_instructions=false`. A prompt that contains `$skill-name` still loads that
skill from `$HOME/.agents/skills`, project `.agents/skills` or `<cwd>/.codex/skills`. It is rejected
with `inherit`, enters identity only as `'none'`, and drops guidance users may expect; pass needed
instructions in the prompt or explicit `config`. Custom providers need explicit `config` or an
inherited role. Authentication still uses `CODEX_HOME`. See
[harness isolation](harness-isolation.md); the workflow's own TypeScript remains outside this
boundary.

Codex keeps the conversation of a call until its step is over, so that the next attempt can
[go on with it](agent-calls.md#go-on-with-the-last-session) (`codex exec … resume THREAD_ID`). Such
a call gets databases of its own in a temporary folder, and runs without Codex's memories
(`features.memories=false`), also with `isolation: 'inherit'`; the call's own `config` can switch
them on. With `transcripts: 'off'` or `retry.session: 'fresh'` the adapter passes `--ephemeral`, and
nothing is kept. [Reviews](code-review.md#codex) do not go on with a session. quiet-choir separately
retains capped private attempt transcripts and saves `thread.started` IDs immediately; see
[streaming and attempt evidence](agent-streaming.md).

## Codex's own code review

`ctx.codex.review(id, { target, focus? })` runs Codex's built-in reviewer on commits and returns
typed findings. See [code review](code-review.md).

## Structured output and protocol

Object calls hand in their answer
[through the report tool](agent-calls.md#answers-checked-in-the-session), an MCP server that the
adapter adds with `--config`. Any root, tuples, records, loose objects and untyped values work. The
schema must convert to JSON Schema (no transforms, class values, maps, dates or bigints), or the
call fails before the agent starts, and its refinements must be synchronous. Each report costs one
more request to the model. `structuredOutput` has no effect on such a call, not even from a roster
entry.

The rest of this section up to the event protocol is about `answerBy: 'native'`, for
[many short calls](agent-calls.md#answers-checked-in-the-session). Such calls write JSON Schema to a
private temporary file, pass it via `--output-schema`, and remove the file after the call. The
default `structuredOutput: 'compat'` encodes ordinary Zod:

- Optional properties become required and nullable on the wire. Decoding removes null only when the
  original property was optional and did not allow null.
- Arrays, primitives, and unions at the root are wrapped in `{ value }` and unwrapped afterward.
- String-keyed records use arrays of `{ key, value }`; enum-keyed records (`z.record`) require every
  key, and enum-keyed partial records (`z.partialRecord`) send every key nullable and drop nulls on
  decode. A union that mixes a string-keyed record with an array fails before launch because both
  encode as arrays; wrap the variants in discriminated `z.object`s instead.
- Discriminated unions use `anyOf`; loose objects are closed on the wire (no extra keys requested).
- Tuples fail before launch in both modes; use a named object or a homogeneous array.
- Untyped values (`z.unknown()`/`z.any()`, including record values and array items) fail before
  launch in both modes, because Codex needs a type for every value; use a concrete type, or request
  a `z.string()` and parse it locally.

The original Zod schema validates decoded output. Refinements run only locally; state them in the
prompt. With `structuredOutput: 'strict'`, use an object root, required properties (use
`.nullable()` for missing values), and avoid records, loose objects, discriminated unions, tuples,
and untyped values. Exported `checkCodexSchema(schema)` returns incompatible JSON paths and fixes
without launching a process. `workflow validate` does not execute the body and cannot inspect these
call-site schemas. Codex enforces strict wire schemas; raw `.optional()` properties were rejected
before inference in the captured 0.157.1 probes. The default compat encoding handles `.optional()`
and the other shapes above; use strict mode only with native Codex schemas. An explicit mode is part
of identity; keep it stable for terminal-step replay. Claude requires an object root and receives
the original JSON Schema. Other Codex restrictions and compatibility transforms do not apply to it.

The adapter reads Codex JSONL: `thread.started` supplies the thread ID, `item.completed` with
`agent_message` supplies final text, and `turn.completed` is required for success. Exit zero plus
both final events and no `turn.failed` completes the step. Top-level `error` events (including
reconnect notices and notices after completion) are warnings when the turn succeeds. Inspect
`steps.<id>.warnings` in the saved run; the adapter retains the last 32 notices, each bounded to
2048 characters. They appear in loose result diagnostics without changing replay identity as keys
are added. `turn.failed` always fails with its own reason. Without `turn.completed`, the last
non-reconnect error is the reason, or the error explains the interrupted turn; bounded earlier
notices are appended. Nonzero exits, missing final text, and malformed protocol output also fail.
Agent stdout is parsed incrementally. `agent.progress` delivers bounded, lossy tool/status summaries
and `--progress` prints them to stderr; these are not individual token events.

Usage retains all five native counters: total input, cached input, cache-write input, output and
reasoning. Nonzero pass-through is captured from 0.157.1 against the local fake API. Reasoning is
included in output; the disjoint cache-write partition remains unverified, so `uncachedInput` is
null. Requested models are recorded without inventing an effective model. `costUsd` is null and
there is no native per-call USD cap. Pair the run-wide cost gate with an attempt cap; see
[usage and budgets](usage-budgets.md).

## Diagnosing a failure

Inspect the saved step error and verify authentication with `codex login status`. Protocol reasons
from stdout survive nonzero normal exits; a bare exit error means no usable reason was recovered.
Check the object schema and reproduce with the same flags when needed. Credentials-only repairs can
resume compatible runs.

For limit changes, retry policy, output caps, cancellation, and orphan recovery, use
[agent calls](agent-calls.md) and [operating a run](operating-runs.md). A noisy editing call can hit
the independent stream or retained-result cap after making file changes. Oversized recognized
command-output events can be skipped without discarding a later valid answer. Use `skipGitRepoCheck`
only for work outside Git.
