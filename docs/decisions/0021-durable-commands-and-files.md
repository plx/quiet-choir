# 0021: Keep deterministic commands and file effects in the durable core contract

Status: accepted in the prototype stack. Amended by #349 (an accepted nonzero exit whose stdout is
not JSON is kind `process`), by #792 (`passEnv` passes host variables by name), by #790
(`overflow: 'fail'` refuses partial plain output), by #755 (a file failure says why; see
[ADR 0007](0007-durable-failure-outcomes.md#amendment-why-a-file-effect-failed-755)), by #756 (a
path that does not resolve is the effect's failure; see
[ADR 0007](0007-durable-failure-outcomes.md#amendment-a-file-path-that-does-not-resolve-756)), by
#764 (a cut stream keeps its ends as separate values), by #798 (a file written into the workspace
gets the umask's permissions), by #921 on 2026-12-24 (a guard body that fails for now runs again on
a resume) and by #950 on 2026-12-24 (also after a lost connection).

## Context

Workflows were delegating Git reads, test verdicts, and text writes to agents, or rebuilding process
handling in local callbacks. That lost exit diagnostics, idempotency metadata, and descendant
cleanup.

## Decision

Add `exec`/`exec.json` through an injected `ProcessRunner` port. The CLI supplies
`NodeProcessRunner`, which shares the native adapters' owned-process implementation. Keep agent
admission, grants, and usage separate from operator commands. Record command summaries and bounded
failed-attempt exit information, while hashing explicit environment values and stdin. Plain output
retains bounded head/tail, apart from each other (#764), unless the caller refuses it (#790); JSON
refuses truncation. Command meaning is identity; deadlines/caps/retry are policy.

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
guard ID, except after a failure that says "not now" (#921).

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
  a new ID or to fork and invalidate it. (Superseded by
  [#764](#amendment-the-ends-of-a-cut-stream-stay-apart-764): `fail` itself refuses the step.)
- **A settled failure stays settled.** With `onError: 'return'` the workflow asked for the failure
  as a saved value, so a resume replays it whatever the cap is, as it does for `exec.json`.
- **Not for JSON.** `exec.json` refuses `truncate`, and a command poll, whose output is JSON, does
  not take the option.

## Amendment: the ends of a cut stream stay apart (#764)

Date: 2026-12-24.

A stream longer than its cap was saved as one string, its head joined to its tail. Nothing marked
the join, and a UTF-8 character that the cut split was dropped, so a caller could not find the join
either. A prompt that quoted such output showed text the command never printed. Ports avoided it
with a cap of 4 to 16 MiB, saved everything and clipped in code.

A stream in a result is now `string | { head, tail, omittedBytes }`: its text, or its two ends and
how many bytes neither has. `overflow` gains `head` and `tail`, which keep only one end, in the same
shape with the other end empty. Choices:

- **Two values, not one text with a marker.** Only the reader knows how to show the gap: a prompt, a
  log and a parser want different things. `std.text.excerpt` renders the usual marker, or hands the
  two ends to a template.
- **The type says when text may be missing.** A complete stream stays a plain string. Reading one
  without a check does not compile unless the call says `overflow: 'fail'`, whose result has strings
  only. A flag beside a string, as `truncated` was, is easy to forget.
- **`fail` never returns partial output.** This reverses a choice of #790. The type of the result
  depends on it, so a step that completed with incomplete output is refused under `fail`, also on a
  replay. `std.exec.git` did this check itself.
- **What to keep is policy, like the cap.** Changing it reruns nothing. The identity of a plain
  command hashes its result schema, so a frozen copy of the old schema (`execResultIdentitySchema`)
  stays the hashed one, and completed commands replay after the upgrade.
- **Failures count what is missing too.** A failure already kept its head and tail in fields of
  their own ([ADR 0007](0007-durable-failure-outcomes.md)). `stdoutOmittedBytes` and
  `stderrOmittedBytes` say how much is missing between them. This is also where the partial output
  of an `exec.json` that printed too much is found.
- **Fixture rules and inner commands use the same shape**, so an exported rule replays the ends as
  they were. A rule with an excerpt is truncated unless it says otherwise.
- **Older records keep their joined text.** The join cannot be found again, so nothing converts it.

The nested shapes are record schema revision 31 ([ADR 0052](0052-run-record-schema-revision.md)).

Native protocols keep text: one that prints past its cap still fails its call, and that failure
keeps only the end of the stream, because text cannot mark a gap. In `quiet-choir/harness-kit`, a
`ProcessRequest` therefore always gives text, so adapters do not have to handle excerpts. The
captures that let a longer stream finish are in a request type of their own,
`CommandProcessRequest`.

## Amendment: permissions of written files (#798)

Date: 2026-12-24.

`ctx.writeFile` created every file with mode 0600 and every missing parent with 0700, whatever the
umask. No record said why. Run state is private because it holds prompts and answers, but a document
in the checkout is not state. Git commits a 0600 file as `100644`, so the file was private only
until the next clone, while a 0700 directory went on hiding files that a later checkout put in it.
The same document published by `std.exec.committedArtifact` had 0644.

A new file inside the workflow's directory, and the parents it needs, now get the modes that the
umask gives. Outside that directory both stay 0600 and 0700. Choices:

- **The place decides, not an option.** An option would have to be remembered by every package that
  publishes a document. The umask is where an operator already asks for private files.
- **The resolved path decides.** `allowOutsideCwd` only permits a place, so a write that passes it
  but lands inside the directory follows the umask, and a symlink that leads out is private.
- **Outside stays private.** Such a path is usually the workflow's own state or a shared directory,
  where nothing says that others should read it.
- **Existing files keep their mode, and existing directories do not change**, as before.
- **Permissions are not identity.** They were not recorded before either, so completed writes replay
  and a file already written keeps its mode.

The cost: a workflow that writes something sensitive into the checkout no longer gets a private file
without asking. Write it outside the directory, or run with umask 077.

## Amendment: a guard body that fails for now (#921, 2026-12-24)

A `rate-limit` or `overloaded` failure in the body was saved as its final outcome, so every resume
failed in the same way. `throwOn` on the body's map could not repair this. The map would reject
before the restore, and a completed restore replays, so nothing would restore the file after a
second run of the body.

A guard now runs in rounds. Each round is a baseline, a body and a restore with their own IDs. The
first round keeps the IDs it had; later ones are under `round-2/`, `round-3/` and so on. After a
body that failed with one of the two kinds, the file is restored and the run fails with the body's
error as the cause. The resume replays the ended rounds and starts the next one.

- **What tells a resume from the first failure.** The body's outcome is saved for its round, as
  before. If the body threw in this execution, the guard fails. If the saved outcome replayed, an
  earlier execution had this failure, so the guard goes on. No new record is needed, and a guard
  that an older build left in this state runs its body again too.
- **A caught failure is not durable.** The guard cannot see whether the workflow caught its failure
  and went on, so a resume starts a round in that case too. A body that then succeeds skips the
  fallback, and the replay check refuses the run. Before, a caught guard failure replayed. Now it is
  like an agent call that throws: only a settled outcome keeps a branch from changing
  ([ADR 0007](0007-durable-failure-outcomes.md)). A guard with a fallback belongs in a one-item map
  with `onError: 'return'` and without `throwOn`, which saves the failure.
- **The whole body runs again.** With the old IDs its completed steps would replay, although the
  restore has undone what they did to the file, and a later step would then work on the wrong text.
  The cost is that completed agent calls in the body are paid again.
- **A fresh baseline.** The file may change while the run waits, and the restore releases the ref
  that keeps the old blob. The next round therefore saves the file as it is then.
- **Two limits.** The steps of a context view bound outside the guard keep their IDs, so they cannot
  run in a second round. An edited body is refused as before, because its source is part of the
  identity of the ended round's map.
- **The kinds are fixed**: these two and, since #791 and #950, `authentication` and `network`, as in
  every pattern of `quiet-choir/std` ([ADR 0068](0068-standard-library-scope.md)). Other failures
  stay final for the guard ID.
