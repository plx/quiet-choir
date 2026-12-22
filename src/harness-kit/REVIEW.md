# Review instructions: harness kit

`quiet-choir/harness-kit` (`src/harness-kit.ts` plus this directory) is the public contract for
third-party adapters (ADR 0027, ADR 0043). Its helpers are public API: a silent change to a helper's
signature or semantics breaks adapters outside this repository.

## Important here

- An `@internal` tag on a declaration that `harness-kit.ts` re-exports.
- An adapter contract that allows more than one attempt per `invoke`, task input before process
  registration, adapter defaults entering identity, or credentials in recorded options or metadata.
- An option whose meaning changes without a bump of the adapter package's `revision`.
- The runtime treating a `'prompted'` adapter differently from a `'native'` one, or rewriting
  prompts.
- An output limit reported other than as `code: 'QUIET_CHOIR_OUTPUT_LIMIT'`.
- The environment scrub list shrinking (authentication and configuration names must stay).
- A doctor probe contract that allows paid inference.

## Also check

- A new conformance scenario adds its `HarnessConformanceCase`, an entry in the scenario list, and a
  negative defect case in `test/harness-kit.test.ts`, and the built-in adapters still pass it.
- No ESLint block covers this directory or `src/harnesses/`, so review imports by hand: core
  registration never imports native process implementations.
