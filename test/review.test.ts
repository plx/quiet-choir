// The review call of a harness with a reviewer of its own (ADR 0072, #670): what the runtime checks
// before anything is spent, what it saves, and what the two adapters make of a real reply.
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, vi } from 'vitest';
import {
  CliHarness,
  defineHarness,
  defineRoster,
  defineWorkflow,
  FixtureHarness,
  NodeProcessRunner,
  readRun,
  z,
  type Harness,
  type HarnessRequest,
  type RunOptions,
  type WorkflowContext,
} from '../src/index.js';
import { RehearsalHarness } from '../src/workflow/loader/rehearsal.js';
import type { ReviewAnswer } from '../src/workflow/runtime/review-model.js';
import { WorktreeGit } from '../src/worktrees/git.js';
import * as std from '../src/std/index.js';
import { testInvocation } from './harness-invocation.js';
import { cappedHang } from './setup/hang.js';
import { it, type RunScope } from './setup/state-dir.js';

// Every test drives real Git processes. measured: at most 1.7 s per case at a load average of 29 on
// 4 cores, and 4.6 s for the one that waits for a deadline of 4 s.
vi.setConfig({ testTimeout: 15_000 });

const runner = new NodeProcessRunner();
const git = new WorktreeGit(runner);
const bin = join(dirname(fileURLToPath(import.meta.url)), 'bin');
const fakeCodex = join(bin, 'fake-codex.mjs');
const fakeClaude = join(bin, 'fake-claude.mjs');

let directory: string, repo: string, base: string, head: string;
const command = (...args: string[]) => git.text(repo, args, testInvocation());
const commit = async (message: string) => {
  await command('add', '--all');
  await command('commit', '-qm', message);
  return command('rev-parse', 'HEAD');
};

it.beforeEach(async ({ cwd }) => {
  directory = cwd;
  repo = join(directory, 'repo');
  await mkdir(repo);
  await command('init', '-q', '-b', 'main');
  await command('config', 'user.name', 'test');
  await command('config', 'user.email', 'test@localhost');
  await writeFile(join(repo, 'math.ts'), 'export const add = (a, b) => a + b;\n');
  base = await commit('Add add');
  await command('checkout', '-q', '-b', 'feature');
  await writeFile(join(repo, 'math.ts'), 'export const add = (a, b) => a - b;\n');
  head = await commit('Change add');
});

const clean: ReviewAnswer = {
  verdict: 'pass',
  verdictFrom: 'harness',
  summary: 'Fine.',
  findings: [],
  complete: true,
};
/** Answers every call with `answer` and keeps the requests. */
function reviewer(answer: unknown = clean, usage: Record<string, number> = { inputTokens: 5 }) {
  const requests: HarnessRequest[] = [];
  const harness: Harness = {
    kind: 'fake',
    invoke: (request) => {
      requests.push(request);
      return Promise.resolve({ text: JSON.stringify(answer), sessionId: 'thread', usage });
    },
  };
  return { harness, requests };
}
const options = (harness: Harness, extra: Partial<RunOptions> = {}): RunOptions => ({
  input: null,
  runId: 'review',
  cwd: repo,
  stateDir: join(directory, 'state'),
  processRunner: runner,
  worktrees: { root: join(directory, 'caches') },
  harness,
  ...extra,
});
const workflow = (body: (ctx: WorkflowContext) => Promise<unknown>) =>
  defineWorkflow({ name: 'review', version: '1', input: z.null(), output: z.unknown(), run: body });
const saved = async (id = 'r') => {
  const { steps } = await readRun({ stateDir: join(directory, 'state'), runId: 'review' });
  return steps[id];
};

