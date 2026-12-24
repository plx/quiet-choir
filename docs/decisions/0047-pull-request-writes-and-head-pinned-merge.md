# 0047: Pull request writes and a head-pinned merge

- Status: accepted; amended by #747 (stacked pull requests), #668 (`pr.close`) and #679 (landing
  guards), see the amendments below, and by #935 (failure kinds), see
  [0046](0046-reconciled-github-writes.md)
- Issue: #162 (slice C2 of #21)
- Builds on: [0044](0044-gh-backed-github-reads.md) (GitHub reads),
  [0045](0045-head-pinned-github-waits.md) (head pinning, versioned helper identity) and
  [0046](0046-reconciled-github-writes.md) (reconciled writes, markers, version-identified steps)

## Context

`merge-down-pr`'s helper encodes the pull request rules by hand: `land` reads the pull request,
returns `{ merged: false }` when the head moved, merges with `PUT .../pulls/N/merge -f sha=SHA`
rather than `gh pr merge` (which may enable auto-merge or enqueue the pull request), and polls until
it reports merged. Its protection against a crash between the merge and its own bookkeeping is a
saved `last/` output that a relay re-reads; a retry of `land` after such a crash fails on the pull
request no longer being open. `rerunFailed` reruns every completed failed run of a commit, so
running it again after the reruns failed a second time reruns the same jobs. Edits read the head and
then write, a check-then-act. Nothing creates pull requests. A quiet-choir step that repeats any of
these after a crash has none of the relay's protection.

## Decision

Add `pr.create`, `pr.edit`, `pr.merge` and `checks.rerunFailed` to the client, built the way 0046
built its writes: each op is one `ctx.step` with the internal `identity: 'version'`, a version
constant (`github.pr.create/1`, `github.pr.edit/1`, `github.pr.merge/2`, bumped from `/1` by #589,
`github.checks.rerunFailed/2`, bumped from `/1` by #356), the repository and normalized arguments as
input, `meta` `{ integration: 'github', op }`, and every gh command through `StepContext.exec`, so
`--dry-run` lists them. They use only `gh api`; no op runs `gh pr` or `gh run`.

- **REST reads inside the writes.** `GET repos/O/R/pulls/N` reports `merged`, `merge_commit_sha` and
  `head.sha` after a merge, and the list `GET .../pulls?head=OWNER:BRANCH&state=all` filters on the
  owner-qualified head, so a fork's branch of the same name never matches (the GraphQL `headRefName`
  filter would). The list uses plain `--paginate` without `--slurp`, as the code-scanning read does,
  so a failed later page rejects. Head SHAs stay plain strings in the response schemas, so synthesis
  never fails on them.
- **Create order.** `pr.create` returns a pull request carrying the step's marker first, in any
  state and into any base (the list has no `base` filter, which GitHub applies to the current base,
  so a retargeted pull request still matches), so a step never opens a second pull request even
  after its first was closed or retargeted; then any unmarked open pull request for the head into
  the requested base, whoever opened it, unchanged; and only otherwise posts, with the marker.
  GitHub's one-open-pull-request rule makes a race a 422 that fails the attempt, and the retry finds
  the winner. Cross-fork heads (`OWNER:BRANCH`) throw.
- **Edit is check-then-act.** `pr.edit` requires `expectHead`, reads the pull request, returns
  `reason: 'closed'` or `'head-moved'` as data without a write, and otherwise patches only the
  fields that differ; after a committed edit nothing differs, so a retry sends nothing. It carries
  no marker: a set is harmless to repeat. GitHub has no `If-Match`, so a concurrent change between
  the read and the `PATCH` is not detected, and that is stated.
