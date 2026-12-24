# Review instructions

quiet-choir is a durable workflow engine: a resumed run replays its body and reuses checkpointed
effects by identity. Most serious bugs here do not crash anything. They silently change what a
resumed or forked run reuses, re-executes, or refuses. Review with that in mind. Project context
lives in `AGENTS.md` and `CONTRIBUTING.md`; this file only changes how reviews behave. Subdirectory
`REVIEW.md` files add area-specific checks on top of this one.

## What Important means here

This is a private 0.0.0 prototype. A deliberate public API or CLI break is allowed when the PR
documents it (guide, API comment and a `CHANGELOG.md` entry); do not mark a documented break as
Important. Reserve 🔴 Important for findings that would:

- Change the step identity, fingerprint or replay decision of an existing step without an explicit
  decision (a bumped version, an ADR, or an amendment of ADR 0005/0006), so existing runs replay
  differently, re-execute paid or external work, or are refused.
- Change a persisted record shape without the schema-revision procedure in `CONTRIBUTING.md`, edit a
  released revision, or make an existing run record unreadable.
- Lose, reorder or corrupt durable state: a checkpoint written after the effect's outcome is
  observable, a writer released before owned work drains, a lock or ownership record dropped while a
  child process may still live.
- Weaken the at-least-once contract: an external side effect whose retry is not idempotent or
  reconciled, or a failure (cancellation, configuration, checkpoint write, storage) turned into a
  settled value or fallback.
- Leak secrets: environment values, tokens, settings or prompt text into identity, public manifests,
  diagnostics, logs, events or checked-in fixtures.
- Perform an unsafe side effect: signalling a process whose OS identity is unverified, mutating a
  repository during rehearsal or dry-run, a GitHub merge or write that is not head-pinned or that
  settles on a response it does not recognize.
- Make a CI gate, golden or check pass vacuously (see "Golden gates" below).
- Break a documented contract that agents or scripts act on: CLI exit codes and JSON shapes in
  `docs/cli-contract.md`, or the operational skill references under `plugins/`, without updating
  that documentation.

Everything else is 🟡 Nit at most: naming, style, comment and prose wording, refactoring or
deduplication suggestions, test organization, and performance that is not asymptotically worse on a
replay, journal or polling path.

## Cap the nits

Report at most five Nits per review. When choosing, prefer documentation that now contradicts the
code over style.

## Do not report

- Anything the checks in `npm run check` already reject: Prettier formatting (Markdown is wrapped at
  100 columns), ESLint (including the import boundaries in `eslint.config.mjs`: `src/workflow/`
  never imports `src/std/`, `src/integrations/`, `src/cli/`, `src/commands/` or oclif, not even a
  type; `src/std/` imports only `../index.js`, its siblings and `node:` built-ins; pure decision and
  model modules stay free of I/O; and `test/import-boundaries.test.ts` fails when one guard replaces
  another), TypeScript across all three tsconfigs, coverage thresholds, TypeDoc validation of
  exported API comments, `attw`/`publint`, `skills:check`, `comparisons:check`, `durability:check`,
  `packages:rehearse`, and the Node-free model check in `test/node-free-model.test.ts`. The import
  rules read static imports and re-exports only, so a dynamic `import()` across a boundary is still
  for review.
- Generated or locked files: `package-lock.json`, `dist/`, `docs/api/`, `coverage/`,
  `oclif.manifest.json`.
- Upstream originals under `comparisons/batches/*/originals/`. They are immutable copies of upstream
  source in its original harness dialect; their only rule is the hash check.
- Duplicate text between `plugins/agents/quiet-choir/` and `plugins/claude/quiet-choir/`. The two
  plugin trees are deliberately separate physical copies. Likewise `CLAUDE.md` files whose whole
  content is `@AGENTS.md`.
- Dense, long-sentence prose in docs, ADRs, comments and `CHANGELOG.md`. It is the house style.
- Measured timings in comments (`// measured: ...`, `# measured: ...`), unless the diff changes the
  value without a new measurement.
- Test code that deliberately breaks production rules to inject faults: fake harness executables
  under `test/bin/`, opt-in real fsync, forced timeouts, hand-written corrupt records.
- Exhaustiveness or defensive-coding suggestions for states the types or schemas already exclude, or
  for inputs no caller can produce (for example, hand-written JSON Schemas where only Zod-generated
  schemas reach the code). Check where the input comes from before flagging it.
- Behavior that an ADR or guide records as intended, such as a known false negative of the
  deliberately syntactic durability lint (ADR 0041). Disagreeing with an accepted decision is not a
  finding; a change that contradicts one is.
- Injection, sanitization or log-exposure findings in test, fixture, build-only or script code
  unless untrusted input demonstrably reaches a real sink. Logging the name of an environment
  variable is not logging its value.

## Evidence required

