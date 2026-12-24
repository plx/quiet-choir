# 0005: Separate step identity from execution policy

## Status

Accepted. Supersedes the all-options/retry compatibility rule in ADR 0002; other durability and
ownership guarantees remain in force. Superseded in part by
[ADR 0007](0007-durable-failure-outcomes.md) (its checkpoint-format choice). Extended by #240: the
unfinished-identity rule also covers inline child frames (see the note under Decision).

Amended by #620 (ADR 0063 section 3): a registered harness's options enter identity as its schema
parses them once. Options from a roster entry or `defaults.harnesses` were parsed when the role
resolved and again when it was called, so a schema whose transform changes its own output gave
`ctx.roster.X` another request and fingerprint than the same options through `bind`. The role now
keeps the authored options and the call parses the merged result. The fingerprint of such a roster
or defaults call changes on purpose. So does that of a roster call that passes `addDirs` when the
entry has none and the schema supplies a default list, which the call used to append to. The harness
revision does not change, because the author's option semantics did not. A completed step of such a
call no longer matches on resume, so finish the run on the older build or fork it. Every other
fingerprint, grant digest and public manifest stays the same.

Amended by #672: `identity: 'version'` on `ctx.step` is public (see the
[amendment](#amendment-steps-identified-by-version-are-public-672)).

Amended by #24 on 2026-12-24 ([ADR 0071](0071-answer-through-a-report-tool.md)): `answerBy` is
execution policy, like `retry`. It says how a typed answer comes back, not what it is, so it is
never hashed, and changing it never invalidates a finished step. Amended by #23 on 2026-12-24
([ADR 0071](0071-answer-through-a-report-tool.md#amendment-a-resume-uses-saved-reports-23)): a
report that an unfinished step has saved can finish it when nothing in its identity but `schema` has
changed. Finished steps keep the strict rule. Amended by #23 on 2026-12-24
([ADR 0074](0074-continue-the-last-session.md)): `retry.session` is execution policy too, and an
unfinished step whose schema alone changed goes on with its last session.

## Context

Timeout, turn, and budget failures saved no reusable result, yet increasing their limits made the
old opaque fingerprint incompatible. CLI source fingerprints also prevented editing a constant.
Renaming failed steps could perform more writes before the skipped-step gate permanently rejected
the run. Limits need an explicit, inspectable recovery path that retains completed work.

## Decision

Hash semantic components independently: kind, local dependencies or agent prompt, result schema,
explicit model/effort, resolved cwd, and remaining capabilities. Completed effects enforce these
hashes and name changed components. Timeout, Claude turns/budget, retry, and adapter process limits
are execution policy. They never invalidate completed results. An unfinished identity may change;
preserve its old hashes and timestamp and emit `step.redefined` after saving. On successful body
replay, unvisited unfinished records become `superseded`; unvisited completed records still fail.

The same rule applies to inline child frames (#240): a failed, cancelled or superseded frame that no
committed outcome owns and whose subtree holds no completed or settled work may change its name,
version, input or schemas. The replaced identity goes to the frame's `redefinitions` history and
`child.redefined` is emitted after saving. Running, suspended, completed and settled frames keep
their identity. The predicate and the frame lifecycle are in the #240 amendment of
[ADR 0026](0026-inline-children-and-definition-registry.md).

Resolve policy in the core from adapter-reported defaults, call-site values, then ordered matching
run overrides. Adapters report defaults through optional `Harness.policyDefaults`; the core never
imports an adapter or invents defaults a custom harness did not declare. Reported binary, output
cap, and kill grace are diagnostics for the adapter's enforced configuration. Unknown native model
configuration remains `requestedModel: null`. Adapters must honor resolved limits in requests.

Overrides are plain data in run options and CLI plans. Validate all rules before effects; append new
rules to saved ones, with later fields winning. A reset clears saved rules and their model
permission first. New model/effort overrides require explicit authorization, retained for bare
resumes. They change only unfinished attempts, without changing source identity or rerunning
completed calls. Capability changes cannot be policy overrides. Rules are matched as steps are
visited; warnings for unmatched rules describe only that path and are saved for inspection. Profiles
will add another precedence layer in their own change; unknown rule fields are rejected.

Each started attempt saves its fingerprint, fully resolved runtime retry policy, known adapter
limits, value sources, requested model/effort, timestamps, and outcome. Start persistence precedes
the external action. A `running` attempt after interruption has unknown external outcome. Existing
failed-attempt usage metadata is retained; this is not a complete cost ledger. Agent retries now use
the same runtime mechanism as local retries and default to one attempt.

CliHarness defaults become 25 Claude turns and a 900,000 ms deadline; the $0.25 Claude per-call
spend guard stays. Higher limits do not make repeating edits safe. There is no Codex dollar cap.

New checkpoints use format version 2. Version 1 is readable for inspection but cannot resume here.
Its opaque hash cannot be separated reliably, and incomplete old attempt policy must not be
invented. Refusal leaves checkpoint bytes unchanged and points to the original runtime or a new run
ID. This is acceptable for the private 0.0.0 prototype; no migration engine is introduced.

## Consequences

A CLI resume can recover failed limits without touching source or redoing completed effects.
Embedded call-site limit edits also work when the caller's run fingerprint stays compatible. Source
edits, workflow identity, input, and cwd remain governed by existing run-level checks; code
compatibility is separate work. Repeated effects remain at least once, with no rollback. Policy and
requested models now appear in plaintext checkpoints, while prompts and dependency values remain
represented by hashes (unless the workflow separately stores them in results).

## Amendment: steps identified by version are public (#672)

Date: 2026-12-24.

A local step hashes its callback's source text and its optional `version`. The built-in helpers use
`identity: 'version'` instead, which hashes only the version, so that a release that reformats one
strands no run. The field was marked `@internal` and stripped from the published types, yet the two
bundled packages set it in 23 steps. That typechecked only because they compile against the source.
A package outside this repository that copied them did not compile.

The field is now public, as it is. No behaviour changes. A completed step with it replays after its
callback was edited, and refuses after its `version` changed. Alternatives:

- **Keep it internal and recommend a thin callback**, `run: (context) => sync(context, input)`. An
  edit of `sync` is just as invisible then, without saying so, and a rename still strands runs. The
  bundled packages would stay a privileged exception.
- **Offer it only through a std helper.** That is a second spelling of `ctx.step`.

The risk is an author who edits the callback and forgets the version. A strict resume still refuses
changed source files. `--accept-code-change` accepts them, and a fork does not ask at all: both
reuse the old result without a warning. The API comment and the guides say so, and the default stays
the source text, which notices the edit. Polls keep the rule of
[ADR 0059](0059-keep-poll-callback-identity-as-loaded-source.md), and a map's `mapperVersion` stays
internal.
