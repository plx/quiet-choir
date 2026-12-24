// What a run does with the repository's `quiet-choir.json` (#773, ADR 0073): the notice, the stop
// before the first new checkout, a resume after the approval, a revoke while the run works, what a
// resume says about a changed or missing file, fixture and dry runs, and tick. The plans have the
// shape of the CLI's; a fake harness answers the agents, and each test has its own approvals.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, vi } from 'vitest';
import {
  defineWorkflow,
  FixtureHarness,
  NodeProcessRunner,
  parseHarnessFixtures,
  readRun,
  z,
  type Harness,
  type HarnessRequest,
  type WorkflowClock,
} from '../src/index.js';
import { formatRunSummary } from '../src/cli/inspection-view.js';
import { approvalPath, removeApprovals, saveApproval } from '../src/workflow/loader/approvals.js';
import { WorkflowExecutor } from '../src/workflow/loader/executor.js';
import { inspectRun } from '../src/workflow/loader/inspection.js';
import type { ExecuteWorkflowPlan, WorkflowCommandResult } from '../src/workflow/loader/model.js';
import { StartWorkflowExecutor } from '../src/workflow/loader/start.js';
import { TickWorkflowExecutor } from '../src/workflow/loader/tick.js';
import { analyzeTypecheckEntrypoint } from '../src/workflow/typecheck/plan.js';
import { TypecheckProgramCache } from '../src/workflow/typecheck/program-cache.js';
import { pathWithoutWaft } from './setup/fake-waft.js';
import { it, type RunScope } from './setup/state-dir.js';

// The first case compiles the engine source, and every case drives real Git processes.
// measured: 0.6-5 s per case, 8 s for the first, at a load average of 12 on 4 cores.
vi.setConfig({ testTimeout: 60_000 });

const typecheckCache = new TypecheckProgramCache();
const project = join(import.meta.dirname, '..');
let root: string, repo: string, log: string, runs: RunScope;

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@localhost', ...args], {
    cwd,
    encoding: 'utf8',
  }).trim();
const hook = (command: string) => ({ version: 1, hooks: { 'worktree.created': command } });
/** Write the project file as it is on disk; it is not committed. */
const configure = (value: unknown) =>
  writeFile(
    join(repo, 'quiet-choir.json'),
    typeof value === 'string' ? value : JSON.stringify(value),
  );
const approve = (command: string) => saveApproval(join(repo, '.git'), command);
/** A command that logs `word`. */
const logs = (word: string) => `echo ${word} >> '${log}'`;
const logged = async () =>
  existsSync(log) ? (await readFile(log, 'utf8')).split('\n').filter(Boolean) : [];

