import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import type * as fs from 'node:fs/promises';
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, expect, vi } from 'vitest';
import { z } from 'zod';

import { ThresholdLogger } from '../src/application/execution.js';
import { workflowExitCodes } from '../src/cli/workflow-errors.js';
import WorkflowPrune from '../src/commands/workflow/prune.js';
import { defineWorkflow, NodeProcessRunner, readRun } from '../src/index.js';
import { processIdentity } from '../src/processes/identity.js';
import { WorkflowExecutor } from '../src/workflow/loader/executor.js';
import { listRuns } from '../src/workflow/loader/inspection.js';
import type { PruneWorkflowPlan, WorkflowCommandResult } from '../src/workflow/loader/model.js';
import { pruneRuns, type PruneResult } from '../src/workflow/loader/prune.js';
import { defaultPruneStatuses } from '../src/workflow/loader/prune-selection.js';
import { answerPath, writeAnswer } from '../src/workflow/runtime/inbox.js';
import { formatArgv } from '../src/workflow/runtime/commands.js';
import { defaultStateDir } from '../src/workflow/runtime/paths.js';
import * as lockStore from '../src/workflow/runtime/store.js';
import { runBytes } from '../src/workflow/runtime/run-size.js';
import { WorktreeGit } from '../src/worktrees/git.js';
import { testInvocation } from './harness-invocation.js';
import { strandLock } from './strand-lock.js';
import { it as cliIt, type CapturedCommand } from './setup/cli-capture.js';
import type { RunScope } from './setup/state-dir.js';

// Pass through to the real rename, so a test can strand a lock between a retire's two renames.
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof fs>();
  return { ...actual, rename: vi.fn(actual.rename) };
});
const { rename: actualRename } = await vi.importActual<typeof fs>('node:fs/promises');

vi.mock('../src/workflow/runtime/store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof lockStore>();
  return { ...actual, lockRun: vi.fn(actual.lockRun) };
});
const actualLockStore = await vi.importActual<typeof lockStore>('../src/workflow/runtime/store.js');

const DEAD = 2_000_000_000;
const day = 86_400_000;
const processRunner = new NodeProcessRunner();
const executor = new WorkflowExecutor({ logger: new ThresholdLogger('silent', () => undefined) });

const it = cliIt.extend<{
  stateDir: string;
  /** The parent of `stateDir`, which also holds each test's projects and the default state root. */
  root: string;
}>({
  stateDir: async ({ stateDir }, use) => {
    const root = await realpath(stateDir);
    // The previous test's stubs go here, not at its teardown: a prune that a timed-out test left
    // behind must never see the real default state root.
    vi.unstubAllEnvs();
    vi.stubEnv('XDG_STATE_HOME', join(root, 'xdg'));
    vi.stubEnv('QUIET_CHOIR_STATE_DIR', undefined);
    await use(join(root, 'runs'));
  },
  root: [
    async ({ stateDir }, use) => {
      await use(dirname(stateDir));
    },
    { auto: true },
  ],
});

function plan(stateDir: string, overrides: Partial<PruneWorkflowPlan> = {}): PruneWorkflowPlan {
  return {
    kind: 'workflow.prune',
    stateDir,
    all: false,
    olderThanMs: null,
    statuses: defaultPruneStatuses,
    missingCwd: false,
    leftoverLaunches: false,
    refs: false,
    dryRun: false,
    ...overrides,
  };
}

async function prune(
  stateDir: string,
  runs: RunScope,
  overrides: Partial<PruneWorkflowPlan> = {},
): Promise<PruneResult> {
  const result: WorkflowCommandResult = await runs.track(
    executor.execute(plan(stateDir, overrides)),
  );
  if (!result.ok) throw new Error(`${result.code}: ${result.message}`);
  assert(result.kind === 'workflow.prune.result');
  return result;
}

const ids = (runs: readonly { readonly runId: string }[]) => runs.map((run) => run.runId);
const reasons = (result: PruneResult) =>
  Object.fromEntries(result.skipped.map((run) => [run.runId, [run.reason, run.code]]));

const local = <T>(value: T) => ({ input: null, schema: z.unknown(), run: () => value });

/** A completed run; `directory: null` uses the project's default state, which registers it. */
async function completedRun(
  stateDir: string,
  runs: RunScope,
  runId: string,
  cwd = dirname(stateDir),
  directory: string | null = stateDir,
): Promise<void> {
  const workflow = defineWorkflow({
    name: 'prune',
    version: '1',
    input: z.null(),
    output: z.unknown(),
    run: (ctx) => ctx.step('one', local(1)),
  });
  const options = {
    runId,
    cwd,
    input: null,
    ...(directory === null ? {} : { stateDir: directory }),
  };
  expect((await runs.run(workflow, options)).status).toBe('completed');
}

async function failedRun(
  stateDir: string,
  runs: RunScope,
  runId: string,
  cwd = dirname(stateDir),
): Promise<void> {
  const workflow = defineWorkflow({
    name: 'prune-failed',
    version: '1',
    input: z.null(),
    output: z.unknown(),
    run: () => Promise.reject(new Error('body failed')),
  });
  await expect(runs.run(workflow, { runId, stateDir, cwd, input: null })).rejects.toThrow(
    'body failed',
  );
}

async function suspendedRun(
  stateDir: string,
  runs: RunScope,
  runId: string,
  cwd = dirname(stateDir),
  directory: string | null = stateDir,
): Promise<void> {
  const workflow = defineWorkflow({
    name: 'prune-ask',
    version: '1',
    input: z.null(),
    output: z.unknown(),
    run: (ctx) => ctx.ask('gate', { prompt: 'Ship?', schema: z.boolean() }),
  });
  const options = {
    runId,
    cwd,
    input: null,
    ...(directory === null ? {} : { stateDir: directory }),
  };
  expect((await runs.run(workflow, options)).status).toBe('suspended');
}

async function failedWaitingRun(
  stateDir: string,
  runs: RunScope,
  runId: string,
  cwd = dirname(stateDir),
): Promise<void> {
  const workflow = defineWorkflow({
    name: 'prune-failed-waiting',
    version: '1',
    input: z.null(),
    output: z.unknown(),
    run: (ctx) =>
      Promise.all([
        ctx.ask('gate', { prompt: 'Ship?', schema: z.boolean() }),
        ctx.step('fail', {
          input: null,
          schema: z.null(),
          run: async () => {
            await delay(10);
            throw new Error('body failed');
          },
        }),
      ]),
  });
  await expect(runs.run(workflow, { runId, stateDir, cwd, input: null })).rejects.toThrow(
    'body failed',
  );
  expect((await readRun({ stateDir, runId })).steps['gate']?.status).toBe('waiting');
}

/** An unmigrated flat running record with no lock, which inspects as stale. */
async function staleRecord(stateDir: string, runId: string, cwd: string): Promise<void> {
  await mkdir(stateDir, { recursive: true });
  const time = '2026-01-01T00:00:00.000Z';
  await writeFile(
    join(stateDir, `${runId}.json`),
    JSON.stringify({
      formatVersion: 1,
      id: runId,
      workflow: { name: 'flat', version: '1', fingerprint: null },
      status: 'running',
      cwd,
      input: null,
      output: null,
      error: null,
      steps: {},
      createdAt: time,
      updatedAt: time,
    }),
  );
}

const legacyFixture = new URL('./fixtures/storage/v1.json', import.meta.url);

/** The captured format-1 run `legacy`, migrated as test/run-removal.test.ts does. */
async function migratedLegacy(stateDir: string, runs: RunScope): Promise<void> {
  await mkdir(join(stateDir, 'legacy.inbox'), { recursive: true });
  await writeFile(join(stateDir, 'legacy.json'), await readFile(legacyFixture, 'utf8'));
  await writeFile(join(stateDir, 'legacy.inbox', 'answer.json'), '{"value":true}');
  await writeFile(join(stateDir, 'legacy.cancel.json'), '{}');
  const definition = defineWorkflow({
    name: 'legacy-v1',
    version: '1',
    input: z.null(),
    output: z.string(),
    run: async (ctx) => {
      const value = await ctx.step('local', { input: null, schema: z.number(), run: () => 7 });
      const agent = await ctx.claude.text('agent', { prompt: 'legacy question' });
      await ctx.sleep('pause', 0);
      return `${String(value)}/${agent.output}`;
    },
  });
  await expect(
    runs.run(definition, {
      stateDir,
      runId: 'legacy',
      cwd: '/quiet-choir/legacy-project',
      input: null,
      resume: true,
      fingerprint: 'fixed-source',
      acceptCodeChange: true,
    }),
  ).rejects.toThrow('no pinned isolation mode');
  expect((await readRun({ stateDir, runId: 'legacy' })).formatVersion).toBe(7);
}

