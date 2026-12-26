# Rehearse before you pay

Set `QC_CHECKOUT` to the actual runtime checkout, not this plugin cache. The bundled example
commands below assume the checkout root as the working directory; use the workflow project directory
for your own files. This plugin supplies documentation, not executables.

Run the workflow body with free agent responses before launching installed CLIs. Validation alone
checks input/output schemas; rehearsal also reaches call-site schemas, IDs, options, JSON values,
and dynamic branches. The CLI uses the same source fingerprint for fixture and native execution.

```sh
node "$QC_CHECKOUT/bin/run.js" workflow validate examples/duet.workflow.ts --json
node "$QC_CHECKOUT/bin/run.js" workflow execute examples/duet.workflow.ts \
  --input '{"topic":"durable agent workflows"}' --dry-run --json > rehearsal.json
# Inspect the calls, prompts, schemas, argv, limits, warnings, and reached branches.
node "$QC_CHECKOUT/bin/run.js" workflow execute examples/duet.workflow.ts \
  --input '{"topic":"durable agent workflows"}' --run-id duet
```

`--dry-run` invokes no Claude/Codex executable, version discovery, or OS owner-identity probe. The
only processes it may start are read-only Git commands for worktrees, merges and
[review targets](code-review.md) (`git rev-parse` resolving a base, `git --version`, `git status`, a
merge target's checks and configuration reads; see [worktree isolation](#worktree-isolation)), a
merge preview's quarantined commands, and commands that the workflow declares `live: true`.
Checkpoint files live in a private temporary directory removed when the executor finishes. The
normal/default state directory is not created. Typechecking/importing still run normally. **Local
callbacks and top-level workflow code execute for real.** Temporary checkpoints do not undo their
filesystem, subprocess, network, or external effects. Stub named local effects when needed:
`--stub-steps 'publish/**' --stub-steps 'notify/*'`. These patterns match fully qualified IDs; `*`
stays within a segment and `**` crosses segments. Matched callbacks, file reads/writes and poll
observers receive synthesized results through their original Zod validation (a matched poll
completes without calling its observer); unmatched callbacks run normally. To give the output of a
step yourself, use [step outputs](#step-outputs) in a fixture file. Commands (`ctx.exec`) never
spawn unless they are declared [`live: true`](#live-commands): they are synthesized from their
schema unless the fixture file has a matching exec rule (see [command fixtures](#command-fixtures)).
The same holds for commands a local callback or poll observer runs through `context.exec`, and for
each check of a [command poll](waits.md#command-polls), whose output is synthesized from its
`output` schema. Decisions (`ctx.decide`) never call their provider (see
[decision fixtures](#decision-fixtures)). Durable sleeps complete immediately. Rehearsal preserves
capability/roster validation and, under `requireGrants`, still requires declared grants.

## Live commands

`live: true` keeps one command real under a dry run. Use it when the synthesized empty stdout would
stop the rehearsal or hide the plan, as with `git rev-parse HEAD` before a SHA schema, or a listing
that the workflow fans out over:

<!-- skills-check: fragment; reason: reads of a workflow body; ctx and std come from the surrounding workflow. -->

```ts
const base = await std.exec.head(ctx, 'base', { live: true });
const files = await std.exec.changedFiles(ctx, 'files', `main...${base}`, { live: true });
```

`ctx.exec`, `ctx.exec.json`, the `std.exec` helpers, the `context.exec` of a step callback or a poll
observer, and a command poll accept it. A command with a `worktree` refuses it, also inside a step
that has one, because a dry run makes no checkout to run it in. You declare that the command only
reads: nothing checks it. A Git subcommand is not read-only by its name. `git diff` and `git log`
write a file with `--output`, `git grep -O` starts a program, and `git diff` and `git show` run the
text converters that the repository's configuration names. In a partial clone, any command that
needs file contents Git has not fetched, such as `git diff`, fetches and stores them. Never build a
live command's argv from data you have not checked. A live command always runs for real in a dry
run: a matching exec rule does not answer it, is not counted for it, and is reported as stale.
Without `--dry-run`, `live` changes nothing, so an exec rule answers the command as usual. It is not
part of the step's identity. A step or poll that `--stub-steps` or a [`steps` entry](#step-outputs)
replaces runs no command, live or not.

`std.exec.assertClean` is live by default, so a dry run stops at a changed checkout as the real run
does. It turns rename detection off, because in a partial clone that makes `git status` fetch file
contents. To rehearse from one, pass `live: false`, or stub the step: `--stub-steps clean`.

## Fixtures

`--harness cli` is the default. `--harness fixture:./fixtures.json` uses this versioned format:

```json
{
  "version": 1,
  "calls": [
    { "step": "triage", "output": { "severity": "high", "files": ["a.ts"] } },
    { "step": "review/2", "attempt": 1, "error": "simulated failure", "kind": "timeout" },
    { "step": "review/*", "harness": "codex", "output": { "findings": [] } },
    { "step": "summary", "text": "Looks fine.", "usage": { "costUsd": 0.01 } }
  ],
  "unmatched": "error"
}
```

Rules use first-match order, with optional harness and cumulative attempt filters. Exactly one of
`output`, `reports`, `text`, and `error` is required. `output` is the answer of a typed call, while
a string output on a text call stays plain text. `text` is the raw adapter response, which only a
typed call with `answerBy: 'native'` parses as JSON. Missing usage fields become null. Results still
pass normal parsing, Zod validation, and checkpointing; stale fixtures fail at their named step.
Missing rules fail with the step, harness, and attempt unless `unmatched` is `synthesize`. Unmatched
calls and synthesis gaps reject as configuration errors and are never settled or retried, while a
rule's `error` simulates a settleable invocation failure. An optional `kind` (an `ErrorKind`, such
as `timeout`, `rate-limit`, `overloaded`, `network` or `invalid-request`; it requires `error`) gives
that failure a category: the call rejects with a `HarnessError` of that kind and the same
`Step <id>: <error>` message, so `retry.on` filters, `StepError.kind` and branches on it can be
rehearsed. Without `kind` the failure is `unknown`, as before.

For a typed call a rule plays the agent, and its answer goes through the same checks as a real one.
`output` is its one report. `reports` lists several, so
`"reports": [{ "items": [] }, { "items": [{ "id": "T1" }] }]` rehearses a correction; on any other
call it is a configuration error. `"error": "No access.", "kind": "declined"` is an agent that
declines, and `text` is one that only writes a message, which fails with kind `no-report`. A dry-run
resume needs no rule for a step that a
[saved report](agent-calls.md#what-a-resume-does-with-a-saved-report) finishes.

Fixture execution writes ordinary durable records. Use `--dry-run --harness fixture:./fixtures.json`
for temporary state, immediate sleeps, and synthesis of unmatched calls regardless of the file's
`unmatched` setting. Fixture overrides can direct branches and supply data that synthesis cannot.

A run under `--harness fixture` that completes warns, on stderr and in the result's `warnings`,
about exec rules, decision entries and agent rules it never used, by their index in their own file.
A run that `tick` completes does not report them. Usage is counted per process, so after a resume
the rules for steps replayed from a checkpoint are listed too. A failed or suspended run warns about
none. A dry run lists them in its report.

Export successful agent outputs, command results and decisions from a completed run without
importing its workflow or acquiring its lock:

```sh
node "$QC_CHECKOUT/bin/run.js" workflow fixtures duet --json > fixtures.json
node "$QC_CHECKOUT/bin/run.js" workflow execute edited.workflow.ts \
  --dry-run --harness fixture:./fixtures.json --json
```

Export skips local/sleep effects. It keeps completed agent outputs, which retain harness and usage
but do not pin an attempt number, and agent failures as `error` rules with their original `kind`
(except `unknown`, `cancelled` and `configuration`), all in execution order. That covers settled
failures (`onError: 'return'`) and failures the workflow absorbed, such as a body `try/catch` around
an agent call or a settled map item, which leave the step `failed` in a completed run. A replayed
rule always rejects with a `HarnessError` of the recorded kind, so failures the runtime classified
from other error classes, such as local output validation (`schema`, which originally threw
`ZodError` or `SyntaxError`) or plain process or idle-timeout errors, keep their kind but not their
error class. Workflow code that must replay faithfully should branch on `kind` rather than
`instanceof`. Completed commands become `exec` rules in execution order, keyed by full step ID, the
full argv as `argvPrefix` (omitted for a shell command), and the recorded `envSha256` and
`inputSha256`; environment overlay values and stdin are never read or written, only those digests. A
structured command exports its parsed value as `json`; a plain one exports `stdout`, plus `stderr`
and `code` when they are not empty or zero and `truncated: true` when its output was cut (a cut
stream is `{ head, tail, omittedBytes }`, as in the result). A command failure the run settled
(`onError: 'return'`) or absorbed (a step left `failed` in a completed run) becomes the same kind of
rule when a command result can reproduce it: an exit code outside `okExitCodes`, an `exec.json`
accepted nonzero exit whose stdout is not JSON (kind `process`), or an `exec.json` stdout that did
not parse or match its schema (kind `schema`). The rule carries the exit `code`, the recorded stderr
as `stderr`, `truncated: true` when a plain command's output was cut, and either the failure's
`parsed` value as `json` or the recorded stdout as `stdout` (complete pretty-printed JSON under 2048
characters keeps its bytes). The recorded output of a stream is its text, or, past 2048 characters,
its head, its tail and the number of bytes between them, with `truncated: false` when the capture
itself was complete. The replay sends that result through the same exit-code and schema checks, so
the settled error or thrown `ExecError` has the same message, kind, code, signal, `truncated`,
heads, tails and `parsed`. Long pretty-printed JSON replays compact (its `stdoutHead` and
`stdoutTail` differ in whitespace), output rebuilt from `parsed` uses the checkpoint's sorted key
order (a schema failure's message can list its issues in a different order), and a replayed
`ExecError` reports `durationMs: 0`.

Every other command failure becomes an [exec error rule](#command-fixtures): a command that could
not start, a timeout, a signal kill, an `output-limit` failure or a custom runner's own error. It
carries the recorded message as `error`, the `kind` unless it is `process`, and in `diagnostics` the
exit code, signal, recorded output, `truncated`, `started` and a settled failure's `parsed`, each
only when the record has it. The replay fails with the same message, kind and diagnostics. An
`exec.json` failure whose result could replay differently gets an error rule as well: one without
`parsed` whose stdout may have been cut (its head fills all 1024 characters, or, in a record from
before schema revision 23, its tail does), an exit failure recorded as `truncated`, and a `parsed`
over 16 KiB in compact form. The latest attempt's recorded `failureOrigin` tells rejected results
from other failures, not its message; only attempts recorded before schema revision 22 go by their
text. An absorbed configuration error, such as a missing process runner, gets no rule, because a
rule would replay as a failure that can settle.

When the run has any completed, settled-failed or failed command, export also sets
`"commands": "fixture"`, even when none produced a rule, so a replay whose argv or inputs drift, or
that reaches a command without a rule, fails at that step instead of running the real command;
shorten `argvPrefix` or drop a digest by hand when a value legitimately changes per run. A run
without commands exports exactly as before. It does not modify the source checkpoint.

A [`guardFile`](commands-files.md#guarding-a-mutation) that ran its body again after a used-up usage
window, an overloaded provider, a lost connection or an expired login exports the rules of every
round. The failed call of an ended round is an error rule, so a fresh rehearsal stops there. Before
you rehearse, delete the rules of the ended rounds and remove `round-<n>/` from the step IDs of the
last one.

Steps inside an `onError: 'return'` child frame export like any absorbed failure: the frame settles
its error but leaves each failed step `failed`, so its rules appear under frame-prefixed step IDs
(`c/probe`, `c/inner/probe`). A replay, `--dry-run` or fork reruns the frame body against them and
the frame settles with the same kind, message and `stepId`. The general export limits still apply:
`attempts` comes from the replayed step and can differ; a command with no rule fails the run at that
step instead of settling the frame; a step a `cancelSiblings` map in the frame cancelled gets no
rule, so a replay that reaches it fails as unmatched.

Commands a step callback or poll observer ran through `context.exec` (and each command-poll check)
are exported too, from the parent's `innerCommands` record: a step's latest settled attempt, or the
observation that completed a wait. Each rule's `step` is the parent's ID, with the full argv as
`argvPrefix` (none for a `{ shell }` command) and the recorded digests; environment values and stdin
are never stored. The record does keep the raw stdout and stderr, up to 1 MiB per attempt, even when
an `exec.json` schema parsed only part of it, so output a command prints, including secrets, can be
stored in the checkpoint and journal and exported into the fixture file; keep secrets out of command
output. The rule carries the raw result (`stdout`, plus `stderr` and `code` when not empty or zero
and `truncated: true` when it was cut), so a replay runs the same `okExitCodes` and `exec.json`
schema checks and inner failures, thrown, caught or returned, replay the same way. A rule gets
`call` only when another recorded command of the parent meets its filters (the same argv prefix, or
any command for a shell rule, with equal digests), so two identical `gh pr checks` get calls 1 and 2
and a unique command gets none. No rule pins an attempt. A poll exports only its terminal check, so
a replay completes on its first check (`checks: 1`) under `--dry-run`, suspend mode or
`--wait-mode block`; an observer whose terminal argv depends on `previous` can fail as unmatched and
needs a hand-written rule. Waits that ended by deadline or signal, failed waits and asks export no
inner rules. A command whose runner gave no result (a spawn failure or a timeout) gets an error rule
with its kind, message and `started`, but not a timeout's signal or partial output. A cancelled one,
one of kind `configuration` or `unknown` (a configuration error in older records) and a result with
a signal or no exit code get no rule. Recording keeps at most 256 commands and 1 MiB of stdout plus
stderr per parent attempt, and 16 MiB of that output per run, as a contiguous prefix with the rest
counted as `omitted`; export warns about each parent it cannot cover and emits rules for the prefix,
each with `call` when the record is incomplete, so an omitted command matching a retained rule's
filters fails as unmatched. A parent with any recorded inner command sets `"commands": "fixture"`.
Runs recorded before schema revision 15 have no inner command records.

Completed `ctx.decide` steps export as `decisions` entries keyed by full step ID, with their
`answers`, the served `model` when one was recorded and the last attempt's known token counts as
`usage`. A settled (`onError: 'return'`) or absorbed decision failure exports as `{ error, kind }`:
the message without its `Decision provider <name>: ` prefix, which the replay adds again, and the
kind except `unknown`, so export, replay and export give the same file. Some edges are lossy: a
failure that was not a `DecisionError` (such as a custom transport's plain `Error`) replays with the
prefix added; a replayed `schema` failure keeps its kind and message but not the original raw body
or issues; and a failed attempt's token counts and served model, the provider's other `usage` fields
and the attempt count are not kept. A decision failure the workflow caught that was a fatal
`ConfigurationError`, such as a transport factory that threw, exports no entry, so its replay under
`--harness fixture` meets an unmatched decision, which is fatal configuration as the original was,
instead of an error entry that `onError: 'return'` would settle; that is read from `failureOrigin`
too, so another library's error named `ConfigurationError` exports as an ordinary failure. A run
without decisions exports no `decisions` key.

## Command fixtures

The same file can answer `ctx.exec` and `ctx.exec.json` with an optional `exec` array, so a workflow
whose branches come from command output (CI checks, `gh` queries) rehearses the path real execution
takes:

```json
{
  "version": 1,
  "calls": [{ "step": "fix-*", "output": { "fixed": true } }],
  "exec": [
    { "step": "prepare", "json": { "pr": 7, "headRefOid": "abc123" } },
    {
      "step": "gate-*",
      "argvPrefix": ["gh", "pr", "checks"],
      "occurrence": 1,
      "json": { "state": "failure", "headRefOid": "abc123" }
    },
    { "step": "gate-*", "json": { "state": "success", "headRefOid": "abc123" } },
    { "step": "merge", "argvPrefix": ["gh", "pr", "merge"], "stdout": "merged\n" }
  ],
  "commands": "fixture"
}
```

Exec rules are first match, separate from agent `calls` and numbered in their own index space. A
rule matches a command when every filter it has holds: `step` (the same glob as agent rules),
`argvPrefix` (leading argv elements, compared exactly; a rule with a prefix never matches a
`{ shell }` command), `op` (the command's label), `envSha256` and `inputSha256` (the digests the
step's exec summary records), `attempt` (cumulative, so a retry can see a different answer),
`occurrence`, and `call`. A rule's occurrence is the one-based position of the step among the
distinct step IDs that met its step, argv, op and digest filters so far; every rule counts every
command, so it does not depend on earlier rules, and retries keep their occurrence. Above, `gate-1`
gets `failure` and `gate-2` `success`. Occurrences count only commands that reach the process runner
in this process: steps replayed from a checkpoint never do, and concurrent commands count in launch
order, so prefer full step IDs for a run you will resume. A command from a callback's or observer's
`context.exec` matches by its parent step or wait ID. All of one parent's commands share its
occurrence, so tell them apart with `call`.

`op` matches the command's `op` label exactly: the `op` in the `meta` option of `ctx.exec`, of
`context.exec` or of a command poll's `commandOptions`. A command without the label never matches.
The reads of [`quiet-choir/github`](github.md) carry one, and so do the reads of its waits, so a
rule can name a read instead of spelling its GraphQL query, which a later version may change:
`{ "step": "review", "op": "codeScanning.alerts", "json": [] }`.
[Rehearsing GitHub waits](github.md#waits-under-rehearsal) lists the op of each read.
`workflow fixtures` writes `argvPrefix`, never `op`.

`call` (a positive integer) selects the nth command of one parent. For a command issued through
`context.exec` it is the one-based position among the commands that met the rule's step, argv, op
and digest filters for the same parent ID and attempt, in this process. Like occurrence it is
counted per rule, so it does not depend on earlier rules, and with `argvPrefix` or `op` it counts
only the matching commands (the second `gh pr checks`, even with other commands in between). It is
per attempt: a retry reruns the callback, so its first command is call 1 again; combine `call` with
`attempt` to give a retry its own answers. A poll observation always runs as attempt 1, so a wait's
count keeps growing across its checks, and each check of a command poll is one call. A `ctx.exec`
effect runs exactly one command per attempt, so its call is always 1: `call: 1` matches it,
`call: 2` never does (and is reported stale). `occurrence` still chooses the parent and combines
with `call`. Like occurrences, calls count only in this process: concurrent commands count in the
order they reach the process runner, a `live: true` command kept real under `--dry-run` is not
counted, and a poll that suspends and is checked again in a new process (`tick`, `resume`) starts
again at call 1. A dry run checks a poll several times in one process (see
[repeated poll checks](#repeated-poll-checks)), so such rules answer its successive checks under
plain `--dry-run`:

```json
{
  "version": 1,
  "calls": [],
  "exec": [
    {
      "step": "ci",
      "argvPrefix": ["gh", "pr", "checks"],
      "call": 1,
      "json": { "state": "pending" }
    },
    {
      "step": "ci",
      "argvPrefix": ["gh", "pr", "checks"],
      "call": 2,
      "json": { "state": "success" }
    }
  ]
}
```

Here the poll `ci` sees `pending` on its first check and `success` on its second.

Exactly one of `json` (serialized as stdout), `stdout` and `error` is required. A result rule takes
`stderr`, default empty, `code` (0-255), default 0, and `truncated`, for output that was cut.
`stdout` and `stderr` are text, or the `{ "head": "…", "tail": "…", "omittedBytes": 5120 }` of a
stream longer than its cap, which makes `truncated` true by default. The result then goes through
the step's usual checks: a code outside `okExitCodes` fails like a real exit (kind `process`), and
`ctx.exec.json` parses and validates the stdout with its schema. A truncated result completes a
plain command as it is, and fails `ctx.exec.json` and `overflow: 'fail'` with kind `output-limit`.

An error rule (`error`: the message, plus an optional `kind` and `diagnostics` that require `error`;
the rule's own `stderr`, `code` and `truncated` are refused beside it) simulates a command with no
result, such as a missing binary or a timeout. It matches like any rule (filters, first match,
occurrence and call counting) and the command rejects immediately with an `ExecError` of that `kind`
(default `process`, not the `unknown` of agent rules, because the real runner reports unclassified
failures as `process`) whose message is the `error` text verbatim, with no `Step <id>: ` prefix.
Without `diagnostics` the error has a null `code` and `signal`, no output and `truncated: false`,
and does not say whether the command started. `diagnostics` sets any of `code`, `signal`, `stdout`,
`stderr`, `truncated`, `started` and, for `ctx.exec.json`, `parsed`, such as
`{ "signal": "SIGTERM", "stdout": "FAIL a.test.ts", "started": true }` for a timeout or
`{ "started": false }` for a missing binary. The duration is always 0. `retry.on` (`transient`
covers `timeout`), `onError: 'return'` and `try/catch` then behave as with the real runner, so
`{ "step": "gate-*", "attempt": 1, "error": "timed out", "kind": "timeout" }` followed by a `gate-*`
result rule rehearses a retry that recovers.

A command no rule matches is synthesized under `--dry-run` and runs for real under
`--harness fixture`. With `"commands": "fixture"` it instead fails at its step as a configuration
error, naming the step, the JSON argv, the `op` when there is one and the attempt; it is never
retried or settled. Unlike `unmatched`, which `--dry-run` overrides, `commands: "fixture"` is
honored under `--dry-run`, because its purpose is to forbid synthesis.

Under `--harness fixture` without `--dry-run`, matched commands are answered without spawning
through `RunOptions.execRunner`; worktree Git operations always use the real process runner, so
isolated worktrees are still provisioned. `--dry-run` routes the same way: its synthesizing runner
is the `execRunner`, and the real runner serves only commands declared `live: true` and the
read-only Git described below. A callback's `context.exec` and each command-poll check follow the
same `execRunner` route. Under `commands: "fixture"` worktree Git is unaffected, because it never
goes through exec rules. `guardFile`'s baseline and restore helpers are ordinary exec effects too,
so under `commands: "fixture"` they need rules (for example a `**/baseline` step glob). Commands are
not per-harness: a named `--harness name=fixture:FILE` file with `exec` or `commands` is refused;
put them in the global `--harness fixture:FILE`.

## Decision fixtures

A `ctx.decide` call never reaches its provider under `--dry-run` or `--harness fixture`, so a
workflow that decides rehearses without a base URL, a token or any `decisions.<name>` configuration:
the provider's transport factory is never called. The global fixture file answers decisions in an
optional `decisions` object keyed by exact, fully qualified step ID (not a glob); the same entry
answers every attempt of its step:

```json
{
  "version": 1,
  "calls": [],
  "decisions": {
    "triage/route": {
      "answers": {
        "refund": { "noul": 0.2 },
        "team": {
          "choice": "billing",
          "probabilities": { "billing": 0.9, "support": 0.1 },
          "confidence": 0.8
        },
        "urgency": {
          "score": 1.4,
          "probabilities": [0.1, 0.4, 0.5],
          "legend": ["low", "mid", "high"],
          "confidence": 0.7
        }
      },
      "model": "jev-1.13.0",
      "usage": { "inputTokens": 120, "outputTokens": 12 }
    },
    "triage/escalate": { "error": "busy", "kind": "rate-limit" }
  }
}
```

An entry is either `answers` by question name, in the shape the step records and returns
(`{ noul }`, `{ choice, probabilities, confidence }` or
`{ score, probabilities, legend, confidence }`), with an optional served `model` and token `usage`,
or `error` with an optional `kind`; anything else is refused when the file is read. Answers go
through the same validation as a live response. The step translates them to the wire shape,
inferring each answer's `type` from the one headline field it carries (`noul`, `choice` or `score`),
and checks that every question is answered, choices are among the options, probabilities are
complete and sum to one, legends equal the levels and each answer's type matches its question. A
stale entry, such as an option that no longer exists or a question that changed kind, therefore
fails its step with a `DecisionError` of kind `schema`, with the issues and the translated body on
the attempt, like a live rejection. The recorded output's `model` is the entry's (null when absent),
and the attempt's usage is reported under the provider and that model, as a live attempt's is. An
`error` entry fails every attempt with a `DecisionError` of that `kind` (default `unknown`) and the
message `Decision provider <name>: <error>`, so `retry.on`, `onError: 'return'` and a `try/catch` on
`error.kind` behave as they do for a live failure; each failed attempt counts in usage with unknown
tokens. The `kind` `configuration` is refused when the file is read: configuration failures are
fatal and never settled or retried, while an entry replays an ordinary failure.

Under `--harness fixture`, a decision without an entry fails the run with a configuration error
naming the step, provider and attempt. It is never retried or settled, even under
`onError: 'return'`, and never falls through to the live provider. With `"unmatched": "synthesize"`
it is synthesized instead. Under `--dry-run` every decision without an entry is synthesized,
whatever the file says: the step schema's one-hot defaults pick the first option and the lowest
level with confidence 1, a noul answer is 0 and the model is null, and a warning notes that a branch
on the answers can differ from a real run. A `--stub-steps` match or a
[`steps` entry](#step-outputs) on a decision step still wins: the step is listed in `stubbedSteps`,
not in `decisions`, and its entry is reported stale. Decisions are keyed by step, not by harness, so
a named `--harness NAME=fixture:FILE` file with `decisions` is refused; put them in the global
`--harness fixture:FILE`. A fixture run records harness kind `fixture`, so a live resume still needs
`--allow-harness-change` before it reuses fixture-answered decisions. A decision's identity
(`decision/2`) is the same whether a fixture or the provider answered it.

## Step outputs

`--stub-steps` synthesizes the output of a local step from its schema. For a schema with a pattern,
such as `std.types.Sha256`, there is nothing to synthesize, and the output also decides which branch
the rehearsal takes. The global fixture file can give the output instead, in an optional `steps`
object keyed by exact, fully qualified ID (not a glob):

```json
{
  "version": 1,
  "calls": [],
  "steps": {
    "publish/write": {
      "output": "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08"
    },
    "ci": { "output": "green" }
  }
}
```

An entry also stubs its step, so it needs no `--stub-steps`, and it wins over a pattern that
matches. It covers what `--stub-steps` covers: a local step (also one with a `worktree`), a file
read or write, a decision step, and a poll or wait with a poll, whose `output` is the final value.
The callback or observer does not run. The step's own schema validates the output, so a stale entry
fails the step with kind `schema`. Every attempt gets the same output.

`steps` works only with `--dry-run`, as `--stub-steps` does. A real run would save the canned output
and skip the effect, so it refuses a file that has entries. A named `--harness NAME=fixture:FILE`
file with `steps` is refused too. `workflow fixtures` exports no `steps`, because the callbacks of
local steps run for real in a rehearsal.

## Repeated poll checks

A dry run checks each poll, observer or command form, back to back in one process until a check is
terminal or the poll has had five rehearsed checks. No real interval is slept: each check runs on a
virtual clock at the moment a live run would wake for it, which is its next check time, or the
wait's deadline when that comes first. A deadline that falls within those checks therefore resolves
the wait `{ by: 'deadline' }` after the checks a live run would make: `every: 30_000` with
`timeoutMs: 45_000` checks at 0 s, 30 s and 45 s, then resolves by deadline. The virtual clock moves
only the wait's progress (the outcome's `at`, `nextCheckAt`, `lastError.at`, the deadline test and
an `onError` retry), and the time an observation really takes counts on it: a check that starts at
30 s and observes for 20 s completes at 50 s and schedules the next check from there. A deadline
reached during a check's observation cuts it short and resolves the wait by deadline, as in a live
run. Step timestamps keep real time, and `observeTimeoutMs` still bounds each observation in real
time, because the observer really runs. An observer that calls `Date.now()` itself also sees real
time; the [GitHub waits](github.md#waits-under-rehearsal) use the virtual time for their grace and
settle windows.

Every check runs the observer again and synthesizes or answers its commands again. A poll that never
turns terminal makes five observations and lists five `commands` entries for each command it runs
per check, a local observer's side-effect-free reads run five times, and a `live: true` command runs
for real on every check. A poll still nonterminal after its fifth check stops there: `warnings`
names the wait and the limit, followed by the usual note that the rehearsal stopped at an unresolved
external wait, and the rehearsal suspends. This also holds under `--wait-mode block`, which used to
keep polling in real time. The limit is fixed and counts only the checks made in this process, so a
resume preview of a run that already polled gets five more. To rehearse a longer path, answer the
checks with exec rules (`call`, as in [command fixtures](#command-fixtures)) so the poll turns
terminal within five, stub the wait with `--stub-steps`, or start a real run. Signals are never
fabricated, so the inbox stays empty for every check. An embedder observes the limit through
`RunOptions.rehearsal.onPollLimit`.

## Worktree isolation

Dry-run synthesizes every worktree effect. A Claude or Codex call with `worktree: true` or
`worktree: { base }` is planned and recorded in `calls` like any other, with `cwd` set to an
absolute placeholder directory under the worktree cache root (on a resume, the root the copied
ledger pinned) that is never created, and returns an unchanged change
`{ base, commit: null, ref: null, files: [] }`. Nothing prepares the directory: no ignored files are
copied, and neither the hook `worktree.created` nor `worktrees.setup` runs. The report says what the
real run would do ([new checkouts](worktrees.md#prepare-new-checkouts)). If waft would have to copy
files and is not on PATH, the rehearsal fails at its first new checkout, as the real run does.
`ctx.merge` over unchanged changes returns the no-op integration a real run would compute,
`{ base, commit, merged: [], conflicts: [] }`, with `base` and `commit` the existing target branch
or `HEAD`. Step IDs and fingerprints are those of the real run, except on a `ctx.worktree` handle,
whose ID differs in every run.

`ctx.worktree` returns a placeholder handle at the base a real one would pin. Every effect on it is
planned in its directory, which is never created, and leaves its tree as it is, so `ctx.merge` of
the handle integrates nothing. When a dry-run resume replays a real handle, effects on it leave its
latest recorded snapshot, as real effects that change nothing do. A handle of another run fails with
the real run's error.

A command with a `worktree` is answered by a fixture rule or from its schema, like any command, and
its `cwd` in `commands` is the placeholder directory. A local step's callback would find no
directory there. So a step with a `worktree` fails with a configuration error, before its callback
runs, unless `--stub-steps` matches it or a [`steps` entry](#step-outputs) has its output.

A dry-run resume or fork reaches `ctx.merge` with real inputs when it replays or reuses a completed
isolated step that captured a commit, or replays a `ctx.worktree` handle (resolved from the copied
run's ledger, with the real ownership check). Such a merge is previewed with the real integration
code, so `merged`, `conflicts` and an `onConflict: 'fail'` error match what a real merge would
report. The first preview creates a temporary object directory (`quiet-choir-rehearsal-objects-*`
under the system temporary directory) with the repository's objects as a read-only alternate; from
then on every rehearsal Git command writes objects only there, runs only `rev-parse`, `merge-base`,
`merge-tree`, `commit-tree`, `diff-tree` and `var`, and cannot update a ref. Later steps of the same
rehearsal can use the preview commit, for example as an isolation base, and a preview into a
`branch` or `checkout` target builds on earlier previews into the same target in the same rehearsal,
as the real merges would after moving it (a `ref` target moves nothing, so its previews do not
chain). A no-op preview into a missing branch counts, since the real merge creates the branch;
concurrent previews run one at a time in call order, as real merges do; and a later fresh isolation
based on `HEAD` or on such a branch starts from its previewed tip. The directory is removed when the
rehearsal ends (a killed process can leave it behind), so the preview `commit` no longer exists
afterwards; it is dated at the rehearsal attempt's start, so it also differs from a later real run's
commit. A preview records no merge preparation and pins, publishes or locks nothing.

A preview into a `checkout` target also looks for an untracked or ignored file where the merge adds
one, because Git refuses the real fast-forward then. It fails with a message of its own that names
the files. A settled failure has the reason `publish-refused` and the target `HEAD`, as in a real
run.

A merge that already failed or was interrupted may have recorded its preparation: the base, the
inputs, the date, the commit identity and perhaps the result. A resume continues from that record,
wherever `HEAD` or the target is now, and so does its preview (`baseSource: 'recorded'`). It returns
the recorded result, or computes it from the recorded values, so its `commit` is the one the real
resume creates or already created. It then makes the real checks before publication: a target that
moved since, a checkout on another branch and a dirty checkout fail with the real run's error.

Without a resolvable repository, a preview fails with a configuration error. So does a preview while
any custom merge driver (`merge.<name>.driver`) is configured, or while `merge.renormalize` is set
and any clean, smudge or process filter (`filter.<name>.clean`, `.smudge` or `.process`) is
configured: `merge-tree` would run that command, and it could write outside the quarantine, so the
first preview reads this configuration with read-only `git config` before any merge and refuses
instead of merging differently from the real run. Rehearsal Git runs with `GIT_NO_LAZY_FETCH`, so it
never fetches a missing object from a partial clone's promisor remote, but only Git 2.44 or later
honors it: merge previews of captured commits in a partial clone (`extensions.partialClone` or a
`remote.<name>.promisor` is configured) need Git 2.44 or later. So does any `git status` read (the
dirty-source check or a `checkout` target's check), and since `git status` recurses into submodules,
any of which can be a partial clone, so does that read whenever a submodule is populated (the index
has a gitlink whose `<path>/.git` exists, whatever the submodule's configuration says), whether or
not the submodule is a partial clone; a merge preview is not refused for submodules, since
`merge-tree` does not recurse into them. The rehearsal lists that configuration (or, for submodules,
the index with `git ls-files --stage -z`) once and, when it finds one, reads `git --version`, before
the first `git status` read and before the first such preview looks up any input commit; on older
Git, the read or preview fails with a configuration error and never runs.

The base is resolved once per revision with `git rev-parse` through the real process runner. The
runtime refuses every other Git command under rehearsal before it reaches the runner, apart from an
exact list of reads (`git --version`;
`git status --porcelain --untracked-files=normal --no-renames`, or `no` for a merge target, run with
`GIT_OPTIONAL_LOCKS=0` so it never refreshes the index, and never in a partial clone or with a
populated submodule on Git older than 2.44; a merge target's `git check-ref-format`,
`git worktree list --porcelain -z` and `git symbolic-ref -q`; the partial-clone configuration read
and the `git ls-files --stage -z` index listing that finds submodules; and a merge preview's
merge-driver and filter configuration reads, its `git merge-base --is-ancestor`, and the
`git diff-tree` and `git ls-files --others` that find untracked files in its way) and a merge
preview's quarantined commands, so in a dry-run the runtime never creates refs, worktrees, cache
directories, repository objects or lock files. A [live command](#live-commands) is the exception: it
reaches the real runner, and what it writes or fetches is up to you. An unresolvable base, a
repository with no committed `HEAD`, or an isolated `cwd` outside the repository fails with the
configuration error a real run reports. Outside a Git working tree, or when Git cannot run, a
placeholder of forty zeros stands in for the base, with a warning that the real run fails. A dry-run
resume of an interrupted real attempt reuses its recorded base.

Before the run has a worktree ledger, the first effect with a `worktree`, `ctx.worktree` or merge
makes the checks a real run makes when it creates one: Git older than 2.38 and a cache root inside
the checkout (after existing symlinks are resolved, as a real run resolves them) fail with the real
configuration error, and a source checkout with uncommitted or untracked changes records the real
warning in `worktreeWarnings`. A dry-run resume of a run that already has a ledger skips them and
keeps the cache root the ledger pinned, whatever `worktrees.root` now says, as the real resume does;
when that asks for another root, it records the real warning in `worktreeWarnings` too. Every merge
without a recorded preparation, a no-op included, first makes the real merge's target checks: a
`branch` target with an invalid name, one checked out in any worktree (the current checkout
included; use `target: 'checkout'` for it) or a symbolic ref, and a `checkout` target with
uncommitted changes to tracked files fail with the real run's error. The worktree listing waits only
for other runs in the same process, not for the repository's lock file, so a `git worktree add` in
another process can rarely make it fail. Like the real check, `git status` may run a configured
clean filter, such as git-lfs, on a file whose timestamps changed.

A branch that depends on a captured change, such as `if (edit.worktree.commit)`, takes the unchanged
path in rehearsal, so a workflow that publishes only what was captured stops before it publishes. To
reach that path, rehearse with a fixture harness in a temporary repository.

## Synthesis and report

A schema's JSON Schema `default` (from `.default()` or `.meta({ default })`) is the sample when it
validates; otherwise synthesis follows the type. Enums take the first value. Strings use
`dry-run:<stepId><json-pointer>`, adjusted for length bounds; numeric samples start at their lower
bound (otherwise zero, adjusted for upper bounds), booleans use false, nullable values prefer a
populated branch, and arrays contain `max(minItems, 1)` items. Objects fill their declared fields,
including optional fields; union order determines the first satisfiable populated branch. Local
references and object intersections are supported. Samples are bounded to avoid unbounded recursive
schemas or oversized allocations.

Unsatisfied constraints, including patterns/formats, fail with a step ID, output JSON pointer, and
the section of the fixture file that can hold the output: `calls`, `exec`, `decisions` or `steps`.
This is a deterministic sampler, not a solver for every schema. Original Zod validation remains
authoritative. Custom refinements warn because JSON Schema cannot represent their code: a workflow's
refinements produce one warning listing the affected step IDs (the first ten, then a count), while
the built-in `quiet-choir/github` completeness checks and the `ctx.decide` answer checks, which
synthesized answers satisfy, raise none (a decision is synthesized when `--stub-steps` matches it
and no `steps` entry does, or without an entry under `--dry-run`; see
[decision fixtures](#decision-fixtures)); a choice or score answer's default is a one-hot
distribution on its first option or level, with confidence 1. Transforms and non-JSON schema types
still fail at their call site.

Successful `--dry-run --json` output is `{kind:"workflow.rehearsal", ok:true, ...report, run}`. The
report contains:

- `summary`: the rehearsed run in the shape of `inspect --json --summary`, without `stateDir` and
  `next`, since the temporary state is gone; its `children` list the child frames. It is null when a
  resume was refused before the body ran. `run` is the raw record.
- `calls`: attempted live calls in invocation order, with full step ID, cumulative attempt, harness,
  cwd, prompt, original schema, output source (`fixture` or `synthesized`), fixture index, process
  plan, resolved limits, and planning/fixture error when present. `worktree` is
  `{ synthesized: true, base, baseSource }` for a call with a `worktree` (`baseSource` is
  `resolved`, `recorded` or `placeholder`) and null otherwise.
- `checkoutPreparation`: `{ files, hook }`, what the real run would do first in each new checkout:
  what copies ignored files (`waft` or a command), and the command of the hook `worktree.created`,
  each null when there is none. The whole value is null when the rehearsal planned no new checkout.
  `summary.configuration` says which setting comes from where.
- `merges`: synthesized `ctx.merge` effects with step ID, `synthesized: true`, `commit` (a previewed
  commit exists only during the rehearsal, unless its result was recorded), the number of `inputs`,
  the `target` kind (`ref`, `checkout` or `branch`), `baseSource` (`resolved`, `recorded` when the
  merge continues its own recorded preparation, or `placeholder`), and the `merged` commits and
  `conflicts` (`{ commit, files }`) a real merge would report.
- `plan`: binary, argv, stdin, cwd, process limits, and private-file placeholders. File contents are
  omitted from the report. The same pure `CliHarness.plan()` validates real invocations, including
  Codex strict-schema checks, before materializing private files.
- `replays`: reused effect IDs/kinds. Their full original prompts were never saved, so they do not
  appear as new live calls. A completed-run preview lists all reused terminal effects; a refused
  preview lists none.
- `commands`: commands that reached the rehearsal runner, with step ID, `parentStepId` (the step or
  wait whose callback or observer ran it through `context.exec`, the wait of a command poll's check,
  or null for `ctx.exec`), command, cwd, whether it is structured, output source (`fixture`,
  `synthesized`, or `live` for a command declared `live: true`, which ran for real), the matched
  index in the file's `exec` array (or null), and `error`: the refusal of an unmatched command under
  `commands: "fixture"` (such an entry has output source `fixture` and index null), or the message
  of a matched exec error rule (output source `fixture` and the rule's index).
- `staleExecFixtures`: indices of exec rules that matched no command, with a warning when any exist.
  A resume preview reports rules for replayed steps as stale.
- `staleCallFixtures`: agent `calls` rules that matched no call, as `{ harness, index }` with a
  warning when any exist. `index` is the position in that file's own `calls` array; `harness` is the
  name of a `--harness NAME=fixture:FILE` file, or null for the global file. Unlike
  `calls[].fixtureIndex` (combined across files), rules for replayed steps are always stale.
- `decisions`: `ctx.decide` attempts answered without the provider, with step ID, cumulative
  attempt, provider, requested model, output source (`fixture` or `synthesized`) and `error` (a
  matched error entry's message, or null).
- `staleDecisionFixtures`: step IDs of `decisions` entries that answered no attempt, with a warning
  when any exist. Entries for steps replayed from a checkpoint or stubbed with `--stub-steps` or a
  `steps` entry are always stale.
- `staleStepFixtures`: IDs of `steps` entries that stubbed no step, with a warning when any exist.
- `harnessCounts` (`providerCounts` retains built-in compatibility counts),
  `nominalClaudeCeilingUsd`, `stubbedSteps`, `skippedSleeps`, and `warnings`.

The nominal Claude ceiling adds per-attempt `maxBudgetUsd` for valid native plans along the
rehearsed path. `wouldPay` is false when planning itself fails before a native invocation could
start. It is not a price quote or a hard spending guarantee: final-turn costs can overshoot CLI
budgets, synthesized one-item arrays can understate fan-out, and unvisited branches are absent.
Codex calls have no budget flag and are counted without pricing. Reports contain full
prompts/output; handle them as sensitive workflow data.

Failures keep the normal [CLI error document and exits](setup-and-cli.md), adding `rehearsal` and
`error.stack`. `error.stepId` also identifies authoring failures that occur before a step record is
created. Its warnings and the `Rehearsal: ...` summary are also printed to stderr. The report's
failure checkpoint is an in-memory copy: its temporary `stateDir` has been removed, so use a fresh
rehearsal to retry. An abrupt kill can leave temporary files behind.

## Preview resume and choose a harness

```sh
node "$QC_CHECKOUT/bin/run.js" workflow execute workflow.ts \
  --dry-run --resume --run-id real-run --json
```

The executor copies the source record, and any answer already delivered to a waiting question, into
temporary storage, then runs ordinary compatibility, input, step-identity, and replay checks.
Completed effects return their real saved outputs; a delivered answer is consumed from the copy, so
the preview continues past its question and the real resume still finds the delivery; unfinished
effects use fixtures or synthesis. Source locks, process registries, rejected deliveries and cancel
requests are neither copied nor recovered. Fork sources remain read-only. `--accept-code-change` and
`--strict-replay` retain their normal meanings. A preview deliberately allows the harness change
only in its disposable copy; it never grants future native execution.

`--dry-run --resume --accept-code-change` previews an accepted code change. When the replay reaches
a completed or settled-failed step whose identity changed, skips a completed step, settled map or
child frame, or is stopped by a `--strict-replay` it was given, it returns the same
`run.incompatible` refusal as the real command, also when the body catches the error and falls back,
with `error.details.divergent` and `error.details.next` spelled for the real state directory (see
[durability](durability.md#choose-a-recovery-path)). The real command runs the same replay on its
own before it changes anything, with every unfinished local step, file effect, poll observer and
command stubbed and fixtures disabled.

New records save `harness.kind`: `cli`, `fixture`, `dry-run`, `custom` for an unnamed embedded
adapter, or `none` without an adapter. A different kind on resume or fork requires
`--allow-harness-change` (embedding: `allowHarnessChange: true`), even on the completed-run fast
path. This prevents accidental reuse of simulated outputs as native results. A run that has only
ever been `none` holds no agent outputs, so any harness can resume or fork it without the flag or a
recorded change; adapters cannot claim the reserved kind `none`. The check does not establish trust
in arbitrary executable adapters. Custom adapters should give distinct modes explicit `kind` values.
Actual changed executions retain `previousKinds`; completed fast-path reads retain their original
provenance. Live CLI executions also save `harness.configDigest`; resuming under the same kind with
a different `--harness-config` requires `--allow-harness-config-change` (embedding:
`allowHarnessConfigChange: true` with `harnessConfigDigest`). Dry runs supply no digest. Earlier
format-6 records have no kind, so they remain resumable without guessing their historical adapter.
Pre-rehearsal fingerprints are unchanged.

Configure CLI executable paths and process limits with inline JSON or a file:

```sh
node "$QC_CHECKOUT/bin/run.js" workflow execute workflow.ts \
  --harness-config '{"claudeBinary":"./fake-bin/claude","maxOutputBytes":33554432}'
node "$QC_CHECKOUT/bin/run.js" workflow execute workflow.ts --dry-run --harness-config @harness.json --json
```

Allowed keys are `claudeBinary`, `codexBinary`, `maxRetainedBytes`, `maxStreamBytes`, legacy
`maxOutputBytes`, `scrubEnv`, and `killGraceMs`; other keys and invalid limits fail before workflow
import. Relative file/binary paths resolve against the launch cwd. Bare executable names use PATH.
Explicit `--kill-grace-ms` overrides the config field. `--harness-config` also configures the
dry-run planner; ordinary fixture execution gets its data from the fixture file. `module:` loading
is unsupported: register packages with `defineWorkflow({ harnesses })`. Use repeated
`--harness name=fixture:FILE` to override individual registrations. Per-package configuration
belongs under `harnesses.<name>` in the same JSON config.

## Embedding and native protocol tests

The root entry point exports `FixtureHarness`, `parseHarnessFixtures`, `HarnessFixtures`,
`FixtureCall`, `FixtureExecCall`, `FixtureDecision`, `FixtureStep`, and `synthesizeOutput`. Supply
`new FixtureHarness(fixtures)` to `runWorkflow` for durable fixture execution; `FixtureHarness`
answers agent calls only. Its `decisions` apply under the CLI, which connects them to `ctx.decide`;
an embedder tests decisions with a provider whose transport returns canned response bodies. To
answer commands, pass your own `ProcessRunner` as `RunOptions.execRunner`, which `ctx.exec` and
`context.exec` use instead of `processRunner` while worktree Git keeps `processRunner`. A
`context.exec` request, including a command poll's check, has `nested: true`; under
`RunOptions.rehearsal` a command declared `live: true` goes to `processRunner`, with `live: true` in
its request. Pass an `execRunner` with `RunOptions.rehearsal` too: without one, commands go to
`processRunner` and run for real, and a command with a `worktree` fails with a configuration error.
With both, the runtime otherwise uses `processRunner` only for read-only Git (the `git rev-parse` of
synthesized isolation, the ledger and merge target checks) and merge previews, and
`rehearsal.onWorktree` observes each synthesized checkout, handle and merge. `rehearsal.onPollLimit`
reports, once per wait, a poll still nonterminal after its five rehearsed checks. A `processRunner`
that spawns nothing yields placeholder bases. `HarnessRequest.call` carries `runId`, `stepId`,
cumulative `attempt`, and stable `idempotencyKey: runId/stepId`; it is attached inside the effect
after fingerprinting. `HarnessRequestInput` is the identity-free input accepted by
`CliHarness.plan()` and direct adapter calls. Planning image calls requires `imageAttachments`
containing the already captured bytes; normal runtime/direct execution captures them before
planning. A plan is JSON data and creates no files or processes. Actual invocation materializes only
its indexed artifact references, then cleans them up.

Native CLI attempts receive `QUIET_CHOIR_RUN_ID`, `QUIET_CHOIR_STEP_ID`, `QUIET_CHOIR_ATTEMPT`, and
`QUIET_CHOIR_IDEMPOTENCY_KEY` environment variables. These are routing/diagnostic metadata, not
native deduplication. A dry run or a fixture never goes on with a session: each rehearsed attempt
gets the original prompt.

Repository-only executable tools `test/bin/fake-claude.mjs` and `test/bin/fake-codex.mjs` replay
version-tagged real envelopes from `test/fixtures/harness/` with their captured exit codes. Use
`--harness-config` to select their absolute executable paths. Set `QUIET_CHOIR_FAKE_SCENARIO` to a
capture basename, or `QUIET_CHOIR_FAKE_ROUTES` to a JSON file such as:

```json
{
  "version": 1,
  "calls": [
    { "step": "review/*", "scenario": "codex-invalid-schema" },
    { "prompt": "summarize", "scenario": "claude-text-success" }
  ]
}
```

Routes are first-match, support an optional harness, and use a regular expression for `prompt`.
Defaults are the harness's text/structured success captures. `QUIET_CHOIR_FAKE_LOG` appends JSONL
with argv, cwd, stdin, schema, call identity, scenario, and CLI version. Use shell environment
variables or roster entry environments, respecting strict-profile rules. Logs contain complete
prompts and schema data. These tools need a repository checkout; there is no `quiet-choir/testing`
export. The root entry point remains the public package boundary; native protocol fakes require a
checkout.

`npm run test:contract` is an opt-in zero-cost native contract job, separate from normal CI and the
older paid Claude schema matrix. Build first, then optionally use `-- --refresh` to rewrite the
corpus or `-- --cases=codex-reconnect-success` to select cases. It runs installed CLIs with fake
keys, clean environments, isolated configuration, no inherited hooks/MCP, and local fake Messages
and Responses APIs. It checks real envelopes, exit codes, reconnection, and parsing; it does not
claim that a fake server validates provider schemas or prices. Review refreshed sanitized captures
before committing them. Ordinary tests replay the corpus and never need native authentication.

A rehearsal that reaches `ask`/`approve` stops with exit 75 and includes question presentation in
the suspended result. It never synthesizes a human approval. Its `rehearsal` report warns that
temporary state was removed; `stateDir`, `resumeCommand`, and each `answerCommand` are null. Start a
real run before requesting and delivering the decision. Later branches have not been rehearsed.
Local callbacks before the question still ran unless explicitly stubbed.

The opt-in `npm run test:contract:isolation` uses installed native CLIs with fresh temporary homes,
dummy keys, and local fake APIs to verify restricted configuration behavior without upstream
inference. See the [isolation guide](harness-isolation.md).