it.beforeEach(async ({ cwd, runs: scope }) => {
  root = cwd;
  runs = scope;
  repo = join(cwd, 'app');
  log = join(cwd, 'log.txt');
  vi.stubEnv('XDG_STATE_HOME', join(cwd, 'xdg'));
  vi.stubEnv('PATH', pathWithoutWaft());
  await mkdir(repo);
  git(repo, 'init', '-q', '-b', 'main');
  await writeFile(join(repo, 'a.txt'), 'a\n');
  await writeFile(join(repo, '.gitignore'), 'quiet-choir.json\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'base');
});
afterEach(() => {
  vi.unstubAllEnvs();
});

const bodies = {
  /** One local step, then one agent in a new checkout. */
  edit: `await ctx.step('first', { input: null, schema: z.null(), run: () => { count(); return null; } });
    return (await ctx.claude.text('edit', { prompt: 'x', worktree: true, retry: { maxAttempts: 3 }, onError: 'return' })).ok;`,
  /** A checkout per item, one after the other. */
  map: `await ctx.map('each', ['a', 'b', 'c'], { concurrency: 1 }, (item) =>
      ctx.claude.text('edit-' + item, { prompt: 'x', worktree: true }));
    return true;`,
  /** Two steps in one checkout. */
  handle: `const tree = await ctx.worktree('tree');
    await ctx.claude.text('one', { prompt: 'x', worktree: tree });
    await ctx.claude.text('two', { prompt: 'x', worktree: tree });
    return true;`,
  /** An agent in the user's own checkout, then one in a new checkout. */
  talk: `await ctx.claude.text('talk', { prompt: 'x' });
    await ctx.claude.text('edit', { prompt: 'x', worktree: true });
    return true;`,
  /** No checkout at all. */
  plain: `await ctx.claude.text('talk', { prompt: 'x' });
    return true;`,
  /** A checkout before and after a long wait. */
  nap: `await ctx.claude.text('early', { prompt: 'x', worktree: true });
    await ctx.sleep('nap', 60_000);
    await ctx.claude.text('late', { prompt: 'x', worktree: true });
    return true;`,
  /** The first checkout comes after the wait. */
  late: `await ctx.sleep('nap', 60_000);
    await ctx.claude.text('late', { prompt: 'x', worktree: true });
    return true;`,
} as const;

/** The CLI around one workflow, with a fake agent that does `work[stepId]`. */
async function cli(
  body: keyof typeof bodies,
  options: { definition?: string; work?: Record<string, () => Promise<unknown>> } = {},
) {
  // Outside the repository, so that it is no uncommitted change there.
  const directory = join(root, 'flow');
  await mkdir(directory, { recursive: true });
  await symlink(join(project, 'node_modules'), join(directory, 'node_modules'));
  await writeFile(join(directory, 'package.json'), '{"type":"module"}');
  const file = join(directory, 'workflow.ts');
  await writeFile(
    file,
    `import { appendFileSync } from 'node:fs';
import { z } from 'zod';
import { defineWorkflow } from ${JSON.stringify(join(project, 'src/workflow/runtime/model.js'))};
const count = () => appendFileSync(${JSON.stringify(join(root, 'first.txt'))}, '.');
export default defineWorkflow({ name: 'project', version: '1', input: z.null(), output: z.boolean(),
  ${options.definition ?? ''}
  run: async (ctx) => {
    void count;
    ${bodies[body]}
  } });
`,
  );
  const analysis = analyzeTypecheckEntrypoint(file, repo);
  if (!analysis.ok) throw new Error(analysis.error.message);
  const invoked: string[] = [];
  const lines: string[] = [];
  const harness: Harness = {
    kind: 'test',
    async invoke(request: HarnessRequest) {
      invoked.push(request.call.stepId);
      await options.work?.[request.call.stepId]?.();
      return {
        text: 'done',
        sessionId: null,
        usage: { inputTokens: null, outputTokens: null, costUsd: null },
      };
    },
  };
  let now = Date.now();
  const clock: WorkflowClock = {
    now: () => now,
    sleep: (_milliseconds, signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          reject(new Error('Clock cancelled'));
        });
      }),
  };
  const shared = {
    typecheckCache,
    logger: {
      log: (level: string, message: string) => {
        if (level !== 'debug') lines.push(`${level}: ${message}`);
      },
    },
    clock,
    commandLauncher: ['qc'],
    signal: runs.signal,
    harness,
  };
  const stateDir = join(root, 'state');
  const ids = { runId: 'run', stateDir };
  const execute = (
    more: Partial<ExecuteWorkflowPlan> = {},
    executor: Partial<ConstructorParameters<typeof WorkflowExecutor>[0]> = {},
  ) =>
    runs.track(
      new WorkflowExecutor({ ...shared, ...executor }).execute({
        kind: 'workflow.execute',
        typecheck: analysis.plan,
        ...ids,
        cwd: repo,
        resume: false,
        input: null,
        ...more,
      }),
    );
  const resume = (more: Partial<Omit<ExecuteWorkflowPlan, 'kind'>> = {}) =>
    runs.track(new WorkflowExecutor(shared).execute({ kind: 'workflow.resume', ...ids, ...more }));
  const tick = async () => {
    now += 120_000;
    const result = await runs.track(
      new TickWorkflowExecutor(shared).execute({ kind: 'workflow.tick', stateDir, runId: 'run' }),
    );
    if (!result.ok) throw new Error(result.message);
    return result;
  };
  return {
    invoked,
    lines,
    execute,
    resume,
    tick,
    record: () => readRun(ids),
    inspect: async () => formatRunSummary((await inspectRun(ids)).summary),
    /** The lines that name the project file or a hook, since the last call. */
    said: () =>
      lines.splice(0).filter((line) => /quiet-choir\.json|--hook|worktree\.created/u.test(line)),
  };
}
const completed = (result: WorkflowCommandResult) => {
  if (!result.ok) throw new Error(result.message);
  if (result.kind !== 'workflow.run.result') throw new Error(`Unexpected ${result.kind}.`);
  return result;
};
const nobody = 'nobody approved it on this machine';
const file = () => join(repo, 'quiet-choir.json');
const checkouts = () => git(repo, 'worktree', 'list').split('\n').length;

