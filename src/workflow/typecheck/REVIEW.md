# Review instructions: type check and durability lint

The durability lint (`durability-lint.ts`, ADR 0041) is a pure, deliberately syntactic, best-effort
pass over the same program as the type check. `program-cache.ts` is an internal cache that the type
checks of one command, or of one test suite, may share.

## Important here

- A lint rule that can fire on a shape it cannot prove hazardous. False positives fail
  `workflow validate` on correct workflows, so precision outranks recall.
- Lint findings mixed into compiler diagnostics, the lint run before a clean type check, or a lint
  finding that blocks anything except `workflow validate` (every other loading command only warns).
- API detection by text (a method named `map`, a parameter named `ctx`) instead of by resolved type.
  Receivers are resolved by type, including aliases and subtypes of `WorkflowContext` that the type
  checker resolves.
- A retired rule number (QC006) reused, or a rule number's meaning changed.
- A change to `TypecheckPlan`. It is digested into registry keys and persisted in launch records.
- The program cache given an `oldProgram`, persisted, or kept from one command to the next, such as
  in a module-level variable. A command that checks several workflows creates one cache and drops it
  at its end. Reusing it must not change a diagnostic: `test/typecheck.test.ts` compares cached
  checks with fresh ones, so a new kind of reuse adds its case there.
- A run that holds a program cache while it works, other than under a tick.

## Also check

- A rule change comes with cases under `test/fixtures/durability-lint/`, an update to the rule
  reference (`docs/cli-contract.md` and the skill's "Durability lint" section), an ADR 0041
  amendment when the rule's scope changes, and a corpus that still lints clean (`durability:check`).

## Do not report

- Known false negatives that follow from the lint being syntactic, such as an effect function
  detached from the context (`const step = ctx.step`) or a destructured binding. ADR 0041 defines
  the root receiver as the `WorkflowContext` parameter and its documented member chains, not values
  flowing out of it. Report a false negative only for a form the rule claims to cover.
- The deliberate lint violations under `test/fixtures/durability-lint/`.
