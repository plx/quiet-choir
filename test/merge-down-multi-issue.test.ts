// A pull request that closes several issues (#736): merge-down reviews it against all of them, so
// the Situation fragment names the others and points at issue.md, and a one-issue PR reads as before.
// Land confirms that each of the others closed, and closes any that GitHub left open.
import { describe, expect, it, vi } from 'vitest';
import { github, type GithubClient } from '../src/integrations/github.js';
import { runWorkflow, type WorkflowContext } from '../src/index.js';
import { definition, REPO, useGithubFake } from './github-fake.js';

// The package imports `quiet-choir`, which resolves to dist/, and npm run check lints and tests
// before it builds. So the import maps to src/ here, and the modules load by a computed specifier
// the root typecheck does not follow; the package's own typecheck covers them.
vi.mock('quiet-choir', () => import('../src/index.js'));
vi.mock('quiet-choir/github', () => import('../src/integrations/github.js'));
const load = async <T>(name: string): Promise<T> => {
  const url = new URL(`../packages/merge-down.quiet-choir/${name}.ts`, import.meta.url);
  return (await import(url.href)) as T;
};
interface Link {
  body: string;
  headRefName: string;
  closingIssues: { number: number; repository: string }[];
}
const { closedOnMerge, linkedIssue } = await load<{
  closedOnMerge: (pr: Link, repo: string) => readonly number[];
  linkedIssue: (pr: Link, repo: string) => unknown;
}>('lib/policy');
const { prompts } = await load<{
  prompts: Record<string, (params: Record<string, unknown>) => { text: string }>;
}>('prompts');
const { confirmClosed } = await load<{
  confirmClosed: (
    ctx: WorkflowContext,
    gh: GithubClient,
    input: { repo: string; issues: readonly number[]; comment: string },
    wait: { every: number; timeoutMs: number },
  ) => Promise<unknown>;
}>('lib/land');

const situation = {
  repo: 'acme/widgets',
  pr: 27,
  title: 'Audit',
  url: 'https://github.com/acme/widgets/pull/27',
  issue: { number: 20, title: 'Audit' },
  base: 'main',
  worktree: '/w',
  branch: 'b',
  dir: '/d',
  upstreamDelta: false,
  toolchain: null,
};
const review = (alsoCloses: { number: number; title: string }[]) =>
  prompts['ReviewChange']?.({
    situation: { ...situation, alsoCloses },
    rebase: { status: 'clean', upstreamDelta: '', resolutions: '[]', concerns: '[]' },
    standingNotes: [],
    laterInStack: 0,
    parentEpic: 4,
    unresolvedThreads: 0,
  }).text ?? '';

describe('several closed issues', () => {
  it('lists every other closing reference of this repository after the primary one', () => {
    const link = linkedIssue(
      {
        body: 'Fixes #20. Closes #10, closes #11 and fixes other/repo#3.',
        headRefName: 'x',
        closingIssues: [],
      },
      'acme/widgets',
    );
    expect(link).toMatchObject({ number: 20, closes: true, alsoCloses: [10, 11, 'other/repo#3'] });
  });

  it('counts only what a merge closes in this repository', () => {
    const link = (body: string, ...numbers: number[]): Link => ({
      body,
      headRefName: 'feature/20-audit',
      closingIssues: numbers.map((number) => ({ number, repository: 'acme/widgets' })),
    });
    expect(closedOnMerge(link('Closes #11 and closes other/repo#3.', 20), 'acme/widgets')).toEqual([
      20, 11,
    ]);
    // A reference or a branch name links the primary issue without closing it.
    expect(closedOnMerge(link('Refs #20. Closes #11.'), 'acme/widgets')).toEqual([11]);
    expect(closedOnMerge(link('Refs #20.'), 'acme/widgets')).toEqual([]);
    expect(closedOnMerge(link('Nothing linked.'), 'acme/widgets')).toEqual([]);
  });

  it('names the other issues in the Situation and asks for a review against all of them', () => {
    const text = review([
      { number: 10, title: 'Raw providing' },
      { number: 11, title: 'Handle names' },
    ]);
    expect(text).toContain(
      'which implements issue #20\n"Audit" and also closes #10 "Raw providing", #11 "Handle names" (judge it against every one of them: issue.md holds them all).',
    );
  });

  it('asks one disposition for all of them, since the merge closes each', () => {
    expect(review([{ number: 10, title: 'Raw providing' }])).toContain(
      'say\n   keep-open when any of them is left unfinished, and name it in what remains.\n4. escalate:',
    );
  });

  it('reads as before for a one-issue PR', () => {
    expect(review([])).toContain('which implements issue #20\n"Audit". The PR is checked');
    expect(review([])).toContain('none when there is no linked\n   issue.\n4. escalate:');
  });
});

describe('confirmClosed', () => {
  const { fake, setup } = useGithubFake('choir-merge-down-closes-');
  const issue = (number: number, state: 'open' | 'closed') => ({
    [String(number)]: { number, node_id: `I_${String(number)}`, title: 'T', body: '', state },
  });

  it('leaves an issue GitHub closed alone and closes, with the comment, one it did not', async () => {
    const { runner, state } = await fake<{
      issues: Record<string, { state: string; state_reason?: string }>;
      comments: Record<string, { body: string }[]>;
    }>({ issues: { ...issue(10, 'closed'), ...issue(11, 'open') } });
    const run = await runWorkflow(
      definition((ctx) =>
        confirmClosed(
          ctx,
          github(ctx, { repo: REPO }),
          { repo: REPO, issues: [10, 11], comment: 'Merged in #27.' },
          { every: 20, timeoutMs: 100 },
        ),
      ),
      { ...setup('closes'), processRunner: runner },
    );
    expect(run.output).toEqual([
      { number: 10, state: 'CLOSED', closedManually: false },
      { number: 11, state: 'CLOSED', closedManually: true },
    ]);
    const after = await state();
    expect(after.issues['11']).toMatchObject({ state: 'closed', state_reason: 'completed' });
    expect(after.comments['10']).toBeUndefined();
    expect(after.comments['11']?.map((c) => c.body)).toEqual([
      expect.stringContaining('Merged in #27.'),
    ]);
  });
});
