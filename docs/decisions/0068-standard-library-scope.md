# 0068: Scope the standard library as typed inventories and team-typed patterns

- Status: accepted
- Amended by #663 ([ADR 0008](0008-scoped-fan-out.md)): a pattern's settled-map mapper is identified
  by a version constant, not by its source; see the amendment below.
- Amended by #799 on 2026-12-24 ([ADR 0007](0007-durable-failure-outcomes.md)): no pattern tolerates
  a `rate-limit` or `overloaded` failure; see the amendment below.
- Amended by #23 on 2026-12-24: `hunt` ends when every finder of a round failed, and admits 80 calls
  by default; see the amendment below.
- Amended by #685: step mechanics that two packages share stay in a package; see the amendment
  below.
- Amended by #766 on 2026-12-24: `std.flow.untilApproved` is the review and revise loop for typed
  drafts and the caller's own calls; see the amendment below.
- Amended by #791 on 2026-12-24: nor an `authentication` failure, the list is public, and `gate`
  answers `no-go` when a check did not run; see the section on it.
- Amended by #950 on 2026-12-24 ([ADR 0007](0007-durable-failure-outcomes.md)): nor a `network`
  failure, a connection that failed or was lost. The list has four kinds.
- Issue: #588 (the first modules; #802 built the rest)
- Builds on: [0063](0063-bound-agents-and-typed-rosters.md) §3 (entries to spread),
  [0065](0065-workflow-packages.md) (packages) and [0067](0067-teams-as-typed-slots.md) §3 (patterns
  take teams)

## Context

