# 0048: An epic snapshot and a pure next-ticket selector

- Status: accepted
- Issue: #163 (slice D of #21, question 4: selection and dispatch recovery)
- Builds on: [0044](0044-gh-backed-github-reads.md) (complete-or-throw reads)
- Amended by: #357 (the opt-in `headRefPrefix` read; see the last Decision bullet), #688 (tickets
  only the checklist names) and #684 (a preferred ticket); see the amendments below

## Context

Burning down an epic one ticket per run needs two things: a complete view of the epic, and a
deterministic, explainable choice of the next ticket. The burn-down workflow written for epic #99
did both itself, in a helper script: it listed sub-issues over REST page by page, read every issue
and the blocked-by relations one command each (about 140 commands for #99), and chose with private
`parseChecklist`, `statusOf` and `pickNext` functions. None of that was reusable from a workflow,
replay-stable as one effect, or unit-tested against a recorded epic.

GitHub's GraphQL API can return the epic, its sub-issues (`subIssues`, `subIssuesSummary`), each
sub-issue's labels, assignees, blocked-by relations, linked pull requests
(`closedByPullRequestsReferences`, with `includeClosedPrs: true` for every state) and comments in
one query. A read-only probe of #99 returned 80 sub-issues and their comments in 687 KB.

## Decision

Add `gh.epic.snapshot(id, { number }, policy?)` to `quiet-choir/github`, and the pure functions
`nextTicket(snapshot, policy?)` and `outsideReferences(snapshot)`.

- **One exec.** The snapshot is exactly one `ctx.exec.json` through the slice-A read path: fixed
  `gh api graphql` argv with `-F number=N`, no `--paginate`, labelled
  `{ integration: 'github', op: 'epic.snapshot' }`. Its identity is the argv, the response schema
  and the plain exec defaults, pinned in `test/builtin-identity.test.ts`. Fetching further pages, or
  the states of issues outside the epic, would make it more than one command, so neither happens
  here.
- **Complete or throw.** The schema fails the read, as `IncompleteCollectionError` that is never
  checkpointed, when the sub-issue page or any sub-issue's labels, assignees, blocked-by relations,
  linked pull requests or comments report another page, and when fewer sub-issues are listed than
  `subIssuesSummary.total`. The count rule is a shortfall, not inequality: only a shortfall can hide
  an item, and `--dry-run` synthesizes one sub-issue with a total of 0, which a strict equality
  would reject in every rehearsal. The ticket asked for "a listed count that does not match"; this
  is the deliberate narrowing.
- **8 MiB default output cap.** `GithubReadSpec` gains an optional `maxOutputBytes` default, which
  the read applies before the caller's policy. It is policy, never identity; an oversized response
  still throws and never shrinks.
- **Parsing in the mapper.** The checkpoint holds the validated raw response; the mapper parses the
  text (checklist, dependency phrases and markers, split markers) on every run and replay, so the
  result is a compact snapshot with no bodies or comments. A parser fix therefore changes results of
  replayed snapshots without changing identity, like any mapper (ADR 0044).
- **Item set and order.** With native sub-issues (`subIssuesSummary.total > 0` or any listed), the
  items are exactly the sub-issues, in the epic body's checklist order and then GitHub's order. A
  checklist line naming an issue that is not a sub-issue stays in `snapshot.checklist` and is
  reported by the selector as `not-a-sub-issue`, never silently dropped. Without sub-issues, the
  items are the checklist lines themselves (`source: 'task-list'`), with checkbox-derived states and
  nothing else, unless the read passes `headRefPrefix` (below). The checklist parser ignores fenced
  code (backtick or tilde fences, with CommonMark opening and closing rules, an unclosed fence
  running to the end of its container, also inside block quotes and list items, whose open items are
  tracked across lines, read by a character loop over the container markers) and inline code
  (CommonMark code spans, found by a linear scan rather than a backtracking regex), takes each
  line's first reference to the client's repository, and skips the epic itself.
- **Rules taken from the burn-down survey, not the ticket's sketch.** The ticket proposed skipping
  items with an open linked pull request (`has-open-pr`). The survey that has been running epic #99
  instead finishes work already under way, and that is kept: an open linked pull request (drafts
  included) makes an item `in-flight` and picks it first. The full precedence for an open item is
  `in-flight`, `close-split` (a split item whose slices have all closed), `split`, `held` (a hold
  label, default `blocked`, `needs-decision`, `on-hold`), `waiting` (an open "Depends on" / "blocked
  by" / "requires" reference, an `<!-- epic:depends-on N -->` marker, or an open blocked-by
  relation) and `ready`; the pick is the first `in-flight`, else the first `close-split`, else the
  first `ready`, in listing or number order. Every other open item is in `skipped` with its reason,
  and a sub-issue of another repository is skipped as `other-repository`, since the client reads one
  repository.
- **Unknown references count as open.** A dependency or slice that is neither a snapshot item nor in
  `policy.outside` is not known to be done, so it holds its item back. `outsideReferences` lists
  those numbers so a workflow can read them with `gh.issue.view` and pass the results as
  `policy.outside`, keeping the snapshot one command and the selector pure.
- **Viewer-only split markers.** A `<!-- epic:split a,b -->` marker counts only in a comment by the
  authenticated viewer (the snapshot's `viewer`), because a split closes an item once its slices
  close: someone quoting the syntax must not close an unfinished issue. A marker on a line indented
  four or more columns is ignored too, as indented code would be. Dependency phrases count from any
  author, and in indented lines as well, because a misread dependency only delays an item while
  masking an indented list line by mistake would hide a real blocker.
- **Incomplete is never done.** `nextTicket` throws when a snapshot holds fewer items than its
  `total`, so a hand-built or edited snapshot cannot report an incomplete epic as done.
- **Module layout.** The query, schema, parsers, mapper and selector live in the pure
  `github-epic-model.ts` with its own ESLint purity block (values only from `../index.js` and
  `./github-model.js`; no process or clock).
- **Branch-linked pull requests (#357).** `gh.epic.snapshot(id, { number, headRefPrefix? })` is off
  by default: without `headRefPrefix` the query, argv and schema are exactly as above, so the golden
  `epic.snapshot` digests and in-flight runs are untouched. With it, the read is a second variant of
  the same single command: the query also reads the repository's open pull requests
  (`pullRequests(states: OPEN, first: 100) { number state isDraft url headRefName isCrossRepository }`),
  and its own schema, pinned as `epic.snapshot headRefPrefix`, adds one completeness check. The
  legacy burn-down also treated a pull request on a branch named for the ticket as linked, so a pull
  request opened without a closing keyword left its ticket looking ready. The convention is a prefix
  string, not a pattern: a pull request matches item N when its head branch is `prefix` + N or
  starts with `prefix` + N + `-`, with N in decimal without leading zeros (`epic-172/357-slug` for
  `epic-172/`). A prefix must be nonempty, hold no NUL and not end in a digit, which would make the
  number ambiguous (`issue-1` + `23` against `issue-12` + `3`); an invalid one throws before `gh`
  runs. The mapper merges the matches into the item's `pullRequests`, deduplicated by number: a
  closing-reference entry wins and keeps its place, branch-only matches follow in ascending number,
  so `nextTicket` is unchanged and still pure. Only open pull requests of the repository itself
  link, and only to items of that repository (a sub-issue of another repository gets none): a fork's
  branch name is not this repository's convention, and anyone could park a ticket by naming one, the
  same reasoning as counting only the viewer's split markers. `task-list` items link too. The prefix
  is a mapper parameter, like `nextTicket`'s policy, and not identity: the checkpoint holds the
  validated raw response with every open pull request, ADR 0044's mapper-on-replay rule applies, and
  GraphQL would reject the prefix as a declared but unused variable. Changing the prefix across a
  resume therefore re-maps the same recorded open pull requests. The open-pull-request page is one
  page of 100 like every other connection here: `hasNextPage` throws `IncompleteCollectionError` for
  `repository.pullRequests`, so a repository with more than 100 open pull requests cannot use the
  option. Search-based filtering (`search(type: ISSUE, query: "head:...")`) was rejected: GitHub
  search lags its index and matches `head:` loosely, so a just-opened pull request could be missed.

Claims (`gh.issue.claim`, assignees as locks) and ticking checklist lines are out of scope: they are
writes, and would follow ADR 0046's reconciled-write rules if concurrent runs ever need them.

## Consequences

- A completed snapshot replays forever under its ID. A loop that wants fresh epic state uses a fresh
  occurrence ID, such as `ctx.id('epic', n, round)`; a resumed run acts on the snapshot it recorded,
  so the candidate it picked stays pinned until the next round.
- Assignees are recorded but ignored by the selector, so two concurrent runs over one epic can pick
  the same ticket.
- Linked pull requests are those GitHub links to the issue: through a closing keyword in a pull
  request into the default branch, or by hand. A pull request stacked on another base, or one that
  works on an issue without a closing reference, is not seen, so its ticket can be picked again,
  unless the read passes `headRefPrefix` and the pull request is open, in this repository and on a
  branch the prefix names.
- GitHub Enterprise Server versions or accounts without sub-issues or issue dependencies lack the
  `subIssues` or `blockedBy` fields, so gh exits 1 and the read rejects; there is no fallback query.
- An epic with more than 100 sub-issues, or a sub-issue with more than 100 comments, cannot be
  snapshotted; the read throws rather than returning a shorter list.
- Changing the query or schema changes the read's identity and strands in-flight runs at that read;
  the golden digests make such a change deliberate.

## Amendment: tickets only the checklist names (#688)

"The items are exactly the sub-issues" hid real tickets. GitHub allows an issue one parent, so an
epic cannot take a ticket of another epic as a sub-issue, and epic #594 lists 28 tickets beyond its
100 sub-issues. The selector could never pick them. An epic's items are now the union: every issue
the checklist names, in checklist order, then the sub-issues it does not name.

- **A second read, not a second command.** The checklist's numbers are known only after the epic's
  body is read. `epic.snapshot` stays one command with the same query, schema, identity and meaning.
  As for `outsideReferences`, a pure function says what is missing (`checklistOnly`), one separate
  read fetches it (`gh.epic.items`), and a pure function combines the two (`withChecklistItems`). A
  caller that wants the whole list opts in, and a run in progress keeps the view it recorded.
- **Provenance per item.** Every item has `origin`, `sub-issue` or `checklist`. `source` keeps
  saying what the epic itself has.
- **A bad line does not block the epic.** The read asks for `issueOrPullRequest`, so a pull
  request's number is an answer and not an error. For a number that names nothing, GitHub answers
  null and a `NOT_FOUND` error, and gh exits 1. The read accepts that exit code, and its schema
  accepts only that error at a number that came back null. Both kinds of line are reported, never
  dropped, and the selector still lists an unchecked one as `not-a-sub-issue`. A number too large
  for a GraphQL `Int` would fail the whole query, so the text parsers read it as no issue, like
  `#0`.
- **Complete or throw, still.** `withChecklistItems` throws when a number was not read, and adds
  only what it was given to `total`, so an incomplete snapshot stays incomplete for `nextTicket`.

## Amendment: a preferred ticket (#684)

A caller can already know which ticket it wants. `execute-epic-ticket` rebuilt that choice from the
pick, the skipped entries and the items, a second copy of the selection rules. `policy.prefer` names
the ticket instead.

- **The status stays the ticket's own.** Naming a held or waiting ticket does not make it ready. The
  pick carries whichever status it has, with its open slices and dependencies, and the caller
  decides.
- **No fallback.** A closed or absent ticket gives a null pick and `preferred: 'closed'` or
  `'absent'`. Picking another ticket instead would do work nobody asked for.
- **Its own policy and result types.** `PreferredTicketPolicy` and `PreferredTicketResult` keep the
  pick's status narrow for every other caller. `NextTicketPolicy` declares `prefer` as never given,
  so an options object whose `prefer` may be missing fits neither and has to branch.
