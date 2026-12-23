# Review instructions: workflow packages

`merge-down.quiet-choir` lands pull requests on a real repository, `execute-epic-ticket.quiet-choir`
implements tickets, files follow-ups and lands them through merge-down, and
`epic-burndown.quiet-choir` runs execute-epic-ticket once per ticket. They act on GitHub with the
operator's credentials. Review them like deployment code: a bug publishes, merges or files something
on GitHub that cannot be taken back.

This file lives outside the package roots on purpose. Every regular file under a `*.quiet-choir`
root is part of that package's source fingerprint (ADR 0065), so a file added there (including a
`REVIEW.md` or notes) changes the fingerprint and makes strict resume refuse the package's in-flight
runs. Flag any non-runtime file added under a package root.

## Important here

- Failing open on an agent's report. An omitted, partial or uncommitted result must not count as
  success. Every requested fix needs a result and a commit, reported fixes are verified against the
  worktree, claims and follow-up keys are checked for duplicates, and incomplete follow-up filing
  stops the run.
- An agent given a way to write to GitHub or push. Rosters deny `Bash(git push:*)` and allow only
  read-only `gh` subcommands. GitHub writes go through `quiet-choir/github` or the package's
  versioned steps, never through an agent.
- A merge that is not the single `land/merge` step: guards reread on every attempt, then the REST
  `PUT pulls/N/merge` with `sha` set to the gated head, or, only when GitHub answers that with its
  403 for a stacked pull request, `PUT pulls/N/merge-async` with the same `sha` and
  `merge_action=direct_merge`. Never auto-merge or a merge queue, and never a merge decided on
  guards read in an earlier step.
- A head published without a passing check suite at that exact head from a clean tree, or a push
  that is not `--force-with-lease` against the recorded tip.
- A versioned `ctx.step` (`identity: 'version'`) whose recorded behavior changes without a version
  bump, or a mechanical step that writes before reading the state a crashed attempt may have left.
- GitHub semantics past reviews got wrong: closing references in every form (`#N` and
  `owner/repo#N`) and every issue a pull request closes, pagination of review threads, failing
  closed on code-scanning lookup errors, a merged pull request recorded as merely closed, check-run
  deduplication keys that collide across apps or reruns, and stacked pull requests gated on stack
  position instead of their base.
- An issue lookup that can match the ticket or epic itself, or that moves an issue from another
  parent.
- Unquoted paths in generated shell commands, or unescaped text in generated Markdown tables.

## Also check

- A change to a workflow's path adds a rehearsal case under `packages/rehearsals/<package>/`
  (`<case>.json` plus `<case>.fixtures.json`, or the name of another case in its `fixtures` when
  only the input differs). A change to a package's entry, roster or prompt names updates the
  `PACKAGES` table in `scripts/rehearse-packages.mjs`.
- `execute-epic-ticket` imports merge-down's helpers, includes merge-down in its fingerprint, and
  has a rehearsal case built on merge-down's fixtures, so a merge-down change must keep the
  execute-epic-ticket cases and README true as well.
- Prompt templates under `**/*.quiet-choir/prompts/` are step identity and excluded from Prettier.
  Any byte change to a released template changes identity.
- Setup failures still clean up their worktrees, and dependency caches are invalidated when
  `package.json` or the lockfile changes.
- A package README's input table, case list and behavior description still match the code.
- A new package is added to the `PACKAGES` table, to `scripts/check-durability-lint.mjs`, and to the
  `typecheck` script in `package.json`, with its own `tsconfig.json`.

## Already enforced; do not report

`packages:rehearse` checks validation, the package section, every rehearsal (unused fixture rules,
unexpected command failures, step order, child frames), raw `ctx.claude`/`ctx.codex`/`ctx.agent`
calls and multi-line literals in `workflows/`. `durability:check` lints the workflow modules.
