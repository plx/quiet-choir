// What the Claude adapter asks for, what it stops, and what it makes of an unusual reply.
// test/review.test.ts covers the captured reviews through a whole run.
import { describe, expect, it } from 'vitest';
import {
  claudeReviewArguments,
  claudeReviewPrompt,
  ClaudeReview,
  reviewStopped,
} from '../src/harnesses/claude-review.js';
import type { ProtocolOutcome } from '../src/harnesses/protocol.js';
import type { ReviewAnswer, ReviewRequest } from '../src/workflow/runtime/review-model.js';
import { ConfigurationError } from '../src/workflow/runtime/configuration-error.js';
import { reviewAnswerSchema } from '../src/workflow/runtime/review-schema.js';

const request: ReviewRequest = { target: 'base', from: 'a', to: 'b', focus: null, root: '/repo' };
const flags = '--include-nits --include-pre-existing --max-findings default';
const usage = { inputTokens: 5, outputTokens: 1, costUsd: 0.1 };
const stream = { sessionId: 'session', usage };
const done: ProtocolOutcome = { kind: 'success', response: { text: 'done', ...stream } };

const message = (type: 'assistant' | 'user', block: object, extra: object = {}) => ({
  type,
  message: { content: [block] },
  parent_tool_use_id: null,
  ...extra,
});
const call = (input: unknown, id = 'call', name = 'Skill') =>
  message('assistant', { type: 'tool_use', id, name, input });
const started = call({ skill: 'code-review', args: `high a...b ${flags}` });
/** What one shell command showed the reviewer, or the agent whose call is `parent`. */
const ran = (extra: object = {}, parent = 'call') => [
  message(
    'assistant',
    { type: 'tool_use', id: 'x', name: 'Bash', input: { command: 'git diff a...b' } },
    { parent_tool_use_id: parent },
  ),
  message(
    'user',
    { type: 'tool_result', tool_use_id: 'x', content: 'printed', ...extra },
    { parent_tool_use_id: parent },
  ),
];
const looked = ran();
const ended = (result: string, id = 'call') =>
  message(
    'user',
    { type: 'tool_result', tool_use_id: id, content: 'printed' },
    { tool_use_result: { status: 'forked', result } },
  );
const window = (status: string, extra: object = { isUsingOverage: false }) => ({
  type: 'rate_limit_event',
  rate_limit_info: { status, ...extra },
});

/** A review whose program printed `events`. */
function reviewed(...events: Record<string, unknown>[]): ClaudeReview {
  const review = new ClaudeReview(request, {});
  for (const event of events) review.feed(event);
  return review;
}
const outcomeOf = (
  reply: string,
  program: ProtocolOutcome = done,
  before: readonly Record<string, unknown>[] = [started, ...looked],
) => reviewed(...before, ended(reply)).outcome(program, stream);
async function answerOf(
  reply: string,
  before?: Record<string, unknown>[],
): Promise<ReviewAnswer & { warnings: readonly string[] | undefined }> {
  const outcome = await outcomeOf(reply, done, before);
  if (outcome.kind !== 'success') throw new Error(JSON.stringify(outcome));
  const answer = reviewAnswerSchema.parse(JSON.parse(outcome.response.text));
  return { ...answer, warnings: outcome.response.warnings };
}
const item = (extra: object = {}) => ({
  file: 'math.ts',
  line: 1,
  summary: 'It subtracts.',
  failure_scenario: 'add(1, 1) is 0.',
  severity: 'important',
  ...extra,
});
const fenced = (...items: object[]) => `\`\`\`json\n${JSON.stringify(items, null, 2)}\n\`\`\``;

