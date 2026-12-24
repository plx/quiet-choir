// The local Codex review: Codex's own reviewer (ADR 0072) on what one head adds to the default
// branch, in a read-only sandbox and in a checkout of its own, because the check suite and later fix
// rounds share the PR worktree. It runs no tests: the check suite does. The step ID holds the head,
// the model and the effort, so a resumed run reuses a finished review.
import type { AgentResult, Review, ReviewFinding, Settled, WorkflowContext } from 'quiet-choir';
import * as std from 'quiet-choir/std';
import type { MergeDownInput } from '../contracts.js';

const MINUTE = 60_000;

/** One finding, under the number that its triage answers with. */
export interface NumberedFinding {
  /** `F1` to `Fn`, in the review's order. */
  readonly id: string;
  readonly title: string;
  readonly severity: ReviewFinding['severity'];
  /** `path:line`, or the path when the review names no line. */
  readonly place: string;
  readonly body: string;
}

/** What one local review produced. */
export interface LocalReview {
  readonly sha: string;
  /** Codex's verdict, or null when the review failed. */
  readonly verdict: 'pass' | 'fail' | null;
  readonly summary: string;
  readonly findings: readonly NumberedFinding[];
  /** How many findings have each severity. */
  readonly severities: Readonly<Record<ReviewFinding['severity'], number>>;
  /** Whether part of the review is missing, beside the findings that are there. */
  readonly partial: boolean;
  /** Why there is no review to rely on, or null. */
  readonly error: string | null;
}

/** The input of {@link localCodexReview}. */
export interface LocalReviewInput {
  /** The round, such as `r0`; a failed review of the same head in a later round runs again. */
  readonly label: string;
  readonly base: string;
  readonly sha: string;
  readonly model: string;
  readonly effort: MergeDownInput['codexEffort'];
}

/**
 * What the gate makes of a review call. A review that is not complete and lists nothing is an error,
 * never a clean head (#933). A rejected change without a finding gets one, made of the summary, so
 * that somebody decides about it.
 */
function readReview(
  sha: string,
  outcome: Settled<Pick<AgentResult<Review>, 'output'>>,
): LocalReview {
  const severities = { critical: 0, high: 0, medium: 0, low: 0 };
  const failed = (error: string): LocalReview => ({
    sha,
    verdict: null,
    summary: '',
    findings: [],
    severities,
    partial: false,
    error,
  });
  if (!outcome.ok) return failed(outcome.error.message);
  const { verdict, summary, complete, findings } = outcome.value.output;
  if (!complete && findings.length === 0)
    return failed('the review is not complete and lists no finding');
  const listed = findings.map(({ title, severity, body, file, line }) => ({
    title,
    severity,
    body,
    place: line === null ? file : `${file}:${String(line)}`,
  }));
  if (verdict === 'fail' && listed.length === 0)
    listed.push({
      title: 'Codex rejects the change without a finding',
      severity: 'high',
      body: summary,
      place: 'the whole change',
    });
  for (const { severity } of listed) severities[severity]++;
  return {
    sha,
    verdict,
    summary,
    findings: listed.map((finding, index) => ({ id: `F${String(index + 1)}`, ...finding })),
    severities,
    partial: !complete,
    error: null,
  };
}

/**
 * Review head `sha` against `origin/<base>`, as the step `codex/<label>/<sha>/<model>/<effort>`. A
 * failure is returned in `error`, and the gate goes on without the review, except for the kinds in
 * `std.patterns.throwOn`, such as a used-up usage window or an expired login: they only say "not
 * now", so they stop the run, and a resume reviews the head again (#920). A head that changes nothing stops the run for good, so the workflow
 * blocks such a PR before.
 */
export async function localCodexReview(
  ctx: WorkflowContext,
  { label, base, sha, model, effort }: LocalReviewInput,
): Promise<LocalReview> {
  const reviewer = ctx.codex.bind({
    model,
    ...(effort === undefined ? {} : { effort }),
    sandbox: 'read-only',
    timeoutMs: 54 * MINUTE,
  });
  return readReview(
    sha,
    await reviewer.review(ctx.id('codex', label, sha, model, effort ?? 'default'), {
      target: { base: `origin/${base}` },
      worktree: { base: sha, access: 'read' },
      onError: 'return',
      throwOn: std.patterns.throwOn,
    }),
  );
}
