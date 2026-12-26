# A harness's own code review

`ctx.codex.review(id, options)` runs Codex's built-in code review on commits and returns typed
findings. `ctx.claude.review(id, options)` does the same with Claude Code's `/code-review`. The
review is one durable step, like any agent call: it has a role, limits, retries, a worktree and a
usage record. Its instructions are the vendor's, and they change with each release of the program.
The reasons are in [ADR 0072](decisions/0072-run-a-harness-review-as-a-call.md).

**Tried with real models on a small change.** In a [paid run](../CONTRIBUTING.md#paid-experiments)
(#670), Codex 0.179.0 and Claude Code 2.1.355 reviewed a change of about 40 lines, 7 times in all.
Both found the planted mistake each time, accepted the change without it, and followed the `focus`.
A review took 12 to 27 seconds. Claude reported $0.11 to $0.24 for each, and Codex 22,000 to 30,000
tokens. A larger change costs more, and nobody has measured how much.

```ts
import { defineRoster, defineWorkflow, z } from 'quiet-choir';
import * as std from 'quiet-choir/std';

export default defineWorkflow({
  name: 'second-opinion',
  version: '1',
  input: z.object({ head: z.string() }),
  output: z.object({ ok: z.boolean(), findings: z.array(z.string()) }),
  roster: defineRoster({ NativeReviewer: std.roles.CodexNativeReviewer }), // or NativeReviewer
  async run(ctx, { head }) {
    const { output: review } = await ctx.roster.NativeReviewer.review(ctx.id('review', head), {
      target: { base: 'origin/main' },
      focus: 'Check the retry arithmetic.',
      worktree: { base: head, access: 'read' },
    });
    return {
      ok: review.verdict === 'pass' && review.complete,
      findings: review.findings.map((f) => `${f.severity} ${f.file}:${String(f.line)} ${f.title}`),
    };
  },
});
```

`std.roles.NativeReviewer` is the same role for Claude. Use an ordinary call with your own prompt
for a special question, such as "does this match the issue". `std.roles.Reviewer` and
`std.roles.CodexReviewer` are made for that.

## The target

| `target`     | What is reviewed                                        |
| ------------ | ------------------------------------------------------- |
| `{ base }`   | What HEAD adds since it left this branch, tag or commit |
| `{ commit }` | What this one commit changed, compared with its parent  |

A review covers commits, never uncommitted changes. Commit first, as for a [worktree](worktrees.md).
The runtime looks up the target with Git in the call's `cwd` or worktree before each attempt. These
are configuration errors. They cost nothing, they stop the run also with `onError: 'return'`, and
you can fix the cause and resume:

- a name that is no commit, or a directory outside a Git working tree;
- a range without any changed file, because a review of nothing must not say `pass`;
- a `{ commit }` without a parent, and a `{ base }` that shares no history with HEAD;
- a `{ commit }` that is a merge. Git shows no diff for a merge without conflicts. Review what it
  brought in with `target: { base: '<merge>^1' }` and `worktree: { base: '<merge>' }`;
- for `{ base }`, a checkout with changed tracked files. Codex would review them and Claude would
  not, and the result could not name them. A `worktree` avoids this;
- a repository that Git cannot read, for example with a broken index.

With `{ commit }`, check out that commit, for example with `worktree: { base: commit }`. The
reviewer reads the files around the change from the checkout. When it is at another commit, the step
gets a warning.

The other options are those of any call: `cwd`, `worktree`, `timeoutMs`, `idleTimeoutMs`, `retry`,
`onError` and `throwOn`, and on `ctx.codex` and `ctx.claude` themselves also those of a role, such
as the model and the effort. A review takes no `prompt`. `focus` is a short extra instruction, as
text or as a [`Prompt`](prompts.md).

## The result

`review` returns what `object` returns, with a `Review` in `output`:

- `verdict` is `pass` or `fail`. `verdictFrom` is `harness` when the reviewer gave the verdict, and
  `findings` when it gave none. The verdict is then `fail` exactly when a finding of this change is
  `high` or `critical`.
- `complete` is false when part of the review is missing. **A gate must read it together with
  `verdict`**: an incomplete review without findings does not mean a clean change.
- `summary` is the reviewer's own text. Claude gives none, so there it holds only what the reviewer
  wrote beside its list, such as whether it followed `REVIEW.md`.
- `findings` each have `title`, `body`, `file` (relative to the repository root), `line`, `endLine`,
  `severity`, `preExisting` and `native`, the harness's own labels.
- `reviewed` holds the full IDs of the two commits, `from` and `to`.

| `severity` | Codex                                 | Claude                                        |
| ---------- | ------------------------------------- | --------------------------------------------- |
| `critical` | P0                                    | never                                         |
| `high`     | P1, or any finding without a priority | `important`, an unknown label, or none        |
| `medium`   | P2                                    | `pre_existing`, always with `preExisting` set |
| `low`      | P3                                    | `nit`                                         |

A reviewer stops after some findings. Claude lists the most severe first. How many it may list
depends on the level and the version: on 2.1.358 at most 10 at effort `low`, 25 at `medium` to
`xhigh`, and 15 at `max`. When you fix them and review again, a new round can show more.

## Failures

A failed review has the kind of any call of its harness, for Codex
[these](harness-controls.md#failure-kinds-of-codex-calls). A used-up usage window is `rate-limit`,
unless the account pays for extra usage: the requests are served then, and the review goes on. With
`throwOn: std.patterns.throwOn` it stops the run, and a resume runs the review again. A reply that
cannot be read as a review is `schema`, so `retry: { maxAttempts: 2, on: ['schema'] }` asks once
more. It is never a clean review.

## Step identity

The identity holds the role's options, `target` and `focus` as you wrote them. It does not hold the
commits that a name meant at the time, as with `worktree`. So a finished review replays on a resume
also when HEAD or `origin/main` has moved since. Pass the commit ID, and put it into the step ID,
when each new commit needs a new review.

## How Codex runs it

The adapter runs `codex exec --json --sandbox read-only ... --model <model> review --base <commit>`,
or `review --commit <commit>`. The flags in front are those of an
[ordinary call](harness-isolation.md), without `--ephemeral`.

- **Access.** A review reads, so it counts as `read` and needs no grant. The sandbox of the
  operating system enforces it. A role with `sandbox: 'workspace-write'` counts as `write`; its
  reviewer can run tests. Give it a worktree, and only for changes that you trust.
- **What the reviewer is told.** Codex's own review instructions, `focus`, and the `AGENTS.md` files
  of the user and the project. `instructions: 'none'` removes the `AGENTS.md` files. Codex does not
  read `REVIEW.md`; name it in `focus`. The reviewer has no web search, whatever `webSearch` says.
- **The private home.** Codex prints neither its verdict nor the tokens that a review used. Both are
  in the session files of `CODEX_HOME`. A review therefore runs in a private temporary `CODEX_HOME`
  with a copy of the login and of the user's `AGENTS.md`, and the adapter reads the files before it
  deletes the home. It has no `config.toml`, so `isolation: 'inherit'` is refused.
- **When a session file cannot be read**, for example after a Codex update, the findings come from
  the printed text. The step then has a warning, `verdictFrom` is `findings` and the usage is
  unknown. Printed text without findings fails with kind `schema`.
- **Usage.** Tokens only: Codex reports no cost. If a review reports only zeros, the usage is
  unknown.
- **Refused options.** `images`, and `developer_instructions` and `review_model` in `config`. Codex
  would drop them, or the review sets them itself.

## How Claude runs it

A review needs **Claude Code 2.1.339 or newer**. An older one is refused before anything is spent:
update it, then resume the run.

The adapter does not send `/code-review` as the prompt. Started that way, the command prints nothing
until it ends, reports a rate limit as a success and ignores the dollar limit. So a short outer call
at effort `low` starts it through the `Skill` tool and then says one word. That costs two extra
requests of some thousand tokens each.

- **The level.** The role's `effort` is the level of the review, `high` when the role has none. The
  adapter also asks for minor issues and old bugs, which newer models otherwise leave out. What you
  typed last, and `CLAUDE_CODE_EFFORT_LEVEL` and `CLAUDE_CODE_SUBAGENT_MODEL` in your environment,
  do not change a review. The reviewer can start no subagents, so `max` adds little to `xhigh`.
- **The focus** goes along as one line. A word in it that starts with `--` gets backticks, because
  the command would take it as a flag.
- **Only this one call.** The adapter reads the output as it arrives. When the outer agent calls
  another tool, or passes other arguments, the adapter stops the program at once and the step fails
  with kind `schema`. What it had spent is then unknown. When the review itself had failed before
  that, for example with an overload, the step has the kind of that failure.
- **A finished review is kept.** The findings come from the tool's own result. When only the closing
  word fails, for example because the budget is used up, the step succeeds with a warning.
- **When it is not complete.** `complete` is false when Claude did not finish its second look at the
  change, or when it listed nothing and wrote something else or never read the change. A warning
  gives the reason.
- **Access.** The reviewer has `Read`, `Grep`, `Glob` and `Bash`, whatever `tools` and
  `allowedTools` of the role say. It counts as `read` all the same, which needs no grant, or as the
  role's own class if that is higher. In the permission mode of a review, Claude Code itself refuses
  each shell command that does more than read. That is a check of the program and no sandbox of the
  operating system. The refused commands become a warning.
- **Limits.** `timeoutMs`, `idleTimeoutMs` and `maxBudgetUsd` hold, and the last request can go over
  the budget. **`maxTurns` does not limit a review.** The default limits of a call, 5 minutes and
  $0.50, are too small for most reviews; `std.roles.NativeReviewer` has one hour and $10.
- **Usage.** Tokens and dollars of the whole review, the outer call included.
- **Refused options.** `systemPrompt`, `appendSystemPrompt`, `agent` and `agents`, because the
  reviewer has instructions of its own; `permissionMode` other than `dontAsk`; `disallowedTools`
  that take away `Bash` or `Skill`; and `onPermissionDenied: 'fail'`.

### Project rules and `REVIEW.md`

In the default `isolation: 'restricted'`, the reviewer looks for `CLAUDE.md` files itself, from
level `medium` up. It does **not** follow `REVIEW.md`. When the repository has one, the reviewer is
told to say so, and that line becomes a warning.

With `isolation: 'inherit'` on the role, it follows the `REVIEW.md` files of the default branch of
`origin`, never those of the change. `origin/HEAD` must be set for that; otherwise a warning says
how to set it. Such a role loads the settings of the user and the repository, so it counts as `exec`
and needs a grant when the workflow requires them. **Use it only for changes that you trust**: the
repository can then run its hooks and allow more commands, and a skill of its own that is named
`code-review` takes the place of the reviewer.

```ts
const NativeReviewer = { ...std.roles.NativeReviewer, isolation: 'inherit' } as const;
```

## Fixtures and dry runs

A [fixture](rehearsal.md#fixtures) gives the review for a step under `output`, without `reviewed`:

```json
{
  "step": "review/*",
  "output": {
    "verdict": "fail",
    "verdictFrom": "harness",
    "summary": "One problem.",
    "findings": [
      {
        "title": "Restore addition",
        "body": "The function subtracts.",
        "file": "math.ts",
        "line": 1,
        "endLine": 1,
        "severity": "high",
        "preExisting": false,
        "native": { "priority": 1 }
      }
    ],
    "complete": true
  }
}
```

A dry run without a fixture answers `pass` with no findings. With or without one, it looks up the
target with read-only Git and refuses a name that is no commit. The other refusals are only
warnings, which its report lists. A dry run does not do the work of earlier steps, so an agent has
committed nothing yet, and the range is empty or the files are still changed. When no earlier step
commits, take such a warning seriously: the real run stops there. Outside a Git repository the dry
run uses placeholder commits.

## A harness of your own

Declare `capabilities: { structuredOutput: …, review: 'native' }` in `defineHarness`. The client
then has `review`, and your adapter gets a request with `review`: the target form, the two full
commit IDs, the focus and the repository root. Its option `prompt` is the focus, or empty. Answer
with a `ReviewAnswer` as JSON in `response.text`; `reviewAnswerSchema` from
`quiet-choir/harness-kit` is what the runtime checks it with, and `reviewVerdict(findings)` works
out a verdict that your program does not give. Throw a `HarnessError` of kind `schema` for a reply
that is no review. Pass `review` to `assertHarnessConformance` to run its four review scenarios.

Without the capability, `review` fails typecheck, and an untyped call is refused with a pointer to
`std.roles.Reviewer`.