describe('the call that starts the review', () => {
  it.for<[string, Partial<ReviewRequest>, { effort?: 'low' }, string]>([
    ['the default level', {}, {}, `high a...b ${flags}`],
    ["the role's effort as the level", {}, { effort: 'low' }, `low a...b ${flags}`],
    ['one commit as a range of two dots', { target: 'commit' }, {}, `high a..b ${flags}`],
    // The command would take each word that starts with -- as a flag of its own.
    [
      'the focus on one line, with no word that is a flag',
      { focus: ' Look at --fix,\n\t"--x" and `foo --max-findings=1 bar`. ' },
      {},
      `high a...b ${flags} Look at \`--fix,\` "--x" and \`foo \`--max-findings=1\` bar\`.`,
    ],
  ])('has %s', ([, extra, options, expected]) => {
    const args = claudeReviewArguments({ ...request, ...extra }, options);
    expect(args).toBe(expected);
    const asked = /^\{.*\}$/mu.exec(claudeReviewPrompt(args))?.[0] ?? '';
    expect(JSON.parse(asked)).toEqual({ skill: 'code-review', args });
  });

  it('may be repeated in the stream and spelled with other white space', () => {
    const spaced = call({ skill: 'code-review', args: ` high a...b\n${flags} ` });
    expect(() => reviewed(spaced, spaced, ...looked)).not.toThrow();
  });

  it.for<[string, Record<string, unknown>[], string]>([
    ['another tool', [call({ command: 'git log' }, 'x', 'Bash')], 'It called Bash with {"command"'],
    ['another skill', [call({ skill: 'simplify', args: `high a...b ${flags}` })], 'simplify'],
    ['other arguments', [call({ skill: 'code-review', args: 'max main --fix' })], 'max main --fix'],
    ['no arguments', [call({ skill: 'code-review' })], 'as asked'],
    ['a second review', [started, call({ skill: 'code-review' }, 'y')], 'after it had started'],
    [
      'a tool beside the review',
      [started, call({ command: 'git log' }, 'y', 'Bash')],
      'after it had started the review',
    ],
    [
      'a skill of the repository in its place',
      [
        started,
        message(
          'user',
          {
            type: 'tool_result',
            tool_use_id: 'call',
            content: 'Launching skill: code-review',
          },
          { tool_use_result: { success: true, commandName: 'code-review' } },
        ),
      ],
      'did not run its own reviewer, but answered: Launching skill: code-review.',
    ],
  ])('is the only one: %s stops the program', ([, events, reason]) => {
    expect(() => reviewed(...events)).toThrow(
      expect.objectContaining({
        code: reviewStopped,
        message: expect.stringContaining(reason) as unknown,
      }),
    );
  });

  it('is refused by a Claude Code that is too old, whatever discovery said', () => {
    const init = (version?: string) => ({
      type: 'system',
      subtype: 'init',
      claude_code_version: version,
    });
    for (const version of ['2.1.338', '2.1.338-beta.2', '1.9.999'])
      expect(() => reviewed(init(version)), version).toThrow(ConfigurationError);
    for (const version of ['2.1.339', '2.1.339-beta.1', '2.2.0', '3.0.0', 'next', undefined])
      expect(() => reviewed(init(version)), version).not.toThrow();
  });
});

