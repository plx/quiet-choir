# Workflow authoring

## Define a workflow

A workflow that calls several agents, or carries long prompts, is authored as a
[package](packages.md): one `roster.ts` shared by its workflows, prompts as markdown templates in
`prompts/`, teams in `lib/teams.ts`, and the control flow in `workflows/`. A single small workflow
stays one file; the shape below is what each workflow module in a package default-exports.

Default-export `defineWorkflow({ name, version, input, output, run })`. Schemas alone infer
TypeScript input/output types and validate data at runtime. Callback return types cannot widen a
workflow or step's schema contract. Never cast the output schema: write the actual shape, or use
`z.json()` without a cast. Zero-parameter workflow and local-step callbacks returning literals may
need `as const`, especially async local steps; `ctx.poll` callbacks keep literals without it. This
example can be saved under `examples/` in a checkout:

```ts
import { defineRoster, defineWorkflow, z } from '../src/index.js';

const roster = defineRoster({
  Labeler: { harness: 'claude', model: 'haiku', tools: [], maxTurns: 5, timeoutMs: 120_000 },
});

export default defineWorkflow({
  name: 'labels',
  version: '1',
  roster,
  input: z.object({ topics: z.array(z.string()).max(10) }),
  output: z.object({ labels: z.array(z.string()) }),
  async run(ctx, input) {
    const labels = await ctx.map('labels', input.topics, { concurrency: 2 }, async (topic) => {
      const result = await ctx.roster.Labeler.value('label', {
        prompt: `Suggest a short label for this topic: ${topic}`,
        schema: z.object({ label: z.string() }),
      });
      return result.label;
    });
    return { labels };
  },
});
```

In a consumer project, import from `quiet-choir` after installing the runtime. In source checkouts,
adjust the relative path to `src/index.js` for the workflow's actual location; keep the `.js`
suffix.