- **The merge is pinned atomically and reconciled.** `pr.merge` reads first: merged at `sha` is
  success with the existing merge commit and no `PUT` (the crash window), merged at another head
  throws (it can be reported neither as merged at `sha` nor as `merged: false`), closed and another
  head are refusals as data. Otherwise it sends `PUT .../pulls/N/merge` with `sha`, which GitHub
  checks in the same request: the one compare-and-set among these writes. A refused `PUT`
  (`okExitCodes: [0, 1]`, so GitHub's error body is data) reads again; that read wins, then 409 is
  `head-moved` and 405 `not-mergeable` with GitHub's message, and anything else throws. The ticket's
  reasons gain `closed`, because a caller loop needs it as data. `not-mergeable` is claimed only on
  GitHub's 405, so a 403, 404, 422 or a body without `status` (older GitHub Enterprise Server) costs
  an attempt rather than a wrong verdict. Readiness (base branch, threads, alerts) stays with the
  caller, who has the 0044 reads and 0045 waits (amended by #679: the caller can hand parts of it to
  the step as `guards`); the op never enables auto-merge or a merge queue.
- **Confirmation loop.** After a successful `PUT` the step reads the pull request until it reports
  merged, at most 20 reads 3 seconds apart, as `land` does; exhausting it throws, and the retry's
  first read reconciles. The loop is an internal helper with an injected sleep, so its lag and
  exhaustion are tested without waiting; the default sleep honours the step's cancellation signal.
- **Merge fields in argv.** 0046 sends request bodies on stdin. The merge sends `merge_method` and
  `sha` as `-f` fields instead: both are validated tokens (one of three method names and a full
  40-character SHA), never free text, so none of 0046's reasons (process listings, argument size,
  `@file` expansion) applies, and the pinned SHA stays visible in argv and the rehearsal report. It
  also matches the reference helper.
- **Rerun baseline.** `checks.rerunFailed` takes the baseline explicitly as step input: `attempt`,
  the run attempt the caller saw failing (default 1; a second round passes 2). It lists every run of
  the commit (`--paginate --slurp`, failing as an incomplete collection when fewer distinct run IDs
  than `total_count` arrive), reruns each completed run with conclusion `failure` at or below the
  baseline through `POST .../rerun-failed-jobs` (a plain exec, since GitHub answers 201 with no
  body), and reports runs past the baseline that failed again or are running as `skipped`. A run
  past the baseline was rerun already, by this step before a crash, by a person or by an earlier
  round, so it is never rerun again. The scalar baseline alone is at-most-once only for runs at it:
  a run below it that this step reran before a crash and that failed again before the retry or
  resume is still at or below the baseline, so it is rerun again. #356 added the optional per-run
  map `attempts` (run ID to the attempt the caller saw fail) to close that window: a mapped run is
  rerun only at exactly its baseline and skipped past it, a mapped run below its baseline is left
  alone, a mapped ID that is not a run of the commit is ignored, and a run not in the map follows
  the scalar. The map is validated before the step opens and recorded in the input in ascending run
  ID order, so the identity moved to `/2`; a caller builds the next round's map from the previous
  result (`run.attempt + 1` for each rerun run and the reported `run.attempt` for each skipped run,
  since a retried or resumed step reports its own committed reruns as skipped), since a `waitChecks`
  failure carries no run attempt. The plan asked for exactly the baseline; at or below it also
  reruns a failed run no earlier round saw, which no round can have rerun. The step then confirms,
  with the merge's bounds, that every rerun run is queued, running or at a higher attempt, so a
  following `waitChecks` does not read the stale failure; that is best effort and reported as
  `confirmed`.