describe('a reply of the reviewer', () => {
  const expected = {
    title: 'It subtracts.',
    body: 'add(1, 1) is 0.',
    file: 'math.ts',
    line: 1,
    endLine: null,
    severity: 'high',
    preExisting: false,
    native: { severity: 'important', category: null },
  };
  it.for<[string, string]>([
    ['a fence', fenced(item())],
    ['no fence', JSON.stringify([item()])],
    ['no fence and several lines', JSON.stringify([item()], null, 1)],
    ['a fence on the line of the list', `\`\`\`\n${JSON.stringify([item()])}\`\`\``],
  ])('is a JSON list with %s', async ([, reply]) => {
    expect(await answerOf(reply)).toEqual({
      verdict: 'fail',
      verdictFrom: 'findings',
      summary: '',
      findings: [expected],
      complete: true,
      warnings: [],
    });
  });

  it('is a list of lines at the lowest level', async () => {
    const { findings, complete, verdict } = await answerOf(
      [
        'src/a b.ts:10-12 — important — It subtracts. Fix: add.',
        '- `math.ts:2` — pre_existing — [security] No check — for zero.',
        'math.ts:3 — nit — A typo.',
        'math.ts:4 — Something without a label.',
      ].join('\n'),
    );
    expect(findings).toMatchObject([
      {
        title: 'It subtracts. Fix: add.',
        body: '',
        file: 'src/a b.ts',
        line: 10,
        endLine: 12,
        severity: 'high',
      },
      {
        title: 'No check — for zero.',
        line: 2,
        endLine: null,
        severity: 'medium',
        preExisting: true,
        native: { severity: 'pre_existing', category: 'security' },
      },
      { severity: 'low', line: 3 },
      { title: 'Something without a label.', severity: 'high', native: { severity: null } },
    ]);
    expect([verdict, complete]).toEqual(['fail', true]);
    expect(await answerOf('(none)')).toMatchObject({
      verdict: 'pass',
      findings: [],
      complete: true,
    });
  });

  it('gets a severity for every label, and none lowers a gate by being absent', async () => {
    const labels = ['important', 'pre_existing', 'nit', 'blocker', null, undefined];
    const { findings } = await answerOf(fenced(...labels.map((severity) => item({ severity }))));
    expect(findings.map(({ severity, preExisting }) => [severity, preExisting])).toEqual([
      ['high', false],
      ['medium', true],
      ['low', false],
      ['high', false],
      ['high', false],
      ['high', false],
    ]);
    const only = async (severity: string) => (await answerOf(fenced(item({ severity })))).verdict;
    expect([await only('nit'), await only('pre_existing')]).toEqual(['pass', 'pass']);
  });

  it('keeps what a finding lacks as unknown, and paths relative to the repository', async () => {
    const { findings } = await answerOf(
      fenced(
        item({ line: 0, failure_scenario: undefined, category: 'review-md' }),
        item({ line: '7', file: '/repo/src/a.ts' }),
        item({ line: null, file: './src/../b.ts' }),
      ),
    );
    expect(findings).toMatchObject([
      { line: null, body: '', native: { category: 'review-md' } },
      { line: null, file: 'src/a.ts' },
      { line: null, file: 'b.ts' },
    ]);
  });

  const note = "REVIEW.md wasn't followed: git doesn't know origin's default branch here.";
  it.for<[string, string, boolean, (string | RegExp)[]]>([
    ['a note that REVIEW.md was not followed', `${note}\n\n${fenced()}`, true, [note]],
    ['a note that it was', `Followed REVIEW.md from the default branch.\n\n${fenced()}`, true, []],
    [
      'a second look that did not finish',
      `Second look didn't finish. Showing first-pass findings.\n\n${fenced(item())}`,
      false,
      [/did not finish its second look/u],
    ],
    // It is told to say so and to list nothing when it cannot read the change.
    [
      'an empty list and a reason',
      `I could not read the range.\n\n${fenced()}`,
      false,
      [/not complete\. Claude also wrote: I could not read the range\.$/u],
    ],
    ['an empty line list and a reason', '(none)\ngit diff was refused.', false, [/was refused/u]],
    ['a remark beside findings', `Two of them matter.\n\n${fenced(item())}`, true, []],
    [
      'a line that can be a finding in another form',
      'math.ts:1 — nit — A typo.\nAlso math.ts loses precision.',
      false,
      [/Also math\.ts loses precision/u],
    ],
  ])('with %s', async ([, reply, complete, warnings]) => {
    const answer = await answerOf(reply);
    expect(answer.complete).toBe(complete);
    expect(answer.warnings).toEqual(
      warnings.map((text) =>
        typeof text === 'string' ? text : (expect.stringMatching(text) as unknown),
      ),
    );
    // Everything that the reviewer wrote beside the list is there to read.
    expect(answer.summary.split('\n')).toEqual(
      reply.split('\n').filter((line) => /^[A-Za-z]/u.test(line) && !line.startsWith('math.ts:')),
    );
  });

  const refused = ran({ is_error: true, content: 'Permission to use Bash has been denied' });
  it.for<[string, boolean, Record<string, unknown>[]]>([
    ['the reviewer never used a tool', false, []],
    ['each of its tool calls was refused', false, [...refused, ...refused]],
    ['only another agent used a tool', false, ran({}, 'other')],
    ['one of its tool calls succeeded', true, [...refused, ...ran({ is_error: false })]],
  ])('that lists nothing, when %s, has complete: %s', async ([, complete, before]) => {
    const answer = await answerOf(fenced(), [started, ...before]);
    expect(answer).toMatchObject({ verdict: 'pass', complete });
    expect(answer.warnings).toEqual(
      complete ? [] : [expect.stringContaining('its reviewer never read the change')],
    );
    // Findings show that it read something.
    expect(await answerOf(fenced(item()), [started, ...before])).toMatchObject({ complete: true });
  });

  it.for<[string, string]>([
    ['prose', 'I looked at it and it seems fine.'],
    ['an object', '```json\n{"findings": []}\n```'],
    ['a list in another shape', fenced({ headline: 'x' })],
    ['half a list', fenced(item()).slice(0, 40)],
    ['nothing', ''],
  ])('that is %s is no review', async ([, reply]) => {
    expect(await outcomeOf(reply)).toMatchObject({
      kind: 'failure',
      failure: { kind: 'schema', usage, sessionId: 'session' },
    });
  });

  it('is read from the printed result when the report has another shape', async () => {
    const printed = `<tools>\nSkill "code-review" completed (forked execution).\n\nResult:\n${fenced(item())}`;
    const review = reviewed(
      started,
      message('user', { type: 'tool_result', tool_use_id: 'call', content: printed }),
    );
    expect(review.text).toBe(fenced(item()));
    expect(await review.outcome(done, stream)).toMatchObject({ kind: 'success' });
  });
});

