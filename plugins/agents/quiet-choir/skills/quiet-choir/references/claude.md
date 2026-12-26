# Claude Code calls

These are quiet-choir's `ClaudeOptions`, not the full Claude Code CLI surface or Claude's native
workflow API. Any agent host can use `ctx.claude`. This plugin does not install Claude Code;
`CliHarness` runs the first `claude` on PATH unless an embedding caller overrides the binary.

Read [agent calls](agent-calls.md) for result methods, shared options/defaults, grants, usage,
retries, identity, and process recovery.

## Claude controls

| Option                               | Meaning                                                                     |
| ------------------------------------ | --------------------------------------------------------------------------- |
| `tools`                              | Whole tool names to expose; a rule such as `Read(src/**)` is refused        |
| `allowedTools`                       | Exposed tools or rules on them, e.g. `Read(src/**)`; default: all exposed   |
| `disallowedTools`                    | Denied tool rules, e.g. `Bash(git push:*)`                                  |
| `permissionMode`                     | `dontAsk` (default), `acceptEdits`, or `plan`; bypass is unsupported        |
| `systemPrompt`, `appendSystemPrompt` | Role text supplied through private temporary files                          |
| `agent`, `agents`                    | Native agent name and definitions with required description/prompt          |
| `mcpServers`, `strictMcpConfig`      | Server-name mapping and exclusive explicit MCP configuration                |
| `settings`                           | JSON native settings; typed model/agent/permission/MCP aliases are rejected |
| `onPermissionDenied`                 | `warn` (default) or `fail`; raw calls override `defaults`; entries fix it   |
| `fallbackModel`                      | Model string or nonempty array, passed as a comma-separated chain           |

Agents, MCP and settings also use 0600 temporary files, removed in finally. Capability controls
belong on roster entries under `strictProfiles: true` (opt-in); native
agent/config/MCP/settings/escape/env controls are conservatively classified as exec access, which
needs a grant under `requireGrants`. Raw calls may supply role prompts and effort per call; a roster
entry fixes them. Each attempt records requested model/effort or `"inherited"`. All these semantic
values, including fallback models, must match for completed replay. Escape-arg paths fingerprint the
path string only.

The adapter defaults to
`claude --print --output-format stream-json --verbose --permission-mode dontAsk`. Each effect has a
session of its own. Claude keeps its conversation until the step is over, so that the next attempt
can [go on with it](agent-calls.md#go-on-with-the-last-session): `--resume OLD --fork-session`
copies it under a new ID, and turn and dollar limits start again. With `transcripts: 'off'` or
`retry.session: 'fresh'` the adapter passes `--no-session-persistence` instead. quiet-choir
separately retains capped private attempt transcripts by default. The requested UUID is derived from
the saved run salt, step ID and attempt; the observed ID is saved on first sight. Pass earlier
output explicitly in the prompts of later steps. See
[streaming and attempt evidence](agent-streaming.md).

Declare roles as roster entries and call them by name:

<!-- skills-check: fragment; reason: Roster module and workflow body shown separately. -->

```ts
// Roster module:
import { defineRoster } from 'quiet-choir';
import * as std from 'quiet-choir/std';

const roster = defineRoster({
  Scout: { ...std.claude.ReadOnly, maxTurns: 30, description: 'Reads source' },
  Fixer: { ...std.claude.Edit, onPermissionDenied: 'fail' },
});

// Inside run of a workflow that lists this roster:
const result = await ctx.roster.Scout.object('review', {
  prompt: 'Read src/index.ts and summarize the public API.',
  schema: z.object({ summary: z.string() }),
});
```

Claude Code drops an unknown `tools` name without an error. `workflow validate` and
`workflow execute` warn about a name in a roster entry or `defaults.claude.tools` that is neither a
known built-in nor `mcp__…`, and suggest the closest one. Fix the spelling. Do not grant exec for
it: an unknown name counts as exec access, so under `requireGrants` a typo shows as a missing exec
grant, and the refusal then names the tool.

## Claude Code's own code review

`ctx.claude.review(id, { target, focus? })` runs the built-in `/code-review` on commits and returns
typed findings. See [code review](code-review.md) for the oldest version that can do it, its limits
and what it refuses.

## Structured output and errors

Object calls hand in their answer
[through the report tool](agent-calls.md#answers-checked-in-the-session): the adapter adds an MCP
server and two hooks to those of the call, and Claude Code ends right after an accepted report. With
`answerBy: 'native'` they require an object-root schema instead, pass its JSON Schema, which has no
refinements, through `--json-schema`, and require `structured_output` in the result. Successful
terminal `result` envelopes have `subtype: success` and no `is_error: true`. Text calls read
`result`. The runtime parses and validates output against the original Zod schema. Native events are
consumed as they arrive, including events after `result`; `--progress` displays bounded activity
before exit. `onPermissionDenied: 'fail'` rejects reported denials and lists the denied tools. The
default warns and preserves the evidence.

The adapter parses stdout on both zero and nonzero normal exits. Saved errors retain reported
reasons, subtype, terminal reason, and API status when available, plus the exit code and bounded
stderr. Auth, API, turn-limit, and budget failures normally exit 1. Exit zero cannot override a
reported failure. A bare exit error means no usable protocol reason was recovered: check
`claude auth status`, the schema, and the same invocation's flags when reproducing manually.

`usage.costUsd` is Claude's `total_cost_usd`. Token categories and effective models come from
`modelUsage`, so total input includes uncached input, cache reads and cache writes. The historical
2.1.283 capture yields 22,605 input tokens, while the top-level block had only 19. Output includes
thinking. `byModel` and raw `reported` evidence survive alongside per-attempt usage, including
failures. Missing fields stay null. See [usage and budgets](usage-budgets.md) for totals, legacy
semantics and run-wide admission gates.

## Configuration and cancellation

The CLI retains native authentication and defaults to `--restricted --strict-mcp-config`.
User/project hooks, discovered MCP, project instructions, and user plugins/memory do not load
implicitly. Typed settings/MCP/plugin/prompt options opt content back in; managed policy remains. An
explicit inherited role selects project `.claude/` settings from `cwd`; headless Claude skips trust
prompts, so never use it on an untrusted checkout. Inherit also loads `CLAUDE.md`, rule, import and
auto-memory files of the user and the project, by default the project's `AGENTS.md` files when no
`CLAUDE.md` there holds text, and the skills, commands and agent definitions of the user, the
project and its `addDirs`. The run records them per `cwd` in `projectInstructions` as paths and
digests, with a kind of `claude-md`, `agents`, `rule`, `memory`, `skill`, `command` or
`agent-definition`, whatever tools the call has. Restricted calls load and record none, unless
`env.set` restores `CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD` for a call with `addDirs`. Other
inherited inputs, such as an output style that the settings select, or `AGENTS.md` files that they
load beside a `CLAUDE.md`, load without a record. See [harness isolation](harness-isolation.md) for
the full list, environment scrubbing, protected-write limits, and verified native behavior.

See [process lifecycle](agent-calls.md#process-lifecycle) for deadlines, output caps, signals, and
orphan recovery. A stopped call may already have edited files.
