# Prompt templates

Keep long prompts in markdown templates instead of template literals. A TypeScript index declares
each template with a Zod parameter schema, and each entry becomes a pure, synchronous function that
returns a `Prompt`. Before any effect, `workflow validate`, the execute preflight, `list-defs` and
`runWorkflow` check every template the workflow lists in `prompts`.

```ts
import { definePrompts, defineRoster, defineWorkflow, z } from 'quiet-choir';

const Issue = z.object({ number: z.number(), title: z.string() });

// Templates live in prompts/ next to this module; shared fragments in prompts/_fragments/.
const prompts = definePrompts(import.meta.dirname + '/prompts', {
  Review: {
    file: 'Review.md',
    params: z.object({ issue: Issue, diff: z.string() }),
    description: 'Review a diff against the issue it claims to close.',
  },
  ReviewerOrders: { file: 'ReviewerOrders.md', params: z.object({ repo: z.string() }) },
});

const roster = defineRoster({
  // Rendered once when the module loads; the entry stores the text.
  Reviewer: { harness: 'claude', appendSystemPrompt: prompts.ReviewerOrders({ repo: 'acme/api' }) },
});

export default defineWorkflow({
  name: 'templated-review',
  version: '1',
  input: z.object({ issue: Issue, diff: z.string() }),
  output: z.string(),
  roster,
  prompts: [prompts],
  run: (ctx, input) => ctx.roster.Reviewer.value('review', { prompt: prompts.Review(input) }),
});
```

`prompts/Review.md` reads its parameters as Jinja variables:

```jinja
---
description: Review a diff against the issue it claims to close.
---
# Review #{{ issue.number }}: {{ issue.title }}

{% include "_fragments/rules.md" +%}

    {{ diff | indent(4) }}
```

## Declaration rules

- `root` is an absolute directory (`import.meta.dirname + '/prompts'`) or a `file:` URL; a relative
  root is refused. Names are identifiers, PascalCase by convention. An entry takes only `file` (a
  root-relative `.md` path inside the root), `params` (a `z.object`) and an optional `description`.
- A call parses its parameters with the schema and rejects unknown top-level keys, then renders. The
  function's parameter is typed from `z.input` of `params`, so a missing or extra key fails
  typecheck. There is no `ctx.prompts`: call the imported function.
- A `Prompt` is `{ text, template, params }`, frozen, and `toString()` returns `text`. `prompt` on
  every agent call (raw, `ctx.agent(name)`, bound, roster) and Claude `systemPrompt` and
  `appendSystemPrompt` (calls, `bind`, roster entries) accept it. The runtime sends its text and
  fingerprints it exactly like the equal string, so switching a literal to a template that renders
  the same text keeps completed steps reusable. Roster entries, `defaults` and Codex options other
  than `prompt` take strings; use `.text` there.
- List every set in the workflow's `prompts`, and in each child that uses it, so the checks run.

## Template rules

- MiniJinja with fixed settings: strict undefined (a missing variable fails), no HTML escaping,
  `trimBlocks` and `lstripBlocks` (a tag-only line vanishes; any block tag or comment also eats the
  newline after it), one final newline dropped from every template including fragments, bounded fuel
  (a runaway loop fails with `OutOfFuel`). Built-in filters such as `tojson`, `indent`, `trim`,
  `join` and `default` work; there is one custom filter, `or_none`, and no custom globals, no
  date-time functions and no `dict.items()`.
- End a tag that closes a line of text with `+%}`. Write `{% include "x.md" +%}` for a fragment that
  ends in text. Prefer tag-only lines to `{%-`/`-%}`, which also strip blank lines.
- `random`, `randrange` and `lipsum` are removed, and any tag that names them fails the check.
- `include`, `extends`, `import` and `from` take exactly one string literal, resolved relative to
  the including file and confined to the root (no `..`, absolute path, escaping symlink, or path
  through a directory symlink back to an ancestor directory such as `sub/up -> ..`). A computed
  target, a list and `ignore missing` are refused. From `_fragments/a.md`, `"b.md"` means
  `_fragments/b.md`.
- Front matter, if the file starts with `---`, may hold only `description:` with a string value; any
  other key is an error. It never reaches the rendered text, and the entry's `description` wins.
- Test an optional parameter with `{% if name is defined %}`; reading an omitted one fails.
- Printing a null fails with kind `PrintedNull`, before the agent call; `workflow validate` cannot
  see it. For a `.nullable()` parameter, write `{{ x | or_none }}` to print `None`,
  `{{ x | or_none("unknown") }}` to print a fallback, or `{% if x %}` to leave it out.
  `{{ x or "unknown" }}` also replaces `0`, `false` and `''`. `default("unknown")` replaces only an
  omitted value, so a null still fails. A null inside a printed list, or one turned into text by
  `join` or `~`, still shows as `None`. Leave `or_none` off a number the template computes: `2.0`
  would print as `2`.
- Rendered text is step identity: do not let a formatter rewrite template directories.

## Checks and errors

