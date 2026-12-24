# 0072: Run a harness's own code review as a call

- Status: accepted
- Issue: #670
- Amends [0063](0063-bound-agents-and-typed-rosters.md) (its bottom layer has no cross-harness
  abstraction; this is one deliberate exception),
  [0031](0031-private-codex-home-for-instruction-free-calls.md) (a second use of the private home)
  and [0041](0041-static-durability-lint.md) (a review is a durable call).
- Codex is built. Claude Code's `/code-review` follows with the same contract.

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
