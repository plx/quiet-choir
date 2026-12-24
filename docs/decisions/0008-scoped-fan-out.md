# 0008: Scope map cancellation and journal settled items

## Status

Accepted. Extends [0004](0004-operation-ownership.md) and [0007](0007-durable-failure-outcomes.md).
Checkpoint format 5 supersedes format 4 for execution. Amended by #146: map journals also save
per-component digests, a refusal names the changed component, and explicit code acceptance accepts a
mapper-only change. Amended by #339: `'settle'` is spelled `'return'`, `'drain'`/`'abort'` become
the default and `cancelSiblings: true`, and a `'return'` map can cancel its own siblings. Amended by
#599: a settled failure keeps the kind of the attempt behind a wrapped error. Amended by #663: a map
quiet-choir itself owns identifies its mapper by a version constant. Amended by #878: a step
callback's own `AbortError` never becomes `cancelled` item data. Amended by #799 on 2026-12-24: a
`'return'` map does not save an item failure of a kind in `throwOn`. Amended by #791 on 2026-12-24:
a map gets no count of items that must succeed. Amended by #758: an accepted edit to a prompt
template keeps committed items, and warns. Amended by #919 on 2026-12-24: an item that its map
cancels claims the work it completed before an interruption. Amended by #939 on 2026-12-24: work
records which items launched it. Amended by #950 on 2026-12-24: a lost connection has the kind
`network`, which `throwOn` can name. Amended by #954 on 2026-12-24: an item that asks for more work
after the run has failed is not saved, and (#964) does not stop its siblings.

## Context

Run-wide cancellation on any mapper rejection kills unrelated work, prevents recovery through a
catch, and leaves partial writer edits. Recording cancellation as the initiating error obscures the
cause. Discarding valid results returned after abort also repeats work unnecessarily on resume.

Durable leaf failures alone cannot make a settled map replay consistently. A mapper can throw before
launching an effect, catch a child failure, or combine multiple effects into one outcome. Retrying
that mapper after a later run failure can change a downstream decision.

## Decision

Each map owns a cancellation scope combined with its parent's signal. AsyncLocalStorage carries the
current scope; effects capture its signal at launch and `ctx.signal` reads it dynamically. A map
never aborts the run controller. Run interruption and fatal checkpoint failure still reach every
scope.

Maps default to `drain`: stop scheduling after the first observed mapper rejection, let started
mappers and their owned descendants finish without signalling them, then throw `FanOutError`.
`failures` retain input positions, originating step IDs, and in-process errors; `unscheduled` lists
unstarted positions. Explicit `abort` signals only the map subtree and still drains it. A body-level
rejection also drains pending operations without cancelling them. Closed workflows refuse new work.

An action that resolves and validates is checkpointed as completed even after its signal aborts.
Actions that reject in an aborted scope are cancelled, with `CancelledError` and `cancelledBy`,
rather than inheriting the initiating step's message. Run `rootCause` attributes the escaping
failure; handled failures do not poison a later successful run. Error identity/cause tracking is
diagnostic, not the implicit durable handling inference rejected in decision 0007. CLI interruption
retains `Workflow interrupted.` as the run cause with a null step ID. (Since
[ADR 0029](0029-persist-interruptions-as-resumable-suspensions.md), a marked interruption saves a
resumable suspension with `interruptedBy` and no run cause; unmarked aborts keep this rule.)

`onError: 'settle'` requires an explicit run-unique map journal `id`. This deliberately adds
identity to the illustrative API in issue #43: unnamed completion-order counters cannot safely
distinguish concurrent/nested mapper-body outcomes. Drain and abort retain the existing positional
API and no collection journal. Map IDs do not change or prefix leaf IDs; broader ID composition is
issue #44. (Historical: since #339 only the named form exists, so every map has an ID, and
`'settle'` is spelled `'return'`; see the amendment below.)

A settled map hashes JSON item inputs, mapper source, optional version, and cwd, excluding
concurrency. Every item saves its whole JSON `Settled` outcome and the IDs of owned leaves/nested
journals, after draining and checking unobserved child failures. Failure values extend the existing
`StepError` with `stepId`. Ordinary mapper errors are durable; cancellation, infrastructure
(checkpoint and configuration) failures, and authoring guards reject. Resume returns committed items
without calling their mappers, claims owned records as visited, and retries only incomplete items.
Duplicate IDs, changed terminal map identity, and missing terminal maps remain replay errors. Each
journal takes a `seq` from the step counter, so a skipped committed map also triggers the pre-live
`replay.divergence` check before later live effects. Even an empty completed map has identity/path
protection.