| Check                                                            | Result  |
| ---------------------------------------------------------------- | ------- |
| Entry file missing or unparsable; a fragment unparsable          | Error   |
| Dependency target computed, a list, `ignore missing`             | Error   |
| Dependency target outside the root or missing                    | Error   |
| `\| random`, `randrange`, `lipsum` in a tag                      | Error   |
| A filter or test that does not exist, such as `x \| or_nome`     | Error   |
| Entry reads a variable `params` does not declare                 | Error   |
| Dotted path missing from a plain `z.object` (best effort)        | Error   |
| Entry compares an enum or literal with a string it cannot hold   | Error   |
| `params` key nothing in the entry, its includes or imports reads | Warning |
| Tag or comment that ends a line of text and joins the next line  | Warning |

`workflow validate --json` lists each node's checked sets under `workflow.prompts` (`[]` without
any): `{ root, entries: [{ name, file, description, variables, warnings }] }`. Errors fail
validation with exit 4 and name the prompt, file and line, for example
`Prompt Review (Review.md): reads variable autor, which its params schema does not declare`.
Warnings print as `[warn]` lines on stderr and appear in the JSON; `list-defs` reports the same
section and revalidates when a template changes. Fragments are not held to the schema (they may read
their includer's loop variables), so a misspelling there fails at render, with kind `BadInclude`.
The end of that message gives the fragment's own error and line, such as
`undefined value (in _fragments/thread.md:2)`; `file` and `line` are the outermost `include`'s. When
the message says `The engine does not say why`, what follows is only the most likely reason.

The comparison check covers `==`, `!=`, `in [...]` and `not in [...]` against string literals, for a
`z.enum` or `z.literal` parameter or a dotted path to one: `{% if lens == 'user_needs' %}` fails
when the option is `user-needs`, and the error lists the options. It skips fragments, filtered
operands, unions, arrays and records, and any name the template or its includes also bind (`for`,
`set`, an import, and every name in a `with`, `macro` or `call(...)` tag). When several prompts of a
set share a file, a comparison fails only when the string is an option of none of them.

The joined-line warning covers the entry and its fragments, and names the fragment's file and line,
once per prompt set. In `At {{ file }}{% if line %}:{{ line }}{% endif %}` the `{% endif %}` eats
the newline, so the next line is glued on; a blank line after it is lost the same way. Close the tag
with `+%}` (a comment with `+#}`) to keep the break, or with `-%}` if the join is intended. A plain
`include` alone on its line gets no warning.

Every parameter, template or engine failure throws `PromptError` (`prompt`, `file`, `kind`, `line`),
a fatal authoring error: it fails the run even inside an `onError: 'return'` map or step, is never
retried, and is never journaled as a settled item.

## Templates are execution dependencies

Every file under each declared prompt root of the static workflow tree (the workflow's `prompts` and
its declared children's), referenced or not, joins `workflow.identity.files` and `launch.sources`
beside the TypeScript sources, keyed by its path from the project root such as `prompts/Review.md`.
Validate, `check-resume` and execute report the same fingerprint. A directory symlink that leaves
the root or loops back to an ancestor is not walked, and a template path through one is refused, so
every file a render reads is hashed.

- Editing, adding or removing any file under a root between runs is a code change: resume and
  `check-resume` refuse with `Workflow code (prompts/Review.md) changed; ...`, the path also in
  `files`.
- `--accept-code-change` waives that and records the files in `codeChanges`, but a completed step
  that the body reaches again still fails its own fingerprint check when its rendered prompt
  changed: the preflight refuses with `Step <id>: prompt changed on a completed step` and a
  `--fork-from ... --invalidate <id>` command, and changes nothing. An edit no completed step
  renders (an unused fragment) resumes under the flag.
- Finished items of an `onError: 'return'` map and settled child frames do not render again. The
  accepted resume keeps their old answers and adds a warning to `warnings`:
  `Settled map <id> keeps its saved items, although prompt templates were edited or removed (<files>). …`.
  Preview it with `--dry-run --resume --accept-code-change`. If the old answers are not good enough,
  use the fork that the warning names: it runs only the calls whose prompt changed. The record has
  the prompt's name, not its files, so an unrelated template edit can warn too: any edited or
  removed file under the root that declares the name, any removed template, and any edited template
  when no set declares the name any more. To refuse such an edit instead, put the rendered prompt in
  the map's items, or change the map's or the child's `version` in the same edit.
- These edits give no such warning: a template behind a string `prompt`
  (`prompts.Ask(params).text`); a template used only in `systemPrompt` or `appendSystemPrompt`,
  unless it counts through the call's `prompt` template, for example because both are under one
  root; code alone, such as a mapper or an entry that now uses another template; an edited template
  whose entry is renamed too, when another set declares the old name; and an embedded `runWorkflow`
  whose `source.files` do not list the templates.
- A child with prompt templates must be declared: `ctx.workflow` refuses an undeclared one before it
  starts, and asks for `children: [child]` on its parent.
- Forks follow the code rules. A run launched by an earlier build from a prompt-declaring workflow
  needs one `--accept-code-change`.
- Keep varying text in parameters, not in template edits, when a prompt must change without an
  acceptance.

When a call's `prompt` is a `Prompt`, the step and attempt request summaries record its name as
`promptTemplate` (schema revision 20); a string prompt or a `Prompt` only in a system prompt records
nothing. It is outside identity. `workflow inspect` prints `template <Name>` on agent lines,
`inspect --json` has `request.promptTemplate` and `agents.recent[].promptTemplate`, and `onEvent`
sees `promptTemplate` on `agent.finished`.
