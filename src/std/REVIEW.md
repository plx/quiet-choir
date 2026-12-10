# Review instructions: standard library (`quiet-choir/std`)

The scope and rules are in ADR 0068 and `docs/std.md`. std builds only on the public entry point,
and the durability lint does not read it (`docs/architecture.md`), so durability hazards that the
lint would catch in a workflow must be caught here by review.

## Important here

- An import of a bare package (`zod` included) instead of `../index.js`. The ESLint guard only
  checks relative paths. `z` comes from the public entry point so that std and the workflow share
  one module instance.
- The durability lint's hazards in pattern code, which no tool checks here: a discarded effect
  promise (QC001); `Date.now()`, `Math.random()`, `performance.now()`, `crypto.randomUUID()`,
  `process.env` or a synchronous `fs` call outside a step (QC002); a durable call inside a step's
  `run` or a poll callback (QC003); `Promise.race` or `Promise.any` over durable calls (QC004); and
  a literal step ID reused in one namespace or inside a loop (QC005). Also flag step IDs derived
  from completion order.
- A pattern that is not scoped under `ctx.scope(id)`, or that runs any effect before its team is
  checked (`XTeam.from(options.team)`) and its options are validated.
- A tolerated failure handled by `try`/`catch` or by filtering results, instead of a settled map or
  an `onError: 'return'` call. A required call (author, planner, reducer, synthesizer) must throw.
- Settled-map items that omit the rendered prompt (`std.text.promptText(...)`) or the calls'
  placement, or a pattern that does not forward `version` to its settled map. A pattern that accepts
  `calls.worktree` puts its JSON form in each item too.
- Released text edited in place: default prompts, schemas and their `.describe()` text, personas,
  lenses, and a role's tools, model or effort. These change only by adding a new name, because
  existing runs and their identities depend on them.
- `committed-artifact/1` recorded behavior changed without a version bump.
- A Git range helper that accepts an empty range, a range starting with `-`, or one containing NUL.

## Results and schemas

- `status` is `'degraded'` exactly when a tolerated call failed, and `failures` counts those calls.
  Flag `status` used to report the pattern's outcome; the outcome goes in its named field.
- Agent-output schemas avoid records, tuples, discriminated unions, loose or catchall objects, and
  regex or format validators (input-side schemas such as `Sha` and `Argv` are exempt).
- `std.flow` passes the caller's callback as the mapper rather than wrapping it. Patterns never call
  `ctx.workflow`.

## Already enforced; do not report

The import guard and flat layout (ESLint), same-named result schemas and their digests
(`test/std-result-schemas.test.ts`), output-schema restrictions and digests
(`test/std-types.test.ts`), persona and lens digests, `readers` needing no grant and `git push`
denied by default (`test/std-roster.test.ts`, `test/std-lenses.test.ts`), and the 30-line recipe
limit.

## Also check

- Step IDs in the TSDoc of a pattern match the IDs the code produces.
- A new pattern or helper is documented in `docs/std.md` (its table and section), and a new recipe
  under `examples/patterns/` comes with a hand-written test.
- A new result schema is added to the list in `test/std-result-schemas.test.ts` with a pinned
  digest.

## Do not report

- `reviewRevise` and `tolerantPanel` keeping their older options, results and step IDs. They are
  documented legacy exceptions.