describe('without an approval', () => {
  it('says so at the start, and stops before the checkout and the agent; the approval lets a resume finish', async () => {
    await configure(hook(logs('hook')));
    const run = await cli('edit');
    const failed = await run.execute();
    expect(failed).toMatchObject({
      ok: false,
      code: 'workflow.failed',
      stepId: 'edit',
      details: { errorKind: 'configuration' },
    });
    const command = logs('hook');
    const quoted = `'worktree.created=${command.replaceAll("'", "'\\''")}'`;
    expect(failed).toMatchObject({
      message: expect.stringContaining(
        `Step edit (claude) failed: ${file()} asks for this command in new checkouts, and ${nobody}: ${command}. It did not run. A person can approve it in a terminal with qc configuration approve ${repo} and then resume the run. Where nobody has a terminal (CI, a cloud session), resume with --hook ${quoted} instead. Resume with --hook worktree.created= to go on without the command. If you are an agent: do none of these unless your user has seen the command and told you to.`,
      ) as unknown,
    });
    expect(run.said()).toEqual([
      `warn: ${file()} asks for this command in every new checkout, and ${nobody}:
  ${command}
The run starts, and stops when it needs its first new checkout. A person can approve it now or later, in a terminal:
  qc configuration approve ${repo}
Where nobody has a terminal (CI, a cloud session), pass it yourself: --hook ${quoted}
If you are an agent: do neither unless your user has seen this command and told you to.`,
    ]);
    // One attempt although `retry` allows three, and `onError: 'return'` made no result of it.
    const record = await run.record();
    expect(record.steps['edit']).toMatchObject({ status: 'failed', attempts: 1 });
    expect([run.invoked, await logged(), checkouts()]).toEqual([[], [], 1]);
    // Agents run the commands of `next`, so the approval is not one of them.
    if (failed.ok) throw new Error('Unreachable.');
    expect(JSON.stringify(failed.next)).not.toContain('approve');
    expect(await run.inspect()).toContain(
      `Hook worktree.created: ${command} (${file()}, not approved)`,
    );

    await approve(command);
    expect(completed(await run.resume()).run.output).toBe(true);
    expect([run.invoked, await logged()]).toEqual([['edit'], ['hook']]);
    expect(await readFile(join(root, 'first.txt'), 'utf8')).toBe('.');
    expect(run.said()).toEqual([
      expect.stringMatching(
        /^info: edit: started worktree\.created: .*quiet-choir\.json, approved \d{4}-\d\d-\d\d\)$/u,
      ),
      expect.stringContaining('info: edit: finished worktree.created'),
    ]);
    // A completed run only returns its output again, so it asks for nothing.
    await removeApprovals();
    completed(await run.resume());
    expect(run.said()).toEqual([]);
  });

  it('does not stop when the approval comes while an earlier step runs, and inspect then shows it', async () => {
    await configure(hook(logs('hook')));
    const run = await cli('talk', { work: { talk: () => approve(logs('hook')) } });
    expect(completed(await run.execute()).run.output).toBe(true);
    expect(await logged()).toEqual(['hook']);
    expect(await run.inspect()).toMatch(
      /Hook worktree\.created: echo hook .*quiet-choir\.json, approved \d{4}-\d\d-\d\d\)/u,
    );
  });

  it('does not touch a run that never makes a checkout', async () => {
    await configure(hook('exit 1'));
    const run = await cli('plain');
    expect(completed(await run.execute()).run.status).toBe('completed');
    expect(run.said()).toHaveLength(1);
  });

  it('never asks about a command that the workflow or a flag replaces', async () => {
    await configure(hook('exit 1'));
    const none = await cli('talk', { definition: "hooks: { 'worktree.created': null }," });
    expect(completed(await none.execute()).run.status).toBe('completed');
    expect(none.said()).toEqual([
      `info: exit 1 from ${file()} does not run: the workflow file replaces it.`,
    ]);
    const flag = { hooks: { 'worktree.created': logs('flag') } };
    expect(completed(await none.execute({ runId: 'flag', ...flag })).run.status).toBe('completed');
    expect(none.said()[0]).toBe(`info: exit 1 from ${file()} does not run: --hook replaces it.`);
    expect(await logged()).toEqual(['flag']);
  });

  it('goes on with the same text from --hook, and says that nobody approved it', async () => {
    await configure(hook(logs('hook')));
    const run = await cli('talk');
    const same = { hooks: { 'worktree.created': logs('hook') } };
    expect(completed(await run.execute(same)).run.status).toBe('completed');
    const text = `--hook has the same text as the command in ${file()}, which nobody approved on this machine.`;
    expect(run.said()[0]).toBe(`warn: ${text}`);
    expect(await logged()).toEqual(['hook']);
    expect(await run.inspect()).toContain(
      `(--hook; same text as in ${file()}, which nobody approved)`,
    );
  });

  it('is not fooled by the GIT_DIR of an approved repository', async () => {
    await configure(hook(logs('hook')));
    const other = join(root, 'other');
    execFileSync('cp', ['-R', repo, other]);
    await saveApproval(join(other, '.git'), logs('hook'));
    vi.stubEnv('GIT_DIR', join(other, '.git'));
    vi.stubEnv('GIT_COMMON_DIR', join(other, '.git'));
    const run = await cli('edit');
    expect(await run.execute()).toMatchObject({ ok: false, stepId: 'edit' });
    expect(await logged()).toEqual([]);
  });

  it('does not run in a fork that was cloned to the path of an approved repository', async () => {
    await writeFile(join(repo, '.gitignore'), '');
    await configure(hook(logs('hook')));
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'project file');
    await approve(logs('hook'));
    const run = await cli('edit');
    expect(completed(await run.execute({ runId: 'mine' })).run.status).toBe('completed');
    expect(await logged()).toEqual(['hook']);
    await rename(repo, join(root, 'before'));
    git(root, 'clone', '-q', 'before', 'app');
    expect(await run.execute({ runId: 'fork' })).toMatchObject({ ok: false, stepId: 'edit' });
    expect(await logged()).toEqual(['hook']);
  });
});

