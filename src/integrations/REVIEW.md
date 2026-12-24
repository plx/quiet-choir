# Review instructions: integration helpers (`quiet-choir/github`, `quiet-choir/decision`)

These helpers run against live services through public context methods. Their bugs show up as wrong
merges, duplicate writes or a wait that never ends, so check the failure paths first.

## Important here

### Writes (ADR 0046, ADR 0047)

- A write that records a refusal or success from a response it does not recognize. Only the
  documented outcomes settle (`not-mergeable` only for HTTP 405, a `failed` or `enqueued`
  asynchronous merge of a stacked pull request, or a stacked pull request whose base is not the base
  of its stack; `head-moved` only when the head is not the pinned SHA); any other answer, such as
  another HTTP error, an unknown status or a 5xx, throws after the reconciling read so the step's
  retry asks again.
- A write whose retry is not idempotent: a creating write that does not search for its marker first,
  or a reconciling read that cannot find the marked object (for example, searching only after
  filtering by a base branch that a retarget changed).
- Each op is exactly one `ctx.step` with `identity: 'version'` and its own version constant. A
  behavior change without a version bump is Important.
- A merge `PUT` (`merge` or `merge-async`) without `sha`, or a rerun not pinned to the head it was
  decided for.
- A guard of `pr.merge` read outside the attempt that merges, or one that lets the merge through
  when its read failed, was incomplete or was of another commit than `sha`.
- A `merge-async` request that is not the fallback for GitHub's 403 on a stacked pull request, that
  asks for anything but `direct_merge`, or that is sent without a fresh read showing the pull
  request to be the lowest open one of its stack. It merges every open pull request below it.
- Request bodies in argv (only the merge's validated `-f` fields are allowed), `gh pr` or `gh run`
  subcommands instead of `gh api`, or a raw spawn instead of the step context's `exec`.

### Reads (ADR 0044) and the epic snapshot (ADR 0048)

- More than one `ctx.exec.json` per read, anything but `gh api`, or a token in argv or an
  environment overlay.
- Partial data accepted as complete. Completeness is checked inside the response schema's
  `superRefine` (at least one page, `hasNextPage: false` on the last page and on every nested
  connection), never after the exec, which would checkpoint a partial value. Schemas validate and
  strip but never transform.
- A paginated GraphQL query that passes `after: $endCursor` to more than one connection, or does not
  request that connection's `pageInfo` before its nodes and every other connection. REST reads that
  can fail after the first page must not use `--slurp`, because gh closes a slurped array even when
  a later page fails.
- A default retry or `onError: 'return'` on a read. Either would guess at transient failures or
  settle one permanently.
- `nextTicket` run on an incomplete snapshot, or a split marker counted from anyone but the
  authenticated viewer.
- `epic.items` accepting a GraphQL error other than `NOT_FOUND` at a number that came back null, or
  a checklist line dropped instead of reported.

### Waits (ADR 0045)

- A wait that is not exactly one `ctx.poll`, or a success, clean or merged verdict without checking
  that the head (and the check rollup's commit) equals the pinned SHA.
- A change in what a wait means (the rules of `summarizeChecks` included) without bumping that
  kind's number in `WAIT_VERSION`.
- A wait or reviewer that decides from one row where every row matters (`.find()` over check runs or
  threads), debounces on a boolean instead of the observed row set, treats "no analysis found" as
  clean rather than pending, or enriches before persisting the verdict it read.

### Decisions (ADR 0066)

- A provider token in source, records, events or logs, or a request sent before capability
  validation.
- The served model entering identity, a provider `revision` not bumped when its answers change
  meaning, or any change to the frozen `decision/2` and `decision/1` identities.
- A transport that buffers a response body without a size cap, or accepts an answer (including a
  probability distribution that must sum to 1) without validating it against the question that was
  snapshotted before the call.

## Purity of the model modules

`github-model.ts`, `github-wait-model.ts`, `github-write-model.ts` and `github-epic-model.ts` hold
queries, schemas, parsers, request builders and decisions with no I/O, clock or process access. The
ESLint guards in `eslint.config.mjs` restrict value imports and the `process` and `Date` globals
only. Flag ambient nondeterminism or I/O they do not see: `Math.random`, `performance.now()`, the
global `crypto`, `fetch` and timers.

## Markdown parsing in the epic model

`github-epic-model.ts` reads markers and dependencies out of issue bodies by hand. Past reviews
confirmed many CommonMark mistakes here: fenced and indented code, setext headings, HTML blocks,
block quotes, tabs counted as columns, and code spans crossing block boundaries. Check new parsing
against those cases, and check new regular expressions for catastrophic backtracking on
attacker-controlled issue text. Some leniency is deliberate (dependencies inside indented code are
still read so a wrong mask cannot hide a real blocker); do not flag that.

## Companion changes

- A new or changed op updates its row in the guarantees table and the version list in
  `docs/github.md`, and the identity goldens in `test/builtin-identity.test.ts`.
- A new write has a crash-window test against the stateful fake `gh`
  (`test/bin/fake-gh-writes.mjs`): the effect lands, the checkpoint does not, and the retry
  reconciles instead of writing twice.

## Boundaries

- Modules import the public entry point, never runtime internals, except the shared registries and
  the decision protocol modules that `docs/architecture.md` names. The ESLint guard enforces this;
  do not report it.
- The core never imports `src/integrations/`. A runtime change that needs integration code is a
  layering finding.
