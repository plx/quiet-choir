import { z } from 'zod';

import type { Review, ReviewAnswer, ReviewFinding, ReviewTarget } from './review-model.js';

/** The marker of the review step in its identity: bump it when a review means something else. @internal */
export const reviewIdentityVersion = 'review/1';

const name = z
  .string()
  .min(1)
  .refine((value) => !value.includes('\0'), 'NUL is not allowed');

/** The one validator of a call's `target`. @internal */
export const reviewTargetSchema: z.ZodType<ReviewTarget> = z.union(
  [z.strictObject({ base: name }), z.strictObject({ commit: name })],
  'expected { base } or { commit } with a branch, tag or commit',
);

const line = z.number().int().positive().nullable();
const answer = z.object({
  verdict: z.enum(['pass', 'fail']),
  verdictFrom: z.enum(['harness', 'findings']),
  summary: z.string(),
  findings: z.array(
    z.object({
      title: z.string(),
      body: z.string(),
      file: z.string(),
      line,
      endLine: line,
      severity: z.enum(['critical', 'high', 'medium', 'low']),
      preExisting: z.boolean(),
      native: z.json(),
    }),
  ),
  complete: z.boolean(),
});

/**
 * What the runtime checks an adapter's answer to a review with. An adapter puts the answer into
 * `response.text` as JSON. Its example, which a dry run answers with, is a clean review.
 */
export const reviewAnswerSchema: z.ZodType<ReviewAnswer> = answer.meta({
  default: {
    verdict: 'pass',
    verdictFrom: 'harness',
    summary: 'Dry run: nothing was reviewed.',
    findings: [],
    complete: true,
  },
});

const commit = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u);

/** The saved result of a review step. Its JSON Schema enters step identity. @internal */
export const reviewSchema: z.ZodType<Review> = answer.extend({
  reviewed: z.object({ from: commit, to: commit }),
});

/**
 * The verdict that follows from the findings, for a harness that reports none: `fail` when a
 * finding that this change brought in is `high` or `critical`. An adapter that uses it says
 * `verdictFrom: 'findings'`.
 */
export function reviewVerdict(
  findings: readonly Pick<ReviewFinding, 'severity' | 'preExisting'>[],
): ReviewAnswer['verdict'] {
  return findings.some(
    ({ severity, preExisting }) => !preExisting && (severity === 'critical' || severity === 'high'),
  )
    ? 'fail'
    : 'pass';
}
