# 0016: Rehearse ordinary workflows through fixture harnesses and a pure native planner

## Status

Accepted. Amended by #147 (command fixtures and typed fixture failures) and #148 (synthesized
worktree isolation; since #217 the accepted-replay probe synthesizes every worktree effect). Amended
by #507 (exported command failures), #512 (a merge that recorded its preparation is previewed from
it), #673 (virtual time for the GitHub waits), #772 (commands and local steps with a fresh
checkout), #681 (`ctx.worktree` handles, so a dry run refuses no worktree effect any more), #759
(untracked files in the way of a merge), #793 (a body command may be declared live), #929 (so may a
step callback's command, and `std.exec.assertClean` reads the real tree), #917 (outputs of local
steps in the fixture file) and #24 (a fixture's answer goes through the report gate; `reports` and
kind `declined`, see [ADR 0071](0071-answer-through-a-report-tool.md)).

## Context

Static workflow validation cannot discover late step schemas, duplicate IDs, or dynamic branches.
Embedding a fake harness gave different source fingerprints from CLI execution, and handcrafted
process fakes often modeled native exit codes incorrectly. Replaying simulated outputs under a
native adapter also had no provenance guard.

## Decision

Attach required `HarnessRequest.call` identity inside an attempt, after computing the existing
semantic fingerprint. Keep `HarnessRequestInput` for pure planning and direct adapter use. Native
arguments and private-file descriptors are built once as JSON data; materialization owns temporary
files and output decoding. Rehearsal calls this planner but never its process runner or discovery.
Adapters remain outside the core. The core accepts live rehearsal hooks for local substitution and
schema diagnostics and skips durable sleeps when that explicit mode is active.

Fixture JSON uses ordered step globs, provider/attempt filters, and output/text/error alternatives.
Responses take the usual parsing, validation, and checkpoint path. A bounded deterministic schema
sampler supplies missing rehearsal values, requiring fixtures when it cannot satisfy constraints.
Local callbacks run unless explicitly stubbed. Rehearsal is execution of a path, not static
traversal, isolation, or an accurate estimate of every future call.

The executor manages a private temporary checkpoint directory. Resume previews copy record data,
never source owner locks or child registries; source/fork compatibility still applies. Ordinary
records save harness kind outside identity and require explicit authorization when it changes.
Legacy unlabelled format-6 records remain resumable, without asserting their adapter was native. The
format epoch and semantic identities remain unchanged. A captured parent-commit checkpoint verifies
that compatibility independently of newly created records.

Keep fake native CLIs and their capture job **repository-only**, under `test/bin` and `test/`. Do
not add `quiet-choir/testing` or another package export. Native captures follow fast-moving
installed CLI contracts and are development tooling; the deliberate root API supplies the portable
`FixtureHarness` and planner instead. The installed package continues to expose `src/index.ts`'s
compiled boundary. Both independent agent documentation plugins describe the same rehearsal loop
through skill-relative references.

## Consequences

Rehearsal catches errors only on the visited path. Minimal arrays, first enum/union choices, custom
refinements, and real local effects must remain explicit in reports and documentation. Failed
rehearsals preserve step/stack diagnostics in their output but remove temporary state on normal
exit. Reports contain full prompts and results; private artifact payloads are omitted.

Harness kinds guard accidental mixing, not adversarial adapters. Embedders need distinct kind names
for distinct simulation/native modes; old unlabelled runs cannot be retroactively classified.
Cumulative call identity enables fixture routing and stable external deduplication keys without
claiming that native agents deduplicate file edits.

Normal tests replay captured bytes through shipped scripts. The opt-in `test:contract` job uses
installed CLIs with fake credentials and isolated loopback APIs, checks semantic protocol/exit
contracts, and refreshes sanitized version-tagged captures. It makes no paid inference calls and
remains separate from the older paid Claude schema matrix. Custom `module:` loading remains #64.

## Amendment: command fixtures and typed fixture failures (#147)

Rehearsal synthesized every `ctx.exec` result and `--harness fixture` replaced agents only, so a
workflow that branches on command output (CI checks, `gh` queries) rehearsed paths real execution
never takes, and fixture `error` rules always settled as `unknown`.

The fixture file (still version 1) gains an optional ordered `exec` array of command rules and an
optional `"commands": "fixture"` mode. Exec rules live beside `calls` rather than inside it, so
agent rules, their matching and their `fixtureIndex` numbering are unchanged and the public
`FixtureCall` type keeps its shape; exec rules have their own index space (`FixtureExecCall`). A
rule filters on step glob, an exact argv prefix (never matching a shell command), the recorded
environment and stdin digests, the attempt, and a per-rule occurrence counted over distinct step IDs
in this process. The matched result enters the normal exec path, so exit-code contracts and schemas
still apply.

Commands that no rule matches keep today's behavior (synthesized under `--dry-run`, real under
`--harness fixture`) unless `commands: "fixture"` is set; then they fail at their step as a
`ConfigurationError`, never retried or settled. Dry-run honors this mode, unlike `unmatched`,
because its purpose is to forbid synthesis. Under `--harness fixture`, commands go through the new
`RunOptions.execRunner`, a process runner for `ctx.exec` only; worktree Git keeps
`RunOptions.processRunner`, so fixture runs still provision real isolated checkouts. Exec rules come
only from the global fixture file: a named per-harness file with `exec` or `commands` is refused,
because commands are not per-harness. Exec outputs answered by fixtures are guarded by the existing
harness-kind provenance (`fixture` or `dry-run`).

`workflow fixtures` exports completed commands as exec rules keyed by full step ID, full argv and
both digests, and then sets `commands: "fixture"`, so a replay that drifts fails loudly instead of
running a real command such as a merge. Environment overlay values and stdin are never exported.

