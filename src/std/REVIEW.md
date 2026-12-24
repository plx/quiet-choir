# Review instructions: standard library (`quiet-choir/std`)

The scope and rules are in ADR 0068 and `docs/std.md`. std builds only on the public entry point,
and the durability lint does not read it (`docs/architecture.md`), so durability hazards that the
lint would catch in a workflow must be caught here by review.

## Important here

- A pattern's settled-map mapper that changes which steps it records or what it returns, while its
  `std.<name>/<n>` constant stays the same. The map identifies its mapper by that constant and not
  by its source (ADR 0008, #663), so a resumed run would mix items the old and the new mapper
  computed. A mapper that runs a settled map of its own is bumped together with the inner one. A
  bump is an identity change, with the decision and `CHANGELOG.md` entry that requires; a pure
  refactor keeps the constant. `std.flow` passes the caller's mapper and sets none.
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
- A settled map or an `onError: 'return'` agent call that does not set `throwOn` from
  `pattern-kit.ts` (`std.flow` included), so a rate limit or an expired login would be saved as a
  failed vote. The tests force a case only for a pattern with a map of its own. One that only has
  such a call needs an entry in `others` in `test/std-mapper-versions.test.ts`.
- Settled-map items that omit the rendered prompt (`std.text.promptText(...)`) or the calls'
  placement, or a pattern that does not forward `version` to its settled map. A pattern that accepts
  `calls.worktree` puts its JSON form in each item too.
- Released text edited in place: default prompts, schemas and their `.describe()` text, personas,
  lenses, and a role's tools, model or effort. These change only by adding a new name, because
  existing runs and their identities depend on them.
- `committed-artifact/1` or `assert-clean/1` recorded behavior changed without a version bump.
- A Git range helper that accepts an empty range, a range starting with `-`, or one containing NUL.

## Results and schemas

- `status` is typed `Health` (from `std.data`) and computed with `statusOf` in `pattern-kit.ts`. It
  is `'degraded'` exactly when a tolerated call failed, and `failures` counts those calls. Flag
  `status` used to report the pattern's outcome (that goes in a named field), or a result that
  spells out its own status union.
- Shared shapes have one owner: the settled-map item record is `PromptRecord` in `pattern-kit.ts`,
  and dependency-graph analysis is `dependency-waves.ts` (behind `std.data.topoWaves` and
  `decompose`). A pattern that redeclares the record or analyzes a graph again is a finding. Both
  owners are internal, so neither may leak through `src/std/index.ts` or `std.patterns`.
- Agent-output schemas avoid records, tuples, discriminated unions, loose or catchall objects, and
  regex or format validators (input-side schemas such as `Sha` and `Argv` are exempt).
- `std.flow` passes the caller's callback as the mapper rather than wrapping it. Patterns never call
  `ctx.workflow`.

## Already enforced; do not report

The import allowlist (ESLint accepts only `../index.js`, flat sibling modules and `node:` built-ins,
so a bare package such as `zod` is rejected; `z` comes from the entry point), the flat layout,
same-named result schemas and their digests (`test/std-result-schemas.test.ts`), output-schema
restrictions and digests (`test/std-types.test.ts`), persona and lens digests, `readers` needing no
grant and `git push` denied by default (`test/std-roster.test.ts`, `test/std-lenses.test.ts`), and
the 30-line recipe limit.

## Also check

- Step IDs in the TSDoc of a pattern match the IDs the code produces.
- A new pattern or helper is documented in `docs/std.md` (its table and section), and a new recipe
  under `examples/patterns/` comes with a hand-written test.
- A new result schema is added to the list in `test/std-result-schemas.test.ts` with a pinned
  digest.

## Do not report

- `reviewRevise` and `tolerantPanel` keeping their older options, results and step IDs. They are
  documented legacy exceptions.