describe('the commits of a review', () => {
  it('resolves target.base to the merge base and HEAD, and hands both to the adapter', async ({
    runs,
  }) => {
    await command('checkout', '-q', 'main');
    await writeFile(join(repo, 'other.ts'), 'main moved on\n');
    await commit('Unrelated');
    await command('checkout', '-q', 'feature');
    const { harness, requests } = reviewer();
    const { output } = await runs.run(
      workflow((ctx) =>
        ctx.codex.review('r', { target: { base: 'main' }, focus: 'Check add.', model: 'm' }),
      ),
      options(harness),
    );
    expect(output).toMatchObject({
      output: { ...clean, reviewed: { from: base, to: head } },
      sessionId: 'thread',
      usage: { inputTokens: 5 },
      diagnostics: { review: { base: 'main', from: base, to: head } },
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      harness: 'codex',
      cwd: repo,
      options: { prompt: 'Check add.', model: 'm' },
      review: { target: 'base', from: base, to: head, focus: 'Check add.', root: repo },
    });
    expect(requests[0]?.outputSchema).toMatchObject({
      required: expect.arrayContaining(['verdict']) as unknown,
    });
    expect((await saved())?.request).toMatchObject({ model: 'm', promptPreview: 'Check add.' });
  });

  it('reviews one commit against its parent, and warns when the checkout is elsewhere', async ({
    runs,
  }) => {
    await writeFile(join(repo, 'math.ts'), 'later\n');
    const later = await commit('Later');
    const { harness, requests } = reviewer();
    await runs.run(
      workflow(async (ctx) => {
        await ctx.codex.review('there', { target: { commit: 'HEAD' } });
        return ctx.codex.review('r', { target: { commit: head } });
      }),
      options(harness),
    );
    expect(requests.map(({ review }) => review)).toEqual([
      { target: 'commit', from: head, to: later, focus: null, root: repo },
      { target: 'commit', from: base, to: head, focus: null, root: repo },
    ]);
    expect((await saved('there'))?.warnings).toBeUndefined();
    expect((await saved())?.warnings).toEqual([
      expect.stringContaining(`covers ${head}, but the checkout is at ${later}`),
    ]);
  });

  it('reviews the head of the call worktree, whatever the source checkout holds', async ({
    runs,
  }) => {
    await command('checkout', '-q', 'main');
    await writeFile(join(repo, 'math.ts'), 'uncommitted\n');
    const { harness, requests } = reviewer();
    const { output } = await runs.run(
      workflow((ctx) =>
        ctx.codex.review('r', {
          target: { base: 'main' },
          worktree: { base: head, access: 'read' },
        }),
      ),
      options(harness),
    );
    expect(output).toMatchObject({
      output: { reviewed: { from: base, to: head } },
      worktree: { base: head, commit: null, files: [] },
    });
    // The paths of a finding are inside the checkout, so the adapter needs its root.
    expect(requests[0]?.review?.root).toBe(requests[0]?.cwd);
    expect(requests[0]?.cwd).not.toBe(repo);
  });

  it.for<
    [string, () => Promise<unknown>, Parameters<WorkflowContext['codex']['review']>[1], string]
  >([
    [
      'an unknown base',
      () => Promise.resolve(),
      { target: { base: 'nosuch' } },
      'cannot resolve target.base nosuch to a commit',
    ],
    [
      'an unknown commit',
      () => Promise.resolve(),
      { target: { commit: 'deadbeef' } },
      'cannot resolve target.commit deadbeef to a commit',
    ],
    [
      'an empty range',
      () => Promise.resolve(),
      { target: { base: 'feature' } },
      'has nothing to look at',
    ],
    [
      'commits that undo each other',
      async () => {
        await writeFile(join(repo, 'math.ts'), 'export const add = (a, b) => a + b;\n');
        await commit('Undo');
      },
      { target: { base: 'main' } },
      'has nothing to look at',
    ],
    [
      'a changed tracked file',
      () => writeFile(join(repo, 'math.ts'), 'uncommitted\n'),
      { target: { base: 'main' } },
      'the checkout has changed tracked files:  M math.ts. Commit them first, or pass a worktree.',
    ],
    [
      'the first commit',
      () => Promise.resolve(),
      { target: { commit: 'main' } },
      'compares it with its parent',
    ],
    [
      'a merge commit',
      async () => {
        await command('checkout', '-q', 'main');
        await writeFile(join(repo, 'other.ts'), 'main moved on\n');
        await commit('Unrelated');
        await command('merge', '-q', '--no-edit', 'feature');
      },
      { target: { commit: 'HEAD' } },
      'cannot show what the merge',
    ],
    [
      'a checkout whose state Git cannot read',
      async () => {
        await writeFile(join(repo, 'math.ts'), 'uncommitted\n');
        await command('config', 'status.showUntrackedFiles', 'bogus');
      },
      { target: { base: 'main' } },
      'could not read the repository because Git failed: Git status failed: ',
    ],
    [
      'commits whose files Git cannot read',
      async () => {
        const tree = await command('rev-parse', 'main^{tree}');
        await rm(join(repo, '.git', 'objects', tree.slice(0, 2), tree.slice(2)));
      },
      { target: { commit: 'feature' } },
      'could not read the repository because Git failed: Git rev-parse failed: ',
    ],
    [
      'no common ancestor',
      async () => {
        await command('checkout', '-q', '--orphan', 'other');
        await commit('Orphan');
      },
      { target: { base: 'main' } },
      'no common ancestor',
    ],
  ])(
    'refuses %s before anything is spent, also with onError: return',
    async ([, prepare, call, message], { runs }) => {
      await prepare();
      const { harness, requests } = reviewer();
      await expect(
        runs.run(
          workflow((ctx) => ctx.codex.review('r', { ...call, onError: 'return' })),
          options(harness),
        ),
      ).rejects.toThrow(message);
      expect(requests).toEqual([]);
      const step = await saved();
      expect(step?.status).toBe('failed');
      expect(step?.attemptHistory).toMatchObject([{ errorKind: 'configuration', usage: null }]);
    },
  );

  it('reviews a merge against its first parent as the error says', async ({ runs }) => {
    await command('checkout', '-q', 'main');
    await writeFile(join(repo, 'other.ts'), 'main moved on\n');
    const parent = await commit('Unrelated');
    await command('merge', '-q', '--no-edit', 'feature');
    const merge = await command('rev-parse', 'HEAD');
    await command('checkout', '-q', 'feature');
    const { harness, requests } = reviewer();
    await runs.run(
      workflow((ctx) =>
        ctx.codex.review('r', { target: { base: parent }, worktree: { base: merge } }),
      ),
      options(harness),
    );
    expect(requests[0]?.review).toMatchObject({ target: 'base', from: parent, to: merge });
  });

  it('allows untracked files, which no reviewer looks at', async ({ runs }) => {
    await writeFile(join(repo, 'notes.txt'), 'untracked\n');
    const { harness } = reviewer();
    const { output } = await runs.run(
      workflow((ctx) => ctx.codex.review('r', { target: { base: 'main' } })),
      options(harness),
    );
    expect(output).toMatchObject({ output: { verdict: 'pass' } });
  });

  it('needs a process runner and a Git working tree', async ({ runs, cwd }) => {
    const { harness } = reviewer();
    const without = options(harness);
    Reflect.deleteProperty(without, 'processRunner');
    const review = workflow((ctx) => ctx.codex.review('r', { target: { base: 'main' } }));
    await expect(runs.run(review, without)).rejects.toThrow('requires RunOptions.processRunner');
    const outside = join(cwd, 'outside');
    await mkdir(outside);
    await expect(
      runs.run(review, options(harness, { cwd: outside, runId: 'outside' })),
    ).rejects.toThrow('needs a Git working tree');
  });
});