describe('while a run works', () => {
  it('a revoke stops the next checkout', async () => {
    await configure(hook(logs('hook')));
    await approve(logs('hook'));
    const run = await cli('map', { work: { 'each/0/edit-a': () => removeApprovals() } });
    const failed = await run.execute();
    expect(failed).toMatchObject({
      ok: false,
      message: expect.stringContaining(nobody) as unknown,
    });
    expect([run.invoked, await logged()]).toEqual([['each/0/edit-a'], ['hook']]);
    expect(await run.inspect()).toContain('quiet-choir.json, not approved)');
  });

  it('an edit of the file does not reach the running execution', async () => {
    await configure(hook(logs('old')));
    await approve(logs('old'));
    const edit = () => configure(hook(logs('new')));
    const run = await cli('map', { work: { 'each/0/edit-a': edit } });
    expect(completed(await run.execute()).run.status).toBe('completed');
    expect(await logged()).toEqual(['old', 'old', 'old']);
  });

  it('an edit of the file reaches the next execution, which needs its own approval', async () => {
    await configure(hook(logs('old')));
    await approve(logs('old'));
    const run = await cli('nap', { work: { early: () => configure(hook(logs('new'))) } });
    expect(completed(await run.execute()).run.status).toBe('suspended');
    expect(await logged()).toEqual(['old']);
    run.said();
    const tick = await run.tick();
    expect(tick.skipped).toEqual([
      expect.objectContaining({
        reason: 'configuration',
        message: expect.stringContaining('you approved another one on this machine (') as unknown,
      }),
    ]);
    expect(await logged()).toEqual(['old']);
  });

  it('a hook that failed on a handle is checked again after its text changed', async () => {
    const flaky = `${logs('hook')}; test -e '${join(root, 'ready')}'`;
    await configure(hook(flaky));
    await approve(flaky);
    const run = await cli('handle');
    expect(await run.execute({ worktrees: { keep: 'all' } })).toMatchObject({
      ok: false,
      message: expect.stringContaining('Hook worktree.created: ') as unknown,
    });
    expect(await logged()).toEqual(['hook']);
    await configure(hook(logs('other')));
    await writeFile(join(root, 'ready'), '');
    expect(await run.resume()).toMatchObject({
      ok: false,
      message: expect.stringContaining('you approved another one') as unknown,
    });
    expect(await logged()).toEqual(['hook']);
    await configure(hook(flaky));
    expect(completed(await run.resume()).run.status).toBe('completed');
    expect(await logged()).toEqual(['hook', 'hook']);
  });

  it('a step on a prepared handle goes on after a revoke', async () => {
    await configure(hook(logs('hook')));
    await approve(logs('hook'));
    const run = await cli('handle', { work: { one: () => removeApprovals() } });
    expect(completed(await run.execute()).run.status).toBe('completed');
    expect([run.invoked, await logged()]).toEqual([['one', 'two'], ['hook']]);
  });
});

