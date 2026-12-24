# 0021: Keep deterministic commands and file effects in the durable core contract

Status: accepted in the prototype stack. Amended by #349 (an accepted nonzero exit whose stdout is
not JSON is kind `process`), by #792 (`passEnv` passes host variables by name), by #790
(`overflow: 'fail'` refuses partial plain output), by #755 (a file failure says why; see
[ADR 0007](0007-durable-failure-outcomes.md#amendment-why-a-file-effect-failed-755)) and by #756 (a
path that does not resolve is the effect's failure; see
[ADR 0007](0007-durable-failure-outcomes.md#amendment-a-file-path-that-does-not-resolve-756)).

## Context

Workflows were delegating Git reads, test verdicts, and text writes to agents, or rebuilding process
handling in local callbacks. That lost exit diagnostics, idempotency metadata, and descendant
cleanup.

## Decision

Add `exec`/`exec.json` through an injected `ProcessRunner` port. The CLI supplies
`NodeProcessRunner`, which shares the native adapters' owned-process implementation. Keep agent
admission, grants, and usage separate from operator commands. Record command summaries and bounded
failed-attempt exit information, while hashing explicit environment values and stdin. Plain output
retains bounded head/tail unless the caller refuses it (#790); JSON refuses truncation. Command
meaning is identity; deadlines/caps/retry are policy.

`exec.json` failure kinds (amended by #349): an exit outside `okExitCodes` or a signal is `process`;
a truncated capture is `output-limit`; stdout that is not JSON after an accepted nonzero exit
(listed in `okExitCodes`, or `'any'`) is `process`, because the command failed and printed no body,
and the caller accepted that exit only to read one; any other stdout that does not parse, or JSON
that fails the schema, is `schema`. The rule reads only the exit code and whether `JSON.parse`
succeeded, never message text (ADR 0007), so an explicit retry on `process` covers a tool such as
`gh` exiting 1 with empty or partial output after a dropped connection without also retrying a
contract violation. The failure keeps the `SyntaxError` as its cause and has no `parsed`; fixture
export reproduces it as a `{ stdout, code }` rule. Failures recorded before the amendment keep their
recorded kind.

Add regular-file reads and atomic UTF-8 writes with canonical cwd path guards. Write receipts
contain hashes, never supplied content. Conditional replacement is optimistic; create-only
publication is exclusive. Expose run cwd to callbacks. A Git-backed `guardFile` composes durable
commands and a settled one-item map, so restore can resume after a terminal body without rerunning
it. Blob bytes stay within the restoring process. The body outcome is intentionally terminal for the
guard ID.

## Consequences

Embedded command workflows require an adapter. Custom mock integrations must use separate state from
real work. CLI dry-run supplies a process-free runner; file/local effects retain the existing
real-unless-stubbed rule. At-least-once external actions, escaped process groups, races with other
writers, and restoring before a hard-killed body retries remain outside the guarantee. See
[command and file contracts](../command-effects.md). Port migrations and cost comparisons remain the
separate #65 ticket; this decision supplies their primitives.

## Amendment: host variables passed by name (#792)

A command that should see only a few host variables had to copy their values into `env`. Overlay
values are hashed into identity, so a resume from a shell with another `PATH` was refused and an
exported fixture rule did not match on another machine. `scrubEnv` removes names from the whole
environment, so it cannot build a small one.

`passEnv` names host variables that reach a command with `inheritEnv: false`. It follows `scrubEnv`:
the names are meaning and the values are host state, like the values of an inherited environment.
The summary and the identity hold the sorted, deduplicated names, only when there are any, so
existing commands keep byte-identical identities. The values are read at launch, below the `env`
overlay and the run metadata, and are never recorded, hashed or exported. The process runner reads
them, not the runtime, so a request never carries a host value that a runner or a log could keep.
`envSha256` and fixture matching stay over the explicit overlay. Names with the inherited
environment are refused, because it already has them all. The nested field is part of record schema
revision 23 ([ADR 0052](0052-run-record-schema-revision.md)).

## Amendment: plain output that must be complete (#790)

Plain output keeps a bounded head and tail and completes. `std.exec.git` refused a truncated result
after the step had completed, so the truncated text was already saved, and since `maxOutputBytes` is
policy, a resume with a larger cap replayed it and failed again. The run could not recover.

`ExecOptions.overflow` chooses what happens past the cap. `truncate` stays the default of plain
commands. `fail` stops the command and fails the attempt with kind `output-limit`, as `exec.json`
always did, so nothing completes and a resume with a larger cap runs the command again. The Git
helpers of `std.exec` always use it. Choices:

- **Policy, not identity.** The mode belongs with the cap, and a result completed under `fail` is
  always complete. Steps that the Git helpers completed before therefore still replay. The mode is
  not recorded, so no persisted shape changes.
- **A completed truncated result stays what it is.** It replays under `fail` too, because replay
  does not judge a saved result by policy. `std.exec.git` still refuses such a step, and says to use
  a new ID or to fork and invalidate it.
- **A settled failure stays settled.** With `onError: 'return'` the workflow asked for the failure
  as a saved value, so a resume replays it whatever the cap is, as it does for `exec.json`.
- **Not for JSON.** `exec.json` refuses `truncate`, and a command poll, whose output is JSON, does
  not take the option.