- A claim that a change alters identity, a fingerprint, a digest or a persisted shape must cite the
  `file:line` where the value enters identity (an `identity` or fingerprint input, a digest, the
  request summary, a JSON Schema the revision test pins). Do not infer it from a field's name. Many
  fields are deliberately outside identity: execution policy (retry, limits, timeouts, `onError`,
  `throwOn`, `cancelSiblings`, `observeTimeoutMs`), diagnostics, phases, logs, progress, admission
  events, `innerCommands`, storage sequence and engine versions.
- A claim about how a failure is handled (retried, settled, fatal) must trace through
  `classifyAttemptFailure` in `src/workflow/runtime/attempt-failure.ts`. The runtime deliberately
  does not decide handling from JavaScript error identity, `cause` chains or message text. Public
  error classes carry registry-symbol brands whose `Symbol.hasInstance` makes `instanceof` work
  across module instances (ADR 0028), so `instanceof` on a branded class is not a bug; on an
  unbranded class it is.
- A race or ordering claim must name the interleaving: which `await` lets which operation in, and
  what is observably wrong afterwards.
- A claim about how the Claude Code or Codex CLI, `gh`, Git, the GitHub API, oclif or Zod behaves
  must point to a captured fixture, a test, or documentation, not to general expectation. Past
  reviews were wrong about, for example, what `gh api --paginate` returns for REST array endpoints
  and which check run carries CodeQL results.

## Always check

### Golden gates

The repository has no snapshot files. Every golden is a literal pin, and its expected value is a
gate, not a snapshot to refresh: `test/schema-identity.test.ts`, the render goldens in
`test/prompts.test.ts`, `test/builtin-identity.test.ts`, `test/codex-effort-identity.test.ts`,
`test/worktree-identity.test.ts`, `test/guard-file-identity.test.ts` and the per-revision digests in
`test/record-schema-revision.test.ts`. A PR that moves one of these values without stating the
deliberate identity decision is Important. Two exceptions are documented: a dependency upgrade that
only changes zod's JSON Schema encoding re-pins the current revision in place, and a formatting-only
edit of the guard program updates its hash but keeps `GUARD_PROGRAM_VERSION` (a behavior or argv
change bumps the version).

Compatibility fixtures under `test/fixtures/schema-revision/`, `test/fixtures/codex-effort/`,
`test/fixtures/decision/` and `test/fixtures/storage/` were generated by the unmodified main runtime
at a named commit. The only allowed edits are scrubbing stack paths to `/fixture/...` and
formatting. A fixture regenerated with the PR's own runtime proves nothing about old records:
Important.

Prompt templates under `**/*.quiet-choir/prompts/` and `test/fixtures/prompts/` are excluded from
Prettier because their rendered text is step identity. Treat any byte change in them, including
whitespace, as an identity change.

### Recurring bug classes

These have been confirmed repeatedly in past reviews of this repository:

- Path containment checked by string prefix, or before canonicalizing symlinks and `..`. Check
  containment segment by segment on canonical paths, and reject Windows drive-absolute paths where a
  relative repository path is expected.
- Lookups that see `Object.prototype` (`key in object`, `object[key]` on parsed JSON, a `__proto__`
  key reaching an object literal or setter). Use `Object.hasOwn` or null-prototype maps.
- Values that do not survive JSON: `NaN`, `Infinity`, `undefined` from `JSON.stringify`, lossy UTF-8
  decoding of bytes that are later persisted or hashed.
- An `await` that does not observe the run or scope signal, or a `Promise.all` whose rejection
  leaves sibling work running unowned instead of draining it.
- A cache key or source fingerprint that misses an input: a `tsconfig` `extends` chain, a lockfile,
  a prompt root, a package file, an injected clock or CLI configuration.
- A non-default setting honored on a fresh run but not repeated on `resume`, `tick` or a fork.

### Internal contracts

An internal contract is a rule that more than one module relies on: a type, a schema, a list of
keys, a storage shape, or the way a raw value is parsed. "Internal contracts" in `CONTRIBUTING.md`
asks a PR that adds or changes one to name its owner, the path from raw value to stored value, and
the one test that fails if those layers drift apart. The PR template's "Internal contract" line
holds those answers, or "no contract change". Check the answers against the code:

- A PR that says "no contract change" but adds or changes such a rule, or that defines a second
  owner for a rule that already has one (a redeclared record type, key list or schema, a value
  parsed or cast again without a stated reason), is a finding. It is Important when the two
  definitions can disagree about a persisted shape or an identity.
- A named drift test that would still pass if the layers stopped agreeing is a finding.
- Similar-looking code, the number of casts and a possible JSON round trip are questions to ask, Nit
  at most, never a reason to block on their own. Do not suggest lint warnings for them:
  `npm run lint` runs with `--max-warnings 0`, so a warning fails the build. A lint rule fits only
  when every match is a defect, as with the import boundaries.
- Identity and persisted-shape changes keep their own procedures (ADR 0005 and ADR 0006, and the
  schema-revision steps). A contract answer does not replace them.

### Companion changes

- A behavior change updates, in the same PR, the hand-written guide under `docs/` that describes it,
  the affected API comments, and the skill references under `plugins/`. A guide or skill reference
  that now states the old behavior is a finding. (`skills:check` keeps the two plugin copies equal,
  so report a stale statement once, not once per copy.)
