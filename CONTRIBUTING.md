# Contributing

## Development workflow

1. Use Node.js 26 (`nvm use`) and install the locked dependency graph with `npm ci`.
2. Make focused changes in `src/` and add behavior-focused tests in `test/`.
3. Document each public export with TypeDoc-compatible comments and re-export it from
   `src/index.ts`.
4. Run `npm run check` (or `just check`) before opening a pull request.

`npm run check` verifies formatting, type-aware lint rules, TypeScript, coverage thresholds, build
output, API documentation, and the packed module/type-resolution contract. `skills:check` validates
the two distributed skill packages and compiles their complete examples; `test:cli` also executes
the documented golden path and embedding recipes with temporary projects and fake harnesses. See
[skill maintenance](docs/plugins.md#packaging-and-maintenance). After the build, `comparisons:check`
also typechecks both Workflow Lab batches, preserves the Batch 01 differential baseline and verifies
the active Batch 02 fault matrix without rewriting reports. A primitive PR must update its matching
Batch 02 port, notes and fault row in the same PR, even if it still compiles. `comparisons:check`
fails when any upstream original or batch `LICENSE` differs from its hash in `source-hashes.json`,
and also fails until `apiSnapshot.sha256` in every batch matches `src/workflow/runtime/model.ts`;
never record a commit. The six ports are release-notes, project-bootstrap, test-gap-filler,
incident-investigation, sdlc-orchestrator and bug-hunt; see
[the batch policy](comparisons/README.md#regression-and-snapshot-policy). Then `durability:check`
runs the durability lint that `workflow validate` runs
([ADR 0041](docs/decisions/0041-static-durability-lint.md)) over every `examples/` and ported
Workflow Lab workflow, and fails on any finding, type error or `// quiet-choir-ignore` comment
without a reason. It also lints the workflow modules of `packages/merge-down.quiet-choir`,
`packages/execute-epic-ticket.quiet-choir` and `packages/epic-burndown.quiet-choir`, which
`npm run typecheck` type-checks with their own tsconfigs. `packages:rehearse`, also after the build,
validates the packages and rehearses their fixture cases in `packages/rehearsals/<package>/`, and
each package once in a repository with an unapproved `quiet-choir.json`
(`node scripts/rehearse-packages.mjs [case | package/case ...]` runs a subset); add a case there,
with its `.fixtures.json`, when a change alters a workflow's path, and a package to the script's
table when you add one.

`cycles:check` runs right after the build and rejects import cycles in the built package.
`scripts/check-import-cycles.mjs` reads the static relative imports and re-exports of every module
in `dist/` and fails when a module can reach itself, naming the source modules and the emitted line
of each import; `test/import-cycles.test.mjs` holds its fixtures. It also fails when `dist/` is not
the build of the current `src/`, so run `npm run build` first after an edit. It reads the emitted
JavaScript because the compiler decides which type imports disappear: an `import type` back edge is
not a cycle, but an inline `import { type X }` is one, since the compiler keeps the import. There is
no exception list: move what the modules share into a module that imports none of them, as
`src/workflow/runtime/step-identity.ts` does for the two agent identities.

`test:cli` first runs `test/cli-smoke-runner.test.mjs` (the runner's own `node:test` checks) and
then `scripts/run-cli-smokes.mjs`, which runs every `test/*smoke.mjs` against the built CLI, four at
a time by default. A new smoke needs no CI or `package.json` edit; CI runs `npm run test:cli` in a
separate CLI smokes job, alongside Quality and package, on the oldest supported Node.js and on the
newest 26.x. Each smoke gets its own temporary `XDG_STATE_HOME` and none of the caller's
`QUIET_CHOIR_*` variables, and the runner fails if the real state directory
(`${XDG_STATE_HOME:-~/.local/state}/quiet-choir`) gains entries during the run. Pass name filters
and `--concurrency N` after `--` to iterate on a subset (`npm run test:cli -- worktrees`; a smoke's
exact name, such as `cli-smoke`, selects only that smoke); a failing smoke prints the tail of its
output and keeps its state directory. The Vitest suite has a similar guard
(`test/setup/state-guard.ts`). CI runs the suite once, on Node 26 with V8 coverage, in three shard
jobs ([Coverage shards](#coverage-shards)), each saving a Vitest blob report with its own thresholds
turned off; the coverage-gate job merges the blobs (`vitest --merge-reports --coverage`) and is the
only CI step that enforces the `vitest.config.ts` thresholds (locally, `npm run test:coverage` and
`npm run check` still enforce them). Coverage slows the in-process TypeScript compiles of the tick,
loader, launch-policy and lint suites about 2.5x, not subprocesses: coverage-v8 collects precise
coverage through the inspector in the Vitest workers and never instruments spawned children (it sets
no `NODE_V8_COVERAGE`). On `74bf584` the unsharded Node 24 job took 13m57s (Vitest 819 s,
`test/tick.test.ts` alone 527 s) against 5m48s without coverage on Node 26. A shared program cache
in every compile-heavy suite (see below) cut the local Node 24 coverage run from 268 s to 134 s and
`test/tick.test.ts` from 226 s to 98 s, so keep new compile-heavy tests on the suite's cache.

Cookbook changes must update `examples/patterns/` and the corresponding named fences in both
physical skill copies. `skills:check` enforces source equality and the 30-line workflow limit;
`test/patterns.test.ts` verifies failure/resume behavior with fake harnesses and temporary Git
worktrees. Keep support modules complete and bundled in the installed references. When a runtime
primitive supersedes a workaround, update its recipe and traps in the same PR.

## TypeScript and package conventions

- The project is ESM-only. Relative imports in TypeScript use `.js` suffixes so emitted files work
  in Node.js without rewriting.
- Keep `src/index.ts` as the intentional public API boundary. Do not export internal implementation
  details accidentally.
- Prefer small, feature-oriented modules. Keep agent-harness and provider integrations outside the
  core workflow model.
- Import boundaries live in `eslint.config.mjs` (see
  [dependency direction](docs/architecture.md#dependency-direction)). In a flat config, a later
  entry for the same rule and file replaces the earlier one, so put a new area boundary under
  `no-restricted-imports` and a pure module's guard under
  `@typescript-eslint/no-restricted-imports`. `test/import-boundaries.test.ts` names every guard
  that another entry replaces, and every guard whose file has moved.
- `npm run typecheck` checks the test tree, negative type tests included, with TypeScript 7 only. An
  assertion about types that workflow authors see must also hold under the packaged TypeScript 6,
  which `workflow validate` uses, so put it in `test/fixtures/schema-first-types.ts`: both compilers
  check that file. Write a rejected call on one line below its `@ts-expect-error`, because the
  compilers can report the same error at different places.
- Add or update an architecture decision record under `docs/decisions/` when a choice has durable,
  cross-cutting consequences.
- The import closure of `src/workflow/runtime/model.ts` (the authoring model, including
  `wait-model.ts`) must type-check without `@types/node`: workflow type checks import it under
  tsconfigs with no `types`, and TypeScript 6 then loads no Node types. Do not import `store.js`,
  `record.js`, `node:*` or any module that does, even with `import type`, and do not use Node
  globals. `test/node-free-model.test.ts` derives the guarded modules from that closure, checks them
  against a real Node-free type check, and names the offending import.
- Persisted run records: adding a run-level field, or changing the accepted shape of one (including
  fields nested inside run-level objects), bumps `SUPPORTED_SCHEMA_REVISION` in
  `src/workflow/runtime/record.ts` and adds a revision to
  `test/fixtures/schema-revision/record-keys.json` with its digest pinned in
  `test/record-schema-revision.test.ts`; never edit a released revision. That test also pins digests
  of the run-level (without steps) and step JSON Schemas per revision, so a nested shape change
  fails it until you bump and pin (the failure message lists the steps); validators in `z.custom`,
  refinements and transforms are still review-only. After a zod upgrade that only changes the JSON
  Schema encoding, re-pin the current revision's digests and zod version in place. Builds with the
  guard then refuse to rewrite newer records, but builds that predate it still drop unknown fields
  (see [record schema revision](docs/storage.md#record-schema-revision)). Any persisted-shape change
  also pins a fixture or golden digest generated with the unmodified main runtime before the edit,
  as `test/fixtures/schema-revision/` and `test/fixtures/codex-effort/` do, and keeps old records
  readable.

## Internal contracts

An internal contract is a rule that more than one module relies on: a type, a schema, a list of
keys, a storage shape, or the way a raw value is parsed. Most pull requests change none. Say "no
contract change" and stop there. When a pull request adds or changes one, its description answers
three questions, and the reviewer checks the answers against the code:

1. **Owner.** Which module already defines the rule? Extend it or derive from it. If you add a new
   owner, say why the existing one does not fit.
2. **Path.** Where does the raw value enter, where is it validated, and what is stored? Skip this
   when no value flows through the rule. If the path parses, casts or defines something twice, say
   what changed in between or what the second one protects.
3. **Drift.** Which one test fails if those layers stop agreeing? A type test counts.

Two kinds of change also need the procedure that already exists. A new or changed step identity
needs an explicit decision under [ADR 0005](docs/decisions/0005-step-identity-and-policy.md) and
[ADR 0006](docs/decisions/0006-code-change-recovery.md) before any [golden](#dependency-pin-policy)
moves. A new or changed persisted shape follows the revision and fixture steps for
[persisted run records](#typescript-and-package-conventions). Durable rules stay in their ADRs; link
to them instead of restating them here or in a pull request.

**Example: a round trip to remove.** The stream reader decodes each Claude output line, and
`ClaudeProtocol.feed` in `src/harnesses/protocol.ts` receives the decoded event. Turning the
terminal envelope back into text there, so that a text parser can decode it again, protects nothing:
the value has not changed and usage is computed twice.
[#817](https://github.com/plx/quiet-choir/issues/817) replaces that with one classifier for the
decoded envelope, and makes `test/stream-protocol.test.ts` compare the streamed and buffered paths
on it. Serializing only the requested `structured_output` is a real conversion, because
`HarnessResponse.text` is text.

**Example: a second validation to keep.** A local step's result is parsed with its schema before it
is saved, and the saved copy is parsed again before the workflow body sees it. In a pull request the
answers would be:

- Owner: the effect path in `src/workflow/runtime/runner.ts` and `jsonValue` in
  `src/workflow/runtime/json.ts`, under [ADR 0017](docs/decisions/0017-schema-first-values.md).
- Path: callback result, step schema, key-sorted JSON in the record, step schema again, a copy in
  schema field order for the body. The second parse restores the field order, because key-sorted
  output could change a later prompt. A first run takes the same path as a replay, so that both give
  the body the same value.
- Drift: the test in `test/schema-values.test.ts` whose name starts with
  `preserves schema field order in returned values`. It fails if a first run or a replay returns the
  stored, key-sorted copy. It does not notice a first run that skips the second parse and returns
  the once-parsed value, whose record keys can be in a different order from a replay's.
  [#816](https://github.com/plx/quiet-choir/issues/816) covers that case.

Similar-looking code, the number of casts and a possible JSON round trip are questions to ask in
review, not reasons to block a pull request on their own. Do not add lint warnings for them.
`npm run lint` runs ESLint with `--max-warnings 0`, in CI too, so a new warning fails the build just
as an error does, and it would also fail on boundaries like the second example. Add a lint rule only
when every match is a defect, as with the import boundaries in `eslint.config.mjs`. The script gives
ESLint 8 GB of memory, because the type-aware rules over the whole repository need more than the 4
GB that Node allows by default. To check a few files, run `npx eslint FILE...`.

To give agents the same checklist, pass a pointer to this section in `standingNotes`. The
[execute-epic-ticket](packages/execute-epic-ticket.quiet-choir/README.md#input) package puts these
notes in the prompts of its planner and implementer and passes them on to
[merge-down](packages/merge-down.quiet-choir/README.md#input), which gives them to its reviewers and
fixers. Each note is one line:

```json
{
  "epic": 815,
  "standingNotes": [
    "Read \"Internal contracts\" in CONTRIBUTING.md at the root of the worktree, and plan, implement and review against it."
  ]
}
```

## Dependency pin policy

`test/package.test.ts` enforces these relationships without naming versions, so an allowed bump
needs no test edit. `.github/dependabot.yml` applies the same policy.

- `@types/node` tracks the lowest supported Node.js `major.minor` in `engines.node` (currently
  26.2), so the bundled runtime type-check never offers an API the oldest supported Node.js lacks.
  Dependabot ignores its major and minor updates; patch updates are fine. Raise it together with the
  `engines.node` floor.
- `typescript` is an npm alias to `@typescript/typescript6`, the compiler behind the runtime
  type-check, and `@typescript/native` aliases TypeScript 7 for development. Do not move either
  across a major version without a deliberate change.
- `vitest` and `@vitest/*` move together through the `vitest` Dependabot group, because
  `@vitest/coverage-v8` peers on the exact `vitest` version.
- Other runtime dependencies, such as `@oclif/core`, are pinned to exact versions in `package.json`
  and may be bumped by Dependabot. The test checks that they are exact runtime dependencies, not
  which version they are.
- `minijinja-js` is the prompt template engine
  ([ADR 0064](docs/decisions/0064-prompt-templates-as-execution-dependencies.md)). It is pinned
  exactly like the other runtime dependencies, used only through `src/workflow/prompts/engine.ts`,
  and never substituted. Its README calls the binding experimental. Rendered text is step identity,
  so a bump must leave the render goldens in `test/prompts.test.ts` unchanged; a moved golden is a
  gate, as in `test/schema-identity.test.ts` below.
- `allowScripts` says `false` for `esbuild` and `fsevents`: npm must not run their install scripts.
  Both packages contain a ready binary, so nothing here needs them. Decide about a new entry when
  `npm ci` warns about one.
- `npm audit` lists two moderate advisories for the `minimatch` 10.x of typedoc. Typedoc 0.28.20
  calls a method that no fixed version has, and `npm audit fix --force` would install an old typedoc
  instead, so do not run it. Typedoc only builds the API documentation, from the patterns in
  `typedoc.json`, and `npm audit --omit=dev` finds nothing. An update of typedoc will end this.

Dependabot proposes updates every Monday, and `.github/workflows/merge-dependabot.yml` lands the
ones that need nobody. `scripts/merge-dependabot.mjs` squash-merges the oldest Dependabot pull
request whose commits are all Dependabot's own, that merges cleanly and whose every check passed,
major versions included. It merges one per run, and only when main's own checks are green, so an
update that breaks main stops the rest. The checks it requires are listed in the script, and
`npm run dependabot:check` fails when a workflow's jobs no longer match them: update the list when
you rename, add or remove a job. The run's summary says why each remaining pull request was left.
GitHub's workflow token may not change workflow files, so action bumps wait for a person unless the
repository has a `DEPENDABOT_MERGE_TOKEN` secret (a fine-grained token for this repository with
write access to contents, pull requests and workflows). To hold back an update, add it to `ignore`
in `.github/dependabot.yml`. Start the workflow by hand with its dry-run input to see what it would
do.

A failing golden in `test/schema-identity.test.ts` after a dependency bump (usually zod, or tsx when
it alters a schema encoding) is a gate, not a snapshot to refresh: the encoding enters step
identity, so changing it needs an explicit decision under ADR 0005 and ADR 0006 (see the durability
reference) before the expected value moves. The gate does not catch callback-text drift from a tsx
upgrade.

## Pull requests

Keep pull requests reviewable and explain observable behavior changes. CI must pass on every
supported Node.js line. Update hand-written guides and API comments in the same change as the
behavior they describe. The [template](.github/pull_request_template.md) is a set of prompts, not a
form: a line each is enough for a small fix. For its contract prompt, see
[internal contracts](#internal-contracts).

## Test timeouts and storage sync

Unit tests run with runtime fsyncs turned off. Every in-process flush goes through `syncHandle` and
`syncDirectory` in `src/workflow/runtime/storage-io.ts`, and `test/setup/storage-sync.ts` (a Vitest
`setupFiles` entry) switches them off before each test. The switch is an internal module-level
setting. There is no environment variable, CLI flag or `RunOptions` field for it, the public entry
points do not export it, and the package `exports` map blocks deep imports, so the CLI and published
consumers cannot reach it. `test/storage-sync.test.ts` proves the production path still syncs the
journal, snapshot, lock, inbox, file and transcript writes, that a full workflow makes no
`FileHandle.sync` calls under the test default, and that no direct `.sync()` call exists in `src/`
outside `storage-io.ts` and the spawned `guard-program.ts` and `report-helper.ts`. New storage code
must call the helpers, not `handle.sync()`.

A test that injects faults through `FileHandle.sync`, or otherwise needs the flush to happen, opts
back in: call `enableRealStorageSync()` inside the test body, or `useRealStorageSync()` at the top
of a file or `describe` block (both from `test/setup/durable-sync.ts`). Crash, SIGKILL, benchmark
and CLI smoke tests run in child processes, which never load the setup file, so they keep real fsync
without any opt-in. A killed process cannot lose page-cache data anyway, so those tests never
depended on the flush; the kill-based recovery cases still prove replay.

Profile (macOS 27.0 on APFS, Node 26.8.1, Vitest 4.1.10, 56 test files in parallel; "before" is
`e68aba0` with 55 files). Alone means the single test in a fresh run; full means a whole-suite run.
The change was also run locally on Node 22.13.0 and 24.20.0 with coverage (all 1,047 tests passed;
92-157 s wall on a machine shared with other builds).

| Measurement                                  | Before, alone | Before, full run (no coverage / coverage) | After, alone | After, full coverage run (worst of 3) |
| -------------------------------------------- | ------------- | ----------------------------------------- | ------------ | ------------------------------------- |
| 144-leaf nested map (`[6, 8, 3]` at 2)       | 0.64 s        | 3.4 s / 3.7 s                             | 0.52 s       | 1.05 s                                |
| 200 nonterminal wait observations            | 1.39 s        | 7.8 s / 6.2 s                             | 0.07 s       | 0.38 s                                |
| children, no quadratic serialized collection | 0.90 s        | 5.0 s / 4.0 s                             | 0.09 s       | 0.25 s                                |
| journal 500 × 5 KiB at concurrency 8         | 0.85 s        | 4.1 s / 4.7 s                             | 0.47 s       | 1.53 s                                |
| Whole suite, wall clock                      |               | 91.6 s / 87.3 s                           |              | 26.4 s (no coverage), 70.8-75.6 s     |
| Whole suite, summed file durations           |               | 937 s / 881 s                             |              | 196 s (no coverage), 299-341 s        |

An A/B on the old code (stubbing `FileHandle.sync` and `datasync` in a temporary setup file) split
the cost: 25.2 s wall and 182 s summed without coverage, 69.5 s and 294 s with coverage, all with
unchanged CPU. So fsync was about 81% of summed test time without coverage and 67% with it. Alone, a
single test barely notices, because an uncontended APFS flush is cheap; the cost appears when 50
files flush concurrently, which is why the raised timeouts only showed up in full runs. TypeScript
compiles in the loader, registry and typecheck suites then dominated coverage wall time; a shared
program cache now covers them (see below). The same profile shows `journal.ts` persisting whole
`MapRecord`s per settled item (quadratic journal bytes); that is tracked separately and does not
affect the timeouts.

Linux CI runners behave differently. On `e68aba0`'s CI run (ext4, about two Vitest workers), the
fsync-heavy tests were already fast even with real syncs (144-leaf 1.5 s, 500 × 5 KiB 1.9 s), while
the compile-dominated tests were slowest. Since the Node 24 leg gained coverage it is the slowest
leg: on `81c3f5a`, before the program cache, the replay-loader symlink case took 30.0 s on Node
22.13 and 60.6 s on Node 24, the registry doctor case 30.3 s and 60.3 s, registry cache invalidation
13.1 s and 28.3 s, and typecheck schema-only inference 8.1 s and 15.8 s. Raised timeouts must cover
twice the slowest coverage shard's value.

Compile-heavy suites share one internal `TypecheckProgramCache`
(`src/workflow/typecheck/program-cache.ts`) per file, passed as `typecheckCache` to
`WorkflowExecutor`, as the last `DoctorExecutor` argument or as `cache` to `TypeScriptExecutor`. The
first compile per compiler-options set is a full check. Later compiles build a new program with
fresh module resolution but reuse the parsed text of unchanged files and, through TypeScript's
builder program (the `tsc --watch` model), their semantic diagnostics, so an edited file and the
files that depend on it are checked again. A changed module or type reference resolution in a file
both programs share, such as a removed package.json export, forces a full check, as does an added,
removed or changed file that affects the global scope in its old or new version (a script, a module
with a `declare global` block, or a UMD `export as namespace`), and the
`assumeChangesOnlyAffectDirectDependencies` option. The replay-loader, registry, registry-cli,
typecheck, tick, durability-lint-loader, launch-policy, loader, rehearsal, github-waits, cancel,
scriptable-errors, exec-fixtures, window-budget, schema-revision-cli, events, prompts-cli,
workflow-package-cli, decide-then-act and node-free-model suites do this, as does
`test/github-fake.ts` for the GitHub suites' rehearsals; typecheck keeps schema-only inference as an
uncached full-engine check. A command keeps no cache for the next one, so cases that run the real
command classes compile from scratch on every command: those of workflow-package-cli and
prompts-cli, and the type checks of cli.test.ts, whose one-line files do not import the engine. A
suite needs no cache when it compiles once, as github.test.ts does, or when its plans never
type-check a workflow: inspect, watch, events, pending, list, prune, rm, unlock and clean. Locally
(macOS, Node 26.10, worst of three `npm run test:coverage` runs on a shared machine) the symlink
case fell from 31.5 s to 8.7 s, doctor from 24.2 s to 6.4 s, the slowest registry invalidation case
from 13.1 s to 3.6 s, and the whole run from 247-270 s to 163-164 s; schema-only inference stayed at
about 6 s.

Timeout rule: a test or suite timeout above Vitest's 5 s default needs an adjacent comment of the
form `// measured: 1.2 s alone, 4.1 s in the full coverage run (dominated by tsImport compile)`.
Measure in a full parallel `npm run test:coverage` run and check the per-test durations in the CI
logs, where the coverage shard jobs are usually slowest. Remove the raise when the test fits the
default with at least 3x headroom, and otherwise set the value to about 3x the local full-run time
and at least 2x the slowest CI leg. A timeout that flakes on a CI leg gets a new measured value and
comment, not the old number. Subprocess, `tsImport`, typecheck and Git suites usually keep a raised
value because compiles and process startup, not fsync, dominate them.

A child process that hangs on purpose, such as a fake harness CLI that waits to be stopped, runs
`cappedHang` from `test/setup/hang.ts` and exits by itself after ten minutes. One that polls for
something only the test provides, such as a gate file, runs `lifetimeCap`, and a shell command that
leads a process group starts with `groupCap`. quiet-choir starts commands, harness CLIs and the
runners of `workflow start` in process groups of their own, so they survive a test worker or a CLI
smoke that is killed before its cleanup runs (#692). Code that waits inside a Vitest worker needs no
cap: when the main Vitest process dies, Vitest 5's watchdog kills the workers.

## Coverage shards

`vitest --shard=i/n` splits the test files by recorded duration, not by Vitest's hash of the path
(#483). `test/setup/duration-sequencer.ts`, set in `vitest.config.ts`, schedules the files, longest
first, over the workers of all shards, using the milliseconds in `test/setup/test-durations.json`.
The split depends only on the test files, their recorded durations and the shard count, so every
shard job computes the same one and each test file runs in exactly one shard. A file without a
recorded duration, such as a new one, counts as the median.

One file runs on one worker, so no shard ends before its slowest file. In December 2026 the nine
workers of three shards each had about 280 s of tests, and the slowest file took 310 s.
`test/duration-sequencer.test.ts` fails when the recorded durations put the slowest shard 15% above
the mean. If one file is the cause, split it, as `test/workflow-package-commands.test.ts` was split
from `test/workflow-package-cli.test.ts`. The speed of the GitHub runners is not in the estimate:
the same file has taken 262 s and 358 s in two runs.

The estimate also leaves out the time after the last test file, when Vitest converts the coverage
data, because it should be short and about the same in every shard. If it grows, run a test file
with `DEBUG=vitest:coverage` and `--coverage`, and look at the number of scripts in its `Converting`
lines; see [Coverage of loaded workflows](#coverage-of-loaded-workflows).

Refresh the durations when the shard jobs drift apart, or after adding a slow file:

```sh
npm run test:durations                 # medians of the last five green runs on main
npm run test:durations -- 51477528213  # of these CI runs instead
```

The command needs an authenticated `gh`. It reads the per-file times that the shard jobs print, and
fails if a log lists fewer files than its own summary counts. It replaces every entry, and leaves
out a file that none of the runs has.

When you rename or split a slow file, edit its entries by hand. After a split, the median of five
runs still gives the original file its old time until three of them ran the split. Until then,
refresh only from CI runs made after the split, by passing their ids.

## Coverage of loaded workflows

Every workflow load in a test process imports the engine again under a new URL, and tsx compiles
these copies, not Vite. Vitest's V8 provider knows neither: it converts each URL separately, about
21,000 scripts for `test/replay-loader.test.ts` alone (#909), and applies the offsets that V8
counted in tsx's text to Vite's text, so it reported functions as covered that never ran (#911).

`test/setup/coverage-provider.ts` therefore gives all copies with the same text one URL, saves that
text in the worker, and converts the summed counts with it. The two compilers put some positions
differently, and Istanbul's merge takes such entries for different code. So the provider moves the
counts to the statements, functions and branches that Vite's text has, by their position in the
source. `test/coverage-provider.test.ts` runs Vitest on a small module that tsx loads, and checks
the report.

A statement that only Vite's text has gets no count from the copies, only from the module that a
test imports itself. In December 2026 these were ten statements, two for each of five `await using`
declarations in a block of their own: Vite puts a `try` around them. `ignoreNode` leaves out what
esbuild and tsx add to a module. If an update of Vite, esbuild or tsx breaks the test, compare the
two texts there.

## Per-test state directories

A test that starts a run or forks a process that writes into a state directory should take its
directory from the fixture in `test/setup/state-dir.ts` instead of a module-level `stateDir` with
`beforeEach`/`afterEach` hooks (#174). Import `it` from that module and destructure the fixtures in
the handler's first parameter: `async ({ stateDir, runs }) => …`. Vitest finds a test's fixtures by
parsing that destructuring, so `(context) => …` gets none. Parameterised cases must use
`it.for(cases)(name, async (value, { stateDir, runs }) => …)`, because `it.each` passes no fixtures;
`it.for` takes a raised timeout as `{ timeout }` before the handler.

- `stateDir` is a fresh `mkdtemp` directory per test, named after the test file. `cwd` is its
  canonical path, for a test that also needs a working directory; keep the runs in a subdirectory of
  it, such as `join(cwd, 'state')`.
- `runs.run` is `runWorkflow` with `runs.signal` combined into `options.signal`. That signal aborts
  when the test times out or is cancelled (`TestContext.signal`) and when teardown starts. Every
  `runWorkflow` call that writes into the directory goes through it, including runs the test does
  not await. It refuses a call made after that signal aborts, because the body of a timed-out test
  keeps running and would start another run in a directory that is being removed.
- `runs.child(child)` records a child process; create it with
  `{ signal: runs.signal, killSignal: 'SIGKILL' }` so a timeout kills it. A killed child also emits
  an `AbortError`, so give a promise that rejects on it a handler before the test awaits something
  else. `runs.track(promise)` records any other work, such as an executor's `execute(plan)`; pass
  `runs.signal` to that work too.

At teardown, `runs` aborts its signal, then waits for every tracked run and child to settle, and
only then is `stateDir` removed, without retries. Before the fixture, a timed-out run kept writing
while `afterEach` removed the shared directory, so `rm` failed with ENOTEMPTY and one timeout became
several failures. The wait is bounded by `SETTLE_TIMEOUT_MS` (10 s), because Vitest gives fixture
teardown no timeout. Past it, teardown fails that test with an error naming the directory and leaves
the directory in place rather than removing it under a live writer. `test/state-dir-fixture.test.ts`
forces timeouts with an in-process run and with a child process, and checks that only the timeout is
reported and that the directory is removed after the writer settles.

A new suite that starts runs or forks processes uses the fixture. A suite can also build its own
fixtures on it: `codex-home` and `worktree-admin-lock` extend `it` with the paths they need. In a
suite whose helpers read module-level variables, `it.beforeEach(({ cwd }) => { root = cwd; })` at
least keeps the directory until the test's tracked children have exited, as `worktrees` and
`run-removal` do for `holdAdminLock`.

Many older suites, those two included, still share module-level variables between their tests. A
test that times out there can leave work running in a directory that is being removed, or write into
the next test's directory. The suites that start processes or run real commands are the most
exposed, such as `start`, `std-exec`, `std-exec-git`, `process-lifecycle`, `process-stream` and
`harness`. Move a suite when you next rework it.

To check a suite, run it with a timeout that most of its tests miss:
`npx vitest run test/<suite>.test.ts --testTimeout=40`. Every failed test should report its own
timeout, and no other test should fail. A timed-out test can still add an ENOTEMPTY of its own when
its body was writing without a run, for example through `lockRun`.

## CLI command capture

Vitest does not cancel a timed-out test body: the test fails, its fixtures tear down and the next
test starts while the old body keeps running. In `test/cli.test.ts` that abandoned body kept calling
the shared `captureCommand` helper during later tests (#249). Each of its calls re-pointed the
current test's `console.log` and `console.error` spies (`vi.spyOn` reuses an existing spy) into the
stale output array, overwrote the current test's executor prototype mocks, and wrote
`process.exitCode`, so one slow test was followed by tests that saw empty stdout or the wrong exit
code. Reproduce it with a short timeout, which turns the slowest cases into timeouts:
`npx vitest run test/cli.test.ts --testTimeout=40`. On the old helper this reported the genuine
timeouts plus empty-stdout failures in the tests after them; now it reports only the timeouts.

CLI adapter tests take their capture from the `cli` fixture in `test/setup/cli-capture.ts`. Import
`it` from that module (it extends the state-directory `it`, so `stateDir` and `runs` remain
available) and destructure it: `async ({ cli }) => …`, or `async (value, { cli }) => …` with
`it.for`. `cli.run(Command, argv)` runs one command class from the project root and returns its
`error`, `stdout`, `stderr` and `exitCode`. No test file sets its own console spies to capture a
command.

- Each call installs and restores its own console spies, and resets `process.exitCode` before the
  command runs and again after reading it. Assert on the result's `exitCode`; never read or assign
  `process.exitCode` in these tests.
- `stdout` and `stderr` hold what the command passed to the console. For a command that writes raw
  lines, such as `workflow events`, pass `{ streams: true }` as the third argument: that call also
  captures `process.stdout.write` and `process.stderr.write`, and `stdoutWrites` and `stderrWrites`
  keep raw writes and console lines in the order they were made.
- A second `cli.run` while one is in flight from the same test is refused.
- At teardown the handle is closed, so a timed-out body's later `cli.run` is refused, and the call
  in flight is awaited, while that test's mocks are still installed, before the next test starts.
  The wait is bounded by the `settleTimeoutMs` fixture (`SETTLE_TIMEOUT_MS`, 10 s); past it,
  teardown fails the test with an error naming it.

A stale body can still run code between its awaits that does not go through `cli.run`, such as a
`vi.spyOn` on an executor prototype after an `await` on `mkdtemp`, so keep the slow work in a test
inside `cli.run` and keep timeouts measured. `test/cli-capture-fixture.test.ts` forces a timeout
with a fake command and checks the drain, the refusal and the next test's clean state.

## Harness protocol captures

`test/fixtures/harness/` contains sanitized stdout/stderr and process exit codes captured with
Claude Code 2.1.283 and codex-cli 0.157.1, and for the Codex HTTP failures also 0.180.0. The tests
replay those bytes through fake executables; no credentials, network, or paid inference are needed.
Exit 1 is the normal protocol-error path.

To refresh captures, use an isolated CLI configuration and a local fake API: set
`ANTHROPIC_BASE_URL` and `CLAUDE_CONFIG_DIR` for Claude, or a custom Responses API provider in an
isolated `CODEX_HOME` for Codex. Fake responses can exercise authentication errors, tool loops that
reach turn/budget limits, invalid structured output, rate limits, and dropped SSE connections.
Unknown Claude models and invalid Codex effort values can also be captured as zero-inference
validation probes. Explicitly capture stdout, stderr, exit code, and CLI version separately; do not
assume stderr carries the error. Replace session/UUID/tool IDs and local paths before checking in
captures, and review all bytes for credentials or private prompt content. Reported fake-API costs
are CLI calculations over fixture token counts, not actual spending.

The opt-in zero-cost native-envelope job is `npm run test:contract` after `npm run build`. It
launches installed CLIs with fake keys, isolated configuration and local fake Messages/Responses
APIs. `npm run test:contract -- --refresh` rewrites sanitized captures;
`--cases=<comma-separated names>` selects cases. Review captures before committing.
`test/bin/fake-claude.mjs` and `test/bin/fake-codex.mjs` replay them in ordinary adapter tests
without native CLIs, credentials, or network. See [rehearsal](docs/rehearsal.md) for scenario
routing and argv logging.

`npm run test:contract -- --tools` captures the Codex `mcp_tool_call`, `tool_call` and `web_search`
items into `test/fixtures/harness-tools/` (see its README). It is also zero-cost: a loopback fake
Responses API, a dummy key, a fresh `HOME` and `CODEX_HOME`, and the dependency-free stdio MCP
server in `test/contracts/mcp-server.mjs`. Without `--refresh` it fails when Codex's item types, the
`item.started`/`item.completed` pairing, the query or server/tool fields, or the built stream's tool
count change (it checks `tool_call` items only when the version shows them); with `--refresh` it
rewrites the three fixtures that `test/harness.test.ts` replays. Its `codex-web-search-modes` case
has no fixture: it asserts which search tool each `webSearch` mode, and no mode, offers under
restricted isolation.

`npm run test:contract:report` runs the installed Claude Code and Codex through whole typed calls,
which answer through the report tool, against a scripted model on loopback, with fake keys and fresh
homes. It costs nothing and has no fixtures to refresh. `-- --claude`, `-- --codex` and
`-- --cases=corrects,subagent` select cases; `CLAUDE_BINARY` and `CODEX_BINARY` name other
installations, so that the oldest and the newest tested version can both be checked. Run it for each
version before you widen the tested range: it covers what quiet-choir relies on and a program can
change silently, such as Codex's checksum of a trusted hook, how many requests to the model a report
costs, or where a program keeps a conversation and how it counts the tokens of a continued one.
`QUIET_CHOIR_KEEP=1` keeps the runs, with every request that the model got, and prints where they
are. Ordinary tests use two fakes of both programs: `test/bin/report-agent.mjs`, which starts the
real helper, and `test/bin/session-agent.mjs`, which keeps its conversation on disk.

`npm run test:contract -- --review` lets Codex and Claude Code review a small change against a
scripted model, and captures what the adapters read into `test/fixtures/harness-review/` (see its
README). It is zero-cost like the others. It fails when the session files of Codex, the printed text
or the result of Claude's `Skill` tool change, when the focus, the level or the project's rules no
longer reach the reviewer, or when the reviewer can write. Run it before widening either tested
range, and with Claude Code 2.1.339, the oldest one that can review. `--cases=` with the names of
one program leaves the other out, for example when it is not installed.

`npm run test:contract:isolation` additionally verifies restricted configuration, untrusted project
hooks, explicit opt-ins, and file-tool boundaries against local fake APIs. It also uses fresh homes
and dummy keys, and performs no upstream inference. See
[harness isolation](docs/harness-isolation.md).

`npm run test:contract:doctor` runs the installed Codex through `configuration doctor`'s exact-argv
probe against the local fake Responses API, with a temporary `HOME`, `CODEX_HOME` and a fake key. It
fails unless every request carries the probe's nonexistent sentinel model and effort `bogus`, and
checks the doctor's verdicts when the server rejects the effort first and when it rejects the model
first. Run it before widening the tested Codex range; a version outside the range and process
warnings are reported, not asserted.

The separate opt-in schema contract matrix uses the pinned Zod-generated fixtures in
`test/fixtures/codex-schema-matrix.json`. Run `npm run build` first, then:

```sh
node test/harness-schema-contract.mjs --codex
node test/harness-schema-contract.mjs --claude
```

These are excluded from `npm run check`. Codex uses an invalid reasoning effort to distinguish
schema rejection from accepted schemas without inference. Claude uses Haiku, no built-in tools,
isolated settings/MCP, three turns, and a $0.05 budget per shape; **it makes paid calls** and CLI
budgets may overshoot by the final turn. Pass comma-separated case names as a second argument to
retry selected cases. Set `QUIET_CHOIR_CONTRACT_REPORT` to save a JSON report. Authentication,
transport, or budget failures are inconclusive and must not be recorded as schema rejections.

## Paid experiments

`npm run experiment:report` (after `npm run build`) asks real models whether they use the report
tool (#24). The maintainer's run of 26 December 2026 made the tool the default of typed calls
([ADR 0071](docs/decisions/0071-answer-through-a-report-tool.md#amendment-the-tool-is-the-default-24)).
Run it again after a change of what the tool tells the agent. It uses the logins of the Claude Code
and Codex installed on your machine, so it costs money or plan usage. It is never part of
`npm test`, `npm run check` or CI, and no agent may run it for you. It says what it can cost at most
and waits for you to type `yes`; without a terminal it stops. `-- --claude` or `-- --codex` runs one
program only, and `-- --dry-run` prints the plan and calls nobody. At the end it prints a short
block to paste into the issue, with the reason of every call that was not accepted. After such a
call it also keeps the run with its transcripts, and prints where it is.

`npm run experiment:report -- --continue` is its second part (#23): each program gets one task of 15
small steps, is killed after ten, and goes on with its session. It has a cost statement and a `yes`
of its own, takes the same options, and prints a block too. It passes only when every program was
killed and went on, repeated no step that it had finished, and gave the right answer; a run that
stopped early is never a pass.

`npm run experiment:review` (after `npm run build`) lets the Codex and the Claude Code installed on
your machine review a small prepared change, with your logins (#670): each once with a planted bug,
once without one and once with a `focus`, and Claude Code also once at its lowest level. It shows
what a loopback API cannot: what a real model replies, that the login works in Codex's private home,
and that a real Claude starts its review with the exact arguments. It uses your plan or costs money.
Each of the four Claude calls stops at $3; Codex has only a time limit. It is never part of
`npm test`, `npm run check` or CI, and no agent may run it for you. It says what it can cost at most
and waits for you to type `yes`; without a terminal it stops. `-- --only=claude` and
`-- --only=codex` leave the other program out, and `-- --dry-run` prints the plan and calls nobody.
At the end it names a folder to send back. The folder holds a short result and the captures, without
your name, your paths, email addresses and keys; look at them before you send them. A capture that
the adapter tests should replay goes into `test/fixtures/harness-review/`.
