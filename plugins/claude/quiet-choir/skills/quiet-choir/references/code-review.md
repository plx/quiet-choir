# A harness's own code review

`ctx.codex.review(id, { target, focus?, ... })` runs Codex's built-in reviewer on commits, and
`ctx.claude.review` runs Claude Code's `/code-review`. Each is one durable step with typed findings.
Prefer them to a `codex review` or `claude -p '/code-review'` command: the step has a role, limits
and usage, and a failed or unusable review fails instead of looking like a clean change. For a
question of your own, such as "does this match the issue", call an agent with a prompt.

In a paid run on a change of about 40 lines, both programs found the planted mistake each time and
accepted the change without it. Claude reported $0.11 to $0.24 for a review. Larger changes cost
more and were not measured.

```ts
import { defineRoster, defineWorkflow, z } from 'quiet-choir';
import * as std from 'quiet-choir/std';

export default defineWorkflow({
  name: 'native-review',
  version: '1',
  input: z.object({ head: z.string() }),
  output: z.boolean(),
  // std.roles.NativeReviewer is the same role for Claude.
  roster: defineRoster({ NativeReviewer: std.roles.CodexNativeReviewer }),
  async run(ctx, { head }) {
    const review = await ctx.roster.NativeReviewer.review(ctx.id('review', head), {
      target: { base: 'origin/main' },
      worktree: { base: head, access: 'read' },
      onError: 'return',
      throwOn: std.patterns.throwOn,
    });
    return review.ok && review.value.output.verdict === 'pass' && review.value.output.complete;
  },
});
```

- `target` is `{ base }` (what HEAD adds since it left that branch, tag or commit) or `{ commit }`
  (what one commit changed). It covers commits only. An unknown name, an empty range, a first
  commit, a merge commit or, for `base`, a changed tracked file is a configuration error before
  anything is spent: it stops the run, also with `onError: 'return'`. A `worktree` keeps uncommitted
  changes out of the way. For a merge, pass `target: { base: '<merge>^1' }` and
  `worktree: { base: '<merge>' }`.
- `focus` is a short extra instruction. There is no `prompt`. The other options are those of any
  call; `bind` and roster entries cannot set `target` or `focus`.
- The result is that of `object`, with
  `output: { verdict, verdictFrom, complete, summary, findings, reviewed }`. A finding has `title`,
  `body`, `file`, `line`, `endLine`, `severity`, `preExisting` and `native`. Severities are
  `critical` (Codex P0), `high` (P1, Claude's `important`, or no known label), `medium` (P2,
  `pre_existing`) and `low` (P3, `nit`).
- Check `complete` with `verdict`. An incomplete review without findings does not mean a clean
  change. The step's warnings say what is missing.
- A reviewer lists a limited number of findings. A second round after the fixes can show more.
- A reply that is no review fails with kind `schema`; a used-up usage window is `rate-limit`.
- The identity has `target` and `focus` as written, not the commits that a name meant. Pass a commit
  ID, and put it into the step ID, for a new review of each commit.
- A fixture gives the review without `reviewed` under `output`. A dry run without one answers `pass`
  with no findings. It refuses an unknown name. The other refusals are only warnings in its report,
  because a dry run makes no commit for the review to look at. When no earlier step commits, the
  real run stops at them.

## Codex

- It runs in a private `CODEX_HOME` with copies of the login and the user's `AGENTS.md`, because the
  verdict and the tokens are only in Codex's session files. When those cannot be read, a warning
  says so, the findings come from the printed text and the usage is unknown.
- Refused: `isolation: 'inherit'`, `images`, and `developer_instructions` or `review_model` in
  `config`. `webSearch` has no effect on a review. The default sandbox is read-only, so a review
  needs no grant.
- Codex reads `AGENTS.md` and not `REVIEW.md`.

## Claude

- It needs Claude Code 2.1.339 or newer. An older one is a configuration error before anything is
  spent: update it, then resume.
- The role's `effort` is the level of the review, `high` when it has none. The level that a person
  typed last, and `CLAUDE_CODE_EFFORT_LEVEL` in their environment, do not change it.
- Use `std.roles.NativeReviewer` or set limits: the defaults of a call, 5 minutes and $0.50, are too
  small. `timeoutMs`, `idleTimeoutMs` and `maxBudgetUsd` hold. `maxTurns` does not limit a review.
- The reviewer has `Read`, `Grep`, `Glob` and `Bash`, whatever `tools` and `allowedTools` of the
  role say. Claude Code itself refuses every command that does more than read, so a review counts as
  `read` and needs no grant. The refused commands become a warning.
- A short agent starts the review with one tool call. When it does anything else, the adapter stops
  it and the step fails with kind `schema`, or with the kind of the review's own failure if it had
  failed before that. A review that had finished is kept, with a warning, also when the program
  fails afterwards.
- `REVIEW.md` is not followed by default, and a warning says so. `isolation: 'inherit'` on the role
  makes the reviewer follow the `REVIEW.md` files of the default branch of `origin`, for which
  `origin/HEAD` must be set. Such a role is `exec`, because the repository can then run its hooks,
  allow more commands and replace the reviewer with a skill named `code-review`. Use it only for
  changes that you trust.
- Refused: `systemPrompt`, `appendSystemPrompt`, `agent`, `agents`, a `permissionMode` other than
  `dontAsk`, `disallowedTools` that take away `Bash` or `Skill`, and `onPermissionDenied: 'fail'`. A
  role with a persona, such as `std.roles.Reviewer`, is therefore for prompts, not for `review`.
