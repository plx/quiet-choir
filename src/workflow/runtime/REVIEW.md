# Review instructions: workflow runtime

`AGENTS.md` in this directory lists the runtime invariants, each with its ADR, and is read as
project context. A change that breaks one of them is Important. These checks add to it and say where
bugs usually hide.

## One encoding per rule

Several rules are encoded in exactly one module: attempt failure handling (`attempt-failure.ts`),
replay, redefinition, fork reuse and healed dependents (`replay-decision.ts`), ownership recovery
and the crash-loop cap (`recovery-decision.ts`), the sessions one agent step may start and the
advice after its failure (`step-sessions.ts`), the harness configuration match that run and tick
share (`harness-config-decision.ts`), child identity adoption (`child-identity.ts`), the settled map
and settled frame predicate (`settled-outcome.ts`), the cancelled-record transition without a
running body (`run-cancellation.ts`), the metadata each kind of fresh effect must and must not carry
(`EffectSpec` in `effect-spec.ts`), judging an agent's reports and the limits of a session that
reports (`ReportGate` in `report-gate.ts`), when a saved report finishes a step without a session
(`saved-report.ts`), which session an attempt goes on with (`continue-session.ts`), parsing a run's
workflow input (`prepareInput` in `prepare-input.ts`), and the order of the layers that set how new
checkouts are prepared (`effectiveConfiguration` in `configuration-layers.ts`).

- Flag, as Important, code elsewhere (usually `runner.ts`, `map.ts`, `children.ts`, `fork.ts` or the
  loader's tick) that re-derives one of these decisions inline, so the two encodings can disagree.
- `test/attempt-failure.test.ts`, `test/replay-decision.test.ts`, `test/recovery-decision.test.ts`,
  `test/step-sessions.test.ts`, `test/saved-report-rules.test.ts`, `test/continue-session.test.ts`,
  `test/harness-config-decision.test.ts` and `test/child-identity.test.ts` are the executable tables
  of their modules, as `test/effect-spec-types.test.ts` is for `EffectSpec` (checked by
  `npm run typecheck`). A rule change that adds no row there, or edits an existing row's expectation
  without saying why, is a finding.

## Effects and input

- Every effect except a question or a wait is built from an `EffectSpec`. A new kind, or new
  metadata on one, is added to that union, with required fields required and crossed fields typed
  `never`. A field made optional, or widened to accept `undefined` or `null`, lets a step be
  recorded without its evidence, and the type table must catch it.
- `EffectSpec` describes construction only. Replay, fork reuse and migration read the wider saved
  `StepRecord`, which still holds the format-one `claude` and `codex` kinds and fields older builds
  never wrote. Flag a reader narrowed to the construction union.
- A supplied input is parsed once, as new data. An input omitted on a resume or fork is the saved,
  already parsed value: the current schema must return it unchanged, or the command is refused
  before the body, any effect or any write. Treating a restored input as new data (using the
  re-parsed value in place of the saved one), or a path that parses input outside `prepareInput`
  (resume gate, body, saved record, fork differences, `checkResume`), is Important: a non-idempotent
  schema then changes the input on every resume.

## Error kinds

Misclassified errors are among the most frequent confirmed runtime findings in this repository's
history. For every new `throw` and every new failure path, check which kind it becomes:

- A failure detected before launch because of configuration or environment (a missing harness or
  process adapter, a failed Git version probe, an unresolvable worktree base, invalid isolation
  input) is a `ConfigurationError`, never a plain `Error` that retry policy can retry or settle.
- Invalid authoring input (bad `ctx.log`/`ctx.phase` data, an invalid observation or shape) is an
  authoring error and never becomes settled map data or a tolerated poll error.
- A failure caused by the run or scope signal records as cancelled, not as a step failure.
- Only the runner's own checkpoint save failures are checkpoint failures; storage failures win over
  a concurrent interruption, and the saved checkpoint status wins over an ambient abort.
- Handling never depends on which error object was seen before, on the `cause` chain or on message
  text. `instanceof` is valid against branded classes only (ADR 0028). Replayed fixture errors keep
  their kind but not their class, so code that handles them branches on `kind`.
- An attempt's `failureOrigin` (`configuration`, `command-exit`, `command-no-json`,
  `command-schema`, `other`) comes from the error's class or the mark `executeCommand` leaves on its
  own rejections, never from a message, name or stack. It decides nothing about retry, settlement,
  identity or replay, and `workflow fixtures` is its only reader. Flag a rule that reads it to
  decide handling, or an origin derived from text. Text is read only for attempts saved before the
  field (record schema revision 22), in `src/workflow/loader/fixtures.ts`, against the copy of that
  text those records hold, so rewording a message must not change how old records export.

## Every entry path

A check added to the fresh-run path must also run where the same record is reused: `resume`,
`check-resume`, fork reuse, accepted-code replay and `tick`. Past findings include a children
preflight that ran on fresh runs only, record-schema drift ignored by `check-resume`, and
redefinitions checked against the old record's harness. Flag a new preflight, digest input or drift
check that one of these paths skips.