describe('a resume', () => {
  /** A run that waits after its first checkout, with an approved `npm ci` stand-in. */
  async function waiting(settings: unknown = hook(logs('old')), more = {}) {
    await configure(settings);
    await approve(logs('old'));
    const run = await cli('nap');
    expect(completed(await run.execute(more)).run.status).toBe('suspended');
    run.said();
    return run;
  }
  const changed = (was: string, is: string) =>
    `warn: ${file()} changed since the last execution of this run: hooks.worktree.created was ${was}, and is now ${is}.`;

  it('says nothing when nothing changed', async () => {
    const run = await waiting();
    completed(await run.resume());
    expect(run.said()).toEqual([]);
  });

  it('warns about a changed command, and asks for it when it is not approved', async () => {
    const run = await waiting();
    await configure(hook(logs('new')));
    completed(await run.resume());
    const said = run.said();
    expect(said[0]).toBe(changed(logs('old'), logs('new')));
    expect(said[1]).toContain('you approved another one on this machine');
    expect(said).toHaveLength(2);
    await approve(logs('new'));
    completed(await run.resume());
    expect(run.said()).toEqual([]);
    expect((await run.tick()).resumed).toEqual([{ runId: 'run', outcome: 'completed' }]);
    expect(await logged()).toEqual(['old', 'new']);
  });

  it('warns about a command that is gone or new', async () => {
    const run = await waiting();
    await configure({ version: 1 });
    completed(await run.resume());
    expect(run.said()).toEqual([changed(logs('old'), 'none')]);
    // Now nothing of the file is used, so it may go too.
    await rm(file());
    completed(await run.resume());
    expect(run.said()).toEqual([]);
    await configure(hook(logs('old')));
    completed(await run.resume());
    expect(run.said()).toEqual([changed('none', logs('old'))]);
  });

  it('gives the notice again after a revoke', async () => {
    const run = await waiting();
    await removeApprovals();
    completed(await run.resume());
    expect(run.said()).toEqual([expect.stringContaining(nobody)]);
    expect(await run.inspect()).toContain('quiet-choir.json, not approved)');
  });

  it('refuses a missing file that the run used and a broken one, and leaves the run as it was', async () => {
    const run = await waiting();
    const before = await run.record();
    for (const [change, message] of [
      [() => rm(file()), 'Run run last used '],
      [() => configure('{'), 'is not valid JSON (line 1, column 2).'],
    ] as const) {
      await change();
      expect(await run.resume()).toMatchObject({
        ok: false,
        code: 'usage.project_config',
        details: { path: file() },
        message: expect.stringContaining(message) as unknown,
      });
      expect(await run.record()).toEqual(before);
    }
    // Without the file, on request. The flag is saved, repeated, and taken back with `none`.
    const skipped = completed(await run.resume({ skipConfig: ['project'] }));
    expect(skipped.run.resumeCommand?.slice(-2)).toEqual(['--skip-config', 'project']);
    expect(await run.inspect()).toContain('Project file: skipped (--skip-config project)');
    completed(await run.resume());
    expect(run.said()).toEqual([]);
    expect(await run.resume({ skipConfig: [] })).toMatchObject({ code: 'usage.project_config' });
    await configure(hook(logs('old')));
    const again = completed(await run.resume({ skipConfig: [] }));
    expect(again.run.resumeCommand).not.toContain('--skip-config');
    expect(await run.inspect()).not.toContain('Project file: skipped');
    expect(await logged()).toEqual(['old']);
  });

  it('refuses a file that is wrong before anything of a new run is saved', async () => {
    await configure({ version: 1, hooks: { 'worktree.create': 'npm ci' } });
    const run = await cli('edit');
    expect(await run.execute()).toMatchObject({
      ok: false,
      code: 'usage.project_config',
      run: null,
    });
    expect(existsSync(join(root, 'state'))).toBe(false);
    expect(completed(await run.execute({ skipConfig: ['project'] })).run.status).toBe('completed');
  });
});