/** Rewrite a saved record's updatedAt, as a later save would, returning the new value. */
async function setUpdatedAt(
  stateDir: string,
  runId: string,
  updatedAt: string,
  directory = stateDir,
) {
  const run = await readRun({ stateDir: directory, runId });
  for (const name of ['run.json', 'journal.jsonl']) {
    const file = join(directory, runId, name);
    const text = await readFile(file, 'utf8').catch(() => undefined);
    if (text !== undefined) await writeFile(file, text.replaceAll(run.updatedAt, updatedAt));
  }
  expect((await readRun({ stateDir: directory, runId })).updatedAt).toBe(updatedAt);
  return updatedAt;
}
const daysAgo = (days: number) => new Date(Date.now() - days * day).toISOString();

function liveOwner(token: string): object {
  return {
    pid: process.pid,
    host: hostname(),
    token,
    osStartTime: processIdentity(process.pid)?.start ?? null,
  };
}

/** A lock directory in the style of test/unlock.test.ts. */
async function plant(path: string, files: { owner?: object; recovery?: object }): Promise<void> {
  await mkdir(path, { recursive: true });
  await writeFile(
    join(path, 'owner.json'),
    JSON.stringify(files.owner ?? { pid: DEAD, host: hostname(), token: 'old' }),
  );
  if (files.recovery) await writeFile(join(path, 'recovery.json'), JSON.stringify(files.recovery));
}

/** Every entry below `path` with its size, mode and modification time. */
async function snapshot(path: string): Promise<Record<string, string>> {
  const entries: Record<string, string> = {};
  for (const entry of await readdir(path, { recursive: true, withFileTypes: true }).catch(
    () => [],
  )) {
    const file = join(entry.parentPath, entry.name);
    const stat = await lstat(file);
    entries[file] = `${String(stat.size)} ${String(stat.mode)} ${String(stat.mtimeMs)}`;
  }
  return entries;
}

async function gone(path: string): Promise<boolean> {
  return lstat(path).then(
    () => false,
    () => true,
  );
}

function usageFailure(captured: CapturedCommand): void {
  expect(captured.error).toMatchObject({ oclif: { exit: 2 } });
  expect(JSON.parse(captured.stdout)).toMatchObject({
    ok: false,
    exitCode: workflowExitCodes['usage.flag'],
    error: { code: 'usage.flag' },
  });
}