## Attempt history

Each attempt's diagnostics are retained, not overwritten by a later attempt: permission-denial and
cleanup warnings, the first observed native session ID, usage, provenance, budget errors and grant
opt-ins (including when a preflight rejects). A retry or resume that replaces earlier attempt
evidence is a finding.

## Delegation

Under `requireGrants`, a child frame or delegated role may narrow its parent's authority but never
widen it. Every guard the parent set (permissions, `onPermissionDenied`, limits, harness pins) is
inherited or clamped. A child that ends up with authority its parent lacked, or without a guard its
parent set, is Important.

The exception is a child role or call that a run-wide grant (`write`, `network`, `exec`, `all`)
covers. It needs no parent role and may exceed one of the same name (ADR 0063, the #873 amendment),
so that is not a finding. A break of one of these rules is Important:

- A role that `options.profiles` maps stays within the parent role it names, whatever the run
  grants. A named grant stays with its role and does not cover a child role by itself.
- A grant decides only what is refused. A parent role of the same name and harness still caps the
  limits, and supplies the model, effort, denial policy and web-search mode that the child role
  leaves out.
- The operator's `--profile` rules reach every depth. That includes a `*` rule, and a rule for a
  role that a child in between does not have.

By default (ADR 0063 section 5) a child's roles are its own and are not compared with its parent's,
so a wider child role is not a finding there. Only the parent's limit override rules pass through,
by role name.

## Identity versus policy

For every field a change adds to a request, step, wait, map or child record, decide which side it
belongs on and check the code agrees:

- Semantics that change what the effect does belong in identity. A semantic input left out of
  identity lets replay reuse a result recorded for a different request: Important.
- Execution policy (limits, retry, timeouts, `onError`, `throwOn`, `cancelSiblings`,
  `observeTimeoutMs`, admission, budgets) and diagnostics stay out of identity. Policy that enters a
  fingerprint makes existing runs refuse to resume after a policy tweak: Important.
- A new optional identity field must leave existing requests byte-identical when absent, as
  `poll.command` does for observer-form polls. Writing a default (`false`, `[]`, `null`, `{}`) into
  every request changes every existing fingerprint.
- Built-in helpers with `identity: 'version'` (`now/1`, `budget/1`, `decision/2`,
  `committed-artifact/1`, `assert-clean/1`, the GitHub writes), and settled maps with a
  `mapperVersion` (the std patterns), change behavior only together with a version bump; their
  callback text is not identity.
- Names and scope prefixes are captured at invocation, before policy resolution or any `await`. IDs
  must never come from completion-order counters.

## Ordering and ownership

These are the bug classes most likely to pass tests, because they only show under a crash, a race or
a resume:

- A journal batch must commit every observable outcome before resolving its waiters. Sleep deadlines
  and questions are always synced.
- A reused fork copy is inserted synchronously after the decision, and `codeChanges` is recorded
  synchronously before the journal save. Flag an `await` introduced between the decision and the
  write.
- Every exit path (completion, throw, abort, suspension, interruption) drains owned work, phase and
  log saves and late callbacks before ownership is released. Check new early returns, `catch` blocks
  and `finally` blocks specifically.
- Agent admission is acquired only around `Harness.invoke` (or before durable attempt setup for
  budgeted calls) and released in `finally` before response validation and outcome saves. Never in a
  mapper, local effect, sleep, replay path or retry backoff.
- Effects capture the scope signal at launch; `ctx.signal` reads it dynamically. A valid result that
  resolves after abort still commits.
- Storage code calls `syncHandle`/`syncDirectory` from `storage-io.ts`. A snapshot commits before
  the journal bytes it covers are truncated.
- On-disk publication must survive a crash at any point: publish by atomic rename or exclusive link,
  fsync the containing directory after creating, renaming or removing an entry, resolve a lock
  path's parents once rather than in separate lookups, and make a multi-step removal finishable
  after interruption. Inbox answers, removal markers and other per-run files bind to the run's
  generation so a reused run ID cannot pick up a stale one.

## Persisted records

- A new or reshaped persisted field follows the schema-revision procedure in `CONTRIBUTING.md`
  (`SUPPORTED_SCHEMA_REVISION` in `record.ts`, a new revision in
  `test/fixtures/schema-revision/record-keys.json`, pinned digests). Validators inside `z.custom`,
  refinements and transforms are not covered by that test's digests, so review them by hand.
- Old records stay readable. Storage formats 2–5 stay read-only, migration keeps the original bytes,
  and a format-one migration never invents a completed agent's isolation mode.

## Rehearsal and dry-run

Rehearsal and dry-run never mutate the repository. A new Git command reachable under rehearsal must
go through the read-only driver's exact allowlist, or through the quarantined driver for merge
previews. A Git write reachable from dry-run is Important.

## Do not report

- Breaks of the Node-free import closure of `model.ts`; `test/node-free-model.test.ts` catches them.
- Value imports into the pure decision modules; the ESLint import guards catch them.
- Suggestions to restore a JavaScript continuation on resume. Replay restarts the body by design.
