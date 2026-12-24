import { readFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import type { z } from '../src/index.js';
import { readRun, runWorkflow, type WorkflowContext } from '../src/index.js';
import {
  alertDismissReason,
  github,
  type GithubClient,
  type GithubIssueCreateResult,
  type GithubKeyedIssueCreateOptions,
  type GithubKeyedIssueCreateResult,
  type GithubWritePolicy,
} from '../src/integrations/github.js';
import {
  addSubIssueResponseSchema,
  alertPatchResponseSchema,
  alertResponseSchema,
  commentPostResponseSchema,
  findFiled,
  githubMarker,
  hasMarker,
  isTestPath,
  issueLabelsResponseSchema,
  issueListPageSchema,
  issuePatchResponseSchema,
  issuePostResponseSchema,
  issueStateResponseSchema,
  issueTextResponseSchema,
  labelPostResponseSchema,
  labelsPostResponseSchema,
  parentDecision,
  parentIdResponseSchema,
  parentReadResponseSchema,
  replyResponseSchema,
  resolveResponseSchema,
  shouldResolve,
  stateMatches,
  threadReadResponseSchema,
  truncateDismissComment,
  withMarker,
} from '../src/integrations/github-write-model.js';
import { inspectRun } from '../src/workflow/loader/inspection.js';
import { formatRunSummary } from '../src/cli/inspection-view.js';
import {
  definition,
  imports,
  REPO,
  repository,
  useGithubFake,
  VIEWER,
  type FakeCall,
  type RehearsedCommands,
} from './github-fake.js';
import { it as tracked } from './setup/state-dir.js';

// ---------------------------------------------------------------------------------------------
// The fake gh: a real executable on PATH whose state is a JSON file (test/bin/fake-gh-writes.mjs).

interface RestComment {
  readonly id: number;
  readonly user: { readonly login: string };
  readonly body: string;
  readonly html_url: string;
}
interface ThreadComment {
  readonly id: string;
  readonly url: string;
  readonly body: string;
  readonly author: { readonly login: string; readonly __typename: string } | null;
}
interface FakeIssue {
  readonly number: number;
  readonly node_id: string;
  readonly title: string;
  readonly body: string;
  readonly labels?: readonly string[];
  readonly state: 'open' | 'closed';
  readonly state_reason: string | null;
  readonly creator: string;
  readonly parent: number | null;
  readonly subIssues?: number;
  readonly pull_request?: boolean;
}
interface FakeAlert {
  readonly number: number;
  readonly state: string;
  readonly dismissed_reason?: string | null;
  readonly dismissed_comment?: string | null;
  readonly path: string | null;
}
interface FakeState {
  readonly comments: Record<string, RestComment[]>;
  readonly threads: Record<string, { isResolved: boolean; comments: ThreadComment[] }>;
  readonly issues: Record<string, FakeIssue>;
  readonly alerts: Record<string, FakeAlert>;
  readonly labels?: { readonly name: string; readonly color?: string }[];
  readonly labelError?: { readonly status: number; readonly message: string };
  readonly unlabelAfterRead?: string;
  readonly fillsAfterRead?: boolean;
  readonly crashAfterCommit: string | null;
  readonly calls: FakeCall[];
}

const harness = useGithubFake('choir-github-writes-');
const { cwd, setup, rehearse, project } = harness;
const fake = (seed: Partial<FakeState> = {}) => harness.fake<FakeState>(seed);

/** A write's route: the mutation name, or `METHOD path` without the repository prefix. */
function route(call: FakeCall): string | null {
  if (call.stdin === null && !call.argv.includes('DELETE')) return null;
  if (call.stdin !== null && call.argv.includes('graphql')) {
    const { query } = JSON.parse(call.stdin) as { query: string };
    return `graphql ${/\{\s*(\w+)\s*\(/u.exec(query)?.[1] ?? '?'}`;
  }
  const method = call.argv[call.argv.indexOf('-X') + 1] ?? '?';
  const path = call.argv.find((arg) => arg.startsWith('repos/')) ?? '';
  return `${method} ${path.replace(`repos/${REPO}/`, '')}`;
}
const writes = (state: FakeState): string[] =>
  state.calls.map(route).filter((entry): entry is string => entry !== null);

/** Every call by kind: a write's route, or a name for a read. */
function kinds(state: FakeState): string[] {
  return state.calls.map((call) => {
    const written = route(call);
    if (written !== null) return written;
    const text = call.argv.join(' ');
    if (text.includes('wanted: issue(')) return 'parent-id';
    if (text.includes('child: issue(')) return 'child';
    if (text.includes('viewer {')) return 'viewer';
    if (text.includes('creator=')) return 'list';
    if (text.includes('number title body')) return 'text';
    if (text.includes('number labels(')) return 'labels';
    return text;
  });
}

const issue = (number: number, overrides: Partial<FakeIssue> = {}): Record<string, FakeIssue> => ({
  [String(number)]: {
    number,
    node_id: `I_${String(number)}`,
    title: `Issue ${String(number)}`,
    body: 'Seeded.',
    state: 'open',
    state_reason: null,
    creator: 'someone',
    parent: null,
    ...overrides,
  },
});
const human = { login: 'human-author', __typename: 'User' };
const bot = { login: 'chatgpt-codex-connector[bot]', __typename: 'Bot' };
const thread = (author: ThreadComment['author'], isResolved = false) => ({
  isResolved,
  comments: [{ id: 'PRRC_first', url: 'https://github.com/x#first', body: 'Fix this.', author }],
});

const client = (ctx: WorkflowContext, repo = REPO): GithubClient => github(ctx, { repo });

/** Strip every HTML comment, as GitHub's renderer hides them. */
const rendered = (body: string): string => body.replace(/<!--[\s\S]*?-->/gu, '');

// ---------------------------------------------------------------------------------------------
// Crash windows (acceptance a1)

interface CrashCase {
  /** The step's `meta.op`. */
  readonly label: string;
  readonly seed: () => Partial<FakeState>;
  readonly crash: string;
  readonly op: (gh: GithubClient, policy: GithubWritePolicy) => Promise<unknown>;
  /** Exactly one remote object, found by the step's marker. */
  readonly check: (state: FakeState, marker: string) => void;
  readonly writes: readonly string[];
}

const marked = <T extends { readonly body: string }>(items: readonly T[], marker: string): T[] =>
  items.filter((item) => item.body.includes(marker));

const crashCases: Readonly<Record<string, CrashCase>> = {
  comment: {
    label: 'comment',
    seed: () => ({ issues: issue(7) }),
    crash: 'POST issues/7/comments',
    op: (gh, policy) => gh.comment('write', { number: 7, body: 'Landed.' }, policy),
    check: (state, marker) => {
      expect(state.comments['7']).toHaveLength(1);
      expect(marked(state.comments['7'] ?? [], marker)).toHaveLength(1);
    },
    writes: ['POST issues/7/comments'],
  },
  'thread.reply': {
    label: 'thread.reply',
    seed: () => ({ threads: { PRRT_bot: thread(bot) } }),
    crash: 'graphql addPullRequestReviewThreadReply',
    op: (gh, policy) => gh.thread.reply('write', { threadId: 'PRRT_bot', body: 'Fixed.' }, policy),
    check: (state, marker) => {
      expect(state.threads['PRRT_bot']?.comments).toHaveLength(2);
      expect(marked(state.threads['PRRT_bot']?.comments ?? [], marker)).toHaveLength(1);
      expect(state.threads['PRRT_bot']?.isResolved).toBe(true);
    },
    writes: ['graphql addPullRequestReviewThreadReply', 'graphql resolveReviewThread'],
  },
  'issue.create': {
    label: 'issue.create',
    seed: () => ({}),
    crash: 'POST issues',
    op: (gh, policy) => gh.issue.create('write', { title: 'Follow-up', body: 'Do it.' }, policy),
    check: (state, marker) => {
      expect(Object.values(state.issues)).toHaveLength(1);
      expect(marked(Object.values(state.issues), marker)).toHaveLength(1);
    },
    writes: ['POST issues'],
  },
  'issue.create with parent, crashed after the create': {
    label: 'issue.create',
    seed: () => ({ issues: issue(5) }),
    crash: 'POST issues',
    op: (gh, policy) =>
      gh.issue.create('write', { title: 'Child', body: 'Do it.', parent: 5 }, policy),
    check: (state, marker) => {
      expect(Object.values(state.issues)).toHaveLength(2);
      const [child] = marked(Object.values(state.issues), marker);
      expect(child?.parent).toBe(5);
    },
    writes: ['POST issues', 'graphql addSubIssue'],
  },
  'issue.create with parent, crashed after the link': {
    label: 'issue.create',
    seed: () => ({ issues: issue(5) }),
    crash: 'graphql addSubIssue',
    op: (gh, policy) =>
      gh.issue.create('write', { title: 'Child', body: 'Do it.', parent: 5 }, policy),
    check: (state, marker) => {
      expect(Object.values(state.issues)).toHaveLength(2);
      expect(marked(Object.values(state.issues), marker)[0]?.parent).toBe(5);
    },
    writes: ['POST issues', 'graphql addSubIssue'],
  },
  'issue.close comment': {
    label: 'issue.close',
    seed: () => ({ issues: issue(7) }),
    crash: 'POST issues/7/comments',
    op: (gh, policy) => gh.issue.close('write', { number: 7, comment: 'Done in #9.' }, policy),
    check: (state, marker) => {
      expect(marked(state.comments['7'] ?? [], marker)).toHaveLength(1);
      expect(state.comments['7']).toHaveLength(1);
      expect(state.issues['7']).toMatchObject({ state: 'closed', state_reason: 'completed' });
    },
    writes: ['POST issues/7/comments', 'PATCH issues/7'],
  },
  'issue.reopen comment': {
    label: 'issue.reopen',
    seed: () => ({ issues: issue(7, { state: 'closed', state_reason: 'completed' }) }),
    crash: 'POST issues/7/comments',
    op: (gh, policy) => gh.issue.reopen('write', { number: 7, comment: 'Not done.' }, policy),
    check: (state, marker) => {
      expect(state.comments['7']).toHaveLength(1);
      expect(marked(state.comments['7'] ?? [], marker)).toHaveLength(1);
      expect(state.issues['7']?.state).toBe('open');
    },
    writes: ['POST issues/7/comments', 'PATCH issues/7'],
  },
  'issue.edit': {
    label: 'issue.edit',
    seed: () => ({ issues: issue(7, { body: '- [ ] #8 One' }) }),
    crash: 'PATCH issues/7',
    op: (gh, policy) =>
      gh.issue.edit(
        'write',
        { number: 7, expectBody: '- [ ] #8 One', body: '- [ ] #8 One\n- [ ] #9 Two' },
        policy,
      ),
    check: (state) => {
      // The line is appended once, and the title and state stay.
      expect(state.issues['7']).toMatchObject({
        title: 'Issue 7',
        body: '- [ ] #8 One\n- [ ] #9 Two',
        state: 'open',
      });
    },
    writes: ['PATCH issues/7'],
  },
  'issue.addLabels': {
    label: 'issue.addLabels',
    seed: () => ({ issues: issue(7, { labels: ['bug'] }) }),
    crash: 'POST issues/7/labels',
    op: (gh, policy) =>
      gh.issue.addLabels('write', { number: 7, labels: ['bug', 'needs-decision'] }, policy),
    check: (state) => {
      expect(state.issues['7']?.labels).toEqual(['bug', 'needs-decision']);
    },
    writes: ['POST issues/7/labels'],
  },
  'issue.removeLabels': {
    label: 'issue.removeLabels',
    seed: () => ({ issues: issue(7, { labels: ['bug', 'needs-decision'] }) }),
    crash: 'DELETE issues/7/labels/needs-decision',
    op: (gh, policy) =>
      gh.issue.removeLabels('write', { number: 7, labels: ['needs-decision'] }, policy),
    check: (state) => {
      expect(state.issues['7']?.labels).toEqual(['bug']);
    },
    writes: ['DELETE issues/7/labels/needs-decision'],
  },
  'label.ensure': {
    label: 'label.ensure',
    seed: () => ({}),
    crash: 'POST labels',
    op: (gh, policy) => gh.label.ensure('write', { name: 'needs-decision' }, policy),
    check: (state) => {
      expect(state.labels).toEqual([{ name: 'needs-decision' }]);
    },
    writes: ['POST labels'],
  },
};

// Each case spawns the fake gh 3 to 9 times; 0.1-0.3 s alone, so the default timeout fits.
describe('crash windows', () => {
  it.each(Object.keys(crashCases))(
    '%s: a retry after a committed write finds it instead of writing again',
    async (name) => {
      const testCase = crashCases[name];
      if (!testCase) throw new Error(name);
      const { runner, state } = await fake({
        ...testCase.seed(),
        crashAfterCommit: testCase.crash,
      });
      const run = await runWorkflow(
        definition((ctx) => testCase.op(client(ctx), { retry: { maxAttempts: 2, delayMs: 1 } })),
        { ...setup('retry'), processRunner: runner },
      );
      expect(run.status).toBe('completed');
      expect(run.steps['write']?.attempts).toBe(2);
      const after = await state();
      expect(after.crashAfterCommit).toBeNull();
      testCase.check(after, githubMarker('retry/write'));
      expect(writes(after)).toEqual(testCase.writes);
    },
  );

  it.each(Object.keys(crashCases))(
    '%s: a resume after a failed step finds the committed write',
    async (name) => {
      const testCase = crashCases[name];
      if (!testCase) throw new Error(name);
      const { runner, state } = await fake({
        ...testCase.seed(),
        crashAfterCommit: testCase.crash,
      });
      const workflow = definition((ctx) => testCase.op(client(ctx), {}));
      await expect(
        runWorkflow(workflow, { ...setup('resume'), processRunner: runner }),
      ).rejects.toThrow();
      const failed = (await readRun({ stateDir: join(cwd(), 'state'), runId: 'resume' })).steps[
        'write'
      ];
      expect(failed).toMatchObject({ status: 'failed', output: null });
      // The failed step shows its integration label in inspect.
      expect(formatRunSummary((await inspectRun(setup('resume'))).summary)).toContain(
        `failed write  github.${testCase.label}`,
      );
      const run = await runWorkflow(workflow, {
        ...setup('resume'),
        processRunner: runner,
        resume: true,
      });
      expect(run.status).toBe('completed');
      const after = await state();
      testCase.check(after, githubMarker('resume/write'));
      expect(writes(after)).toEqual(testCase.writes);
    },
  );

  it('acts at most once on a close whose state change committed before the crash', async () => {
    const { runner, state } = await fake({
      issues: issue(7),
      crashAfterCommit: 'PATCH issues/7',
    });
    const run = await runWorkflow(
      definition((ctx) =>
        client(ctx).issue.close(
          'write',
          { number: 7, comment: 'Done.', reason: 'not_planned' },
          { retry: { maxAttempts: 2, delayMs: 1 } },
        ),
      ),
      { ...setup('patched'), processRunner: runner },
    );
    // The retry sees a closed issue: acted is false although the step closed it.
    expect(run.output).toEqual({
      number: 7,
      state: 'CLOSED',
      stateReason: 'NOT_PLANNED',
      acted: false,
      comment: null,
    });
    const after = await state();
    expect(writes(after)).toEqual(['POST issues/7/comments', 'PATCH issues/7']);
    expect(after.comments['7']).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------------------------
// Markers (a2, a3)

describe('markers', () => {
  it('are HTML comments of exactly the run and scoped step IDs, hidden when rendered, with no environment value', async () => {
    const token = 'ghp_SENTINELtoken0123456789abcdef';
    const sentinel = 'sentinel-value-7f3a9c';
    vi.stubEnv('GH_TOKEN', token);
    vi.stubEnv('QC_TEST_SENTINEL', sentinel);
    const { runner, state } = await fake({
      issues: issue(7),
      threads: { PRRT_human: thread(human) },
    });
    const bodies = {
      comment: 'Landed in **#9**.\n\n- item',
      reply: 'Thanks, fixed.',
      issue: 'Body of the follow-up.',
    };
    await runWorkflow(
      definition((ctx) =>
        ctx.scope('round-1', async () => {
          const gh = client(ctx);
          await gh.comment('note', { number: 7, body: bodies.comment });
          await gh.thread.reply('reply', { threadId: 'PRRT_human', body: bodies.reply });
          await gh.issue.create('file', { title: 'Follow-up', body: bodies.issue });
          return null;
        }),
      ),
      { ...setup('markers'), processRunner: runner },
    );
    const after = await state();
    const posted = {
      comment: after.comments['7']?.[0]?.body ?? '',
      reply: after.threads['PRRT_human']?.comments[1]?.body ?? '',
      issue: Object.values(after.issues).find((entry) => entry.creator === VIEWER)?.body ?? '',
    };
    const ids = { comment: 'note', reply: 'reply', issue: 'file' } as const;
    for (const key of ['comment', 'reply', 'issue'] as const) {
      const marker = `<!-- quiet-choir:markers/round-1/${ids[key]} -->`;
      expect(githubMarker(`markers/round-1/${ids[key]}`)).toBe(marker);
      // The marker follows the body after a blank line; rendering hides it, leaving that line.
      expect(posted[key]).toBe(`${bodies[key]}\n\n${marker}`);
      expect(rendered(posted[key])).toBe(`${bodies[key]}\n\n`);
      expect(rendered(posted[key]).trimEnd()).toBe(bodies[key]);
      expect(marker.startsWith('<!--') && marker.endsWith('-->')).toBe(true);
    }
    expect(after.calls.length).toBeGreaterThan(0);
    for (const call of after.calls)
      for (const secret of [token, sentinel]) {
        expect(call.argv.join(' ')).not.toContain(secret);
        expect(call.stdin ?? '').not.toContain(secret);
      }
  });

  it('type the result of issue.create by whether it gets a key', () => {
    const plain = (gh: GithubClient) => gh.issue.create('w', { title: 't', body: 'b' });
    const keyed = (gh: GithubClient) => gh.issue.create('w', { title: 't', body: 'b', key: 'k' });
    expectTypeOf(plain).returns.resolves.toEqualTypeOf<GithubIssueCreateResult>();
    expectTypeOf(keyed).returns.resolves.toEqualTypeOf<GithubKeyedIssueCreateResult>();
    // A key that may be missing matches neither, so its result is never typed as the wrong one.
    const maybe = (gh: GithubClient, key: string | undefined) =>
      // @ts-expect-error Neither overload takes a key that may be undefined.
      gh.issue.create('w', { title: 't', body: 'b', key });
    expect(maybe).toBeTypeOf('function');
  });

  it('match only the exact full marker and refuse a key that could end the comment', () => {
    expect(hasMarker(`x\n\n${githubMarker('run/a2')}`, 'run/a')).toBe(false);
    expect(hasMarker(`x\n\n${githubMarker('run/a')}`, 'run/a')).toBe(true);
    expect(hasMarker(null, 'run/a')).toBe(false);
    expect(() => githubMarker('run/a -->')).toThrow(/Invalid idempotency key/u);
    expect(() => githubMarker('')).toThrow(/Invalid idempotency key/u);
    expect(() => withMarker('x'.repeat(65_536), 'run/a')).toThrow(/at most 65536/u);
    // Code points, not UTF-16 units: an emoji body near the limit still fits.
    const marker = githubMarker('run/a');
    expect(withMarker('😀'.repeat(65_536 - marker.length - 2), 'run/a')).toHaveLength(
      2 * (65_536 - marker.length - 2) + marker.length + 2,
    );
  });
});

// ---------------------------------------------------------------------------------------------
// Conditional ops (a4) and the reply and parent rules (a8)

describe('conditional ops', () => {
  it('return success data without a write when the precondition does not hold', async () => {
    const { runner, state } = await fake({
      issues: {
        ...issue(7, { state: 'closed', state_reason: 'completed' }),
        ...issue(8),
      },
      alerts: {
        '3': { number: 3, state: 'dismissed', dismissed_reason: "won't fix", path: 'src/a.ts' },
        '4': { number: 4, state: 'fixed', path: 'src/b.ts' },
      },
    });
    const run = await runWorkflow(
      definition(async (ctx) => {
        const gh = client(ctx);
        return {
          close: await gh.issue.close('close', { number: 7, comment: 'Closing.' }),
          reopen: await gh.issue.reopen('reopen', { number: 8, comment: 'Reopening.' }),
          dismissed: await gh.alert.dismiss('dismissed', { number: 3, comment: 'Test only.' }),
          fixed: await gh.alert.dismiss('fixed', { number: 4, comment: 'Test only.' }),
        };
      }),
      { ...setup('conditional'), processRunner: runner },
    );
    expect(run.output).toEqual({
      close: { number: 7, state: 'CLOSED', stateReason: 'COMPLETED', acted: false, comment: null },
      reopen: { number: 8, state: 'OPEN', stateReason: null, acted: false, comment: null },
      dismissed: { number: 3, state: 'dismissed', reason: "won't fix", dismissed: false },
      fixed: { number: 4, state: 'fixed', reason: null, dismissed: false },
    });
    const after = await state();
    // Only the four reads: no comment, PATCH or dismissal.
    expect(after.calls).toHaveLength(4);
    expect(writes(after)).toEqual([]);
    expect(after.comments).toEqual({});
  });

  it('dismisses an open alert with the path rule, an explicit reason and a truncated comment', async () => {
    const { runner, state } = await fake({
      alerts: {
        '3': { number: 3, state: 'open', path: 'test/helpers/fake.ts' },
        '4': { number: 4, state: 'open', path: 'src/index.ts' },
        '5': { number: 5, state: 'open', path: 'test/a.test.ts' },
      },
    });
    const long = `${'é'.repeat(279)}😀tail`;
    const run = await runWorkflow(
      definition(async (ctx) => {
        const gh = client(ctx);
        return [
          await gh.alert.dismiss('a3', { number: 3, comment: long }),
          await gh.alert.dismiss('a4', { number: 4, comment: 'Not reachable.' }),
          await gh.alert.dismiss('a5', { number: 5, comment: 'Later.', reason: "won't fix" }),
        ];
      }),
      { ...setup('dismiss'), processRunner: runner },
    );
    expect(run.output).toEqual([
      { number: 3, state: 'dismissed', reason: 'used in tests', dismissed: true },
      { number: 4, state: 'dismissed', reason: 'false positive', dismissed: true },
      { number: 5, state: 'dismissed', reason: "won't fix", dismissed: true },
    ]);
    const after = await state();
    expect(after.alerts['3']?.dismissed_comment).toBe(`${'é'.repeat(279)}😀`);
    expect(writes(after)).toEqual([
      'PATCH code-scanning/alerts/3',
      'PATCH code-scanning/alerts/4',
      'PATCH code-scanning/alerts/5',
    ]);
  });

  it('resolves bot threads and leaves human threads open by default; resolve overrides both ways', async () => {
    const { runner, state } = await fake({
      threads: {
        PRRT_bot: thread(bot),
        PRRT_human: thread(human),
        PRRT_human_resolve: thread(human),
        PRRT_bot_keep: thread(bot),
        PRRT_resolved: thread(bot, true),
      },
    });
    const run = await runWorkflow(
      definition(async (ctx) => {
        const gh = client(ctx);
        const reply = (id: string, resolve?: boolean) =>
          gh.thread.reply(id, {
            threadId: `PRRT_${id}`,
            body: 'Done.',
            ...(resolve === undefined ? {} : { resolve }),
          });
        return [
          (await reply('bot')).resolved,
          (await reply('human')).resolved,
          (await reply('human_resolve', true)).resolved,
          (await reply('bot_keep', false)).resolved,
          (await reply('resolved', true)).resolved,
        ];
      }),
      { ...setup('resolve'), processRunner: runner },
    );
    expect(run.output).toEqual([true, false, true, false, true]);
    const after = await state();
    expect(
      Object.fromEntries(Object.entries(after.threads).map(([id, t]) => [id, t.isResolved])),
    ).toEqual({
      PRRT_bot: true,
      PRRT_human: false,
      PRRT_human_resolve: true,
      PRRT_bot_keep: false,
      PRRT_resolved: true,
    });
    // An already-resolved thread gets its reply but no resolve mutation.
    expect(writes(after).filter((entry) => entry === 'graphql resolveReviewThread')).toHaveLength(
      2,
    );
    expect(
      writes(after).filter((entry) => entry === 'graphql addPullRequestReviewThreadReply'),
    ).toHaveLength(5);
  });

  it('verifies a sub-issue link by lookup: same parent writes nothing, a different parent throws', async () => {
    const key = (id: string) => githubMarker(`parents/${id}`);
    const { runner, state } = await fake({
      issues: {
        ...issue(5),
        ...issue(6),
        ...issue(9),
        ...issue(10, { creator: VIEWER, body: `Same.\n\n${key('same')}`, parent: 5 }),
        ...issue(11, { creator: VIEWER, body: `Other.\n\n${key('other')}`, parent: 6 }),
        ...issue(12, { creator: VIEWER, body: `PR.\n\n${key('other')}`, pull_request: true }),
      },
    });
    let thrown: unknown;
    await expect(
      runWorkflow(
        definition(async (ctx) => {
          const gh = client(ctx);
          const same = await gh.issue.create('same', { title: 'Same', body: 'Same.', parent: 5 });
          expect(same).toMatchObject({ number: 10, created: false, parent: 5 });
          try {
            await gh.issue.create('other', { title: 'Other', body: 'Other.', parent: 9 });
          } catch (error) {
            thrown = error;
            throw error;
          }
        }),
        { ...setup('parents'), processRunner: runner },
      ),
    ).rejects.toThrow();
    expect(String(thrown)).toMatch(/already has parent octo-org\/quiet-choir#6, not #9/u);
    const after = await state();
    expect(writes(after)).toEqual([]);
    expect(after.issues['11']?.parent).toBe(6);
  });

  it.each([
    ['does not exist', {}, 99],
    ['is a pull request', issue(8, { pull_request: true }), 8],
  ])(
    'reads an issue.create parent first: a parent that %s fails before any write, and a rerun creates the issue',
    async (_name, seeded, parent) => {
      const { runner, state } = await fake({ issues: seeded });
      const workflow = definition((ctx) =>
        client(ctx).issue.create('orphan', { title: 'Orphan', body: 'Body.', parent }),
      );
      await expect(
        runWorkflow(workflow, { ...setup('orphan'), processRunner: runner }),
      ).rejects.toThrow(/Step orphan .* failed: Command exited with 1/u);
      const failed = await state();
      expect(Object.keys(failed.issues)).toEqual(Object.keys(seeded));
      expect(writes(failed)).toEqual([]);
      expect(kinds(failed)).toEqual(['parent-id']);

      // Fix the parent and resume the same run: nothing was written, so it creates and links.
      const path = join(cwd(), 'gh-state.json');
      const fixed = JSON.parse(await readFile(path, 'utf8')) as FakeState;
      await writeFile(
        path,
        JSON.stringify({ ...fixed, issues: { ...fixed.issues, ...issue(parent) } }),
      );
      const run = await runWorkflow(workflow, {
        ...setup('orphan'),
        processRunner: runner,
        resume: true,
      });
      expect(run.status).toBe('completed');
      expect(run.output).toMatchObject({ created: true, parent });
      const after = await state();
      const created = marked(Object.values(after.issues), githubMarker('orphan/orphan'));
      expect(created).toHaveLength(1);
      expect(created[0]?.parent).toBe(parent);
      expect(writes(after)).toEqual(['POST issues', 'graphql addSubIssue']);
    },
  );

  describe('issue.create under a parent with 100 sub-issues (#876)', () => {
    const file = { title: 'Child', body: 'Body.', parent: 5 };
    const full = issue(5, { subIssues: 100 });

    it('files the issue without the link and returns that as data, with and without a key', async () => {
      const { runner, state } = await fake({ issues: full });
      const run = await runWorkflow(
        definition(async (ctx) => {
          const gh = client(ctx);
          const plain = await gh.issue.create('plain', file);
          const keyed = await gh.issue.create('keyed', { ...file, key: 'notes/1.4' });
          return { plain, keyed };
        }),
        { ...setup('full'), processRunner: runner },
      );
      expect(run.output).toMatchObject({
        plain: { created: true, parent: null },
        keyed: { created: true, parent: null, parentConflict: null },
      });
      const after = await state();
      expect(writes(after)).toEqual(['POST issues', 'POST issues']);
      expect(Object.values(after.issues).map((i) => i.parent)).toEqual([null, null, null]);
    });

    it('lets a run finish whose earlier attempt filed the issue but could not link it', async () => {
      const { runner, state } = await fake({
        issues: {
          ...full,
          ...issue(10, { creator: VIEWER, body: `Body.\n\n${githubMarker('stuck/child')}` }),
        },
      });
      const run = await runWorkflow(
        definition((ctx) => client(ctx).issue.create('child', file)),
        { ...setup('stuck'), processRunner: runner },
      );
      expect(run.output).toMatchObject({ number: 10, created: false, parent: null });
      expect(writes(await state())).toEqual([]);
    });

    it('reads the count again on a retry when the parent filled up after the read', async () => {
      const { runner, state } = await fake({
        issues: issue(5, { subIssues: 99 }),
        fillsAfterRead: true,
      });
      const run = await runWorkflow(
        definition((ctx) =>
          client(ctx).issue.create('child', file, { retry: { maxAttempts: 2, delayMs: 1 } }),
        ),
        { ...setup('filled'), processRunner: runner },
      );
      expect(run.output).toMatchObject({ created: false, parent: null });
      // One issue: the refused link failed the first attempt, and the second found the issue.
      expect(writes(await state())).toEqual(['POST issues', 'graphql addSubIssue']);
    });

    it('links the hundredth sub-issue, and keeps one that is already linked', async () => {
      const { runner, state } = await fake({ issues: issue(5, { subIssues: 99 }) });
      const run = await runWorkflow(
        definition(async (ctx) => {
          const gh = client(ctx);
          const first = await gh.issue.create('last', { ...file, key: 'notes/1.4' });
          const again = await gh.issue.create('again', { ...file, key: 'notes/1.4' });
          return { first, again };
        }),
        { ...setup('last'), processRunner: runner },
      );
      expect(run.output).toMatchObject({
        first: { created: true, parent: 5 },
        again: { created: false, parent: 5 },
      });
      expect(writes(await state())).toEqual(['POST issues', 'graphql addSubIssue']);
    });
  });

  it('makes no extra read: a new issue with a parent is pre-read, listed, created and linked, and no parent means no parent read', async () => {
    const { runner, state } = await fake({ issues: issue(5) });
    await runWorkflow(
      definition(async (ctx) => {
        const gh = client(ctx);
        await gh.issue.create('child', { title: 'Child', body: 'Body.', parent: 5 });
        await gh.issue.create('plain', { title: 'Plain', body: 'Body.' });
        return null;
      }),
      { ...setup('counts'), processRunner: runner },
    );
    expect(kinds(await state())).toEqual([
      'parent-id',
      'viewer',
      'list',
      'POST issues',
      'graphql addSubIssue',
      'viewer',
      'list',
      'POST issues',
    ]);
  });

  it('reads the child only when the issue was found by its marker', async () => {
    const { runner, state } = await fake({
      issues: {
        ...issue(5),
        ...issue(10, {
          creator: VIEWER,
          body: `Same.\n\n${githubMarker('found/same')}`,
          parent: 5,
        }),
      },
    });
    await runWorkflow(
      definition((ctx) =>
        client(ctx).issue.create('same', { title: 'Same', body: 'Same.', parent: 5 }),
      ),
      { ...setup('found'), processRunner: runner },
    );
    expect(kinds(await state())).toEqual(['parent-id', 'viewer', 'list', 'child']);
  });

  it('issue.edit changes only what differs, and nothing when the body is not the expected one', async () => {
    const { runner, state } = await fake({
      issues: {
        ...issue(7),
        ...issue(8, { body: '' }),
        ...issue(9, { body: 'Edited meanwhile.' }),
      },
    });
    const run = await runWorkflow(
      definition(async (ctx) => {
        const { issue: target } = client(ctx);
        return [
          await target.edit('both', {
            number: 7,
            title: 'New 7c1e',
            body: 'New body 9b2d.',
            expectBody: 'Seeded.',
          }),
          await target.edit('again', { number: 7, body: 'New body 9b2d.', expectBody: 'Seeded.' }),
          await target.edit('title', { number: 7, title: 'Newer' }),
          await target.edit('empty', { number: 8, body: 'First text.', expectBody: '' }),
          await target.edit('changed', {
            number: 9,
            title: 'x',
            body: 'Mine.',
            expectBody: 'Seeded.',
          }),
        ];
      }),
      { ...setup('edit'), processRunner: runner },
    );
    expect(run.output).toEqual([
      { number: 7, edited: true, reason: null, changed: ['title', 'body'] },
      // The body already is the wanted one, although it is not expectBody.
      { number: 7, edited: false, reason: null, changed: [] },
      { number: 7, edited: true, reason: null, changed: ['title'] },
      { number: 8, edited: true, reason: null, changed: ['body'] },
      // Someone else's edit is kept, and the title is not changed on its own.
      { number: 9, edited: false, reason: 'body-changed', changed: [] },
    ]);
    const after = await state();
    expect(kinds(after)).toEqual([
      ...['text', 'PATCH issues/7', 'text', 'text', 'PATCH issues/7', 'text', 'PATCH issues/8'],
      'text',
    ]);
    const patch = after.calls.find((call) => route(call) === 'PATCH issues/7');
    expect(JSON.parse(patch?.stdin ?? '')).toEqual({ title: 'New 7c1e', body: 'New body 9b2d.' });
    expect(patch?.argv.join(' ')).not.toMatch(/7c1e|9b2d/u);
    expect(after.issues['7']).toMatchObject({ title: 'Newer', body: 'New body 9b2d.' });
    expect(after.issues['9']).toMatchObject({ title: 'Issue 9', body: 'Edited meanwhile.' });
  });

  it('issue.edit rejects a pull request number without a write', async () => {
    const { runner, state } = await fake({ issues: issue(7, { pull_request: true }) });
    await expect(
      runWorkflow(
        definition((ctx) => client(ctx).issue.edit('edit', { number: 7, title: 'x' })),
        { ...setup('edit-pr'), processRunner: runner },
      ),
    ).rejects.toThrow(/Step edit .* failed: Command exited with 1/u);
    expect(writes(await state())).toEqual([]);
  });

  it('label.ensure creates a missing label once and leaves an existing one as it is', async () => {
    const name = 'area: std/types';
    const { runner, state } = await fake({ labels: [{ name: 'Bug', color: 'ff0000' }] });
    const run = await runWorkflow(
      definition(async (ctx) => {
        const { label } = client(ctx);
        return [
          await label.ensure('new', { name, color: 'BFD4F2', description: 'Set by a workflow.' }),
          await label.ensure('again', { name, color: '000000' }),
          await label.ensure('case', { name: 'bug', color: '000000' }),
        ];
      }),
      { ...setup('ensure'), processRunner: runner },
    );
    expect(run.output).toEqual([
      { name, created: true },
      { name, created: false },
      { name: 'Bug', created: false },
    ]);
    const after = await state();
    expect(writes(after)).toEqual(['POST labels']);
    expect(after.labels).toEqual([
      { name: 'Bug', color: 'ff0000' },
      { name, color: 'BFD4F2', description: 'Set by a workflow.' },
    ]);
    // The name is one path segment, however it is written.
    expect(after.calls[0]?.argv.at(-1)).toBe(`repos/${REPO}/labels/area%3A%20std%2Ftypes`);
  });

  it('addLabels and removeLabels change only what differs, without regard to case', async () => {
    const { runner, state } = await fake({
      issues: issue(7, { labels: ['Bug', 'area: std/types', 'keep'] }),
    });
    const run = await runWorkflow(
      definition(async (ctx) => {
        const { issue: target } = client(ctx);
        return [
          await target.addLabels('present', { number: 7, labels: ['bug'] }),
          await target.addLabels('add', { number: 7, labels: ['bug', 'New', 'new'] }),
          await target.removeLabels('absent', { number: 7, labels: ['on-hold'] }),
          await target.removeLabels('remove', {
            number: 7,
            labels: ['BUG', 'area: std/types', 'gone'],
          }),
        ];
      }),
      { ...setup('labels'), processRunner: runner },
    );
    expect(run.output).toEqual([
      { number: 7, labels: [], acted: false },
      { number: 7, labels: ['New'], acted: true },
      { number: 7, labels: [], acted: false },
      { number: 7, labels: ['BUG', 'area: std/types'], acted: true },
    ]);
    const after = await state();
    expect(after.issues['7']?.labels).toEqual(['keep', 'New']);
    expect(kinds(after)).toEqual([
      ...['labels', 'labels', 'POST issues/7/labels', 'labels', 'labels'],
      ...['DELETE issues/7/labels/BUG', 'DELETE issues/7/labels/area%3A%20std%2Ftypes'],
    ]);
  });

  it('removeLabels counts a label someone else removed first (a 404) as success', async () => {
    const { runner } = await fake({
      issues: issue(7, { labels: ['needs-decision'] }),
      unlabelAfterRead: 'needs-decision',
    });
    const run = await runWorkflow(
      definition((ctx) =>
        client(ctx).issue.removeLabels('remove', { number: 7, labels: ['needs-decision'] }),
      ),
      { ...setup('raced'), processRunner: runner },
    );
    expect(run.output).toEqual({ number: 7, labels: [], acted: false });
  });

  it.each<readonly [string, (gh: GithubClient) => Promise<unknown>]>([
    ['label.ensure', (gh) => gh.label.ensure('write', { name: 'bug' })],
    ['removeLabels', (gh) => gh.issue.removeLabels('write', { number: 7, labels: ['bug'] })],
  ])('%s fails on any GitHub error but a 404', async (_name, op) => {
    const { runner, state } = await fake({
      issues: issue(7, { labels: ['bug'] }),
      labelError: { status: 403, message: 'Resource not accessible by integration' },
    });
    await expect(
      runWorkflow(
        definition((ctx) => op(client(ctx))),
        { ...setup('refused'), processRunner: runner },
      ),
    ).rejects.toThrow(/\(HTTP 403\): Resource not accessible/u);
    expect((await state()).issues['7']?.labels).toEqual(['bug']);
  });

  // The retry that `GithubWritePolicy` recommends (#935).
  tracked.for<readonly [string, (gh: GithubClient, policy: GithubWritePolicy) => Promise<unknown>]>(
    [
      ['label.ensure', (gh, policy) => gh.label.ensure('write', { name: 'bug' }, policy)],
      [
        'removeLabels',
        (gh, policy) => gh.issue.removeLabels('write', { number: 7, labels: ['bug'] }, policy),
      ],
    ],
  )(
    '%s repeats a server error under the recommended retry, but no refusal',
    async ([, op], { stateDir, runs }) => {
      const retry = { maxAttempts: 3, delayMs: 1, on: ['process', 'timeout'] } as const;
      for (const [status, kinds] of [
        [500, ['process', 'process', 'process']],
        [403, ['unknown']],
      ] as const) {
        const { runner } = await fake({
          issues: issue(7, { labels: ['bug'] }),
          labelError: { status, message: 'No' },
        });
        const runId = `http-${String(status)}`;
        await expect(
          runs.run(
            definition((ctx) => op(client(ctx), { retry })),
            { cwd: cwd(), stateDir, runId, input: null, processRunner: runner },
          ),
        ).rejects.toThrow(`(HTTP ${String(status)}): No`);
        const { steps } = await readRun({ stateDir, runId });
        expect(steps['write']?.attemptHistory?.map((attempt) => attempt.errorKind)).toEqual(kinds);
        // The error is the write's own, so inspection has no command to describe.
        const text = formatRunSummary((await inspectRun({ stateDir, runId })).summary);
        expect(text).toContain(`(HTTP ${String(status)}): No`);
        expect(text).not.toContain('Command exit');
      }
    },
  );

  it('removeLabels fails on an issue that does not exist', async () => {
    const { runner } = await fake();
    await expect(
      runWorkflow(
        definition((ctx) =>
          client(ctx).issue.removeLabels('write', { number: 7, labels: ['bug'] }),
        ),
        { ...setup('no-issue'), processRunner: runner },
      ),
    ).rejects.toThrow(/Command exited with 1/u);
  });

  describe('issue.create with a key', () => {
    const file = { title: 'Release notes', body: 'Write them.', key: 'notes/1.4' };
    /** File it in a run of its own, under step `file`. */
    const run = async (
      runner: Awaited<ReturnType<typeof fake>>['runner'],
      runId: string,
      args: Partial<GithubKeyedIssueCreateOptions> = {},
    ) =>
      (
        await runWorkflow(
          definition((ctx) => client(ctx).issue.create('file', { ...file, ...args })),
          { ...setup(runId), processRunner: runner },
        )
      ).output;

    // measured: 1.6-2.0 s alone, 2.2 s in a coverage run of this file, both on a loaded 4-core machine
    // (five runs and 13 fake gh processes)
    it(
      'returns the open issue an earlier run filed, and files a closed one again',
      {
        timeout: 30_000,
      },
      async () => {
        const { runner, state } = await fake();
        expect(await run(runner, 'first')).toMatchObject({ number: 1, created: true });
        // Another run, another title: the key alone decides, and the issue is left as it is.
        expect(await run(runner, 'second', { title: 'Notes', body: 'Again.' })).toEqual({
          number: 1,
          url: `https://github.com/${REPO}/issues/1`,
          nodeId: 'I_1',
          created: false,
          parent: null,
          parentConflict: null,
        });
        expect(await run(runner, 'other', { key: 'notes/1.4.1' })).toMatchObject({ number: 2 });
        const filed = await state();
        expect(writes(filed)).toEqual(['POST issues', 'POST issues']);
        expect(filed.issues['1']).toMatchObject({
          title: 'Release notes',
          body: `Write them.\n\n<!-- quiet-choir-key:notes/1.4 -->\n${githubMarker('first/file')}`,
        });

        await runWorkflow(
          definition((ctx) => client(ctx).issue.close('close', { number: 1 })),
          { ...setup('close'), processRunner: runner },
        );
        expect(await run(runner, 'third')).toMatchObject({ number: 3, created: true });
      },
    );

    it('links a found issue without a parent, and reports one under another parent as data', async () => {
      const key = '<!-- quiet-choir-key:notes/1.4 -->';
      const { runner, state } = await fake({
        issues: {
          ...issue(5),
          ...issue(6),
          ...issue(10, { creator: VIEWER, body: `Notes.\n\n${key}` }),
        },
      });
      expect(await run(runner, 'link', { parent: 5 })).toMatchObject({
        number: 10,
        created: false,
        parent: 5,
        parentConflict: null,
      });
      expect(await run(runner, 'moved', { parent: 6 })).toMatchObject({
        number: 10,
        created: false,
        parent: null,
        parentConflict: { number: 5, repository: REPO },
      });
      const after = await state();
      expect(writes(after)).toEqual(['graphql addSubIssue']);
      expect(after.issues['10']?.parent).toBe(5);
    });

    it('files its own issue when the one with the key was opened by another account', async () => {
      const { runner, state } = await fake({
        issues: issue(10, { body: 'Notes.\n\n<!-- quiet-choir-key:notes/1.4 -->' }),
      });
      expect(await run(runner, 'stranger')).toMatchObject({ number: 11, created: true });
      expect((await state()).issues['11']?.creator).toBe(VIEWER);
    });

    it('prefers the issue of its own step, and ignores a pull request', () => {
      const row = (number: number, body: string, extra: object = {}) => ({
        number,
        body,
        state: 'open',
        ...extra,
      });
      const keyed = '<!-- quiet-choir-key:notes/1.4 -->';
      const own = githubMarker('run/file');
      const rows = [
        row(4, keyed, { pull_request: { url: 'x' } }),
        row(3, keyed),
        row(2, own, { state: 'closed' }),
      ];
      expect(findFiled(rows, 'run/file', 'notes/1.4')?.number).toBe(2);
      expect(findFiled(rows, 'again/file', 'notes/1.4')?.number).toBe(3);
      expect(findFiled(rows, 'again/file', null)).toBeUndefined();
      expect(findFiled([row(3, keyed, { state: 'closed' })], 'again/file', 'notes/1.4')).toBe(
        undefined,
      );
    });
  });

  it('throws on the opposite ifState literal and on invalid arguments before the step opens', async () => {
    const { runner, state } = await fake();
    const attempts: Record<string, (gh: GithubClient) => Promise<unknown>> = {
      'close ifState closed': (gh) =>
        gh.issue.close('w', { number: 7, ifState: 'closed' as unknown as 'open' }),
      'reopen ifState open': (gh) =>
        gh.issue.reopen('w', { number: 7, ifState: 'open' as unknown as 'closed' }),
      'close reason': (gh) =>
        gh.issue.close('w', { number: 7, reason: 'duplicate' as unknown as 'completed' }),
      'comment number': (gh) => gh.comment('w', { number: 0, body: 'x' }),
      'comment body': (gh) => gh.comment('w', { number: 1, body: '' }),
      'comment NUL': (gh) => gh.comment('w', { number: 1, body: 'a\0b' }),
      'comment length': (gh) => gh.comment('w', { number: 1, body: 'x'.repeat(65_537) }),
      'reply threadId': (gh) => gh.thread.reply('w', { threadId: '', body: 'x' }),
      'reply resolve': (gh) =>
        gh.thread.reply('w', { threadId: 'T', body: 'x', resolve: 'yes' as unknown as boolean }),
      'create labels': (gh) =>
        gh.issue.create('w', { title: 't', body: 'b', labels: [''] as readonly string[] }),
      'create parent': (gh) => gh.issue.create('w', { title: 't', body: 'b', parent: 1.5 }),
      'create empty key': (gh) => gh.issue.create('w', { title: 't', body: 'b', key: '' }),
      'create key characters': (gh) =>
        gh.issue.create('w', { title: 't', body: 'b', key: 'a -->' }),
      'create key length': (gh) =>
        gh.issue.create('w', { title: 't', body: 'b', key: 'k'.repeat(201) }),
      'edit nothing': (gh) => gh.issue.edit('w', { number: 7 }),
      'edit without expectBody': (gh) => gh.issue.edit('w', { number: 7, body: 'b' }),
      'edit expectBody without body': (gh) =>
        gh.issue.edit('w', { number: 7, title: 't', expectBody: 'b' }),
      'edit empty body': (gh) => gh.issue.edit('w', { number: 7, body: '', expectBody: 'b' }),
      'edit length': (gh) =>
        gh.issue.edit('w', { number: 7, body: 'x'.repeat(65_537), expectBody: 'b' }),
      'add no labels': (gh) => gh.issue.addLabels('w', { number: 7, labels: [] }),
      'remove empty label': (gh) => gh.issue.removeLabels('w', { number: 7, labels: [''] }),
      'ensure name': (gh) => gh.label.ensure('w', { name: '' }),
      'ensure color': (gh) => gh.label.ensure('w', { name: 'bug', color: '#ff0000' }),
      'ensure description': (gh) =>
        gh.label.ensure('w', { name: 'bug', description: 'x'.repeat(101) }),
      'dismiss reason': (gh) =>
        gh.alert.dismiss('w', {
          number: 1,
          comment: 'c',
          reason: 'nope' as unknown as "won't fix",
        }),
      'dismiss comment': (gh) => gh.alert.dismiss('w', { number: 1, comment: '' }),
      policy: (gh) =>
        gh.comment('w', { number: 1, body: 'x' }, { every: 1 } as unknown as GithubWritePolicy),
    };
    for (const [name, attempt] of Object.entries(attempts)) {
      const runId = name.replace(/[^a-z]/gu, '-');
      await expect(
        runWorkflow(
          definition((ctx) => attempt(client(ctx))),
          { ...setup(runId), processRunner: runner },
        ),
        name,
      ).rejects.toThrow();
      expect(
        (await readRun({ stateDir: join(cwd(), 'state'), runId })).steps,
        `${name} opened no step`,
      ).toEqual({});
    }
    expect((await state()).calls).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------
// Pure rules

describe('alertDismissReason', () => {
  const extensions = ['js', 'ts', 'cjs', 'mjs', 'cts', 'mts'];
  const table: readonly (readonly [string | null, 'used in tests' | 'false positive'])[] = [
    ['test/helpers/fake.ts', 'used in tests'],
    ['tests/a.js', 'used in tests'],
    ['src/__tests__/a.ts', 'used in tests'],
    ['packages/x/test/a.go', 'used in tests'],
    ...extensions.flatMap((extension) => [
      [`src/a.test.${extension}`, 'used in tests'] as const,
      [`src/a.spec.${extension}`, 'used in tests'] as const,
    ]),
    ['src/a.test.tsx', 'false positive'],
    ['src/testing/a.ts', 'false positive'],
    ['src/contest/a.ts', 'false positive'],
    ['src/latest.ts', 'false positive'],
    ['src/index.ts', 'false positive'],
    [null, 'false positive'],
  ];
  it.each(table)('maps %s to %s', (path, reason) => {
    expect(alertDismissReason(path, undefined)).toBe(reason);
    expect(isTestPath(path ?? '')).toBe(reason === 'used in tests');
  });

  it('lets an explicit reason win', () => {
    expect(alertDismissReason('test/a.ts', "won't fix")).toBe("won't fix");
    expect(alertDismissReason('src/a.ts', 'used in tests')).toBe('used in tests');
    expect(alertDismissReason(null, 'false positive')).toBe('false positive');
  });

  it('truncates a dismissal comment to 280 code points', () => {
    expect(truncateDismissComment('short')).toBe('short');
    expect(truncateDismissComment('x'.repeat(281))).toBe('x'.repeat(280));
    const emoji = '😀'.repeat(300);
    expect(Array.from(truncateDismissComment(emoji))).toHaveLength(280);
    expect(truncateDismissComment(emoji)).toBe('😀'.repeat(280));
  });
});

describe('response schemas', () => {
  const fixture = (name: string): unknown =>
    JSON.parse(readFileSync(join(repository, 'test', 'fixtures', 'github', name), 'utf8'));
  const responses = fixture('write-responses.json') as Record<string, unknown>;

  it('accept GitHub-shaped responses with extra fields and keep only what the writes use', () => {
    const cases: readonly [string, z.ZodType][] = [
      ['commentPost', commentPostResponseSchema],
      ['issuePost', issuePostResponseSchema],
      ['issueListPage', issueListPageSchema],
      ['issuePatch', issuePatchResponseSchema],
      ['alertPatch', alertPatchResponseSchema],
      ['threadRead', threadReadResponseSchema],
      ['reply', replyResponseSchema],
      ['resolve', resolveResponseSchema],
      ['parentUnlinked', parentReadResponseSchema],
      ['parentLinked', parentReadResponseSchema],
      ['parentId', parentIdResponseSchema],
      ['addSubIssue', addSubIssueResponseSchema],
      ['issueState', issueStateResponseSchema],
      ['issueText', issueTextResponseSchema],
      ['issueLabels', issueLabelsResponseSchema],
      ['labelPost', labelPostResponseSchema],
      ['labelsPost', labelsPostResponseSchema],
    ];
    for (const [name, schema] of cases) {
      const parsed = schema.safeParse(responses[name]);
      expect(parsed.success, name).toBe(true);
    }
    expect(commentPostResponseSchema.parse(responses['commentPost'])).toEqual({
      id: 3341234567,
      html_url: 'https://github.com/octo-org/quiet-choir/issues/7#issuecomment-3341234567',
    });
    // The recorded alert GET (a read-only probe, scrubbed) yields the path the reason rule needs.
    const alert = alertResponseSchema.parse(fixture('code-scanning-alert.json'));
    expect(alert).toEqual({
      number: 6,
      state: 'fixed',
      dismissed_reason: null,
      most_recent_instance: { location: { path: 'test/process-lifecycle.test.ts' } },
    });
  });

  it('fail a thread read whose last page reports more comments', () => {
    const pages = structuredClone(responses['threadRead']) as {
      data: { node: { comments: { pageInfo: { hasNextPage: boolean } } } };
    }[];
    const [page] = pages;
    if (!page) throw new Error('no page');
    page.data.node.comments.pageInfo.hasNextPage = true;
    const parsed = threadReadResponseSchema.safeParse(pages);
    expect(parsed.success).toBe(false);
    expect(JSON.stringify(parsed.error?.issues)).toContain('incompleteCollection');
  });

  it('decide resolution, parents and states as pure functions', () => {
    expect(shouldResolve({ __typename: 'Bot' }, undefined)).toBe(true);
    expect(shouldResolve({ __typename: 'User' }, undefined)).toBe(false);
    expect(shouldResolve(null, undefined)).toBe(false);
    expect(shouldResolve({ __typename: 'User' }, true)).toBe(true);
    expect(shouldResolve({ __typename: 'Bot' }, false)).toBe(false);
    expect(parentDecision(null, { id: 'P' })).toBe('link');
    expect(parentDecision({ id: 'P' }, { id: 'P' })).toBe('same');
    expect(parentDecision({ id: 'Q' }, { id: 'P' })).toBe('different');
    const holding = (total: number) => ({ id: 'P', subIssuesSummary: { total } });
    expect(parentDecision(null, holding(99))).toBe('link');
    expect(parentDecision(null, holding(100))).toBe('full');
    expect(parentDecision({ id: 'P' }, holding(100))).toBe('same');
    expect(parentDecision({ id: 'Q' }, holding(100))).toBe('different');
    expect(stateMatches('OPEN', 'open')).toBe(true);
    expect(stateMatches('CLOSED', 'open')).toBe(false);
    expect(stateMatches('CLOSED', 'closed')).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------
// Requests, labels and rehearsal

describe('requests and labels', () => {
  it('sends request bodies on stdin, never in argv, with --hostname after api for an Enterprise repo', async () => {
    const { runner, state } = await fake({
      issues: issue(7),
      alerts: { '3': { number: 3, state: 'open', path: 'src/a.ts' } },
    });
    const run = await runWorkflow(
      definition(async (ctx) => {
        const gh = client(ctx, `enterprise.test/${REPO}`);
        await gh.comment('note', { number: 7, body: 'Body text 7c1e.' });
        await gh.issue.close('close', { number: 7 });
        await gh.alert.dismiss('dismiss', { number: 3, comment: 'Comment text 9b2d.' });
        return null;
      }),
      { ...setup('requests'), processRunner: runner },
    );
    const after = await state();
    expect(writes(after)).toEqual([
      'POST issues/7/comments',
      'PATCH issues/7',
      'PATCH code-scanning/alerts/3',
    ]);
    for (const call of after.calls) {
      expect(call.argv.slice(0, 4)).toEqual(['gh', 'api', '--hostname', 'enterprise.test']);
      expect(call.argv.indexOf('--hostname')).toBe(call.argv.lastIndexOf('--hostname'));
      expect(call.argv.join(' ')).not.toMatch(/7c1e|9b2d/u);
      if (call.stdin !== null) expect(call.argv.slice(-2)).toEqual(['--input', '-']);
    }
    const bodies = after.calls.flatMap((call) => (call.stdin === null ? [] : [call.stdin]));
    expect(JSON.parse(bodies[0] ?? '')).toEqual({
      body: `Body text 7c1e.\n\n${githubMarker('requests/note')}`,
    });
    expect(JSON.parse(bodies[1] ?? '')).toEqual({ state: 'closed', state_reason: 'completed' });
    expect(JSON.parse(bodies[2] ?? '')).toEqual({
      state: 'dismissed',
      dismissed_reason: 'false positive',
      dismissed_comment: 'Comment text 9b2d.',
    });

    // Labels: { integration: 'github', op } on each step; inspect shows a failed one by it.
    expect(
      Object.fromEntries(Object.entries(run.steps).map(([id, step]) => [id, step.meta])),
    ).toEqual({
      note: { integration: 'github', op: 'comment' },
      close: { integration: 'github', op: 'issue.close' },
      dismiss: { integration: 'github', op: 'alert.dismiss' },
    });
  });
});

/** The writes a rehearsal listed, as `STEP METHOD PATH` or `STEP graphql`. */
const rehearsedWrites = (commands: RehearsedCommands): string[] =>
  commands.flatMap((command) => {
    const argv = command.command as readonly string[];
    if (!argv.includes('--input')) return [];
    const path = argv.find((arg) => arg.startsWith('repos/'));
    return [
      path === undefined
        ? `${command.stepId} graphql`
        : `${command.stepId} ${argv[argv.indexOf('-X') + 1] ?? ''} ${path}`,
    ];
  });

// Each executor run type-checks and imports a workflow module. measured: 3.3 s alone (dominated by
// the loader's type check and tsImport compile, like the read dry-run in test/github.test.ts), 24.2
// s on the Node 24 coverage CI shard and over 30 s on a contended run of that shard (#658).
describe('dry-run', { timeout: 75_000 }, () => {
  it('lists every write in rehearsal commands under its step and spawns nothing', async () => {
    await project();
    const file = join(cwd(), 'writes.workflow.ts');
    await writeFile(
      file,
      `import { defineWorkflow, z } from ${JSON.stringify(join(repository, 'src/index.js'))};
import { github } from ${JSON.stringify(join(repository, 'src/integrations/github.js'))};
export default defineWorkflow({
  name: 'github-writes', version: '1', input: z.object({ repo: z.string() }), output: z.unknown(),
  async run(ctx, input) {
    const gh = github(ctx, { repo: input.repo });
    return {
      comment: await gh.comment('comment', { number: 7, body: 'Landed.' }),
      reply: await gh.thread.reply('reply', { threadId: 'PRRT_x', body: 'Fixed.', resolve: true }),
      create: await gh.issue.create('create', { title: 'Follow-up', body: 'Do it.', parent: 5 }),
      close: await gh.issue.close('close', { number: 7, comment: 'Done.' }),
      reopen: await gh.issue.reopen('reopen', { number: 7 }),
      retitle: await gh.issue.edit('retitle', { number: 7, title: 'New' }),
      edit: await gh.issue.edit('edit', { number: 7, body: 'New.', expectBody: 'Old.' }),
      ensure: await gh.label.ensure('ensure', { name: 'needs-decision' }),
      label: await gh.issue.addLabels('label', { number: 7, labels: ['needs-decision'] }),
      unlabel: await gh.issue.removeLabels('unlabel', { number: 7, labels: ['needs-decision'] }),
      dismiss: await gh.alert.dismiss('dismiss', { number: 3, comment: 'Test only.' }),
    };
  },
});
`,
    );
    const result = await rehearse(file, { repo: REPO });
    expect(result.run.status).toBe('completed');
    expect(result.warnings.filter((line) => line.includes('custom Zod refinements'))).toEqual([]);
    const commands = result.commands;
    for (const command of commands)
      expect(command).toMatchObject({
        parentStepId: command.stepId,
        outputSource: 'synthesized',
      });
    const written = rehearsedWrites(commands);
    // The create step reads the parent first, then the viewer and the list, then writes.
    const created = commands.filter((command) => command.stepId === 'create');
    expect(created).toHaveLength(5);
    expect((created[0]?.command as readonly string[]).join(' ')).toContain('wanted: issue(');
    expect(written).toEqual([
      `comment POST repos/${REPO}/issues/7/comments`,
      'reply graphql',
      'reply graphql',
      `create POST repos/${REPO}/issues`,
      'create graphql',
      `close POST repos/${REPO}/issues/7/comments`,
      `close PATCH repos/${REPO}/issues/7`,
      `retitle PATCH repos/${REPO}/issues/7`,
      `ensure POST repos/${REPO}/labels`,
      `label POST repos/${REPO}/issues/7/labels`,
      `dismiss PATCH repos/${REPO}/code-scanning/alerts/3`,
    ]);
    // A synthesized issue is open, so the rehearsed reopen takes its skip path: only its read.
    expect(commands.filter((command) => command.stepId === 'reopen')).toHaveLength(1);
    expect(result.run.output).toMatchObject({
      comment: { created: true },
      reply: { created: true, resolved: true },
      create: { created: true, parent: 5 },
      close: { acted: true, state: 'CLOSED' },
      reopen: { acted: false },
      retitle: { edited: true, changed: ['title'] },
      // A synthesized body is never the literal one the edit expects.
      edit: { edited: false, reason: 'body-changed' },
      ensure: { created: true },
      label: { acted: true },
      // A synthesized issue has none of the given labels, so a rehearsed removal only reads.
      unlabel: { acted: false },
      dismiss: { dismissed: true, reason: 'false positive' },
    });
  });

  it('rehearses the write example from docs/github.md', async () => {
    const docs = readFileSync(join(repository, 'docs', 'github.md'), 'utf8');
    const section = docs.slice(docs.indexOf('### Write example'));
    const snippet = /```ts\n([\s\S]*?)```/u.exec(section)?.[1];
    if (snippet === undefined) throw new Error('docs/github.md has no write example');
    await project();
    const file = join(cwd(), 'wrap-up.workflow.ts');
    await writeFile(file, imports(snippet));
    const result = await rehearse(file, {
      repo: REPO,
      issue: 7,
      merged: '#9',
      fixed: [{ threadId: 'PRRT_x', note: 'Fixed.' }],
    });
    expect(result.run.output).toBe(true);
    // A synthesized author is not a bot, so the reply leaves the thread open.
    expect(rehearsedWrites(result.commands)).toEqual([
      'reply/PRRT_x graphql',
      `close POST repos/${REPO}/issues/7/comments`,
      `close PATCH repos/${REPO}/issues/7`,
    ]);
  });
});