describe('workflow prune selection', () => {
  it('filters by age and status, oldest first, and leaves the rest alone', async ({
    stateDir,
    runs,
  }) => {
    await completedRun(stateDir, runs, 'old-done');
    await failedRun(stateDir, runs, 'old-failed');
    await completedRun(stateDir, runs, 'fresh-done');
    await setUpdatedAt(stateDir, 'old-done', daysAgo(30));
    await setUpdatedAt(stateDir, 'old-failed', daysAgo(20));

    const failedOnly = await prune(stateDir, runs, {
      statuses: ['failed'],
      olderThanMs: 7 * day,
      dryRun: true,
    });
    expect(ids(failedOnly.removed)).toEqual(['old-failed']);
    expect(failedOnly.skipped).toEqual([]);

    const result = await prune(stateDir, runs, { olderThanMs: 7 * day });
    expect(result).toMatchObject({
      dryRun: false,
      stateDirs: [stateDir],
      filters: {
        olderThanMs: 7 * day,
        statuses: ['completed', 'failed', 'cancelled'],
        missingCwd: false,
        leftoverLaunches: false,
        all: false,
        refs: false,
      },
      skipped: [],
      leftoverLaunches: { removed: [], skipped: [] },
      tombstones: [],
      warnings: [],
    });
    expect(ids(result.removed)).toEqual(['old-done', 'old-failed']);
    expect(result.removed.map((run) => run.status)).toEqual(['completed', 'failed']);
    expect(result.bytes).toBe(result.removed.reduce((total, run) => total + run.bytes, 0));
    expect(await gone(join(stateDir, 'old-done'))).toBe(true);
    expect(await gone(join(stateDir, 'old-failed'))).toBe(true);
    expect((await readRun({ stateDir, runId: 'fresh-done' })).status).toBe('completed');

    const statusOnly = await prune(stateDir, runs, { statuses: ['completed'] });
    expect(ids(statusOnly.removed)).toEqual(['fresh-done']);
    expect(await readdir(stateDir)).toEqual(['.gitignore']);
  });

  it('never selects an active, waiting, queued, locked or recovering run, even when every filter matches', async ({
    root,
    stateDir,
    runs,
    cli,
  }) => {
    const project = join(root, 'project');
    await mkdir(project);
    await suspendedRun(stateDir, runs, 'asked', project);
    await staleRecord(stateDir, 'stale', project);
    await failedWaitingRun(stateDir, runs, 'waiting', project);
    await completedRun(stateDir, runs, 'queued', project);
    await mkdir(join(stateDir, 'queued', 'inbox'), { recursive: true });
    await writeFile(join(stateDir, 'queued', 'inbox', 'gate.answer.json'), '{"value":true}');
    await completedRun(stateDir, runs, 'locked', project);
    await plant(join(stateDir, 'locked', 'lock'), { owner: liveOwner('live') });
    await completedRun(stateDir, runs, 'recovering', project);
    await plant(join(stateDir, 'recovering', 'lock'), { recovery: liveOwner('rec') });
    await completedRun(stateDir, runs, 'displaced', project);
    const tombstone = join(stateDir, 'displaced', `lock.1.${randomUUID()}.gone`);
    await plant(tombstone, { owner: liveOwner('aside') });
    await completedRun(stateDir, runs, 'plain', project);
    await rm(project, { recursive: true });
    const everyFilter = { olderThanMs: 0, missingCwd: true };

    const before = await snapshot(root);
    const preview = await prune(stateDir, runs, { ...everyFilter, dryRun: true });
    expect(await snapshot(root)).toEqual(before);
    expect(preview.warnings).toEqual([]);
    const observed = await listRuns({ stateDir });
    expect(
      Object.fromEntries(
        observed.runs
          .filter((run) => run.id === 'asked' || run.id === 'stale')
          .map((run) => [run.id, run.status]),
      ),
    ).toEqual({ asked: 'suspended', stale: 'stale' });
    expect(ids(preview.removed)).toEqual(['plain']);
    expect(reasons(preview)).toEqual({
      waiting: ['waiting', 'run.active'],
      queued: ['queued-answer', null],
      locked: ['locked', 'run.locked'],
      recovering: ['locked', 'run.locked'],
      displaced: ['locked', 'run.locked'],
    });
    const queued = preview.skipped.find((run) => run.runId === 'queued');
    expect(queued?.message).toContain(`quiet-choir workflow rm queued --state-dir ${stateDir}.`);
    expect(queued?.message).not.toContain('--force');
    expect(preview.skipped.find((run) => run.runId === 'waiting')?.message).toContain(
      `quiet-choir workflow rm waiting --state-dir ${stateDir} --force.`,
    );
    expect(preview.skipped.find((run) => run.runId === 'locked')).toMatchObject({
      details: { kind: 'primary', role: 'owner', state: 'alive' },
    });
    expect(preview.skipped.find((run) => run.runId === 'displaced')).toMatchObject({
      details: { role: 'displaced', pid: process.pid, state: 'alive', tombstone },
    });

    // Through the command: the same selection, and the protected runs stay on disk.
    const captured = await cli.run(WorkflowPrune, [
      '--status',
      'completed,failed',
      '--status',
      'cancelled',
      '--older-than',
      '0s',
      '--missing-cwd',
      '--state-dir',
      stateDir,
      '--json',
    ]);
    expect(captured.error).toBeUndefined();
    const document = JSON.parse(captured.stdout) as PruneResult & { kind: string };
    expect(document.kind).toBe('workflow.prune.result');
    expect(ids(document.removed)).toEqual(['plain']);
    expect(Object.keys(reasons(document)).sort()).toEqual([
      'displaced',
      'locked',
      'queued',
      'recovering',
      'waiting',
    ]);
    for (const runId of [
      'asked',
      'stale',
      'waiting',
      'queued',
      'locked',
      'recovering',
      'displaced',
    ])
      expect((await readRun({ stateDir, runId })).id).toBe(runId);
    expect(await gone(join(stateDir, 'plain'))).toBe(true);
    expect(await gone(tombstone)).toBe(false);
    // Statuses that only a direct caller could pass are refused before any I/O.
    const refused = await executor.execute(
      plan(stateDir, { statuses: ['running' as 'completed'] }),
    );
    assert(!refused.ok);
    expect(refused.code).toBe('usage.flag');
  });

  it('starts every rm suggestion with the launcher, and defaults to quiet-choir', async ({
    stateDir,
    runs,
  }) => {
    const launcher = [process.execPath, '/abs/bin/run.js'];
    await suspendedRun(stateDir, runs, 'asked');
    await failedWaitingRun(stateDir, runs, 'waiting');
    await completedRun(stateDir, runs, 'queued');
    await mkdir(join(stateDir, 'queued', 'inbox'), { recursive: true });
    await writeFile(join(stateDir, 'queued', 'inbox', 'gate.answer.json'), '{"value":true}');
    const selection = plan(stateDir, {
      // Only a direct caller can name a non-terminal status; it reaches prune's active protection.
      statuses: ['completed', 'failed', 'suspended' as 'completed'],
      dryRun: true,
    });
    const messages = async (live?: { commandLauncher: readonly string[] }) => {
      const outcome = await pruneRuns(selection, processRunner, live);
      assert(outcome.kind === 'done');
      return Object.fromEntries(outcome.result.skipped.map((run) => [run.runId, run.message]));
    };
    const rm = (program: readonly string[], runId: string, ...flags: string[]) =>
      `${formatArgv([...program, 'workflow', 'rm', runId, '--state-dir', stateDir, ...flags])}.`;

    const bare = await messages();
    expect(bare['asked']).toContain(rm(['quiet-choir'], 'asked', '--force'));
    expect(bare['waiting']).toContain(rm(['quiet-choir'], 'waiting', '--force'));
    expect(bare['queued']).toContain(rm(['quiet-choir'], 'queued'));
    const launched = await messages({ commandLauncher: launcher });
    expect(launched['asked']).toContain(rm(launcher, 'asked', '--force'));
    expect(launched['waiting']).toContain(rm(launcher, 'waiting', '--force'));
    expect(launched['queued']).toContain(rm(launcher, 'queued'));
    for (const message of Object.values(launched))
      expect(message).not.toContain('quiet-choir workflow');
  });

  it('does not count consumed or quarantined deliveries as queued answers', async ({
    root,
    stateDir,
    runs,
  }) => {
    const workflow = defineWorkflow({
      name: 'prune-answered',
      version: '1',
      input: z.null(),
      output: z.unknown(),
      run: (ctx) => ctx.ask('gate', { prompt: 'Ship?', schema: z.boolean() }),
    });
    for (const runId of ['answered', 'stray']) {
      expect((await runs.run(workflow, { runId, stateDir, cwd: root, input: null })).status).toBe(
        'suspended',
      );
      await writeAnswer({ stateDir, runId, stepId: 'gate', value: true });
      const resumed = await runs.run(workflow, {
        runId,
        stateDir,
        cwd: root,
        input: null,
        resume: true,
      });
      expect(resumed.status).toBe('completed');
      // The owner leaves the consumed delivery in the inbox.
      expect(await gone(answerPath(stateDir, runId, 'gate'))).toBe(false);
    }
    await writeFile(
      `${answerPath(stateDir, 'answered', 'gate')}.rejected.00000000-0000-4000-8000-000000000000.json`,
      '{}',
    );
    await writeFile(join(stateDir, 'stray', 'inbox', 'unknown.json'), '{}');
    const result = await prune(stateDir, runs, { statuses: ['completed'] });
    expect(ids(result.removed)).toEqual(['answered']);
    expect(reasons(result)).toEqual({ stray: ['queued-answer', null] });
    expect(result.skipped[0]?.details).toEqual({ queuedAnswers: 1 });
  });

  it('lists missing-cwd runs with their bytes in a dry run, then removes them through rm', async ({
    root,
    stateDir,
    runs,
  }) => {
    const project = join(root, 'deleted-project');
    await mkdir(project);
    await completedRun(stateDir, runs, 'lost', project);
    for (const [name, value] of [
      ['attempts/one/1.jsonl', 'transcript\n'],
      ['artifacts/one/1/report.txt', 'artifact'],
    ] as const) {
      await mkdir(join(stateDir, 'lost', name, '..'), { recursive: true });
      await writeFile(join(stateDir, 'lost', name), value);
    }
    await rm(project, { recursive: true });
    await migratedLegacy(stateDir, runs);
    // The fixture's queued answer would protect it; without it the run qualifies.
    await rm(join(stateDir, 'legacy.inbox', 'answer.json'));
    await completedRun(stateDir, runs, 'kept');
    const bytes = {
      lost: await runBytes(stateDir, 'lost'),
      legacy: await runBytes(stateDir, 'legacy'),
    };

    const before = await snapshot(root);
    const preview = await prune(stateDir, runs, { missingCwd: true, dryRun: true });
    expect(await snapshot(root)).toEqual(before);
    expect(preview.skipped).toEqual([]);
    expect(Object.fromEntries(preview.removed.map((run) => [run.runId, run.bytes]))).toEqual(bytes);
    expect(preview.bytes).toBe(bytes.lost + bytes.legacy);
    expect(preview.removed.find((run) => run.runId === 'legacy')).toMatchObject({
      cwd: '/quiet-choir/legacy-project',
      paths: expect.arrayContaining([
        join(stateDir, 'legacy'),
        join(stateDir, 'legacy.json'),
        join(stateDir, 'legacy.json.v1'),
        join(stateDir, 'legacy.cancel.json'),
      ]) as unknown,
    });

    const result = await prune(stateDir, runs, { missingCwd: true });
    expect(Object.fromEntries(result.removed.map((run) => [run.runId, run.bytes]))).toEqual(bytes);
    for (const name of [
      'lost',
      'legacy',
      'legacy.json',
      'legacy.json.v1',
      'legacy.cancel.json',
      'legacy.inbox',
      'legacy.json.lock',
    ])
      expect(await gone(join(stateDir, name))).toBe(true);
    expect((await readdir(stateDir)).sort()).toEqual(['.gitignore', 'kept']);
  });

  it('covers every registered project with --all, reporting a refused run and exiting 0', async ({
    root,
    stateDir,
    runs,
    cli,
  }) => {
    const first = join(root, 'first');
    const second = join(root, 'second');
    await mkdir(first);
    await mkdir(second);
    const firstRuns = defaultStateDir(first);
    const secondRuns = defaultStateDir(second);
    await completedRun(stateDir, runs, 'first-done', first, null);
    await completedRun(stateDir, runs, 'first-held', first, null);
    await plant(join(firstRuns, 'first-held', 'lock'), { owner: liveOwner('live') });
    await completedRun(stateDir, runs, 'second-done', second, null);
    await suspendedRun(stateDir, runs, 'elsewhere');
    // The command's own container is empty; --all reaches both registered projects.
    vi.stubEnv('QUIET_CHOIR_STATE_DIR', join(root, 'empty'));

    const captured = await cli.run(WorkflowPrune, ['--all', '--status', 'completed', '--json']);
    expect(captured.error).toBeUndefined();
    expect(captured.exitCode).toBeUndefined();
    const document = JSON.parse(captured.stdout) as PruneResult;
    expect(document.stateDirs[0]).toBe(join(root, 'empty'));
    expect(document.stateDirs.slice(1).sort()).toEqual([firstRuns, secondRuns].sort());
    expect(ids(document.removed).sort()).toEqual(['first-done', 'second-done']);
    expect(document.skipped).toMatchObject([
      {
        runId: 'first-held',
        stateDir: firstRuns,
        reason: 'locked',
        code: 'run.locked',
        message: expect.stringContaining('is alive') as unknown,
      },
    ]);
    expect((await readRun({ stateDir: firstRuns, runId: 'first-held' })).id).toBe('first-held');
    expect(await gone(join(secondRuns, 'second-done'))).toBe(true);
    // A runs container outside the registered projects is not scanned.
    expect((await readRun({ stateDir, runId: 'elsewhere' })).status).toBe('suspended');

    const text = await cli.run(WorkflowPrune, ['--all', '--status', 'completed', '--dry-run']);
    expect(text.error).toBeUndefined();
    expect(text.stdout).toMatch(/^Would remove 0 runs \(0 B\); skipped 1\./u);
    expect(text.stdout).toContain('Skipped first-held completed');
  });
});