`quiet-choir/std` was seeded (#588) with the roster fragments, tiers, exec helpers and two patterns
the first package ports needed, and ADRs 0063, 0065 and 0067 deferred its scope to a record written
once the ports showed what recurs. The 26 direct and 6 idiomatic Workflow Lab ports, the two
packages and the cookbook now show it:

- **Data.** A located finding appears in 15 variants across 13 files, a refutation verdict in 10, an
  implementer report in 9 and a critique with fixes in 8. Most direct-port schemas use
  `.catchall(z.json())` and unbounded numbers. A rank table for an enum is copied 7 times, a dedupe
  key 9 times and majority arithmetic 4 times.
- **Shapes.** Find, dedupe and adversarially verify recurs in 9 originals; a multi-lens fan-out in
  12; critique and repair in 8; a command-checked fix loop in 6; and an escalation ladder from a
  mechanic to a surgeon in both packages. The originals drop failed agents with `.filter(Boolean)`
  53 times; the direct ports throw instead. Only one idiomatic port journals failures and reports a
  degraded status.
- **Roles.** Both package rosters spell the same allowlisted reader and editor blocks by hand, the
  name `Reviewer` has seven configurations, and stance text such as "you do not edit code" or
  "default to refuted" is repeated in per-call prompts instead of standing on the entry.

A port therefore spends most of its 200 to 340 lines on plumbing, and its schemas and failure
handling drift from port to port.

## Decision

1. **Scope: three inventories and the helpers they need, on the public entry point.** The library
   holds a roster inventory (`std.claude`, `std.codex`, `std.tiers`, `std.limits`, `std.personas`,
   `std.roles`, `std.rosters` and `std.bash`), data (`std.types` and `std.lenses`), helpers
   (`std.data`, `std.text` and `std.exec`), team-free control flow (`std.flow`) and team-typed
   patterns (`std.patterns`). Every module imports only the public entry point, its siblings and
   Node built-ins, and the directory stays flat, as the ESLint rule requires. Nothing is registered
   with the runtime; every piece is an ordinary composition of public context methods.

2. **The roster inventory composes along independent axes.** A capability fragment (tools or
   sandbox), a model tier, a limits fragment and a persona (a Claude `appendSystemPrompt`) compose
   by spread, in that order, so each later `description` wins. `std.roles` names the useful
   combinations as complete entries, and `std.rosters.readers` (every role with `none` or `read`
   access, so it needs no grant under `requireGrants`; `Researcher` left it in #779) and
   `std.rosters.standard` declare them. A shell is an allowlist: `std.claude.shell(rules)` exposes
   `Bash` narrowed to `std.bash` rule sets and denies `git push` by default, and it is `exec`, as
   any shell is; `std.roles.withShell`, `tester` and `fixer` give a role one, joining
   `std.personas.ShellEtiquette` to its persona. Tiers, limits and personas are Claude-only; Codex
   has no standing prompt, so a Codex call prepends the persona text instead.

3. **Agent-output types are strict, bounded and rehearsable.** Every schema an agent answers has an
   object root and required properties (`.nullable()` for absence), uses no record, tuple,
   discriminated union or loose object, so it passes Codex's strict check, and uses no regex or
   format validator, so fixture rehearsal can synthesize it. Most text is non-empty, the record
   lists (findings, remediations, issues, plan steps, tasks, claims, leads, questions and
   hypotheses) are bounded, and each field's `.describe()` text tells the agent what to return.
   Input-side primitives (`Sha`, `Key`, `Argv`, `limit`) may use regexes and tuples.

4. **A pattern is a function over the context, a team and an options object, with a fixed
   contract.**
   - It takes a required `id` and runs under `ctx.scope(id, ...)`; its TSDoc lists the exact step
     IDs it records. It fills its team with the team's `from` before any effect, so an unfilled slot
     throws instead of being journaled as a failed call.
   - Every decision that tolerates a failed agent (a vote, a quorum, a fallback) goes through a
     settled map or an `onError: 'return'` call, so the failure is journaled and replays the same
     way. Results report failures instead of filtering them out.
   - `status` is health, not outcome: every result's `status` is `'degraded'` exactly when at least
     one call the pattern tolerates failed, else `'complete'`, and `failures` counts those calls
     beside the specific counters. What the pattern decided is in a named field (`outcome`,
     `verdict`, `decision`, `approved`, `answered`, `ended`, ...), so `std.data.health` can combine
     results and a degraded result can still carry a decision. A pattern whose calls are all
     required reports `'complete'` and 0; `isolatedEdits` is also degraded by a change outside its
     owned paths or a merge conflict.
   - Every result interface `XResult` has a Zod schema of the same name, typed `z.ZodType<XResult>`
     so the compiler checks it against the interface, or a factory of that name that takes the
     schema of what varies (`VerifyResult(item)`). Each is a strict object with every property
     required and no transform, so it converts to JSON Schema, and a workflow can declare it as its
     `output`. Since a workflow's output schema is part of a run's compatibility check, the result
     schemas are released text (§5) and their digests are pinned.
   - A settled map's items carry the rendered prompt text and the calls' placement (`cwd`,
     `addDirs`, `worktree`), so a prompt or placement change is detected by the map's fingerprint;
     the caller's `version` revises what items do not show, such as a schema. The configuration of
     the agent that fills a slot is not in an item either, so a completed item is reused after a
     role changes, where a direct call would refuse to replay; `version` must change with it.
   - `calls` (a `CallDefaults`) supplies placement, retry and deadlines for every agent call.
   - Default prompts are built with `std.text.brief`, and a skeptical slot's prompt names the safe
     default its persona falls back to.
   - `std.flow` helpers that run a caller callback in a settled map pass the callback itself as the
     mapper, so its source is fingerprinted.

   The seeded `reviewRevise` and `tolerantPanel` predate this contract and keep their options and
   results: `reviewRevise`'s `id` is optional, neither takes `calls`, and neither result has a
   `status` or `failures`. Both check their team before any effect, and both results have schemas.

5. **Released text is identity.** Default prompts, schemas and their descriptions, persona and lens
   text, and role options are part of the step identity of the calls that use them. They change only
   by adding a new name or revising a pattern's documented version; the tests pin the digests of the
   schemas and persona texts, so a change to them is deliberate.

6. **Out of scope.** Patterns stay in-process: a child workflow that takes a team is still deferred
   (ADR 0067 §3), and a pattern that called `ctx.workflow` would force every caller to declare std
   definitions in its `children`. Deciders cannot fill a team slot. Packages refuse `.js` modules,
   so the library ships no runnable package; one-screen recipes in `examples/patterns` show each
   pattern instead.

## Alternatives

- **Keep the seed and let packages grow their own helpers.** Rejected: the ports show the same
  shapes, schemas and roles copied with drift, and the drift is in failure handling, where it costs
  most.
- **Ship patterns as child workflows.** Rejected for now: children cannot take bound agents, and
  declaring std definitions in every caller's `children` is worse than a function call.
- **Lenient output types (optional fields, `catchall`).** Rejected: they fail Codex's strict mode,
  hide drift in field names, and cannot be rehearsed reliably.
- **One module per pattern under `src/std/patterns/`.** Rejected: the import rule keeps std flat;
  related patterns share a module and `std.patterns` re-exports them.

## Consequences

- A workflow that uses the library spends its lines on what is specific to it; the cookbook's
  `std-*` recipes are complete workflows of at most 30 lines.
- Changing a released prompt, schema, persona or lens breaks replay of completed calls that used it,
  as any prompt change does; the library evolves by addition.
- The packages can replace their hand-spelled shell blocks with `std.claude.shell` and
  `std.claude.editShell` without changing identity, since the values are equal.
- `model.ts`, the API snapshot and the record schema revision are unchanged.

## Amendment: identify pattern mappers by a version (#663)

The original text says nothing about how the mapper of a pattern's settled map is identified. It was
hashed by its source, as a caller's own mapper is. For the library that source is build output, so a
release that only reformatted a pattern refused to resume the runs that used it.

- Each such mapper has a version constant (`std.vote/1`), passed as the internal `mapperVersion` of
  `ctx.map` ([ADR 0008](0008-scoped-fan-out.md)). Reformatting a pattern keeps its runs resumable.
  The constant is bumped when the mapper changes which steps it records or what it returns.
- The `std.flow` helpers that run a caller callback in a settled map set no constant. The callback
  is still the mapper, and its source is still fingerprinted (Decision §4).
- It adds one internal field to `MapOptions` in `model.ts`, which moves the API snapshot. The record
  schema revision is unchanged, since a journal holds only digests.

## Amendment: failures that no pattern tolerates (#799)

§4 has a pattern journal the failure of a tolerated call, so that a resume makes the same decision.
A usage window that closes in the middle of a panel then became missing votes, and the degraded
result was final. "Not now" is no vote and no answer about the work. So every settled call and map
of a pattern, and the settled maps of `std.flow`, sets `throwOn: ['rate-limit', 'overloaded']`
([ADR 0007](0007-durable-failure-outcomes.md#amendment-failures-that-must-not-be-saved-799)): the
run fails, and a resume continues with the calls that have no saved outcome. This holds for `route`
with a `fallback` and for the older `tolerantPanel` too.

The list is fixed, and no pattern takes an option for it. A workflow that prefers a smaller panel to
a waiting run writes its own settled map. The constant in `pattern-kit.ts` is the one owner of the
list. The mapper versions stay as they are, because the saved outcomes and steps do not change.

## Amendment: shared step mechanics stay in a package (#685, 2026-12)

`execute-epic-ticket` uses merge-down's command wrappers, `npm` provisioning and check-suite step.
They are not promoted to `std`. The library composes context methods, and these run inside one step,
on a `StepContext`. Only two related packages use them, and one runs the other as its child, so the
import adds no dependency.

What the original text rejects is a copy that drifts, and that still holds: a package imports such a
helper and passes in what differs, as `checkSuite` takes the step's version and the rule for whose
worktree it is. When a package that does not need merge-down wants the same step, promote it.

## Amendment: a review loop for typed drafts (#766, 2026-12-24)

The original text says nothing about a draft that is not text. `critiqueRevise` takes a text draft
and has one critique schema, and `reviewRevise` keeps its seeded shape. Workflows with a structured
draft, a reply schema built from the draft, or a revision that applies a patch in code wrote the
loop by hand, each with its own rules for the last round and for a failed call.

`std.flow.untilApproved(ctx, { id, draft, rounds, review, approved, revise })` is that loop and
nothing else. The caller's `review` and `revise` callbacks make the calls, so it has no team, prompt
or schema and belongs to `std.flow`. It fixes what the hand-written loops disagreed on:

- Round `n` records under `<id>/round/<n>`, and no revision follows the last review.
- A callback returns a `Settled` result. A failure ends the loop and comes back in `failure` with
  its stage and round. The call that failed journaled it, so the loop needs no journal of its own. A
  callback that throws rejects the run.

The library now has three shapes. `critiqueRevise` is for a text draft, with ready prompts, lenses
and a critique schema. It runs on `untilApproved`; its step IDs and identities did not change.
`untilApproved` is for every other loop. Of the ports named in #766, the audit and repair loop of
prd-decompose fits it: the draft is the backlog, the audit's schema lists the backlog's own ticket
IDs, code applies the repair as a patch, and `failure` tells a failed audit from a failed repair.
requirements-to-prd and prd-to-spec do not. Each has a panel of critics followed by one revision
that nobody reviews, which is no loop: a settled map and one settled call say it as briefly as a
helper would.

Rejected:

- **A generic overload of `reviewRevise`.** Section 4 keeps its options and results, and its step
  IDs put reviews and revisions in the caller's scope.
- **A draft schema and settled author calls in `critiqueRevise`.** Its prompts are written for text,
  and its result schema is released text (section 5).
- **Run each callback in a one-item settled map**, so that any throw becomes data. The draft would
  have to be a JSON map item, every failure would be journaled twice, and a bug in a callback would
  look like a rejected draft.

## Amendment: a hunt that cannot see stops (#23)

2026-12-24. A failed finder never makes a round dry, so a hunt whose finders all failed for one
reason ran all its rounds: 12 failed sessions with the defaults. And without `maxCalls`, three
skeptics judged every finding, 360 calls for 120 findings.

- `hunt` ends after a round in which every finder failed, with the new value `'finders-failed'` of
  `ended`. A round in which one finder answered goes on as before.
- `maxCalls` defaults to 80, the value that the recipe uses.

The new value changes the JSON Schema of `HuntResult` on purpose. A workflow that returns it as its
`output` has a new output schema, so an unfinished run of it needs `--accept-code-change`. The step
IDs, the prompts and the mapper versions stay the same, and a finished hunt replays.

## Amendment: an expired login, a public list and a gate without an answer (#791)

- **`authentication` joins the list.** An expired login fails every call after it, often in the
  middle of a panel. The rest of the panel then became missing votes, for good. The reason is the
  same as in #799: it says nothing about the work.
- **The list is public** as `std.patterns.throwOn`. The packages, a pattern outside the library and
  any workflow that imports std set it on their own calls and maps, instead of a copy that a later
  kind would miss. It lives here and not in the core, because which failures say nothing about the
  work is an opinion, and the core has none.
- **`gate` answers `no-go` when a check did not run.** A failed assessor call made the decision only
  `conditional-go`, so a gate whose six checks all crashed still let the subject through on
  conditions. A gate fails closed, which already held for a missing skeptic. A dimension that the
  assessor answered with `cannot-check` stays `conditional-go`: the check ran, and its summary names
  the condition.