- **Guarantee classes.** `docs/github.md` names a class for every op, 0046's included: reconciled,
  conditional (check-then-act), conditional (atomic, the merge's `sha`), or at-least-once.

## Consequences

- A crash between a merge or a create and its checkpoint no longer repeats it on retry or resume,
  and a merge can never land a head other than the one named. A rerun is not repeated for a run at
  the baseline or for a run in the `attempts` map; an unmapped run below the baseline that failed
  again after the crashed attempt's rerun is rerun again. Crash-window tests drive the stateful fake
  `gh`, which commits the write and exits 1 without output.
- The completeness check on the runs list counts distinct run IDs, not rows: a run created between
  pages repeats a row, and counting rows would let that repeat hide an omitted run. More distinct
  runs than `total_count` are tolerated, and a synthesized list is one row with a count of 0; only
  fewer distinct runs fail.
- A rehearsed `pr.edit` or `pr.merge` sees a synthesized head that is never `sha` and returns
  `head-moved` after its read; a rehearsed `pr.create` posts; a rehearsed rerun finds no completed
  failure. Exec fixture rules rehearse the other paths.
- Write response shapes come from GitHub's documentation and read-only probes, never live writes.
  The schemas keep only the fields used, so a response with more fields still validates.
- Closing-keyword rewriting, lease pushes, cross-fork pull requests, custom merge commit messages,
  auto-merge and merge queues stay out of scope.

## Amendment: stacked pull requests (#747)

GitHub refuses the synchronous merge of a pull request in a native stack with 403 and names the
asynchronous endpoint, `PUT .../pulls/N/merge-async` (REST API version 2026-03-10). On exactly that
answer `pr.merge` falls back to it, with the same method and `sha` and `merge_action=direct_merge`,
never a merge queue. It polls the request's result for up to ten minutes and confirms the merge as
above. The synchronous endpoint stays the default.

- **Only the lowest open pull request.** GitHub merges every open pull request below a stacked one
  with it, and `sha` pins only the one named. So the step first reads the pull request with its
  `stack` and requires its base to be the base of the stack, whether or not the caller passed
  `base`. Otherwise it returns `not-mergeable` with a message that says to merge the ones below it
  first, and requests nothing. The stack `position` is not used: a landed pull request keeps its
  position, and GitHub retargets the next one to the base of the stack.
- **What settles.** `merged` is success. `failed` and `enqueued` are GitHub's verdicts and become
  `not-mergeable`. An HTTP error, an unknown status, a missing `stack` or a request still pending
  throws, so a retry asks again and finds the merge or the pending request, which a 409 names. Since
  #935 the recommended retry does not repeat a 4xx other than 408, 409 and 429.
- **No version bump.** `github.pr.merge/2` stays: every path that changed used to throw, so no
  completed step's result means anything new.

`merge-down`'s land step had the same fallback in its own versioned step until #679.

## Amendment: closing a pull request (#668)

`pr.close` (`github.pr.close/1`) closes an open pull request the way `issue.close` closes an issue:
check-then-act on its state, with an optional comment that is reconciled and posted first. A closed
or merged one returns `acted: false` with its state. The state comes from the answer to the `PATCH`,
so a pull request merged after the read is reported as `merged`. It takes no `expectHead`: closing
publishes nothing, and a closed pull request can be reopened.

## Amendment: landing guards on the merge (#679, 2026-12)

The decision above left the review threads, the open alerts and the checks to the caller. A caller
can only read them in an earlier step, and that step's result is saved. When the merge then fails, a
retry or a resume merges on the old reads. `merge-down` therefore had its own copy of the whole
merge, with the guards inside, and the fix for stacked pull requests (#747) had to be written twice.

`pr.merge` now takes optional `guards`: `checks` (`true`, or the names that must be there),
`threads` and `alerts`. Every attempt that would send the `PUT` first reads what they name, with the
client's own reads of 0044 and 0045, inside the same step. `merge-down` uses them and has no copy.

- **Three guards, each optional.** They are the ones that `merge-down` had. What makes a pull
  request ready is still the caller's policy, and approvals, labels and drafts are not guards. There
  is no guard for the base, since `base` is one already. Any other name throws before the step
  opens, so a misspelled guard cannot let a merge through.
- **A refusal is data.** It is `merged: false` with the guard's name as `reason`, what it found and
  a one-line `message`. The first guard that does not hold ends the step. A read that fails throws,
  so a guard that could not be read never lets a merge through.
- **After the first read.** A pull request merged at `sha` is a success whatever the guards would
  say, or a retry could report a merge it made itself as refused. Closed, moved and retargeted pull
  requests keep their own reasons.
- **The rules are the ones the waits use.** Checks count as in `summarizeChecks`, and a commit
  without checks passes unless a name is required. The checks of another commit than `sha` refuse as
  `stale`. A thread is answered when its last comment is the authenticated viewer's, as in
  `waitReview`. A repository without code scanning has no alerts. A guard never waits; the waits of
  0045 do that before the merge.
- **Not atomic.** GitHub checks `sha` with the `PUT`, but not the guards, which are read a moment
  before it. A guard that refuses also does not withdraw an asynchronous merge that an earlier
  attempt requested.
- **No version bump.** A merge without `guards` keeps its input, result schema and behaviour, so it
  keeps its identity. With them, the guards enter the input and the result schema has their
  refusals.

A separate `pr.land` op was the alternative. It would keep `pr.merge` smaller, but the two merges
would have to be kept in step.