describe('workflow prune removal', () => {
  it('reports a refusal at removal time as skipped and still removes later runs', async ({
    stateDir,
    runs,
  }) => {
    await completedRun(stateDir, runs, 'first');
    await completedRun(stateDir, runs, 'second');
    await completedRun(stateDir, runs, 'third');
    await setUpdatedAt(stateDir, 'first', daysAgo(3));
    await setUpdatedAt(stateDir, 'second', daysAgo(2));
    let changed = '';
    const outcome = await pruneRuns(plan(stateDir, { statuses: ['completed'] }), processRunner, {
      beforeLock: async (runId) => {
        if (runId === 'first')
          await plant(join(stateDir, 'first', 'lock'), { owner: liveOwner('late') });
        if (runId === 'second') changed = await setUpdatedAt(stateDir, 'second', daysAgo(1));
      },
    });
    assert(outcome.kind === 'done');
    const { result } = outcome;
    expect(ids(result.removed)).toEqual(['third']);
    expect(reasons(result)).toEqual({
      first: ['locked', 'run.locked'],
      second: ['changed', 'run.exists'],
    });
    expect(result.skipped.find((run) => run.runId === 'second')).toMatchObject({
      message: expect.stringContaining('changed after prune selected it') as unknown,
      details: { updatedAt: changed },
    });
    expect((await readRun({ stateDir, runId: 'first' })).id).toBe('first');
    expect((await readRun({ stateDir, runId: 'second' })).updatedAt).toBe(changed);
    expect(await gone(join(stateDir, 'third'))).toBe(true);
  });

  it('skips a run that changed after listing in a dry run, as a real prune would', async ({
    stateDir,
    runs,
  }) => {
    await completedRun(stateDir, runs, 'first');
    await setUpdatedAt(stateDir, 'first', daysAgo(2));
    const before = (await readRun({ stateDir, runId: 'first' })).updatedAt;
    const changed = daysAgo(1);
    // The clock is read after listing and before removal: the seam that sits between them.
    const now = () => {
      for (const name of ['run.json', 'journal.jsonl']) {
        const file = join(stateDir, 'first', name);
        try {
          writeFileSync(file, readFileSync(file, 'utf8').replaceAll(before, changed));
        } catch {
          // A record without that file has nothing to rewrite.
        }
      }
      return Date.now();
    };
    const outcome = await pruneRuns(
      plan(stateDir, { statuses: ['completed'], dryRun: true }),
      processRunner,
      {
        now,
      },
    );
    assert(outcome.kind === 'done');
    expect(outcome.result.removed).toEqual([]);
    expect(reasons(outcome.result)).toEqual({ first: ['changed', 'run.exists'] });
    expect((await readRun({ stateDir, runId: 'first' })).updatedAt).toBe(changed);
  });

  it('stops between removals on a signal and reports the runs removed so far', async ({
    stateDir,
    runs,
  }) => {
    await completedRun(stateDir, runs, 'first');
    await completedRun(stateDir, runs, 'second');
    await setUpdatedAt(stateDir, 'first', daysAgo(2));
    const controller = new AbortController();
    const outcome = await pruneRuns(plan(stateDir, { statuses: ['completed'] }), processRunner, {
      signal: controller.signal,
      beforeLock: (runId) => {
        if (runId === 'second') controller.abort();
      },
    });
    assert(outcome.kind === 'interrupted');
    expect(ids(outcome.removed)).toEqual(['first']);
    expect((await readRun({ stateDir, runId: 'second' })).id).toBe('second');

    const aborted = new WorkflowExecutor({
      logger: new ThresholdLogger('silent', () => undefined),
      signal: AbortSignal.abort(),
    });
    const failure = await aborted.execute(plan(stateDir, { statuses: ['completed'] }));
    assert(!failure.ok);
    expect(failure).toMatchObject({
      code: 'workflow.interrupted',
      details: { removed: [], roots: [], unfinishedRemovals: [] },
    });
    expect((await readRun({ stateDir, runId: 'second' })).id).toBe('second');
  });

  it('sweeps a dead rm tombstone in a scanned container', async ({ stateDir, runs }) => {
    await completedRun(stateDir, runs, 'young');
    const tombstone = join(
      stateDir,
      `.old.${String(DEAD)}.00000000-0000-4000-8000-000000000000.removing`,
    );
    await mkdir(join(tombstone, 'journal'), { recursive: true });
    const preview = await prune(stateDir, runs, { olderThanMs: 7 * day, dryRun: true });
    expect(preview).toMatchObject({ removed: [], skipped: [], tombstones: [tombstone] });
    expect(await gone(tombstone)).toBe(false);
    const result = await prune(stateDir, runs, { olderThanMs: 7 * day });
    expect(result).toMatchObject({ removed: [], tombstones: [tombstone] });
    expect(await gone(tombstone)).toBe(true);
    expect((await readRun({ stateDir, runId: 'young' })).id).toBe('young');
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'fails the command when a scanned container cannot be read',
    async ({ stateDir, runs }) => {
      await completedRun(stateDir, runs, 'done');
      await chmod(stateDir, 0o000);
      try {
        const failure = await executor.execute(plan(stateDir, { statuses: ['completed'] }));
        assert(!failure.ok);
        expect(failure.code).toBe('workflow.storage');
      } finally {
        await chmod(stateDir, 0o755);
      }
      expect((await readRun({ stateDir, runId: 'done' })).id).toBe('done');
    },
  );
});

describe('workflow prune and interrupted flat-run removals', () => {
  /**
   * What an rm of an unmigrated flat run leaves when it crashes after deleting the flat file:
   * `<runId>/` with its primary lock, the legacy guard and a backup, both locks owned by a dead
   * process (ADR 0061).
   */
  async function interruptedRemoval(
    stateDir: string,
    runId: string,
    directory = stateDir,
  ): Promise<string> {
    await plant(join(directory, runId, 'lock'), {});
    await plant(join(directory, `${runId}.json.lock`), {});
    await writeFile(join(directory, `${runId}.json.v1`), '{}');
    return join(directory, runId);
  }

  it('finishes one even when no run matches the filters, after a preview that changes nothing', async ({
    stateDir,
    runs,
    cli,
  }) => {
    await completedRun(stateDir, runs, 'young');
    const leftover = await interruptedRemoval(stateDir, 'ghost');
    const before = await snapshot(stateDir);
    const preview = await prune(stateDir, runs, { olderThanMs: 7 * day, dryRun: true });
    expect(preview).toMatchObject({
      removed: [],
      skipped: [],
      unfinishedRemovals: [leftover],
      warnings: [],
    });
    const text = await cli.run(WorkflowPrune, [
      '--older-than',
      '7d',
      '--state-dir',
      stateDir,
      '--dry-run',
    ]);
    expect(text.error).toBeUndefined();
    expect(text.stdout).toContain(`Unfinished removal: ${leftover}`);
    expect(await snapshot(stateDir)).toEqual(before);

    const result = await prune(stateDir, runs, { olderThanMs: 7 * day });
    expect(result).toMatchObject({ removed: [], unfinishedRemovals: [leftover], warnings: [] });
    expect((await readdir(stateDir)).sort()).toEqual(['.gitignore', 'young']);
    expect((await readRun({ stateDir, runId: 'young' })).id).toBe('young');
    expect((await prune(stateDir, runs, { olderThanMs: 7 * day })).unfinishedRemovals).toEqual([]);
  });

  it('reports a finished one in the text output', async ({ stateDir, cli }) => {
    const leftover = await interruptedRemoval(stateDir, 'ghost');
    const text = await cli.run(WorkflowPrune, ['--status', 'completed', '--state-dir', stateDir]);
    expect(text.error).toBeUndefined();
    expect(text.stdout).toContain(`Finished interrupted removal: ${leftover}`);
    expect(await gone(leftover)).toBe(true);
  });

  it('neither touches nor lists one that a live owner holds', async ({ stateDir, runs }) => {
    await interruptedRemoval(stateDir, 'held');
    await rm(join(stateDir, 'held', 'lock'), { recursive: true });
    await plant(join(stateDir, 'held', 'lock'), { owner: liveOwner('creating') });
    const before = await snapshot(stateDir);
    for (const dryRun of [true, false]) {
      const result = await prune(stateDir, runs, { statuses: ['completed'], dryRun });
      expect(result).toMatchObject({ unfinishedRemovals: [], warnings: [] });
    }
    expect(await snapshot(stateDir)).toEqual(before);
  });

  it('warns when finishing one leaves a live lock aside, naming where it is kept', async ({
    stateDir,
    runs,
  }) => {
    const leftover = await interruptedRemoval(stateDir, 'raced');
    const [displaced, third] = ['displaced', 'third'].map((token) =>
      JSON.stringify(liveOwner(token)),
    ) as [string, string];
    const lock = join(leftover, 'lock');
    const restore = strandLock(vi.mocked(rename), actualRename, lock, { displaced, third });
    let result: PruneResult;
    try {
      result = await prune(stateDir, runs, { statuses: ['completed'] });
    } finally {
      restore();
    }
    const [name] = (await readdir(leftover)).filter((entry) => entry.endsWith('.gone'));
    const tombstone = join(leftover, name ?? 'no tombstone');
    expect(result).toMatchObject({ unfinishedRemovals: [], skipped: [] });
    expect(result.warnings).toEqual([
      expect.stringContaining(`Could not finish the interrupted removal of ${leftover}: Run raced`),
    ]);
    expect(result.warnings[0]).toContain(`stays at ${tombstone};`);
    expect(await readFile(join(tombstone, 'owner.json'), 'utf8')).toBe(displaced);
    expect(await readFile(join(lock, 'owner.json'), 'utf8')).toBe(third);
  });

  it('warns that a displaced live lock keeps one, in a dry run too', async ({ stateDir, runs }) => {
    const leftover = await interruptedRemoval(stateDir, 'kept');
    const tombstone = join(leftover, `lock.1.${randomUUID()}.gone`);
    await plant(tombstone, { owner: liveOwner('displaced') });
    const before = await snapshot(stateDir);
    for (const dryRun of [true, false]) {
      const result = await prune(stateDir, runs, { statuses: ['completed'], dryRun });
      expect(result).toMatchObject({ unfinishedRemovals: [], skipped: [] });
      expect(result.warnings).toEqual([
        expect.stringContaining(
          `Could not finish the interrupted removal of ${leftover}: A lock of run kept was moved aside to ${tombstone}, `,
        ),
      ]);
    }
    expect(await snapshot(stateDir)).toEqual(before);
  });

  it('skips one that became a run before the lock, keeping the run', async ({ root, stateDir }) => {
    const leftover = await interruptedRemoval(stateDir, 'raced');
    const outcome = await pruneRuns(plan(stateDir, { statuses: ['completed'] }), processRunner, {
      beforeLock: async (runId) => {
        if (runId === 'raced') await staleRecord(stateDir, 'raced', root);
      },
    });
    assert(outcome.kind === 'done');
    expect(outcome.result).toMatchObject({ unfinishedRemovals: [], warnings: [] });
    expect((await readRun({ stateDir, runId: 'raced' })).id).toBe('raced');
    // The run's record is a flat file, so recovering the dead lock leaves `<runId>/` empty.
    expect(await gone(leftover)).toBe(true);
  });

  it('reports the warnings of a finished one, which stays listed', async ({ stateDir, runs }) => {
    const leftover = await interruptedRemoval(stateDir, 'ghost');
    vi.mocked(lockStore.lockRun).mockImplementation(async (...args) => {
      const release = await actualLockStore.lockRun(...args);
      return Object.assign(
        async () => {
          await release();
          throw new Error('injected EACCES');
        },
        {
          trackProcess: release.trackProcess.bind(release),
          releaseOwner: release.releaseOwner.bind(release),
        },
      );
    });
    try {
      const result = await prune(stateDir, runs, { statuses: ['completed'] });
      expect(result.unfinishedRemovals).toEqual([leftover]);
      expect(result.warnings).toEqual([
        expect.stringContaining('Removed the run but could not release'),
      ]);
      expect(result.warnings[0]).toContain('injected EACCES');
    } finally {
      vi.mocked(lockStore.lockRun).mockImplementation(actualLockStore.lockRun);
    }
    expect(await gone(leftover)).toBe(true);
  });

  it('sweeps an additional scanned container too', async ({ root, stateDir, runs }) => {
    const other = join(root, 'legacy-runs');
    await mkdir(other);
    const here = await interruptedRemoval(stateDir, 'here');
    const there = await interruptedRemoval(stateDir, 'there', other);
    const result = await prune(stateDir, runs, {
      statuses: ['completed'],
      additionalStateDirs: [other],
    });
    expect(result).toMatchObject({
      stateDirs: [stateDir, other],
      unfinishedRemovals: [here, there],
    });
    expect(await readdir(other)).toEqual(['.gitignore']);
  });
});

describe('workflow prune project roots', () => {
  const xdg = (root: string) => join(root, 'xdg', 'quiet-choir');
  const namespace = (runId: string) => `${runId}-${randomUUID()}`;

  /** A registered root for a cwd that never existed, with no runs. */
  async function registeredRoot(
    root: string,
    name: string,
    directories: string[] = [],
  ): Promise<string> {
    const cwd = join(root, name);
    const project = dirname(defaultStateDir(cwd));
    await mkdir(join(project, 'runs'), { recursive: true });
    await writeFile(join(project, 'runs', '.gitignore'), '*\n');
    await writeFile(join(project, 'project.json'), `${JSON.stringify({ cwd })}\n`);
    for (const directory of directories)
      await mkdir(join(project, 'worktrees', directory), { recursive: true });
    return project;
  }

  /** A root without project.json that holds only the given directories under worktrees/. */
  async function bareRoot(root: string, name: string, directories: string[]): Promise<string> {
    const project = join(xdg(root), name);
    for (const directory of directories)
      await mkdir(join(project, 'worktrees', directory), { recursive: true });
    return project;
  }

  /** A deleted workspace whose registered root holds the given completed runs. */
  async function deletedProject(
    root: string,
    stateDir: string,
    runs: RunScope,
    name: string,
    runIds: string[],
  ): Promise<string> {
    const cwd = join(root, name);
    await mkdir(cwd);
    for (const runId of runIds) await completedRun(stateDir, runs, runId, cwd, null);
    await rm(cwd, { recursive: true });
    return dirname(defaultStateDir(cwd));
  }

  const byRoot = (result: PruneResult) =>
    Object.fromEntries(result.roots.map((entry) => [entry.root, [entry.reason, entry.removed]]));

  async function listAll(stateDir: string) {
    const listed = await executor.execute({ kind: 'workflow.list', stateDir, all: true });
    assert(listed.ok && listed.kind === 'workflow.list.result');
    return listed;
  }

  it('previews stale roots without changes, then removes them so list --all is clean', async ({
    root,
    stateDir,
    runs,
  }) => {
    const withRuns = await deletedProject(root, stateDir, runs, 'deleted-with-runs', [
      'lost-one',
      'lost-two',
    ]);
    const cache = namespace('lost-one');
    const withoutRuns = await registeredRoot(root, 'deleted-empty', [cache, namespace('old')]);
    const bare = await bareRoot(root, 'wtrepo-9c2bdb8d4801', [
      namespace('gone'),
      join(namespace('gone'), 'nested', 'deeper'),
    ]);
    const alive = join(root, 'alive');
    await mkdir(alive);
    await completedRun(stateDir, runs, 'alive-done', alive, null);
    const aliveRoot = dirname(defaultStateDir(alive));
    expect((await listAll(stateDir)).warnings).toEqual([
      expect.stringMatching(new RegExp(`^Skipped project ${bare}: `, 'u')) as unknown,
    ]);

    const before = await snapshot(root);
    const preview = await prune(stateDir, runs, { missingCwd: true, all: true, dryRun: true });
    expect(await snapshot(root)).toEqual(before);
    expect(ids(preview.removed).sort()).toEqual(['lost-one', 'lost-two']);
    expect(preview.skipped).toEqual([]);
    expect(byRoot(preview)).toEqual({
      [withRuns]: ['missing-cwd', true],
      [withoutRuns]: ['missing-cwd', true],
      [bare]: ['empty', true],
    });
    expect(preview.roots.map((entry) => entry.root)).toEqual([withRuns, withoutRuns, bare].sort());
    const projectBytes = (await lstat(join(withoutRuns, 'project.json'))).size + 2;
    expect(preview.roots.find((entry) => entry.root === withoutRuns)).toMatchObject({
      cwd: join(root, 'deleted-empty'),
      registered: true,
      bytes: projectBytes,
      runs: [],
      paths: [
        join(withoutRuns, 'runs', '.gitignore'),
        join(withoutRuns, 'runs'),
        expect.stringContaining(join(withoutRuns, 'worktrees', '')) as unknown,
        expect.stringContaining(join(withoutRuns, 'worktrees', '')) as unknown,
        join(withoutRuns, 'worktrees'),
        join(withoutRuns, 'project.json'),
        withoutRuns,
      ],
    });
    expect(preview.roots.find((entry) => entry.root === bare)).toMatchObject({
      cwd: null,
      registered: false,
      bytes: 0,
    });
    expect(preview.bytes).toBe(preview.removed.reduce((total, run) => total + run.bytes, 0));

    const result = await prune(stateDir, runs, { missingCwd: true, all: true });
    expect(ids(result.removed).sort()).toEqual(['lost-one', 'lost-two']);
    const summary = (entries: PruneResult['roots']) =>
      entries.map(({ root: path, reason, removed, bytes }) => ({ path, reason, removed, bytes }));
    expect(summary(result.roots)).toEqual(summary(preview.roots));
    for (const path of [withRuns, withoutRuns, bare]) expect(await gone(path)).toBe(true);
    expect((await readRun({ stateDir: defaultStateDir(alive), runId: 'alive-done' })).id).toBe(
      'alive-done',
    );
    expect(await readdir(xdg(root))).toEqual([aliveRoot.slice(xdg(root).length + 1)]);
    const listed = await listAll(stateDir);
    expect(listed.runs.map((run) => run.id)).toEqual(['alive-done']);
    expect(listed.warnings).toEqual([]);
  });

  it('keeps a stale root that holds a kept run or any file, with its project.json', async ({
    root,
    stateDir,
    runs,
  }) => {
    const asked = join(root, 'asked');
    await mkdir(asked);
    await suspendedRun(stateDir, runs, 'asked', asked, null);
    await rm(asked, { recursive: true });
    const askedRoot = dirname(defaultStateDir(asked));
    const heldRoot = await deletedProject(root, stateDir, runs, 'held', ['held']);
    await plant(join(heldRoot, 'runs', 'held', 'lock'), { owner: liveOwner('live') });
    const cache = namespace('cached');
    const cacheRoot = await registeredRoot(root, 'cached', [cache]);
    await writeFile(join(cacheRoot, 'worktrees', cache, 'README.md'), 'live cache\n');
    const bareFile = await bareRoot(root, 'repo-7b94ad023d34', [namespace('x')]);
    await writeFile(join(bareFile, 'worktrees', 'note.txt'), 'x');
    const invalid = await bareRoot(root, 'invalid-000000000000', [namespace('y')]);
    await writeFile(join(invalid, 'project.json'), '{}\n');
    const registered = [askedRoot, heldRoot, cacheRoot];
    const projectJson = await Promise.all(
      registered.map((path) => readFile(join(path, 'project.json'))),
    );

    const before = await snapshot(root);
    const preview = await prune(stateDir, runs, { missingCwd: true, all: true, dryRun: true });
    expect(await snapshot(root)).toEqual(before);
    const result = await prune(stateDir, runs, { missingCwd: true, all: true });
    for (const outcome of [preview, result]) {
      expect(ids(outcome.removed)).toEqual([]);
      expect(reasons(outcome)).toEqual({ held: ['locked', 'run.locked'] });
      expect(byRoot(outcome)).toEqual({
        [askedRoot]: ['runs-kept', false],
        [heldRoot]: ['runs-kept', false],
        [cacheRoot]: ['files', false],
        [bareFile]: ['files', false],
        [invalid]: ['files', false],
      });
    }
    expect(result.roots.find((entry) => entry.root === askedRoot)).toMatchObject({
      runs: ['asked'],
      bytes: null,
      paths: [join(askedRoot, 'runs', 'asked')],
    });
    expect(result.roots.find((entry) => entry.root === cacheRoot)).toMatchObject({
      paths: [join(cacheRoot, 'worktrees', cache, 'README.md')],
      message: expect.stringContaining('remove them by hand') as unknown,
    });
    expect(result.roots.find((entry) => entry.root === invalid)?.message).toContain(
      'project.json must contain a cwd string.',
    );
    expect(await snapshot(root)).toEqual(before);
    for (const [index, path] of registered.entries()) {
      expect(await readFile(join(path, 'project.json'))).toEqual(projectJson[index]);
      expect(await readFile(join(path, 'runs', '.gitignore'), 'utf8')).toBe('*\n');
    }
  });

  it('keeps a root whose worktree namespace names a run a scanned container still holds', async ({
    root,
    stateDir,
    runs,
  }) => {
    await suspendedRun(stateDir, runs, 'live-one');
    const inUse = await bareRoot(root, 'repo-111111111111', [namespace('live-one')]);
    const result = await prune(stateDir, runs, { missingCwd: true, all: true });
    expect(result.roots).toMatchObject([
      { root: inUse, reason: 'in-use', removed: false, runs: ['live-one'] },
    ]);
    expect(await gone(inUse)).toBe(false);
  });

  it('keeps a root busy and restores what it unlinked when an entry appears during removal', async ({
    root,
    stateDir,
  }) => {
    const late = await registeredRoot(root, 'late-root', [namespace('a')]);
    const lateRuns = await registeredRoot(root, 'late-runs');
    const projectJson = await readFile(join(late, 'project.json'));
    const outcome = await pruneRuns(
      plan(stateDir, { missingCwd: true, all: true }),
      processRunner,
      {
        beforeRmdir: async (path) => {
          if (path === late) await writeFile(join(late, 'intruder'), 'x');
          if (path === join(lateRuns, 'runs')) await writeFile(join(lateRuns, 'runs', 'new'), 'x');
        },
      },
    );
    assert(outcome.kind === 'done');
    expect(byRoot(outcome.result)).toEqual({
      [late]: ['busy', false],
      [lateRuns]: ['busy', false],
    });
    expect(outcome.result.roots.find((entry) => entry.root === late)).toMatchObject({
      bytes: null,
      paths: [join(late, 'intruder'), join(late, 'project.json')],
    });
    expect(await readFile(join(late, 'project.json'))).toEqual(projectJson);
    expect(await gone(join(late, 'runs'))).toBe(true);
    expect(await gone(join(late, 'worktrees'))).toBe(true);
    expect(await readFile(join(lateRuns, 'runs', '.gitignore'), 'utf8')).toBe('*\n');
    expect(await gone(join(lateRuns, 'project.json'))).toBe(false);
    expect((await listAll(stateDir)).warnings).toEqual([]);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'warns, naming the root, when it cannot restore project.json',
    async ({ root, stateDir }) => {
      const late = await registeredRoot(root, 'unrestorable');
      try {
        const outcome = await pruneRuns(
          plan(stateDir, { missingCwd: true, all: true }),
          processRunner,
          {
            beforeRmdir: async (path) => {
              if (path !== late) return;
              await writeFile(join(late, 'intruder'), 'x');
              await chmod(late, 0o500);
            },
          },
        );
        assert(outcome.kind === 'done');
        expect(byRoot(outcome.result)).toEqual({ [late]: ['busy', false] });
        expect(outcome.result.warnings).toEqual([
          expect.stringContaining(`Could not restore a file in project root ${late}`) as unknown,
        ]);
      } finally {
        await chmod(late, 0o700);
      }
    },
  );

  it('stops between roots on a signal and reports the roots removed so far', async ({
    root,
    stateDir,
  }) => {
    const first = await bareRoot(root, 'a-000000000000', [namespace('a')]);
    const second = await bareRoot(root, 'b-000000000000', [namespace('b')]);
    const controller = new AbortController();
    const outcome = await pruneRuns(
      plan(stateDir, { missingCwd: true, all: true }),
      processRunner,
      {
        signal: controller.signal,
        beforeRmdir: (path) => {
          if (path === first) controller.abort();
        },
      },
    );
    assert(outcome.kind === 'interrupted');
    expect(outcome).toMatchObject({ removed: [], roots: [first] });
    expect(await gone(first)).toBe(true);
    expect(await gone(second)).toBe(false);
  });

  it('touches no root without both --missing-cwd and --all, nor the current project or a symlink', async ({
    root,
    stateDir,
    runs,
    cli,
  }) => {
    const stale = await registeredRoot(root, 'stale-root', [namespace('a')]);
    const bare = await bareRoot(root, 'repo-222222222222', [namespace('b')]);
    const current = dirname(defaultStateDir());
    await mkdir(join(current, 'worktrees', namespace('c')), { recursive: true });
    const target = join(root, 'elsewhere');
    await mkdir(join(target, 'worktrees', namespace('d')), { recursive: true });
    await symlink(target, join(xdg(root), 'linked-333333333333'));
    const linkedInside = await bareRoot(root, 'repo-444444444444', [namespace('e')]);
    await symlink(target, join(linkedInside, 'worktrees', 'link'));

    const before = await snapshot(root);
    expect((await prune(stateDir, runs, { missingCwd: true })).roots).toEqual([]);
    expect((await prune(stateDir, runs, { all: true, statuses: ['completed'] })).roots).toEqual([]);
    expect(await snapshot(root)).toEqual(before);

    const result = await prune(stateDir, runs, { missingCwd: true, all: true });
    expect(byRoot(result)).toEqual({
      [stale]: ['missing-cwd', true],
      [bare]: ['empty', true],
      [linkedInside]: ['files', false],
    });
    expect(await gone(current)).toBe(false);
    expect(await gone(join(target, 'worktrees'))).toBe(false);
    expect(await gone(join(linkedInside, 'worktrees', 'link'))).toBe(false);

    // As in the --all test above: an empty container, so the checkout's legacy runs stay out.
    vi.stubEnv('QUIET_CHOIR_STATE_DIR', join(root, 'empty'));
    const text = await cli.run(WorkflowPrune, ['--missing-cwd', '--all', '--dry-run']);
    expect(text.error).toBeUndefined();
    expect(text.stdout).toMatch(/^Would remove 0 runs \(0 B\); skipped 0\.\n/u);
    expect(text.stdout).toContain('Would remove 0 project roots; kept 1.');
    expect(text.stdout).toContain(`Kept project root ${linkedInside} (files): `);
  });
});

describe('workflow prune --leftover-launches', () => {
  const hour = 3_600_000;
  const alone = { statuses: [], leftoverLaunches: true };
  const liveRunner = () => ({
    pid: process.pid,
    host: hostname(),
    osStartTime: processIdentity(process.pid)?.start ?? null,
  });
  /** A record-less `<runId>/launch/` whose runner is dead unless given, last written `ageMs` ago. */
  async function leftover(
    stateDir: string,
    runId: string,
    options: { runner?: object; ageMs?: number; directory?: string } = {},
  ): Promise<string> {
    const directory = join(options.directory ?? stateDir, runId);
    const launch = join(directory, 'launch');
    await mkdir(launch, { recursive: true });
    const runner = options.runner ?? { pid: DEAD, host: hostname(), osStartTime: null };
    const at = new Date(Date.now() - (options.ageMs ?? 0));
    for (const [name, text] of [
      ['1.log', 'compiler output\n'],
      ['1.result.json', '{"ok":false}\n'],
      ['1.runner.json', JSON.stringify(runner)],
    ] as const) {
      await writeFile(join(launch, name), text);
      await utimes(join(launch, name), at, at);
    }
    return directory;
  }

  it('alone removes settled leftovers, oldest first, and no run, after a preview that changes nothing', async ({
    root,
    stateDir,
    runs,
  }) => {
    await completedRun(stateDir, runs, 'done');
    const young = await leftover(stateDir, 'young');
    const old = await leftover(stateDir, 'old', { ageMs: 2 * hour });
    const before = await snapshot(root);
    // Without the flag nothing about leftovers changes.
    const without = await prune(stateDir, runs, { olderThanMs: 7 * day });
    expect(without.leftoverLaunches).toEqual({ removed: [], skipped: [] });
    expect(await snapshot(root)).toEqual(before);

    const preview = await prune(stateDir, runs, { ...alone, dryRun: true });
    expect(await snapshot(root)).toEqual(before);
    expect(preview.leftoverLaunches).toEqual({
      removed: [
        {
          runId: 'old',
          stateDir,
          path: old,
          bytes: await runBytes(stateDir, 'old'),
          newest: expect.any(String) as unknown,
          launches: [1],
          log: join(old, 'launch', '1.log'),
        },
        expect.objectContaining({ runId: 'young', path: young }) as unknown,
      ],
      skipped: [],
    });
    const result = await prune(stateDir, runs, alone);
    expect(result).toMatchObject({
      filters: { statuses: [], leftoverLaunches: true },
      removed: [],
      skipped: [],
      bytes: 0,
      leftoverLaunches: preview.leftoverLaunches,
      warnings: [],
    });
    expect((await readdir(stateDir)).sort()).toEqual(['.gitignore', 'done']);
    expect((await readRun({ stateDir, runId: 'done' })).status).toBe('completed');
  });

  it('skips a leftover whose start may still run, or whose guard is held', async ({
    root,
    stateDir,
    runs,
  }) => {
    const flying = await leftover(stateDir, 'flying', { runner: liveRunner() });
    const held = await leftover(stateDir, 'held');
    await plant(join(stateDir, 'held.json.lock'), { owner: liveOwner('live') });
    await leftover(stateDir, 'settled');
    const before = await snapshot(root);
    const reasonsOf = (result: PruneResult) =>
      Object.fromEntries(
        result.leftoverLaunches.skipped.map((entry) => [entry.path, [entry.reason, entry.code]]),
      );
    const expected = {
      [flying]: ['active', 'run.active'],
      [held]: ['locked', 'run.locked'],
    };
    const preview = await prune(stateDir, runs, { ...alone, dryRun: true });
    expect(reasonsOf(preview)).toEqual(expected);
    expect(await snapshot(root)).toEqual(before);
    const result = await prune(stateDir, runs, alone);
    expect(reasonsOf(result)).toEqual(expected);
    expect(ids(result.leftoverLaunches.removed)).toEqual(['settled']);
    expect(await gone(flying)).toBe(false);
    expect(await gone(held)).toBe(false);
  });

  it('applies --older-than to runs and leftovers, but no other filter to leftovers', async ({
    stateDir,
    runs,
  }) => {
    await completedRun(stateDir, runs, 'old-run');
    await setUpdatedAt(stateDir, 'old-run', daysAgo(3));
    await completedRun(stateDir, runs, 'new-run');
    await leftover(stateDir, 'old', { ageMs: 3 * day });
    await leftover(stateDir, 'young', { ageMs: 2 * hour });
    const aged = await prune(stateDir, runs, {
      olderThanMs: day,
      leftoverLaunches: true,
      dryRun: true,
    });
    expect(ids(aged.removed)).toEqual(['old-run']);
    expect(ids(aged.leftoverLaunches.removed)).toEqual(['old']);
    expect(aged.leftoverLaunches.skipped).toEqual([]);
    const failed = await prune(stateDir, runs, {
      statuses: ['failed'],
      missingCwd: true,
      leftoverLaunches: true,
      dryRun: true,
    });
    expect(failed.removed).toEqual([]);
    expect(ids(failed.leftoverLaunches.removed)).toEqual(['old', 'young']);
  });

  it('never removes a run that took the ID after the scan, nor one removed meanwhile', async ({
    stateDir,
    runs,
  }) => {
    await leftover(stateDir, 'taken');
    await leftover(stateDir, 'vanished');
    const outcome = await pruneRuns(plan(stateDir, alone), processRunner, {
      beforeLock: async (runId) => {
        if (runId === 'taken') await completedRun(stateDir, runs, 'taken');
        else await rm(join(stateDir, runId), { recursive: true });
      },
    });
    assert(outcome.kind === 'done');
    expect(outcome.result.leftoverLaunches.removed).toEqual([]);
    expect(
      outcome.result.leftoverLaunches.skipped.map((entry) => [
        entry.runId,
        entry.reason,
        entry.code,
      ]),
    ).toEqual([
      ['taken', 'changed', 'run.exists'],
      ['vanished', 'gone', 'run.not_found'],
    ]);
    expect((await readRun({ stateDir, runId: 'taken' })).status).toBe('completed');
  });

  it('keeps the logs of a start that reused a selected ID and failed after the scan', async ({
    stateDir,
  }) => {
    const reused = await leftover(stateDir, 'reused', { ageMs: 3 * day });
    const fresh = join(reused, 'launch', '2.log');
    const outcome = await pruneRuns(plan(stateDir, { ...alone, olderThanMs: day }), processRunner, {
      beforeLock: async () => {
        await writeFile(fresh, 'second failure\n');
        const runner = { pid: DEAD, host: hostname(), osStartTime: null };
        await writeFile(join(reused, 'launch', '2.runner.json'), JSON.stringify(runner));
      },
    });
    assert(outcome.kind === 'done');
    expect(outcome.result.leftoverLaunches).toMatchObject({
      removed: [],
      skipped: [{ runId: 'reused', reason: 'changed', code: 'run.exists' }],
    });
    expect(await readFile(fresh, 'utf8')).toBe('second failure\n');
  });

  it('stops between leftovers on a signal and reports those removed so far', async ({
    stateDir,
    runs,
  }) => {
    const first = await leftover(stateDir, 'first', { ageMs: 2 * hour });
    const second = await leftover(stateDir, 'second');
    await completedRun(stateDir, runs, 'done');
    const controller = new AbortController();
    const outcome = await pruneRuns(
      plan(stateDir, { statuses: ['completed'], leftoverLaunches: true }),
      processRunner,
      {
        signal: controller.signal,
        beforeLock: (runId) => {
          if (runId === 'second') controller.abort();
        },
      },
    );
    assert(outcome.kind === 'interrupted');
    expect(outcome.removed).toEqual([]);
    expect(ids(outcome.leftoverLaunches)).toEqual(['first']);
    expect(await gone(first)).toBe(true);
    expect(await gone(second)).toBe(false);
    expect((await readRun({ stateDir, runId: 'done' })).status).toBe('completed');
  });

  it('empties a stale project root that held only a leftover', async ({ root, stateDir, runs }) => {
    const cwd = join(root, 'deleted');
    const directory = defaultStateDir(cwd);
    const project = dirname(directory);
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, '.gitignore'), '*\n');
    await writeFile(join(project, 'project.json'), `${JSON.stringify({ cwd })}\n`);
    const path = await leftover(stateDir, 'broken', { directory });
    const roots = { missingCwd: true, all: true };
    expect((await prune(stateDir, runs, { ...roots, dryRun: true })).roots).toMatchObject([
      { root: project, reason: 'files', removed: false },
    ]);
    const preview = await prune(stateDir, runs, { ...roots, leftoverLaunches: true, dryRun: true });
    expect(await gone(path)).toBe(false);
    const result = await prune(stateDir, runs, { ...roots, leftoverLaunches: true });
    for (const outcome of [preview, result]) {
      expect(ids(outcome.leftoverLaunches.removed)).toEqual(['broken']);
      expect(outcome.roots).toMatchObject([{ root: project, removed: true }]);
    }
    expect(await gone(project)).toBe(true);
  });

  it('is a filter of its own on the command line, and prints what it removed and kept', async ({
    stateDir,
    runs,
    cli,
  }) => {
    await completedRun(stateDir, runs, 'done');
    const settled = await leftover(stateDir, 'settled');
    const flying = await leftover(stateDir, 'flying', { runner: liveRunner() });
    const text = await cli.run(WorkflowPrune, ['--leftover-launches', '--state-dir', stateDir]);
    expect(text.error).toBeUndefined();
    const lines = text.stdout.split('\n');
    expect(lines[0]).toBe('Removed 0 runs (0 B); skipped 0.');
    expect(lines[1]).toMatch(/^Removed leftover launch settled \S+ \d+ B /u);
    expect(lines[1]).toContain(settled);
    expect(lines[2]).toContain('Skipped leftover launch flying ');
    expect(lines[2]).toContain(`${flying} (active): Run flying has no record yet`);
    expect((await readRun({ stateDir, runId: 'done' })).status).toBe('completed');

    // With a run filter it adds to the selection.
    await leftover(stateDir, 'again');
    const both = await cli.run(WorkflowPrune, [
      '--leftover-launches',
      '--status',
      'completed',
      '--state-dir',
      stateDir,
      '--json',
    ]);
    const document = JSON.parse(both.stdout) as PruneResult;
    expect(ids(document.removed)).toEqual(['done']);
    expect(ids(document.leftoverLaunches.removed)).toEqual(['again']);
    // No status at all still needs the flag.
    const refused = await executor.execute(plan(stateDir, { statuses: [] }));
    assert(!refused.ok);
    expect(refused.code).toBe('usage.flag');
  });
});