describe('what a review saves', () => {
  it('replays on a resume after HEAD has moved, and refuses another target', async ({ runs }) => {
    const { harness, requests } = reviewer();
    let fail = true;
    let target = 'main';
    const review = workflow(async (ctx) => {
      const { output } = await ctx.codex.review('r', { target: { base: target } });
      if (fail) throw new Error('stop here');
      return output;
    });
    await expect(runs.run(review, options(harness))).rejects.toThrow('stop here');
    await writeFile(join(repo, 'math.ts'), 'later\n');
    await commit('Later');
    fail = false;
    const { output } = await runs.run(review, options(harness, { resume: true }));
    expect(output).toMatchObject({ reviewed: { from: base, to: head } });
    expect(requests).toHaveLength(1);
    target = 'main~0';
    await expect(
      runs.run(
        workflow(async (ctx) => {
          await ctx.codex.review('r', { target: { base: target } });
          return ctx.codex.review('second', { target: { base: target } });
        }),
        options(harness, { resume: true, acceptCodeChange: true }),
      ),
    ).rejects.toThrow(/review/u);
  });

  it('keeps focus, target and an ordinary call apart in the step identity', async ({ runs }) => {
    const { harness } = reviewer();
    await runs.run(
      workflow(async (ctx) => {
        await ctx.codex.review('a', { target: { base: 'main' } });
        await ctx.codex.review('b', { target: { base: 'main' }, focus: ' ' });
        await ctx.codex.review('c', { target: { base: 'main' }, focus: 'Look here.' });
        await ctx.codex.review('d', { target: { commit: 'feature' } });
        return ctx.codex.text('e', { prompt: '' });
      }),
      options(harness),
    );
    const identity = async (id: string) => (await saved(id))?.identity;
    expect(await identity('b')).toEqual(await identity('a'));
    expect((await identity('c'))?.['prompt']).not.toBe((await identity('a'))?.['prompt']);
    expect((await identity('c'))?.['review']).toBe((await identity('a'))?.['review']);
    expect((await identity('d'))?.['review']).not.toBe((await identity('a'))?.['review']);
    expect(await identity('e')).not.toHaveProperty('review');
  });

  it('saves a count of zero tokens as unknown', async ({ runs }) => {
    const { harness } = reviewer(clean, { inputTokens: 0, outputTokens: 0 });
    const { output } = await runs.run(
      workflow(async (ctx) => {
        const { usage } = await ctx.codex.review('r', { target: { base: 'main' } });
        const { usage: text } = await ctx.codex.text('t', { prompt: 'x' });
        return { usage, text };
      }),
      options(harness),
    );
    expect(output).toMatchObject({
      usage: { inputTokens: null, outputTokens: null, completeness: 'unavailable' },
      // Only a review is known to report zeros that mean nothing.
      text: { inputTokens: 0, outputTokens: 0, completeness: 'reported' },
    });
  });

  it('fails with kind schema when the adapter answers with no review', async ({ runs }) => {
    const { harness, requests } = reviewer({ verdict: 'pass' });
    const { output } = await runs.run(
      workflow((ctx) =>
        ctx.codex.review('r', {
          target: { base: 'main' },
          onError: 'return',
          retry: { maxAttempts: 2, delayMs: 1, on: ['schema'] },
        }),
      ),
      options(harness),
    );
    expect(output).toMatchObject({ ok: false, error: { kind: 'schema', attempts: 2 } });
    expect(requests).toHaveLength(2);
  });
});

