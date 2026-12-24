// What the Codex adapter makes of a review whose session files are missing, changed or unusual.
// test/review.test.ts covers the captured ones through a whole run.
import { mkdir, realpath, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect } from 'vitest';
import { codexReviewOutcome } from '../src/harnesses/codex-review.js';
import type { ProtocolOutcome } from '../src/harnesses/protocol.js';
import type { ReviewAnswer } from '../src/workflow/runtime/review-model.js';
import { reviewAnswerSchema } from '../src/workflow/runtime/review-schema.js';
import { it } from './setup/state-dir.js';

const thread = '00000000-0000-4000-8000-000000000001';
const finding = (extra: object = {}, location: object = {}) => ({
  title: '[P1] Restore addition',
  body: 'It subtracts.',
  confidence_score: 0.9,
  priority: 1,
  code_location: {
    absolute_file_path: '/repo/math.ts',
    line_range: { start: 1, end: 2 },
    ...location,
  },
  ...extra,
});
const structured = (findings: unknown[], correctness = 'patch is incorrect') => ({
  findings,
  overall_correctness: correctness,
  overall_explanation: 'Because.',
});
const line = (type: string, payload: object) => `${JSON.stringify({ type, payload })}\n`;
const exited = (review: unknown) =>
  line('event_msg', {
    type: 'item_completed',
    item: { type: 'ExitedReviewMode', review_output: review },
  });
const reviewer = (total: object | null, parent = thread) =>
  line('session_meta', { parent_thread_id: parent, source: { subagent: 'review' } }) +
  line('event_msg', { type: 'token_count', info: { total_token_usage: { input_tokens: 1 } } }) +
  line('event_msg', { type: 'token_count', info: total && { total_token_usage: total } });

/** The outcome of a review whose private home holds `files`, by their thread. */
async function outcomeOf(
  cwd: string,
  files: Record<string, string>,
  text = 'Because.',
  root = '/repo',
): Promise<ProtocolOutcome> {
  const sessions = join(cwd, 'sessions', '2026', '12', '24');
  await mkdir(sessions, { recursive: true });
  for (const [id, content] of Object.entries(files))
    await writeFile(join(sessions, `rollout-2026-12-24T00-00-00-${id}.jsonl`), content);
  const usage = { inputTokens: 0, outputTokens: 0, costUsd: null };
  return codexReviewOutcome(
    { kind: 'success', response: { text, sessionId: thread, usage } },
    {
      review: { target: 'base', from: 'a', to: 'b', focus: null, root },
      home: cwd,
      sessionId: thread,
      requestedModel: null,
    },
  );
}
function answerOf(outcome: ProtocolOutcome): ReviewAnswer {
  if (outcome.kind !== 'success') throw new Error(JSON.stringify(outcome));
  return reviewAnswerSchema.parse(JSON.parse(outcome.response.text));
}
const printed = [
  'It breaks add.',
  '',
  'Full review comments:',
  '',
  '- [P2] Say 1 — 2, not 3 — /repo/src/a b.ts:10-12',
  '  First line.',
  '    Indented.',
  '',
  '- No tag here — /repo/math.ts:3-3',
  '  The other one.',
].join('\n');

describe('without a session file that can be read', () => {
  it.for<[string, Record<string, string>]>([
    ['no file', {}],
    ['another shape', { [thread]: exited({ findings: [{ headline: 'x' }] }) }],
    ['no end of the review', { [thread]: line('session_meta', { source: 'exec' }) }],
    ['a half line', { [thread]: exited(structured([])).slice(0, -20) }],
  ])('reads the findings from the printed text and says so: %s', async ([, files], { cwd }) => {
    const outcome = await outcomeOf(cwd, files, printed);
    expect(answerOf(outcome)).toEqual({
      verdict: 'fail',
      verdictFrom: 'findings',
      summary: 'It breaks add.',
      findings: [
        {
          title: 'Say 1 — 2, not 3',
          body: 'First line.\n  Indented.',
          file: 'src/a b.ts',
          line: 10,
          endLine: 12,
          severity: 'medium',
          preExisting: false,
          native: { priority: 2 },
        },
        {
          title: 'No tag here',
          body: 'The other one.',
          file: 'math.ts',
          line: 3,
          endLine: 3,
          // Without a label a gate must not pass.
          severity: 'high',
          preExisting: false,
          native: { priority: null },
        },
      ],
      complete: true,
    });
    expect(outcome).toMatchObject({
      response: {
        usage: { inputTokens: null, outputTokens: null, completeness: 'unavailable' },
        warnings: [expect.stringContaining('no session file') as unknown],
      },
    });
  });

  it.for([
    ['a clean review', 'The change is fine.'],
    ['a list that cannot be read', 'Bad.\n\nReview comment:\n\n* [P1] New style (math.ts:1)'],
  ] as const)('cannot tell %s from an unusable reply, so it fails', async ([, text], { cwd }) => {
    expect(await outcomeOf(cwd, {}, text)).toMatchObject({
      kind: 'failure',
      failure: {
        kind: 'schema',
        reason: expect.stringContaining('no review that can be read') as unknown,
      },
    });
  });

  it('says that the review is not complete when it lists a finding that cannot be read', async ({
    cwd,
  }) => {
    const answer = answerOf(await outcomeOf(cwd, {}, `${printed}\n\n- [P0] Somewhere else`));
    expect(answer.findings).toHaveLength(2);
    expect(answer.complete).toBe(false);
  });
});

