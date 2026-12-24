# merge-down.quiet-choir

A quiet-choir [package](../../docs/packages.md) with one workflow, `merge-down-pr`, that lands
**one** pull request the way a careful maintainer would. It is the first dog-food port of a native
Claude Code workflow script ([#589](https://github.com/plx/quiet-choir/issues/589)): it replaces
[`.claude/workflows/merge-down-pr.js`](https://github.com/plx/quiet-choir/blob/657334c8b994ba6c0166347c4e61cefef4a54a50/.claude/workflows/merge-down-pr.js)
and its helper CLI
[`merge-down.mjs`](https://github.com/plx/quiet-choir/blob/657334c8b994ba6c0166347c4e61cefef4a54a50/.claude/workflows/merge-down-pr/merge-down.mjs),
whose
[README](https://github.com/plx/quiet-choir/blob/657334c8b994ba6c0166347c4e61cefef4a54a50/.claude/workflows/merge-down-pr/README.md)
documents the behavior this port keeps. The native script was removed in
[#693](https://github.com/plx/quiet-choir/issues/693); these links point at its last version on main
(commit 657334c).

It rebases the PR onto the default branch in a dedicated worktree, reviews it against its issue
(with a local Codex review), triages its review threads, fixes what is in scope, files follow-ups
for what is not, gates on CI and the reviewers, merges at the gated head (a squash unless
`mergeMethod` says otherwise), and records what happened on the issue.

```
merge-down.quiet-choir/
  package.ts               definePackage: name merge-down, entry merge-down-pr
  workflows/merge-down-pr.ts   control flow only
  contracts.ts             input, agent result schemas, the ledger record
  roster.ts                the tier map as a roster
  prompts.ts, prompts/     every prompt as a markdown template; _fragments/ for shared text
  lib/policy.ts            pure decision rules (unit-tested in test/merge-down-package.test.ts)
  lib/prepare.ts           GitHub reads and the state files
  lib/git.ts, checks.ts, codex.ts   git, check-suite and local-review mechanics as durable steps
  lib/checklist.ts, epic.ts         epic checklist edits, pure and as durable steps
  lib/teams.ts             FixTeam and ResolveTeam slots
  tsconfig.json            maps quiet-choir, quiet-choir/github and quiet-choir/std to src/
```

The package imports only `quiet-choir`, `quiet-choir/github` and `quiet-choir/std`. Its
`tsconfig.json` maps those specifiers to `../../src` with `paths`, so lint and typecheck work before
a build (CI lints first). The CLI type-checks and loads the package with that tsconfig; a copy of
the package outside this repository would drop the mapping and resolve the installed `quiet-choir`.

## Land a PR with the package

From a checkout of this repository (the run's working directory is the repository the PR belongs
to):

```sh
npm ci && npm run build
node bin/run.js configuration doctor
node bin/run.js workflow validate packages/merge-down.quiet-choir --json
node bin/run.js workflow execute packages/merge-down.quiet-choir \
  --run-id merge-down-pr-<PR> --wait-mode block \
  --input '{"pr":<PR>,"repo":"plx/quiet-choir","parentEpic":576}'
```

- Add `standingNotes` (an array of strings) or `followupEpic` to the input as a stack walk needs.
  The first follow-up creates the follow-up epic; pass the result's `followupEpic` to later runs.
- `--wait-mode block` keeps the CI and review waits in the process. Without it a long wait suspends
  the run, and `node bin/run.js workflow resume merge-down-pr-<PR>` (or `workflow tick`) continues
  it. Tick starts nothing new after its `--timeout` (default 9 minutes), but it lets a running
  session finish, so one tick can take up to 2 hours. It stops the check suite, which runs in a step
  callback, and starts it again: give tick a `--timeout` longer than the suite. An agent that would
  run tick in its shell should use
  `node bin/run.js workflow start --resume --run-id merge-down-pr-<PR>`, which returns at once and
  has no such limit.
- After an interruption, `node bin/run.js workflow resume merge-down-pr-<PR>` restarts the body and
  reuses every completed effect: reads, agent calls, the check suite, pushes and writes.
- When an agent call fails because the usage window is used up (`rate-limit`), the provider is
  `overloaded`, the connection is lost (`network`) or the login has expired (`authentication`), the
  run fails there instead of ending `blocked` or going on without the agent. Wait for the window or
  the network, or sign in again, then resume it with the same command. Any other failure of an agent
  still selects the documented fallback: after a failed local Codex review the run goes on without
  it, and notes that. The local Codex review is an agent call too, so a used-up Codex window stops
  the run, and the resume reviews the head again.
- Read the ledger record with `node bin/run.js workflow inspect merge-down-pr-<PR> --json` (the
  run's `output`).
- A zero-publish rehearsal of a real PR: the same command with `"until":"review"` in the input and a
  different run ID. It reads GitHub and runs the reviewer and the local check suite and Codex
  review, but pushes, comments, files and merges nothing.
- A PR that closes several issues lands (#736): the first closing reference is the primary issue
  (its disposition, summary and closing keyword work as for a one-issue PR), every other issue of
  this repository is written into `issue.md` for the review, and land confirms each one closed,
  closing it with the merge note when GitHub did not. The ledger lists them in `alsoClosed`. An
  issue whose closing reference was dropped from the PR during the run is left as it is. The review
  gives one disposition for all of them, so `keep-open` blocks such a PR at `review`: drop the
  closing references of the issues that should stay open and start a new run. An issue in another
  repository is named in the ledger's notes but not reviewed, and only GitHub closes it.
- A PR in a GitHub-native stack (#747) lands through GitHub's asynchronous merge endpoint, which is
  the only one that merges stacks: when the synchronous `PUT` answers its 403, the land step
  requests a direct merge pinned to the gated head with `mergeMethod`, polls it for up to ten
  minutes and confirms the merge as usual. Such a merge takes the open PRs below it along, so only
  the lowest open PR of a stack lands: it is the only one that targets the default branch, which the
  land step's base guard requires. Land a stack bottom-up.
- Only same-repository PRs land: the gate pushes to `origin`, so a PR whose head is in a fork (or a
  deleted one) is `blocked` at `prepare` before the sync touches the worktree, and a sync that finds
  `origin/<head branch>` at another head than Prepare read blocks at `rebase`.
- A `blocked`, `stopped` or `deferred` run is complete. Once the cause is handled, start a new run
  (a new `--run-id`): every step re-reads GitHub and git state, as the native script's re-runs do.

The worktree and state live under `<main checkout>-merge-down-package/` by default (`root` overrides
it): `worktree/` and `state/pr-N/`. The local branch is `merge-down/package/pr-N`. Both differ from
the native script's (`-merge-down/`, `merge-down/pr-N`), so a package run never collided with the
native script while both existed. The fork-point refs (`refs/merge-down/fork-point/<pr>`) are
deliberately shared, so a stack recorded by either tool is honored by both.

The worktree shares all its refs with the checkout the run was launched from. A `git fetch` that you
or an editor runs there can hold a ref lock, or change a ref, at the moment the run fetches, so a
fetch that fails on that is repeated up to three times within a few seconds. A lock file that stays
(left by a crashed git) fails the run with git's own message.

A push that GitHub answers with a server error (`fatal error in commit_refs_rules`, a 5xx), or whose
connection breaks, is repeated up to three times, after 1, 10 and 30 seconds. The remote head is
read before each repeat: the push goes out again only while that head is still the leased one. A
refused push (a moved branch, a protected branch, a repository rule) blocks at `publish` at once, as
does an error the package does not recognize.

One root serves one unfinished run at a time: every run checks out its own PR's branch in the same
`worktree/`. A run resumed after another PR's run used the root finds that branch checked out, and
blocks (`worktree belongs to another run`) instead of working there: each agent that edits the
worktree (the conflict resolver, the implementer, its retry and the repair), each check suite, and
the push first check that the worktree is on `merge-down/package/pr-N` (or rebasing it), and the
push also checks that the head it publishes descends from the head this run synced. An agent's check
is a probe step that never completes, so it is never replayed: a resume that runs an unfinished
agent again reads the branch again first. Once the agent has returned, a marker in
`state/pr-N/agents/<run id>/` lets the probe pass, so a resume that only replays the agent's outcome
(after the run's own cleanup detached the worktree, for example) does not block. Each probe shows as
a failed step attempt (`<agent step>-owner`) in the run record. Restart a blocked run with a new
`--run-id`, or give runs that must interleave distinct `root`s.

## How it works

| Stage   | Who (model / effort)                                                                  | What                                                                                                                                                                                                                                                                            |
| ------- | ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Prepare | no agent                                                                              | GitHub reads (PR, issue, parent, children, stack, threads, alerts) into `state/pr-N/`; the `sync` step checks out the PR and rebases it, recording fork points first.                                                                                                           |
| Rebase  | `Surgeon` opus / high (`Mechanic` sonnet / high for Dependabot)                       | Only on conflicts, through the `ResolveTeam.resolver` slot; the `snapshot` step then verifies that no rebase is in progress and that the PR's commits survived.                                                                                                                 |
| Review  | `Reviewer` opus / medium → `Judge` opus / xhigh                                       | In parallel: the `check-0` suite, the change review (or the dependency review, by `Reviewer` for a major bump, else `Mechanic`) and the first local Codex review, triaged by `Reviewer`. Escalation on the native reasons.                                                      |
| Fix     | `FixTeam.mechanic` sonnet / high or `.surgeon` opus / high ∥ `Scribe` sonnet / medium | The slot by complexity; the workflow verifies the reported commits and runs the suite at the new head, with one surgeon repair on failure. The scribe drafts follow-ups and the workflow files them.                                                                            |
| Gate    | no agent (`Reviewer` triages new threads)                                             | Retarget stacked PRs, push with lease, confirm GitHub sees the head, fix the closing keyword, reply to and resolve threads, dismiss settled alerts; then CI ∥ reviewers ∥ a local Codex review of the head; loop on findings or red CI.                                         |
| Land    | no agent                                                                              | CI re-read at landing (a fresh wait on the gated head); the `land/merge` step rereads the guards (open, head, base, CI, unanswered threads, open alerts) and merges at the gated SHA with `mergeMethod`; the issue closed or reopened, children read, the local branch deleted. |
| Report  | `Scribe` sonnet / medium                                                              | Drafts the issue summary and headline; the workflow posts the comment.                                                                                                                                                                                                          |

A fixer that ends without a report gets one more session. Its prompt says how the first one failed,
such as the rule that the report broke, and to keep what the first one committed. A fixer that used
up its turns or its budget is not repeated, because the second session would have the same limit:
the run ends `blocked`, and the reason names the limit.

Every mechanical step is a durable effect that costs no model call. There is no Clerk or Copyist and
no verified relay: no nonces, FNV hashes or saved `last/` outputs. GitHub reads, waits and writes go
through `quiet-choir/github`; git and the check suite run as versioned `ctx.step` callbacks
(`lib/git.ts`, `lib/checks.ts`) that read before they write, so a step retried after a crash finds
the state the last attempt left (a push that already happened is skipped, fork points are never
overwritten, leftovers of a crashed rebase are reset). Agents never write to GitHub.

The land guards and the merge are one step, `land/merge`: [`pr.merge`](../../docs/github.md#merging)
with `base` and `guards`. A resume reuses completed reads, so guards read in steps of their own
would be stale when a failed merge is retried. Every attempt, a retry's (up to three) or a resumed
run's, reads the PR's state, head and base, its CI rollup (which must be the gated head's; pending
or failed checks, or a missing required check, block), the unresolved threads whose last comment is
not the viewer's and the open code-scanning alerts, and only then merges the gated head (never
auto-merge or a merge queue). A PR already merged at that head is reported merged. A guard that
fails, or a merge GitHub refuses, is `blocked` at `land`. Any other answer (a 403, a 502) fails the
run, and a resume tries again. A PR that someone merged at another head fails the run too, and there
is nothing left to resume.

The check suite runs inside the workflow (input `checkCommand`, default `npm run check`, with
`npm ci` when package.json or the lockfile changed) as one step with a 45-minute deadline. Its
output goes to `state/pr-N/<label>.log`; the step returns a small verdict pinned to its head. Fixers
run focused checks only; no head is published without a passing suite at that exact head. The suite
certifies a clean HEAD only: a worktree with uncommitted or untracked changes (a fixer's unfinished
edit, or one an interrupted attempt left) fails as `dirty worktree` without running the suite, with
the changes listed in the log and excerpt so the repair commits or discards them (an editing agent
may delete an untracked file with `git clean -f -- <path>`), and a HEAD that moves while the suite
runs fails as `HEAD moved`.

The local Codex review is Codex's own reviewer as an agent step, `ctx.codex.review` (ADR 0072), on
what the head adds to `origin/<default>`. It runs in a checkout of its own at the reviewed SHA, with
a 54-minute deadline and in a read-only sandbox, so it runs no tests and installs no dependencies;
the check suite runs beside it. `workflow inspect` shows its model, limits and tokens. Its step ID
holds the round, SHA, model and effort, so a resume reuses a finished review.

`Reviewer` triages the findings by number, F1 to Fn, and has to return a decision for each number.
It is asked once more for the numbers it left out; when some are still missing, the run blocks. A
review that cannot be read, or that is not complete and lists nothing, is a failed review and never
a clean one: `notes` says that the run went on without it, and after a failed first review the
gate's first round reviews the head again. An incomplete review with findings gates on them, and
`notes` says that it was not complete. A PR that changes nothing against `origin/<default>`, for
example because its commits are there already, has nothing to review: it is `blocked` at `rebase`
before any review starts. A dependency PR still gets its own review, which can close it.

A red CI run is judged by CI, not by the fixer. When the gate has nothing else to do, it first
re-runs the failed jobs once. Otherwise the failure goes to the fixer with the round's threads, and
one the fixer reports not fixed, or only partly (a flake in code the PR does not touch, for
example), does not stop the run: `notes` says so, and CI decides at the new head, or after that one
re-run when nothing changed. A head the fixer moved is reviewed by Codex like any other fix,
whatever the fixer reports, and an item left open is not counted as a fix. The run blocks at `gate`
when the failure survives the re-run and the fixer changes nothing, or after `maxCiRepairs` repairs.
A merge always needs green CI at the gated head (unless `ci` is `ignore`).

## Input

| Field                | Default                              | Meaning                                                                                                                                                                                                             |
| -------------------- | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pr`                 | required                             | The PR to land.                                                                                                                                                                                                     |
| `repo`               | the checkout's GitHub repository     | `OWNER/REPO`.                                                                                                                                                                                                       |
| `root`               | `<main checkout>-merge-down-package` | Directory for `worktree/` and `state/`.                                                                                                                                                                             |
| `until`              | `merge`                              | `prepare`, `review`, `fix` or `merge`. Anything before `merge` publishes nothing.                                                                                                                                   |
| `codex`              | `auto`                               | `auto`, `always` or `never`, as natively.                                                                                                                                                                           |
| `codexMode`          | `local`                              | `local` (Codex's own reviewer) or `github` (comment `@codex review` and wait for the Codex app).                                                                                                                    |
| `codexModel`         | `gpt-6-astra`                        | Model of the local review.                                                                                                                                                                                          |
| `codexEffort`        | Codex's default for the model        | Reasoning effort of the local review: `none`, `minimal`, `low`, `medium`, `high`, `xhigh` or `max`.                                                                                                                 |
| `maxCodexRounds`     | 3                                    | Base number of Codex re-reviews; past it only while the latest round found a valid major or blocker.                                                                                                                |
| `codexRoundsHardCap` | 5                                    | Upper bound on Codex re-reviews; the gate also stops after `codexRoundsHardCap + 3` rounds.                                                                                                                         |
| `maxCiRepairs`       | 2                                    | CI repair attempts.                                                                                                                                                                                                 |
| `followupEpic`       | none                                 | Epic that follow-ups attach to; created on first use.                                                                                                                                                               |
| `followupEpicTitle`  | `Epic: initial enhancements, wave 2` | Title of a new follow-up epic.                                                                                                                                                                                      |
| `parentEpic`         | none                                 | Epic the landed issues belong to.                                                                                                                                                                                   |
| `standingNotes`      | `[]`                                 | Decisions every reviewer, resolver and fixer applies without re-litigating.                                                                                                                                         |
| `checkCommand`       | `npm run check`                      | The local check suite.                                                                                                                                                                                              |
| `requiredChecks`     | `[]`                                 | CI check names that must register before a green rollup counts; one that never does blocks the gate.                                                                                                                |
| `mergeMethod`        | `squash`                             | `squash`, `merge` (a merge commit, keeping the PR's commits) or `rebase`.                                                                                                                                           |
| `ci`                 | `require`                            | `ignore` never reads GitHub CI: the gate and land skip the CI waits and the land guard's rollup check, and the ledger notes it. For a repository whose CI cannot run; the local suite and the reviewers still gate. |
| `toolchain`          | none (npm)                           | The agents' toolchain: `read` and `edit` shell rules and `guidance`; see [Toolchain](#toolchain).                                                                                                                   |

## Toolchain

The roster and prompts are written for this repository's npm toolchain: agents may run `npx tsc`,
`npx eslint`, `npx prettier`, `npx vitest`, `node --test` and `npm ci`/`npm install`, and are told
to format and check with them. For another repository pass `toolchain` (#735):

```json
{
  "read": ["Bash(swift package describe:*)"],
  "edit": ["Bash(swift build:*)", "Bash(swift test:*)", "Bash(just reformat:*)"],
  "guidance": "Format touched files with `just reformat`; run focused tests with `swift test --filter <Suite>`."
}
```

`read` rules go to every role and `edit` rules to the editing ones (`Mechanic`, `Surgeon`), in place
of the npm rules; the git, `gh`, `ls` and `wc` rules and the no-push rule stay. The roster declares
those, and the workflow adds the npm rules or the toolchain's to its roles for the run
([rules for one run](../../docs/roster.md#rules-for-one-run)). So `workflow validate` does not list
them, and `request.allowedTools` of each agent step does. `guidance` replaces the npm formatting,
focused-check and lockfile instructions, and the prompts list the commands actually allowed. Only
`Bash(<command>)` rules are listed: a bare `Bash` rule allows every command, so say so in
`guidance`. The roles keep their names, models, efforts and limits either way, so
`--profile Surgeon.maxTurns=…` works in a run with a toolchain too.

## Result

The ledger record keeps the native field names and shape (`MergeDownResult` in `contracts.ts`):
`status`, `pr`, `url`, `title`, `kind`, `issue`, `mergeCommit`, `rebase`, `review`, `threads`,
`codexReviewsRequested`, `codexMode`, `localReviews`, `codexFindings`, `rounds`, `ciRepairs`,
`followups`, `followupEpic`, `summaryCommentUrl`, `headline`, `notes` and `blocked`, plus
`children`, `dependency`, `fixes`, `fixNotes`, `triageNotes`, `deferredFindings`, `flakyChecks` and
`gate` when they apply. `gate` is `{ round, head, ci }` of a merged PR: the CI state read at the
merged head right before the merge (`success`, `no-checks` or `not-consulted`), which is also what
the issue summary says about CI. `agents.clerkRuns` is gone with the relay.

| Status     | When                                                                                                               |
| ---------- | ------------------------------------------------------------------------------------------------------------------ |
| `merged`   | Merged at the gated head with `mergeMethod`.                                                                       |
| `closed`   | A Dependabot PR closed after an `@dependabot ignore` comment.                                                      |
| `deferred` | A Dependabot PR that needs a real migration.                                                                       |
| `blocked`  | `blocked: { stage, reason }`; the PR is left open.                                                                 |
| `stopped`  | `until` stopped the run: `prepared`; `review`, `check`, `plannedWork`; `review`, `plannedReplies`; `plannedClose`. |
| `skipped`  | The PR is not open.                                                                                                |

The native `error` status, its answer to bad arguments, is the input schema's refusal here: an
invalid input fails before the run starts.

## Deviations from the native script

- **No relay.** Every `merge-down.mjs` subcommand is a durable step or a `quiet-choir/github` call;
  the clerk and copyist tiers are gone.
- **The workflow runs the suite.** Fixers report items and notes, not `checkPassed`; the workflow
  verifies their commits and runs the suite at the new head, and a failure gets one repair
  (mechanic, then surgeon) with the log path.
- **The scribe drafts, the workflow files.** Follow-ups are structured drafts filed with
  `issue.create` under the follow-up epic (or a comment on the duplicate); the report scribe returns
  the comment and the workflow posts it.
- **Dependency PRs** are the ones the Dependabot bot opened, whatever their head branch is called. A
  Dependabot PR that does not close itself within 90 s of its closing comment is closed with
  `pr.close`, and `notes` says so. One merged instead of closed meanwhile is `blocked` at `close`
  (its merge commit in `mergeCommit` when the wait saw it).
- **The follow-up epic** gets each new follow-up as a sub-issue (GitHub allows 100 per parent; past
  that the follow-up is filed without the link and only the checklist lists it), then one
  `- [ ] #N title` line each at the end of its checklist, as natively. A body that someone else
  keeps editing is left alone after five reads, and `notes` names the lines it lacks.
- **Closing links** are confirmed by a bounded poll; the native script's re-save of the body after a
  retarget is not repeated. A missing link is a note, and land closes the issue explicitly.
- **A retarget with nothing to push** leaves CI as it ran against the old base, since only the push
  restarts it; the ledger notes this, which explains a required check that never registers.
- **Stale heads.** After a push, a poll confirms that GitHub reports the new head before the closing
  keyword is edited and Codex is asked for a review: `pr.edit` refuses to write while it reads
  another head. The waits that follow get the head the push replaced as `previousHead`, so a late
  view of it does not end them. When GitHub still reports another head after that, the run blocks,
  and it reads the branch itself to say why. A branch at the pushed head means that GitHub never
  synced the PR: close and reopen the PR, then start a new run. The package does not do that itself,
  because it notifies people and starts workflows. A branch at any other head means that someone
  else pushed.
- **Codex in `github` mode** counts as having reviewed when a Codex thread exists; the summary-row
  and reaction history the native helper read is the `codexReviewer` wait's business now.
- **Thread replies and alert dismissals** that fail fail the run (resumable; the writes are
  reconciled) instead of becoming a ledger note.
- **Mechanics that fail** (`sync` aside) settle into `blocked`; `sync` and the GitHub reads throw,
  so a transient failure leaves a resumable run, as does an agent call that fails with `rate-limit`,
  `overloaded`, `network` or `authentication`.

## Known limitations

- CI is judged on the latest run of each check. A second workflow run of the same event that skips a
  job with `if:` hides an earlier failure of that job on the same head, from the gate and from the
  land guards; see the [`checks` rules](../../docs/github.md#reads).
- Claude Code runs headless with the roster's `allowedTools` shell patterns (or a `toolchain`'s); a
  command a prompt does not anticipate is denied rather than prompted. The roster limits (for
  example `Surgeon` at 200 turns, USD 25 and two hours) can be raised with
  `--profile Surgeon.maxTurns=…`. An agent that hits its limit does not fail the run, so a resume
  does not call it again: start a new run with the higher limit.
- `HOST/OWNER/REPO` (GitHub Enterprise) is not supported by the remaining raw `gh` calls: the head
  repository check before the sync, and the polls that wait for a pushed head, a closing link and a
  closed issue.

## Rehearsal

```sh
npm run build && npm run packages:rehearse
```

[`scripts/rehearse-packages.mjs`](../../scripts/rehearse-packages.mjs) validates the package and
checks its `package` section, refuses `ctx.claude`, `ctx.codex` and `ctx.agent(` in the package
(except for the Codex review, whose model comes from the input) and any multi-line literal in
`workflows/`, and rehearses the cases in
[`packages/rehearsals/merge-down/`](../rehearsals/merge-down) (kept outside the package root, which
is fingerprinted) with `execute --dry-run --harness fixture:<case>.fixtures.json`: `clean-land` (a
stacked PR retargeted to `main` with nothing to push, noted, merged in round 1; the report scribe is
told the CI state at the merge), `fix-round` (a stacked PR retargeted before the push, a Codex
thread fixed with a commit and replied to, a review finding filed under a new follow-up epic and
listed in its checklist, a gate whose first view of the PR still shows the replaced head, a new
thread that only the gate's refresh read after CI sees triaged, merged in round 2), `stop-at-fix`
(`until: fix`, with the planned `Addressed in` reply), `implementer-retry` (the fixer's report
breaks its schema, and the second session is told which rule), `implementer-turn-limit` (the fixer
uses up its turns: blocked at `fix` without a second session), `dependabot-close` (a Dependabot PR
that stays open after its closing comment and is closed by the workflow), `dirty-fix` (the fixer
leaves uncommitted edits, so its check fails as `dirty worktree` and the surgeon's repair is checked
instead), `dirty-resolve` (`until: fix`; the rebase conflicts, the resolver leaves an untracked
scratch file, `check-0` fails as `dirty worktree`, and the fixer deletes it), `blocked-gate` (red
CI, a rerun that fails again, `maxCiRepairs: 0`), `unsynced-head` (a rebased head is pushed, but the
CI wait keeps seeing the head it replaced while the branch is at the pushed one: blocked at `gate`
with the advice to close and reopen the PR), `flaky-with-thread` (a red check and a Codex thread
arrive in the same round, and the fixer fixes the thread but cannot reproduce the check: CI at the
new head decides, merged in round 2), `flaky-unreproduced` (the same round, but the thread is
rejected, so nothing changes: round 2 re-runs the failed jobs, which pass), `flaky-new-head` (as
`flaky-unreproduced`, but the fixer leaves a commit that its not-fixed report does not name: Codex
reviews the new head before the merge), `red-ci-unfixed` (red CI alone, a rerun that fails again,
and a fixer that changes nothing: blocked at `gate` with its summary), `rerun-reconciled` (red CI
whose failed jobs were already re-run: the gate still waits, records the flake and calls no fixer),
`land-red-ci` (a CodeQL check that settles without alerts and green CI at the gate, but the
land-time wait sees red: blocked at `land`, no merge), `land-required-check` (a required check that
the gate and the land-time wait see green is missing from the land guards' rollup: blocked at
`land`, no merge), `already-landed` (the rebase drops the PR's only commit, because `main` has it:
blocked at `rebase` before any agent call), `fork-head` (a PR whose head is in a fork: blocked at
`prepare` before any git command or push), `land-retry` (the first merge attempt passes its guards
but its PUT fails; the retry rereads them, finds a new unanswered thread and blocks at `land`
without a second PUT), `multi-issue` (a PR that closes three issues of its repository and one of
another: reviewed against its own three, of which land confirms two and leaves the one whose closing
reference is gone by the merge), `multi-issue-keep-open` (the review finds one of them unfinished:
blocked at `review` before any push), `ci-ignore` (`ci: 'ignore'` on a PR whose checks all failed
and whose body names an issue that does not exist: no CI wait or rollup read, merged without a
linked issue and with the note that CI was not consulted), `ci-ignore-codex-limit` (the same PR with
`maxCodexRounds: 1`: the fix of a finding from the last Codex round is noted as gated on the local
check suite only), `toolchain` (`fix-round`'s fixtures with a `toolchain` input: the reviewer and
the fixer run as `Reviewer` and `Mechanic` and get its shell rules and guidance and no npm ones),
`rate-limited-review` (the reviewer's usage window is used up: the run fails at `review` instead of
ending `blocked`, and its resume ends as `stop-at-fix` does), `rate-limited-codex` (the Codex window
is used up: the run fails at the Codex review, and its resume reviews the head and ends as
`clean-land` does), `incomplete-codex-review` (`clean-land`, but the first Codex review is not
complete and lists nothing: it is noted as failed, and round 1 reviews the head again), and
`codex-triage-retry` (`clean-land` with two Codex findings, of which the first triage answers one:
it is asked again for the other). Every agent call and command is answered by its fixtures
(`"commands": "fixture"`), no rule may go unused, no command may fail except the simulations a case
lists in `failures`, and a case's `order` lists steps that must start in that order (the retarget
before the push). It runs in `npm run check` and in the Package rehearsals CI job.

The script starts the runs in a throwaway repository, where the made-up heads of the fixtures are
real commits: a dry run looks up the head of the local Codex review with Git. Start a rehearsal of
your own from fixtures in a repository that has the head commit, or outside any repository.

## Measurements

Measured on this branch with the commands below, against the native originals at commit 657334c.

| Measure                                                  | Package                                       | Native                                                               |
| -------------------------------------------------------- | --------------------------------------------- | -------------------------------------------------------------------- |
| Total lines (package without README; script plus helper) | 4,653 in 28 files                             | 3,377 (merge-down-pr.js 1,552 + merge-down.mjs 1,825)                |
| Prompt prose                                             | 355 lines, 21.9 KB in prompts/\*\*/\*.md      | 12 multi-line template literals, 139 lines, 19.2 KB in the script    |
| Control flow                                             | 1,358 lines in workflows/                     | the whole 1,552-line script                                          |
| Mechanics                                                | 2,261 lines in lib/ (623 of them pure policy) | 1,825 lines in merge-down.mjs                                        |
| Agent call sites                                         | 9 roster or team-slot calls                   | 9 judgment `agent(` calls + 13 clerk relay calls (one `agent(` site) |
| Model calls per mechanical step                          | 0                                             | 1 haiku clerk, plus a sonnet copyist on a failed relay               |

```sh
find packages/merge-down.quiet-choir -type f ! -name README.md -print0 | xargs -0 cat | wc -l
find packages/merge-down.quiet-choir/prompts -name '*.md' -print0 | xargs -0 cat | wc -l
cat packages/merge-down.quiet-choir/workflows/*.ts | wc -l
cat packages/merge-down.quiet-choir/lib/*.ts | wc -l
grep -nE '\.value\(' packages/merge-down.quiet-choir/workflows/*.ts
git show 657334c8b994ba6c0166347c4e61cefef4a54a50:.claude/workflows/merge-down-pr.js | wc -l
git show 657334c8b994ba6c0166347c4e61cefef4a54a50:.claude/workflows/merge-down-pr/merge-down.mjs | wc -l
git show 657334c8b994ba6c0166347c4e61cefef4a54a50:.claude/workflows/merge-down-pr.js | grep -n 'agent('
git show 657334c8b994ba6c0166347c4e61cefef4a54a50:.claude/workflows/merge-down-pr.js | grep -nE 'clerk\('
```

The package is about 38% longer than the native pair. The relay protocol is gone, but the port
spells out what the native JavaScript left implicit: Zod contracts for every agent result and the
ledger (384 lines in `contracts.ts`), typed prompt parameters (161 lines in `prompts.ts`), the
roster's tools and limits, versioned step definitions, and Prettier's 100-column formatting of typed
TypeScript. The prose moved out of the control flow nearly unchanged in size.

## API follow-ups

The gaps met in the port were filed against the ADRs, under the follow-up epic #594, rather than
worked around here. The last one, a command for Codex's review, went away with `ctx.codex.review`
(ADR 0072).