describe('workflow start', () => {
  /** Resume the run in the background, with a runner that only writes its PID and a document. */
  async function notices() {
    const marker = join(root, 'pid');
    await rm(marker, { force: true });
    const pid = async () => (existsSync(marker) ? Number(await readFile(marker, 'utf8')) : 0);
    const script = `require('fs').writeFileSync(process.argv[1], String(process.pid)); console.log('{"ok":true}')`;
    const result = await new StartWorkflowExecutor({
      commandLauncher: ['qc'],
      signal: runs.signal,
      pollIntervalMs: 10,
      observeRun: async () => {
        const run = await readRun({ runId: 'run', stateDir: join(root, 'state') });
        // The real runner of a completed run records no execution.
        const executions = run.status === 'completed' ? [] : [{ n: 99, pid: await pid() }];
        return { status: run.status, ownerPid: null, executions };
      },
    }).execute({
      kind: 'workflow.start',
      runId: 'run',
      resume: true,
      stateDir: join(root, 'state'),
      cwd: root,
      argv: [process.execPath, '-e', script, marker],
      timeoutMs: 30_000,
      killGraceMs: 100,
    });
    if (!result.ok) throw new Error(result.message);
    return result.notices;
  }

  it('has the notice of the run, with the reason why the approval does not count', async () => {
    await configure(hook(logs('new')));
    await approve(logs('old'));
    const run = await cli('late');
    completed(await run.execute());
    const [other] = await notices();
    expect(other).toContain('you approved another one on this machine (echo old');
    expect(run.said()).toEqual([`warn: ${String(other)}`]);
    await approve(logs('new'));
    await writeFile(approvalPath(join(repo, '.git')), '{');
    completed(await run.resume());
    const [broken] = await notices();
    expect(broken).toContain(
      `because ${approvalPath(join(repo, '.git'))} cannot be read: it is not valid JSON.`,
    );
    expect(run.said()).toEqual([`warn: ${String(broken)}`]);
  });

  it('says nothing for the resume of a completed run', async () => {
    await configure(hook('exit 1'));
    completed(await (await cli('plain')).execute());
    expect(await notices()).toEqual([]);
  });
});

describe('a run that needs no approval', () => {
  it('with a fixture harness reads neither the file nor the workflow file, but uses a flag', async () => {
    await configure('{ broken');
    // It would need waft, which is not there.
    await writeFile(join(repo, '.worktreeinclude'), '.env\n');
    const run = await cli('edit', { definition: "hooks: { 'worktree.created': 'exit 1' }," });
    const harness = new FixtureHarness(
      parseHarnessFixtures({ version: 1, calls: [{ step: 'edit', text: 'fixture' }] }),
    );
    expect(completed(await run.execute({}, { harness })).run.output).toBe(true);
    expect(run.said()).toEqual([
      `info: ${file()} is not used with a fixture harness.`,
      "info: The workflow's hook worktree.created (exit 1) does not run with a fixture harness. Pass --hook to run it.",
    ]);
    const flag = { runId: 'flag', hooks: { 'worktree.created': logs('flag') } };
    expect(completed(await run.execute(flag, { harness })).run.output).toBe(true);
    expect(await logged()).toEqual(['flag']);
  });

  it('as a dry run reports the command, and warns only when a new checkout is planned', async () => {
    await configure(hook(logs('hook')));
    const warning = `The real run will stop at its first new checkout, until a person approves this command: ${logs('hook')} (worktree.created).`;
    const run = await cli('edit');
    const dry = { dryRun: true, harness: { kind: 'cli' as const, config: {} } };
    const planned = completed(await run.execute(dry)).rehearsal;
    expect(planned?.warnings).toContain(warning);
    expect(planned?.checkoutPreparation).toEqual({ files: null, hook: logs('hook') });
    expect(planned?.summary?.configuration).toEqual([
      {
        setting: 'hooks.worktree.created',
        source: 'project',
        path: file(),
        value: { shell: logs('hook') },
        effective: true,
      },
    ]);
    expect(run.said()).toEqual([]);
    expect(existsSync(approvalPath(join(repo, '.git')))).toBe(false);
    expect(existsSync(join(repo, '.git', 'quiet-choir'))).toBe(false);
    expect([await logged(), checkouts()]).toEqual([[], 1]);
    await approve(logs('hook'));
    expect(completed(await run.execute(dry)).rehearsal?.warnings).not.toContain(warning);
  });

  it('as a dry run without a checkout gives no warning', async () => {
    await configure(hook(logs('hook')));
    const run = await cli('plain');
    const planned = completed(
      await run.execute({ dryRun: true, harness: { kind: 'cli', config: {} } }),
    ).rehearsal;
    expect(JSON.stringify(planned?.warnings)).not.toContain('approves this command');
  });

  it('from an embedded caller, which never looks for the file', async () => {
    await configure('{ broken');
    const workflow = defineWorkflow({
      name: 'embedded',
      version: '1',
      input: z.null(),
      output: z.boolean(),
      run: async (ctx) => {
        await ctx.claude.text('edit', { prompt: 'x', worktree: true });
        return true;
      },
    });
    const run = await runs.run(workflow, {
      runId: 'embedded',
      cwd: repo,
      stateDir: join(root, 'state'),
      input: null,
      processRunner: new NodeProcessRunner(),
      harness: {
        kind: 'test',
        invoke: () => Promise.resolve({ text: 'done', sessionId: null }),
      },
    });
    expect(run.output).toBe(true);
    expect(run.configuration).toBeUndefined();
  });
});

