// merge-down's local Codex review (packages/merge-down.quiet-choir/lib/codex.ts) as an agent step: a
// real run, a real repository and a fake Codex that replays captured reviews with their session
// files (#670). A review counts as clean only when it is readable and complete (#933), and a used-up
// usage window stops the run (#920).
import { chmod, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, vi } from 'vitest';
import {
  CliHarness,
  defineWorkflow,
  FixtureHarness,
  NodeProcessRunner,
  z,
  type Harness,
  type JsonValue,
  type RunOptions,
  type WorkflowContext,
} from '../src/index.js';
import { WorktreeGit } from '../src/worktrees/git.js';
import { testInvocation } from './harness-invocation.js';
import { it } from './setup/state-dir.js';

// The package imports `quiet-choir` and its std, which resolve to dist/; test/merge-down-package-steps.test.ts
// says why they map to src/ here.
vi.mock('quiet-choir', () => import('../src/index.js'));
vi.mock('quiet-choir/std', () => import('../src/std/index.js'));
const url = new URL('../packages/merge-down.quiet-choir/lib/codex.ts', import.meta.url);
const { localCodexReview } = (await import(url.href)) as {
  localCodexReview: (
    ctx: WorkflowContext,
    input: { label: string; base: string; sha: string; model: string; effort?: string },
  ) => Promise<{ error: string | null; findings: readonly unknown[] }>;
};

// Every test drives real Git and Node processes. measured: 0.8-3.4 s per case at a load average of 29 on
// 4 cores.
vi.setConfig({ testTimeout: 20_000 });

const runner = new NodeProcessRunner();
const git = new WorktreeGit(runner);
const fakeCodex = join(dirname(fileURLToPath(import.meta.url)), 'bin', 'fake-codex.mjs');
const step = (sha: string) => `codex/r0/${sha}/gpt-fake/default`;

let directory: string, repo: string, base: string, head: string, log: string;
const command = (...args: string[]) => git.text(repo, args, testInvocation());
it.beforeEach(async ({ cwd }) => {
  directory = cwd;
  repo = join(directory, 'repo');
  log = join(directory, 'log.jsonl');
  await mkdir(repo);
  await command('init', '-q', '-b', 'main');
  await command('config', 'user.name', 'test');
  await command('config', 'user.email', 'test@localhost');
  const commit = async (text: string) => {
    await writeFile(join(repo, 'math.ts'), text);
    await command('add', '--all');
    await command('commit', '-qm', text);
    return command('rev-parse', 'HEAD');
  };
  base = await commit('a + b');
  head = await commit('a - b');
  await command('update-ref', 'refs/remotes/origin/main', base);
  // The run starts on the default branch; the review looks at the head all the same.
  await command('checkout', '-q', '--detach', base);
  await chmod(fakeCodex, 0o755);
  const home = join(directory, 'codex-home');
  await mkdir(home);
  await writeFile(join(home, 'auth.json'), '{"OPENAI_API_KEY":"fake"}');
  vi.stubEnv('CODEX_HOME', home);
  vi.stubEnv('QUIET_CHOIR_FAKE_LOG', log);
});
afterEach(() => vi.unstubAllEnvs());