describe('workflow prune usage', () => {
  it.for([
    ['a bare prune', []],
    ['a non-terminal status', ['--status', 'running']],
    ['an empty status', ['--status', '']],
    ['an unparseable age', ['--older-than', 'soon']],
  ] as const)(
    'refuses %s with usage.flag before touching state',
    async ([, argv], { root, stateDir, runs, cli }) => {
      await completedRun(stateDir, runs, 'done');
      const before = await snapshot(root);
      usageFailure(await cli.run(WorkflowPrune, [...argv, '--state-dir', stateDir, '--json']));
      expect(await snapshot(root)).toEqual(before);
    },
  );
});

// measured: 0.36 s alone (two runs with Git worktrees, then Git cache and ref removal); the same Git
// work in test/run-removal.test.ts reaches 3.1 s in loaded full coverage runs.
describe('workflow prune and pinned refs', { timeout: 10_000 }, () => {
  it('deletes pins only with --refs', async ({ root, stateDir, runs }) => {
    const repo = join(root, 'repo');
    const caches = join(root, 'caches');
    const git = new WorktreeGit(processRunner);
    const invocation = testInvocation();
    const run = (...args: string[]) => git.text(repo, args, invocation);
    await mkdir(repo);
    await run('init', '-q');
    await writeFile(join(repo, 'file.txt'), 'base\n');
    await run('add', '--all');
    await run('-c', 'user.name=test', '-c', 'user.email=test@localhost', 'commit', '-qm', 'base');
    const withCache = async (runId: string) => {
      const workflow = defineWorkflow({
        name: runId,
        version: '1',
        input: z.null(),
        output: z.null(),
        async run(ctx) {
          await ctx.worktree('cache');
          return null;
        },
      });
      const saved = await runs.run(workflow, {
        runId,
        cwd: repo,
        stateDir,
        processRunner,
        input: null,
        worktrees: { root: caches, keep: 'all' },
      });
      assert(saved.worktrees);
      return {
        caches: Object.values(saved.worktrees.caches).map((cache) => cache.path),
        refs: Object.keys(saved.worktrees.refs),
      };
    };

    const kept = await withCache('kept');
    expect(kept.refs.length).toBeGreaterThan(0);
    const withoutRefs = await prune(stateDir, runs, { statuses: ['completed'] });
    expect(withoutRefs.removed).toMatchObject([
      {
        runId: 'kept',
        caches: kept.caches.map((path) => ({ path, method: 'git' })),
        refsRemoved: [],
        keptRefs: kept.refs,
      },
    ]);
    for (const path of kept.caches) expect(await gone(path)).toBe(true);
    for (const ref of kept.refs)
      expect(await run('rev-parse', '--verify', ref)).toMatch(/^[0-9a-f]{40}$/u);

    const pinned = await withCache('pinned');
    const withRefs = await prune(stateDir, runs, { statuses: ['completed'], refs: true });
    expect(withRefs.removed).toMatchObject([
      { runId: 'pinned', refsRemoved: pinned.refs, keptRefs: [] },
    ]);
    for (const ref of pinned.refs)
      expect(await run('for-each-ref', '--format=%(refname)', ref)).toBe('');
    expect(await readdir(stateDir)).toEqual(['.gitignore']);
  });
});
