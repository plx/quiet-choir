# Review instructions: library source

These checks apply to every change under `src/`. Directories with their own `REVIEW.md` add more.

## Public surface

The public entry points are `src/index.ts`, `src/harness-kit.ts`, `src/integrations/decision.ts`,
`src/integrations/github.ts` and `src/std/index.ts`. TypeDoc (`docs:check`) already fails on an
undocumented or unexported public symbol, so do not report missing API comments.

- An export added to an entry point is deliberate. Flag an implementation detail that becomes public
  by accident, a re-export of an `@internal` declaration, or an internal re-export that is not in
  its own tagged statement (as `lockRun` is in `harness-kit.ts`).
- Changed generics, `Omit`/`Pick` types or option types that reject a call that compiled before, or
  accept one the runtime refuses. Past reviews found both. Explicit `defineWorkflow` type arguments
  are deliberately all-or-nothing (`docs/roster.md`); do not suggest overloads that would reopen the
  holes this closes.
- Option schemas are strict. An option object that silently accepts unknown keys lets a typo pass as
  a no-op.

## Errors across module instances

The CLI loader imports workflow code in its own module instance, with its own copy of `quiet-choir`,
so the runtime recognizes public errors by registry-symbol brands (ADR 0028). A branded class's
`Symbol.hasInstance` checks the brand, so `instanceof` against it works across instances.

- Every exported `Error` class is branded under its own name in a static block, parent first. The
  `Symbol.for` keys and the name chain change only with a stated compatibility plan.
- `test/error-brand.test.ts` checks the classes of the root and `harness-kit` entry points
  automatically. A new error class exported from `github`, `decision` or `std` needs an explicit
  brand test there.
- `instanceof` against an unbranded class, or a module-scoped `WeakMap` or identity lookup on
  objects that can come from the workflow's module instance, silently fails under the CLI: a
  finding. Errors replayed from fixtures keep their `kind` but not their class, so code that handles
  them branches on `kind`. Handling never walks `cause` chains or reads message text.

## Layering

- ESLint enforces that `src/workflow/`, the runtime included, imports neither values nor types from
  `src/std/`, `src/integrations/`, `src/cli/`, `src/commands/` or oclif, and that `src/std/` and
  `src/integrations/` import only the public entry point (plus the named shared registries). Do not
  report static imports it would reject.
- Review what those rules cannot see, as Important: a dynamic `import()` across a boundary, the same
  forbidden imports from `src/application/` (no boundary covers it), and core code that loads a
  native harness implementation instead of resolving adapters lazily (harness declarations are
  allowed; ADR 0027).
- A new import guard goes under `no-restricted-imports` for an area boundary and under
  `@typescript-eslint/no-restricted-imports` for a pure module, because a later flat-config entry
  for the same rule and file replaces the earlier one. `test/import-boundaries.test.ts` catches a
  replaced guard, so report only a guard whose patterns miss a spelling of the path they mean to
  block.
- Plans and results that cross the CLI executor boundary are plain JSON data. An error object,
  compiler object, file handle, logger, callback or class instance in a plan or result type is a
  finding.
- Core orchestration never spawns processes directly; it goes through the injected `ProcessRunner`.