/** The run of one review of `head`, or of `sha`. */
const review = (sha = head, effort?: string) =>
  defineWorkflow({
    name: 'local-review',
    version: '1',
    input: z.null(),
    output: z.unknown(),
    run: (ctx) =>
      localCodexReview(ctx, {
        label: 'r0',
        base: 'main',
        sha,
        model: 'gpt-fake',
        ...(effort === undefined ? {} : { effort }),
      }),
  });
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
/** The fake Codex with a capture; `binary` replaces it by a program that runs it. */
const codex = (scenario: string, binary = fakeCodex) => {
  vi.stubEnv('QUIET_CHOIR_FAKE_SCENARIO', scenario);
  return new CliHarness({ codexBinary: binary });
};
const calls = async () =>
  (await readFile(log, 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as { argv: string[]; cwd: string; stepId: string });

const findings = {
  sha: expect.any(String) as unknown,
  verdict: 'fail',
  summary: 'The change breaks add.',
  findings: [
    {
      id: 'F1',
      title: 'Restore addition in add',
      severity: 'high',
      place: 'math.ts:1',
      body: 'The function now subtracts.\nEvery caller breaks.',
    },
    {
      id: 'F2',
      title: 'Guard against zero',
      severity: 'medium',
      place: 'math.ts:2',
      body: 'Division by zero gives Infinity.',
    },
  ],
  severities: { critical: 0, high: 1, medium: 1, low: 0 },
  partial: false,
  error: null,
};

describe('localCodexReview', () => {
  it('numbers the findings of a read-only review in a checkout of its own', async ({ runs }) => {
    const { output } = await runs.run(
      review(head, 'high'),
      options(codex('codex-review-findings')),
    );
    expect(output).toEqual({ ...findings, sha: head });
    const [call] = await calls();
    expect(call?.stepId).toBe(`codex/r0/${head}/gpt-fake/high`);
    expect(call?.cwd).not.toBe(repo);
    expect(call?.argv).toEqual(
      expect.arrayContaining(['read-only', 'gpt-fake', 'review_model="gpt-fake"']),
    );
    expect(call?.argv.join(' ')).toMatch(/effort\S*high/u);
    expect(call?.argv.slice(-3)).toEqual(['review', '--base', base]);
    // Nothing is installed, and nothing is written to the source checkout.
    expect(await readdir(repo)).toEqual(['.git', 'math.ts']);
  });

  it('is clean only when Codex says so', async ({ runs }) => {
    const clean = { verdict: 'pass', findings: [], error: null };
    expect((await runs.run(review(), options(codex('codex-review-clean')))).output).toMatchObject(
      clean,
    );
    const { output } = await runs.run(
      review(),
      options(codex('codex-review-prose'), { runId: 'prose' }),
    );
    expect(output).toMatchObject({
      verdict: null,
      findings: [],
      error: expect.stringContaining('no review that can be read') as unknown,
    });
  });

  it.for<[string, Record<string, JsonValue>, object]>([
    [
      'without findings is an error, never a clean head',
      { complete: false },
      { verdict: null, findings: [], error: 'the review is not complete and lists no finding' },
    ],
    [
      'with findings gates on them',
      {
        complete: false,
        findings: [
          {
            title: 'Half',
            body: 'b',
            file: 'math.ts',
            line: null,
            endLine: null,
            severity: 'low',
            preExisting: false,
            native: {},
          },
        ],
      },
      { verdict: 'pass', findings: [{ id: 'F1', place: 'math.ts' }], partial: true, error: null },
    ],
  ])('a review that is not complete, %s (#933)', async ([, answer, expected], { runs }) => {
    const whole = {
      verdict: 'pass',
      verdictFrom: 'findings',
      summary: 'Fine.',
      findings: [],
      complete: true,
    };
    const fixture = new FixtureHarness({
      version: 1,
      calls: [{ step: step(head), output: { ...whole, ...answer } }],
    });
    expect((await runs.run(review(), options(fixture))).output).toMatchObject(expected);
  });

  it('asks for a decision when Codex rejects the change without a finding', async ({ runs }) => {
    const fixture = new FixtureHarness({
      version: 1,
      calls: [
        {
          step: step(head),
          output: {
            verdict: 'fail',
            verdictFrom: 'harness',
            summary: 'It cannot work.',
            findings: [],
            complete: true,
          },
        },
      ],
    });
    expect((await runs.run(review(), options(fixture))).output).toMatchObject({
      verdict: 'fail',
      findings: [{ id: 'F1', severity: 'high', body: 'It cannot work.' }],
      severities: { high: 1 },
    });
  });

  /** A program that prints and does more around the fake Codex. */
  const around = async (before: string, after = ''): Promise<string> => {
    const path = join(directory, 'codex.sh');
    await writeFile(
      path,
      `#!/bin/sh\ncase "$*" in *--version*) exec '${process.execPath}' '${fakeCodex}' "$@" ;; esac\n${before}\n'${process.execPath}' '${fakeCodex}' "$@" || exit\n${after}\n`,
    );
    await chmod(path, 0o755);
    return path;
  };
  const event = '{"type":"item.completed","item":{"id":"x","type":"reasoning","text":"..."}}';

  it.for<[string, string, string]>([
    [
      'prints more than the runtime retains',
      `yes '${event}' | head -c ${String((event.length + 1) * 120_000)}`,
      '',
    ],
    [
      'leaves a process behind that keeps its output open',
      '',
      `'${process.execPath}' -e 'require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], { detached: true, stdio: ["ignore", 1, "ignore"] }).unref()'`,
    ],
  ])(
    'keeps the whole review of a Codex that %s (#764, #933)',
    async ([, before, after], { runs }) => {
      const { output } = await runs.run(
        review(),
        options(codex('codex-review-findings', await around(before, after))),
      );
      expect(output).toMatchObject({ ...findings, sha: head });
    },
  );

  it('reports a Codex that ends without a review', async ({ runs }) => {
    const { output } = await runs.run(
      review(),
      options(codex('codex-review-findings', await around(`echo '${event}'; exit 0`))),
    );
    expect(output).toMatchObject({ verdict: null, findings: [] });
    expect((output as { error: string }).error).not.toBe('');
  });

  it('stops the run at a used-up usage window, and a resume reviews the head again (#920)', async ({
    runs,
  }) => {
    await expect(runs.run(review(), options(codex('codex-review-usage-limit')))).rejects.toThrow(
      'hit your usage limit',
    );
    const { output } = await runs.run(
      review(),
      options(codex('codex-review-findings'), { resume: true }),
    );
    expect(output).toMatchObject({ findings: findings.findings });
    expect((await calls()).map(({ stepId }) => stepId)).toEqual([step(head), step(head)]);
  });

  it('reuses a finished review when a stopped run resumes', async ({ runs }) => {
    let stop = true;
    const workflow = defineWorkflow({
      name: 'local-review',
      version: '1',
      input: z.null(),
      output: z.unknown(),
      async run(ctx) {
        const result = await localCodexReview(ctx, {
          label: 'r0',
          base: 'main',
          sha: head,
          model: 'gpt-fake',
        });
        if (stop) throw new Error('stopped after the review');
        return result;
      },
    });
    const harness = codex('codex-review-clean');
    await expect(runs.run(workflow, options(harness))).rejects.toThrow('stopped after the review');
    stop = false;
    const { output } = await runs.run(workflow, options(harness, { resume: true }));
    expect(output).toMatchObject({ sha: head, verdict: 'pass', error: null });
    expect(await calls()).toHaveLength(1);
  });

  it('stops the run at a head that changes nothing, before Codex starts', async ({ runs }) => {
    await expect(runs.run(review(base), options(codex('codex-review-clean')))).rejects.toThrow(
      'has nothing to look at',
    );
    await expect(readFile(log)).rejects.toThrow('ENOENT');
  });
});
