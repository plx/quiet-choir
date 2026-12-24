import { readFileSync } from 'node:fs';
import { mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  defineWorkflow,
  ExecError,
  NodeProcessRunner,
  readRun,
  runWorkflow,
  z,
  type ExecResult,
  type ProcessRunner,
  type ProcessRunRequest,
  type WorkflowContext,
} from '../src/index.js';
import { createFakeBinary } from '../src/harness-kit.js';
import {
  github,
  IncompleteCollectionError,
  parseGithubRepo,
  summarizeChecks,
  type GithubClient,
  type RawCheckContext,
  type RawReviewThread,
} from '../src/integrations/github.js';
import {
  ISSUE_VIEW_COMMENTS_QUERY,
  mapReviewThread,
  prListQuery,
  REVIEW_THREADS_QUERY,
} from '../src/integrations/github-model.js';
import { inspectRun } from '../src/workflow/loader/inspection.js';
import { formatRunSummary } from '../src/cli/inspection-view.js';
import { ThresholdLogger } from '../src/application/execution.js';
import { WorkflowExecutor } from '../src/workflow/loader/executor.js';
import { analyzeTypecheckEntrypoint } from '../src/workflow/typecheck/plan.js';

const repository = dirname(dirname(fileURLToPath(import.meta.url)));
/** Recorded `gh` stdout from read-only probes of this repository, trimmed and scrubbed. */
const fixture = (name: string): string =>
  readFileSync(join(repository, 'test', 'fixtures', 'github', name), 'utf8');
const json = (name: string): unknown => JSON.parse(fixture(name));

let cwd: string;
beforeEach(async () => {
  cwd = await realpath(await mkdtemp(join(tmpdir(), 'choir-github-')));
});
afterEach(async () => {
  await rm(cwd, { recursive: true, force: true });
});
const setup = (runId = 'github') => ({ cwd, stateDir: join(cwd, 'state'), runId, input: null });
const definition = (run: (ctx: WorkflowContext) => Promise<unknown>) =>
  defineWorkflow({ name: 'github', version: '1', input: z.null(), output: z.unknown(), run });

/** The read an argv performs, recognized from its query or REST path. */
function readOf(argv: readonly string[]): string {
  const query = argv.find((arg) => arg.startsWith('query='));
  if (query === undefined) {
    const path = argv.find((arg) => arg.startsWith('repos/')) ?? '';
    if (path.includes('/code-scanning/alerts?')) return 'codeScanning.alerts';
    if (/\/issues\/\d+$/u.test(path)) return 'issue.kind';
    if (/\/issues\/\d+\/timeline\?/u.test(path)) return 'issue.timeline';
    return 'unknown';
  }
  if (query.includes('viewer {')) return 'repo.info';
  if (query.includes('reviewThreads(')) return 'pr.reviewThreads';
  if (query.includes('pullRequests(')) return 'pr.list';
  if (query.includes('comments(first: 100, after')) return 'issue.comments';
  if (query.includes('issue(number')) return 'issue.view';
  if (query.includes('pullRequest(number')) return 'pr.view';
  return 'unknown';
}

interface Reply {
  readonly code?: number;
  readonly stdout: string;
  readonly truncated?: boolean;
}
/** Plain issue view, derived from the recorded comments page without its comments. */
function issueWithoutComments(): string {
  const [page] = json('issue-view-comments.json') as [
    { data: { repository: { issue: Record<string, unknown> } } },
  ];
  const issue = { ...page.data.repository.issue };
  delete issue['comments'];
  return JSON.stringify({ data: { repository: { issue } } });
}
const recorded: Readonly<Record<string, () => Reply>> = {
  'repo.info': () => ({ stdout: fixture('repo-info.json') }),
  'pr.view': () => ({ stdout: fixture('pr-view.json') }),
  'pr.list': () => ({ stdout: fixture('pr-list.json') }),
  'pr.reviewThreads': () => ({ stdout: fixture('review-threads.json') }),
  'issue.view': () => ({ stdout: issueWithoutComments() }),
  'issue.comments': () => ({ stdout: fixture('issue-view-comments.json') }),
  'issue.kind': () => ({ stdout: fixture('issue-kind.json') }),
  'issue.timeline': () => ({ stdout: fixture('issue-timeline.json') }),
  'codeScanning.alerts': () => ({ stdout: fixture('code-scanning-alerts.json') }),
};

/** A ProcessRunner that answers each read from recorded JSON, or from `override`. */
function fakeGh(
  override: (read: string, argv: readonly string[]) => Reply | undefined = () => undefined,
) {
  const seen: { readonly argv: readonly string[]; readonly request: ProcessRunRequest }[] = [];
  const runner: ProcessRunner = {
    run: (request) => {
      const argv = request.command as readonly string[];
      seen.push({ argv, request });
      const read = readOf(argv);
      const reply = override(read, argv) ?? recorded[read]?.();
      if (!reply) throw new Error(`Unexpected command ${JSON.stringify(argv)}`);
      const code = reply.code ?? 0;
      return Promise.resolve({
        code,
        signal: null,
        stdout: reply.stdout,
        stderr: code === 0 ? '' : 'gh: HTTP error',
        truncated: reply.truncated ?? false,
        durationMs: 1,
      } satisfies ExecResult);
    },
  };
  return { seen, runner };
}

/** Every read but the epic snapshot once, with issue.view in both forms. */
async function allReads(gh: GithubClient) {
  return {
    info: await gh.repo.info('repo'),
    pr: await gh.pr.view('pr', { number: 329 }),
    list: await gh.pr.list('list', { head: 'feature', base: 'main' }),
    threads: await gh.pr.reviewThreads('threads', { number: 329 }),
    issue: await gh.issue.view('issue', { number: 154 }),
    comments: await gh.issue.view('issue-comments', { number: 154, comments: true }),
    kind: await gh.issue.kind('kind', { number: 154 }),
    timeline: await gh.issue.timeline('timeline', { number: 329 }),
    alerts: await gh.codeScanning.alerts('alerts', { ref: 'refs/pull/329/merge' }),
  };
}
const ops = {
  repo: 'repo.info',
  pr: 'pr.view',
  list: 'pr.list',
  threads: 'pr.reviewThreads',
  issue: 'issue.view',
  'issue-comments': 'issue.view',
  kind: 'issue.kind',
  timeline: 'issue.timeline',
  alerts: 'codeScanning.alerts',
};

/** Run `read` in a workflow, keeping the error it throws. */
async function failing(
  read: (gh: GithubClient) => Promise<unknown>,
  runner: ProcessRunner,
  runId = 'github',
): Promise<unknown> {
  let thrown: unknown;
  await expect(
    runWorkflow(
      definition(async (ctx) => {
        try {
          return await read(github(ctx, { repo: 'octo-org/quiet-choir' }));
        } catch (error) {
          thrown = error;
          throw error;
        }
      }),
      { ...setup(runId), processRunner: runner },
    ),
  ).rejects.toThrow();
  return thrown;
}

