# GitHub reads, waits and writes

`quiet-choir/github` gives a workflow typed GitHub reads, waits and writes over the installed `gh`
CLI. Each read is exactly one durable `ctx.exec.json` with an ID you choose, so it checkpoints,
replays and rehearses like any other command. A read never returns a silently truncated list: when
GitHub reports another page that the read did not fetch, it throws `IncompleteCollectionError`. Each
[wait](#waits) for CI, reviews or a merge is exactly one `ctx.poll`, pinned to a head SHA. Each
[write](#writes) (a comment, a thread reply, an issue created, edited, labelled, closed or reopened,
an alert dismissed, a pull request created, edited, closed or merged, failed workflow runs rerun) is
exactly one `ctx.step` that reads before it writes, so a rerun after a crash finds the earlier
attempt's write instead of repeating it, and a merge happens only at the head SHA you name. The
designs are recorded in [ADR 0044](decisions/0044-gh-backed-github-reads.md),
[ADR 0045](decisions/0045-head-pinned-github-waits.md),
[ADR 0046](decisions/0046-reconciled-github-writes.md) and
[ADR 0047](decisions/0047-pull-request-writes-and-head-pinned-merge.md).

For epics, [`epic.snapshot`](#epics) reads an epic's items in one command and the pure `nextTicket`
picks the next ticket, saying why every other open one was skipped
([ADR 0048](decisions/0048-epic-snapshot-and-next-ticket-selector.md)).

The skills bundle a condensed copy of this guide as `references/github.md` in
[each plugin](../plugins/agents/quiet-choir/skills/quiet-choir/references/github.md), because an
installed plugin must stand alone, and a link to `main` can describe another version. Update both
copies with this page. `skills:check` compares only part of them: the write, gate and land examples
must equal the ones here, and `test/skills-check.test.mjs` checks this page and both copies against
the source for the `graceMs` and `tolerate` defaults, the epic snapshot's output cap and the write
versions. Add a default or limit that a workflow relies on to that test.

## Install and authenticate

Install [gh](https://cli.github.com/) and sign in with `gh auth login` (add `--hostname HOST` for
GitHub Enterprise Server). quiet-choir never handles a token: every gh command inherits your
environment, so `gh`'s own login, `GH_TOKEN` or `GH_HOST` apply as they do in your shell, and
nothing secret enters argv, an environment overlay or the checkpoint. The reads need a `gh` whose
`gh api` supports `--paginate --slurp` (see `gh api --help`); they were developed against gh 2.100.

```ts
import { defineWorkflow, z } from 'quiet-choir';
import { github } from 'quiet-choir/github';

export default defineWorkflow({
  name: 'pr-checks',
  version: '1',
  input: z.object({ repo: z.string(), pr: z.int().positive() }),
  output: z.string(),
  async run(ctx, input) {
    const gh = github(ctx, { repo: input.repo });
    const pr = await gh.pr.view(ctx.id('pr', input.pr), { number: input.pr });
    return pr.checks.state;
  },
});
```

`repo` is `OWNER/REPO`, or `HOST/OWNER/REPO` for an Enterprise host, which adds `--hostname HOST`
right after `gh api`. Owner and name may use letters, digits, `.`, `_` and `-` and must not start
with `-`; anything else throws when `github(ctx, { repo })` is called. `parseGithubRepo` exposes the
same parser.

## Reads

Every read takes `(id, args, policy?)` and runs `gh api`, either GraphQL or REST. gh's `--json`
output for `pr view` or `pr list` hides nested page information, so the reads never use it.

| Read                                            | Command                                                         | Result                                                                                                                                                                                                        |
| ----------------------------------------------- | --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `repo.info(id)`                                 | `gh api graphql`                                                | `{ host, owner, name, nameWithOwner, defaultBranch, isPrivate, viewer, viewerPermission }`                                                                                                                    |
| `pr.view(id, { number })`                       | `gh api graphql`                                                | Title, URL, body, state, draft, `mergeable`, `mergeStateStatus`, head SHA and branches, `author` and `authorIsBot`, `closingIssues` (number and repository) and `checks` for the head commit                  |
| `pr.list(id, { head?, base?, state? })`         | `gh api graphql --paginate --slurp`                             | Every matching pull request (number, title, state, draft, branches, head SHA, URL, body), sorted by number. `state` is `open` (default), `closed`, `merged` or `all`                                          |
| `pr.reviewThreads(id, { number })`              | `gh api graphql --paginate --slurp`                             | Every thread with every comment: `id`, `isResolved`, `isOutdated`, `path`, `line` (current, else original), `author`, `isBot`, `lastAuthor`, the first comment's `alert`, `priority` badge, `title` and `url` |
| `issue.view(id, { number, comments? })`         | `gh api graphql`, paginated over comments with `comments: true` | Number, title, state, body, URL, author and labels, plus every comment with `comments: true`                                                                                                                  |
| `issue.kind(id, { number })`                    | `gh api repos/O/R/issues/N`                                     | `{ kind, number, title, state }`: `kind` is `issue`, `pull-request` or `missing`; `state` is `OPEN` or `CLOSED`, also for a merged pull request; a missing number has a null title and state                  |
| `issue.timeline(id, { number, events? })`       | `gh api --paginate repos/O/R/issues/N/timeline?...`             | Every event of an issue or pull request, in GitHub's order: `{ event, id, actor, createdAt }`, each null where GitHub gives none. `events` keeps only those event names                                       |
| `codeScanning.alerts(id, { ref, state? })`      | `gh api --paginate repos/O/R/code-scanning/alerts?...`          | `{ status: 'ok', alerts }` with number, rule, severity, path, line, message, state and URL; or `{ status: 'unavailable', reason, alerts: [] }`                                                                |
| `epic.snapshot(id, { number, headRefPrefix? })` | `gh api graphql` (no pagination)                                | The epic and its items: sub-issues with state, labels, assignees, blocked-by relations, linked pull requests, declared dependencies and split markers, in checklist order; see [epics](#epics)                |
| `epic.items(id, { numbers, headRefPrefix? })`   | `gh api graphql` (no pagination)                                | Up to 100 issues as epic items, for the tickets only the epic's checklist names: `{ items, pullRequests, missing }`; see [checklist tickets](#checklist-tickets-that-are-not-sub-issues)                      |

`checks` follows one set of rules, exported as `summarizeChecks`: a commit status passes when
`SUCCESS`, is pending when `PENDING` or `EXPECTED`, and fails otherwise; a check run is pending
until `COMPLETED`, then passes when its conclusion is `SUCCESS`, `NEUTRAL` or `SKIPPED`, and fails
otherwise. Only the latest run of each check counts, and `checks.items` holds only those runs: a
rerun replaces the attempt before it, and a run that a concurrency group cancelled for a newer
duplicate is ignored. The rules, for the runs that share a workflow name and a check name:

- A cancelled run counts only when every run of the check was cancelled.
- Of the others, the newest run for each event counts, so a passing `pull_request` run never hides a
  failing `push` run.
- An unfinished run is newer than any finished one, so a queued rerun makes the check pending.
- A newer run that skipped the job counts too, and `SKIPPED` passes. A second workflow run of the
  same event whose `if:` skips the job, such as one for a `labeled` pull request, therefore hides an
  earlier failure on the same head.

The newest commit status of each context counts. A check without a workflow, from another GitHub
App, always counts, because two apps can use one check name. Two jobs of one workflow with the same
name look like two runs of one job, so only the newest counts: give jobs distinct names.

`checks.state` is `none`, `pending` (any pending), `failure` (any failed) or `success`, and each
item keeps GitHub's state string and, for an Actions check, the workflow run ID for `gh run`. A
deleted account is reported as `ghost`. A pull request number passed to `issue.view` makes gh exit
1, so the read rejects; ask `issue.kind` first when a number may name either.

The response schemas (`pullRequestViewResponseSchema`, `reviewThreadsResponseSchema` and so on) and
their `Raw*` types are exported too, for fixtures and for code that wants the raw shape.

## Occurrence IDs

A read is a memoized snapshot, not a live view:

- A completed read replays forever under its ID, on every resume, without running gh.
- To observe new state, use a fresh occurrence ID, for example one keyed by round or by head SHA
  (`ctx.id('threads', pr, headSha)`), or wait for it with one of the [waits](#waits).
- IDs inside a loop must be unique per iteration; the durability lint reports a literal ID in a loop
  (QC005).
- Reads are at least once and safe to repeat: a read that failed or never finished runs again on
  resume.

## Failures

- **Truncated collections.** A read checks every connection it requests. When the last page of a
  paginated connection, or any nested connection (a thread's comments, closing issues, check
  contexts, labels), reports another page, the read throws `IncompleteCollectionError`. Its
  `connection` names the connection (for example `pullRequest.reviewThreads[PRRT_x].comments`),
  `stepId` the read's ID, and `cause` the underlying schema `ExecError`. The check runs inside the
  exec's schema, so the read is never checkpointed as completed, the run's root cause names the
  read, and a resume runs it again.
- **Code scanning not set up.** gh exits 1 on an HTTP error and prints GitHub's error body. The
  code-scanning read accepts exit 1 only when stdout is that body alone and says code scanning is
  not enabled, has no analysis, or needs Advanced Security; it then completes with
  `status: 'unavailable'`, which replays as data. "No alerts" is `status: 'ok'` with an empty list.
- **A number that names nothing.** `issue.kind` also accepts exit 1, but only with GitHub's 404 or
  410 body, and then completes with `kind: 'missing'`. An issue transferred to another repository is
  `missing` too, although gh follows GitHub's redirect to it. GitHub also answers 404 for a
  repository the login cannot see, and `missing` replays like any result, so ask again under a new
  ID. An issue is never `missing` because of a network failure or bad credentials: those reject.
- **Everything else rejects.** Not Found, bad credentials, a GraphQL error, an error page after
  alerts, an empty stdout from a network failure, a timeout or any other exit code rejects with an
  `ExecError`; nothing is settled, so a resume retries the read. A gh failure that leaves no JSON on
  stdout is kind `process`; an error body that is JSON but not one the read accepts (Not Found, bad
  credentials, a single-page 5xx body from code scanning) is kind `schema`.
- **REST lists skip `--slurp`.** For code scanning and `issue.timeline`: with `--slurp`, gh closes
  its outer array even when a later page fails, so the rows fetched before a dropped connection
  would parse as a complete list. Plain `--paginate` merges the REST pages into one array and writes
  its closing `]` only after the last page, so a failure after the first page leaves unparseable
  JSON and the read rejects with kind `process`.
- **Retry.** Reads get no default retry and no new error kind
  ([ADR 0044](decisions/0044-gh-backed-github-reads.md), amended by #349). Deciding which gh
  failures are transient would mean guessing from messages, kind `process` also covers permanent
  failures such as a missing login or a GraphQL error, a default would change existing workflows,
  and `timeout` under the five-minute default deadline would triple a hung read. Reads are safe to
  repeat, so pass `{ retry: { maxAttempts: 3, on: ['process', 'timeout'] } }` when you want one. A
  network failure (gh exits nonzero with no JSON on stdout: empty output, an unclosed paginated
  array, an error page appended to a partial array) is kind `process` on every read, because
  `exec.json` classifies an accepted nonzero exit without JSON as `process`
  ([ADR 0021](decisions/0021-durable-commands-and-files.md)). An incomplete collection only arises
  at exit 0 with valid JSON and is kind `schema`, so that policy retries the network failure and
  never the incomplete collection. A code-scanning error body that is JSON (such as a single-page
  5xx) stays kind `schema`; code scanning has no completeness check, so its retry may add
  `'schema'`. `epic.items` accepts exit 1 as well, so a GraphQL error it rejects is kind `schema`
  too, and its retry may also add `'schema'`, which repeats an incomplete collection as well.
- **Output caps.** A read keeps up to `maxOutputBytes` of stdout (1 MiB by default, 8 MiB for
  `epic.snapshot`, `epic.items` and `issue.timeline`). Larger output rejects the read instead of
  shrinking it, so raise the cap for pull requests with many or long review comments, for example
  `{ maxOutputBytes: 16 * 1024 * 1024 }`.

The third argument accepts only `timeoutMs`, `maxOutputBytes` and `retry`. They are policy, never
identity, so raising them for a resume keeps completed reads. A read's identity is its argv, its
response schema and the fixed exec defaults (no environment overlay, empty stdin, the workflow cwd).
Changing a query or schema in a later quiet-choir version changes that identity.

## Inspection

Each read records `meta: { integration: 'github', op }` on its step (`ExecOptions.meta`; see
[commands and files](command-effects.md)). `workflow inspect` shows the steps as `github.pr.view`,
`github.codeScanning.alerts` and so on, instead of the bare `gh api` command.

## Rehearsal and fixtures

`--dry-run` lists every read in the report's `commands` and synthesizes its response from the
schema: booleans are false, arrays have one item, and every connection reports no next page, so the
synthesized values pass the completeness checks and the mappers. Those refinements raise no dry-run
warning about custom Zod refinements. Synthesized strings never match real data; a branch that
compares two of them (such as a closing issue's repository with the repository's name) takes the
"different" path.

To rehearse a specific path, answer a read with an exec fixture rule whose `json` is the raw `gh`
response: one object for `repo.info`, `pr.view`, `issue.view` and `epic.snapshot`, an array of pages
for the paginated GraphQL reads, one array for `issue.timeline`, one alert array (or a GitHub error
body) for code scanning, and the issue (or a 404 body with `code: 1`) for `issue.kind`. Match by
step ID, by the read's `op` (such as `"op": "pr.view"`), or by `argvPrefix`.
`workflow fixtures export` writes such rules from a completed run, since the checkpoint holds the
validated raw response. See [command fixtures](rehearsal.md#command-fixtures).

## Epics

`gh.epic.snapshot(id, { number, headRefPrefix? }, policy?)` reads one epic for burning it down
ticket by ticket, and the pure `nextTicket(snapshot, policy?)` picks the next ticket. The rules are
those of the burn-down survey that ran epic #99: the epic body's checklist orders the items,
"Depends on #N" lines and GitHub's blocked-by relations hold an item back, hold labels park it, a
split marker replaces it with its slices, and work already under way is finished before new work
starts.

### The snapshot

The snapshot is exactly one `gh api graphql` (`-F number=N`, no `--paginate`): the viewer, the epic
(number, title, state, URL, body, `subIssuesSummary`) and up to 100 sub-issues, each with its state
and close reason, repository, labels, assignees, blocked-by relations
(`blockedBy { number state repository }`), linked pull requests
(`closedByPullRequestsReferences(includeClosedPrs: true) { number state isDraft url headRefName }`,
in any state) and comments, up to 100 of each. Its identity is that argv, the response schema and
the plain exec defaults, like every other read.

The checkpoint keeps the raw response; the mapper parses it into a compact result with no bodies or
comments:

| Field        | Meaning                                                                                                                                                                                                                                                                                                                 |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `repository` | The client's `OWNER/REPO`                                                                                                                                                                                                                                                                                               |
| `viewer`     | The authenticated login; only its split markers count                                                                                                                                                                                                                                                                   |
| `epic`       | `{ number, title, state, url }`                                                                                                                                                                                                                                                                                         |
| `source`     | `sub-issues` when the epic has native sub-issues, else `task-list`                                                                                                                                                                                                                                                      |
| `total`      | `subIssuesSummary.total`, or the checklist length for `task-list`                                                                                                                                                                                                                                                       |
| `checklist`  | The body's checklist lines that name an issue of the repository: `{ number, checked, title, isItem }`                                                                                                                                                                                                                   |
| `items`      | `{ number, title, state, stateReason, url, repository, origin, labels, assignees, checked, dependsOn, blockedBy, pullRequests, split }` in listing order: sub-issues the checklist names, in its order, then the others in GitHub's order. `origin` is `sub-issue`, or `checklist` for an item only the checklist names |

With sub-issues, the items are exactly the sub-issues; a checklist line naming an issue that is not
one stays in `checklist` with `isItem: false`, until you
[add it](#checklist-tickets-that-are-not-sub-issues). An epic with no sub-issues falls back to its
checklist (`source: 'task-list'`): each line is an item whose title is the line's text, whose state
is `CLOSED` when checked and `OPEN` otherwise, and which has no URL, labels, dependencies, linked
pull requests or split. That fallback sees only checkboxes, so it cannot tell a ticket under way or
blocked from a ready one, unless the read passes `headRefPrefix` (below), which also links open pull
requests to its items.

#### Branch-linked pull requests

A pull request opened without a closing keyword is not in `closedByPullRequestsReferences`, so its
ticket looks ready and can be picked again. Pass `headRefPrefix` to link by head branch as well:

```ts
const snapshot = await gh.epic.snapshot(ctx.id('epic', round), {
  number: 172,
  headRefPrefix: 'epic-172/',
});
```

It is off by default, and without it the command, query and schema are the ones above. With it the
same single `gh api graphql` also reads the repository's first 100 open pull requests
(`pullRequests(states: OPEN, first: 100) { number state isDraft url headRefName isCrossRepository }`),
and item N is linked to every one whose head branch is the prefix followed by N, either alone or
followed by `-` and anything (`epic-172/357` and `epic-172/357-selector-by-branch` for item 357). N
is written without leading zeros, so `epic-172/0357-x`, `epic-172/3570-x`, `epic-172/357x` and
`epic-171/357-x` link nothing. The prefix must be nonempty, hold no NUL and not end in a digit (the
number would be ambiguous); anything else throws before `gh` runs.

- **Order and duplicates.** Each pull request appears once in an item's `pullRequests`: the
  closing-reference entries come first, as before, then the branch-only matches in ascending number.
  A pull request found both ways keeps its closing-reference entry; the same pull request is decided
  by URL, so a same-numbered pull request of another repository stays beside it.
- **Open, same-repository only.** Closed and merged pull requests are not linked by branch, and
  neither are pull requests from forks (`isCrossRepository`): anyone could otherwise park a ticket
  by naming a fork branch. Items of other repositories get no branch matches.
- **Task lists too.** Items of a `task-list` snapshot link as well, so an unchecked line with an
  open pull request on its branch is `in-flight`.
- **Selector.** `nextTicket` is unchanged: it sees a longer `pullRequests` list and reports the
  ticket `in-flight` as for any open linked pull request.
- **Not identity.** The prefix only filters in the mapper, so the recorded response keeps every open
  pull request. A resumed run that passes another prefix replays the same step and re-maps it.
- **Limit.** One page of 100 open pull requests: `hasNextPage` throws `IncompleteCollectionError`
  with `connection: 'repository.pullRequests'`, so a repository with more open pull requests cannot
  use the option.

#### Checklist tickets that are not sub-issues

An epic can list more tickets than it has sub-issues: GitHub allows an issue one parent and a parent
100 sub-issues. The snapshot knows only the checkbox of such a ticket, so on its own it never offers
one. Read them with `epic.items` and put them in:

```ts
const snapshot = await gh.epic.snapshot(ctx.id('epic', round), { number: 594 });
const numbers = checklistOnly(snapshot);
const whole = numbers.length
  ? withChecklistItems(snapshot, await gh.epic.items(ctx.id('items', round), { numbers }))
  : snapshot;
const { pick } = nextTicket(whole);
```

`checklistOnly(snapshot)` lists the numbers the checklist names that are not sub-issues, in its
order. `gh.epic.items(id, { numbers, headRefPrefix? })` reads 1 to 100 of them in one
`gh api graphql`, with everything the snapshot reads of a sub-issue and whatever their parent.
`withChecklistItems(snapshot, ...reads)` returns a snapshot whose `items` are every checklist line
that names an issue, in checklist order, then the other sub-issues in GitHub's order. Each item's
`origin` says where it comes from, and `source` stays as it was. For an epic with no sub-issues, the
items get the real state, labels, dependencies and pull requests of their issues instead of a
checkbox.

- For more than 100 numbers, make several reads and pass them all. `withChecklistItems` throws when
  a number was not read.
- A number that names a pull request, or nothing `gh`'s account can read, is in `pullRequests` or
  `missing`. Its line stays in `checklist` with `isItem: false`, and `nextTicket` reports it while
  it is unchecked. Every other GitHub error rejects the read.
- Pass the snapshot's `headRefPrefix` to `epic.items` too, so these items get their branch-linked
  pull requests.

### Text rules

- **Code.** Text in code is never read. A fenced block is three or more backticks or tildes, closes
  only on a line of the same character at least as long, and an unclosed fence runs to the end. It
  may open inside block quotes and list items (`> ~~~`, `- ~~~`, as in a quoted reply), and a fence
  in a block quote ends with that quote: a later line with fewer `>` markers is outside it. A fence
  also ends with the list item it opens in, after the item's marker or on a later line of the item:
  a later non-blank line indented less than the item's content is outside it, as in `- ~~~`, or
  `- example`, a blank line and `  ~~~`, followed by `- Depends on #4`. Open list items are tracked
  across lines for this, lazy paragraph continuations included. Columns count a tab to the next
  multiple of four, as in CommonMark, so after `-` and a tab an item's content starts at column 4. A
  fence line indented four or more columns past its container's content (the list item's, or the
  block quote's markers) is indented code, so `    ~~~` opens no fence and closes none. A `>`
  indented four or more columns past the previous marker is no block-quote marker, so `    > ~~~` is
  indented code as well. An inline code span, as in CommonMark, opens at a backtick run and closes
  at the next run of exactly the same length; it may cross a line ending within a paragraph (a block
  quote's lazy continuation line included) but not a block boundary: a blank line, a fence, a deeper
  block quote, a list item (ordered ones numbered 1, unless the paragraph is itself in a list item),
  an ATX heading, a thematic break, a setext heading's `===` underline, which ends the heading's
  paragraph, or an HTML block of any CommonMark type. A comment block opens on a line starting with
  `<!--` (as a workflow marker does) and runs through the first line holding `-->`; a `<script>`,
  `<pre>`, `<style>` or `<textarea>` block runs through a line holding one of their closing tags,
  `<?` through `?>`, `<!DOCTYPE` and the like through `>`, `<![CDATA[` through `]]>`, and a
  block-level tag such as `<div>` or `</details>` to a blank line. Any other complete tag alone on
  its line opens a block that runs to a blank line too, but only outside a paragraph, so a lone
  `<span>` continues one. An HTML block may open in a list item, after its marker (`- <div>`) or on
  a later line of the item. Every HTML block also ends with its block quote and with its list item
  (a later non-blank line indented less than the item's content, since an HTML block has no lazy
  continuation), and has no inline code, so a marker in one is read even after a lone backtick. A
  run with no closer is literal text. Checklist lines are read one at a time, so a span never
  continues onto the next line there.
- **Checklist.** Lines `- [ ] ...`, `* [x] ...` or `+ [X] ...` outside fenced code. Inline code is
  removed from a line before it is read. Each line counts for its first reference to the repository,
  `#N` or `OWNER/REPO#N` (compared case-insensitively); lines naming only other repositories,
  anchors such as `page#12`, and the epic itself are skipped, and the first line wins when a number
  is listed twice. Everywhere, `#0` and numbers above 2147483647, the largest GitHub's GraphQL API
  takes, name no issue and are skipped, in references and in markers alike.
- **Dependencies** (`dependsOn`), from an item's body and all its comments, by any author, with code
  removed: the phrases "depends on", "blocked by" and "requires" followed by a list such as
  `#4, #5 and #6`, and the marker `<!-- epic:depends-on 3,4 -->`. Only issues of the item's own
  repository count, and never the item itself: for a sub-issue of another repository, a bare `#N`
  and the marker numbers name that repository's issues, while the epic's checklist is still read
  against the client repository. A misread dependency only delays an item, so indented code is read
  here: telling an indented code block from an indented line of a list item needs full list
  tracking, and a wrong guess would hide a real blocker.
- **Splits** (`split`): the last `<!-- epic:split a,b -->` marker outside code in a comment by the
  viewer. Only the viewer counts, because a split closes an item once its slices close: someone
  quoting the syntax must not close an unfinished issue. For the same reason a marker on a line
  indented four or more columns after its `>` markers is ignored, as indented code would be; the
  workflow writes its markers at column 0, and a missed split only leaves the parent open. A `>`
  indented four or more columns past the previous marker is no marker, as in CommonMark, so
  `    > <!-- epic:split 1 -->` is indented code too.
- **Blocked-by relations** (`blockedBy`) keep their own states; the selector counts the ones not
  `CLOSED`.

### Picking the next ticket

`nextTicket(snapshot, { order?, holdLabels?, outside?, prefer? })` gives each open item a status, in
this precedence:

| Status        | When                                                                                       |
| ------------- | ------------------------------------------------------------------------------------------ |
| `in-flight`   | A linked pull request is open (drafts included); a merged or closed one is ignored         |
| `close-split` | The item is split and every slice is closed                                                |
| `split`       | The item is split and a slice is open                                                      |
| `held`        | A hold label, compared case-insensitively (default `blocked`, `needs-decision`, `on-hold`) |
| `waiting`     | A dependency or blocked-by relation is open, or a dependency is unknown                    |
| `ready`       | None of the above                                                                          |

`in-flight` sees only the pull requests GitHub links to the issue: one whose description uses a
closing keyword (such as `Closes #N`) and whose base is the default branch, or one linked by hand. A
pull request stacked on another branch, or one without a closing reference, is not seen, so its
ticket can be picked again.

A closed item is done. The pick is the first `in-flight` item, else the first `close-split`, else
the first `ready`, in `order`: `listing` (default) or `number`. It returns
`{ pick, skipped, done }`, where `pick` is
`{ number, title, url, status, pullRequests, openSlices }` or null. Every other open item is in
`skipped` as `{ number, title, reason }`:

| Reason                                | Meaning                                                                                                                                              | Detail                |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------- |
| `in-flight`, `close-split` or `ready` | Ranked after the pick                                                                                                                                | `pullRequests` (open) |
| `split`                               | A slice is still open                                                                                                                                | `openSlices`          |
| `held`                                | A hold label                                                                                                                                         |                       |
| `waiting`                             | An open or unknown dependency                                                                                                                        | `waitingOn`           |
| `other-repository`                    | A sub-issue of another repository: the client reads one repository, so it is never picked                                                            |                       |
| `not-a-sub-issue`                     | An unchecked checklist line whose number is not one of the items: not a sub-issue or, after `withChecklistItems`, a pull request or nothing readable |                       |

`done` is true only when there is no pick and nothing is skipped, that is, every item is closed.
Open items with no pick (all waiting, held or split) are a stall, not done. Assignees are recorded
but not used: claims are out of scope.

**A ticket you have already chosen.** Pass its number as `prefer`, and the pick is that ticket or
nothing, never another one. The result then also has `preferred`:

| `preferred` | The named ticket is                                                                                                                             | `pick`                                                                                                            |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `open`      | An open item                                                                                                                                    | The ticket with its own status, which can be `held`, `waiting` or `split`; also with `openSlices` and `waitingOn` |
| `closed`    | A closed item                                                                                                                                   | null                                                                                                              |
| `absent`    | Not in the epic, another repository's sub-issue, or only a checklist line (see [checklist tickets](#checklist-tickets-that-are-not-sub-issues)) | null                                                                                                              |

`skipped` still lists every other open item, the usual pick included. `prefer` has a policy and a
result type of its own, so a call without it keeps its narrower type. When the number may be
missing, branch on it: `prefer: undefined` through a variable does not type-check.

A dependency or slice resolves from a snapshot item of the same repository, then from
`policy.outside`; one that neither knows counts as open, since it is not known to be done.
`outsideReferences(snapshot)` returns those numbers, sorted, so a workflow can read their states
with `issue.view` and pass the results, which already have `number` and `state`, as `outside`. That
keeps the snapshot one command and the selector pure.

### Completeness, size and freshness

- **Complete or throw.** The read throws `IncompleteCollectionError` when the sub-issue page or any
  sub-issue's labels, assignees, blocked-by relations, linked pull requests or comments report
  another page (`connection` names it, such as `epic.subIssues[163].comments`, or
  `epic.items[577].comments` for `epic.items`), and when fewer sub-issues are listed than
  `subIssuesSummary.total` (`epic.subIssues`), and, with `headRefPrefix`, when the repository has
  more than 100 open pull requests (`repository.pullRequests`). The count rule is "fewer listed than
  counted" rather than "not equal": only a shortfall can hide an item, and a `--dry-run` synthesizes
  one sub-issue with a total of 0, which equality would reject. `nextTicket` also throws for a
  snapshot holding fewer items than its `total`, so an edited or hand-built snapshot cannot report
  an incomplete epic as done.
- **Size.** `maxOutputBytes` defaults to 8 MiB for this read; epic #99 measured 687 KB with 80
  sub-issues and their comments. An oversized response throws and never shrinks; raise the cap with
  the policy argument.
- **Freshness.** A completed snapshot replays forever under its ID, and the mapper and selector
  re-run deterministically on replay. To see fresh epic state, use a fresh occurrence ID, such as
  `ctx.id('epic', n, round)`; a resumed run keeps acting on the snapshot it recorded.
- **Hosts.** GitHub Enterprise Server versions or accounts without sub-issues or issue dependencies
  lack the `subIssues` or `blockedBy` fields; gh exits 1 and the read rejects. There is no fallback
  query.

[`examples/patterns/next-ticket.workflow.ts`](../examples/patterns/next-ticket.workflow.ts) reads
the repository, the epic snapshot keyed by round, the outside references and the picked ticket with
its comments, and returns the pick and every skip reason. It uses the snapshot alone; for an epic
whose checklist names more than its sub-issues, add the
[read of those tickets](#checklist-tickets-that-are-not-sub-issues):

```sh
node bin/run.js workflow execute examples/patterns/next-ticket.workflow.ts \
  --input '{"repo":"OWNER/REPO","epic":N,"round":1}' --dry-run --json
```

## Waits

| Wait                                                      | Each check reads                                                          | Result `status`                                                      |
| --------------------------------------------------------- | ------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `waitChecks(id, { pr, sha, timeoutMs \| deadline, ... })` | `pr.head` (plus a compare inside the stale grace)                         | `success`, `failure`, `no-checks`, `head-moved`, `closed`, `timeout` |
| `waitPr(id, { pr, sha, until, timeoutMs \| deadline })`   | One GraphQL read of state, head and merge commit (a command poll)         | `merged`, `closed`, `head-moved`, `timeout`                          |
| `waitReview(id, { pr, sha, since, reviewers, ... })`      | `pr.head`, then the comments, reviews, reactions or alerts reviewers need | `clean`, `findings`, `error`, `head-moved`, `closed`, `timeout`      |

Each wait is exactly one `ctx.poll` under your ID, so it leaves one `wait` record however many
checks it makes, suspends and resumes through `workflow tick` like any poll, and replays its result
without reading GitHub. Its reads run inside the observation through `context.exec`; they are not
steps. `pr.head` is one GraphQL read of the pull request's number, state, head and last commit's
check rollup, without the title, body or closing issues; only truncated check contexts fail it.
Exactly one of `timeoutMs` and `deadline` is required; at the bound the wait returns `timeout` with
its last progress instead of a raw deadline outcome. `sha` is the full 40-character lowercase hex
head SHA, compared with GitHub's full head SHA; a wait throws on an abbreviated one before it opens,
since it could never match.

- `waitChecks` returns `{ status, headRefOid, failed: [{ name, url, runId }], pending }`. It rolls
  up the checks of the head with the rules of `summarizeChecks`: `failure` only once nothing is
  pending, `runId` is the Actions run for `gh run`. `no-checks` is reported only once `graceMs`
  (default 300000) has passed since the wait's first check; before that, no checks keeps waiting. A
  pull request that closes or merges before CI finishes is `closed`.
- `waitChecks` with `requiredChecks: ['Quality and package', 'test (22)']` also waits for named
  checks to exist. The rollup covers only the checks GitHub has registered so far: right after a
  push, a fast check can roll up as success before slower workflows register. Naming the checks that
  must exist stops the wait from trusting that rollup. The names add to the rollup and never filter
  it: every registered check still counts, and a failure of an unnamed check is still `failure`.
  Each name is matched exactly against a check run (usually the job name, with any matrix suffix
  such as `test (22)`) or a commit status context, as the rollup shows them; a workflow name does
  not match. `success` needs a check of every name and a passing rollup, where a skipped or neutral
  check run passes as usual. A name that has not registered is listed in `pending` after the
  registered pending checks; it has no run yet, so do not pass it to `gh run`. `failure` still ends
  the wait as soon as every registered check has completed and one failed, even while a required
  check is missing. Once nothing registered is pending and `graceMs` has passed with a required
  check still missing, the wait ends with `no-checks`, the missing names in `pending`. A wrong name
  therefore never ends in `success`, only in `no-checks`, `timeout` or another check's `failure`.
  `graceMs` is measured from the wait's first check, so a chained workflow (one that a
  `workflow_run` trigger starts after other checks complete) may need a larger `graceMs`. While the
  wait runs, its saved note (the step's `wait.note` in `workflow inspect --json`) also lists the
  missing names in `missing`, apart from `pending`, which the note cuts at 40 names. Order and
  duplicates do not matter, and an empty list is the same as none.
- `waitPr` returns `{ status, headRefOid, mergeCommit }`. `until: 'merged'` ends at a merge, at a
  close, or as soon as the head leaves `sha`; `until: 'closed'` waits through pushes for any close.
  A pull request closed without merging is `closed` at once with either. `merged` requires the
  merged head to be `sha`; a merge of another head is `head-moved`.
- `waitReview` returns
  `{ status, headRefOid, by: [{ name, status, detail }], untriagedThreads, openAlerts }`. Once every
  reviewer has a final verdict, the same check reads the review threads, the viewer and the open
  code-scanning alerts on `refs/pull/N/merge`: `untriagedThreads` holds the IDs of unresolved
  threads whose last comment is not the authenticated viewer's, and `openAlerts` the alert numbers.
  `status` is `findings` when any reviewer found something, else `error` when any failed, else
  `clean`. A pull request that closes before every reviewer is final is `closed`.

### Head pinning and stale views

No wait reports `success`, `clean` or `merged` for a SHA other than `sha`. Every check reads the
pull request's head first. A different head ends the wait with `head-moved` and that head in
`headRefOid`, before any check or reviewer rule runs. `waitChecks` also ignores a check rollup that
GitHub still reports for another commit, and keeps waiting.

Right after a push GitHub can report the previous head for a while. `staleGraceMs` (default 0,
strict) gives `waitChecks` and `waitReview` a window, measured from the wait's first check, in which
a head that `sha` descends from is a stale view: the wait asks GitHub's compare API
(`gh api repos/O/R/compare/HEAD...SHA`) and keeps waiting when it says `ahead`. Any other head, or
any different head after the window, is `head-moved`. A stale view never yields a result.

After a rebase, `sha` does not descend from the head its push replaced, so that head would end the
wait at once. Pass it as `previousHead` (a full SHA, with a positive `staleGraceMs`) and it is a
stale view inside the window too, without a compare:

```ts
const ci = await gh.waitChecks(ctx.id('ci', sha), {
  pr,
  sha,
  timeoutMs: 3_600_000,
  staleGraceMs: 90_000,
  previousHead: leasedHead, // the SHA of --force-with-lease=BRANCH:SHA
});
```

A `previousHead` equal to `sha`, as when the push changed nothing, is the same as none.

### Tolerance

Each wait tolerates `tolerate` (default 5) consecutive transient errors, so one 502 does not end it.
The classification uses typed facts, never message text: a gh process failure or timeout, output
that is not JSON (a dropped connection, an unclosed paginated array), a nonzero exit with an error
body, and an `observeTimeoutMs` expiry are transient. A 401 or 404 body or a GraphQL `NOT_FOUND`
error, an output cap overflow, JSON that fails the schema with exit 0, an
`IncompleteCollectionError` and a reviewer that throws fail the wait at once. A tolerated error
keeps the wait's note, so a reviewer's debounce survives it. `every` defaults to
`{ initialMs: 30000, maxMs: 120000 }` for `waitChecks` and `waitPr` and 30000 for `waitReview`,
whose `observeTimeoutMs` defaults to 120000 because it makes several reads per check.
`maxOutputBytes` (default 1 MiB) applies to each read; raise it for pull requests with very many
comments.

### Reviewers

`waitReview` waits for `ReviewerBot` adapters. Each one names a `login` and the `reads` it needs
(`comments`, `reviews`, `reactions` and `alerts`; default the first three). On every check the wait
reads the union of what unfinished reviewers need and calls each one's `observe(activity, context)`
with only its own login's comments, reviews and reactions (times in epoch milliseconds), the pull
request's head, state and checks (null while the rollup belongs to another commit), and the alerts
when declared. `observe` returns `{ status, note?, detail? }`: `pending` or `running` keeps waiting;
`clean`, `findings` and `error` are final and sticky, so a final reviewer is not observed again. The
check that sees the last verdict only commits the verdicts to the wait's note; the next check, one
`every` later, reads the review threads, the viewer and the open alerts and ends the wait, so a
tolerated error in those reads never observes a reviewer again. `note` is kept for the reviewer's
next check, in the wait's checkpointed note, so it survives suspend and tick; `detail` appears in
`by`.

- `codexReviewer()` follows `chatgpt-codex-connector[bot]`. A review on `sha` after `since` is
  `findings`; a +1 reaction after `since` is `clean`; a usage-limit notice after `since` is `error`;
  when the latest summary comment was updated after `since` and has rows for `sha`, all of them
  count (such as a Code Review and a Security Review row): any failed or cancelled row is `error`,
  any row not yet `Completed` is `running`, and rows that are all `Completed` are `clean` only when
  the previous check saw the same completed rows on the same summary update, because Codex posts its
  findings right after updating the summary and may add a row (such as a Security Review) after an
  earlier one completes; an eyes reaction is `running`. "After `since`" allows 5 seconds of clock
  skew. Take `since` at or after the push of `sha`: the +1 reaction carries no SHA.
- `codeqlReviewer({ settleMs = 60000, checkName = 'CodeQL' })` waits for the `checkName` check on
  the head to complete (with any conclusion), then keeps reading the open alerts for `settleMs`,
  because alerts land shortly after the check, and reports `findings` with their numbers or `clean`.
  The settle start lives in the note; the observer never sleeps. Code scanning that is not enabled,
  or needs Advanced Security, is `clean` at once (detail `unavailable`). GitHub's
  `no analysis found` may only mean the first analysis has not published, so it follows the same
  check and settle rules, and is `clean` (detail `unavailable`) only if GitHub still says so after
  the settle window, or when the head's checks hold no `checkName` check and have all been complete
  for `settleMs`. CodeQL publishes that check only after its analysis job finishes, so a running job
  keeps it `pending`. The default `checkName` is the code-scanning results check that GitHub
  publishes after the analysis is uploaded (the check run named `CodeQL` in the rollup), not the
  Actions job that runs the analysis (such as `Analyze JavaScript and TypeScript`), which it does
  not wait for by name; a different scanning tool needs its own `checkName`.

A custom reviewer is a plain object; core needs no change:

```ts
const lint: ReviewerBot = {
  name: 'lint',
  login: 'lint-bot[bot]',
  reads: ['comments'],
  identity: { lint: 1 },
  observe: (activity, { sha }) =>
    activity.comments.some((comment) => comment.body.includes(sha))
      ? { status: 'clean' }
      : { status: 'pending' },
};
```

Keep `observe` a pure decision: no I/O, clock or context operations. `context` carries `sha`,
`since`, `now` and the reviewer's `previous.note`.

### Identity and the clock

A wait's identity is its input (repository, `pr`, `sha`, `graceMs`, `staleGraceMs`, `previousHead`
when given, `requiredChecks` when given, sorted and without duplicates, `until`, `since`, and each
reviewer's name, login, reads and `identity`), its result schema, its spacing and an internal
versioned identity such as `{ helper: 'github.waitChecks', version: 2 }` in place of the observer's
source text, so the helper's code formatting or loader cannot strand a waiting run. Each kind of
wait has its own version: `waitChecks` and `waitReview` are at 2 since they judge the latest run of
each check, and `waitPr` is at 1. A reviewer without `identity` contributes the SHA-256 of its
`observe` source instead. Policy stays out: `tolerate`, `observeTimeoutMs`, `maxOutputBytes` and the
time bound's policy fields may change on resume. A later quiet-choir version that changes a wait's
meaning bumps its version, which makes every recorded wait of that kind, open or completed, refuse
to resume with "wait changed"; start a new run or use a new wait ID.

Observers have no run clock, so the grace, the stale grace and the CodeQL settle are measured with
the wall clock from the wait's first check, kept in its note; `RunOptions.clock` does not move them.
In a dry run they are measured on the virtual time of the rehearsed checks instead.

### Rehearsal

Under `--dry-run` the reads are synthesized, and a synthesized head never equals `sha`, so a
rehearsed `waitChecks`, `waitReview` or `waitPr` with `until: 'merged'` reports `head-moved` (and
`until: 'closed'` suspends at its first check); quiet-choir does not special-case rehearsals. To
rehearse another path, answer the wait's reads with
[exec fixture rules](rehearsal.md#command-fixtures) that match the wait's ID and each read's `op`,
with the raw `gh` response as `json`:

| `op`                                              | Read by                                                           | Response                                                                                                    |
| ------------------------------------------------- | ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `pr.head`                                         | every check of `waitChecks` and `waitReview`                      | `{ data: { repository: { pullRequest } } }` with `number`, `state`, `headRefOid` set to `sha` and `commits` |
| `repo.compare`                                    | both, for another head within `staleGraceMs`                      | `{ status }`                                                                                                |
| `issue.comments`, `pr.reviews`, `issue.reactions` | `waitReview`, when a reviewer reads them                          | a JSON array                                                                                                |
| `codeScanning.alerts`                             | `waitReview`, when a reviewer reads alerts, and in its last check | an alert array, or a GitHub error body with `code: 1`                                                       |
| `pr.reviewThreads`, `repo.info`                   | the last check of `waitReview`                                    | an array of pages; one object                                                                               |
| `pr.state`                                        | every check of `waitPr`                                           | `{ data: { repository: { pullRequest } } }` with `state`, `headRefOid` and `mergeCommit`                    |

For example, `{ "step": "review", "op": "codeScanning.alerts", "json": [] }`. `waitReview` makes its
last check after every reviewer is final. When a rule must answer the checks differently, add
`call`, which then counts only the reads of that `op`.

A rehearsed wait gets [five checks](rehearsal.md#repeated-poll-checks), back to back, and its
windows pass on their virtual time. With the default spacing, `codeqlReviewer` settles on the third
check, after 60 seconds, and the wait ends on the fourth; `waitChecks` reports `no-checks` on the
fifth, after 330 seconds. A longer window or a shorter `every` can leave the wait open after five
checks, so the rehearsal suspends.

## Writes

| Write                                                       | gh calls: reads, then writes                                                                                                                                                                                                                                                | Result                                                                                                     |
| ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `comment(id, { number, body })`                             | Every comment (`gh api --paginate .../issues/N/comments`); `POST repos/O/R/issues/N/comments`                                                                                                                                                                               | `{ id, url, created }`                                                                                     |
| `thread.reply(id, { threadId, body, resolve? })`            | The thread with every comment (`gh api graphql --paginate --slurp`); `addPullRequestReviewThreadReply`; `resolveReviewThread`                                                                                                                                               | `{ comment: { id, url }, created, resolved }`                                                              |
| `issue.create(id, { title, body, labels?, parent?, key? })` | With `parent`, the parent's node ID and sub-issue count first; the viewer; the viewer's issues, newest first, page by page; `POST repos/O/R/issues`; with `parent`, `addSubIssue` unless the parent is full (an issue found by its marker or key has its parent read first) | `{ number, url, nodeId, created, parent }`; with `key`, also `parentConflict`                              |
| `issue.close(id, { number, comment?, reason?, ifState? })`  | The issue's state; with `comment`, every comment and `POST .../comments`; `PATCH repos/O/R/issues/N` with `state: 'closed'` and `state_reason`                                                                                                                              | `{ number, state, stateReason, acted, comment }`                                                           |
| `issue.reopen(id, { number, comment?, ifState? })`          | As `close`, with `state: 'open'`                                                                                                                                                                                                                                            | `{ number, state, stateReason, acted, comment }`                                                           |
| `issue.edit(id, { number, title?, body?, expectBody? })`    | The issue's title and body; `PATCH repos/O/R/issues/N` with the fields that differ                                                                                                                                                                                          | `{ number, edited, reason, changed }`                                                                      |
| `issue.addLabels(id, { number, labels })`                   | The issue's labels; one `POST repos/O/R/issues/N/labels` with the given ones it lacks                                                                                                                                                                                       | `{ number, labels, acted }`                                                                                |
| `issue.removeLabels(id, { number, labels })`                | The issue's labels; `DELETE repos/O/R/issues/N/labels/NAME` for each given one it has                                                                                                                                                                                       | `{ number, labels, acted }`                                                                                |
| `label.ensure(id, { name, color?, description? })`          | `GET repos/O/R/labels/NAME`; when GitHub answers 404, `POST repos/O/R/labels`                                                                                                                                                                                               | `{ name, created }`                                                                                        |
| `alert.dismiss(id, { number, comment, reason? })`           | `GET repos/O/R/code-scanning/alerts/N`; `PATCH` of the same path                                                                                                                                                                                                            | `{ number, state, reason, dismissed }`                                                                     |
| `pr.create(id, { head, base, title, body, draft? })`        | Every pull request for the head, any base (`gh api --paginate .../pulls?head=OWNER:HEAD&state=all`); the marker is searched across bases, open ones narrowed to the base; `POST repos/O/R/pulls`                                                                            | `{ number, url, nodeId, state, created }`                                                                  |
| `pr.edit(id, { number, expectHead, title?, body?, base? })` | `GET repos/O/R/pulls/N`; `PATCH` of the same path with the fields that differ                                                                                                                                                                                               | `{ number, edited, reason, head, changed }`                                                                |
| `pr.close(id, { number, comment? })`                        | `GET repos/O/R/pulls/N`; with `comment`, every comment and `POST .../issues/N/comments`; `PATCH repos/O/R/pulls/N` with `state: 'closed'`                                                                                                                                   | `{ number, state, acted, comment }`                                                                        |
| `pr.merge(id, { number, sha, method?, base?, guards? })`    | `GET repos/O/R/pulls/N`; its [`guards`](#merging); `PUT .../pulls/N/merge -f merge_method=METHOD -f sha=SHA`; after a merge, the pull request until it reports merged; after a refusal, the pull request once; [stacks](#merging) differ                                    | `{ merged: true, number, mergeCommit, head, acted }` or `{ merged: false, number, reason, head, message }` |
| `checks.rerunFailed(id, { sha, attempt?, attempts? })`      | Every workflow run of the commit (`gh api --paginate --slurp .../actions/runs?head_sha=SHA`); `POST .../actions/runs/ID/rerun-failed-jobs` per run; the runs until each rerun shows                                                                                         | `{ rerun, skipped, confirmed }`                                                                            |

Each write is exactly one `ctx.step` under your ID, so it leaves one step record, and a completed
write replays its result without calling gh. Its callback runs every gh command through the step's
`context.exec.json`: the commands are not steps of their own, and every attempt of the step runs
them again, reads first. A request body (a comment, a title, a state change) goes to gh as JSON on
stdin (`gh api ... --input -`), never in argv, so it never shows in a process listing, never meets
the per-argument size limit, and never triggers gh's `@file` expansion. `HOST/OWNER/REPO` adds
`--hostname HOST` right after `gh api` in every command. Arguments are validated before the step
opens: numbers are positive integers, bodies, titles, labels and branch names nonempty strings
without NUL, SHAs the full 40 lowercase hex characters, branch names free of `:` (no `OWNER:BRANCH`
heads), and `ifState`, the reasons, `method` and `attempt` one of their documented values.

`close` and `reopen` take `ifState`, the state the issue must be in for the op to act: `open` for
`close` and `closed` for `reopen`, the defaults and the only accepted values (the opposite one
throws before the step opens). `close`'s `reason` is `completed` (default) or `not_planned`.

### Markers

A write that creates something (a comment, a reply, an issue or a pull request) carries a marker, an
HTML comment appended to the body after a blank line:

```text
Landed in #9.

<!-- quiet-choir:RUN_ID/STEP_ID -->
```

`RUN_ID/STEP_ID` is the step's idempotency key: the run ID and the full step ID, scope prefixes
included (`<!-- quiet-choir:nightly/round-2/note -->` for `note` inside
`ctx.scope('round-2', ...)`). It contains no environment value, token, timestamp or attempt number,
and the allowed ID characters cannot end the comment early. Before writing, the step searches for
the exact, full marker (so `run/a` never matches `run/a2`); a retry or resume of the same step finds
the comment, reply or issue an earlier attempt created, even when that attempt crashed after GitHub
committed the write and before its checkpoint.

- GitHub does not render HTML comments, so readers do not see the marker, but it is visible in the
  raw body, the API and the edit view. A body that leaves a code fence open would show it as text.
- A fork starts a new run ID, so a fork posts again any write its source started but did not
  complete; completed writes are reused from the source as data.
- A human who edits the marker out of a body, or deletes the comment or issue, defeats it: the next
  attempt of a step that has not completed writes again.
- The body with its marker must fit GitHub's 65536-character limit; a body that is too long throws a
  plain Error before any write.

#### Keys: finding an issue from another run

The marker holds the run ID, so a run started again under a new ID does not find what the earlier
run filed. Give `issue.create` a `key` to find it: a name you choose for the issue, the same in
every run, that enters the body in a second hidden comment.

```ts
const filed = await gh.issue.create('file', {
  title: 'Write the 1.4 release notes',
  body: 'Summarize the merged pull requests.',
  key: 'release-notes/1.4',
});
```

```text
<!-- quiet-choir-key:release-notes/1.4 -->
<!-- quiet-choir:RUN_ID/STEP_ID -->
```

The step still looks for its own marker first, in any state. Otherwise an open issue with the exact
key is returned with `created: false`. A closed one is passed over, so work can be filed again after
it is closed. When the found issue already has another parent than `parent`, the result has
`parent: null` and `parentConflict: { number, repository }`; without a `key` that throws. A key is 1
to 200 letters, digits, `.`, `_`, `:`, `/` and `-`, starting with a letter or digit.

- Derive the key from what the issue is, such as the ticket and the exact title, not from its
  position in a list that an agent may write differently next time.
- Only issues opened by the same `gh` account count, and an issue filed without the key, by hand or
  by an earlier version of your workflow, is not found.
- A key marker edited out of the body defeats it.
- A found issue is returned as it is: its title, body and labels are not updated.
- Two runs that file the same key at the same moment can both miss and file it twice.

### A parent that is full

GitHub allows 100 sub-issues per parent. `issue.create` reads how many the wanted `parent` has,
closed ones included. When it has 100, the issue is filed or found as usual but not linked, and the
result has `parent: null` (with a `key`, also `parentConflict: null`). That is an outcome to handle,
not a failure: GitHub would refuse the link on every retry. For an epic, add the issue to its
checklist with `gh.issue.edit`: it is then one of the epic's
[checklist tickets](#checklist-tickets-that-are-not-sub-issues).

### Guarantees

Every op names its class in the table below:

- **Reconciled**: it finds its own earlier write, by its marker or by the state it left, so a retry
  or resume after a crash between GitHub's commit and the checkpoint does not write again.
- **Conditional (check-then-act)**: it reads the current state and writes only when it still needs
  to. GitHub offers no `If-Match` on issue state, bodies or pull request fields, and resolving a
  thread, dismissing an alert or rerunning a run does not check a version, so a change by someone
  else between the read and the write is not detected.
- **Conditional (atomic)**: GitHub checks the precondition in the same request, a compare-and-set.
  Only the merge has one: `PUT .../merge` (`.../merge-async` for a stacked pull request) with `sha`
  merges only while the head is that SHA.
- **At-least-once**: repeated on every attempt. No op here is; a write of your own through
  `ctx.exec` or a step of your own is, unless it reconciles.

| Op                            | Guarantee                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Not covered                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `comment`                     | Reconciled: reads every comment and posts only when none carries the marker.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | A marker removed by an edit, or a deleted comment, lets a rerun post again.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `thread.reply`                | Reconciled reply: the same marker search over every comment of the thread. Conditional (check-then-act) resolve: only when wanted and the thread read reported `isResolved: false`.                                                                                                                                                                                                                                                                                                                                                                                                                                              | `resolveReviewThread` has no compare-and-set: someone resolving or unresolving the thread between the read and the mutation is not detected. `resolve: false` never unresolves.                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `issue.create`                | Reconciled by the marker over the viewer's issues in the repository (the REST list, not search, whose index lags). The wanted `parent` is read before anything else, so a `parent` that does not exist or is a pull request throws before any write. A new issue is linked at once. A found issue's parent is read: none links it, `parent` already is a no-op, another parent throws without any write (with a `key`, it is returned as `parentConflict`). A `parent` that already has 100 sub-issues gets no link, and the result has `parent: null`. A `key` also finds an open issue that another run or step filed with it. | The list is assumed to show an issue right after it is created; GitHub documents no consistency guarantee for it. A miss scans every issue the viewer created there. Reconciliation assumes the same `gh` account across attempts and resumes: a retry or resume after authentication switches to another account does not see the earlier account's marked issue and can create a duplicate. So can two runs that file one `key` at the same moment. A found issue's title, body and labels are not updated. An issue is never moved to another parent, and cross-repository parents are not supported. |
| `issue.close`, `issue.reopen` | Conditional (check-then-act): reads the state and acts only when it matches `ifState`; otherwise returns `acted: false` with no write. The optional comment is reconciled and posted before the state change, so a crash after the change cannot lose it.                                                                                                                                                                                                                                                                                                                                                                        | No `If-Match`: a state change by someone else between the read and the `PATCH` is not detected, and the `PATCH` applies anyway.                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `issue.edit`                  | Conditional (check-then-act): reads the title and body and sends one `PATCH` with the fields that differ, only while the body is still `expectBody` (or a `body` already in place); otherwise returns `reason: 'body-changed'` with no write. After a committed edit nothing differs, so a retry sends nothing.                                                                                                                                                                                                                                                                                                                  | No `If-Match`: an edit by someone else between the read and the `PATCH` is not detected and is overwritten. A concurrent title change is overwritten too.                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `issue.addLabels`             | Conditional (check-then-act): reads the labels and adds only the given ones the issue lacks; with all of them it returns `acted: false` with no write.                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | A label removed by someone else after the read is not added back.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `issue.removeLabels`          | Conditional (check-then-act): reads the labels and sends one `DELETE` for each given label the issue has; with none of them it returns `acted: false` with no write. A label someone else removed since the read (a 404) is success. A missing issue throws.                                                                                                                                                                                                                                                                                                                                                                     | A label added again by someone else between the read and the `DELETE` is removed.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `label.ensure`                | Conditional (check-then-act): reads the label and creates it only when GitHub answers 404; an existing one is returned with `created: false`, its colour and description untouched.                                                                                                                                                                                                                                                                                                                                                                                                                                              | One created by someone else between the read and the `POST` makes GitHub answer 422 and fails the attempt. Writes have no default retry, so pass one: its read finds the label.                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `alert.dismiss`               | Conditional (check-then-act): reads the alert and dismisses it only when it is neither `dismissed` nor `fixed`; otherwise returns `dismissed: false` with no write.                                                                                                                                                                                                                                                                                                                                                                                                                                                              | No compare-and-set: a dismissal or reopening by someone else between the read and the `PATCH` is overwritten.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `pr.create`                   | Reconciled: lists every pull request for the head in any state and into any base, returns the one carrying the marker (even if retargeted), else an open one into the base (whoever opened it, unchanged), and posts only when there is neither, so a step never opens a second pull request even after its first was closed.                                                                                                                                                                                                                                                                                                    | GitHub allows one open pull request per head and base: one opened by someone else between the list and the `POST` makes GitHub answer 422 and fails the attempt, and the retry returns it. The list is assumed to show a new pull request at once. A marker edited out, for example by a `pr.edit` body, before the step completes defeats it. Same-repository heads only.                                                                                                                                                                                                                               |
| `pr.edit`                     | Conditional (check-then-act): reads the pull request and sends one `PATCH` with the fields that differ, only when it is open and its head is `expectHead`; after a committed edit nothing differs, so a retry sends nothing.                                                                                                                                                                                                                                                                                                                                                                                                     | No `If-Match`: a push or an edit by someone else between the read and the `PATCH` is not detected, and a concurrent change to the same field is overwritten.                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `pr.close`                    | Conditional (check-then-act): reads the pull request and closes it only while it is open; otherwise returns `acted: false` with its state and no write. The optional comment is reconciled and posted before the close. One merged between the read and the `PATCH` is reported as `merged`.                                                                                                                                                                                                                                                                                                                                     | The head is not checked: commits pushed since the caller looked do not stop the close.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `pr.merge`                    | Conditional (atomic): the `PUT` carries `sha`, and GitHub merges only while the head is that SHA. Reconciled by its read: merged at `sha` returns the merge commit with no second `PUT`; merged at another head throws. The asynchronous merge of a stacked pull request is pinned the same way and requested only for the lowest open one.                                                                                                                                                                                                                                                                                      | Readiness that no `base` or `guards` names is the caller's; GitHub enforces only branch protection. The guards are read just before the `PUT`, not with it, so a thread or a check that changes in between is not seen. A merge at `sha` by someone else also returns `merged: true` (with `acted: false`). A merge GitHub accepted but never reported within 20 reads throws, and the retry finds it. A change to the stack between its read and the asynchronous request is not detected.                                                                                                              |
| `checks.rerunFailed`          | Conditional (check-then-act) on the attempt baseline: a run in `attempts` is rerun only when it is a completed failure at exactly its baseline, any other run when it is a completed failure at or below `attempt`; a run past its baseline was rerun already (by this step before a crash, by someone else or by an earlier round) and is skipped.                                                                                                                                                                                                                                                                              | A rerun of the same run started by someone else between the list and the `POST` is not detected; GitHub refuses to rerun a running workflow with an HTTP error, which fails the attempt, and the retry skips the run. A run not in `attempts` and below the scalar baseline that this step reran before a crash and that failed again before the retry is rerun again; a run in `attempts` is never rerun twice, so list every run whose attempt differs from `attempt`. Only conclusion `failure` is rerun, not `cancelled` or `timed_out`. Confirmation is best effort.                                |

Reactions, and comment edits and deletions, are not provided; run through `ctx.exec` or a step of
your own they stay at least once. `issue.edit` and `pr.edit` set their fields rather than append to
them, so repeating one is harmless. `pr.edit` is conditional on the pull request's head and state,
not on its fields.

`acted`, `created`, `dismissed`, `edited` and `rerun` describe the attempt that returned, not the
step: after a crash past the state change, the retry finds the issue already closed and returns
`acted: false` (and `comment: null`) although an earlier attempt of the same step closed it. Read
the state fields (`state`, `stateReason`, `resolved`) for the outcome.

`issue.create` reads the parent's node ID when `parent` is given, then the viewer, then one page of
100 of the viewer's issues per command, newest first, so the issue a crashed attempt just created is
on the first page; pull requests in the list are skipped. A create that finds nothing reads every
page: an account that has opened thousands of issues in the repository pays one command per hundred.
Raise `maxOutputBytes` (1 MiB per command by default) when those issues have long bodies. The scan
is limited to the viewer's issues because a miss would otherwise page through every issue and pull
request in the repository; the price is that it assumes one `gh` account across attempts and resumes
(see the table above).

`issue.edit` needs `title`, `body` or both. A new `body` replaces the whole body, so it comes with
`expectBody`, the body it was made from: when the issue's body is neither of the two, someone else
edited it, and the op changes nothing and returns `reason: 'body-changed'`. Read the body again
under a new ID and redo the edit. An issue without a body reads as `''`, which `expectBody` accepts;
a title-only edit takes no `expectBody`. This is how to append a line once:

```ts
const line = `- [ ] #${String(filed)} ${title}`;
for (let round = 1; round <= 3; round++) {
  const { body } = await gh.issue.view(ctx.id('epic', round), { number: epic });
  if (body.split(/\r?\n/).includes(line)) break;
  const next = { number: epic, body: `${body}\n${line}`, expectBody: body };
  if ((await gh.issue.edit(ctx.id('list', round), next)).reason === null) break;
}
```

When someone else edits the body in all three rounds, the loop ends and the line is not added. Check
for that if the line matters.

`issue.addLabels` and `issue.removeLabels` compare names without case, as GitHub does, and their
result lists the labels this attempt changed. Make sure a label exists before adding it:
`label.ensure` creates a missing one with `color` (six hexadecimal digits without `#`) and
`description` (at most 100 characters), and never changes one that exists.

`alert.dismiss` sends GitHub's reason: an explicit `reason` (`false positive`, `used in tests` or
`won't fix`) wins; otherwise it is `used in tests` when the alert's most recent instance is in a
test-only path (a directory segment `test`, `tests` or `__tests__`, or a file ending in `.test` or
`.spec` plus `.js`, `.ts`, `.cjs`, `.mjs`, `.cts` or `.mts`) and `false positive` otherwise,
including an alert without a path. `alertDismissReason(path, reason?)` exports the rule. The comment
is truncated to GitHub's 280 characters, on a code-point boundary.

### Pull requests

`pr.create(id, { head, base, title, body, draft? })` opens a pull request from `head`, a branch in
the same repository, into `base`; a head with an `OWNER:` prefix throws, since cross-fork pull
requests are not supported. It lists the pull requests for that head in every state and into every
base, with an owner-qualified, URL-encoded `head` filter (a fork's branch of the same name never
matches; there is no `base` filter, which GitHub applies to the current base), and decides in this
order: a pull request carrying the step's marker, in any state and into any base (so a retargeted
one still matches), is returned; else an open one into `base`, whoever opened it, is returned
unchanged (change it with `pr.edit`); else it posts, with the marker appended to `body` and the
request on stdin. Only a `POST` sets `created: true`.

`pr.edit(id, { number, expectHead, title?, body?, base? })` needs at least one field and the full
head SHA you expect. It reads the pull request and returns `edited: false` with `reason: 'closed'`
for a closed or merged one, or `reason: 'head-moved'` when the head is not `expectHead`, without a
write. Otherwise it sends one `PATCH` with only the fields that differ and lists them in `changed`;
when none differs it sends nothing (`edited: false`, `reason: null`). A body is sent as given,
without a marker, so replacing the body of a pull request `pr.create` opened drops its marker; that
is harmless once the create step has completed, since a completed step replays from its checkpoint.

`pr.close(id, { number, comment? })` closes an open pull request without merging it. A closed or
merged one returns `acted: false` and its `state` (`closed` or `merged`) with no write.

### Merging

`pr.merge(id, { number, sha, method?, base?, guards? })` merges at exactly the full head SHA `sha`,
with `method` `squash` (default), `merge` or `rebase`. `base`, when given, is the base branch the
merge expects. It reads the pull request first:

| Read or response                                      | Result                                                         |
| ----------------------------------------------------- | -------------------------------------------------------------- |
| Merged at `sha`                                       | `merged: true` with its merge commit, `acted: false`; no `PUT` |
| Merged at another head                                | Throws, naming both SHAs; never reported as `merged: false`    |
| Closed without merging                                | `merged: false`, `reason: 'closed'`; no `PUT`                  |
| Open at another head                                  | `merged: false`, `reason: 'head-moved'`; no `PUT`              |
| Open at `sha` into a base other than `base`           | `merged: false`, `reason: 'base-changed'`; no `PUT`            |
| Open at `sha`: the `PUT` succeeds                     | `merged: true`, `acted: true`, after the confirmation below    |
| The `PUT` answers 409 (the head moved since the read) | `merged: false`, `reason: 'head-moved'`, GitHub's message      |
| The `PUT` answers 405                                 | `merged: false`, `reason: 'not-mergeable'`, GitHub's message   |
| The `PUT` answers 403 for a stacked pull request      | An asynchronous merge, or `'not-mergeable'`; see below         |
| Any other refusal                                     | Throws with GitHub's message                                   |

Every attempt makes that first read, so a retry after a failed or interrupted attempt never merges a
pull request retargeted meanwhile, which a base check in an earlier, checkpointed step would miss.
After a refused `PUT` the step reads the pull request again, and that read wins: merged at `sha`
(say, by someone else) is success, and a closed pull request, a moved head or a changed base is
reported as such. `not-mergeable` covers what GitHub refuses with 405: merge conflicts, failing
required checks or reviews, a draft, or a branch protected by a merge queue, which the REST merge
does not bypass. Any other 403, a 404 or 422, or an error body without a `status`, as some GitHub
Enterprise Server versions send, throws instead: the step never claims a pull request is not
mergeable without GitHub saying so. A `PUT` that leaves no JSON (a dropped connection) fails the
attempt, and the retry's first read finds the merge if GitHub committed it.

The merge is `gh api -X PUT repos/O/R/pulls/N/merge -f merge_method=METHOD -f sha=SHA`, never
`gh pr merge`, `--auto` or a merge queue: `gh pr merge` may enable auto-merge or enqueue the pull
request, which would land it later without your checks. Unlike the other writes, its two fields go
in argv rather than on stdin: both are validated tokens (a method name and a 40-character SHA),
never free text, and the SHA stays visible in the process listing and the rehearsal report. After
GitHub accepts the merge, the step reads the pull request until it reports merged, at most 20 reads
3 seconds apart with the first at once, so a following read sees it merged; if it never does, the
step throws, and the retry finds the merge. Cancelling the run stops the wait.

A pull request in a GitHub-native stack merges only through the asynchronous endpoint (#747): the
synchronous `PUT` answers 403 ("Use the asynchronous merge endpoint instead"). An asynchronous merge
also merges the open pull requests below it, whose heads nobody pinned, so on that answer the step
reads the pull request again with its `stack` and goes on only for the lowest open one, which is the
one that targets the base of the stack. Any other is `merged: false` with `reason: 'not-mergeable'`
and a message that says to merge those below it first; when GitHub reports no `stack`, the step
throws. For the lowest it requests `PUT repos/O/R/pulls/N/merge-async` (API version 2026-03-10) with
the same method and `sha` and `merge_action=direct_merge`, polls `GET …/merge-async/<uuid>` (the
first poll at once, then every 5 seconds, up to 120 polls) and confirms the merge with the reads
above, so the result has the same shape. A `failed` or `enqueued` result is `merged: false` with
`reason: 'not-mergeable'` and GitHub's message, unless the read finds the pull request merged,
closed, moved or retargeted. Any other answer (an HTTP error, an unknown status) throws after that
read, as does a request still pending after the polls. The recommended retry then asks again, unless
GitHub answered with a final 4xx (see [Policy and identity](#policy-and-identity)). A 409 that names
a pending request polls that request.

`guards` names what else must hold right before the merge. Every attempt reads it again, so a retry
or a resume never merges on what an earlier attempt read:

| Guard                                      | Refuses with                                                                                                                                                                                |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `checks: true` or `{ required: ['NAME'] }` | `reason: 'checks'`, a `state` and the names in `checks`: `failure` or `pending` checks of `sha`, `missing` required ones, or `stale` when GitHub still reports the checks of another commit |
| `threads: true`                            | `reason: 'threads'` and the `threads` that are unresolved and whose last comment is not the authenticated viewer's                                                                          |
| `alerts: true`                             | `reason: 'alerts'` and the open code-scanning `alerts` on `refs/pull/N/merge`                                                                                                               |

The guards are read in that order after the pull request, and the first one that does not hold ends
the step with `merged: false`, without a merge; its `message` says what it found in one line. A pull
request already merged at `sha` returns before them. Checks count by the rules of
[`summarizeChecks`](#reads). A commit without checks passes unless a name is required, and so does a
repository without code scanning. A guard does not wait: a pending check refuses, and an analysis
that has not run yet has no alerts, so wait with [`waitChecks` and `waitReview`](#waits) first. A
read that fails fails the attempt, so pass a `retry`. A refusal is a result like any other: to try
again later, merge under a new ID. An asynchronous merge that an earlier attempt requested is not
withdrawn when a guard refuses the next attempt. A guard with any other name throws before the step
opens, and so does a `guards` object that asks for nothing.

Any other readiness is the caller's policy. Without `guards`, so are the review threads, the open
alerts and the checks: read them on the same `sha` before merging. See the
[land example](#land-example).

### Rerunning failed runs

`checks.rerunFailed(id, { sha, attempt?, attempts? })` reruns the failed jobs of the workflow runs
of the commit `sha`. It lists every run of the commit (complete or throw: a list with fewer distinct
run IDs than GitHub's `total_count` throws `IncompleteCollectionError`, and GitHub returns at most
1000 runs for a commit), reruns each completed run with conclusion `failure` whose `run_attempt` is
at or below the baseline `attempt` (`POST .../actions/runs/ID/rerun-failed-jobs`, one per run), and
reports runs past the baseline that failed again or are still running in `skipped`.

`attempt` is the run attempt you saw failing, a positive integer and part of the step's input: 1
(the default) for the first round, 2 after the first round's reruns failed again, and so on. A run
past the baseline was rerun already, by this step before a crash, by someone else or by an earlier
round, so a retried or resumed step does not rerun it again, and a round never reruns what a later
attempt already covers. One scalar cannot describe runs that failed at different attempts. A run
below the baseline that this step reran before a crash, and that failed again before the retry or
resume, is still at or below the baseline and is rerun again.

`attempts` closes that window. It maps a workflow run ID to the attempt you saw that run fail, and
is part of the step's input. A run in the map is rerun only when it is a completed failure at
exactly its baseline, and is skipped (rerun already) once its attempt is past it, whether it failed
again or is running. A run not in the map follows `attempt` as above. Run 101 that failed at attempt
1 next to run 102 that failed at attempt 2 is `{ sha, attempt: 2, attempts: { 101: 1, 102: 2 } }`:
if the step crashes after both `POST`s and both runs fail again, the retry sees 101 at attempt 2 and
102 at attempt 3, both past their baselines, and reruns neither. A mapped run below its baseline
(GitHub never reports an attempt below one you observed) is left alone, and a mapped ID that is not
a run of the commit is ignored. Keys must be canonical positive integer run IDs (`101`, not `0`,
`01` or `abc`) and values positive integers; anything else throws before the step opens.

For the next round, build the map from the previous result: each rerun run will be at `attempt + 1`
when you next see it fail, and each skipped run already moved past the old baseline, so its reported
attempt is the one you will see fail. A retried or resumed step can report its own committed reruns
as skipped, so they must be carried over:

```ts
const next = Object.fromEntries([
  ...previous.skipped.map((run) => [run.id, run.attempt]),
  ...previous.rerun.map((run) => [run.id, run.attempt + 1]),
]);
```

A map cannot be derived from `waitChecks`: its failures carry a run ID but no run attempt.

Then the step reads the runs until every rerun one is queued, running or at a higher attempt, with
the bounds of the merge confirmation, so a following `waitChecks` does not read the failure it just
reran; `confirmed` is false when that never showed. A rerun step has no pull request: it reruns the
commit's runs of every workflow.

### Policy and identity

The third argument takes the same keys as a read: `timeoutMs` and `maxOutputBytes` apply to each gh
command of the write, and `retry` is the step's retry policy. There is no default retry; the writes
are safe to repeat, so pass `{ retry: { maxAttempts: 3, on: ['process', 'timeout'] } }`. That
repeats the failures that a new attempt can change:

- **`timeout`:** GitHub has not finished or does not show it yet, such as a merge or a close that is
  not reported, a pending asynchronous merge or a missing stack.
- **`process`:** gh failed. A merge, `label.ensure` and `issue.removeLabels` read some HTTP errors
  themselves; those are `process` too, except a 4xx other than 408, 409 and 429. Such a refusal is
  final and has kind `unknown`, like the error for a pull request merged at another head. A 403 is
  final too, although GitHub also uses it for rate limits: the status alone does not tell the two
  apart, and a retry after the default delay would not help.

Without `on`, the refusals are repeated as well. Kind `schema` is not covered: an incomplete
collection, or an HTTP error that the code-scanning read of the `alerts` guard gets. Add `'schema'`
to repeat those. A rerun on resume needs no policy: an unfinished write runs again and reconciles.

A write's identity is a version constant (`github.comment/1`, `github.thread.reply/1`,
`github.issue.create/1`, `github.issue.close/1`, `github.issue.reopen/1`, `github.issue.edit/1`,
`github.issue.addLabels/1`, `github.issue.removeLabels/1`, `github.label.ensure/1`,
`github.alert.dismiss/1`, `github.pr.create/1`, `github.pr.edit/1`, `github.pr.close/1`,
`github.pr.merge/2` and `github.checks.rerunFailed/2`), its input (the repository as
`HOST/OWNER/REPO` or `OWNER/REPO` and the normalized arguments, bodies included) and its result
schema, never the callback's source text or the policy. Changing a body or title under the ID of a
completed write refuses the resume like any changed step input; use a new ID. A later quiet-choir
version that changes an op's behaviour bumps its version. Each step records
`meta: { integration: 'github', op }`, so `workflow inspect` shows a failed or running write as
`github.comment`, `github.issue.close` and so on.

### Rehearsal

Under `--dry-run` the step callbacks run and their gh commands are synthesized, never spawned, so
the report's `commands` lists each write's reads and writes under its step ID (`parentStepId` is the
step, `outputSource` `synthesized`), with the write's argv but not its body. The response schemas
order their values so that synthesis takes the write path: a synthesized issue is open, a thread
unresolved, an alert open and an issue without a parent, and synthesized bodies never carry the
marker. A rehearsed `comment`, `thread.reply`, `issue.create`, `issue.close`, `issue.addLabels`,
`label.ensure` and `alert.dismiss` therefore list their writes; a rehearsed `issue.removeLabels`
finds none of the given labels and lists only its read; a rehearsed `issue.reopen` sees an open
issue and lists only its read, a rehearsed `issue.edit` with a literal `expectBody` lists only its
read and returns `body-changed`, and a rehearsed reply resolves only with `resolve: true`, since a
synthesized author is not a bot. The pull request writes rehearse the same way: a synthesized pull
request list holds one closed pull request without the marker, so a rehearsed `pr.create` lists its
`POST`; a synthesized pull request is open, so a rehearsed `pr.close` lists its `PATCH`; a
synthesized head is never a real SHA, so a rehearsed `pr.edit` or `pr.merge` lists only its read and
returns `head-moved`; and a synthesized workflow run is not a completed failure, so a rehearsed
`checks.rerunFailed` lists only its list read and reruns nothing. A write's commands carry no `op`,
so tell them apart by `argvPrefix` and `call`. Answer the reads with
[exec fixture rules](rehearsal.md#command-fixtures) to rehearse another path, such as the merge
`PUT`. Under `--harness fixture` a command that no rule matches runs for real, writes included,
unless the fixture file sets `"commands": "fixture"`.

### Write example

This step of a review loop replies to the threads it fixed, resolves the bot ones, and closes the
issue with a comment once the pull request has landed:

```ts
import { defineWorkflow, z } from 'quiet-choir';
import { github } from 'quiet-choir/github';

export default defineWorkflow({
  name: 'wrap-up',
  version: '1',
  input: z.object({
    repo: z.string(),
    issue: z.int().positive(),
    merged: z.string(),
    fixed: z.array(z.object({ threadId: z.string(), note: z.string() })),
  }),
  output: z.boolean(),
  async run(ctx, { repo, issue, merged, fixed }) {
    const gh = github(ctx, { repo });
    const policy = { retry: { maxAttempts: 3, on: ['process', 'timeout'] } } as const;
    for (const { threadId, note } of fixed)
      await gh.thread.reply(ctx.id('reply', threadId), { threadId, body: note }, policy);
    const closed = await gh.issue.close(
      'close',
      { number: issue, comment: `Closed by ${merged}.` },
      policy,
    );
    return closed.state === 'CLOSED';
  },
});
```

## Gate example

This gate waits for CI and the reviewers on one head, then decides what to do next. It replaces
`merge-down-pr`'s `await` subcommand.

```ts
import { defineWorkflow, z } from 'quiet-choir';
import { codeqlReviewer, codexReviewer, github } from 'quiet-choir/github';

export default defineWorkflow({
  name: 'gate',
  version: '1',
  input: z.object({ repo: z.string(), pr: z.int().positive(), sha: z.string() }),
  output: z.enum(['restart', 'stop', 'fix-ci', 'triage', 'land']),
  async run(ctx, { repo, pr, sha }) {
    const gh = github(ctx, { repo });
    const since = await ctx.now('since'); // taken after the push of sha
    const bound = { pr, sha, timeoutMs: 3_600_000, staleGraceMs: 60_000 };
    const [ci, review] = await Promise.all([
      gh.waitChecks('ci', bound),
      gh.waitReview('review', { ...bound, since, reviewers: [codexReviewer(), codeqlReviewer()] }),
    ]);
    const statuses = [ci.status, review.status];
    if (statuses.includes('head-moved') || statuses.includes('timeout')) return 'restart';
    if (statuses.includes('closed')) return 'stop';
    if (ci.status !== 'success') return 'fix-ci';
    if (review.status !== 'clean' || review.untriagedThreads.length || review.openAlerts.length)
      return 'triage';
    return 'land';
  },
});
```

## Land example

When the gate says `land` or `fix-ci`, this step merges at the gated head or reruns the failed runs,
once per round. The gate already waited for CI and the reviewers on `sha`. Every attempt of the
merge checks again that the pull request still targets `base`, that no check is red or pending, and
that no thread or alert has come in since.

```ts
import { defineWorkflow, z } from 'quiet-choir';
import { github } from 'quiet-choir/github';

export default defineWorkflow({
  name: 'land',
  version: '1',
  input: z.object({
    repo: z.string(),
    pr: z.int().positive(),
    sha: z.string(),
    base: z.string(),
    gate: z.enum(['fix-ci', 'land']),
    round: z.int().positive(),
  }),
  output: z.enum(['landed', 'rerun', 'restart', 'blocked']),
  async run(ctx, { repo, pr, sha, base, gate, round }) {
    const gh = github(ctx, { repo });
    const policy = { retry: { maxAttempts: 3, on: ['process', 'timeout'] } } as const;
    if (gate === 'fix-ci') {
      // Round N reruns the runs that failed at or below attempt N; pass `attempts` when the runs
      // failed at different attempts (see Rerunning failed runs).
      const rerun = await gh.checks.rerunFailed(
        ctx.id('rerun', sha, round),
        { sha, attempt: round },
        policy,
      );
      return rerun.rerun.length ? 'rerun' : 'blocked';
    }
    const guards = { checks: true, threads: true, alerts: true };
    const merge = await gh.pr.merge(
      ctx.id('merge', sha),
      { number: pr, sha, base, guards },
      policy,
    );
    if (merge.merged) return 'landed';
    return merge.reason === 'head-moved' ? 'restart' : 'blocked';
  },
});
```

## Runnable example

[`examples/patterns/github-snapshot.workflow.ts`](../examples/patterns/github-snapshot.workflow.ts)
makes all six reads for one pull request and returns its head SHA, CI state, code-scanning status,
linked issue, unresolved thread count and stacked pull requests. Reads after the pull request view
are keyed by its head SHA. Rehearse it first, then run it:

```sh
node bin/run.js workflow execute examples/patterns/github-snapshot.workflow.ts \
  --input '{"repo":"OWNER/REPO","pr":N}' --dry-run --json
node bin/run.js workflow execute examples/patterns/github-snapshot.workflow.ts \
  --input '{"repo":"OWNER/REPO","pr":N}' --json
```

The dry run lists five commands, because the synthesized closing issue's repository never equals the
synthesized repository name, so the issue read is skipped. A real run of a pull request that closes
an issue in the same repository makes all six reads.