describe('who can review', () => {
  it('runs as a roster entry and as a bound agent, with their limits', async ({ runs }) => {
    const { harness, requests } = reviewer();
    const roster = defineRoster({
      Native: { ...std.roles.CodexNativeReviewer, model: 'm' },
    });
    await runs.run(
      defineWorkflow({
        name: 'review',
        version: '1',
        input: z.null(),
        output: z.unknown(),
        roster,
        async run(ctx) {
          await ctx.within('a').roster.Native.review('r', { target: { base: 'main' } });
          const bound = ctx.codex.bind({ model: 'n', effort: 'low', timeoutMs: 1000 });
          return ctx.scope('b', () =>
            bound.review('r', { target: { base: 'main' }, timeoutMs: 2 }),
          );
        },
      }),
      options(harness),
    );
    expect(requests.map(({ options }) => options)).toMatchObject([
      { model: 'm', effort: 'high', sandbox: 'read-only', timeoutMs: 3_600_000 },
      { model: 'n', effort: 'low', timeoutMs: 2 },
    ]);
    expect((await saved('a/r'))?.request).toMatchObject({ profile: 'Native' });
  });

  it('refuses a harness without a reviewer and names what to use instead', async ({ runs }) => {
    const { harness, requests } = reviewer();
    const echo = defineHarness({
      name: 'echo',
      revision: 1,
      options: z.object({ prompt: z.string() }),
      capabilities: { structuredOutput: 'native', review: 'none' },
      access: () => 'read',
    });
    const untyped = (ctx: WorkflowContext) =>
      ctx.agent('echo' as 'claude').review('r', { target: { base: 'main' }, onError: 'return' });
    await expect(
      runs.run(
        defineWorkflow({
          name: 'review',
          version: '1',
          input: z.null(),
          output: z.unknown(),
          harnesses: [echo],
          run: (ctx) => untyped(ctx),
        }),
        options(harness),
      ),
    ).rejects.toThrow(
      'harness echo has no code review of its own. Ask an agent with a prompt instead, for example with the role std.roles.Reviewer.',
    );
    expect(requests).toEqual([]);
  });

  it.for<[string, object, string]>([
    ['a prompt', { prompt: 'x' }, 'takes no prompt'],
    ['no target', { target: undefined }, 'target: expected { base } or { commit }'],
    ['two targets', { target: { base: 'a', commit: 'b' } }, 'target: expected { base }'],
    ['a focus that is no text', { focus: 1 }, 'focus must be text or a Prompt'],
    ['inherited configuration', { isolation: 'inherit' }, "no isolation 'inherit'"],
    ['images', { images: ['a.png'] }, 'takes no images'],
    ['its own instructions', { config: { developer_instructions: 'x' } }, 'pass the text as focus'],
    ['a second model', { config: { review_model: 'x' } }, 'set model'],
  ])('refuses %s', async ([, extra, message], { runs }) => {
    const { harness, requests } = reviewer();
    const call = { target: { base: 'main' }, onError: 'return', ...extra };
    await expect(
      runs.run(
        workflow((ctx) => ctx.codex.review('r', call as never)),
        options(harness),
      ),
    ).rejects.toThrow(message);
    expect(requests).toEqual([]);
  });

  const { Reviewer, NativeReviewer } = std.roles;
  it.for<[string, object, string]>([
    ['a persona', Reviewer, 'takes no appendSystemPrompt, because its reviewer has instructions'],
    ['a system prompt', { systemPrompt: 'x' }, 'takes no systemPrompt'],
    ['an agent', { agent: 'x' }, 'takes no agent'],
    ['agents', { agents: { x: { description: 'x', prompt: 'x' } } }, 'takes no agents'],
    // In this mode Claude Code lets a shell command change files.
    ['a mode that edits', { permissionMode: 'acceptEdits' }, 'runs in permission mode dontAsk'],
    ['a plan', { permissionMode: 'plan' }, 'permission mode dontAsk'],
    ['no shell', { disallowedTools: ['Edit', 'Bash'] }, 'take Bash out of disallowedTools'],
    ['no shell at all', { disallowedTools: ['Bash(*)'] }, 'take Bash(*) out of disallowedTools'],
    ['no skill', { disallowedTools: ['Skill(code-review)'] }, 'take Skill(code-review) out of'],
    ['a role that fails on a refusal', { onPermissionDenied: 'fail' }, "onPermissionDenied 'fail'"],
  ])('refuses a Claude role with %s', async ([, extra, message], { runs }) => {
    const { harness, requests } = reviewer();
    const roster = defineRoster({ Native: { ...NativeReviewer, ...extra } });
    await expect(
      runs.run(
        defineWorkflow({
          name: 'review',
          version: '1',
          input: z.null(),
          output: z.unknown(),
          roster,
          run: (ctx) =>
            ctx.roster.Native.review('r', { target: { base: 'main' }, onError: 'return' }),
        }),
        options(harness),
      ),
    ).rejects.toThrow(message);
    expect(requests).toEqual([]);
  });

  it('needs a grant only for a Claude role that loads the configuration of the repository', async ({
    runs,
  }) => {
    const { harness, requests } = reviewer();
    const start = (runId: string, extra: object, grants: string[] = []) =>
      runs.run(
        defineWorkflow({
          name: 'review',
          version: '1',
          input: z.null(),
          output: z.unknown(),
          requireGrants: true,
          roster: defineRoster({
            Native: { ...NativeReviewer, disallowedTools: ['Bash(git push:*)'], ...extra },
          }),
          run: (ctx) => ctx.roster.Native.review('r', { target: { base: 'main' } }),
        }),
        options(harness, { runId, grants }),
      );
    await start('read', {});
    await expect(start('inherit', { isolation: 'inherit' })).rejects.toThrow(
      /Native requires exec access/u,
    );
    expect(requests).toHaveLength(1);
    await start('granted', { isolation: 'inherit' }, ['Native']);
    expect(requests[1]).toMatchObject({ harness: 'claude', options: { isolation: 'inherit' } });
  });
});

