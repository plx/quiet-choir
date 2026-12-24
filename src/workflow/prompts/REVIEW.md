# Review instructions: prompt templates

Rendered prompt text is step identity (ADR 0064, `docs/prompts.md`). Any change that can alter the
bytes a template renders to, for a template that already rendered, changes the identity of every
recorded step that used it.

## Important here

- A change to the fixed engine settings listed in `docs/prompts.md` (strict undefined, no
  auto-escaping, `trimBlocks` and `lstripBlocks`, `keepTrailingNewline: false`, the fuel limit, a
  printed null refused, no custom filter but `or_none` and no custom globals,
  `random`/`randrange`/`lipsum` removed, no date-time module or `pycompat`). The nondeterministic
  built-ins were a real durability hole and must stay removed.
- A finalizer that returns the value it was given. That prints the JavaScript form, `1` for `1.0`,
  and so moves step identity; it must throw or return undefined.
- `minijinja-js` imported anywhere but `engine.ts`, or the engine loaded eagerly on
  `import 'quiet-choir'` instead of on the first render or check.
- An `include`, `extends` or `import` whose target is not exactly one string literal, an
  `ignore missing`, or a target that can escape the prompt root.
- Front-matter keys other than `description` accepted.
- Rendering turned into a durable effect, a `PromptError` that can be retried or settled instead of
  failing the run, the template name (`promptTemplate`) entering identity, or a `Prompt` hashed
  differently from the equal string.
- A source fingerprint that covers less than every file under each prompt root.

## Also check

- The render goldens in `test/prompts.test.ts` are a gate. A moved golden needs an explicit identity
  decision, never a refresh; a `minijinja-js` bump must leave them unchanged.
- A new template directory outside a `*.quiet-choir` package is added to `.prettierignore`, because
  a formatter must never rewrite rendered text. One pattern there already covers every package.