Since #306, a command failure the run settled with `onError: 'return'` or absorbed (a step left
`failed` in a completed run) exports as the same kind of rule rather than as a new error form: a
nonzero `code`, the recorded stderr tail, and the stdout tail or the failure's `parsed` value as
`json`. `ctx.exec` builds its settled `ExecStepError` deterministically from a command result, the
step's `okExitCodes` and its schema, so that rule reproduces the message, kind, code, signal, tails
and `parsed` of an exit-code or `exec.json` schema failure; the runtime and the exporter share the
failure messages that tell these apart. `json: parsed` is used unless the tail is complete JSON for
it in another layout, which keeps short pretty-printed output byte for byte, still reproduces
`parsed` when stdout was longer than its 1024-character tail, and makes export, replay and export a
fixed point. An `exec.json` failure (exit code or schema) with no `parsed` whose stdout tail fills
the 1024 characters gets no rule either, as a tail that lost its start can be valid JSON and replay
as success or with an invented `parsed`; so does an `exec.json` exit failure recorded as
`truncated`, and a `parsed` whose compact form exceeds the 16 KiB bound the runtime keeps, since the
replay would drop it. Spawn failures, timeouts, signal kills, `output-limit` and custom runner kinds
cannot come from a command result; exec error rules (#307, below) can describe them by hand. Since
#507 (below) every failure without such a rule exports as an error rule. A failure that has no rule
at all still makes the export set `commands: "fixture"`, so its replay fails at that step instead of
running the command or synthesizing a success.

A fixture `error` rule may carry `kind` (an `ErrorKind`). The call then rejects with a
`HarnessError` of that kind whose message is the unchanged `Step <id>: <error>` text, so `retry.on`,
`StepError.kind` and kind-based branches can be rehearsed while kindless rules behave exactly as
before. Export writes agent error rules with their recorded `kind` (#305), except `unknown`, which a
kindless rule already replays as, `cancelled`, which would be fatal on replay, and `configuration`
(#514), which no rule can replay. That includes the rules it writes for agent failures the workflow
absorbed (steps left `failed` in a completed run by a body `try/catch` or a settled map item), whose
text comes from the step's recorded error and whose kind comes from the last attempt.

## Amendment: synthesized worktree isolation (#148)

Rehearsal refused every worktree effect with a `ConfigurationError`, so a ticket or merge workflow,
which always isolates, could not be previewed before paid work, and its isolated calls never
appeared in the report.

Dry-run now synthesizes the two Git effects whose real outcome is predictable without writing to the
repository: an agent call with fresh isolation (`worktree: true` or `worktree: { base }`; #340
removed the older spellings from the public types), and `ctx.merge` when every input is a change
with `commit: null`. The call is planned in an absolute placeholder directory that mirrors the real
cache layout (`<root>/<runId>-dry-run/<attempt digest>/<relative cwd>`) and is never created; it
records `step.worktree` in the temporary checkpoint, returns
`{ base, commit: null, ref: null, files: [] }` and runs no `worktrees.setup`. The merge returns
`{ commit, merged: [], conflicts: [] }`, the result a real integration of unchanged inputs computes,
with `commit` the existing target branch or `HEAD`. Step identity and dependencies are unchanged, so
fingerprints match the real run. The pure replay decision gains a `rehearsalSynthesized` fact and
refuses `rehearsal-git` only without it; a `worktree` effect is refused regardless.

The base is read, never written. Under rehearsal `RunWorktrees` refuses every Git command with an
internal error, and synthesis runs Git only through a read-only driver that refuses anything but
`rev-parse` before it reaches the process runner. Resolution is memoized per run and revision. A
resolvable repository with an unresolvable base, no committed `HEAD`, a cache root inside the
checkout, or an isolated `cwd` outside it fails with the real run's configuration error, since
rehearsal exists to surface those. Without a process runner, outside a Git working tree, or when the
runner answers with nothing, a placeholder of forty zeros stands in, with a warning. A dry-run
resume of an interrupted real attempt reuses its recorded base. The report marks each synthesized
call with `worktree: { synthesized: true, base, baseSource }`, lists `merges`, and warns once that
synthesized trees are unchanged.

Routing (#308): the CLI now passes the real process runner as `RunOptions.processRunner` and the
rehearsal's synthesizing runner as `RunOptions.execRunner`, the same split `--harness fixture` uses.
`ctx.exec`, including `guardFile` helpers, still never spawns under dry-run; the only process a
dry-run may start is that read-only `git rev-parse`. (Since
[#793](#amendment-body-commands-declared-live-793), `ctx.exec` spawns a command that the author
declares `live: true`.) Later command routes (`StepContext.exec`, command polls) should follow
`execRunner`. Amended by #150: a callback's or observer's `context.exec` follows `execRunner`, and
the report lists those commands with `parentStepId`. A poll observer's `live: true` command is the
one other process a dry-run starts: it goes to the real `processRunner`, which the CLI wraps to list
it with `outputSource: 'live'`. Outside a rehearsal `live` is ignored, so fixture rules still answer
it. An embedder that passes `rehearsal` hooks with a synthesizing `processRunner`, as the CLI did
before, now gets placeholder bases instead of a refusal.

(Superseded by the [#681 amendment](#amendment-placeholder-handles-for-ctxworktree-681-2026-12-24):
both are synthesized now.) Still refused, with a message that names what dry-run synthesizes:
`ctx.worktree` and any effect isolated on a handle (agent, exec or step). A merge with a handle
input or a captured commit was refused here too, until #310 (below) previewed it. A branch on a
captured change takes the unchanged path in rehearsal. The CLI also prints the rehearsal warnings
and summary on the failure path; the failure document keeps its shape, and, as before (#276), a
dry-run failure carries no resume advice.

The accepted-replay preflight's probe (ADR 0006, #217) is the one exception: the runtime recognizes
its rehearsal hooks and synthesizes every worktree effect, `ctx.worktree`, handle isolation and
merges of captured commits included, with placeholders and no Git command at all (its synthesis gets
no process runner). The probe only looks for a changed or skipped completed step and reports
nothing, so placeholder values cannot misreport a preview. `--dry-run` and embedders passing their
own `rehearsal` hooks keep the refusals above, except merges, which #310 previews.

## Amendment: previewed merges over captured commits (#310)

A dry-run resume or fork of a real run reaches `ctx.merge` with real inputs: a completed isolated
step replayed or reused with a captured commit, or a replayed `ctx.worktree` handle. Rehearsal
refused those merges, because computing the integration with `merge-tree` and `commit-tree` writes
objects into the repository, and a placeholder would misreport `merged` and `conflicts`.

Dry-run now synthesizes every `ctx.merge` and previews one over captured commits with the real
computation, in a quarantined object store:

- The first merge that has an input commit creates one `0700` temporary directory under the system
  temporary directory (`quiet-choir-rehearsal-objects-*`) for the rest of the rehearsal. From then
  on every rehearsal Git command runs with `GIT_OBJECT_DIRECTORY` set to it,
  `GIT_ALTERNATE_OBJECT_DIRECTORIES` set to the repository's object directory (from
  `rev-parse --path-format=absolute --git-path objects`, quoted as a C-style string when it contains
  the path delimiter), `GIT_QUARANTINE_PATH` (so Git itself refuses any ref update) and
  `GIT_NO_LAZY_FETCH`, all applied after the driver's `GIT_*` scrub and the per-call environment.
  The quarantined driver runs only `rev-parse`, `merge-tree`, `commit-tree` and `var` and refuses
  anything else before it reaches the runner. The read-only `rev-parse` driver gets the same
  `GIT_NO_LAZY_FETCH`, so neither driver fetches a missing object from a partial clone. Only Git
  2.44 or later honors that variable, so merge previews in a partial clone need Git 2.44 or later:
  before a preview over captured commits looks up any input, it lists `extensions.partialclone` and
  `remote.<name>.promisor` with `git config --name-only --get-regexp` and, if either is set, reads
  `git --version` and refuses with a `ConfigurationError` on older (or unrecognized) Git. The same
  memoized check runs before the rehearsal's first `git status` read (the ledger's dirty-source
  check or a `checkout` target's check), which is refused the same way instead of running; a second
  memoized check, before `git status` reads only, lists the index with `git ls-files --stage -z` and
  refuses the read the same way when any gitlink's `<path>/.git` exists (a populated submodule,
  whatever its configuration), since `status` recurses into submodules that can themselves be
  partial clones (`merge-tree` does not recurse into them). One store per run, not per merge, keeps
  a preview's commit resolvable by later rehearsal steps, such as an isolation with
  `base: { commit }` or a stacked merge; real commits still resolve through the alternate. The
  runner removes the directory when the execution ends, on every path, after its operations drain. A
  killed process leaks it in the temporary directory.
- The real merge and the preview share the code, not just the idea: `computeIntegration` (virtual
  merge-base commits, `merge-tree`, conflict collection, the `onConflict: 'fail'` error, squash and
  the custom-message commit), `commitTree` and `resolveCommit`. Inputs are checked the same way
  (`base` and `commit` must round-trip through `rev-parse`, otherwise "Merge input commit is
  unavailable in this repository."). A `'git-config'` author runs the read-only `git var`, so a
  missing identity still fails the rehearsal. The commit date is the rehearsal attempt's start, as
  the real merge uses its attempt's start, so preview commit IDs differ from a later real run and
  vanish with the store; a workflow that persists `result.commit` outside the run sees a dangling
  ID.
- A handle input resolves from the copied record's ledger with the real ownership check and mapping
  (`latest`, or no commit when it equals the base), and a foreign handle fails with the real
  `ConfigurationError`. A handle reaches a dry-run merge only as a replayed completed `ctx.worktree`
  in a dry-run resume, and dry-run still refuses `ctx.worktree` and handle isolation, so the ledger
  holds exactly what a real resume would merge. (Superseded by the
  [#681 amendment](#amendment-placeholder-handles-for-ctxworktree-681-2026-12-24): both are
  synthesized now, and neither changes the ledger.) ADR 0022 forbids fork reuse of handles, so a
  fork brings only changes.
- Unchanged inputs keep the no-op path and create no store. A captured commit or handle without a
  resolvable repository (no process runner, outside a Git working tree, or a runner that answers
  nothing) fails with a `ConfigurationError`: placeholders cannot represent `merged` or `conflicts`.
- A custom merge driver (`merge.<name>.driver`) is an arbitrary command that `merge-tree` runs, and
  the object quarantine cannot stop it writing to the checkout or anywhere else. Before creating the
  store, the preview lists the configured drivers with `git config --name-only --get-regexp` and
  refuses with a `ConfigurationError` if there is any. It does not override them: a text merge would
  report conflicts the real merge would not, which is worse than no preview.
- With `merge.renormalize` set, `merge-tree` runs the clean and smudge filters
  (`filter.<name>.clean`, `.smudge` or `.process`) on the blobs it renormalizes, and they are
  arbitrary commands too. The preview reads `merge.renormalize` with `git config --type=bool --get`
  and, when it is true, lists the configured filters the same way and refuses with a
  `ConfigurationError` if there is any. It does not turn renormalization off, which would make the
  preview diverge from the real merge. These configuration reads and the partial-clone check's
  `git --version` are the only commands besides `rev-parse` the read-only driver runs.
- The rehearsal keeps the tip each `branch` or `checkout` preview would leave, in memory, keyed by
  the ref the real merge moves (`refs/heads/<branch>`, or the checked-out branch's ref, or `HEAD`
  when detached, for `checkout`; a branch target naming the checked-out branch shares its key). A
  later merge into the same target starts from that tip, and one into `ref` or a missing branch,
  which starts from `HEAD`, starts from the checked-out branch's tip, so sequential previews
  conflict where the real merges would. A no-op into a missing branch records `HEAD`'s tip for it,
  since the real merge creates the branch there. Previews run one at a time in call order, as real
  merges do under the run's integration lock, so concurrent previews into one target chain too. A
  later fresh isolation based on `HEAD` (the default) or on a name for a previewed branch starts
  from the previewed tip, as it would after the real merge; a `{ commit }` base is unaffected. A
  `ref` target moves no ref and records no tip. No ref is written.
- Nothing else of a real merge happens: no `step.merge` preparation is written (one already recorded
  is read since #512, below), no pinned or published ref, no checkout update and no integration or
  handle locks, since the repository does not change. The target checks and the Git version check
  are rehearsed since #312 (below).

The merge event and the report's `merges` entries gain `merged` and `conflicts`. The pure replay
decision is unchanged: its `kind === 'merge'` clause still refuses a merge that a caller does not
synthesize, but the runner now synthesizes every merge under rehearsal, and the `rehearsal-git`
message no longer lists merges. The accepted-replay probe keeps its Git-free placeholder merges.

## Amendment: rehearsed merge target checks (#312)

Before #312 a dry-run passed where the real run failed: a merge into an invalid branch name, a
branch checked out in a worktree or a dirty `checkout` target, and any worktree effect on Git older
than 2.38, while a dirty source checkout got no warning. The rehearsal now makes these checks with
the real code and messages:

- The real merge's target checks are one function, `checkMergeTarget`, that the real `integrate` and
  the rehearsal's merge preview both call before anything else of the merge: for a `branch` target,
  `git check-ref-format refs/heads/<branch>` (an `ExecError`), then the worktree listing (a branch
  checked out in any worktree, the current checkout included) and `git symbolic-ref -q` (a
  symbolic-ref branch); for a `checkout` target,
  `git status --porcelain --untracked-files=normal --no-renames`. Messages and error classes are
  shared by construction, and no-op merges are checked too, as the real merge checks them. The real
  run's publish-time rechecks call the same helpers.
- The checks the real `RunWorktrees.ledger()` makes when it creates a ledger are shared too: the
  version refusal (`gitVersionRefusal`) and the dirty-source warning text. The rehearsal makes them,
  with the cache-root check, once, at the first isolation or merge that resolves a repository, and
  only while the record has no ledger, so a dry-run resume with a copied ledger skips them as the
  real recovery path does. Since #517 it records the one warning that path gives, for a
  `worktrees.root` that differs from the pinned root (`pinnedRootWarning`). An empty `--version`
  answer or a failure to run Git leaves the existing placeholder path in charge (the #148 decision);
  outside a working tree no version check runs.
- The read-only driver gains four exact argument vectors and nothing else: `check-ref-format <ref>`,
  `symbolic-ref -q <ref>` (one operand that is not an option; a second operand, or `-d`, would write
  the ref), `worktree list --porcelain -z` and
  `status --porcelain --untracked-files=normal --no-renames`. It also fixes `GIT_OPTIONAL_LOCKS=0`,
  because `git status` otherwise refreshes stat data in the index. The shared status check (the real
  ledger's, the real `checkout` target check and the rehearsal's) runs without rename detection:
  whether its output is empty does not depend on renames, and rename detection reads blob contents.
  The rehearsal still refuses its `status` reads in a partial clone, or with a populated submodule,
  on Git older than 2.44 (it ignores `GIT_NO_LAZY_FETCH`), since `status` without rename detection
  is not known to read no missing object there. Close variants are refused before they reach the
  runner.
- The checks run through a read-only driver the rehearsal never replaces, so they still run after a
  merge preview has switched rehearsal Git to the quarantined driver, which refuses them.
- `git worktree list` is ordered against a concurrent `worktree add` only by the in-process
  administration queue (keyed by the realpath of the common Git directory, as the real lock is). The
  real merge also takes the interprocess lock, but that creates
  `<common Git dir>/quiet-choir/worktree-admin.lock`, a write into the repository. A `worktree add`
  in another process can still race the rehearsal's listing, which can then rarely fail.
- Reading `<common Git dir>/worktrees/*/HEAD` instead of running `git worktree list` was rejected:
  under the reftable backend that file is a stub, and it would re-implement Git's semantics instead
  of sharing the real check.
- Behaviour change: a dry-run that used to succeed now fails as the real run would, notably a
  `branch` target naming the checked-out branch, which previously shared the `checkout` target's
  preview tip, and a no-op merge into an invalid branch.
- Known limit: like the real check, `git status` may run a configured clean filter (git-lfs, for
  example) on a file whose stat data changed, and such a filter can write (to `.git/lfs`, say). The
  rehearsal runs the identical command rather than refuse, since refusing would make `checkout`
  dry-runs unusable in LFS repositories.

## Amendment: previewed recorded preparations (#512)

A merge saves its preparation (`step.merge`: base, inputs, target, date, resolved commit identity,
and the result once it is computed) before it creates a commit. A resume after a failure or an
interruption continues from it. The preview ignored it and started again from the current `HEAD` or
target, so after `HEAD` moved it could report other `merged` commits, other conflicts or another
error than the real resume.

The preview now reads the copied step's preparation and never writes it. The real merge and the
preview share two functions: `preparedResult` returns the recorded result or computes it from the
recorded values, and `checkPublication` makes the checks that follow (a clean checkout on the same
branch, a free branch, and a target that is still where it was prepared, or already at the result).
The order is the real one, so a conflict is reported before a moved target. The target's current
commit counts earlier previews of the same rehearsal. `checkMergeTarget` belongs to preparing a
merge, so it does not run again. A computed preview uses the quarantine as before; a recorded result
needs none, because its commit is already in the repository. The event and the report mark such a
merge with `baseSource: 'recorded'`, as an isolation with a recorded base already is.

## Amendment: untracked files in the way of a checkout merge (#759, 2026-12-24)

Since #759 the shared target check reads `status --untracked-files=no` (ADR 0022), and Git alone
decides in the real fast-forward whether an untracked file is in the way. A preview that stopped
there would pass where the real merge fails, which #312 ruled out. So a preview into a `checkout`
target, a recorded preparation included, lists the paths that the merge adds
(`diff-tree --diff-filter=A` from the target's previewed tip) and asks Git which of those that the
checkout already holds are untracked (`ls-files --others`, ignored files included). A file inside a
nested repository counts as untracked, because Git does not list it. Any of them fails the preview
with the real refusal's reason and target. The message is the preview's own, because Git's comes
only from the command that the preview must not run.

The read-only driver gains exactly these two forms and the changed `status` form, and the
quarantined driver gains `diff-tree`, since the previewed commit exists only there.

## Amendment: exec error rules and stale agent rules (#307)

An exec rule may carry `error` instead of `json` or `stdout`, with an optional `kind` (the same
`ErrorKind` values agent rules accept; `kind` requires `error`, and `stderr` and `code` are refused
beside it). The command rejects immediately with an `ExecError`, from `FixtureExecRules.answer`, so
`--harness fixture` and `--dry-run` behave identically and `retry.on`, `onError: 'return'` and
`try/catch` see what the real runner gives. Matching filters, first-match order and occurrence
counting are shared with result rules. Choices:

- The default `kind` is `process`, not `unknown` as for agent error rules, because the real runner
  maps every failure it cannot classify to `process` and never surfaces `unknown` from `ctx.exec`.
- The message is the rule's text verbatim, with no `Step <id>: ` prefix, because real command
  failure messages carry none; a later export can then round-trip messages.
- The error has no process result: diagnostics have a null code and signal, empty tails,
  `truncated: false` and duration 0, which is what a real spawn failure records. A real timeout also
  carries a signal and partial output, so the rule is lossy for a workflow that inspects them.
- Nothing waits: a simulated timeout rejects at once. `cancelled` is accepted for parity with agent
  rules and fails the step as cancelled.
- Export was unchanged and wrote no rule for a spawn failure or timeout. #507 (below) added those
  rules, with optional diagnostics fields.

In the rehearsal `commands` list a matched error rule has output source `fixture`, its index, and
its message in `error`.

The report also lists agent rules that matched no call as `staleCallFixtures`, with a warning, as
`staleExecFixtures` does for exec rules. Entries are `{ harness, index }` with the index in the
rule's own file (`harness` is the name of a `--harness NAME=fixture:FILE` file, or null for the
global file), not the combined index that `calls[].fixtureIndex` uses, because a combined index
means nothing to the author of named files. Rules for steps replayed from a checkpoint are always
stale. Tracking was rehearsal-only until the
[#508 amendment](#amendment-unused-rules-of-a-real-run-508).

## Amendment: a call selector for inner commands (#318)

`occurrence` counts distinct step IDs, and a command a callback or observer runs through
`context.exec` carries its parent's ID, so every command of one parent, and every check of a poll,
shared one occurrence. Identical commands, such as a poll's repeated `gh pr checks`, could not get
different answers.

Exec rules gain an optional positive-integer `call`: the nth command of one parent. Choices:

- A new filter, not a redefinition of `occurrence`. Occurrence keeps choosing the parent, so no
  existing fixture changes meaning and the two compose (the second parent's first command).
- Counted per rule, like occurrence: every rule whose step, argv and digest filters hold counts the
  command, whichever rule wins, so a rule's call never depends on earlier rules, and with
  `argvPrefix` it counts only the matching commands.
- Counted per parent ID and attempt. A retry reruns the callback from the start, so its first
  command is call 1 again, and `attempt` gives the retry its own answers. A poll observation always
  runs as attempt 1, so a wait's count keeps growing across its checks.
- A `ctx.exec` effect (a request that is not `nested`) runs one command per attempt, so its call is
  always 1: no counter is kept, `call: 1` matches it and `call: 2` never does.
- Counters live in the process, as occurrence's do. Replayed steps never count, concurrent commands
  count in arrival order, an observer's `live: true` command that bypasses the rules under
  `--dry-run` is not counted, and a poll that suspends and resumes in a new process starts again at
  call 1; `--wait-mode block` rehearses several checks in one process. (Superseded by the
  [#323 amendment](#amendment-rehearsed-repeated-poll-checks-323): under rehearsal, one process now
  makes up to five checks of a poll in either wait mode.) A durable selector, for example one
  derived from the poll's recorded `previous.checks`, is possible future work.

The stale-rule warning names `call`. Agent rules, the rehearsal `commands` entries and
`workflow fixtures` export are unchanged.

## Amendment: exported inner commands (#317)

Commands a step callback or poll observer ran through `context.exec` left no record, so
`workflow fixtures` could not export them and a `"commands": "fixture"` replay of such a run needed
hand-written rules. The runtime now records them on the parent's step record (`innerCommands`,
schema revision 15) and export turns them into exec rules. Choices:

- Record the raw process result (code, signal, stdout, stderr, truncated) the runner gave, not the
  value the callback received. A replayed rule pushes it back through the same `okExitCodes` and
  `exec.json` schema checks, so successes, exit-code failures and schema failures, whether thrown,
  caught or returned with `onError: 'return'`, replay identically without separate failure-export
  logic. A runner rejection (spawn failure, timeout, cancellation) is recorded as `{kind, message}`
  and exports no rule, like a top-level one; a result with a signal, no exit code or truncated
  output exports none either, since a rule can carry no signal and a truncated `exec.json` result
  would replay as a schema error instead of `output-limit`. (Superseded in part by the
  [#507](#amendment-exported-command-failures-507) and
  [#865](#amendment-truncated-results-in-exec-rules-865) amendments: most rejections now export an
  error rule, and a result with truncated output a result rule with `truncated: true`.)
- Store only `envSha256` and `inputSha256`, the digests the rules filter on; environment values and
  stdin are never stored.
- A step's record is replaced when an attempt's callback settles (after its inner commands are
  drained) and removed when the attempt ran none; a wait's only for the observation whose
  `done: true` result completes the wait, right before the completion save (a discarded, abandoned,
  timed-out, drained or closed observation never writes it, even when it resolves later). It rides
  on the save that already records the attempt's outcome or the wait's completion: no new save
  point, and no identity, fingerprint, replay, resume or fork-reuse input reads it, so checkpointing
  and at-least-once behavior are unchanged.
- Slots are reserved in the order commands reach the process runner, the order exec rules count
  calls in.
- Bound the record per parent attempt to 256 commands and 1 MiB of stdout plus stderr, keeping a
  contiguous prefix and counting the rest as `omitted`; export emits rules for the prefix, each
  pinned with `call` when the record is incomplete, so a replay fails at the first omitted command
  rather than answering it wrongly, even when it repeats a retained command. Without a bound a
  looping callback would grow a record that every save rewrites.
- (#524) Bound the output over a whole run as well, to 16 MiB, since a map of many such steps grew
  the record by up to 1 MiB for each. Later parents then record their commands as `omitted`. The sum
  is taken from the saved steps at each commit, so it also holds for resumes, retries and the steps
  a fork copies. The bound is a constant, and recording has no off switch: nobody has asked for one,
  and a policy field is hard to take back.
- A poll exports only its terminal observation, and only when a poll completed the wait. Its first
  replayed check then gets the terminal answers and completes, which also works under `--dry-run`
  (one observation, #323), under suspend mode across processes (where call counters restart) and
  under `--wait-mode block`, without real-time intervals. (Superseded in part by the
  [#323 amendment](#amendment-rehearsed-repeated-poll-checks-323): a dry run may now make up to five
  checks. The exported terminal answers still complete the poll on its first check.) Intermediate
  checks have no durable effect the body can see. An observer whose terminal argv depends on
  `previous` can issue a different command on its first replayed check; it fails as unmatched and
  needs a hand-written rule.
- A rule's `step` is the parent's ID with the full argv and the digests. `call` is added only when
  another recorded command of the parent meets the same filters (the shared `filtersMatch`
  predicate: argv prefix, a shell rule matching any command, equal digests), and is then 1 plus the
  number of earlier ones. Since every rule counts every command (#318), each recorded command
  matches exactly its own rule whatever the order; a unique rule stays robust to repeated checks and
  to counters that restart in a new process. No rule pins an attempt: the final attempt's answers
  replay on attempt 1, as with top-level exec and agent rules.
- Inner rules sit at the parent's `seq` among top-level exec rules. A parent with any recorded inner
  command (a step that completed, settled a failure or failed in a completed run, or a
  poll-completed wait) sets `"commands": "fixture"`, even when none of its commands produced a rule.

An observer's `live: true` command is recorded and exported like any other: under `--dry-run` it
stays real and uncounted, so its rule shows as stale, but a non-dry fixture replay needs it. If it
shared filters with another exported command of the same observation, the uncounted live command
would shift that command's call number under `--dry-run`; this is unlikely and left as is.

## Amendment: rehearsed repeated poll checks (#323)

Rehearsal skips timers, and `skipTimers` made `shouldSuspend` true for any pending wait. A dry run
therefore suspended at a poll's first nonterminal check, and whether the pump managed a second check
before quiescence was a race: a poll whose `done` turned terminal on its second check completed in
some runs and suspended in others. Choices:

- Under rehearsal, keep checking a poll inside the scan that made its first check, until a check is
  terminal or the poll reaches five checks. The whole loop holds the scan's activity span, so
  quiescence cannot resolve between checks; `shouldSuspend` keeps its rehearsal rule, and the race
  is gone rather than narrowed.
- Advance a virtual clock instead of sleeping. Each rehearsed check takes the time a live pump would
  wake at, the next check or the deadline when that comes first, and that time drives the outcome's
  `at`, the deadline test, `nextCheckAt` and an `onError` retry. A deadline that falls within the
  checks resolves by deadline after the checks a live run would make. Step timestamps and
  `lastError.at` keep real time, and `observeTimeoutMs` stays real because the observer really runs.
- Bound the checks at a fixed five per wait, counted in this process only (not `progress.checks`),
  so a resumed preview of a run that already polled gets five more. A poll still waiting at the
  limit is never observed again: it counts as parked for the operation drain, wakes no pump, and
  makes `shouldSuspend` true even in block mode, which would otherwise wait forever. The rehearsal
  then suspends with its usual note. A flag to configure the limit is not offered; exec rules with
  `call` can make the poll terminal within five checks.
- Report the limit through an optional `RunOptions.rehearsal.onPollLimit({ waitId, checks })` hook,
  once per wait, as `onWorktree` reports synthesized worktree effects, rather than deriving it from
  the record afterwards; the CLI's dry run turns it into a per-wait warning. Embedded rehearsals get
  the same signal.

Everything is gated on rehearsal, so live poll scheduling, the pump and `shouldSuspend` outside
rehearsal are unchanged. Signals keep their precedence on each check (under rehearsal the inbox is
empty), `--stub-steps` still completes a poll on its first check, and each check still records one
`commands` entry per command it runs. A poll that never turns terminal now makes five observations
in a dry run, so a local observer's read-only work runs five times.

## Amendment: built-in helper refinements and one grouped warning (#348)

A dry run warned once per step whose schema carried a custom refinement. Every `quiet-choir/github`
read and write schema enforces complete-or-throw with `superRefine`, so a snapshot run buried the
warnings that matter under about five of them. Those refinements are integrity checks on real `gh`
output, and a synthesized response reports no next page and so satisfies them; the rehearsal author
has no contract to meet.

Built-in helpers now mark their schemas with the internal registry key
`Symbol.for('quiet-choir.helper-refinements')` (`workflow/runtime/helper-refinements.ts`) at the
exec boundary: `read`, `observeRead` and the write commands. The marker is a non-enumerable symbol
property on the schema instance, so it never reaches the JSON Schema, a step's identity or a
fingerprint, and a registry symbol works across module instances like the error-brand and
poll-identity registries. The refinement walk skips a marked schema's subtree, so a refinement an
author adds around or beside a marked schema still warns. The key is not public, and the decision
helper's probability-sum refinement stays unmarked because a synthesized value fails it.

The remaining refinement warnings are one line listing the step IDs in first-seen order, capped at
ten followed by a count, so a refined schema in a fan-out cannot produce an unbounded line. The line
is built when the report is produced, so the report's warnings order places it after the others.

## Amendment: exported command failures (#507)

Export wrote no rule for a command that could not start, timed out, was killed or printed too much,
so a replay of such a run failed at that step. It now writes an exec error rule whenever a result
rule cannot reproduce the failure. Choices:

- An error rule takes an optional `diagnostics` object: `code`, `signal`, `stdout`, `stderr`,
  `truncated`, `started` and `parsed`. It gives output as text, not as heads and tails, and the
  `ExecError` bounds it like real output. A rule therefore cannot hold a head and a tail that no
  command could produce. `durationMs` is left out, because it differs between runs.
- A field that says what a rule without it replays is left out, so export, replay and export again
  give the same file. A missing `started` replays as unknown, never as a guess.
- A failure that had a result rule keeps exactly that rule. The `exec.json` failures that had none,
  because their output may have been cut or their `parsed` is too large, get an error rule.
- An absorbed `ConfigurationError` gets no rule. A rule would replay it as an ordinary failure,
  which can settle or be retried; the unmatched command is fatal, as the original was.
- An inner command's error exports its kind, message and `started`, which is all its record holds.
  Kind `unknown` gets no rule, since the record cannot tell a `ConfigurationError` from an ordinary
  error, and neither does `cancelled`. An inner result with a signal still gets none, and one with
  truncated output got none until the
  [#865 amendment](#amendment-truncated-results-in-exec-rules-865).

## Amendment: virtual time for the GitHub waits (#673)

The checks of a rehearsed poll run back to back on a virtual clock, but the observers of
`quiet-choir/github` measured their windows with `Date.now()`. A rehearsed CodeQL settle or
`graceMs` therefore never passed, and the wait suspended. The runtime now puts the offset of the
check's virtual clock on the observer's context under the internal registry key
`Symbol.for('quiet-choir.poll-clock')` (`workflow/runtime/poll-clock.ts`), and the waits add it to
the wall clock. Choices:

- The key is internal, like the poll-identity key. A public `PollContext.now` would be a new clock
  for every observer, which ADR 0045 declined.
- It holds an offset, not a time. An embedder's `RunOptions.clock` may be far from the wall clock
  that the waits store in their notes.
- It is set only when the offset is not zero, so no live check carries it.
- An author's own observer still sees real time from `Date.now()`.

## Amendment: unused rules of a real run (#508)

A run under `--harness fixture` without `--dry-run` ignored rules that matched nothing. An unused
exec rule then let the real command run. `FixtureHarness` and `FixtureExecRules` now count the rules
they use, a dry run reads the same counts, and a real run returns them as warnings. Choices:

- The warnings are part of the invocation's result, like a failed lock release. They are not saved,
  because a later resume uses other rules.
- Only a run that completes in this invocation reports them. A failed or suspended run has not
  reached all its rules yet.
- Counts stay per process. After a resume, the rules that an earlier process used are reported as
  unused, and the warning says so.
- There is one warning per kind of rule, naming at most ten rules, because a compact result shows a
  limited number of warnings.

## Amendment: an op filter for exec rules (#675)

One check of a GitHub wait runs several reads at once, so `call` cannot tell them apart and a rule
had to repeat each read's whole GraphQL query. The bundled packages' fixtures held 72 such queries,
and a changed query broke every rule that spelled it. Exec rules gain an optional `op`. Choices:

- It matches the `op` in the command's `meta`, which the GitHub reads already recorded, exactly and
  without a glob. `ProcessRunRequest` carries `meta`, and `context.exec` and a command poll's
  `commandOptions` accept it. It stays out of identity, so a wait that gains a label resumes.
- It is a filter like `argvPrefix`, so `occurrence` and `call` count only the commands that meet it.
- Exported fixture builders were the alternative. They would make each query part of the public API
  and would not help a fixture file, which is plain JSON.
- `innerCommands` does not record the label, and export still writes the full argv. A record needs
  no new field, and an exported rule still notices a changed command.
- The commands of a GitHub write have no `op`. One step runs them in order, so `argvPrefix` and
  `call` are enough.

## Amendment: truncated results in exec rules (#865)

A plain command whose output was cut completes with `truncated: true`, but its exported rule could
not say so. The replay reported `false`, and a body that branches on it took the other path. A
result rule (`json` or `stdout`) gains an optional `truncated`, default false. (Since
[#764](0021-durable-commands-and-files.md#amendment-the-ends-of-a-cut-stream-stay-apart-764), a
stream in a rule can be the excerpt of a cut one, and `truncated` is then true by default.) Choices:

- Export writes it only when it is true, so rules for complete output stay as they were.
- It covers a completed plain command, a plain command that failed on its exit code, and an inner
  command, which now gets a rule.
- The replay goes through the usual checks, so a truncated result still fails `exec.json` and
  `overflow: 'fail'` with kind `output-limit`.
- An `exec.json` exit failure with a truncated capture keeps its error rule from #507.

## Amendment: commands and local steps with a fresh checkout (#772, 2026-12-24)

`ctx.exec` and `ctx.step` now take the fresh checkouts of agent calls (ADR 0022), and a dry run
plans them in the same placeholder directory, with the same checks of the base and the repository.

- A command of the CLI's dry run needs nothing new, because the synthesizing `execRunner` answers it
  and it never starts. Its report entry names the placeholder as its `cwd`. An embedder who passes
  `rehearsal` without an `execRunner` runs plain commands for real. There, a command with a
  `worktree` fails as a `ConfigurationError` that names `execRunner`. It would otherwise start in a
  missing directory, which looks like a failed test, or change the checkout of a real handle that a
  resume replayed.
- A local step's callback does run in a rehearsal, and there it would fail, or create files at the
  placeholder path. So a step with a `worktree` must be stubbed. Without a stub it fails as a
  `ConfigurationError`, whose message names `--stub-steps`, before the callback runs. Skipping the
  callback without being asked was the alternative. It would break the rule that local callbacks run
  for real, and the user would not see it.

## Amendment: placeholder handles for `ctx.worktree` (#681, 2026-12-24)

A dry run still refused `ctx.worktree` and every effect on a handle, so a workflow with a shared
checkout could not be rehearsed past its first step. It now synthesizes them too:

- `ctx.worktree` makes the ledger's checks, resolves its base with the read-only driver and returns
  a placeholder handle. Its directory follows the real cache layout and is never created.
- The tree of a handle never changes in a rehearsal. An effect on a placeholder reports the empty
  change, and a merge of the handle is the no-op merge. An effect on a real handle, which a dry-run
  resume replays, reports the handle's latest recorded snapshot, exactly as a real effect that
  changes nothing does. The files in that receipt come from the recorded step that made the
  snapshot, so no new Git command is allowed.
- A handle counts as this rehearsal's own when a `ctx.worktree` step of the temporary checkpoint
  recorded it. Any other handle fails with the ownership error of a real run.
- A local step on a handle must be stubbed, like one with a fresh checkout (#772 above).

A real temporary clone was the alternative. It would run local steps and capture their changes, but
it is slower, needs its own cleanup, and would be the first rehearsal that creates a checkout. The
cost of a placeholder is that a workflow that publishes only a captured change takes the path
without one. The guides point to a fixture harness in a temporary repository for that.

With this, a dry run synthesizes every worktree effect. So the replay decision no longer has a
`rehearsal-git` refusal, or the `rehearsalSynthesized` fact that exempted some effects from it. The
driver of `RunWorktrees` still refuses every Git command under rehearsal, as a guard against a
future effect that nobody synthesizes.

## Amendment: body commands declared live (#793)

Date: 2026-12-24.

A dry run answered every `ctx.exec` with empty stdout. A workflow that starts with
`git rev-parse HEAD` failed its rehearsal at the first parse, and one that fans out over a Git
listing rehearsed no items, so the dry run could not show the plan. A poll observer and a command
poll could keep a read real with `live: true`; the body could not.

This record said that `ctx.exec` never spawns under a dry run. It now does for a command whose
author declares `live: true`. Choices:

- **The author declares it, as for a poll.** The runtime does not check that the command only reads.
  A list of allowed Git subcommands would not be a guarantee: `git diff --output` writes a file and
  `git grep -O` starts a program. It would be a second policy to maintain. A dry run already runs
  local callbacks, file effects and live polls for real, so no real guarantee is lost.
- **Never by default, and one command at a time.** There is no flag that makes every command live.
- **It always runs for real, as an observer's does.** An exec rule that matches does not answer it
  and does not count it, so replaying exported fixtures under `--dry-run` reports that rule as
  stale. Without `--dry-run`, rules answer it like any other command.
- **It is not identity, policy or a record field.** It chooses only the runner of a rehearsal, so
  adding it to a saved step changes nothing.
- **A step callback still refuses it.** `--stub-steps` replaces a callback, and its commands would
  not run then. Read in the body and pass the value as `input`. (Superseded by the
  [#929 amendment](#amendment-live-commands-in-a-step-callback-929).)
- **The preflight of an accepted code change stays process-free.** It has no real process runner.

The request of a live command carries `live: true`, and the CLI's runner lists a command by that
mark, not by whether it came from `context.exec`. An effect on a `ctx.worktree` handle is still
refused in a dry run, live or not, because there is no checkout.

## Amendment: live commands in a step callback (#929)

Date: 2026-12-24.

`std.exec.assertClean` is a local step whose callback runs `git status` through `context.exec`
([ADR 0022](0022-runtime-owned-worktree-isolation.md#amendment-untracked-files-in-the-target-checkout-759-2026-12-24)).
A dry run gave that command empty output, so the check passed on a changed checkout and only the
real run stopped. That is the kind of rehearsal this record rules out.

- **A step callback's command may be declared live,** like an observer's. The callback itself runs
  for real in a dry run and can spawn any process, so refusing this protected nothing. With
  `--stub-steps` the callback does not run, and then none of its commands do, live or not.
- **A step with a `worktree` refuses it,** as `ctx.exec` does, because a dry run has no checkout for
  the command. It is refused in a real run too, so that the two agree.
- **`assertClean` is live by default,** the one helper that is. Its command is fixed and takes no
  optional lock, and an empty answer is never the right one. It runs with rename detection off: that
  reads the contents of renamed files, and in a partial clone, or in a submodule that is one, Git
  would fetch and store the missing ones. An exec fixture does not answer it in a dry run, as for
  every live command. `live: false` or `--stub-steps` is the way to rehearse from a changed
  checkout. With a `worktree` it is not live.
- **A live command is the exception to "a dry run creates no repository objects".** That rule holds
  for the Git commands of the runtime, which go through its own drivers. A live command goes to the
  real runner, and its author answers for what it writes or fetches.

## Amendment: outputs of local steps in the fixture file (#917)

Date: 2026-12-24.

A stub's output came only from its schema. A schema with a pattern has no sample, so such a step
could not be stubbed, and since #772 and #681 a step with a `worktree` has to be. The error of the
sampler advised a fixture output, which existed for agent calls, commands and decisions but not for
a local step.

- **`steps` maps an exact step or wait ID to `{ output }`,** like `decisions`, and belongs to the
  global file. The step's schema validates the output, and an unused entry is reported.
- **An entry stubs its step.** Asking for a `--stub-steps` pattern as well would only add a way to
  get it wrong. The entry wins over a pattern, because it says more.
- **It needs `--dry-run`, as `--stub-steps` does.** Decisions are also answered under
  `--harness fixture`, because no real answer is wanted there. The callback of a local step is what
  such a run exists to exercise. A stub would leave a saved result of an effect that never ran, so
  the file is refused before the run starts. Ignoring the entries was not an option either: the
  effect that the author meant to stub would happen.
- **No export.** `workflow fixtures` skips local steps as before. Their callbacks run in a
  rehearsal, and an exported output would stop that without anyone asking for it.
- **The sampler's error names the section that can hold the output.** The caller says which one it
  is. A caller without a fixture file, such as an embedder's harness, gets no advice to write one.

A sample value on `std.types.Sha256` was the alternative. It would change the JSON Schema, which is
part of step identity, and would help only that one type.
