# Review instructions: distributed plugins and skills

Agents read these skills as the operating manual for quiet-choir and act on them without checking
the source. A wrong statement here produces wrong workflows and unsafe commands downstream, so
accuracy matters more than prose. `AGENTS.md` in this directory is read as project context.

## Already enforced by `skills:check`; do not report

`scripts/check-skills.mjs` already fails the build for:

- Any difference between the two copies outside a `skills-difference` region listed in
  `skill-differences.json`.
- Dangling links, missing anchors, and links that escape the package or point into the repository's
  `docs/` tree.
- `$ARGUMENTS`, positional `$N` or `!` pre-execution in commands.
- A pattern fence that differs from its `examples/patterns/` source.
- Frontmatter or manifest errors, and marketplace source paths.

It also compiles every complete TypeScript example. Do not ask for "the other copy" to be updated,
and do not comment on the duplication itself.

## Important here

- A statement about runtime behavior, a CLI flag, an exit code, a JSON field, a step ID shape or an
  API signature that the code in the same PR does not support. Check claims against the source, not
  against other docs. Past findings include promising that every transition is streamed, and
  at-most-once language for an at-least-once effect.
- An operational recipe that is unsafe or cannot work as written: run artifacts or state written
  without private permissions, output redirected into a directory that may not exist yet, run IDs or
  temporary names that can collide between runs, unquoted paths in generated shell commands, or a
  command that destroys state without saying so.
- A recipe that teaches a workaround after the runtime gained a primitive that supersedes it.
- A proposal or research idea described as current behavior.

## Also check

- A new `skills-difference` region or allowlist entry gives a genuinely host-specific reason (Claude
  Code invocation, background-task and Monitor recipes, the `/quiet-choir:run` command). Text that
  merely drifted between copies is not a host difference.
- References stay self-contained after installation. The link check cannot see prose that sends the
  reader to a repository file by name (for example "see `docs/storage.md`"); the needed content
  belongs in a bundled reference instead.
- The skill's frontmatter `description` still covers what the skill now teaches; a new capability
  that agents cannot discover from the description is a Nit.
