# Durable waits and ticking

A read that selects a workflow branch belongs in `ctx.step`. A read that only says “keep waiting”
belongs in a read-only poll. Use occurrence IDs derived from replayed data when selecting work in
successive rounds; an incomplete collection is an error, not an empty selection. Reconcile external
writes inside `ctx.step`, using idempotency keys, markers, or conditional APIs where available;
[`quiet-choir/github`'s writes](github.md#writes) are that pattern packaged for comments, thread
replies, issues, code-scanning alerts, pull requests, merges and failed-run reruns.

| Operation                                                                  | Saved result                                                                   |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `ctx.now(id)`                                                              | One clock reading, replayed unchanged                                          |
| `ctx.sleep(id, milliseconds)`                                              | `null`, with a relative timeout pinned on first open                           |
| `ctx.sleepUntil(id, epochMs)`                                              | `null`, with an explicit absolute deadline                                     |
| `ctx.poll(id, { input, schema, every, observe, timeoutMs })`               | A typed `poll` or `deadline` outcome; `deadline` can replace `timeoutMs`       |
| `ctx.poll(id, { input, schema, every, command, output, done, timeoutMs })` | The same outcomes; each check runs `command` ([command polls](#command-polls)) |
| `ctx.wait(id, { signal?, poll?, timeoutMs?, deadline? })`                  | One recorded winner, discriminated by `by`                                     |

At least one source is required. Relative timeout and absolute deadline are mutually exclusive. Each
sleep/poll/wait creates exactly one `wait` record; `now` creates a normal local step. Existing
`ask`/`approve` records retain their `ask` identity and raw answer shape, sharing the same wait
coordinator. Completed legacy sleep records still replay; unfinished legacy sleeps use their saved
wake time and the previous blocking path. New forks ask or wait afresh rather than copying a prior
run's external decision.

## Clock and identity

Use input, previously recorded data, or `await ctx.now('started-at')` to derive an absolute
deadline. Never compute a relative sleep from a live body `Date.now()`: a later replay changes its
identity. `RunOptions.clock` supplies `now(): number` and
`sleep(milliseconds, signal): Promise<void>`; the default uses system wall time. Custom clocks must
return nonnegative, integer epoch milliseconds through year 9999, and timers must reject promptly on
cancellation. Clock adjustments and laptop sleep can delay actual checks; deadlines do not guarantee
execution at an exact instant.

A wait fingerprints its original timeout/deadline, the signal's full question contract, and the
poll's input, schema, normalized spacing, and observer source. Captured dependencies belong in
`input`; source hashing cannot inspect closures. Waiting and completed identities are pinned even
with code-change acceptance. Use new IDs and immutable subjects for new decisions, such as an exact
commit SHA. Changing an explicit deadline under the same ID fails instead of silently extending it.
The poll's `observeTimeoutMs`, `onError` and `noteSchema` are execution policy, not identity: none
is persisted in the wait request, and all may change on resume. A command poll fingerprints its
prepared command and `done` in place of an observer; see [command polls](#command-polls).

### Callback source and loaders

A poll's `observe` (a command poll's `done`) enters the fingerprint as a digest of its source text
as the loader that imported it prints it, not of the text you wrote. One callback printed three ways
under `tsx` (the CLI), Vitest 4 and Node's type stripping, differing in quote style, `void 0`
against `undefined`, folded constants and number spelling, so no whitespace or comment normalization
makes them equal. The CLI always loads through `tsx`, so its runs agree with themselves. A waiting
poll started under one loader and resumed under another (the CLI and an embedder or test runner), or
after the bundled `tsx` or esbuild changes how it prints, fails with `wait changed` although nothing
was edited. When that text is the only difference, the refusal appends that it is the poll's
`observe` (or `done`) source text, hashed as the loader printed it, and names the ways out:

- Resume under the loader that started the run.
- Fork the run (`--fork-from`, or `RunOptions.forkFrom`). A fork waits afresh instead of copying the
  wait, and reuses completed effects.
- Use a new wait ID.

A test that deliberately crosses loaders builds the callback from fixed text, such as
`new Function('output', 'return { done: true, value: output };')`, so every loader prints it the
same way (`test/step-exec-workflow.ts`). The built-in helpers, such as the GitHub waits, carry a
versioned identity with no callback text and are unaffected. Their refusals never carry this hint. A
real edit to the callback is still refused, and this is deliberate: identity keeps detecting it. See
[ADR 0059](decisions/0059-keep-poll-callback-identity-as-loaded-source.md).

## Checks and outcomes

`observe` receives `{ signal, idempotencyKey, attempt, cwd, exec, previous }` and returns either
`{ done: true, value }` or `{ done: false, note? }`. It must read external state without writes,
nested context operations, or cached answers. The engine prohibits durable and observational context
operations inside observers; it cannot prevent arbitrary filesystem/network writes by trusted
JavaScript. Parse terminal results through the supplied Zod schema. Unknown object keys are
projected away before lossless JSON validation.

The body gets the saved value parsed with `schema` again, on the first run as on every resume, and
the same holds for the answer of a signal or question. The schema must therefore accept its own
output, and a transform that is not idempotent applies twice. If the schema refuses its own output,
the wait fails and stays unfinished, and each resume fails the same way. Fix the schema and use a
new wait ID, or fork the run.

Run commands such as `gh pr view` through `context.exec(argv, options)` or
`context.exec.json(argv, { schema })` rather than spawning them yourself. They use the run's process
runner, are owned by the wait for orphan recovery, stop with the observation's signal (so
`observeTimeoutMs` and the deadline bound them), and are rehearsed and fixture-answered like
`ctx.exec`. They are not durable effects: every check runs them again. The wait's record keeps the
commands of the observation that completes it, with their raw stdout and stderr, for
`workflow fixtures`, so output an observer command prints, including secrets, can be stored in the
checkpoint and journal ([details](command-effects.md#commands-inside-a-callback-or-observer)). A
child process the observer spawns itself (`child_process`, `execFile`) is not registered for orphan
recovery and is not stopped with the observation unless you pass it the `signal`. See
[commands inside a callback or observer](command-effects.md#commands-inside-a-callback-or-observer).
`{ live: true }` keeps one real under `--dry-run`. When the whole check is one command, a
[command poll](#command-polls) declares it instead. For pull request CI, reviews and merges,
[`quiet-choir/github`'s waits](github.md#waits) package these observers and their rules.

`previous` is the wait's persisted progress before this check: `previous.note` is the latest
nonterminal note, `previous.checks` the number of earlier checks (tolerated errors included), and
`previous.openedAt` the wait's first-open time. On the first check `note` is null and `checks` is 0.
The values come from the checkpoint, so they survive suspend, tick and resume, unlike closure state
in a freshly imported observer; a debounce such as "Completed on two consecutive checks" keeps its
flag in the note. `previous` is frozen. Keep any other timestamps you need in the note.

Pass `noteSchema`, a Zod schema, to type and validate the note. `N` is inferred from it, so
`ctx.poll('ci', { …, noteSchema: z.object({ seen: z.boolean() }), observe: ({ previous }) => … })`
types `previous.note` as `{ seen: boolean } | null` with no type arguments, and a note you return
must match it; a `ctx.wait` poll source infers it the same way. Returning `note: null`, or
forwarding `previous.note` as the note, is allowed whatever the schema. Without `noteSchema`, `N` is
`JsonValue` and the saved note is trusted: narrow or parse `previous.note` yourself. With it, the
schema runs in both directions. A nonterminal note you return is parsed before it is saved, and the
saved output replaces it (a `z.object` drops unknown keys); the saved note is parsed again before
the next check sees it, so a note left by an older version of the body is checked against the
current schema before your observer runs. Null is outside the schema: the first check's `null`, and
the null saved for a `{ done: false }` without a note, pass through unparsed, so the schema need not
be nullable. A note that fails the schema fails the wait with an error whose `code` is
`QUIET_CHOIR_POLL_NOTE_INVALID` and whose `cause` is the Zod error, recorded with error kind
`schema`; the message says whether the note was returned by `observe`/`done` or saved by an earlier
check. A read-back failure happens before the observer runs and does not count as a check, and
`onError` never tolerates either failure. A valid signal still wins first. Because the schema is
applied to its own output on the next check, it should accept what it produces: avoid transforms
that are not idempotent. `noteSchema` is policy, so you may change it on resume. To migrate a
changed note shape, make the schema accept the old shape (a union), or reset an incompatible note
with `.catch(null)`; otherwise use a new wait ID. Notes are still limited to 16 KiB after parsing,
and the optional-field output type of a schema is accepted (`{ label?: string | undefined }`), since
undefined members are dropped when the note is saved.

`noteSchema` callbacks (refinements and transforms) run under the same guard as observers and must
not call `ctx` operations; one that does fails the wait with the nested-operation error.

`ctx.poll` infers `T` only from `schema`, `N` only from `noteSchema` and a command poll's output
type only from `output`; a callback's return never widens or narrows them. An `observe` or `done`
callback, with or without parameters, may return a literal terminal value from a conditional
expression or from `if`/`return` statements without `as const`, and the value is checked against the
schema's type:

```ts
const color = await ctx.poll('ci', {
  input: { pr },
  schema: z.enum(['green', 'red']),
  every: 30_000,
  timeoutMs: 3_600_000,
  observe: async () => ((await ciPassed(pr)) ? { done: true, value: 'green' } : { done: false }),
}); // PollOutcome<'green' | 'red'> | DeadlineOutcome
```

Capturing the result keeps array literals as readonly tuples (`[1, 2]` is `readonly [1, 2]`), so the
result is checked against a readonly view of the schema's type (`PollReadonly<T>`, and
`PollReadonly<N>` for the note): an array literal matches `z.array(…)`, a tuple schema or an array
`noteSchema`, while a wrong element type is still rejected. The outcome keeps the schema's own type,
such as `number[]`, because the runtime parses the value with `schema`.

A callback with parameters, a rest parameter included, is typed exactly as with explicit type
arguments, against the schema's type, so a literal it builds through a nested generic call such as
`Promise.resolve(…)` or `.map(…)` is kept too, and an annotated observer that returns
`Promise.reject(…)` still type-checks. A parameter annotation never supplies the note type: without
`noteSchema`, `previous.note` is `JsonValue`.

Two shapes can still widen a literal. A callback without parameters loses one created inside a
nested callback, such as `items.map(() => ({ state: 'green' }))`: give the outer callback its
parameter (`async (context) => …`, `(output) => …`). A call with explicit type arguments
(`ctx.poll<T, N>(…)`) uses the older overloads, where a callback without parameters can widen;
prefer `noteSchema` to explicit type arguments.

`every` is a positive integer interval, or `{ initialMs, maxMs, factor? }` with factor defaulting to
two. Spacing grows after nonterminal checks up to `maxMs`, measured from check completion. It is a
minimum interval, not scheduler latency. `ctx.poll` requires a finite time bound. General `ctx.wait`
can be unbounded. By default a thrown observer error fails the invocation; a later explicit resume
can retry the check, and `workflow tick` never retries a failed run. Nonterminal progress overwrites
`checks`, `note`, and `nextCheckAt`; notes are limited to 16 KiB. Naps do not write checkpoints. The
wait has one attempt; `checks` counts observations across resumes. Existing per-body execution
diagnostics still grow with resumes: this is not history compaction or a claim that all run state
stays constant indefinitely.

Each observation gets its own `signal`, and observers must honor it. It aborts when the run is
cancelled or interrupted, when a body failure starts draining the run, when the wait's deadline
passes during the observation, and when the poll's `observeTimeoutMs` elapses. An observation
aborted by the failure drain records nothing (no check result, error or `lastError`) and reruns on
resume, so a hung observer no longer holds the failure for up to `observeTimeoutMs`; operations
still drain without a signal. `observeTimeoutMs` is a positive integer that defaults to 60 seconds
(`60_000`); an observation never runs past a deadline still ahead of it. If the deadline passes
during an observation, the observation's outcome is ignored and the wait resolves by `deadline` with
the last note. If `observeTimeoutMs` elapses first, the wait fails like a thrown observer, with an
error naming `observeTimeoutMs`. Raise it for an observer that legitimately takes longer than a
minute. An observer that ignores its aborted signal is abandoned after a fixed 2-second grace, also
when the run closes, fails or is interrupted, and the run records a warning in `waitWarnings` (shown
in the completed result's `warnings` and by `inspect`). Its JavaScript may keep running, but it can
no longer affect the run.

`onError: { tolerate, classify?, retryAfterMs? }` opts a poll into tolerating transient observation
errors, such as a 502 from an API or a status file that is briefly missing. Only a rejected
observation and an `observeTimeoutMs` expiry are candidates; the expiry's error has code
`QUIET_CHOIR_POLL_OBSERVE_TIMEOUT`, so `classify` can treat it as fatal. `classify(error)` returns
`'transient'` or `'fatal'`; without it every candidate is transient. A tolerated error counts as a
check, leaves the note unchanged and is recorded as `lastError: { message, consecutive, at }` on the
wait. The next check follows the poll's normal spacing, or `retryAfterMs(error)` milliseconds when
that returns a finite number of at least zero (null keeps the normal spacing; `0` checks again at
once, bounded only by `tolerate` and the deadline). `tolerate` is a positive integer: the error
after `tolerate` consecutive tolerated errors fails the wait with its own message, as does a
`'fatal'` classification or a callback that throws. Any successful observation resets the count. The
count is persisted, so it spans suspend, tick and resume. The deadline still wins: a tolerated error
at or after the deadline, including on the final check after a missed deadline, resolves the wait by
`deadline` with the last good note. `classify` and `retryAfterMs` run under the same guard as
observers and cannot call context operations. Never tolerated, with or without a policy: run
cancellation or interruption, context-operation violations inside an observer, an `observe` result
of the wrong shape, a terminal value that fails the schema, a note that fails `noteSchema` (returned
or saved), and an invalid or oversized note. A tolerated `observeTimeoutMs` expiry can leave the
abandoned observer running while the next check starts; the usual `waitWarnings` entry records it.

Each tolerated error also records one `wait.tolerated` run event, saved together with `lastError`
and announced after that save: `stepId` is the wait ID, `message` is the error message cut to 1024
characters (`lastError` keeps 4096), and `data` is `{ consecutive, tolerate }` plus `code` when the
error has a string `code`, such as `QUIET_CHOIR_POLL_OBSERVE_TIMEOUT` or `ENOENT`. It reaches
`onEvent`, `--events`, `workflow events` and `workflow inspect`'s recent entries, where its line
reads `tolerated 2/3: HTTP 502: Bad Gateway` ([observability](observability.md#event-stream)). The
error past the tolerance, and every error that is never tolerated, records no such event: it fails
the wait and the run as before, so `run.failed` names the wait and carries that error. The event is
an observation, not a durable effect: it is not replayed on resume, a completed wait replays without
it, and it never changes the wait's identity.

Each check uses fixed precedence:

1. A valid signal with recorded delivery time at or before the deadline wins. Signals use the same
   inbox, presentation, validation, and self-asserted actor as [questions](questions.md).
2. Otherwise a ready poll wins. If the process missed the deadline, it still gives the poll one
   final check against current state, even when its next scheduled check was later. That final check
   is bounded by `observeTimeoutMs` (60 seconds by default); if it does not finish in time, the
   deadline wins.
3. Otherwise an expired deadline wins, retaining the last nonterminal note.

The owner rescans signals after an awaited poll before committing its result. A late signal cannot
win; a late final poll can. Timestamp-based ordering trusts the filesystem writer, not an
independent authenticated clock. The recorded winner is final and replays without rechecking the
external system. Signal outcomes carry `value`, `at`, and `actor`; poll outcomes carry `value`,
`at`, and `checks`; deadline outcomes carry `at` and `note`.

Never `Promise.race` durable operations: replay resolves completed operations in a different timing
order. Competing readiness sources belong in one `ctx.wait`. `Promise.all` remains useful for
independent waits and siblings. No general durable race between arbitrary effects is provided.

## Command polls

A command poll declares its check instead of writing an observer. Each check runs one command
through the run's process runner, validates its JSON stdout with `output`, and passes the parsed
value to `done`:

```ts
const outcome = await ctx.poll('ci', {
  input: { pr },
  schema: z.enum(['pass', 'fail']),
  every: { initialMs: 30_000, maxMs: 120_000 },
  timeoutMs: 3_600_000,
  command: ['gh', 'pr', 'checks', String(pr), '--json', 'name,bucket'],
  output: z.array(z.object({ name: z.string(), bucket: z.string() })),
  commandOptions: { okExitCodes: [0, 8] }, // gh exits 8 while checks are pending
  done: (checks) => {
    if (checks.some((check) => ['fail', 'cancel'].includes(check.bucket)))
      return { done: true, value: 'fail' };
    if (checks.every((check) => check.bucket !== 'pending')) return { done: true, value: 'pass' };
    return { done: false, note: { pending: checks.length } };
  },
});
```

`command` is an argv or `{ shell }`, and `output` the Zod schema of its stdout. `commandOptions`
takes `cwd`, `env`, `inheritEnv`, `scrubEnv`, `passEnv`, `input`, `okExitCodes`, `maxOutputBytes`
and `meta` (a label for exec fixture rules, never identity), but no `timeoutMs` (`observeTimeoutMs`
bounds each check), no `onError` (the poll's `onError` applies) and no `overflow` (output past the
cap always fails the check). `live: true` keeps the command real under `--dry-run`. `input`,
`schema`, `every`, `noteSchema`, `observeTimeoutMs`, `onError` and the time bound mean what they
mean for an observer; `noteSchema` types and validates the notes `done` returns and `previous.note`.
`ctx.wait(id, { poll })` accepts the same source, but there `done`'s output is typed `unknown`;
`ctx.poll` infers it from `output`. `noteSchema` types `previous.note` in both.

Each check runs the command as an observer's `context.exec.json(command, { schema: output })` would:
through `RunOptions.execRunner` (or `processRunner`), registered under the wait ID and attempt 1 so
orphan recovery covers it, and aborted with the observation's signal on cancellation, interruption,
the deadline or `observeTimeoutMs`. Its own timeout is `observeTimeoutMs` (60 seconds by default)
and its output cap 1 MiB unless `maxOutputBytes` sets another. Then `done(output, previous)` returns
`{ done: true, value }` or `{ done: false, note? }`, with the same frozen `previous` an observer
gets. `done` must be pure: it receives no context, and it runs under the observer guard, so a
context operation it reaches through a closure fails the run. The command runs again on every check;
only the terminal value and the last note are recorded.

A failing command throws an `ExecError`: kind `process` for a disallowed exit code, a signal, or
stdout that is not JSON after an accepted nonzero exit; `output-limit` when stdout exceeds the cap;
and `schema` for any other stdout that is not JSON or does not match `output`. Its `diagnostics`
keep the exit code and at most 1024 characters of the start and of the end of stdout and stderr. A
throwing `done` is handled the same way. Both are rejected observations, so they fail the wait
unless `onError` tolerates them; `classify` can read `error.diagnostics.code`.

The wait request records `poll.command`: the prepared command summary (`exec`: the command, the
canonical absolute working directory, SHA-256 digests of the `env` overlay and of stdin,
`inheritEnv`, `scrubEnv` when the [host agent-session scrub](command-effects.md) is enabled, the
names (never the values) in `passEnv`, the sorted accepted exit codes and `structured: true`) and
the JSON Schema of `output`. `poll.observe` holds the digest of `done`'s source. Changing the
command, its `cwd`, `env`, `inheritEnv`, `scrubEnv`, `passEnv`, `input` or `okExitCodes`, `output`,
or `done` under the same ID fails with "wait changed; use a new ID"; `live`, `observeTimeoutMs`,
`onError` and `maxOutputBytes` are policy. The working directory is absolute, so moving the checkout
under a waiting command poll is an identity change, as for `ctx.exec`. As with an observer, `done`'s
digest is its source text as loaded; see
[callback source and loaders](#callback-source-and-loaders). The command and its options are
validated and its working directory resolved when the wait opens, so an invalid command, an unknown
option or a missing `cwd` fails the wait before its first check. Observer polls never record
`poll.command`, so their requests and identities are unchanged.

Under `--dry-run` each check's command is synthesized from `output`, or answered by an exec fixture
rule matching the wait ID, and listed in the rehearsal's `commands` with `stepId` and `parentStepId`
set to the wait ID. With `live: true` it runs for real and is listed with `outputSource: 'live'`. A
`--stub-steps` pattern or a [`steps` entry](rehearsal.md#step-outputs) matching the wait ID still
completes the wait without running the command. A dry run checks the poll up to five times in one
process, on a virtual clock, so a `done` that is terminal only on a later check is rehearsed too;
see [repeated poll checks](rehearsal.md#repeated-poll-checks). `workflow pending` shows the command
on the wait's row.

## Suspension and tick

After active effects and writes drain, long waits suspend without aborting siblings, rejecting the
wait promise, or unwinding body cleanup. `nextWakeAt` is the earliest deadline or next poll time, or
null for signal-only waits. Waits due within **1000 ms** stay in-process by default; a frequent poll
can therefore stay live indefinitely. `RunOptions.waitMode: 'block'` or `--wait-mode block` on
execute/resume keeps all waits live. The CLI records the mode, so a later `resume` or
`answer --resume` without `--wait-mode` keeps it; `tick` always suspends, for that execution only.
Await tracked operations; raw asynchronous body tasks do not keep a quiescent run alive. See
[question suspension](questions.md#suspend-and-resume).

A run can also suspend without a pending wait. The sticky `--max-window-utilization` gate refuses a
new agent attempt while the harness's latest subscription window is at or above the cap; when the
window's reset is known, the run drains like any refusal and then saves `suspended` with
`nextWakeAt` at that reset (or at an earlier deadline or poll of a wait it also has), keeping the
reason in `budgetStop`. An attempt that hits the used-up window suspends the run in the same way.
The CLI exits 75 and the suspended document carries `nextWakeAt`, so tick resumes the run once the
window has reset. The gate suspends even under `--wait-mode block`: a reset can be days away and a
blocked process cannot be resumed by tick. See
[the window gate](usage-and-budgets.md#gate-new-attempts-on-the-windows) and
[ADR 0053](decisions/0053-window-utilization-gate-suspends-until-reset.md).

```sh
quiet-choir workflow pending --state-dir /absolute/state --json
quiet-choir workflow tick --state-dir /absolute/state --json
quiet-choir workflow tick --state-dir /absolute/state --run review-1 --watch --timeout 540s --json
```

Tick reads checkpoints before importing any source. It resumes suspended runs whose `nextWakeAt` has
arrived or whose open signal has an inbox delivery, including runs interrupted by a signal or a tick
deadline (see [the deadline](#the-deadline)), and recovers `running` runs whose owner is gone. It
checks saved source bytes before import, claims the ordinary writer lock, and rechecks readiness and
source bytes under ownership. Concurrent ticks cannot both import and launch the same due run. The
normal replay compatibility checks still apply. Changed source reports `incompatible` without
modifying the checkpoint; use explicit
[code-change recovery](decisions/0006-code-change-recovery.md).

Before claiming a run, tick classifies both of its locks (the current lock and the legacy guard). A
live, unknown or remote owner of either, incomplete or unreadable lock metadata, or a live, unknown
or remote recoverer (`recovery.json`) is skipped as `locked`. A dead or released owner whose child
records are all dead is reclaimed through ordinary lock recovery, so a due suspended run behind a
lock left by a crash is resumed; so is a run whose recoverer died, whose marker the next acquire
reclaims. A dead or released owner with a live or unverified child record is skipped as `orphans`,
without resuming the run or changing its checkpoint; tick never kills orphans. A `running` run with
no lock or a reclaimable lock is stale: its owner was killed (OOM, sandbox teardown, a SIGKILLed
tick). Tick recovers it without waiting for a due time, after re-reading it under ownership. A run
someone killed on purpose is also resumed by the next tick unless it is ended first:
`workflow cancel RUN` saves a parked or stale run that no lock holds as `cancelled` under its lock,
and tick then observes it instead of resuming it
([ADR 0057](decisions/0057-end-an-unowned-run-as-cancelled.md)).

Recovery of a stale `running` run is capped. Before resuming, tick durably saves a `staleRecovery`
counter `{ count, completedSteps, at }` in the checkpoint. The count grows by one while the number
of completed steps is unchanged, and restarts at 1 when a step has completed since the last
recovery. After 3 consecutive recoveries without a new completed step, tick neither resumes nor
writes the run and reports it as `crash-loop`; inspect it and run the
`workflow resume RUN --state-dir DIR` command the message names (behind the detected launcher) to
retry explicitly. A clean suspension or completion removes the counter. A due suspended run behind a
dead lock never touches it. The counter is saved before the resume starts, so a crash anywhere in it
(import, type check or workflow body) counts. A harness configuration mismatch (see below) is
detected before the counter is saved and never counts toward the cap; a refusal that tick can find
only after importing the workflow, such as a harness kind change requested with an explicit
`--harness`, still counts.

Tick uses stored entrypoint/tsconfig/cwd. Local-only and default CLI-harness runs can resume
directly; custom/fixture adapters require the original embedding application to supply that live
adapter. Tick does not infer native configuration files, change grants, accept code, or kill orphan
children. Completed, failed, cancelled, and not-yet-due runs do not import. A failed or cancelled
run needs an explicit resume, not an automatic retry on every cron pass. Batch unreadable-run errors
are reported per run.

Each live CLI execution records `harness.configDigest`, a SHA-256 of its resolved CLI harness
configuration (custom binaries, output limits, `scrubEnv`, `harnesses.<name>`), never the values.
`tick`, `resume` and `answer --resume` compare the configuration they supply with it, and an omitted
`--harness-config` means the defaults. A mismatch refuses with `run.incompatible` without changing
the checkpoint; `error.details` has `previousConfigDigest` and `requestedConfigDigest`. Tick reports
a run it would resume with the CLI harness as skipped `incompatible` with the same message (exit 1
with `--run`), before importing the workflow, counting a stale recovery or using a `--max-runs`
attempt; with a fixture selection the resume itself ends `incompatible`. So a cron line for a run
started with custom binaries or limits must repeat the same `--harness-config` on every `tick` call:
tick reads no `QUIET_CHOIR_HARNESS_CONFIG`. To accept a different configuration, pass
`--allow-harness-config-change`; on tick it applies to every run that invocation resumes, so pair it
with `--run`. `killGraceMs`, fixtures and the harness selection are not part of the digest, a binary
named without a `/` is digested by name rather than by its PATH lookup, and a harness kind change
stays governed by `--allow-harness-change` alone. Records written before the digest existed stay
resumable and adopt the next execution's digest.

The result reports what this tick did. `resumed` has one `{ runId, outcome }` entry per run whose
resume started, with outcome `completed`, `suspended` (plus `nextWakeAt`, and a `message` when an
interruption caused it), `interrupted` (with a `message`: the deadline fired after tick claimed a
stale `running` run but before the runtime reopened it, so the run stays `running` with no owner,
keeps the stale-recovery count tick saved, and the next tick recovers it as stale), `failed`,
`cancelled` (only for a run saved as `cancelled`) or `incompatible` (each with a `message`). A
`resumed` entry also has `pastDeadline: { durationMs, steps }` when tick ran past its deadline to
let steps of the run finish: how long, and which steps. `skipped` has `{ runId, reason }` entries
for runs left alone: `not due`, `no longer due` and `deadline` (with `nextWakeAt`), `locked`, and
`orphans`, `crash-loop`, `incompatible`, `configuration`, `unreadable` or `cancelled` (with a
`message`). `configuration` means that the repository's [`quiet-choir.json`](configuration.md) would
make the resume fail: it is broken, or gone although the run used it, or the run already has
checkouts and nobody approved the file's command. The run keeps waiting, and the first tick after
you fix or approve it continues the run. A `locked` entry has a `message` only when tick moved a
live owner's lock aside and could not put it back; it names where that lock is kept, and tick leaves
the run alone for the rest of the invocation. `cancelled` means tick saved a stale or due run as
cancelled because a forced `workflow cancel` had killed its owner before it saved, and either the
run's cancel request names the dead lock tick retired, or an earlier tick accepted that request but
could not save the run ([ADR 0058](decisions/0058-honour-a-forced-cancel-in-stale-recovery.md)). A
`deadline` entry for a run tick never read, because the timeout had already fired, has a `message`
instead of `nextWakeAt`. `observed` counts runs that were already completed, failed or cancelled.
Each run appears in at most one entry; a later resume of the same run during `--watch` replaces its
entry. Without `--run`, each scan visits runs in ascending run-ID order (by character code, so
uppercase sorts before lowercase), whatever order the file system lists them in; `--max-runs N`
therefore resumes the first N due runs in that order. It bounds executed resumes across the
invocation; refusals before import do not count. With `--run`, exit is 0 when the run completed (in
this tick or earlier), 75 when it is still pending (not due, suspended again, interrupted by the
deadline or reported `interrupted`, locked, blocked by orphans, or skipped for the deadline or as
`configuration`), and 1 when it failed, was cancelled (including a `cancelled` skip), or is
crash-looping, incompatible or unreadable. `--watch` stops retrying a crash-looping run. Without
`--run`, individual run outcomes do not change exit 0. Command errors retain the
[CLI error contract](cli-contract.md).

`--watch` waits for the next due time or an inbox filesystem event, with a one-second fallback scan
for missed events. `--timeout` defaults to 540s and accepts ms/s/m/h. It says when tick
[stops starting work](#the-deadline), not when the command ends. Watch is a bounded local process;
nothing starts automatically after it exits. Install cron or launchd if periodic ticking is desired,
supplying absolute paths and a suitable executable PATH. For example:

```cron
* * * * * cd /absolute/project && /absolute/node /absolute/quiet-choir/bin/run.js workflow tick --state-dir /absolute/state --json >> /absolute/tick.log 2>&1
```

### The deadline

When `--timeout` has passed, tick starts nothing new. What then happens to the run that it is
resuming depends on what runs:

- **Agent calls, commands (`ctx.exec`) and callbacks with a time limit finish.** A `ctx.step`
  callback has one when the step sets
  [`timeoutMs`](command-effects.md#the-time-limit-of-a-callback); the commands that it runs through
  `context.exec` go on with it, and it may start more. These limits bound the work, and its results
  are saved as usual, with usage, transcript and worktree changes. So a session that is longer than
  `--timeout` is paid for once, and not again by every tick.
- **A call, a command or a callback that has not started does not start.** That covers one that
  waits for an [agent slot](agent-concurrency.md), one whose worktree is still being prepared, and
  the next attempt of a failed one.
- **A `ctx.step` callback without a time limit is interrupted**, with the commands it runs through
  `context.exec`, because nothing bounds it. The same holds for `ctx.decide`, file effects and
  merges. The next tick runs them again, under the usual at-least-once contract. A callback that
  ignores its signal delays the end of the command.
- **Questions and waits stay parked.** Nothing checks them any more.

Then the run is saved:

- A run that was kept from its next step is `suspended` with `nextWakeAt` set to now and
  `interruptedBy: { reason: 'Tick timeout reached.', at }`. The next tick goes on with that step and
  replays the finished ones from the checkpoint. This also holds when the workflow body caught the
  refusal of that step and returned a value or threw an error of its own.
- A run that only waits is suspended until its wait is due.
- A run whose last step finished is `completed`. One whose call failed is `failed`, and tick never
  resumes it.

So the command can take longer than `--timeout`, by up to the longest time limit of a call, a
command or a callback: 5 minutes by default for the first two, and up to 2 hours in the packages of
this repository. Tick logs this to stderr when the deadline passes, and the result says it
afterwards:

```json
{
  "resumed": [
    {
      "runId": "review-1",
      "outcome": "suspended",
      "nextWakeAt": 1798185600000,
      "message": "Tick timeout reached.",
      "pastDeadline": { "durationMs": 1384000, "steps": ["implement"] }
    }
  ]
}
```

The text output adds `ran 23m04s past --timeout to let implement finish`. The other due runs of a
batch wait until then, and this tick reports them as skipped `deadline`. Under cron the next ticks
overlap with it: they skip the busy run as `locked` and resume the others.

An agent that runs tick in its shell should keep this in mind. Such a shell stops waiting for a
command after some minutes and may stop the command later, which interrupts the session after all.
Use [`workflow start --resume`](cli-contract.md#workflow-start) there: it returns at once, and the
run goes on in its own process.

A `ctx.step` callback without a time limit, or a worktree `setup`, that takes longer than the whole
`--timeout` is started again by every tick. Give the step a `timeoutMs`. For a `setup`, give tick a
longer `--timeout` or resume the run with `workflow start --resume`.

### Interruptions and the claim margin

A first SIGINT, SIGTERM or SIGHUP to `execute`, `resume` or `tick` stops running agent calls,
commands and callbacks too, also when the deadline has already passed. The runtime drains the active
work and saves the run in the same way, with a reason such as `Workflow interrupted by SIGTERM.`,
and `execute`/`resume` still exit 130. The next tick repeats the interrupted effects, and an agent
call [goes on with its session](harness-controls.md#go-on-with-the-last-session). `inspect` shows
the run as `suspended` with an `Interrupted at …` line, and `inspect --watch` ends with exit 75. A
run that a signal interrupted while it was parking a long sleep or a question-only wait is also due
at once: the next tick imports it and it parks again, at the cost of one extra import. A new
execution clears `interruptedBy`. Explicit or workflow-scoped cancellation (a `CancelledError`, or
an embedder abort with any other reason) still saves `cancelled`, and a failure saves `failed`; tick
never retries either. A body that catches the interruption and throws an error of its own changes
none of this, with or without the interruption as its `cause`: the run is `suspended`, or
`cancelled` after a cancel. If that error was the body's own after all, the next execution meets it
again and the run fails. A step that had failed by itself before the signal, and a body that fails
when the signal kept it from nothing, still save `failed`. Embedders opt in by aborting
`RunOptions.signal` with a `RunInterruptedError`, or `RunOptions.drainSignal` to stop as tick does
at its deadline. See [ADR 0029](decisions/0029-persist-interruptions-as-resumable-suspensions.md).

If the deadline fires after tick saved the stale-recovery count for a `running` run but before the
runtime reopened it, nothing was saved as `suspended`: tick reports the resume as `interrupted`
(exit 75 with `--run`), the run stays `running` with no owner and no lock, and the next tick
recovers it as stale. The count tick saved stays, so the next recovery counts again, as for any
interruption that shows no progress. A resume interrupted while the saved record cannot be re-read
is reported `failed`.

`--claim-margin` stops tick from claiming a new run once less than the margin of its `--timeout`
remains, so a resume is not started only to be stopped before its next step. It accepts the same
ms/s/m/h syntax, defaults to 10% of `--timeout` (54s for the default 540s), must be smaller than
`--timeout`, and `0ms` disables it. A ready run seen inside the margin is left untouched and
reported as skipped `deadline` with its `nextWakeAt`; the next tick picks it up. Inside the margin
tick still reads each run's record, so terminal runs are still `observed`, not-due runs `not due`
and unreadable record revisions `incompatible`, but it checks no locks, orphan processes, crash-loop
count or workflow sources: a due or stale run that a full scan would report `locked`, `orphans`,
`crash-loop` or `incompatible` (changed sources) is reported `deadline` (75 with `--run`), and the
next tick classifies it. Once the timeout has fired, tick reads no more records: each run not yet
reported is skipped `deadline` with a message saying tick did not read it and no `nextWakeAt`, while
a run an earlier `--watch` pass reported keeps that entry. So past `--timeout` the scan adds at most
the read in progress, not a read of every remaining run. Exit codes are unchanged. `--watch` ends
when the margin starts instead of idling until the timeout.

`workflow pending --json` returns legacy question projections and general waits distinguished by
`kind: "wait"`, including deadline, next check, count, last note, `lastError` (the latest tolerated
observation error with its `consecutive` count, or null), `command` (a command poll's command, or
null), optional signal, answer command, and `runStatus`, `delivery` (null for a poll or deadline
with no signal) and `next`; see the [pending row contract](cli-contract.md). A dry-run skips
timing-only waits and checks a poll back to back until a check is terminal, up to five read-only
checks per wait in one process, unless a `--stub-steps` pattern or a
[`steps` entry](rehearsal.md#step-outputs) of the fixture file matches the wait ID: then the
observer never runs and the wait completes with a synthesized or the given value, parsed by the poll
schema. The checks run on a virtual clock that advances to each next check or the deadline without
sleeping, so a deadline reached within them resolves the wait by deadline as a live run would. The
observer's `context.exec` commands, and a command poll's command, are synthesized (a command poll's
from its `output` schema) or answered by exec fixture rules on every check; a call or command poll
with `live: true` runs the real read-only command each time and is listed in the rehearsal's
`commands` with `outputSource: 'live'`. A poll still nonterminal after five checks adds a rehearsal
warning and the rehearsal suspends, even under `--wait-mode block`; see
[repeated poll checks](rehearsal.md#repeated-poll-checks). Unresolved external waits suspend.
Rehearsals never fabricate signals and do not invoke notification commands.

## Operator notifications

`--notify-command CMD` on execute/resume/tick, or `QUIET_CHOIR_NOTIFY_COMMAND`, runs `sh -c CMD`
with event JSON on stdin. Events are `wait.opened` (signal waits only), `run.suspended`,
`run.completed`, and `run.failed`. JSON includes run/step identity, timestamp, and state directory;
`wait.opened` includes `data.question`. Hooks start asynchronously and are drained after workflow
ownership is released. Each command has a 10-second deadline and 64 KiB combined output limit;
failures warn without changing the workflow result. No hook runs merely because tick inspected a
run.

`notifiedAt` is persisted before the first signal-open event, even without a configured hook. It
prevents repeated first-open notifications on resume, but a crash between persistence and delivery
can lose a notification. Run lifecycle hooks may repeat across resumes. These are best-effort
operator hints, not a delivery service. For example
`--notify-command 'cat >> /absolute/events.jsonl'` records local JSON events. A user may configure a
desktop notifier or HTTP command; quiet-choir ships no messaging integration. Business messages
belong in explicit idempotent workflow steps, and polling replies must validate the expected
author's authority before treating them as approval.

For a filterable stream of every step, phase, log, wait and run transition, use
[`--events FILE`](observability.md#event-stream) instead: one bounded JSON line per event, appended
to an owner-only file without running a command.