describe('fixtures and dry runs', () => {
  const review = workflow(async (ctx) => {
    const { output } = await ctx.codex.review('r', {
      target: { base: 'main' },
      worktree: { base: 'feature', access: 'read' },
    });
    return output;
  });

  it('answers a step from a fixture that is a review, saved ones included', async ({ runs }) => {
    const answer = { ...clean, reviewed: { from: '0'.repeat(40), to: '0'.repeat(40) } };
    const { output } = await runs.run(
      review,
      options(new FixtureHarness({ version: 1, calls: [{ step: 'r', output: answer as never }] })),
    );
    expect(output).toEqual({ ...clean, reviewed: { from: base, to: head } });
  });

  it('uses placeholder commits in a dry run outside a repository, and warns', async ({
    runs,
    cwd,
  }) => {
    const outside = join(cwd, 'outside');
    await mkdir(outside);
    const { output, steps } = await runs.run(
      workflow((ctx) => ctx.codex.review('r', { target: { base: 'main' } })),
      options(new RehearsalHarness({ kind: 'cli', config: {} } as never), {
        cwd: outside,
        rehearsal: {},
      }),
    );
    expect(output).toMatchObject({ output: { reviewed: { from: '0'.repeat(40) } } });
    expect(steps['r']?.warnings).toEqual([expect.stringContaining('in no Git working tree')]);
  });

  /** The output, the calls and the warnings of step `r` in a dry run without a fixture. */
  const rehearse = async (
    { runs }: { runs: Pick<RunScope, 'run'> },
    body: typeof review,
    extra: Partial<RunOptions> = {},
  ) => {
    const harness = new RehearsalHarness({ kind: 'cli', config: {} } as never);
    const run = await runs.run(body, options(harness, { rehearsal: {}, ...extra }));
    const { calls, warnings: reported } = harness.report(run);
    const warnings = run.steps['r']?.warnings ?? [];
    // Whoever reads the report of the dry run sees them too.
    expect(reported).toEqual(expect.arrayContaining(warnings.map((text) => `Step r: ${text}`)));
    return { output: run.output, calls, warnings };
  };

  it('passes in a dry run without a fixture, and still refuses an unknown name', async ({
    runs,
  }) => {
    const { output, calls, warnings } = await rehearse({ runs }, review);
    expect(output).toMatchObject({
      verdict: 'pass',
      findings: [],
      reviewed: { from: base, to: head },
    });
    expect(warnings).toEqual([]);
    expect(calls).toMatchObject([{ outputSource: 'synthesized', plan: { stdin: '' } }]);
    expect(calls[0]?.plan?.argv.slice(-3)).toEqual(['review', '--base', base]);
    await expect(
      rehearse(
        { runs },
        workflow((ctx) => ctx.codex.review('r', { target: { base: 'nosuch' } })),
        { runId: 'typo' },
      ),
    ).rejects.toThrow('cannot resolve target.base nosuch');
  });

  // An agent commits its work, then Codex reviews it. A dry run makes no commit.
  const goesOn = 'The dry run goes on, because it does not do the work of earlier steps';
  it('goes on in a dry run of a workflow that commits in the checkout and reviews that', async ({
    runs,
  }) => {
    await command('checkout', '-q', 'main');
    await writeFile(join(repo, 'math.ts'), 'uncommitted\n');
    const { output, warnings } = await rehearse(
      { runs },
      workflow(async (ctx) => {
        await ctx.exec('start', ['git', 'checkout', '-b', 'work']);
        await ctx.claude.text('implement', { prompt: 'Commit a fix.' });
        return ctx.codex.review('r', { target: { base: 'main' } });
      }),
    );
    expect(output).toMatchObject({
      output: { verdict: 'pass', reviewed: { from: base, to: base } },
    });
    expect(warnings).toEqual([
      expect.stringMatching(
        new RegExp(`has changed tracked files: {2}M math\\.ts.*${goesOn}`, 'u'),
      ),
      expect.stringMatching(new RegExp(`has nothing to look at.*${goesOn}`, 'u')),
    ]);
  });

  it('goes on in a dry run of a clone that lacks an old tree, which only a real run fetches', async ({
    runs,
  }) => {
    const tree = await command('rev-parse', 'main^{tree}');
    await rm(join(repo, '.git', 'objects', tree.slice(0, 2), tree.slice(2)));
    const { output, warnings } = await rehearse(
      { runs },
      workflow((ctx) => ctx.codex.review('r', { target: { base: 'main' } })),
    );
    expect(output).toMatchObject({ output: { reviewed: { from: base, to: head } } });
    expect(warnings).toEqual([]);
  });

  it('goes on in a dry run of a workflow that commits in a worktree and reviews that', async ({
    runs,
  }) => {
    const { output, warnings } = await rehearse(
      { runs },
      workflow(async (ctx) => {
        const tree = await ctx.worktree('tree', { base: 'main' });
        await ctx.claude.text('implement', { prompt: 'Commit a fix.', worktree: tree });
        return ctx.codex.review('r', { target: { base: 'main' }, worktree: tree });
      }),
    );
    expect(output).toMatchObject({ output: { reviewed: { from: base, to: base } } });
    expect(warnings).toContainEqual(expect.stringContaining('has nothing to look at'));
  });

  it.for<[string, string]>([
    ['main', 'compares it with its parent'],
    ['merge', 'cannot show what the merge'],
  ])(
    'goes on in a dry run with target.commit HEAD at %s, which a later commit moves',
    async ([at, message], { runs }) => {
      await command('checkout', '-q', '-b', 'merge', 'main');
      await command('merge', '-q', '--no-ff', '--no-edit', 'feature');
      await command('checkout', '-q', at);
      const { warnings } = await rehearse(
        { runs },
        workflow((ctx) => ctx.codex.review('r', { target: { commit: 'HEAD' } })),
      );
      expect(warnings).toEqual([expect.stringContaining(message)]);
      expect(warnings[0]).toContain(goesOn);
    },
  );
});

