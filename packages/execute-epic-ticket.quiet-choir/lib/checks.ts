// The local check suite as one durable step, for the ticket worktree: merge-down's check step, with
// the ticket branch in place of a PR's local branch.
import type { WorkflowContext } from 'quiet-choir';
import type { Check as CheckResult } from '../../merge-down.quiet-choir/contracts.js';
import { checkSuite, type SuiteInput } from '../../merge-down.quiet-choir/lib/checks.js';

export type { CheckResult };

/** {@link checkSuite} in the ticket worktree, which must be on `branch`. */
export function runCheck(
  ctx: WorkflowContext,
  id: string,
  input: SuiteInput & { readonly branch: string },
): Promise<CheckResult> {
  return checkSuite(ctx, id, input, {
    version: 'epic-ticket.check/1',
    foreign: (ref) =>
      ref === `refs/heads/${input.branch}`
        ? null
        : `the worktree is on ${ref?.replace(/^refs\/heads\//, '') ?? 'a detached HEAD'}, not ${input.branch}`,
  });
}