const threadPages = () =>
  json('review-threads.json') as {
    data: {
      repository: {
        pullRequest: {
          reviewThreads: { pageInfo: { hasNextPage: boolean }; nodes: RawReviewThread[] };
        };
      };
    };
  }[];

describe('paginated reads', () => {
  it('merges a two-page review thread slurp in page order from one paginated exec', async () => {
    const { seen, runner } = fakeGh();
    const run = await runWorkflow(
      definition((ctx) =>
        github(ctx, { repo: 'octo-org/quiet-choir' }).pr.reviewThreads('threads', { number: 329 }),
      ),
      { ...setup(), processRunner: runner },
    );
    const pages = threadPages();
    const ids = pages.flatMap((page) =>
      page.data.repository.pullRequest.reviewThreads.nodes.map((thread) => thread.id),
    );
    expect(pages.map((page) => page.data.repository.pullRequest.reviewThreads.pageInfo)).toEqual([
      expect.objectContaining({ hasNextPage: true }),
      expect.objectContaining({ hasNextPage: false }),
    ]);
    expect(ids).toHaveLength(4);
    const threads = run.output as { id: string }[];
    expect(threads.map((thread) => thread.id)).toEqual(ids);
    expect(threads[0]).toMatchObject({
      isResolved: true,
      path: 'src/workflow/typecheck/durability-lint.ts',
      line: 429,
      author: 'chatgpt-codex-connector',
      isBot: true,
      lastAuthor: 'human-author',
      priority: 'P2',
      title: '[P2] Resolve iteration methods before treating callbacks as loops',
    });
    expect(seen).toHaveLength(1);
    const argv = seen[0]?.argv ?? [];
    expect(argv.slice(0, 5)).toEqual(['gh', 'api', 'graphql', '--paginate', '--slurp']);
    expect(argv).toEqual(
      expect.arrayContaining([
        `query=${REVIEW_THREADS_QUERY}`,
        'owner=octo-org',
        'name=quiet-choir',
        'number=329',
      ]),
    );
    expect(argv[argv.indexOf('number=329') - 1]).toBe('-F');
    expect(REVIEW_THREADS_QUERY).toContain('$endCursor: String');
    expect(REVIEW_THREADS_QUERY).toContain('after: $endCursor');
    // No env overlay or stdin; the cwd is the workflow cwd.
    expect(seen[0]?.request).toMatchObject({ env: {}, input: '', inheritEnv: true, cwd });
  });

  it('throws IncompleteCollectionError for a truncated nested comment page and never completes the read', async () => {
    const pages = threadPages();
    const thread = pages[1]?.data.repository.pullRequest.reviewThreads.nodes[0];
    if (!thread) throw new Error('fixture has no second-page thread');
    (thread.comments.pageInfo as { hasNextPage: boolean }).hasNextPage = true;
    const truncated = fakeGh((read) =>
      read === 'pr.reviewThreads' ? { stdout: JSON.stringify(pages) } : undefined,
    );
    const error = await failing(
      (gh) => gh.pr.reviewThreads('threads', { number: 329 }),
      truncated.runner,
    );
    expect(error).toBeInstanceOf(IncompleteCollectionError);
    const incomplete = error as IncompleteCollectionError;
    expect(incomplete.connection).toBe(`pullRequest.reviewThreads[${thread.id}].comments`);
    expect(incomplete.stepId).toBe('threads');
    expect(incomplete.cause).toBeInstanceOf(ExecError);
    expect((incomplete.cause as ExecError).kind).toBe('schema');
    const record = await readRun(setup());
    expect(record.steps['threads']).toMatchObject({ status: 'failed', output: null });
    expect(record.rootCause).toMatchObject({ stepId: 'threads', errorKind: 'schema' });
    // Not checkpointed as completed: a resume runs the read again and sees the complete response.
    const complete = fakeGh();
    const resumed = await runWorkflow(
      definition((ctx) =>
        github(ctx, { repo: 'octo-org/quiet-choir' }).pr.reviewThreads('threads', { number: 329 }),
      ),
      { ...setup(), processRunner: complete.runner, resume: true },
    );
    expect(resumed.status).toBe('completed');
    expect(complete.seen).toHaveLength(1);
  });

  it('never retries an incomplete collection under a retry on process and timeout', async () => {
    const pages = threadPages();
    const thread = pages[1]?.data.repository.pullRequest.reviewThreads.nodes[0];
    if (!thread) throw new Error('fixture has no second-page thread');
    (thread.comments.pageInfo as { hasNextPage: boolean }).hasNextPage = true;
    const truncated = fakeGh((read) =>
      read === 'pr.reviewThreads' ? { stdout: JSON.stringify(pages) } : undefined,
    );
    const error = await failing(
      (gh) =>
        gh.pr.reviewThreads(
          'threads',
          { number: 329 },
          { retry: { maxAttempts: 3, delayMs: 0, on: ['process', 'timeout'] } },
        ),
      truncated.runner,
    );
    expect(error).toBeInstanceOf(IncompleteCollectionError);
    expect(((error as IncompleteCollectionError).cause as ExecError).kind).toBe('schema');
    expect(truncated.seen).toHaveLength(1);
  });

  it('retries a GraphQL read that exits 1 with empty stdout', async () => {
    let calls = 0;
    const { seen, runner } = fakeGh((read) => {
      if (read !== 'repo.info') return undefined;
      calls += 1;
      return calls === 1 ? { code: 1, stdout: '' } : undefined;
    });
    const run = await runWorkflow(
      definition((ctx) =>
        github(ctx, { repo: 'octo-org/quiet-choir' }).repo.info('repo', {
          retry: { maxAttempts: 3, delayMs: 0, on: ['process', 'timeout'] },
        }),
      ),
      { ...setup(), processRunner: runner },
    );
    expect(run.status).toBe('completed');
    expect(seen).toHaveLength(2);
    expect((await readRun(setup())).steps['repo']?.attemptHistory?.[0]?.errorKind).toBe('process');
  });

  const pageInfo = (...path: (string | number)[]) => [...path, 'pageInfo'];
  it.each([
    [
      'pr.reviewThreads',
      'pullRequest.reviewThreads',
      (gh: GithubClient) => gh.pr.reviewThreads('read', { number: 329 }),
      pageInfo(-1, 'data', 'repository', 'pullRequest', 'reviewThreads'),
    ],
    [
      'pr.list',
      'repository.pullRequests',
      (gh: GithubClient) => gh.pr.list('read'),
      pageInfo(-1, 'data', 'repository', 'pullRequests'),
    ],
    [
      'issue.comments',
      'issue.comments',
      (gh: GithubClient) => gh.issue.view('read', { number: 154, comments: true }),
      pageInfo(-1, 'data', 'repository', 'issue', 'comments'),
    ],
    [
      'issue.comments',
      'issue.labels',
      (gh: GithubClient) => gh.issue.view('read', { number: 154, comments: true }),
      pageInfo(0, 'data', 'repository', 'issue', 'labels'),
    ],
    [
      'issue.view',
      'issue.labels',
      (gh: GithubClient) => gh.issue.view('read', { number: 154 }),
      pageInfo('data', 'repository', 'issue', 'labels'),
    ],
    [
      'pr.view',
      'pullRequest.closingIssuesReferences',
      (gh: GithubClient) => gh.pr.view('read', { number: 329 }),
      pageInfo('data', 'repository', 'pullRequest', 'closingIssuesReferences'),
    ],
    [
      'pr.view',
      'pullRequest.commits.statusCheckRollup.contexts',
      (gh: GithubClient) => gh.pr.view('read', { number: 329 }),
      pageInfo(
        ...['data', 'repository', 'pullRequest', 'commits', 'nodes', 0],
        ...['commit', 'statusCheckRollup', 'contexts'],
      ),
    ],
  ] as const)(
    '%s throws IncompleteCollectionError naming %s when it reports a next page',
    async (read, connection, call, path) => {
      const { runner } = fakeGh((current) => {
        if (current !== read) return undefined;
        const value: unknown = JSON.parse(recorded[read]?.().stdout ?? 'null');
        // A negative index counts from the end, so -1 is the last page.
        const target = path.reduce<unknown>((node, key) => {
          if (typeof key === 'number' && Array.isArray(node)) return node.at(key);
          return (node as Record<string, unknown>)[key];
        }, value);
        (target as { hasNextPage: boolean }).hasNextPage = true;
        return { stdout: JSON.stringify(value) };
      });
      const error = await failing(call, runner);
      expect(error).toBeInstanceOf(IncompleteCollectionError);
      expect((error as IncompleteCollectionError).connection).toBe(connection);
      expect((await readRun(setup())).steps['read']?.status).toBe('failed');
    },
  );

  it('rejects an empty slurp as a schema failure, not as a complete empty list', async () => {
    const { runner } = fakeGh(() => ({ stdout: '[]' }));
    const error = await failing((gh) => gh.pr.list('read'), runner);
    expect(error).toBeInstanceOf(ExecError);
    expect(error).not.toBeInstanceOf(IncompleteCollectionError);
    expect((error as ExecError).kind).toBe('schema');
  });

  it('declares $endCursor and requests the paginated pageInfo first, right after after: $endCursor', () => {
    const queries = [
      REVIEW_THREADS_QUERY,
      ISSUE_VIEW_COMMENTS_QUERY,
      ...(['open', 'closed', 'merged', 'all'] as const).map(prListQuery),
    ];
    for (const query of queries) {
      expect(query).toContain('$endCursor: String');
      const after = query.indexOf('after: $endCursor');
      expect(query.indexOf('after: $endCursor', after + 1)).toBe(-1);
      // gh follows the first pageInfo in document order: it must belong to the paginated
      // connection, ahead of its nodes and of every other connection's pageInfo.
      expect(after, query).toBeGreaterThan(-1);
      expect(query.indexOf('pageInfo'), query).toBeGreaterThan(after);
      expect(query.slice(after, query.indexOf('pageInfo'))).toBe('after: $endCursor) { ');
      expect(query.slice(query.indexOf('pageInfo'))).toMatch(
        /^pageInfo \{ hasNextPage endCursor \} nodes \{/u,
      );
    }
    expect(ISSUE_VIEW_COMMENTS_QUERY.indexOf('comments(')).toBeLessThan(
      ISSUE_VIEW_COMMENTS_QUERY.indexOf('labels('),
    );
    expect(prListQuery('all')).not.toContain('states:');
    expect(prListQuery('merged')).toContain('states: [MERGED]');
  });
});

describe('code scanning', () => {
  const alerts = (reply: Reply) =>
    fakeGh((read) => (read === 'codeScanning.alerts' ? reply : undefined));
  const read = (gh: GithubClient) => gh.codeScanning.alerts('alerts', { ref: 'refs/pull/7/merge' });

  it.each([
    ['code-scanning-not-enabled.json', /Code scanning is not enabled/u],
    ['code-scanning-no-analysis.json', /no analysis found/u],
  ])('turns exit 1 with %s into status unavailable', async (file, reason) => {
    const { seen, runner } = alerts({ code: 1, stdout: fixture(file) });
    const run = await runWorkflow(
      definition((ctx) => read(github(ctx, { repo: 'octo-org/quiet-choir' }))),
      { ...setup(), processRunner: runner },
    );
    expect(run.output).toEqual({
      status: 'unavailable',
      reason: expect.stringMatching(reason) as unknown,
      alerts: [],
    });
    expect(run.steps['alerts']?.status).toBe('completed');
    expect(seen[0]?.argv).toEqual([
      'gh',
      'api',
      '--paginate',
      'repos/octo-org/quiet-choir/code-scanning/alerts?ref=refs%2Fpull%2F7%2Fmerge&state=open&per_page=100',
    ]);
    expect(run.steps['alerts']?.exec?.okExitCodes).toEqual([0, 1]);
  });

  // gh 2.100 output without --slurp, recorded against a local server: an alert, as gh prints it.
  const alert = JSON.stringify((json('code-scanning-alerts.json') as unknown[])[0]);
  it.each([
    ['Not Found', { code: 1, stdout: fixture('code-scanning-not-found.json') }, 'schema'],
    ['Bad credentials', { code: 1, stdout: fixture('bad-credentials.json') }, 'schema'],
    // Exit 1 without JSON on stdout is kind process (#349), so a retry on process covers it.
    ['empty stdout (network failure)', { code: 1, stdout: '' }, 'process'],
    // A dropped connection after an empty first page: gh never closes the merged array.
    ['an unclosed empty array', { code: 1, stdout: '[' }, 'process'],
    // A dropped connection after page 1: the alerts gh already printed, still unclosed.
    ['a network drop after page 1', { code: 1, stdout: `[${alert}` }, 'process'],
    // A 5xx on page 2: gh appends the error body to the unclosed array.
    [
      'a 5xx page after alerts',
      { code: 1, stdout: `[${alert}{"message":"Server Error"}` },
      'process',
    ],
    [
      'an unavailable page after alerts',
      { code: 1, stdout: `[${alert}{"message":"no analysis found"}` },
      'process',
    ],
    ['an alert array inside an array', { code: 0, stdout: `[[${alert}]]` }, 'schema'],
    ['exit 2', { code: 2, stdout: fixture('code-scanning-not-enabled.json') }, 'process'],
  ] as const)('rejects %s without settling the read', async (_name, reply, kind) => {
    const error = await failing(read, alerts(reply).runner);
    expect(error).toBeInstanceOf(ExecError);
    expect((error as ExecError).kind).toBe(kind);
    expect((await readRun(setup())).steps['alerts']?.status).toBe('failed');
  });

  it('retries exit 1 with empty stdout to success under a retry on process', async () => {
    let calls = 0;
    const { seen, runner } = fakeGh((read) => {
      if (read !== 'codeScanning.alerts') return undefined;
      calls += 1;
      return calls === 1
        ? { code: 1, stdout: '' }
        : { stdout: fixture('code-scanning-alerts.json') };
    });
    const run = await runWorkflow(
      definition((ctx) =>
        github(ctx, { repo: 'octo-org/quiet-choir' }).codeScanning.alerts(
          'alerts',
          { ref: 'refs/pull/7/merge' },
          { retry: { maxAttempts: 3, delayMs: 0, on: ['process', 'timeout'] } },
        ),
      ),
      { ...setup(), processRunner: runner },
    );
    expect(run.status).toBe('completed');
    expect((run.output as { status: string; alerts: unknown[] }).alerts).toHaveLength(4);
    expect(seen).toHaveLength(2);
    const step = (await readRun(setup())).steps['alerts'];
    expect(step?.status).toBe('completed');
    expect(step?.attemptHistory?.[0]?.errorKind).toBe('process');
  });

  it('reads an empty merged array as no alerts', async () => {
    const { runner } = alerts({ stdout: '[]' });
    const run = await runWorkflow(
      definition((ctx) => read(github(ctx, { repo: 'octo-org/quiet-choir' }))),
      { ...setup(), processRunner: runner },
    );
    expect(run.output).toEqual({ status: 'ok', alerts: [] });
  });

  it('keeps the order of the array gh merged from two pages', async () => {
    const { runner } = alerts({ stdout: fixture('code-scanning-alerts.json') });
    const run = await runWorkflow(
      definition((ctx) => read(github(ctx, { repo: 'octo-org/quiet-choir' }))),
      { ...setup(), processRunner: runner },
    );
    const merged = json('code-scanning-alerts.json') as { number: number }[];
    expect(merged).toHaveLength(4);
    const result = run.output as { status: string; alerts: { number: number }[] };
    expect(result.status).toBe('ok');
    expect(result.alerts.map((alert) => alert.number)).toEqual(merged.map((alert) => alert.number));
    expect(result.alerts[0]).toEqual({
      number: 6,
      rule: 'js/bad-code-sanitization',
      severity: 'medium',
      path: 'test/process-lifecycle.test.ts',
      line: 219,
      message: 'Code construction depends on an improperly sanitized value.',
      state: 'fixed',
      url: 'https://github.com/octo-org/quiet-choir/security/code-scanning/6',
    });
  });

  it('captures exit 1 and its stdout body from a real gh process', async () => {
    const gh = await createFakeBinary(
      'gh',
      `process.stdout.write(${JSON.stringify(fixture('code-scanning-not-enabled.json'))});
process.stderr.write('gh: Code scanning is not enabled for this repository. (HTTP 403)\\n');
process.exitCode = 1;`,
    );
    try {
      const native = new NodeProcessRunner();
      const runner: ProcessRunner = {
        run: (request, invocation) =>
          native.run({ ...request, env: { ...request.env, ...gh.env } }, invocation),
      };
      const run = await runWorkflow(
        definition((ctx) => read(github(ctx, { repo: 'octo-org/quiet-choir' }))),
        { ...setup(), processRunner: runner },
      );
      expect(run.output).toMatchObject({ status: 'unavailable', alerts: [] });
    } finally {
      await gh.dispose();
    }
  });
});

describe('issue.kind', () => {
  const kind = async (reply: Reply, runId = 'github') =>
    (
      await runWorkflow(
        definition((ctx) =>
          github(ctx, { repo: 'octo-org/quiet-choir' }).issue.kind('kind', { number: 154 }),
        ),
        { ...setup(runId), processRunner: fakeGh(() => reply).runner },
      )
    ).output;
  /** The recorded issue with some fields replaced. */
  const issue = (fields: Record<string, unknown>) => ({
    stdout: JSON.stringify({ ...(json('issue-kind.json') as object), ...fields }),
  });
  const missing = { kind: 'missing', number: 154, title: null, state: null };

  it('tells an issue, a pull request and a missing number apart', async () => {
    const title = 'Add a static durability lint (QC001-QC006) to workflow validate and execute';
    expect(await kind({ stdout: fixture('issue-kind.json') }, 'issue')).toEqual({
      kind: 'issue',
      number: 154,
      title,
      state: 'CLOSED',
    });
    expect(await kind(issue({ state: 'open' }), 'open')).toMatchObject({ state: 'OPEN' });
    expect(
      await kind(issue({ pull_request: { merged_at: '2026-10-02T23:49:51Z' } }), 'pull'),
    ).toEqual({ kind: 'pull-request', number: 154, title, state: 'CLOSED' });
    expect(
      await kind({ code: 1, stdout: fixture('issue-kind-not-found.json') }, 'missing'),
    ).toEqual(missing);
    const deleted = JSON.stringify({ message: 'This issue was deleted', status: '410' });
    expect(await kind({ code: 1, stdout: deleted }, 'deleted')).toEqual(missing);
    const pull = await runWorkflow(
      definition((ctx) =>
        github(ctx, { repo: 'octo-org/quiet-choir' }).issue.kind('kind', { number: 329 }),
      ),
      {
        ...setup('recorded-pull'),
        processRunner: fakeGh(() => ({ stdout: fixture('issue-kind-pull-request.json') })).runner,
      },
    );
    expect(pull.output).toMatchObject({ kind: 'pull-request', number: 329, state: 'CLOSED' });
  });

  it('takes a transferred issue as missing, and a renamed repository as the same one', async () => {
    // gh follows GitHub's redirect in both cases.
    const elsewhere = 'https://api.github.com/repos/octo-org/other';
    expect(await kind(issue({ repository_url: elsewhere, number: 9 }), 'moved')).toEqual(missing);
    expect(await kind(issue({ repository_url: elsewhere }), 'renamed')).toMatchObject({
      kind: 'issue',
      number: 154,
    });
    expect(
      await kind(
        issue({ repository_url: 'https://api.github.com/repos/Octo-Org/Quiet-Choir' }),
        'case',
      ),
    ).toMatchObject({ kind: 'issue' });
  });

  it.each([
    ['bad credentials', { code: 1, stdout: fixture('bad-credentials.json') }, 'schema'],
    [
      'a server error',
      { code: 1, stdout: JSON.stringify({ message: 'Server Error', status: '502' }) },
      'schema',
    ],
    ['a network failure', { code: 1, stdout: '' }, 'process'],
  ])('rejects on %s without settling', async (_name, reply, kindOfError) => {
    const error = await failing(
      (gh) => gh.issue.kind('kind', { number: 154 }),
      fakeGh(() => reply).runner,
    );
    expect(error).toBeInstanceOf(ExecError);
    expect((error as ExecError).kind).toBe(kindOfError);
    expect((await readRun(setup())).steps['kind']?.status).toBe('failed');
  });
});

describe('issue.timeline', () => {
  const timeline = async (events: readonly string[] | undefined, stdout: string, runId: string) => {
    const { seen, runner } = fakeGh(() => ({ stdout }));
    const run = await runWorkflow(
      definition((ctx) =>
        github(ctx, { repo: 'octo-org/quiet-choir' }).issue.timeline('timeline', {
          number: 329,
          ...(events === undefined ? {} : { events }),
        }),
      ),
      { ...setup(runId), processRunner: runner },
    );
    return { output: run.output, argv: seen[0]?.argv, request: seen[0]?.request };
  };

  it('maps every recorded event, with null for what GitHub leaves out', async () => {
    const { output, argv, request } = await timeline(
      undefined,
      fixture('issue-timeline.json'),
      'all',
    );
    expect(output).toEqual([
      { event: 'committed', id: null, actor: null, createdAt: null },
      {
        event: 'commented',
        id: 5962554707,
        actor: 'human-author',
        createdAt: '2026-10-02T22:35:58Z',
      },
      // A review names its author and time in other fields than the rest.
      {
        event: 'reviewed',
        id: 5397388173,
        actor: 'chatgpt-codex-connector[bot]',
        createdAt: '2026-10-02T22:19:34Z',
      },
      {
        event: 'cross-referenced',
        id: null,
        actor: 'human-author',
        createdAt: '2026-10-02T22:27:46Z',
      },
      {
        event: 'head_ref_deleted',
        id: 32373182966,
        actor: 'human-author',
        createdAt: '2026-10-02T23:49:53Z',
      },
    ]);
    // No --slurp: gh closes a slurped array even when a later page fails (ADR 0044).
    expect(argv).toEqual([
      'gh',
      'api',
      '--paginate',
      'repos/octo-org/quiet-choir/issues/329/timeline?per_page=100',
    ]);
    expect(request?.maxOutputBytes).toBe(8 * 1024 * 1024);
  });

  it('filters by event name without changing the command', async () => {
    const all = await timeline(undefined, fixture('issue-timeline.json'), 'unfiltered');
    const some = await timeline(
      ['reviewed', 'base_ref_changed'],
      fixture('issue-timeline.json'),
      'filtered',
    );
    expect(some.output).toMatchObject([{ event: 'reviewed' }]);
    expect(some.argv).toEqual(all.argv);
    expect((await timeline(['closed'], '[]', 'empty')).output).toEqual([]);
  });

  it('rejects a timeline whose second page failed', async () => {
    // Plain --paginate merges the pages into one array and closes it only after the last page.
    const rows = fixture('issue-timeline.json').trim().slice(0, -1);
    const error = await failing(
      (gh) => gh.issue.timeline('timeline', { number: 329 }),
      fakeGh(() => ({ code: 1, stdout: `${rows},{"message":"Server Error","status":"502"}` }))
        .runner,
    );
    expect((error as ExecError).kind).toBe('process');
    expect((await readRun(setup())).steps['timeline']?.status).toBe('failed');
  });
});

describe('repository specs', () => {
  it('maps HOST/OWNER/REPO to --hostname right after api in every read', async () => {
    for (const [repo, host] of [
      ['enterprise.test/octo-org/quiet-choir', 'enterprise.test'],
      ['octo-org/quiet-choir', null],
    ] as const) {
      const { seen, runner } = fakeGh();
      await runWorkflow(
        definition((ctx) => allReads(github(ctx, { repo }))),
        { ...setup(host === null ? 'default' : 'enterprise'), processRunner: runner },
      );
      expect(seen).toHaveLength(9);
      for (const { argv } of seen) {
        expect(argv.slice(0, 2)).toEqual(['gh', 'api']);
        if (host === null) expect(argv).not.toContain('--hostname');
        else {
          expect(argv.slice(2, 4)).toEqual(['--hostname', host]);
          expect(argv.indexOf('--hostname')).toBe(argv.lastIndexOf('--hostname'));
        }
        expect(argv.join(' ')).not.toContain('enterprise.test/');
      }
    }
    expect(parseGithubRepo('enterprise.test/o/r')).toEqual({
      host: 'enterprise.test',
      owner: 'o',
      name: 'r',
      nameWithOwner: 'o/r',
    });
    expect(parseGithubRepo('octo-org/.github').host).toBeNull();
  });

  it.each([
    'a',
    'a/b/c/d',
    '-x/y',
    'o/r;rm',
    'o/-r',
    'o/..',
    '../r',
    'bad host/o/r',
    '-h/o/r',
    '',
    'o/',
  ])('rejects %j when the client is created', (repo) => {
    expect(() => github({} as Pick<WorkflowContext, 'exec' | 'poll' | 'step'>, { repo })).toThrow(
      /Invalid GitHub repository/u,
    );
  });
});

describe('labels, policy and arguments', () => {
  it('labels every read step with { integration: github, op } and shows it in inspect', async () => {
    const { runner } = fakeGh();
    const run = await runWorkflow(
      definition((ctx) => allReads(github(ctx, { repo: 'octo-org/quiet-choir' }))),
      { ...setup(), processRunner: runner },
    );
    expect(
      Object.fromEntries(Object.entries(run.steps).map(([id, step]) => [id, step.meta])),
    ).toEqual(
      Object.fromEntries(
        Object.entries(ops).map(([id, op]) => [id, { integration: 'github', op }]),
      ),
    );
    const summary = formatRunSummary((await inspectRun(setup())).summary);
    expect(summary).toContain('completed pr  github.pr.view');
    expect(summary).toContain('completed alerts  github.codeScanning.alerts');
  });

  it('maps the recorded pull request, list, issue and repository responses', async () => {
    const { runner } = fakeGh();
    const run = await runWorkflow(
      definition((ctx) => allReads(github(ctx, { repo: 'octo-org/quiet-choir' }))),
      { ...setup(), processRunner: runner },
    );
    const output = run.output as unknown as Awaited<ReturnType<typeof allReads>>;
    expect(output.info).toEqual({
      host: null,
      owner: 'octo-org',
      name: 'quiet-choir',
      nameWithOwner: 'octo-org/quiet-choir',
      defaultBranch: 'main',
      isPrivate: false,
      viewer: 'viewer-login',
      viewerPermission: 'ADMIN',
    });
    expect(output.pr).toMatchObject({
      number: 329,
      state: 'MERGED',
      headRefOid: '9fd831de10de270b1f355f7f7e0c56e2c36ca864',
      baseRefName: 'main',
      author: 'human-author',
      authorIsBot: false,
      closingIssues: [{ number: 154, repository: 'octo-org/quiet-choir' }],
      checks: { state: 'success', passed: 3, failed: [], pending: [] },
    });
    expect(output.pr.checks.items[0]).toEqual({
      name: 'Quality and package',
      kind: 'check-run',
      outcome: 'passed',
      state: 'SUCCESS',
      url: 'https://github.com/octo-org/quiet-choir/actions/runs/37078499704/job/111073630715',
      workflowRunId: 37078499704,
    });
    expect(output.list).toEqual([expect.objectContaining({ number: 329, state: 'MERGED' })]);
    expect(output.issue).toMatchObject({
      number: 154,
      author: 'human-author',
      labels: ['enhancement'],
    });
    expect(output.issue).not.toHaveProperty('comments');
    expect(output.comments.comments).toEqual([
      expect.objectContaining({ author: 'human-author', isBot: false, id: 5963269707 }),
    ]);
    // Head and base go to -f variables only when given; the list state is in the query text.
    const list = fakeGh();
    await runWorkflow(
      definition((ctx) => github(ctx, { repo: 'octo-org/quiet-choir' }).pr.list('list')),
      { ...setup('bare-list'), processRunner: list.runner },
    );
    expect(
      list.seen[0]?.argv.some((arg) => arg.startsWith('head=') || arg.startsWith('base=')),
    ).toBe(false);
  });

  it.each([
    [
      { login: 'dependabot', __typename: 'Bot' },
      { author: 'dependabot', authorIsBot: true },
    ],
    [null, { author: 'ghost', authorIsBot: false }],
  ])('maps the pull request author %j', async (author, expected) => {
    const response = json('pr-view.json') as {
      data: { repository: { pullRequest: { author: unknown } } };
    };
    response.data.repository.pullRequest.author = author;
    const { runner } = fakeGh(() => ({ stdout: JSON.stringify(response) }));
    const run = await runWorkflow(
      definition((ctx) =>
        github(ctx, { repo: 'octo-org/quiet-choir' }).pr.view('pr', { number: 329 }),
      ),
      { ...setup(), processRunner: runner },
    );
    expect(run.output).toMatchObject(expected);
  });

  it('passes only timeoutMs, maxOutputBytes and retry through as policy', async () => {
    const { seen, runner } = fakeGh();
    await runWorkflow(
      definition((ctx) =>
        github(ctx, { repo: 'octo-org/quiet-choir' }).repo.info('repo', {
          timeoutMs: 1234,
          maxOutputBytes: 4096,
          retry: { maxAttempts: 2, on: ['process'] },
        }),
      ),
      { ...setup(), processRunner: runner },
    );
    expect(seen[0]?.request).toMatchObject({ timeoutMs: 1234, maxOutputBytes: 4096 });
    const refused = fakeGh();
    const error = await failing(
      (gh) =>
        gh.repo.info('repo', { env: { GH_TOKEN: 'x' } } as unknown as Parameters<
          GithubClient['repo']['info']
        >[1]),
      refused.runner,
      'refused',
    );
    expect(String(error)).toContain('accept only timeoutMs, maxOutputBytes and retry');
    expect(refused.seen).toEqual([]);
  });

  it('rejects an oversized read instead of shrinking it', async () => {
    const { runner } = fakeGh(() => ({ stdout: '[', truncated: true }));
    const error = await failing((gh) => gh.pr.reviewThreads('threads', { number: 1 }), runner);
    expect(error).toBeInstanceOf(ExecError);
    expect((error as ExecError).kind).toBe('output-limit');
  });

  it.each([
    ['pr.view number 0', (gh: GithubClient) => gh.pr.view('x', { number: 0 })],
    [
      'pr.reviewThreads number 1.5',
      (gh: GithubClient) => gh.pr.reviewThreads('x', { number: 1.5 }),
    ],
    ['issue.view number -1', (gh: GithubClient) => gh.issue.view('x', { number: -1 })],
    ['issue.kind number 0', (gh: GithubClient) => gh.issue.kind('x', { number: 0 })],
    ['issue.timeline number 0', (gh: GithubClient) => gh.issue.timeline('x', { number: 0 })],
    [
      'issue.timeline events []',
      (gh: GithubClient) => gh.issue.timeline('x', { number: 1, events: [] }),
    ],
    [
      'issue.timeline events ""',
      (gh: GithubClient) => gh.issue.timeline('x', { number: 1, events: [''] }),
    ],
    [
      'pr.list state',
      (gh: GithubClient) => gh.pr.list('x', { state: 'draft' as unknown as 'open' }),
    ],
    ['pr.list head', (gh: GithubClient) => gh.pr.list('x', { head: '' })],
    ['codeScanning ref', (gh: GithubClient) => gh.codeScanning.alerts('x', { ref: '' })],
    [
      'codeScanning state',
      (gh: GithubClient) =>
        gh.codeScanning.alerts('x', { ref: 'main', state: 'all' as unknown as 'open' }),
    ],
  ])('rejects an invalid %s before running gh', async (_name, call) => {
    const { seen, runner } = fakeGh();
    await failing(call, runner);
    expect(seen).toEqual([]);
  });
});

describe('replay', () => {
  it('replays every completed read, including unavailable code scanning, without running gh', async () => {
    let fail = true;
    const workflow = definition(async (ctx) => {
      const output = await allReads(github(ctx, { repo: 'octo-org/quiet-choir' }));
      if (fail) throw new Error('Injected tail failure');
      return output;
    });
    const first = fakeGh((read) =>
      read === 'codeScanning.alerts'
        ? { code: 1, stdout: fixture('code-scanning-not-enabled.json') }
        : undefined,
    );
    await expect(
      runWorkflow(workflow, { ...setup(), processRunner: first.runner }),
    ).rejects.toThrow('Injected tail failure');
    expect(first.seen).toHaveLength(9);
    fail = false;
    const second = fakeGh();
    const resumed = await runWorkflow(workflow, {
      ...setup(),
      processRunner: second.runner,
      resume: true,
    });
    expect(second.seen).toEqual([]);
    expect((resumed.output as { alerts: unknown }).alerts).toMatchObject({ status: 'unavailable' });
  });
});

describe('pure mappers', () => {
  const run = (
    name: string,
    overrides: Partial<Extract<RawCheckContext, { __typename: 'CheckRun' }>>,
  ) =>
    ({
      __typename: 'CheckRun',
      name,
      status: 'COMPLETED',
      conclusion: 'SUCCESS',
      detailsUrl: null,
      checkSuite: { workflowRun: { databaseId: 7 } },
      ...overrides,
    }) as const;
  const status = (context: string, state: string): RawCheckContext => ({
    __typename: 'StatusContext',
    context,
    state,
    targetUrl: null,
  });

  it.each([
    [[], { state: 'none', passed: 0, failed: [], pending: [] }],
    [
      [run('a', {}), status('s', 'SUCCESS')],
      { state: 'success', passed: 2, failed: [], pending: [] },
    ],
    [
      [run('a', { conclusion: 'NEUTRAL' }), run('b', { conclusion: 'SKIPPED' })],
      { state: 'success', passed: 2, failed: [], pending: [] },
    ],
    [
      [run('a', { conclusion: 'FAILURE' }), status('s', 'ERROR')],
      { state: 'failure', passed: 0, failed: ['a', 's'], pending: [] },
    ],
    [
      [run('a', { status: 'IN_PROGRESS', conclusion: null }), run('b', { conclusion: 'FAILURE' })],
      { state: 'pending', passed: 0, failed: ['b'], pending: ['a'] },
    ],
    [
      [status('p', 'PENDING'), status('e', 'EXPECTED'), run('c', { conclusion: 'CANCELLED' })],
      { state: 'pending', passed: 0, failed: ['c'], pending: ['p', 'e'] },
    ],
    [
      [run('a', { conclusion: 'TIMED_OUT' }), run('b', { conclusion: 'ACTION_REQUIRED' })],
      { state: 'failure', passed: 0, failed: ['a', 'b'], pending: [] },
    ],
  ] as const)('summarizes checks %#', (contexts, expected) => {
    expect(summarizeChecks(contexts as readonly RawCheckContext[])).toMatchObject(expected);
  });

  describe('latest run of each check', () => {
    /** A run of the Actions check `workflow` / `name`, started at second `at` (null: queued). */
    const job = (
      conclusion: string | null,
      at: number | null,
      { name = 'test (26)', workflow = 'CI', event = 'pull_request', id = 7 } = {},
    ): RawCheckContext =>
      run(name, {
        status: conclusion === null ? 'IN_PROGRESS' : 'COMPLETED',
        conclusion,
        startedAt: at === null ? null : `2026-10-20T10:00:${String(at).padStart(2, '0')}Z`,
        checkSuite: { workflowRun: { databaseId: id, event, workflow: { name: workflow } } },
      });
    const push = { event: 'push' };

    it.each<[string, RawCheckContext[], Partial<ReturnType<typeof summarizeChecks>>]>([
      [
        'ignores a cancelled duplicate beside a passing run',
        [job('CANCELLED', 1, { id: 1 }), job('SUCCESS', 2, { id: 2 })],
        { state: 'success', passed: 1, failed: [] },
      ],
      [
        'ignores a cancelled run that started after the one that ran',
        [job('SUCCESS', 1, { id: 1 }), job('CANCELLED', 2, { id: 2 })],
        { state: 'success', passed: 1, failed: [] },
      ],
      [
        'ignores a cancelled push run beside a passing pull request run',
        [job('CANCELLED', 2, push), job('SUCCESS', 1)],
        { state: 'success', passed: 1, failed: [] },
      ],
      [
        'keeps the failure beside a cancelled rerun',
        [job('FAILURE', 1), job('CANCELLED', 2)],
        { state: 'failure', failed: ['test (26)'] },
      ],
      [
        'fails a check whose every run was cancelled',
        [job('CANCELLED', 1), job('CANCELLED', 2)],
        { state: 'failure', passed: 0, failed: ['test (26)'] },
      ],
      [
        'replaces a failed attempt by its passing rerun, in any order',
        [job('SUCCESS', 9), job('FAILURE', 1)],
        { state: 'success', passed: 1, failed: [] },
      ],
      [
        'replaces a passing attempt by its failed rerun',
        [job('SUCCESS', 1), job('FAILURE', 9)],
        { state: 'failure', passed: 0, failed: ['test (26)'] },
      ],
      [
        'replaces a failed run by a newer one of the same event that skipped the job',
        [job('FAILURE', 1), job('SKIPPED', 9)],
        { state: 'success', passed: 1, failed: [] },
      ],
      [
        'waits for a queued rerun, which has no start time',
        [job('FAILURE', 1), job(null, null)],
        { state: 'pending', failed: [], pending: ['test (26)'] },
      ],
      [
        'does not hide a failing push run behind a newer pull request run',
        [job('FAILURE', 1, push), job('SUCCESS', 9)],
        { state: 'failure', passed: 1, failed: ['test (26)'] },
      ],
      [
        'keeps the same job name of two workflows apart',
        [job('FAILURE', 1), job('SUCCESS', 9, { workflow: 'Nightly' })],
        { state: 'failure', passed: 1, failed: ['test (26)'] },
      ],
      [
        'keeps names apart that hold a delimiter',
        [
          job('FAILURE', 1, { workflow: 'CI","a', name: 'b' }),
          job('SUCCESS', 9, { workflow: 'CI', name: 'a","b' }),
        ],
        { state: 'failure', passed: 1, failed: ['b'] },
      ],
      [
        'counts both runs that started at the same time',
        [job('SUCCESS', 1, { id: 1 }), job('FAILURE', 1, { id: 2 })],
        { state: 'failure', passed: 1, failed: ['test (26)'] },
      ],
      [
        'counts every run of a check without a workflow, such as two apps with one check name',
        [
          run('lint', { conclusion: 'FAILURE', checkSuite: { workflowRun: null } }),
          run('lint', { conclusion: 'CANCELLED', checkSuite: null }),
          run('lint', { startedAt: '2026-10-20T10:00:09Z', checkSuite: null }),
        ],
        { state: 'failure', passed: 1, failed: ['lint', 'lint'] },
      ],
      [
        'counts every run whose response names no workflow',
        [run('a', { conclusion: 'CANCELLED' }), run('a', {})],
        { state: 'failure', passed: 1, failed: ['a'] },
      ],
      [
        'takes the newest commit status of a context, apart from a check of the same name',
        [
          { ...status('deploy', 'PENDING'), createdAt: '2026-10-20T10:00:01Z' } as RawCheckContext,
          { ...status('deploy', 'SUCCESS'), createdAt: '2026-10-20T10:00:02Z' } as RawCheckContext,
          job('SUCCESS', 1, { name: 'deploy' }),
        ],
        { state: 'success', passed: 2, pending: [] },
      ],
    ])('%s', (_name, contexts, expected) => {
      expect(summarizeChecks(contexts)).toMatchObject(expected);
    });

    it('lists only the counted runs, in GitHub order', () => {
      const summary = summarizeChecks([
        job('FAILURE', 1, { id: 1 }),
        job('SUCCESS', 3, { name: 'quality', id: 2 }),
        job('SUCCESS', 9, { id: 3 }),
      ]);
      expect(summary.items.map((item) => [item.name, item.workflowRunId])).toEqual([
        ['quality', 2],
        ['test (26)', 3],
      ]);
    });
  });

  it('keeps check states as strings and the workflow run ID only for Actions checks', () => {
    const [actions, other, commit] = summarizeChecks([
      run('a', { status: 'WAITING', conclusion: null }),
      run('b', { checkSuite: { workflowRun: null } }),
      status('s', 'SOMETHING_NEW'),
    ]).items;
    expect(actions).toMatchObject({ outcome: 'pending', state: 'WAITING', workflowRunId: 7 });
    expect(other).toMatchObject({ outcome: 'passed', workflowRunId: null });
    expect(commit).toMatchObject({ kind: 'status', outcome: 'failed', state: 'SOMETHING_NEW' });
  });

  const comment = (author: { login: string; __typename: string } | null, body: string) => ({
    databaseId: 1,
    author,
    body,
    url: 'https://example.test/c',
    createdAt: '2026-10-01T00:00:00Z',
  });
  const thread = (
    comments: ReturnType<typeof comment>[],
    line: number | null = 3,
  ): RawReviewThread => ({
    id: 'T',
    isResolved: false,
    isOutdated: line === null,
    path: 'src/a.ts',
    line,
    originalLine: 9,
    comments: { pageInfo: { hasNextPage: false }, nodes: comments },
  });
  const bot = { login: 'github-advanced-security', __typename: 'Bot' };
  const human = { login: 'human-author', __typename: 'User' };

  it.each([
    [
      'a code-scanning bot thread',
      thread([
        comment(
          bot,
          '## Unused variable\n\n[Show more details](https://github.com/o/r/security/code-scanning/42)',
        ),
        comment(human, 'Fixed.'),
      ]),
      {
        author: 'github-advanced-security',
        isBot: true,
        lastAuthor: 'human-author',
        alert: 42,
        priority: null,
        title: '## Unused variable',
        line: 3,
      },
    ],
    [
      'a prioritized review thread on an outdated line',
      thread(
        [
          comment(
            bot,
            '**<sub><sub>![P1 Badge](https://img.shields.io/badge/P1-orange)</sub></sub>  Guard the **cursor**\n\nDetails',
          ),
        ],
        null,
      ),
      {
        isBot: true,
        lastAuthor: 'github-advanced-security',
        alert: null,
        priority: 'P1',
        title: '[P1] Guard the cursor',
        line: 9,
      },
    ],
    [
      'a deleted author',
      thread([comment(null, 'old'), comment(human, 'reply')]),
      { author: 'ghost', isBot: false, lastAuthor: 'human-author', title: 'old' },
    ],
    [
      'a thread without comments',
      thread([]),
      {
        author: 'ghost',
        isBot: false,
        lastAuthor: null,
        alert: null,
        priority: null,
        title: '',
        url: null,
      },
    ],
  ])('maps %s', (_name, raw, expected) => {
    expect(mapReviewThread(raw)).toMatchObject(expected);
  });
});

// One executor run type-checks and imports a workflow module. measured: 1.4 s alone, 4.3 s in the
// full coverage run (dominated by the loader's type check and tsImport compile).
// Node 24 coverage CI shards, six runs (Oct 2026, #715): 16.9-25.7 s for the read listing.
describe('dry-run', { timeout: 60_000 }, () => {
  it('lists every read in rehearsal commands with schema-valid synthesized values', async () => {
    await writeFile(join(cwd, 'package.json'), '{"type":"module"}');
    await symlink(join(repository, 'node_modules'), join(cwd, 'node_modules'));
    const file = join(cwd, 'reads.workflow.ts');
    await writeFile(
      file,
      `import { defineWorkflow, z } from ${JSON.stringify(join(repository, 'src/index.js'))};
import { github } from ${JSON.stringify(join(repository, 'src/integrations/github.js'))};
export default defineWorkflow({
  name: 'github-reads', version: '1', input: z.object({ repo: z.string() }), output: z.unknown(),
  async run(ctx, input) {
    const gh = github(ctx, { repo: input.repo });
    const info = await gh.repo.info('repo');
    const pr = await gh.pr.view('pr', { number: 1 });
    const list = await gh.pr.list('list', { base: pr.headRefName });
    const threads = await gh.pr.reviewThreads('threads', { number: pr.number });
    const issue = await gh.issue.view('issue', { number: pr.closingIssues[0]?.number ?? 1 });
    const comments = await gh.issue.view('comments', { number: issue.number, comments: true });
    const kind = await gh.issue.kind('kind', { number: 41 });
    const timeline = await gh.issue.timeline('timeline', { number: 41 });
    const alerts = await gh.codeScanning.alerts('alerts', { ref: 'refs/pull/1/merge' });
    await ctx.step('refined', { input: null, schema: z.object({ n: z.number() }).refine(() => true), run: () => ({ n: 1 }) });
    return { info, pr, list, threads, issue, comments, kind, timeline, alerts };
  },
});
`,
    );
    const analysis = analyzeTypecheckEntrypoint(file, cwd);
    if (!analysis.ok) throw new Error('invalid workflow fixture');
    const spawned: unknown[] = [];
    const result = await new WorkflowExecutor({
      logger: new ThresholdLogger('silent', () => undefined),
      processRunner: {
        run: (request) => {
          spawned.push(request.command);
          return Promise.reject(new Error('A dry run reached the process runner.'));
        },
      },
    }).execute({
      kind: 'workflow.execute',
      typecheck: analysis.plan,
      runId: 'dry',
      stateDir: join(cwd, 'state'),
      cwd,
      input: { repo: 'enterprise.test/octo-org/quiet-choir' },
      resume: false,
      harness: { kind: 'cli', config: {} },
      dryRun: true,
    });
    if (result.kind !== 'workflow.run.result' || !result.rehearsal)
      throw new Error(JSON.stringify(result));
    expect(spawned).toEqual([]);
    expect(result.run.status).toBe('completed');
    // The built-in reads add no refinement warning; the authored step still adds its one line.
    expect(
      result.rehearsal.warnings.filter((line) => line.includes('custom Zod refinements')),
    ).toEqual([expect.stringMatching(/^Step refined: custom Zod refinements/u)]);
    expect(
      result.rehearsal.commands.map((command) => [command.stepId, command.outputSource]),
    ).toEqual(
      [...['repo', 'pr', 'list', 'threads', 'issue', 'comments', 'kind', 'timeline', 'alerts']].map(
        (id) => [id, 'synthesized'],
      ),
    );
    for (const command of result.rehearsal.commands)
      expect((command.command as readonly string[]).slice(0, 4)).toEqual([
        'gh',
        'api',
        '--hostname',
        'enterprise.test',
      ]);
    const output = result.run.output as {
      pr: { number: number; checks: { state: string } };
      threads: unknown[];
      kind: unknown;
      timeline: unknown[];
      alerts: { status: string; alerts: unknown[] };
    };
    // Synthesis passed the real schemas, completeness checks included, and the mappers.
    expect(output.pr.number).toBe(1);
    // A synthesized check run's status is never COMPLETED, so it counts as pending.
    expect(output.pr.checks.state).toBe('pending');
    expect(output.threads).toHaveLength(1);
    // The number that was asked for, although the synthesized response holds another one.
    expect(output.kind).toMatchObject({ kind: 'issue', number: 41 });
    expect(output.timeline).toHaveLength(1);
    expect(output.alerts).toMatchObject({ status: 'ok', alerts: [expect.any(Object)] });
  });
});