Declare the agents the workflow calls in an optional `roster` field, a `defineRoster` result kept in
its own module, and call them as `ctx.roster.Name`; see [the roster](agent-calls.md#roster). Keep
long prompts in markdown templates with typed parameters ([prompt templates](prompts.md)), and name
swappable roles as [teams](packages.md#teams).

`name` and `version` must be nonempty. Version is an explicit compatibility string, not necessarily
semver. Change it when semantics change, including external dependencies/configuration; a changed
version requires a new run ID (a fork can reuse compatible steps). See [durability](durability.md).

## Durable operations

| Operation                                                                                              | Return and composition                                                                                                                                                                                        |
| ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ctx.step(id, { input, schema, run, retry?, timeoutMs?, version?, identity?, onError?, throwOn? })`    | Validated result; stores that result and hashes of input, schema, callback source, version, and cwd. `identity: 'version'` leaves the callback out; see [the risk](durability.md#steps-identified-by-version) |
| `ctx.roster.Name.value` / `.text` / `.object(id, { prompt, schema?, cwd?, addDirs?, worktree?, ... })` | The named entry's agent: same results as `ctx.claude`/`ctx.codex`, with the entry's options fixed                                                                                                             |
| `ctx.claude.bind(options)` (also `ctx.codex`, `ctx.agent(name)`) / type `Agent`                        | A reusable agent with options fixed; calls take placement and policy; see [bound agents](agent-calls.md#bound-agents)                                                                                         |
| `ctx.claude.value(id, { schema?, ...options })` / Codex equivalent                                     | Schema-inferred output; plain string without a schema                                                                                                                                                         |
| `ctx.claude.text(id, options)` / `ctx.codex.text(id, options)`                                         | `{ output: string, sessionId, usage }`                                                                                                                                                                        |
| `ctx.claude.object(id, { schema, ...options })` / Codex equivalent                                     | Same wrapper with schema-inferred `output`                                                                                                                                                                    |
| `ctx.claude.review(id, { target, focus?, ...options })` / Codex equivalent                             | Same wrapper with a typed `Review` of commits as `output`; see [code review](code-review.md)                                                                                                                  |
| `ctx.map(id, items, { concurrency, key?, onError?, throwOn?, cancelSiblings? }, mapper)`               | Ordered fan-out with per-item prefixes and optional outcome journal                                                                                                                                           |
| `ctx.ask(id, { prompt, schema, details?, choices?, audience?, subject?, title? })`                     | Durable schema-validated external answer; a quiescent run suspends                                                                                                                                            |
| `ctx.approve(id, options)`                                                                             | `{ approved: boolean, comment?: string }`; fixed-schema question                                                                                                                                              |
| `ctx.now(id)`                                                                                          | Recorded clock anchor                                                                                                                                                                                         |
| `ctx.budget(id)`                                                                                       | Recorded spend of the run and of the current ID scope, with the caps ([budgets](usage-budgets.md#read-spend-in-a-workflow))                                                                                   |
| `ctx.wait(id, sources)`                                                                                | One replayed signal/poll/deadline outcome                                                                                                                                                                     |
| `ctx.sleepUntil(id, epochMs)`                                                                          | Absolute deadline from input or recorded time                                                                                                                                                                 |
| `ctx.poll(id, options)`                                                                                | Read-only observations with a finite bound                                                                                                                                                                    |
| `ctx.sleep(id, milliseconds)`                                                                          | `null`; pins a relative deadline, with long waits suspending                                                                                                                                                  |
| `ctx.runId`                                                                                            | Stable run identifier                                                                                                                                                                                         |
| `ctx.signal`                                                                                           | Current scope signal; inherits run and parent-map cancellation                                                                                                                                                |

Call-site task prompts and identity options are stored as component hashes. Resolved execution
policy and requested model/effort are stored in plaintext per attempt. Roster declarations are saved
in the capability manifest, with free-form controls reduced to names and digests: Claude settings,
MCP servers, agents, system prompts, Codex config and a registered harness's declared
`sensitiveOptions` appear under `redacted` as `{ sha256, keys? }`, and environment values appear as
names and a digest. Tools, permission mode, plugins, `extraArgs`, models and limits stay plaintext,
so never put secret values in `extraArgs`. Checkpoints written before this change are scrubbed the
next time the run executes. Keep rotating secrets in the parent environment; inspection cannot
reconstruct hashed call-site prompts.

Agent operations are already durable: call them directly from the workflow, not from inside
`ctx.step`. Local `run` receives `{ signal, attempt, idempotencyKey, cwd, exec, reportUsage }`.
`attempt` is the total persisted count across retries and resumes; `idempotencyKey` is the stable
`runId/stepId` string. Pass the signal to cancellable I/O and the key to external systems that
support deduplication. Run commands inside the callback with `context.exec` or `context.exec.json`
(non-durable, rerun with the step; see
[commands inside a callback](commands-files.md#commands-inside-a-callback-or-observer)).

For example, inside a workflow that imports `readFile` from `node:fs/promises`:

<!-- skills-check: fragment; reason: Workflow-body pattern with ctx, schemas, and surrounding definition omitted. -->

```ts
const contents = await ctx.step('read-source', {
  input: { path: input.path },
  schema: z.string(),
  run: ({ signal }) => readFile(input.path, { encoding: 'utf8', signal }),
});
```

This records the file contents once. A resume reuses the contents even if the file has changed;
starting a new run is how to request a fresh read. Declare dependencies in `input`, not only in the
callback closure. Callback source is hashed, but captured values and external helper bodies are not
inspected. Use `version` for those dependencies or invalidate the step in a fork. A new run with
`forkFrom` may reuse matching work; see [recovery](durability.md#choose-a-recovery-path).

Questions use one-line prompts (1024 characters), optional short titles (12 characters), markdown
details (16 KiB UTF-8), and at most four schema-valid suggested choices. Presentation and subject
are fingerprinted. Read [question durability](durability.md#durable-questions) and the
[human-review recipe](patterns.md#human-review) before adding a human checkpoint.

## Composition and retry

Read the [verified cookbook](patterns.md) before choosing a control-flow pattern. Its
[traps table](patterns.md#traps) explains replay-sensitive catches, retry loops, races, deadlines,
and the current guards that supersede older workarounds.

Use ordinary `if`, loops, and async helper functions at the workflow level. Wrap a helper in
`ctx.scope('review', () => helper(ctx))`, or pass `ctx.within('review')` to bind a lexical context.
Every local/agent/sleep call receives that prefix; nested scopes compose. Keep leaf names explicit
(`verdict`, `read`, `summarize`). IDs are fixed at launch, so completion order cannot renumber them.
Never allocate leaf IDs with a counter shared across concurrent branches.

`ctx.map('files', files, { concurrency: 3, key: (file) => ctx.id(file) }, mapper)` runs each item in
`files/<key>/`. All keys and combined prefixes are validated before any mapper starts. Omission of
`key` uses the input index; explicit keys help names survive reordering/filtering. External input
such as directory listings still belongs in a durable step. A bound context used inside its own map
retains the map/item prefix. Invoked from an unrelated scope, it uses its creation-time prefix; its
`signal` remains the current cancellation signal.

`ctx.id(...parts)` is the pure exported `stepId(...parts)` helper. Clean parts up to 64 characters
pass through; each unsafe/long part becomes one bounded slug plus eight hex SHA-256 characters of
the raw text. It handles spaces, `@`, `+`, `~`, Unicode, slashes, and leading punctuation. For
example `ctx.id('a', 3)` is `a/3`; `ctx.id('src/My Component.tsx')` is
`src-My-Component.tsx-<hash8>`. Hash suffixes reduce collisions; uniqueness checks remain required.
Full IDs still allow 1–200 characters, starting with a letter/number and followed by letters,
numbers, `.`, `_`, `:`, `/`, or `-`. Shorten nesting or labels when the full ID exceeds 200.
Diagnostics name the bounded full ID, scope, leaf, bad character/index, and allowed pattern.

The positional `ctx.map(items, concurrency, mapper, options?)` form has been removed; use the named
form. Format-5 records are inspectable but require the original runtime for resumption. Current
storage format 7 preserves replay contract 6; flat format 6 migrates automatically and original
format 1 uses a legacy identity bridge. Adopting scopes/named maps changes IDs and requires a new
run (or an explicit fork); accepting code changes does not rename saved effects.

Await all workflow operations. Maps drain by default: stop scheduling on first failure, let started
mappers finish without sending an abort signal, then reject with `FanOutError` (`policy: 'drain'`).
Its `failures` preserve `{ index, stepId, error }` in observation order and `unscheduled` lists
input indexes never started. A workflow-body rejection closes the workflow: effects already started
finish and checkpoint, but any new launch fails with "Workflow is closed", including an active
mapper's next step and a map started by a still-running branch. To let sibling branches finish,
catch inside each branch or use `Promise.allSettled`. Draining can wait for the slowest active call;
configure timeouts on agent calls.

Pass `cancelSiblings: true` to cancel only that map's subtree (`policy: 'abort'`). Catching a failed
map permits more work, and a caught inner-map failure does not cancel unrelated outer branches.
`ctx.signal` is a getter for the current scope; effects capture that signal at launch.
Ctrl-C/SIGTERM cancels every scope. Parallel mappers share the working directory unless a call
selects `worktree: true` or a shared `ctx.worktree` handle. Use [runtime worktrees](worktrees.md)
for overlapping edits or concurrent commands, and structural file sharding for disjoint writers.

Local and agent steps run once per execution unless given `retry: { maxAttempts: 3, delayMs: 100 }`.
`maxAttempts` counts attempts in the current execution; delay doubles up to 30 seconds. Only opt
repeatable effects into retries. Explicit resume retries unfinished calls. Retry and execution
limits are policy, so changing them does not invalidate a saved step. Run-level `policy` rules
override call-site fields and persist across resumes; see [durability](durability.md). Only the call
sets the `timeoutMs` of a local step: the
[time limit of its callback](commands-files.md#the-time-limit-of-a-callback). Completed identity
changes remain errors; unfinished identity changes are recorded as redefinitions.

## Agent concurrency

`ctx.map` concurrency bounds only that map's mapper bodies. Nested maps can multiply active mappers.
A separate shared limit caps live agent invocations across the whole run, including `Promise.all`
and child helper functions using the same context. Default: min(8, max(1, available CPUs - 2)). Use
`--max-agents 5 --harness-limit codex=1` on execute, or
`RunOptions.agentLimit: { total: 5, perProvider: { codex: 1 } }`. Limits are fresh invocation
policy, not sticky or part of identity, so they can change on resume. Provider limits do not block
other eligible providers; requests are FIFO among eligible waiters.

Only the live harness call holds a permit. Local steps, sleeps, mappers, replay, checkpoint writes
and retry backoff do not. Queue time does not consume the agent's timeoutMs. Queued calls cancel
with their map/run scope and never reach the harness; admitted calls hold capacity until settled.
Use one `createAgentLimiter(limits)` object as `agentLimit` for several runs to share a cap; passing
the same number/data creates independent pools. Separate CLI processes are not coordinated. This is
a concurrency ceiling, not a dollar budget.

## Failure handling

A caught throwing call remains retryable on resume. If it heals, a fallback can disappear or a later
completed step can receive different input. The runner cannot infer that a JavaScript catch made a
durable decision. Use `onError: 'return'` whenever failure selects later workflow work:

<!-- skills-check: fragment; reason: Workflow-body pattern with ctx, schemas, and surrounding definition omitted. -->

```ts
const primary = await ctx.claude.value('draft', {
  prompt: 'Write a draft.',
  onError: 'return',
  retry: { maxAttempts: 3, delayMs: 100, on: ['transient'] },
});
const draft = primary.ok
  ? primary.value
  : await ctx.codex.value('fallback', { prompt: 'Write the fallback draft.' });
```

Every effect that can fail takes `onError: 'return'`. `value`, `text`, `object`, `review` and
`ctx.step` return `Settled<T>` in this mode: `{ ok: true, value }` or
`{ ok: false, error: { message, kind, attempts } }`. The `message` of a `schema` failure is one
`path: message` line per broken rule, such as `items.0.id: T9 should be numbered T1`; an agent
attempt keeps the raw issues in `attemptHistory[].validationIssues`. `ctx.readFile` and
`ctx.writeFile` return `Settled<T, FileStepError>`, whose error adds a `reason` such as `missing` or
`changed`, the `path` and, after a failed `ifMatch`, `foundSha256`. `ctx.exec` and `ctx.exec.json`
return `Settled<T, ExecStepError>`, whose error adds the exit `code`, `signal`, whether the command
`started`, output heads and tails and, for `exec.json`, the bounded `parsed` stdout (see
[commands and files](commands-files.md)). `ctx.merge` returns
`Settled<MergeResult, MergeStepError>`, whose error adds the `reason` for the refusal, the
`conflicts` and the moved target's commits (see [worktrees](worktrees.md#explicit-integration)).
`ctx.workflow` returns `Settled<O, MapStepError>` and saves the child frame's outcome, so resume
skips the child body (see [child workflows](child-workflows.md)). The success value retains its
normal type; `text`/`object` values include `output`, `sessionId`, and `usage`, while `value`
returns only output. The final failure, after applicable retries, is saved as `settled-failed`.
Replay returns that exact failure without another callback, harness, command or file call.
`onError: 'return'` is semantic identity: adding or dropping it on a terminal step requires a new
run/fork. Cancellation always rejects and stays retryable, except a `cancelSiblings` map's own
cancellation inside an `onError: 'return'` map, which is journaled as described below. An
`AbortError` that a step callback throws itself counts as a cancellation, also when a nested map
reports it, unless the mapper throws its own error instead; authoring errors, configuration errors
(a missing harness or process adapter, or an adapter's pre-launch `ConfigurationError` such as a
`disallowedTools` rule that takes the report tool away), and checkpoint failures also reject instead
of becoming fallback data. To keep a used-up usage window, an overloaded provider, a lost connection
or an expired login from becoming it, add [`throwOn`](#failures-that-say-not-now).

For best-effort fan-out, use a named map with `onError: 'return'`:

<!-- skills-check: fragment; reason: Workflow-body pattern with ctx, schemas, and surrounding definition omitted. -->

```ts
const results = await ctx.map(
  'reviewers',
  topics,
  {
    concurrency: 3,
    onError: 'return',
    throwOn: ['rate-limit', 'overloaded', 'network', 'authentication'],
  },
  (topic) => ctx.claude.value('review', { prompt: topic }),
);
const votes = results.flatMap((result) => (result.ok ? [result.value] : []));
```

A settled map runs all items and journals the ordered `Settled<U, MapStepError>[]`. Errors contain
`message`, `kind`, `attempts`, and `stepId` (null for a mapper-body failure). `kind` is the failing
effect's, also when the mapper of a nested map wrapped its error. Add `cancelSiblings: true` to stop
after the first failure instead: the rest return `kind: 'cancelled'` entries (`attempts: 0` and a
null `stepId` for items that never started). Run cancellation, checkpoint errors, configuration
errors, and authoring guards still reject. An item that fails with a kind in `throwOn` is not saved:
the map starts no more items, lets the started ones finish and saves their outcomes, and rejects
with `FanOutError`. A resume then runs only the items without a saved outcome. The full map ID names
the journal; items prefix explicit leaves with the map ID and key/index. Resume skips committed
mappers and returns their exact saved outcomes, including ordinary thrown body errors and caught
fallback results. Incomplete items execute again. Do not use this to hide ignored operation
failures: every launched child must still be awaited.

Map inputs/results must be lossless JSON. Every map schedules the items present when it is called;
settled mappers receive JSON copies of that snapshot. Identity hashes item inputs, resolved keys,
original mapper source, optional `version`, and cwd; concurrency can change. Captured
helpers/environment and prompt templates are invisible, so put dependencies in items or bump
`version`. After an item committed, a refusal names the changed components, and only a `mapper`
change can be accepted, with `--accept-code-change`: completed items keep their saved outcomes and
unfinished items run the new mapper. A thin mapper such as `(item) => handle(ctx, item)` keeps edits
to `handle` out of map identity; leaf step identity checks still apply to items that run again. Keep
full IDs unique across the run; leaves can repeat under distinct scopes. Forks start fresh map
journals and reuse eligible steps under the selected fork policy. A leaf-level `onError: 'return'`
inside an ordinary map is also useful when only the individual call's fallback must be durable.

For transient retries, use one step ID with `retry` rather than a loop of throwing `ask/0`, `ask/1`
calls. `retry.on` limits retries to listed error kinds; `'transient'` stands for `rate-limit`,
`overloaded`, `network`, `timeout`, and `idle-timeout`, and can be combined with other kinds. Omit
`on` to retry all effect failures except cancellation, configuration, checkpoint-write, and
`invalid-request` failures. An agent call then also leaves out what a further attempt would most
likely repeat: `schema`, `no-report`, `turn-limit`, `budget-limit`, `output-limit`, `permission` and
`authentication`. List a kind to retry it, or use `[]` to retry none. Two equal failures in a row,
or three sessions of one step, end the retries of an agent call
([limit the sessions of one step](usage-budgets.md#limit-the-sessions-of-one-step)). `transient` is
only a filter: saved failures and attempts never have that kind. `declined`, an agent that said it
cannot do the task, is never retried. Harness process failures (`process`, including any CLI launch
failure such as a missing or non-executable binary), `authentication`, and `permission` are ordinary
effect failures: they are settled under `onError: 'return'`, and `retry.on` should exclude them,
except `permission` for an isolated call that [only reads](worktrees.md#calls-that-only-read). It is
execution policy and can be changed on resume. Each attempt retains its error and category. An agent
retry [goes on with the last session](agent-calls.md#go-on-with-the-last-session) unless the policy
has `session: 'fresh'`; previous filesystem edits remain.

Kinds include `timeout`, `idle-timeout` (no output for `idleTimeoutMs`), `rate-limit`, `overloaded`,
`network` (no connection, or a lost one), `invalid-request`, `schema`, `no-report`, `declined`,
`authentication`, `permission`, `turn-limit`, `budget-limit`, `output-limit`, `process`, `protocol`,
`configuration`, `cancelled`, and `unknown`. `configuration` is a `ConfigurationError`, raised
before the effect's attempt (a missing grant) or inside it (a missing harness or process adapter, a
worktree base that does not resolve, a dry-run reaching a local step with a `worktree` that no stub
replaces). It appears on the attempt, if any, and on the run's `rootCause`. It is never retried or
settled, and `retry.on: ['configuration']` is accepted but matches nothing. HTTP 400/404/422 is
`invalid-request` (an unknown model, an invalid effort or option) and 500/502/503/529 is
`overloaded`. Claude's own give-up after several wrong structured answers is `schema`, like an
answer that breaks the Zod schema, and the attempt keeps the last refused answer. Classification
uses structured protocol metadata, process codes, or error types. Codex prints an HTTP failure only
as text. Its adapter reads the status from the start of Codex's own messages
(`unexpected status 401 ...`, `exceeded retry limit, last status: 429 ...`), and classifies
`rate limit exceeded` errors, reconnect notices and a used-up plan window
(`You’ve hit your usage limit ...`) as `rate-limit`, the fixed sentences for HTTP 500 and for a
model at capacity as `overloaded`, and a missing login or one that Codex cannot renew
(`Your access token could not be refreshed ...`) as `authentication`. A connection that Claude Code
or Codex names as failed or lost is `network`, also when a time limit stops a Codex that was still
waiting for the network. When Claude Code gives up on a request by its own time limit
(`Request timed out ...`, `API Error: stream idle ...`), the kind is `timeout`; raising the step's
`timeoutMs` does not help there, so set the limit in the call's `env.set`. Other messages are never
guessed: a spent quota and, on newer Codex versions, an unknown model are `unknown`. Custom adapters
can set `HarnessErrorDetails.kind`, or `ProtocolFailure.kind` from their protocol parser; the first
wins over the second, which wins over the HTTP status; an adapter kind of `configuration` is
classified `unknown`, since that kind is reserved for a `ConfigurationError`. Broadly typed options
with a dynamic `onError` produce a union result; preserve the literal mode (or explicitly use
`onError: 'throw'`) to narrow it.

Do not use `Promise.race` or `Promise.any` over durable operations. Replay timing can pick a
different winner, and the runner drains losing work instead of cancelling it. Use an agent's
`timeoutMs` with `onError: 'return'` for agent timeout decisions. Competing signal/poll/deadline
sources use one `ctx.wait`; see [durable waits](waits.md). There is no `ctx.race` over arbitrary
effects and no scoped loser-cancellation contract.

Automatic failure stickiness and `--retry-failed` are not implemented: inferring handling from error
identity/cause chains can freeze an ordinary retry loop permanently. A saved settled failure is a
terminal decision. To intentionally try it again, fork with `--invalidate 'STEP-ID'`; prefix mode
also reruns everything after that decision. `matching` can retain work based on the old failure, so
use it only with complete declared dependencies. See [durability](durability.md).

### Failures that say "not now"

A saved failure is final, and no resume can change it. That is the wrong record for a used-up usage
window (`rate-limit`), an `overloaded` provider, a lost connection (`network`) or an expired or
missing login (`authentication`): they say nothing about the work. With `onError: 'return'` alone
the workflow takes its fallback, and the run completes without the work. Name these kinds in
`throwOn`:

<!-- skills-check: fragment; reason: Workflow-body pattern with ctx, roster, and schemas omitted. -->

```ts
const plan = await ctx.roster.Planner.value('plan', {
  prompt: 'Plan the change.',
  schema: Plan,
  onError: 'return',
  throwOn: ['rate-limit', 'overloaded', 'network', 'authentication'],
});
if (!plan.ok) return { status: 'blocked', reason: plan.error.message };
```

After the call's retries, a failure of a listed kind is thrown and not saved. The run fails, and
`workflow resume <run-id>` makes the call again, when the window is open, the connection is back or
you have signed in. Every other failure still settles. Set it on every agent call and settled map
whose fallback or missing answer would end the work early or lose it.

- `throwOn` takes the entries of `retry.on`, `'transient'` included. Agent calls, `ctx.step`,
  `ctx.decide`, `ctx.map` and `ctx.workflow` accept it, and only together with `onError: 'return'`.
- Each boundary has its own list. A call that throws inside a settled map or a settled child is
  saved there, unless that map or child names the kind too.
- It is policy, not identity. After you add it, a resume with `--accept-code-change` keeps every
  completed step and map item. A failure that is already saved still replays: fork with
  `--invalidate` to make that call again.
- Leave it out when the fallback asks another provider. A used-up window is then a reason to take
  the fallback, as in the [latch recipe](patterns.md#latch-an-outcome).
- The patterns of `quiet-choir/std` always set these four kinds. The list is public as
  `std.patterns.throwOn`, so a workflow that imports std need not repeat it. `guardFile` treats
  these kinds in the same way, but a resume runs its whole
  [body](commands-files.md#guarding-a-mutation) again.
- The resume can warn `Healed step ... now succeeded` and list steps that another branch, such as
  one of a `Promise.all`, started after the failure. Steps of sibling items of the same map are left
  out. Nothing is wrong unless one of the listed steps was a fallback for the failure.
  `--strict-replay` turns this warning into a stop, so leave that flag out here.

## Data constraints

Use schemas that convert to JSON Schema draft-7. Transforms, `z.date()`, `z.void()`,
`z.undefined()`, and `z.bigint()` throw when their operation runs; `validate` checks only the
workflow's input/output schemas. For side-effect-only steps, use `z.null()` and return `null`.

An agent on Claude Code or Codex hands in the answer of a call with a `schema` through a tool, which
checks it with the original schema and lets the agent correct it
([answers checked in the session](agent-calls.md#answers-checked-in-the-session)). Any shape that
converts works, and refinements are the place for rules that JSON Schema cannot say. The narrower
rules [below](#native-structured-output) are for calls with `answerBy: 'native'`.

Undefined object members are omitted recursively at workflow input, step dependencies, agent
requests, step output, and final output. Fresh bodies receive the checkpointed input; results on
fresh execution and replay have the same omitted members. For example `{ note: input.note }` is safe
when `note` is optional. `JsonInput` permits these dependency objects; saved `JsonValue` remains
JSON. A project enabling `exactOptionalPropertyTypes` can still reject explicitly undefined agent
options; omit those fields when using that project policy.

Keep the input schema idempotent: a resume or fork without input parses the saved, already parsed
input again and is refused if that changes it, as `z.number().overwrite((n) => n + 1)` would. See
[restoring saved input](durability.md#restoring-saved-input).

Undefined array elements and holes remain errors, naming the boundary, step ID when applicable, and
JSON path (for example `Step "triage/3" output is not JSON at $.findings[2]`). Use `null` with
`.nullable()`, or filter the item out. Root undefined, bigint, functions, symbols, NaN/infinity,
negative zero, cycles, accessors, and class instances remain errors. Encode dates as strings.

Use `z.object` by default. It strips unknown keys during local parsing and emits
`additionalProperties: false`. Use `z.looseObject` only when code must retain unknown keys. Never
use `.catchall(z.json())` to imitate permissive JSON schemas. Never cast the output schema: declare
the shape, or use uncast `z.json()` if any JSON is the intended contract.

`value()` uses exactly the same step kind, fingerprint, and full stored result as `object()` or
`text()`. Newly committed agent `step.completed` events include `usage` and `sessionId`, so
accounting does not require a wrapped return value. Replay/reuse events omit them; observers receive
a detached copy and cannot mutate the checkpoint.

## Native structured output

These rules, and the Codex option `structuredOutput`, hold only for calls with `answerBy: 'native'`.
Claude Code requires an object root and gets the original schema. The engine validates the answer
locally after the session has ended, so refinements are local checks: restate them in the prompt.

Codex object calls then default to `structuredOutput: 'compat'`. The adapter encodes optionals,
records, discriminated unions, loose objects, and non-object roots, then decodes before validating
the original Zod schema. Nullable optionals keep null; other optional nulls become absent
properties. Loose objects request only named keys. Tuples need a named-object or homogeneous-array
replacement, and `z.unknown()`/`z.any()` values need a concrete type (or a `z.string()` parsed
locally).

Use `structuredOutput: 'strict'` for native Codex schemas: an object root, every property required,
`.nullable()` for missing values, and no records, loose objects, discriminated unions, tuples, or
`z.unknown()`/`z.any()` values. Run `checkCodexSchema(schema)` early to see paths and suggested
fixes; `workflow validate` does not run the body to discover call-site schemas. See
[Codex](codex.md) for the full encoding rules.

Read [durable waits](waits.md) for source precedence, suspension, notifications, and ticking.

## Typed child workflows

Use required Zod fields with `.describe()` for required arguments; validation publishes those input
schemas. `ctx.workflow` composes typed definitions or declared names with separate frame identity
and validated output. Add `description`, `whenToUse`, `phases`, and `children` for discovery. See
[child workflows](child-workflows.md).
