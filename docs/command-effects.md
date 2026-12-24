# Durable commands and files

Use `ctx.exec(id, argv, options)` for deterministic commands, including tests, Git, and the
installed `gh` CLI. The CLI supplies `NodeProcessRunner`; embedded callers supply
`RunOptions.processRunner`. The core never imports a process-spawning adapter. A fixture can
implement `ProcessRunner.run` with in-memory results. `RunOptions.execRunner`, when set, serves
every command instead: `ctx.exec` effects (including `guardFile`'s helpers), a callback's or
observer's `context.exec`, and each command-poll check. Worktree Git always keeps `processRunner`.
Custom adapters must enforce limits and register children before sending stdin. For a process that
never started they throw an error with `phase: 'spawn'`, or an `ExecError` with such a `cause`. They
are responsible for the correctness of their saved outputs; use separate run IDs/state for mocked
and real executions. Commands do not consume an agent concurrency slot.

An argv tuple runs directly. `{ shell: '...' }` explicitly selects `sh -c` (`cmd.exe` on Windows),
and inspect prints `[SHELL]`. Both forms run with the operator's privileges. Agent tool grants do
not restrict them. Bind agent-proposed commands to a saved plan and `ctx.approve` before execution;
argv protects argument boundaries, not the meaning of the selected program. Do not put secrets in
arguments or shell source: command descriptions are recorded and visible in inspection.

`ExecResult` contains `code`, `signal`, `stdout`, `stderr`, `truncated`, and `durationMs`. By
default, only exit 0 succeeds. Non-ok exits throw an `ExecError` whose message ends with what the
command printed on stderr, as in `Command exited with 128. stderr: fatal: Needed a single revision`:
white space is collapsed, and more than 1024 characters keep their first and last 512. That text is
saved with the step and shown in run errors, events and notifications, so a command must not print
secrets on stderr. Attempt history preserves the exit code, signal, classification, and at most 1024
characters of the start and of the end of each output stream, which `inspect` prints for stderr.
`ctx.exec.json` parses stdout with its required Zod schema and checkpoints that value instead of raw
output. Output past `maxOutputBytes` fails with kind `output-limit`. Stdout that is not JSON after
an accepted nonzero exit (in `okExitCodes`, or `'any'`) fails with kind `process`, because the
command failed without a body; any other invalid JSON or schema mismatch fails with kind `schema`.

A `try/catch` around a command is not a durable decision: resume runs the command again and can take
the other branch. To branch on a failure, pass `onError: 'return'`, as every effect that can fail
allows. `ctx.exec` then returns `Settled<ExecResult, ExecStepError>` and `ctx.exec.json` returns
`Settled<T, ExecStepError>`. The final failure, after retries, is saved as `settled-failed` and
replays on resume without running the command. `ExecStepError` adds these process fields to
`message`, `kind`, and `attempts`:

- `code` and `signal`, how the process ended.
- `stdoutTail` and `stderrTail`, the last 1024 characters of each stream.
- `stdoutHead` and `stderrHead`, the start of a stream that its tail misses, at most 1024
  characters. A stream that fits in its tail has no head, and the two never overlap. A tool that
  prints its error first and a stack trace after it keeps both.
- `stdoutOmittedBytes` and `stderrOmittedBytes`, how many bytes are missing between the head and the
  tail. Absent when the two hold the whole stream, so that you can join them.
- `truncated`, whether the capture itself was incomplete.
- `durationMs`, how long the final attempt's process ran, not how long the step took. It differs
  between executions, so give a prompt or a later step's `input` only the fields it needs.
- `started`, false when the command never ran: a missing executable or working directory, a
  permission error, or an argv or environment the system refuses. It is true when the process ran
  and then exited, was signalled, timed out or printed too much. Test `started === false` to report
  a misconfigured command as not run instead of red. A shell starts even when it cannot find the
  program it names, and exits 127. The field is absent when the failure does not say, as in a record
  from before schema revision 23.

With `worktree: true` or `worktree: { base }`, each attempt runs in a fresh checkout, and what the
command writes there is **thrown away**. That suits a test or a probe. A formatter run this way
loses its work: pass a `ctx.worktree` handle when the files matter. See
[commands in a fresh checkout](worktrees.md#commands-and-steps-in-a-fresh-checkout).

With a `worktree`, the runtime runs Git and `worktrees.setup` before the command, and on a handle
Git again after it to record the snapshot. When one of those fails, the step fails too, but these
fields still describe the command: `started` is false before it and true after it, `message` says
what failed, and the other fields are empty, because Git's exit code and output are not the
command's.

A timeout settles with kind `timeout` and whatever partial output the runner reported. For
`ctx.exec.json`, `parsed` holds stdout as JSON when the output was complete, valid JSON, and at most
16384 UTF-8 bytes. It is absent when a number in it cannot be saved without loss, such as `-0.0` or
`1e999`. It is not checked against the success schema, so a failing tool's JSON report stays usable.
The process fields are absent when the runner's error carried no process result. Cancellation and a
missing process adapter still reject and leave the step unfinished. `okExitCodes: 'any'` is the
older alternative: it records ordinary nonzero exits as completed results, but signals and timeouts
still fail and `ctx.exec.json` keeps only the parsed value, not the exit code.

Commands default to a five-minute deadline and 1 MiB **per stream** (`maxOutputBytes`). A plain
command that prints more still finishes. In its result, a stream within the cap is a string, and a
longer one is an `OutputExcerpt`: `{ head, tail, omittedBytes }`, the two ends as separate values
and how many bytes neither has. They are never joined. A character that the cut splits is left out
and counted as omitted. `overflow` chooses what to keep:

| `overflow` | A stream longer than `maxOutputBytes`                                         |
| ---------- | ----------------------------------------------------------------------------- |
| `truncate` | Keeps its first and its last half. The default of plain commands.             |
| `head`     | Keeps only its start; `tail` is empty. Use it for a diff or a listing.        |
| `tail`     | Keeps only its end; `head` is empty. Use it for a log that ends in a verdict. |
| `fail`     | Stops the command, and the attempt fails with kind `output-limit`.            |

TypeScript therefore asks you to say what a long stream means before you read one. When you need the
whole text, pass `overflow: 'fail'`: both streams of the result are then plain strings. Otherwise
check `typeof result.stdout === 'string'`, or render the stream with `std.text.excerpt`, which marks
the gap. Do not put a stream straight into a template literal: TypeScript accepts it there, and an
excerpt prints as `[object Object]`. `workflow validate` reports it, as QC007 of the
[durability lint](cli-contract.md#durability-lint).

```ts
const sha = (
  await ctx.exec('sha', ['git', 'rev-parse', 'HEAD'], { overflow: 'fail' })
).stdout.trim();
// At most 60 kB of the diff enters the checkpoint, and the prompt says how much is missing.
const { stdout } = await ctx.exec('diff', ['git', 'diff', 'main...HEAD'], {
  maxOutputBytes: 60_000,
  overflow: 'head',
});
const evidence = std.text.fence(std.text.excerpt(stdout), 'diff');
```

A cut result completes the step, so a resume replays it even under a larger `maxOutputBytes`. A step
that fails under `fail` stays unfinished, and a resume with a larger cap runs it again. The
`std.exec` Git helpers use `fail`. With `onError: 'return'` that failure settles and replays like
any other, so a larger cap then needs a new step ID, or a fork that invalidates the step. `fail`
also refuses a step that completed earlier with incomplete output. JSON commands always fail on
overflow and refuse the other modes. `truncated` says that a stream was cut. It is also true when a
process that left the command's group kept its pipes open: that stream is a string without its end,
and a larger cap does not help. POSIX adapters own the process group, reap same-group descendants
after exit, and bound inherited-pipe draining. A child that escapes into a separate session/group is
outside that ownership, as with native agents. Windows process-tree semantics are weaker; filesystem
durability uses the existing local POSIX contract.

Identity covers the command, canonical cwd, hash of the explicit environment overlay, stdin digest,
`inheritEnv`, `scrubEnv` when it is enabled, the names in `passEnv`, accepted exit codes, output
schema/mode, and `onError` when it is `'return'` (omitting it and passing `'throw'` are the same
identity). `timeoutMs`, `maxOutputBytes`, `overflow`, and `retry` are policy, so changing them does
not invalidate completed work. Sticky run policy accepts `kind: 'exec'`, timeout/output caps, and
retry. Unfinished effects retain the existing explicit redefinition/history behavior; completed
identity changes require a new run or an appropriate fork. Repeated observations need fresh IDs or a
read-only `ctx.poll`: a command poll runs one command per check, and an observer can run its
commands through `context.exec`.

`meta` attaches JSON labels to the step record, like `StepDefinition.meta`. It is neither identity
nor policy, so relabelling never refuses a resume. `inspect` shows a step with a string
`integration` label as `integration.op`; integration helpers such as
[`quiet-choir/github`](github.md) record `{ integration, op }`. An
[exec fixture rule](rehearsal.md#command-fixtures) can match a command by its `op`. A non-JSON value
is rejected before the command runs.

The default environment inherits the parent plus `env`. `inheritEnv: false` supplies only the
variables that `passEnv` names, that overlay and engine metadata (the selected executable or shell
may itself add variables). Rotating authentication belongs in the parent environment. Explicit
overlay values and stdin are hashed, not checkpointed; output can still contain anything the command
prints. The `QUIET_CHOIR_` prefix is reserved. Children receive `QUIET_CHOIR_IDEMPOTENCY_KEY`
(`runId/stepId`), `QUIET_CHOIR_RUN_ID`, `QUIET_CHOIR_STEP_ID`, and `QUIET_CHOIR_ATTEMPT`. Scripts
must implement their own reconciliation; the runtime cannot make external writes exactly once. For
GitHub, [`quiet-choir/github`'s writes](github.md#writes) package it: each comment, thread reply,
issue create, close or reopen, alert dismissal, pull request create or edit, merge and failed-run
rerun is one `ctx.step` that finds its own earlier write by a marker or by the state it left, or
acts only when a preceding read says it still needs to; the merge is also pinned to a head SHA by
GitHub.

A command that should see only a few host variables names them in `passEnv`, with
`inheritEnv: false`: `{ inheritEnv: false, passEnv: ['PATH', 'HOME', 'LANG'] }`. Each is read from
the parent environment when the command starts, and one that the host lacks is skipped. `env`
applies on top, then the `QUIET_CHOIR_` variables. Do not copy host values into `env` for this: they
are hashed into identity, so a resume from a shell with another `PATH` is refused, and an exported
fixture rule does not match on another machine. With `passEnv` only the names are recorded and part
of identity, sorted and without duplicates, so a changed value reuses the completed step and a
changed list refuses it. An omitted and an empty list are the same identity. A name that is not an
identifier, a `QUIET_CHOIR_` name, and any name without `inheritEnv: false` are rejected before the
command runs. A custom `ProcessRunner` receives the names as `ProcessRunRequest.passEnv` (present
only when there are any) and must read them from its own environment; one that ignores them starts
the command without its `PATH`.

A command that launches `claude`, `codex` or a wrapper around them can opt in to the host
agent-session scrub that agent children always get, with `scrubEnv`. `true` removes the names
`childEnvironment` removes ([harness isolation](harness-isolation.md): `CLAUDECODE`,
`CODEX_THREAD_ID`, `TRACEPARENT`, most `CLAUDE_CODE_*` names and the rest) and keeps authentication
and configuration such as `ANTHROPIC_*`, `CLAUDE_CODE_OAUTH_TOKEN`, `CLAUDE_CODE_USE_*` and
`CODEX_HOME`; an array removes those plus its exact names, as `CliHarnessOptions.scrubEnv` does. The
scrubbed parent comes first, then `env`, so the overlay can restore a scrubbed name; the
`QUIET_CHOIR_` variables are added last and always delivered. `scrubEnv` with `inheritEnv: false` is
rejected before the command runs, since nothing is inherited, and so is a name that is not an
identifier. Omitted or `false` keeps full inheritance, which stays the default (#337): most commands
(Git, `gh`, `npm`, scripts) are unaffected by these variables, some tools read `TRACEPARENT`,
`AI_AGENT` or `CLAUDE_CODE_*` settings on purpose, and a new default would have changed every
existing workflow's commands and the identity of their completed steps. Enabled, the scrub enters
identity as its sorted, deduplicated extra names (`true` and `[]` are the same identity), so
toggling it on a completed step needs a new ID; omitting it or passing `false` leaves identity and
the recorded summary byte-identical. Host values and the removed names are never recorded, and
completed replay does not read the environment. A custom `ProcessRunner` receives the extra names as
`ProcessRunRequest.scrubEnv` (present only when enabled) and must honor it like `inheritEnv`;
`NodeProcessRunner` applies it with `childEnvironment`.

## Commands inside a callback or observer

A `ctx.step` callback or `ctx.poll` observer cannot call durable `ctx.exec`. It runs commands
through its own context instead: `context.exec(argv, options)` and
`context.exec.json(argv, { schema })` take the same command and options as `ctx.exec`, without an
ID, `worktree` or `retry`; `meta` is not recorded and only labels the command for exec fixture
rules. They go through the same runner as `ctx.exec` (`RunOptions.execRunner`, or `processRunner`),
with the same five-minute and 1 MiB defaults, environment overlay, opt-in `scrubEnv`, `passEnv`,
reserved `QUIET_CHOIR_` prefix, exit-code and JSON rules.

These commands are **not durable effects**. They are never replayed or reused, and they run again
whenever the parent reruns: on a retry, on a resume of an unfinished step, and on every poll check.
Treat them as at least once. The child gets the parent's metadata, so `QUIET_CHOIR_IDEMPOTENCY_KEY`
equals the callback's `context.idempotencyKey` and `QUIET_CHOIR_STEP_ID` names the parent step or
wait. It is registered under the parent's ID and attempt, so a runner killed while it runs leaves a
`lock/processes` record that orphan recovery reports (`run.orphans`) or stops (`--kill-orphans`) on
resume. A command still running when the callback or observation settles is terminated before the
step finishes; call `context.exec` only while the callback is active. An observer's commands are
aborted with its observation signal, so `observeTimeoutMs` and the deadline bound them.

The runtime does keep a record of them, for `workflow fixtures` only: the parent's step or wait
record carries `innerCommands`, each command's argv or shell source, its `envSha256` and
`inputSha256` digests (never environment values or stdin) and its raw result (exit code, signal,
stdout and stderr), at most 256 commands and 1 MiB of output per attempt and 16 MiB of output per
run.

> **Command output is retained.** Whatever a command prints, including secrets, can be stored in the
> checkpoint and journal, whether the command succeeds or fails. For `context.exec.json` the
> `schema` filters only the parsed value you get back, not the raw stdout that is kept. Do not print
> credentials from these commands. See [storage](storage.md#record-schema-revision) (Revision 15)
> and [rehearsal](rehearsal.md).

A failure throws an `ExecError` into the parent attempt; left uncaught, it fails the step and the
attempt history keeps its exit code and bounded output heads and tails. `onError: 'return'` resolves
to `{ ok: false, error }` with the same `ExecStepError` fields as a settled `ctx.exec`, but the
failure is not a reusable result: a rerun of the parent runs the command again. Cancellation and a
missing process adapter still reject. Sticky run policy rules (`RunOptions.policy`) do not apply to
these commands; set `timeoutMs` and `maxOutputBytes` in the call. Nothing about them enters
identity: a step is still identified by its callback source, or only by its `version` with
[`identity: 'version'`](packages.md#steps-in-lib), and a wait by its observer.

### The time limit of a callback

`timeoutMs` in the step limits the callback of one attempt, with all its commands. Without it there
is no limit; each command still has its own.

```ts
await ctx.step('suite', {
  input: { head },
  schema: z.object({ passed: z.boolean() }),
  timeoutMs: 45 * 60_000,
  async run({ exec }) {
    await exec(['npm', 'ci'], { timeoutMs: 10 * 60_000 });
    const { code } = await exec(['npm', 'test'], { timeoutMs: 30 * 60_000, okExitCodes: 'any' });
    return { passed: code === 0 };
  },
});
```

When the limit passes, `context.signal` aborts, which also stops the running commands. The attempt
fails with kind `timeout` once the callback has ended, also when the callback returned a value. Only
a configuration error stays what it is, because `onError: 'return'` must not save it. `retry` and
`onError` then work as for any failure. A callback that ignores its signal is not abandoned: it
could still work while the next attempt starts, so the runtime waits for it. Nothing can stop
synchronous work such as `execFileSync` either; its attempt fails once that work has ended.

`workflow tick` lets a callback with a limit finish [after its deadline](waits.md#the-deadline), as
it does a command, and stops one without. So give a long callback a limit when tick may run it. The
limit is policy: it is not part of the step's identity, and changing it does not run a finished step
again. Run policy rules do not set it, because a rule for all steps would then stop callbacks that
were never meant to have one.

When a poll's check is one command, use the [command form of `ctx.poll`](waits.md#command-polls)
(`{ command, output, done }`) instead of an observer. Each check runs the command through this same
path, owned by the wait, and `done(output, previous)` decides the outcome. Unlike an observer's
`context.exec`, the command, its semantic options and its `output` schema are part of the wait's
identity, and `workflow pending` shows the command.

## Files

`ctx.cwd` and `StepContext.cwd` expose the canonical run directory. `ctx.readFile(id, path)` records
a UTF-8 snapshot and its SHA-256. Its default 1 MiB cap can be raised with `maxBytes` on resume; it
checks the actual read, not only the initial stat size. Replaying the read returns the saved
snapshot even if the file changed. It rejects content that is not valid UTF-8 rather than saving a
lossy snapshot; use binary-specific local callbacks for binary content.

`ctx.writeFile(id, path, content, options)` writes exact UTF-8 bytes and records only
`{ path, sha256, bytes, previousSha256 }`. Content hashes participate in identity; content is not
stored by the write effect. Workflow inputs or an earlier read may separately contain the content. A
new file inside the workflow's directory, and each parent directory it needs, get the permissions
that the umask gives, usually 0644 and 0755, as from Git and `std.exec.committedArtifact`. Outside
that directory (`allowOutsideCwd`) they are private: 0600 and 0700. What counts is where the file
really is, after symlinks. An existing file keeps its mode, and existing directories do not change.
Write a secret outside the directory, or set the umask to 077. Publication uses a same-directory
temporary file, file fsync, rename, and directory fsync. File effects accept regular files only, not
devices, FIFOs, or directories.

`ifMatch: null` creates exclusively. A SHA-256 requires that baseline, checked again immediately
before publication. If the desired bytes are already present, either form succeeds without writing.
An `ifMatch` failure names the path as the workflow passed it and what it found there: an existing
file and its SHA-256, a missing file, or content with another SHA-256. `previousSha256` is the hash
observed on that attempt, so an idempotent retry can report the desired hash rather than the
original baseline. A hash check plus rename is an **optimistic check**, not an atomic content
transaction against unrelated writers. It does not replace worktree isolation or coordination.
Paths, including existing symlink targets and missing-file parents, resolve against cwd;
`allowOutsideCwd: true` is required to escape it on both reads and writes. This is a path guard, not
a sandbox against hostile processes racing directory replacements.

Both file effects accept `onError: 'return'` and then return
`Settled<ReadFileResult, FileStepError>` or `Settled<WriteFileResult, FileStepError>`. The final
failure is saved with `message`, `kind`, `attempts`, the `path` as the workflow passed it, and a
`reason` to branch on:

| `reason`      | Meaning                                                                         |
| ------------- | ------------------------------------------------------------------------------- |
| `missing`     | The file to read does not exist, or a SHA-256 `ifMatch` found no file.          |
| `exists`      | `ifMatch: null` found a file.                                                   |
| `changed`     | A SHA-256 `ifMatch` found other content.                                        |
| `not-regular` | The path is a directory, a device or another non-regular file.                  |
| `too-large`   | The file exceeds `maxBytes`.                                                    |
| `not-utf8`    | The file is not valid UTF-8.                                                    |
| `io`          | Any other filesystem error, such as `EACCES`; the message starts with its code. |

After a failed `ifMatch`, `foundSha256` is the SHA-256 of the content found, or null for a missing
file. A file failure never has the command kind `process`, so `retry.on: ['process']` does not retry
it: its kind is `unknown`, or `timeout` when the filesystem itself timed out. A thrown failure has
the same `reason`, `path` and `foundSha256`, and the errno `code` when there was one.

A settled failure replays on resume even after the file changes. One saved before schema revision 24
replays as it was: without `reason`, and with kind `process` for a missing file. Like commands, only
`onError: 'return'` enters identity.

Four things reject before the effect starts, whatever `onError` says, and record no step: invalid
options or content, an empty path or one with a NUL, a path outside cwd, and a symlink whose target
is outside cwd. Every other path failure belongs to the effect. A parent that is a regular file
(`ENOTDIR`), a symlink loop (`ELOOP`) and an unreadable directory (`EACCES`) have reason `io`. A
dangling symlink, as the file or as a parent, has reason `not-regular`; it is never replaced. The
effect never opens a path that does not resolve, because it may lead outside cwd, and each retry
resolves it again. A retry whose link now leads to another path keeps the first failure.

A step's identity holds the resolved path, or the path as written while it does not resolve. The two
are the same without a symlink, so a saved outcome replays whether or not the path resolves today.
With a symlink they differ: a settled failure is refused as changed once the link is repaired, and a
completed step whose link broke fails the run with the path's failure until the link is repaired.

`std.exec.committedArtifact(ctx, path, content, { ifMatch, onError })` publishes the same way as a
commit on the workflow checkout. It compares `ifMatch` with the committed file.

## Guarding a mutation

`guardFile(ctx, id, path, body, { onChange: 'restore' | 'error' })` saves the current uncommitted
text as a raw Git blob, journals one body outcome, then compares and restores the file in one
command. No blob bytes appear in command output or checkpoints. The baseline blob stays pinned under
`refs/quiet-choir/guards/` until restore finishes, so `git gc` cannot prune it in the meantime.
`--no-filters` preserves CRLF. The default is to restore silently; `'error'` restores first and then
rejects if content or permission bits changed. The file must be a regular UTF-8 file inside cwd
(symlink leaves are rejected), cwd must be in a Git repository, and Git/Node must be installed.
`maxBytes` defaults to 1 MiB. `version` declares changes in closed-over body dependencies; body
source and onChange policy participate in its journaled identity. The baseline and restore steps are
fingerprinted on a versioned guard identity (guard program version, path, `maxBytes` and the
baseline blob, mode and ref), not on the Node binary path or the inline program text, so a Node
upgrade or path change does not strand a resumed guard. quiet-choir bumps the version only when the
guard program's behavior changes.

The body must return JSON. Its success or ordinary failure is terminal for that guard ID, preventing
a failed body from rerunning after an already completed restore replays. Retrying that whole body
requires a new guard ID, a new run, or a fork that invalidates every step of the guard:
`--invalidate '<id>/**'`. The error of an agent call that hit its turn, budget or idle limit names a
fork that invalidates that call only. Do not use that one for a call in a guard body: the fork
reuses the body's completed steps, although the restore undid what they did to the file.

A used-up usage window (`rate-limit`), an overloaded provider (`overloaded`), a lost connection
(`network`) or an expired login (`authentication`) is different. The file is restored and the run
fails, and `workflow resume <run-id>` runs the guard again: it saves the file as it is then, runs
the whole body and restores the file. The steps of the second round are under `<id>/round-2/`, the
next ones under `<id>/round-3/`. A step that the body had completed runs again too, because the
restore undid what it did to the file. Keep work that must not repeat outside the body.

- **A caught failure is not a durable decision.** If the workflow catches such a failure and goes
  on, every later resume runs the body again and pays for its agent calls again. When the body then
  succeeds, the fallback is skipped, and the run stops with `Replay skipped recorded steps` if the
  fallback had recorded any. For a durable fallback, call the guard in
  `ctx.map(id, [0], { concurrency: 1, onError: 'return' }, ...)` without `throwOn`, and branch on
  the result. That saves the failure, and the guard does not run again.
- **Create context views inside the body.** The steps of a `ctx.within` view that was bound outside
  the guard keep their IDs, so a second round fails with `Duplicate step ID`.
- **An edited body is refused**, also with `--accept-code-change`, although the resume would reuse
  nothing of the ended round. Use a new run.
- **`workflow check-resume` does not know about rounds.** It still reports `refinalizable: true` and
  "zero repeated effects" for such a run, and the failure's hint says that completed steps are
  reused. The resume does repeat the body.

A restore failure can resume without rerunning a settled body. Neither cancellation, runner death,
suspension, nor external writers are filesystem rollback: after a hard kill an unfinished body may
rerun before restoration. The durable baseline still replays the original blob. Do not treat this as
automatic restore-before-retry or concurrent-writer protection.

## Rehearsal

CLI `--dry-run` spawns no command, except one that you declare `live: true`, records them in
`commands`, and uses temporary state. A command is answered by the first matching `exec` rule of the
fixture file, if any, and otherwise synthesized: plain stdout is empty and JSON follows the schema,
so the exercised branch may differ from reality. For a read-only command whose real output the plan
needs, such as `git rev-parse HEAD` or a listing, pass `live: true`: it then runs for real, also
when a rule matches it, and is listed with `outputSource: 'live'`. See
[live commands](rehearsal.md#live-commands) before you do. `--harness fixture` answers agents from
`calls` and commands from `exec` rules without spawning; unmatched commands run for real there, and
worktree Git always does. A file with `"commands": "fixture"` fails an unmatched command at its step
in both modes. `workflow fixtures` exports completed command results as exec rules keyed by argv and
environment/stdin digests, and settled or absorbed command failures as rules with their exit `code`
and recorded output when a command result reproduces them (an exit code outside `okExitCodes`, an
`exec.json` accepted nonzero exit without JSON, or an `exec.json` schema failure). Any other
failure, such as a command that could not start, a timeout, a signal or an output-limit failure,
becomes an `exec` rule with `error`: the command rejects with an `ExecError` of that message, of
`kind` (default `process`), with the exit code, signal, output and `started` in `diagnostics`. Such
a rule can be written by hand too. File effects, local callbacks, and top-level workflow code still
run for real unless `--stub-steps` or a [`steps` entry](rehearsal.md#step-outputs) replaces them.

Commands a callback or observer runs through `context.exec` are rehearsed the same way: synthesized
or answered by an `exec` rule, and listed in `commands` with `parentStepId` set to the step or wait
(null for `ctx.exec`). A rule's `step` matches the parent's ID. `occurrence` counts distinct step
IDs, so all of one parent's commands share an occurrence. `call` tells them apart: it selects the
nth command of that parent, counted per attempt, so two identical `gh pr checks` commands in one
callback can get different answers (`argvPrefix` also works when their argv differs). Each check of
a command poll counts as a call. `context.exec` takes `live: true` too, except in a step with a
`worktree`. Each check of a command poll is rehearsed the same way, with `stepId` and `parentStepId`
set to the wait ID, and a command poll's own `live: true` keeps it real. A dry run makes up to five
checks of a poll in one process, each rehearsed this way; see
[repeated poll checks](rehearsal.md#repeated-poll-checks). `workflow fixtures` exports these
commands as `exec` rules keyed by the parent's ID, argv and digests: a step's latest attempt, or a
poll's terminal check, with `call` only where the parent ran more than one matching command. See
[command fixtures](rehearsal.md#command-fixtures) and the
[verified cookbook](../plugins/agents/quiet-choir/skills/quiet-choir/references/patterns.md#commands-and-test-verdicts).