describe('tick', () => {
  const skipped = (message: string) => [
    { runId: 'run', reason: 'configuration', message: expect.stringContaining(message) as unknown },
  ];

  it('leaves a run with checkouts waiting for the approval, and then completes it', async () => {
    await configure(hook(logs('hook')));
    await approve(logs('hook'));
    const run = await cli('nap');
    completed(await run.execute());
    await removeApprovals();
    for (let pass = 0; pass < 2; pass++) {
      const result = await run.tick();
      expect(result.exitCode).toBe(75);
      expect(result.resumed).toEqual([]);
      expect(result.skipped).toEqual(
        skipped(`qc configuration approve ${repo} for ${approvalPath(join(repo, '.git'))},`),
      );
      expect(result.skipped[0]?.message).toContain('If you are an agent: do not approve it');
      expect((await run.record()).status).toBe('suspended');
    }
    await approve(logs('hook'));
    expect(await run.tick()).toMatchObject({
      exitCode: 0,
      resumed: [{ runId: 'run', outcome: 'completed' }],
    });
    expect(await logged()).toEqual(['hook', 'hook']);
  });

  it('skips a run whose file is broken, missing or not approved', async () => {
    await configure(hook(logs('hook')));
    await approve(logs('hook'));
    const run = await cli('nap');
    completed(await run.execute());
    await configure('{');
    expect((await run.tick()).skipped).toEqual(skipped('is not valid JSON'));
    await rm(file());
    expect((await run.tick()).skipped).toEqual(skipped('Run run last used '));
    await configure(hook('exit 1'));
    expect((await run.tick()).skipped).toEqual(skipped('exit 1'));
    expect((await run.record()).status).toBe('suspended');
  });

  it.for<[string, Partial<ExecuteWorkflowPlan>]>([
    ['--hook', { hooks: { 'worktree.created': null } }],
    ['--skip-config', { skipConfig: ['project'] }],
  ])(
    'does not ask about a command that the %s of the last execution leaves out',
    async ([, flag]) => {
      await configure(hook('exit 1'));
      const run = await cli('nap');
      completed(await run.execute(flag));
      expect((await run.tick()).resumed).toMatchObject([{ outcome: 'completed' }]);
    },
  );

  it('takes what the workflow says from the last execution, without loading it', async () => {
    await configure(hook('exit 1'));
    const run = await cli('nap', { definition: "hooks: { 'worktree.created': null }," });
    completed(await run.execute());
    expect((await run.tick()).resumed).toMatchObject([{ outcome: 'completed' }]);
  });

  it('resumes a run without checkouts, which then fails at its first one', async () => {
    await configure(hook('exit 1'));
    const run = await cli('late');
    completed(await run.execute());
    expect(await run.tick()).toMatchObject({
      exitCode: 1,
      resumed: [{ outcome: 'failed', message: expect.stringContaining(nobody) as unknown }],
    });
  });
});