Format 5 stores run `rootCause`, run/step/attempt cancellation states, and map item journals. Old
formats 1–4 remain inspectable but cannot resume or provide fork reuse. Forks start fresh map
journals and apply normal per-step reuse/invalidation rules; they do not silently reuse mapper-body
outcomes. Tail-recovery diagnostics recognize failed children contained by a committed map outcome.

## Consequences

Drain preserves completed sibling work and avoids interrupting concurrent writers because another
item failed. It can wait for the slowest mapper; callbacks that never settle can hold the lock
indefinitely. Explicit abort, deadlines, and interrupts can still leave partial edits.
First-interrupt draining and worktree isolation remain separate work (#48 and #59).

Settled maps trade larger checkpoints for stable aggregate decisions. Captured values and helper
implementations remain invisible to callback hashing; declare dependencies in items or bump version.
A committed item's child can remain failed/cancelled as diagnostic history while the item outcome
replays. Standalone ordinary catches outside a settled item still do not persist branch decisions.
Durable race winners remain out of scope (#57).

[ADR 0020](0020-durable-waits-and-tick.md) adds one recorded winner among signal/poll/deadline
sources. Races among arbitrary durable effects remain unsupported.

## Amendment: name the changed component and accept mapper-only edits (#146)

The journal stored only the aggregate fingerprint, so a refusal could not say what changed, and the
only recovery for a mapper edit after an item committed was a fork, which re-evaluates every
committed item. A map journal now also saves `components`: one digest each for `items`, `mapper`,
`version` and `cwd`, plus `keys` for a named map, mirroring the aggregate. The aggregate itself is
unchanged, so existing journals with a matching fingerprint keep replaying, and a matching journal
saved without components gets them backfilled.

When the aggregate differs and an item has committed, the refusal names the changed components.
Under an explicit `acceptCodeChange`, a change to `mapper` alone is accepted: the journal keeps its
items, outcomes, `seq` and owned claims, takes the new fingerprint and components, and `codeChanges`
gains one entry with the map ID in the same save. Committed items keep the outcomes the old mapper
produced; unfinished items run the new mapper, where leaf step identity checks still apply. Items,
keys, version and cwd stay strict, because they describe what the saved outcomes were computed from,
not how. A journal saved before components existed cannot be split (the old mapper source is not
stored), so any change to it after a commit keeps the unnamed refusal and fork advice. The decision
is the pure `decideSettledMapReplay` in `replay-decision.ts`.

Only the mapper function's own source is hashed, so a thin mapper such as
`(item) => handle(ctx, item)` keeps edits to `handle` out of map identity and needs no acceptance.
Committed items keep their saved outcomes, and leaf step identity checks still apply to items that
run again. Bump `version` to make a helper edit change identity (see
[ADR 0009](0009-scoped-step-ids.md)).

## Amendment: split onError into a result mode and cancelSiblings (#339)

`onError` mixed two axes: the result shape (`'settle'`) and scheduling after a failure (`'drain'`,
`'abort'`), so a map could not both return settled outcomes and cancel its siblings. With the
positional overloads removed ([ADR 0009](0009-scoped-step-ids.md)),
`ctx.map(id, items, options, mapper)` takes `onError: 'throw' | 'return'`, matching steps and
agents, and a separate boolean `cancelSiblings`. `'settle'` is renamed `'return'`; the runtime still
accepts `'settle'` as an untyped alias so in-flight workflows keep running. `'drain'` becomes the
default and `'abort'` becomes `cancelSiblings: true`; both now fail validation with a message
pointing at the new options. `FanOutError.policy` keeps its `'drain' | 'abort'` values.

`onError` and `cancelSiblings` are scheduling policy, like concurrency, and stay outside the map
fingerprint and components. The aggregate formula is unchanged, so `'settle'` and `'return'` journal
byte-identically and existing format-7 settled journals keep replaying, including after the source
is edited from `'settle'` to `'return'`. The settled scope flag (declared children) follows the
journal, not `cancelSiblings`.

`'return'` with `cancelSiblings: true` journals the map's own cancellation, the one exception to
"cancellation never becomes settled data":

- The first item failure journaled as a non-cancelled outcome aborts only the map's controller,
  never its parent scope or the run.
- A started sibling whose mapper resolves after that abort is journaled `ok: true`, following the
  resolve-after-abort rule above.
- A started sibling that rejects as cancelled while the parent scope is live is journaled as a
  failure built from that rejection: kind `'cancelled'`, its `Map cancelled by step X.` message, and
  the step remembered for that exact error (the cancelled leaf), or null. The cause chain leads to
  the initiating failure, so it is never used to attribute this outcome.
- Unstarted items are journaled without calling their mappers as kind `'cancelled'` with
  `attempts: 0` and a null `stepId`. The record validator accepts cancelled item outcomes and zero
  attempts only in that combination with a null step.
- On resume, a journal that already holds a committed non-cancelled failure aborts the controller
  before scheduling, so uncommitted items are journaled as cancelled deterministically.
- Parent, run and interrupt cancellation, checkpoint failures and authoring errors still reject and
  are not journaled; the map completes with the full `Settled[]` only while its parent scope is
  live, and replay returns identical results.

## Amendment: the kind behind a wrapped error (#599)

A mapper may catch an effect's error and throw its own error with the first one as `cause`. In a
settled map the saved failure is then the effect's own: message, kind, step and attempts. When that
mapper ran in a nested map that throws, the saved failure of the outer settled item or child frame
had the effect's step and attempts, but the kind of the wrapper, `unknown`, while the attempt and
the `rootCause` of an unsettled run said, for example, `timeout`.

The saved kind is now the attempt's there too. ADR 0007 attributes the failure to the originating
effect, and a caller branches on the kind to decide whether to try again later. The message stays
the wrapper's, as in `rootCause`, because the mapper chose it. The direct case keeps the effect's
message.

This does not infer how a failure is handled from a cause chain, which this record forbids: whether
an item or frame settles is decided before, by the same predicate, and the chain only attributes the
result. One kind is excepted. A step callback's own `AbortError` behind a wrapper keeps the
wrapper's kind, because `cancelled` in a `cancelSiblings` map means that the map itself stopped the
item, and a resume would then not see that the item failed.

The saved shape does not change, and an outcome that is already saved replays with the kind it has.

## Amendment: identify library-owned mappers by a version (#663)

For a mapper that ships with quiet-choir, the source text is build output. A release that only
reformatted a `quiet-choir/std` pattern refused to resume the runs that used it, although nothing
about the pattern had changed.

`ctx.map` now takes an internal `mapperVersion`. With it, the aggregate and the `mapper` component
hash `{ version: mapperVersion }` in place of the source text. It is a separate field because
`version` belongs to the caller of the pattern, and it is `@internal`, like `identity: 'version'` on
steps ([ADR 0005](0005-step-identity-and-policy.md)) and `pollIdentityKey` on polls
([ADR 0059](0059-keep-poll-callback-identity-as-loaded-source.md)). A bumped constant reads as a
mapper-only change: it refuses a map with completed items unless code changes are accepted. A map
without the field hashes exactly what it did before, so every journal of a caller's own mapper keeps
matching.

## Amendment: a step callback's own AbortError (#878)

A step callback can throw an `AbortError` although no scope was cancelled. The attempt fails with
kind `cancelled`, and the step is never settled by its own `onError: 'return'` (ADR 0007). A settled
map refused such an error from its mapper, but saved it in two shapes as an item failure of kind
`cancelled`: when a throwing map nested in the mapper reported it, and when the mapper itself threw
an error with it as `cause`. A `cancelSiblings` map reads `cancelled` as "this map stopped the
item". A resume of an interrupted map therefore did not see that the item had failed, and ran the
items that the first execution would have cancelled.

An item is now saved with kind `cancelled` only after this map's own cancellation. The nested shape
rejects the map, as a settled child frame already did: the `FanOutError` is the runtime's report of
the leaf's failure, not an error that the mapper chose. The wrapped shape settles with the message
and kind of the mapper's error, as the same wrapper inside a nested map does (#599). A settled child
frame still refuses a wrapped `AbortError` too.

An outcome that is already saved replays as it is.

## Amendment: item failures that are not saved (#799)

A `'return'` map saves each item failure as soon as it happens. When a provider is down or a usage
window is used up, every item fails, the map completes, and no resume can fill it.

The map takes `throwOn`, a list of failure kinds with the entries of `retry.on`
([ADR 0007](0007-durable-failure-outcomes.md#amendment-failures-that-must-not-be-saved-799)). An
item whose failure would be saved with a listed kind is not committed. From there the map behaves as
a default one: it starts no more items, lets the started ones finish and commits their outcomes,
successes and other failures alike, and rejects with a `FanOutError` that names the failed items and
the unscheduled ones. The journal stays `running`, so a resume replays the committed items and runs
the rest. Stopping, instead of running every item as `'return'` does otherwise, avoids starting work
that is likely to fail for the same reason.

- **Policy.** `throwOn` is outside the fingerprint and the components, like `onError`. Adding it on
  a resume changes nothing for the items that are already saved.
- **`cancelSiblings`.** The first failure cancels the other items, so it also decides what is saved
  for them. After a `throwOn` failure, no other failure is saved: those items are unfinished, not
  cancelled, and a resume runs them again. After a saved failure, the rest are saved as before,
  whatever their kind, because the result of the map is decided.
- **Nesting.** A map judges the kind of the effect behind a failure, also through a nested map or a
  wrapper. The outer map or child applies its own list, not the inner one's.
- **Forks** start fresh journals, as before.

This covers an outage. It does not cover many items that fail for lasting reasons: a map still has
no floor for how many items must succeed (#791; see the amendment at the end).

## Amendment: an accepted template edit keeps committed items, and warns (#758, 2026-12-24)

Prompts can live in template files ([ADR 0064](0064-prompt-templates-as-execution-dependencies.md)).
Its section 4 said that a completed step whose rendered prompt changed is refused even under
`--accept-code-change`. That holds for a step the body reaches again. The mapper of a committed item
does not run again, and neither does the body of a settled child frame (ADR 0007), so the edit was
accepted and nothing said that the saved outcomes came from the old prompt.

The edit is still accepted. A prompt written in the mapper can change under the #146 amendment, and
the same prompt in a template file follows the same rule: how an outcome was computed may change,
what it was computed from may not. But the resume now warns. It adds one `replayWarnings` entry per
settled map or settled child frame, with its ID, the changed template files, the prompts its calls
rendered and the fork that runs the calls whose prompt changed. Work inside other settled work is
covered by the outermost warning. The dry-run preview shows the same entries.

The record has the name of the prompt a call rendered, not its files. So every edited or removed
file counts that is under the root of the set that declares the name now. The same edit can rename
the entry or move the template to another root. Every removed template therefore counts for every
prompt, and every edited template for a prompt that no set declares any more. The cost is that an
unrelated edit can warn too.

Some edits give no warning:

- A call whose `prompt` was a string records no name. A template used only in `systemPrompt` or
  `appendSystemPrompt` is not recorded either, so it counts only through the call's `prompt`.
- A new file alone does not count. An existing template must change to include it, or the code must
  change to use it. An edit of code alone, such as an entry or mapper that uses another template, is
  a mapper edit under the #146 amendment.
- An edited template whose entry is renamed too, when another prompt set declares the old name.
- An embedded caller's `source` does not say where its prompts are. If its `files` list templates,
  every changed `.md` file counts.

Refusing the edit, as for an ordinary step, was rejected. It needs a new saved record of the files
behind each outcome, and it would be stricter than the same edit to a prompt in the mapper. An
author who wants the refusal puts the rendered prompt in the items or changes `version`.

The saved shape and the map fingerprint do not change.

## Amendment: completed work of an item that its map cancels (#919, 2026-12-24)

A run can be interrupted between the first saved failure of a `cancelSiblings` map and the outcome
of a started sibling. The resume saved that sibling as cancelled without calling its mapper, and
without the steps it had completed. Nothing visited those steps, so the check for skipped work
refused the run, on this resume and on every later one. The same happened when the failure came only
on the resume, before the sibling had reached all its completed steps again.

An outcome that is saved after the map's own cancellation now also owns the terminal steps, the
settled maps with a saved item and the completed or settled child frames that earlier executions
recorded in the item. An item that did not start in this execution, and had such work, is saved with
`attempts: 1` and a null `stepId`, as a started sibling without a cancelled step is. Zero attempts
still means an item without completed work.

- **Not run again.** The map's result is decided, so running the item again would only spend agent
  calls whose result the map no longer waits for, and the same journal must give the same outcome on
  every resume.
- **How the work is found.** A step records the map items around it. A map or child frame is found
  by the item's ID prefix, or by a step inside a frame whose long ID was hashed.
- **Not found** (until #939, see the next amendment). Two kinds of work have no trace of the item in
  the record: work that it did through a view bound outside the map (`ctx.within`), and a completed
  child frame with a hashed ID that recorded no step. They are not claimed, and such a run is still
  refused.
- **Unfinished work** is not claimed. A completed run marks it superseded, as before.

The saved shape does not change. An item that an older build already saved without its steps keeps
that outcome, so such a run needs a fork.

## Amendment: no count of items that must succeed, for now (#791, 2026-12-24)

#791 asked for a floor: when too few items of a `'return'` map succeed, the map fails and a resume
runs the failed items again. The option was designed and tried as `minOk: n`, and it is not built.

The reported failure was an outage that failed every item. The kind of the failure is the better
tool for that, because it needs no count and also works in the middle of a map. `throwOn` covers a
used-up window and an overloaded provider, and an expired login has joined it
([ADR 0007](0007-durable-failure-outcomes.md#amendment-an-expired-or-missing-login-791)). In a trial
of 18 cases of the std patterns in which every call was refused with HTTP 401, all 18 completed
without an answer when `authentication` was not listed, 7 with a floor of one, and none once it was.

- **What stays open.** Many items fail, and the kind does not say why: a step callback that throws a
  plain `Error` (`unknown`), a program that dies without output (`protocol`), or every item at its
  deadline (`timeout`). A lost connection was one of these cases until #950 gave it the kind
  `network`
  ([ADR 0007](0007-durable-failure-outcomes.md#amendment-a-connection-that-failed-or-was-lost-950-2026-12-24)).
  The probe in #791 throws plain errors, so with `std.patterns.throwOn` it still completes without
  an answer. Listing `unknown` too lets a resume finish it, but then one crashed item fails the run.
  Until a run is lost this way, the answer is a fork with `--reuse matching`, which asks only the
  failed items.
- **No floor inside std.** A floor of one in the shared settled map would tolerate nothing in a map
  with one item, such as a `mapReduce` with one chunk. A call that always fails would then fail
  every resume, and the caller could not change it.
- **What waiting costs.** Nothing. A floor changes no saved record and is no part of a map's
  identity, so it can be added at any time.

The design is kept in the closing comment of [#791](https://github.com/plx/quiet-choir/issues/791):
held failures, the early stop, what a crash and a resume do, and the rules for short lists and
nested maps.

## Amendment: work records the items that launched it (#939, 2026-12-24)

The #919 amendment left two kinds of work without a trace of their item. A step that the item ran
through a view bound outside the map records the items around the view, and a map or child frame
that it ran there has no ID under the item's prefix. A completed child frame with a hashed ID and no
step has neither. A run with such work was refused on every resume.

A settled map and a child frame now record `launchItems`, the ID prefixes of the map items that the
call ran in, outermost first. It comes from the scope that also collects what a saved item owns, not
from the ID. A step records it only when its `mapItems` do not list the same items. A cancelled item
claims the work whose list names it, so work under its prefix that something else launched is not
claimed any more.

- **Part of the first save.** The field is saved with the start of the work, so no write is added. A
  list of owned IDs in the item's journal entry would be rewritten for each step that the item
  starts.
- **`mapItems` keeps its meaning.** Fork reuse and the healed check read it to tell which steps are
  independent, so a step launched through an outside view still counts as outside the map there.
- **A shared step belongs to the item that launched it.** Items can share a step through an outside
  view, such as a setup step whose promise the body keeps. Once the item that launched it is saved
  or cancelled, a later call of that step in a resume is refused with `Duplicate step ID`, as for
  the work of any saved item. Before this change, such a call still worked after a cancelled item.
  Run a shared step before the map.
- **Older records.** Work without the field is found by the #919 rule. A run that was interrupted
  with one of the two kinds before this change is still refused and needs a fork.
- **Not identity.** The field is in no fingerprint. It is revision 35 of the record schema.

## Amendment: an item refused more work after the run has failed (#954, 2026-12-24)

When another branch of the body fails, the running effects of an item still finish, and its next
launch fails with "Workflow is closed". An item of a `'return'` map that caught this error and
returned a fallback was saved with the fallback, so a resume never ran the refused step. An item
that threw an error of its own was saved with that error, and so was one whose nested map or child
was refused.

The refusal is now fatal, whatever was launched, and it marks the item and every scope around it. An
item with the mark is saved only when a step of it failed by itself. Otherwise it stays `running`,
and a resume runs its mapper again and replays the finished steps. A child frame follows the same
rule in both modes: it ends `failed` without a saved outcome, also when its body returned a value.
Without a journal nothing changes, because only the body that has ended sees the result.

The mark is the `unfinished` mark of
[ADR 0029](0029-persist-interruptions-as-resumable-suspensions.md#amendment-ticks-deadline-lets-running-work-finish-23),
with the refusal beside it. The refusal is needed because the mark alone also stands for a body that
read `ctx.signal`, which must not keep an item from being saved when nothing stopped the run.

In a `cancelSiblings` map such an item also stopped its siblings, although none of its effects had
failed: a paid session of a sibling was lost, and a resume started it again. An item that fails with
the refusal, or after it with an error that names no step, no longer cancels the map (#964). This is
the rule of tick's deadline. An item whose own step fails still does.
