# 0072: Run a harness's own code review as a call

- Status: accepted
- Issue: #670
- Amends [0063](0063-bound-agents-and-typed-rosters.md) (its bottom layer has no cross-harness
  abstraction; this is one deliberate exception),
  [0031](0031-private-codex-home-for-instruction-free-calls.md) (a second use of the private home)
  and [0041](0041-static-durability-lint.md) (a review is a durable call).
- Amended by #670 on 2026-12-24: Claude Code's `/code-review` has the same contract (see
  [the amendment](#amendment-claude-code-670-2026-12-24)). It also amends
  [0010](0010-agent-profiles-and-grants.md) (a Claude review has `Bash` and counts as `read`).

## Context

Codex and Claude Code each have a code reviewer with instructions of its own, which the vendor
maintains. A workflow could only start one as a command. The merge-down package built the
`codex review` command by hand: the step had no role, no limits, no model and no usage, and the
package counted findings by searching the text for `[P0]` to `[P3]`.

What `codex exec review` does was measured on codex-cli 0.157.1, 0.160.0 and 0.180.0, with a fake
API on loopback:

- A wrong branch or commit is not an error. The program starts a model call and exits 0.
- It prints one text. The text leaves out the verdict that the model gave, and it looks the same for
  a clean change and for a reply that is no review at all.
- It prints zero tokens, although the API reported some.
- Its session file holds the structured review and the true token count.

## Decision

**One method.** A client whose harness has a reviewer gets `review(id, options)`. It is an ordinary
agent step: a role, limits, retries, `onError`, `throwOn`, a worktree, a transcript and usage.
`target` and `focus` take the place of the prompt. The result is one shape, `Review`, for every
harness. This breaks the rule of ADR 0063 that the bottom layer has no cross-harness abstraction,
for one reason: a workflow that gates on a review needs the same verdict and severities whoever gave
them. Each finding keeps the harness's own labels in `native`.

**Commits only.** `target` is `{ base }` or `{ commit }`. A saved review must name what it reviewed,
and a working tree has no name. Uncommitted changes are left out for the same reason as in ADR 0022.

**The runtime resolves the target first**, with Git, in the call's directory or worktree, for each
attempt. An unknown name, an empty range, a first commit, a merge commit and, for `{ base }`, a
changed tracked file are configuration errors: nothing is spent, nothing is saved as a result, and a
resume tries again. So is a Git command that fails, because an unread status is not a clean one. A
merge is refused because the program gets only the commit, and Git shows no diff for a merge without
conflicts; `{ base }` with the merge's first parent reviews what it brought in. A `{ commit }` that
is not checked out is a warning, because the reviewer reads the files around the change from the
checkout. The adapter gets full commit IDs.

**A dry run refuses an unknown name and warns about the rest.** It does not do the work of earlier
steps, so HEAD and the files are still those of the start. A workflow that commits and then reviews
would always have an empty range or changed files there. What depends on them is a warning, and the
workflow goes on.

**A gate must not pass by accident.** A finding without a severity counts as `high`. A reply that
cannot be read as findings fails with kind `schema`. When a harness gives no verdict, it is `fail`
exactly when a finding of this change is `high` or `critical`, and `verdictFrom` says so. `complete`
is false when part of the review is missing. A count of only zeros is saved as unknown.

**Identity** covers `target` and `focus` as written and the marker `review/1`, next to what any call
has. It does not cover the resolved commits. A resume runs the body again, and HEAD has often moved
by then; with the commits in the identity, that resume would be refused. `worktree` follows the same
rule. The result says which commits were reviewed. A workflow that wants a new review for each
commit passes the commit ID.

**The capability is declared.** `HarnessCapabilities.review` is `'native'` or `'none'`, and omission
means `'none'`. Without it the client type has no `review`, and an untyped call is refused with a
pointer to `std.roles.Reviewer`. quiet-choir does not imitate a review with a prompt of its own: the
caller would not know whose review it is.

**Codex.** The adapter runs `codex exec ... review --base <from>` or `--commit <to>`, with the usual
flags in front. The focus goes into `developer_instructions`, because Codex refuses a prompt next to
a target. The call runs without `--ephemeral` in the private `CODEX_HOME` of ADR 0031, with a copy
of the user's `AGENTS.md` and `AGENTS.override.md` unless `instructions` is `'none'`. After the
program ends, the adapter reads two session files there: the thread's own, for the review, and that
of its review subagent, for the tokens. Their format is not documented. When one is missing or has
changed, the adapter reads the findings from the printed text and works the verdict out. Printed
text without findings fails, because a clean review and an unusable reply look the same there.

## Alternatives

- **A recipe for a command**, or a helper in `std` that builds it. Neither gives a role, limits or
  usage, and each caller would meet the traps above again.
- **An ordinary call with our own review prompt.** It stays available and is better for a special
  question. It does not run the vendor's reviewer.
- **The Codex app server.** From its source, it also flattens the review to text and drops the
  count.
- **Wait for a Codex that prints the usage and the verdict.** The newest release does neither.

## Consequences

- A new Codex release can change the session file without notice. The findings survive, and
  `npm run test:contract -- --review` shows it before the tested range is widened. Its model is
  scripted. `npm run experiment:review` captures a real one, which only a person may start.
- merge-down's local review is this call. It runs no tests any more, because its sandbox is
  read-only and its checkout has no dependencies; the package's check suite runs beside it.
- A review cannot use `isolation: 'inherit'` on Codex, since the private home has no `config.toml`.
  Images, `config.developer_instructions` and `config.review_model` are refused too, because they
  would be dropped or overwritten without a word.
- A role's own `webSearch` has no effect: Codex gives its reviewer no search tool.
- The review step reads the repository through `RunOptions.processRunner`, which the CLI always
  sets.
- The four `review` scenarios of `assertHarnessConformance` run only when a test passes its `review`
  option, because the suite does not see the harness definition.

## Amendment: Claude Code (#670, 2026-12-24)

`ctx.claude.review` runs Claude Code's built-in `/code-review`. The original text above describes
only Codex; what it decides about the method, the target, the identity and the verdict holds for
both.

What the command does was measured on 2.1.283 and 2.1.358 with a fake API on loopback, and
`npm run test:contract -- --review` passes on 2.1.339, 2.1.357 and 2.1.358. There are two ways to
start the command without a terminal:

|                       | The command as the prompt | Through the `Skill` tool |
| --------------------- | ------------------------- | ------------------------ |
| Output while it works | none until the end        | live                     |
| Rate limit, login     | exit 0 and "success"      | the error of the program |
| Dollar limit          | does not stop it          | stops it                 |
| Findings              | prose on 2.1.358          | the list of the reviewer |

**The `Skill` tool.** A short outer agent makes one tool call and says one word. No permission rule
can hold it to that call: the program ran other skills and other arguments with every such rule. So
the adapter compares each tool call of the outer agent with the one it asked for, while the output
arrives, and stops the program at the first difference. The error has kind `schema`, because the
model did not do as it was told.

**The tool's own result counts**, not what the outer agent says. A list that has arrived is the
answer, also when the program fails or hangs afterwards; the step then has a warning. This is the
one case in which an adapter returns a success although the program reports a failure. The
alternative is to pay for the review again.

**A review that failed can look like a success.** When an API call of the reviewer fails, the
program goes on and returns the message as the text of the review. The adapter reads the HTTP status
from it. The message for a used-up window of a subscription has no status, so there the program's
last rate-limit report decides. A report that the account pays for extra usage does not count,
because the requests are served then. The failure of the review also wins over what the outer agent
does next: when it asks for the same review again, the program is stopped, but an overload stays an
overload.

**An empty list is not enough.** `complete` is false when the second look that newer versions take
did not finish, when a reviewer that listed nothing wrote something else beside the list, and when
none of its tool calls succeeded. It is told to report nothing when it cannot read the change, and
that must not look like a clean one.

**Claude Code 2.1.339 or newer.** Before 2.1.328 a finding has no severity. Before 2.1.339 the flags
that keep minor issues and old bugs in the list are read as part of the target. An older version is
a configuration error before the program starts. The runtime passes the version that it found to the
adapter as `HarnessInvocation.cliVersion`. When it found none, the adapter reads the version in the
first line of the output.

**The user's habits do not count.** Without a level or a limit of findings, the command takes the
ones that the person typed last, also in an earlier session. The adapter always passes both. It also
removes `CLAUDE_CODE_EFFORT_LEVEL` and `CLAUDE_CODE_SUBAGENT_MODEL` from the environment of the
program, because they win over the level and over the model of the role. A role that sets one of
them in `env` keeps it.

**Read-only, and `read`.** The reviewer needs `Bash` for `git diff`. In the mode `dontAsk` and with
no rule for `Bash`, Claude Code runs only shell commands that read. Of 31 commands that were tried,
the 12 that read ran and the other 19 were refused, also when the settings of the user allow every
command, because `restricted` ignores those settings. So a review counts as `read`, unlike every
other call with `Bash`, or as the role's own class if that is higher. It is a check of the program,
not a sandbox. A role that could weaken it is refused: another `permissionMode`, for example. The
other refused options would be dropped without a word (`systemPrompt`, `appendSystemPrompt`,
`agent`, `agents`), would stop the review from starting (`disallowedTools` with `Bash` or `Skill`)
or would fail a good one (`onPermissionDenied: 'fail'`).

**`REVIEW.md` needs `isolation: 'inherit'`.** In the default mode the program tells its reviewer not
to follow that file. A role may opt in. It then counts as `exec`, as before, because the repository
can run its hooks, allow more commands and bring a skill named `code-review` that replaces the
reviewer. A skill that does not run as an agent of its own is noticed and refused; one that does
looks the same as the built-in one. Telling the reviewer in the focus to read the file was not
chosen: it would contradict the program's own instructions.

Consequences:

- `maxTurns` does not limit the reviewer. `maxBudgetUsd` and the two deadlines do.
- The outer agent costs two requests more than the review.
- A new release can change the text of the tool's result without notice.
  `npm run test:contract -- --review` shows it before the tested range is widened.
- `npm run experiment:review` lets real models do such reviews, which only a person may start. In
  the maintainer's run with Claude Code 2.1.355 and Codex 0.179.0, all seven reviews of a change of
  about 40 lines came out as expected: the planted mistake was found five times out of five, the
  clean change was accepted by both, and both followed the focus. Codex gave its verdict each time,
  so the session file was read. Claude gives none, so its verdict came from the findings.