describe('a review that failed', () => {
  it.for<[string, string, object]>([
    ['a status', 'API Error: 529 Overloaded. Try again.', { apiStatus: 529 }],
    ['a rejected request', 'API Error: Request rejected (429) · slow', { apiStatus: 429 }],
    ['a login', 'Failed to authenticate. API Error: 401 bad key', { apiStatus: 401 }],
    ['no status', 'API Error: Connection error.', { apiStatus: null }],
  ])('has the kind of an API error with %s, not schema', async ([, reply, failure]) => {
    const outcome = await outcomeOf(reply);
    expect(outcome).toMatchObject({ kind: 'failure', failure: { ...failure, reason: reply } });
    expect(outcome).not.toHaveProperty('failure.kind');
  });

  it('is a rate limit when the usage window was used up as it ended', async () => {
    const reply = "You've hit your 5-hour limit · resets 3pm";
    const before = (...events: Record<string, unknown>[]) => [started, ...events];
    expect(await outcomeOf(reply, done, before(window('rejected')))).toMatchObject({
      failure: { kind: 'rate-limit', reason: reply },
    });
    // The window had opened again, so something else is wrong with this reply.
    expect(
      await outcomeOf(reply, done, before(window('rejected'), window('allowed'))),
    ).toMatchObject({ failure: { kind: 'schema' } });
    const later = reviewed(started, ...looked, ended('Fine.'), window('rejected'));
    expect(await later.outcome(done, stream)).toMatchObject({ failure: { kind: 'schema' } });
  });

  it('is no rate limit when the plan is used up but the account pays for extra usage', async () => {
    const before = [
      window('rejected', { overageStatus: 'allowed', isUsingOverage: true }),
      started,
      ...looked,
    ];
    expect(await outcomeOf('Fine.', done, before)).toMatchObject({ failure: { kind: 'schema' } });
    const busy = await outcomeOf('API Error: 529 Overloaded.', done, before);
    expect(busy).toMatchObject({ failure: { apiStatus: 529 } });
    expect(busy).not.toHaveProperty('failure.kind');
  });

  it('has the status that its text names, also when the window was used up', async () => {
    const busy = await outcomeOf('API Error: 529 Overloaded.', done, [started, window('rejected')]);
    expect(busy).toMatchObject({ failure: { apiStatus: 529 } });
    expect(busy).not.toHaveProperty('failure.kind');
  });

  it('keeps the failure that the program reports, and says when no review was started', async () => {
    const failure = {
      reason: 'Reached maximum budget',
      subtype: 'error_max_budget_usd',
      terminalReason: null,
      apiStatus: null,
      ...stream,
    };
    expect(await outcomeOf('Fine.', { kind: 'failure', failure })).toEqual({
      kind: 'failure',
      failure,
    });
    const crashed = { kind: 'unparseable', reason: 'no result' } as const;
    expect(await reviewed(started).outcome(crashed, stream)).toEqual(crashed);
    expect(await reviewed().outcome(done, stream)).toMatchObject({
      failure: { kind: 'schema', reason: 'Claude did not start the review.' },
    });
  });

  it('stays a review when its list had arrived', async () => {
    const review = reviewed(started, ...looked, ended(fenced()));
    expect(await review.outcome({ kind: 'unparseable', reason: 'stopped' }, stream)).toMatchObject({
      kind: 'success',
      response: {
        ...stream,
        warnings: ['The review had finished when Claude Code failed: stopped'],
      },
    });
  });
});