describe('the Codex adapter', () => {
  /** Run one review through the fake Codex, which replays a capture and its session files. */
  async function codexReview(
    runs: Pick<RunScope, 'run'>,
    scenario: string,
    call: object = {},
    binary = fakeCodex,
  ) {
    await chmod(fakeCodex, 0o755);
    const home = join(directory, 'codex-home');
    await mkdir(home, { recursive: true });
    await writeFile(join(home, 'auth.json'), '{"OPENAI_API_KEY":"fake"}');
    await writeFile(join(home, 'AGENTS.md'), 'USER RULE\n');
    const log = join(directory, 'log.jsonl');
    vi.stubEnv('QUIET_CHOIR_FAKE_SCENARIO', scenario);
    vi.stubEnv('QUIET_CHOIR_FAKE_LOG', log);
    vi.stubEnv('CODEX_HOME', home);
    try {
      const { output } = await runs.run(
        workflow((ctx) =>
          ctx.codex.review('r', { target: { base: 'main' }, onError: 'return', ...call }),
        ),
        options(new CliHarness({ codexBinary: binary })),
      );
      const sent = await readFile(log, 'utf8').catch(() => '');
      return {
        result: output as { ok: boolean; value?: unknown; error?: unknown },
        argv: sent ? (JSON.parse(sent) as { argv: string[]; stdin: string }) : undefined,
      };
    } finally {
      vi.unstubAllEnvs();
    }
  }

  it.for(['codex-review-findings', 'codex-review-findings-0-157-1'])(
    'reads the verdict, the findings and the tokens of %s from the session files',
    async (scenario, { runs }) => {
      const { result, argv } = await codexReview(runs, scenario, {
        model: 'gpt-fake',
        effort: 'high',
        focus: 'Look at "add".\nTwice.',
      });
      expect(result).toMatchObject({
        ok: true,
        value: {
          output: {
            verdict: 'fail',
            verdictFrom: 'harness',
            summary: 'The change breaks add.',
            findings: [
              {
                title: 'Restore addition in add',
                body: 'The function now subtracts.\nEvery caller breaks.',
                file: 'math.ts',
                line: 1,
                endLine: 1,
                severity: 'high',
                preExisting: false,
                native: { priority: 1, confidence_score: 0.9 },
              },
              { severity: 'medium', line: 2, endLine: 3 },
            ],
            complete: true,
            reviewed: { from: base, to: head },
          },
          // Codex itself prints zeros.
          usage: { inputTokens: 30, outputTokens: 9, costUsd: null, completeness: 'reported' },
        },
      });
      expect(argv?.stdin).toBe('');
      expect(argv?.argv).not.toContain('--ephemeral');
      expect(argv?.argv).not.toContain('--output-schema');
      expect(argv?.argv).toEqual(
        expect.arrayContaining([
          'read-only',
          '--ignore-user-config',
          'review_model="gpt-fake"',
          'developer_instructions="Look at \\"add\\".\\nTwice."',
        ]),
      );
      expect(argv?.argv.slice(-3)).toEqual(['review', '--base', base]);
    },
  );

  it('returns a clean review as pass', async ({ runs }) => {
    const { result, argv } = await codexReview(runs, 'codex-review-clean', {
      target: { commit: 'feature' },
    });
    expect(result).toMatchObject({
      ok: true,
      value: { output: { verdict: 'pass', verdictFrom: 'harness', findings: [] } },
    });
    expect(argv?.argv.slice(-3)).toEqual(['review', '--commit', head]);
  });

  it('fails with kind schema when the model answered in prose, and counts its tokens', async ({
    runs,
  }) => {
    const { result } = await codexReview(runs, 'codex-review-prose');
    expect(result).toMatchObject({ ok: false, error: { kind: 'schema' } });
    expect((result.error as { message: string }).message).toContain('seems fine');
    expect((await saved())?.attemptHistory).toMatchObject([
      {
        usage: { inputTokens: 10, outputTokens: 3 },
        response: expect.stringContaining('fine') as unknown,
      },
    ]);
  });

  it('reports a used-up usage window as rate-limit, so throwOn stops the run and a resume asks again', async ({
    runs,
  }) => {
    await expect(
      codexReview(runs, 'codex-review-usage-limit', { throwOn: ['rate-limit'] }),
    ).rejects.toThrow('hit your usage limit');
    expect(await saved()).toMatchObject({
      status: 'failed',
      attemptHistory: [{ errorKind: 'rate-limit', usage: { completeness: 'unavailable' } }],
    });
  });
});