describe('the structured review', () => {
  it('has a severity for every label, and none lowers a gate by being absent', async ({ cwd }) => {
    const priorities = [
      finding({ priority: 0 }),
      finding({ priority: 3 }),
      finding({ priority: null }),
      finding({ priority: null, title: 'Untagged' }),
      finding({ priority: 9 }),
    ];
    const { findings } = answerOf(
      await outcomeOf(cwd, { [thread]: exited(structured(priorities)) }),
    );
    expect(findings.map(({ severity }) => severity)).toEqual([
      'critical',
      'low',
      'high',
      'high',
      'high',
    ]);
    expect(findings.map(({ title }) => title)).toEqual([
      ...Array<string>(3).fill('Restore addition'),
      'Untagged',
      'Restore addition',
    ]);
  });

  it.for<[string, unknown[], string, Partial<ReviewAnswer> | null]>([
    [
      'its own verdict',
      [finding()],
      'patch is correct',
      { verdict: 'pass', verdictFrom: 'harness' },
    ],
    ['no verdict but findings', [finding()], '', { verdict: 'fail', verdictFrom: 'findings' }],
    [
      'no verdict and a small finding',
      [finding({ priority: 2 })],
      'unsure',
      { verdict: 'pass', verdictFrom: 'findings' },
    ],
    ['a prose reply', [], '', null],
    ['a verdict in other words', [], 'looks good', null],
  ])('with %s', async ([, findings, correctness, expected], { cwd }) => {
    const outcome = await outcomeOf(cwd, { [thread]: exited(structured(findings, correctness)) });
    if (expected) expect(answerOf(outcome)).toMatchObject(expected);
    else expect(outcome).toMatchObject({ kind: 'failure', failure: { kind: 'schema' } });
  });

  it('fails when Codex ended the review without one', async ({ cwd }) => {
    // The printed text is not read: the file says that there is no review.
    expect(await outcomeOf(cwd, { [thread]: exited(null) }, printed)).toMatchObject({
      kind: 'failure',
      failure: { kind: 'schema' },
    });
  });

  it('gives paths relative to the repository, however the reviewer spelled them', async ({
    cwd,
  }) => {
    const root = join(await realpath(cwd), 'repo');
    await mkdir(join(root, 'sub'), { recursive: true });
    const link = join(cwd, 'link');
    await symlink(root, link);
    await writeFile(join(root, 'sub', 'b.ts'), '');
    const at = (path: string) => finding({}, { absolute_file_path: path });
    const { findings } = answerOf(
      await outcomeOf(
        cwd,
        {
          [thread]: exited(
            structured([
              at(join(root, 'a.ts')),
              at(join(link, 'sub', 'b.ts')),
              at('./src/../d.ts'),
              at('/elsewhere/e.ts'),
              at(`${root}-other/f.ts`),
            ]),
          ),
        },
        '',
        root,
      ),
    );
    expect(findings.map(({ file }) => file)).toEqual([
      'a.ts',
      'sub/b.ts',
      'd.ts',
      '/elsewhere/e.ts',
      `${root}-other/f.ts`,
    ]);
  });
});

describe('the token count', () => {
  const review = { [thread]: exited(structured([], 'patch is correct')) };
  const usage = async (cwd: string, files: Record<string, string>) => {
    const outcome = await outcomeOf(cwd, { ...review, ...files });
    if (outcome.kind !== 'success') throw new Error('Expected a review.');
    return [outcome.response.usage.inputTokens, outcome.response.usage.outputTokens];
  };
  const total = { input_tokens: 220, output_tokens: 140 };

  it.for<[string, Record<string, string>, (number | null)[]]>([
    ['is the last total of the reviewer', { a: reviewer(total) }, [220, 140]],
    ['keeps an earlier total when the last event has none', { a: reviewer(null) }, [1, null]],
    ['is unknown when it is zero', { a: reviewer({ input_tokens: 0 }) }, [null, null]],
    ['is unknown without a reviewer', {}, [null, null]],
    ['ignores the reviewer of another thread', { a: reviewer(total, 'other') }, [null, null]],
    [
      'is unknown with two reviewers, not the count of one',
      { a: reviewer(total), b: reviewer(total) },
      [null, null],
    ],
  ])('%s', async ([, files, expected], { cwd }) => {
    expect(await usage(cwd, files)).toEqual(expected);
  });

  it('goes to a failed review too, which keeps its own kind', async ({ cwd }) => {
    await outcomeOf(cwd, { a: reviewer(total) });
    const failure = {
      reason: 'limit',
      subtype: 'turn.failed',
      terminalReason: null,
      apiStatus: null,
      sessionId: thread,
      usage: null,
      kind: 'rate-limit',
    } as const;
    expect(
      await codexReviewOutcome(
        { kind: 'failure', failure },
        {
          review: { target: 'base', from: 'a', to: 'b', focus: null, root: '/repo' },
          home: cwd,
          sessionId: thread,
          requestedModel: null,
        },
      ),
    ).toMatchObject({ failure: { kind: 'rate-limit', usage: { inputTokens: 220 } } });
  });
});
