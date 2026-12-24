// The merge at land, and the closes that follow it.
import { z, type WorkflowContext } from 'quiet-choir';
import type { GithubClient, GithubGuardedPrMergeResult } from 'quiet-choir/github';
import type { MergeDownResult } from '../contracts.js';

/** The input of {@link landMerge}. */
export interface LandInput {
  readonly pr: number;
  /** The gated head, the only SHA the merge may land. */
  readonly head: string;
  /** The branch the PR must target. */
  readonly base: string;
  /** Names of the checks that must be on the head at landing, whatever else CI reports. */
  readonly requiredChecks: readonly string[];
  readonly method: 'squash' | 'merge' | 'rebase';
  /** Merge whatever CI reports (#738, `ci: 'ignore'`). */
  readonly ignoreCi: boolean;
}

/** The merge commit, or why a guard or GitHub refused the merge. */
export type Landed =
  | { readonly merged: true; readonly mergeCommit: string | null }
  | { readonly merged: false; readonly reason: string };

/** A refusal in the ledger's words; a read's own refusal has no message. */
function refusal(
  refused: Extract<GithubGuardedPrMergeResult, { merged: false }>,
  base: string,
): string {
  if (refused.message !== null) return refused.message;
  if (refused.reason === 'closed') return 'PR is CLOSED';
  if (refused.reason === 'base-changed') return `the PR no longer targets ${base}`;
  return `head moved to ${refused.head}`;
}

/**
 * Merge the PR at `head`, in one step with its guards: the base, CI, the unanswered review threads
 * and the open code-scanning alerts. Every attempt, a retry's or a resumed run's included, reads
 * them right before the merge, so it never merges on what an earlier attempt read. It is retried
 * whatever failed, since it starts from its reads. A PR merged at another head, or an answer that
 * GitHub does not document as a refusal, fails the step.
 */
export async function landMerge(gh: GithubClient, id: string, input: LandInput): Promise<Landed> {
  const landed = await gh.pr.merge(
    id,
    {
      number: input.pr,
      sha: input.head,
      base: input.base,
      method: input.method,
      guards: {
        checks: input.ignoreCi ? false : { required: input.requiredChecks },
        threads: true,
        alerts: true,
      },
    },
    { retry: { maxAttempts: 3 }, maxOutputBytes: 16 * 1024 * 1024 },
  );
  return landed.merged
    ? { merged: true, mergeCommit: landed.mergeCommit }
    : { merged: false, reason: refusal(landed, input.base) };
}

/** How long GitHub may take to close an issue that a merged PR closes, and the pause between reads. */
const CLOSE_WAIT = { every: 3_000, timeoutMs: 60_000 };

/**
 * Confirm that the merge closed each of `issues`, the ones a PR closes besides its primary issue
 * (#736), and close with `comment` any that GitHub did not close in time.
 */
export async function confirmClosed(
  ctx: WorkflowContext,
  gh: GithubClient,
  input: { readonly repo: string; readonly issues: readonly number[]; readonly comment: string },
  wait = CLOSE_WAIT,
): Promise<NonNullable<MergeDownResult['alsoClosed']>> {
  const results: NonNullable<MergeDownResult['alsoClosed']> = [];
  for (const number of input.issues) {
    const closed = await ctx.poll(ctx.id('land', 'also-closed', number), {
      input: { issue: number },
      schema: z.literal('closed'),
      command: [
        'gh',
        'api',
        `repos/${input.repo}/issues/${String(number)}`,
        '--jq',
        '{state: .state}',
      ],
      output: z.object({ state: z.string() }),
      done: (issue: { state: string }) =>
        issue.state === 'closed' ? { done: true, value: 'closed' as const } : { done: false },
      every: wait.every,
      timeoutMs: wait.timeoutMs,
    });
    if (closed.by === 'poll') {
      results.push({ number, state: 'CLOSED', closedManually: false });
      continue;
    }
    const result = await gh.issue.close(
      ctx.id('land', 'also-close', number),
      { number, comment: input.comment, reason: 'completed' },
      { retry: { maxAttempts: 3, on: ['process', 'timeout'] } },
    );
    results.push({ number, state: result.state, closedManually: result.acted });
  }
  return results;
}