describe('the Claude adapter', () => {
  /** Run one review through a fake Claude Code and return its result and what it was asked. */
  async function claudeReview(
    runs: Pick<RunScope, 'run'>,
    scenario: string,
    call: object = {},
    {
      version = '2.1.358',
      binary = fakeClaude,
      ...extra
    }: Partial<RunOptions> & {
      version?: string;
      binary?: string;
    } = {},
  ) {
    await chmod(fakeClaude, 0o755);
    const log = join(directory, 'log.jsonl');
    vi.stubEnv('QUIET_CHOIR_FAKE_SCENARIO', `claude-review-${scenario}`);
    vi.stubEnv('QUIET_CHOIR_FAKE_VERSION', version);
    vi.stubEnv('QUIET_CHOIR_FAKE_LOG', log);
    try {
      const run = await runs.run(
        workflow((ctx) =>
          ctx.claude.review('r', { target: { base: 'main' }, onError: 'return', ...call }),
        ),
        options(new CliHarness({ claudeBinary: binary, killGraceMs: 50 }), extra),
      );
      const sent = (await readFile(log, 'utf8').catch(() => '')).trimEnd().split('\n').at(-1);
      return {
        result: run.output as { ok: boolean; value?: unknown; error?: unknown },
        warnings: run.steps['r']?.warnings,
        sent: sent ? (JSON.parse(sent) as { argv: string[]; stdin: string }) : undefined,
      };
    } finally {
      vi.unstubAllEnvs();
    }
  }

  it.for(['findings', 'findings-2-1-339'])(
    "reads the findings of %s from the tool's own result, and the tokens of the whole review",
    async (scenario, { runs }) => {
      const { result, warnings, sent } = await claudeReview(runs, scenario, {
        model: 'fake',
        effort: 'xhigh',
        tools: ['Read'],
        maxTurns: 1,
        maxBudgetUsd: 7,
        focus: 'Look at "add" and --fix.',
      });
      expect(result).toMatchObject({
        ok: true,
        value: {
          output: {
            verdict: 'fail',
            verdictFrom: 'findings',
            findings: [
              {
                title: 'add subtracts. Fix: restore the plus.',
                body: 'Because of important.',
                file: 'math.ts',
                line: 1,
                endLine: null,
                severity: 'high',
                preExisting: false,
                native: { severity: 'important', category: null },
              },
              { severity: 'medium', preExisting: true, native: { category: 'security' } },
              { severity: 'low', line: 3 },
            ],
            complete: true,
            reviewed: { from: base, to: head },
          },
          usage:
            scenario === 'findings'
              ? { inputTokens: 49, outputTokens: 21, completeness: 'reported' }
              : { inputTokens: 35, outputTokens: 15, completeness: 'reported' },
        },
      });
      expect(warnings).toEqual([
        expect.stringContaining("REVIEW.md wasn't followed"),
        'Role text: 1 permission denials reported (Bash).',
      ]);
      // The role's tools and turns do not reach the program: it needs its own to start the review.
      const argv = sent?.argv.join(' ');
      expect(argv).toContain(
        '--permission-mode dontAsk --tools Read,Grep,Glob,Bash,Skill --max-turns 10 --max-budget-usd 7',
      );
      expect(argv).toContain(
        '--restricted --strict-mcp-config --allowedTools Read,Grep,Glob --effort low --model fake',
      );
      expect(argv).not.toContain('--json-schema');
      expect(sent?.stdin).toContain(
        `"args":"xhigh ${base}...${head} --include-nits --include-pre-existing --max-findings default Look at \\"add\\" and \`--fix.\`"`,
      );
    },
  );

  it('loads the settings and REVIEW.md of the repository only on request', async ({ runs }) => {
    const { sent } = await claudeReview(runs, 'clean', {
      target: { commit: 'feature' },
      isolation: 'inherit',
    });
    expect(sent?.argv).not.toContain('--restricted');
    expect(sent?.stdin).toContain(`"args":"high ${base}..${head} `);
  });

  it.for<[string, object]>([
    ['clean', { verdict: 'pass', findings: [], complete: true }],
    ['low', { verdict: 'fail', findings: [{ line: 1 }, { line: 2 }], complete: true }],
    ['second-look', { verdict: 'pass', findings: [], complete: false }],
  ])('reads the capture %s', async ([scenario, output], { runs }) => {
    const { result } = await claudeReview(runs, scenario);
    expect(result).toMatchObject({ ok: true, value: { output } });
  });

  it.for<[string, string]>([
    ['prose', 'schema'],
    // Claude Code reports a success in these two, and only the text says that it failed.
    ['api-error', 'overloaded'],
    ['usage-window', 'rate-limit'],
    // The window is used up here too, but the account pays for more, so the reply is what is wrong.
    ['extra-usage', 'schema'],
    ['budget', 'budget-limit'],
  ])('fails %s with kind %s, and keeps what it used', async ([scenario, kind], { runs }) => {
    const { result } = await claudeReview(runs, scenario);
    expect(result).toMatchObject({ ok: false, error: { kind } });
    expect((await saved())?.attemptHistory).toMatchObject([
      { errorKind: kind, usage: { completeness: 'reported' } },
    ]);
  });

  it("does not take the level or the reviewer's model from the environment of the person", async ({
    runs,
  }) => {
    const seen = join(directory, 'seen.json');
    const binary = join(directory, 'claude.mjs');
    await writeFile(
      binary,
      `#!${process.execPath}
      import { writeFileSync } from 'node:fs';
      const { CLAUDE_CODE_EFFORT_LEVEL: level, CLAUDE_CODE_SUBAGENT_MODEL: model } = process.env;
      if (!process.argv.includes('--version'))
        writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ level, model }));
      await import(${JSON.stringify(pathToFileURL(fakeClaude).href)});`,
    );
    await chmod(binary, 0o755);
    const run = async (runId: string, call: object) => {
      vi.stubEnv('CLAUDE_CODE_EFFORT_LEVEL', 'low');
      vi.stubEnv('CLAUDE_CODE_SUBAGENT_MODEL', 'other');
      expect(await claudeReview(runs, 'clean', call, { binary, runId })).toMatchObject({
        result: { ok: true },
      });
      return JSON.parse(await readFile(seen, 'utf8')) as object;
    };
    expect(await run('a', {})).toEqual({});
    // What the workflow itself sets is meant.
    const env = { set: { CLAUDE_CODE_SUBAGENT_MODEL: 'mine' } };
    expect(await run('b', { env })).toEqual({ model: 'mine' });
  });

  it('keeps a finished review when the closing reply fails', async ({ runs }) => {
    const { result, warnings } = await claudeReview(runs, 'closing-failed');
    expect(result).toMatchObject({
      ok: true,
      value: { output: { findings: [{}, {}, {}], complete: true }, usage: { inputTokens: 35 } },
    });
    expect(warnings).toEqual([
      expect.stringMatching(/^The review had finished when Claude Code failed: API Error/u),
    ]);
  });

  /**
   * A Claude Code of this version that prints the lines of a capture up to `until`, then `more`, and
   * never ends.
   */
  async function hanging(
    until: string,
    more: object[] = [],
    { version = '2.1.358', capture = 'findings' } = {},
  ) {
    const { stdout } = JSON.parse(
      await readFile(join(bin, `../fixtures/harness-review/claude-review-${capture}.json`), 'utf8'),
    ) as { stdout: string };
    const lines = stdout.split('\n');
    const shown = lines.slice(0, lines.findIndex((line) => line.includes(until)) + 1);
    const binary = join(directory, 'claude.mjs');
    await writeFile(
      binary,
      `#!${process.execPath}
      if (process.argv.includes('--version')) { console.log(${JSON.stringify(version)}); process.exit(); }
      let stdin = '';
      for await (const bytes of process.stdin) stdin += bytes;
      const asked = /"args":"[^"]*"/u.exec(stdin)[0];
      for (const line of ${JSON.stringify([...shown, ...more.map((line) => JSON.stringify(line))])})
        console.log(line.replace(/"args":"high [^"]*"/u, asked));
      (await import('node:fs')).writeFileSync(${JSON.stringify(`${binary}.printed`)}, '');
      ${cappedHang}`,
    );
    await chmod(binary, 0o755);
    return binary;
  }
  /** In the line of every capture with which the review returns. */
  const returned = '"tool_use_result":{"success":true';
  const calling = (name: string, input: object) => ({
    type: 'assistant',
    parent_tool_use_id: null,
    message: { content: [{ type: 'tool_use', id: 'x', name, input }] },
  });
  const bash = calling('Bash', { command: 'ls' });

  it('stops a Claude that does not start the review as asked', async ({ runs }) => {
    const binary = await hanging('"subtype":"init"', [bash]);
    const { result } = await claudeReview(runs, 'findings', {}, { binary });
    expect(result).toMatchObject({
      ok: false,
      error: { kind: 'schema', message: expect.stringContaining('It called Bash') as unknown },
    });
    // It was stopped before it could say what it used.
    expect((await saved())?.attemptHistory).toMatchObject([{ usage: null }]);
  });

  it.for<[string, object[], object, string]>([
    ['it hangs', [], { timeoutMs: 4000 }, 'exceeded its 4000ms deadline'],
    ['it falls silent', [], { idleTimeoutMs: 3000 }, 'no output for 3000ms'],
    ['it starts something else', [bash], {}, 'after it had started the review'],
  ])('keeps a finished review when %s afterwards', async ([, more, limits, reason], { runs }) => {
    const binary = await hanging(returned, more);
    const { result, warnings } = await claudeReview(runs, 'findings', limits, { binary });
    expect(result).toMatchObject({
      ok: true,
      value: {
        output: { verdict: 'fail', findings: [{}, {}, {}], complete: true },
        usage: { inputTokens: null, completeness: 'unavailable' },
      },
    });
    expect(warnings?.at(-1)).toContain(reason);
  });

  it('skips no message for its length, because it can be the call or the list', async ({
    runs,
  }) => {
    const policy = [{ maxRetainedBytes: 4096 }];
    const reason = 'maxRetainedBytes (4096 bytes)';
    const long = calling('Bash', { command: 'x'.repeat(5000) });
    const early = await hanging('"subtype":"init"', [long]);
    const { result } = await claudeReview(runs, 'findings', {}, { binary: early, policy });
    expect(result).toMatchObject({
      ok: false,
      error: { kind: 'output-limit', message: expect.stringContaining(reason) as unknown },
    });
    const late = await hanging(returned, [long]);
    const kept = await claudeReview(runs, 'findings', {}, { binary: late, policy, runId: 'kept' });
    expect(kept.result).toMatchObject({ ok: true, value: { output: { findings: [{}, {}, {}] } } });
    expect(kept.warnings?.at(-1)).toContain(reason);
  });

  it.for<[string, string, string]>([
    ['api-error', 'overloaded', 'HTTP 529: API Error: 529'],
    ['usage-window', 'rate-limit', "You've hit your"],
    ['prose', 'schema', 'returned no review that can be read'],
  ])(
    'gives a review that failed with %s kind %s, also when the agent then asks again',
    async ([capture, kind, reason], { runs }) => {
      const again = calling('Skill', { skill: 'code-review', args: 'high a...b' });
      const binary = await hanging(returned, [again], { capture });
      const { result } = await claudeReview(runs, capture, {}, { binary });
      expect(result).toMatchObject({ ok: false, error: { kind } });
      const { message } = result.error as { message: string };
      expect(message).toContain(reason);
      expect(message).toMatch(/Then the program was stopped: Claude called Skill .* after it had/u);
      expect((await saved())?.attemptHistory).toMatchObject([{ errorKind: kind }]);
    },
  );

  it('stops the run for an overloaded reviewer that the agent asks again, and a resume reviews', async ({
    runs,
  }) => {
    const call = { throwOn: ['rate-limit', 'overloaded'] };
    const binary = await hanging(returned, [bash], { capture: 'api-error' });
    await expect(claudeReview(runs, 'clean', call, { binary })).rejects.toThrow('HTTP 529');
    expect(await saved()).toMatchObject({ status: 'failed' });
    const { result } = await claudeReview(runs, 'clean', call, { resume: true });
    expect(result).toMatchObject({ ok: true, value: { output: { verdict: 'pass' } } });
  });

  it('does not take a cancelled run for a finished review', async ({ runs }) => {
    const binary = await hanging(returned);
    const controller = new AbortController();
    const review = claudeReview(runs, 'findings', {}, { binary, signal: controller.signal });
    const cancelled = expect(review).rejects.toThrow();
    await vi.waitFor(() => readFile(`${binary}.printed`), { timeout: 10_000 });
    controller.abort();
    await cancelled;
    expect(await saved()).toMatchObject({ status: 'cancelled' });
  });

  it('refuses a Claude Code that is too old before it starts, and a resume with a newer one goes on', async ({
    runs,
  }) => {
    await expect(claudeReview(runs, 'clean', {}, { version: '2.1.338' })).rejects.toThrow(
      'A Claude review needs Claude Code 2.1.339 or newer, and this one is 2.1.338. Update Claude Code, then resume the run.',
    );
    await expect(readFile(join(directory, 'log.jsonl'))).rejects.toThrow('ENOENT');
    expect(await saved()).toMatchObject({ status: 'failed' });
    const { result } = await claudeReview(runs, 'clean', {}, { resume: true });
    expect(result).toMatchObject({ ok: true, value: { output: { verdict: 'pass' } } });
  });

  it('reads the version from the output when discovery finds none', async ({ runs }) => {
    const init = { type: 'system', subtype: 'init', claude_code_version: '2.1.300' };
    const binary = await hanging('"subtype":"init"', [init], { version: 'a build of my own' });
    await expect(claudeReview(runs, 'clean', {}, { binary })).rejects.toThrow(
      'and this one is 2.1.300. Update Claude Code',
    );
  });

  it('shows the plan of a dry run, and answers from a fixture', async ({ runs }) => {
    const harness = new RehearsalHarness({ kind: 'cli', config: {} } as never);
    const body = workflow((ctx) => ctx.claude.review('r', { target: { base: 'main' } }));
    const run = await runs.run(body, options(harness, { rehearsal: {} }));
    expect(run.output).toMatchObject({ output: { verdict: 'pass', reviewed: { from: base } } });
    expect(harness.report(run).calls[0]?.plan?.stdin).toContain(`"args":"high ${base}...${head} `);
    const answered = await runs.run(
      body,
      options(new FixtureHarness({ version: 1, calls: [{ step: 'r', output: clean as never }] }), {
        runId: 'fixture',
      }),
    );
    expect(answered.output).toMatchObject({ output: clean });
  });
});