- A user-visible behavior change or API break adds a bullet at the top of the
  `## Unreleased — 0.0.0 prototype` list in `CHANGELOG.md`, describing the observable behavior and
  any migration and citing the issue and any ADR it amends (Nit if missing; Important if it is an
  undocumented break). Test-only, timeout-only and internal refactoring PRs need no entry.
- A new public subpath updates `exports` and `typesVersions` in `package.json`, `entryPoints` in
  `typedoc.json`, and the specifier lists in `scripts/check-skills.mjs` together.
- Lowering a coverage threshold in `vitest.config.ts` is a finding unless the PR explains why.
- quiet-choir supports one Node.js line (`engines.node`, currently `^26.2.0`). A changed floor also
  changes the CI smoke matrix's floor in `.github/workflows/ci.yml`, `.nvmrc`, the docs that name
  the version, and text that tells agents which Node.js CI runs (the CI-failure plan in
  `packages/merge-down.quiet-choir/lib/policy.ts`). `test/package.test.ts` ties `@types/node` to the
  floor, but nothing checks the others.
- A durable, cross-cutting design choice adds an ADR under `docs/decisions/`; a change that
  contradicts an accepted ADR amends that ADR or supersedes it with a new one.
- A change to a runtime primitive that a Workflow Lab Batch 02 port exercises updates that port, its
  notes and its fault row in the same PR, even when the port still compiles. The primitive to port
  mapping is the table under "Regression and snapshot policy" in `comparisons/README.md`.

### Tests

Subdirectory review files are not read under `test/` or `examples/`, so their checks live here.

- A test or suite timeout above Vitest's 5 s default has an adjacent
  `// measured: <alone>, <full coverage run> (<cause>)` comment. A changed timeout carries a new
  measurement, not the old number.
- A test that starts a run or forks a writer takes `stateDir` and `runs` from the fixture in
  `test/setup/state-dir.ts`: `it` imported from that module, fixtures destructured in the handler's
  first parameter, and `it.for` (never `it.each`, which passes no fixtures) for parameterized cases.
  Runs go through `runs.run`, children are registered with `runs.child`.
- CLI adapter tests use the `cli` fixture from `test/setup/cli-capture.ts` and assert on the
  result's `exitCode`; they never read or assign `process.exitCode`.
- A test that injects faults through `FileHandle.sync` opts back into real syncing with
  `enableRealStorageSync()` or `useRealStorageSync()`; without it the fault never fires and the test
  passes vacuously. New storage code calls `syncHandle`/`syncDirectory`, never `handle.sync()`.
- Compile-heavy suites reuse a shared `TypecheckProgramCache` instead of compiling from scratch.
- Tests make no network requests and no paid model calls (only the opt-in contract scripts may), and
  never write into the real `${XDG_STATE_HOME:-~/.local/state}/quiet-choir`.
- Captures under `test/fixtures/harness*/` change only through `npm run test:contract -- --refresh`
  (it never rewrites the captures that `test/fixtures/harness/README.md` names, such as the
  synthetic `claude-overloaded-*` and the `codex-*-0-157-1` ones), and are sanitized: session, UUID
  and tool IDs and local paths replaced, and no credentials or private prompt content. A credential,
  a decision-host URL or a token in any checked-in file is Important.
- `*-contract.mjs` scripts are opt-in, run against installed CLIs, and some make paid calls. They
  must never be wired into `npm run check`, `npm test` or CI.
- A behavior change that deletes, skips or loosens the assertion that covered the old behavior,
  rather than updating it, is a finding.
- A test that would still pass without the change it claims to cover. Recent PRs found:
  - assertions on a value the test built itself;
  - comparisons through a reader that normalizes again (`readRun` re-sorts every key, so key order
    has to be checked against the stored `run.json` text);
  - one `@ts-expect-error` covering two claims;
  - type tables that compare field names but not declared types;
  - cases that never reach the branch under test.

  Read the test as if the fix were reverted; if it would still pass, that is a finding.

### Examples

- `examples/` workflows must model current idioms. When a runtime primitive supersedes a workaround,
  the recipe and its traps change in the same PR.
- `test/patterns.test.ts` imports recipes explicitly, so a new recipe in `examples/patterns/` needs
  a failure/resume test added there by hand. (`skills:check` already enforces the
  `examples/patterns/recipes.json` schema, the 30-line limit and the fences in both skill copies.)
- `examples/local.workflow.ts` and `examples/duet.workflow.ts` back the README golden path and
  several CLI smokes; a change to them must keep the README walkthrough true.
- A `// quiet-choir-ignore QCnnn <reason>` suppression must give a reason that is actually true of
  the code it suppresses.
- A workflow in `examples/` or `packages/` whose `std.patterns.mapReduce` call has its own
  `prompts.map` and gains a `schema` must change `version` in the same edit. Its saved items do not
  show the schema, so a resume would pass the saved text to a reducer typed for the schema's output.
- Files under `test/fixtures/durability-lint/` violate the lint on purpose; do not report them.
