# 0017: Infer from schemas and normalize values at durable boundaries

## Status

Accepted. Amended by #829: a workflow input is parsed once per execution, and an input omitted on a
resume or fork is restored from the checkpoint only when the current schema parses the saved value
back unchanged. The two Decision paragraphs and the Consequences paragraph marked #829 describe it;
the rest is the original record.

## Context

Returning `AgentResult<T>` required manual output projections even when metadata was not needed.
Optional object properties could survive Zod parsing as own undefined members, then fail only at a
late checkpoint. Callback return inference could widen the schema's promised type and hide a final
validation failure. Built-in CLI compiler defaults allowed unchecked array access before effects.

## Decision

Expose `value()` on both agent clients. A schema selects the existing structured call; otherwise it
uses the text call. Project output inside the tracked operation, after the usual effect pipeline.
Keep full results and semantic identities unchanged, including the error mode. Settled successes
contain the output and settled failures retain the original error. Ignoring a failed direct-output
call remains an owned failure. Successful live agent completion events expose detached usage and
session metadata; replay/reuse events do not double-report it.

Canonical JSON copying omits undefined own object members recursively. It still rejects undefined
roots and array elements, holes, special numbers, cycles, instances, symbols, and accessors. Errors
name the workflow/step boundary and JSON path. `JsonInput` admits optional dependency members;
`JsonValue` remains the strict persisted representation. Normalize parsed input before invoking the
body and normalize revalidated return copies, so fresh execution and replay expose the same keys.
Revalidated return copies preserve schema field order: sorting them could change downstream prompts
that embed JSON text. Storage/fingerprints still sort keys. Previously accepted values retain their
canonical bytes and semantic fingerprints. No checkpoint epoch change is needed.

Parse a workflow input once per execution, and tell supplied input from restored input (#829). Input
the caller supplies, and a new run's missing input, is new data: its canonical copy is parsed, and
the parsed value is what the body receives and the checkpoint stores. Input the caller omits on a
resume or fork is the checkpoint's own value, already parsed. It is parsed again, because the schema
may have changed, but must come back unchanged (canonical digests compared). Otherwise the omission
is refused before the body, any effect or any write, and no fork record is created: a schema such as
`z.number().overwrite((n) => n + 1)` would turn a saved `2` into a `3` that nobody supplied. The
caller resolves it by supplying the original input again, which resumes when it still parses to the
saved value, or by starting or forking a run with an explicit input. The raw input is not saved and
a schema is not inverted, so the refusal can only state that condition; it never repeats a value.

`prepareInput` (`src/workflow/runtime/prepare-input.ts`) owns this rule (#829). Its one result feeds
the resume gate, the body, the saved record, a fork's `forkedFrom.differences`, `checkResume` and
`workflow check-resume`, so inspection and execution cannot disagree. The refusal keeps the existing
codes: a resume reports `run.input_changed`, or `run.incompatible` when another component changed
too, with `input` in `changed` and the added `reason: 'input_not_restorable'` and
`canResupplyInput`, and a run-gate refusal of such a run sets `inputRequired`, even when the input
was supplied, so that its advice never drops `--input`; a fork reports `usage.input_schema` with the
issues when the saved value no longer validates, otherwise `run.input_changed`.
`--accept-code-change` waives code and schema drift, never this check, and a record-drift or
old-format refusal comes first. This rule covers workflow input only; how a replayed step or agent
output is revalidated has not changed.

Wrap the whole workflow/local-step callback type in `NoInfer`. Schemas alone infer their contracts,
while callbacks are checked against them. This placement preserves contextual enum returns in
workflow callbacks with context parameters. Zero-parameter callbacks can still widen literals and
need `as const` or a return annotation. `ctx.poll` adds an inferred first overload that captures a
zero-parameter `observe` or `done` callback's result in a `const` type parameter checked against
`NoInfer<PollReadonly<T>>` (and `NoInfer<PollReadonly<N>>` for the note; `PollReadonly` accepts the
readonly tuples `const` makes of array literals), so poll callbacks, with or without parameters,
keep literals while `T` still comes only from `schema` (#320). A callback with parameters keeps the
explicit overloads' `NoInfer`-wrapped signature, which already preserved its literals, and resolves
to them. Do not cast output schemas to invent a stronger type.

Use `z.object` as the default, with local unknown-key stripping and closed generated schemas.
Reserve `z.looseObject` for intentional unknown-key retention, subject to the existing Codex wire
compatibility policy. Recursive `catchall(z.json())` is not a substitute for a concrete contract.

Built-in typechecking adds `noUncheckedIndexedAccess`, without `exactOptionalPropertyTypes`. Report
effective compiler options as plain data with enum names, and render them in human output. Project
tsconfigs retain their own policy. A resumed CLI run rechecks types before importing code.

## Consequences

Previously invalid undefined object members are now accepted and omitted. Array mistakes remain
visible instead of silently becoming null. New callback/typecheck diagnostics can block an unchanged
in-flight CLI resume before the body runs; explicit source-change recovery is available. Runtime
validation remains necessary, and casts can still defeat TypeScript's checks.

Since #829, an edit that adds a default to the input schema, or drops a member the saved input
holds, makes the saved value parse to a different one. A resume already refused it; a fork that
omits its input refuses too, instead of running with the edited value and recording an `input`
difference. Supply the input to that fork.

The active comparison batch stays gated; broad port cleanup and removal of output casts, catchalls,
and JSON round-trips remain #65. Both distributed plugin copies teach the new authoring contract.
