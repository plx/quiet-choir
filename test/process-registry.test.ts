import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import * as fs from 'node:fs/promises';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, vi } from 'vitest';
import {
  CliHarness,
  CheckpointError,
  defineWorkflow,
  inspectRunOwnership,
  OrphanProcessesError,
  ProcessSupervisor,
  readRun,
  z,
  type HarnessProcess,
} from '../src/index.js';
import { groupState, processIdentity } from '../src/processes/identity.js';
import { unlockRun } from '../src/workflow/runtime/lock.js';
import { classifyRecovery, unlockAdvice } from '../src/workflow/runtime/recovery-decision.js';
import { lockRun } from '../src/workflow/runtime/store.js';
import { inspectProcesses } from '../src/workflow/runtime/process-registry.js';
import { RunRefusedError } from '../src/workflow/runtime/run-errors.js';
import { cappedHang } from './setup/hang.js';
import { it } from './setup/state-dir.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof fs>();
  return { ...actual, open: vi.fn(actual.open) };
});
const actualFs = await vi.importActual<typeof fs>('node:fs/promises');
const children: ChildProcess[] = [];
const context = { runId: 'run', stepId: 'review/3', attempt: 2 };
afterEach(async () => {
  vi.restoreAllMocks();
  for (const child of children.splice(0)) {
    if (
      child.exitCode === null &&
      child.signalCode === null &&
      child.pid &&
      groupState({ pid: child.pid, pgid: child.pid }) !== 'dead'
    ) {
      const ended = once(child, 'exit');
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        /* reaped already */
      }
      await ended;
    }
  }
});
async function childProcess(stateDir: string): Promise<HarnessProcess> {
  const child = spawn(
    process.execPath,
    ['-e', `process.on('SIGTERM', () => {}); console.log('ready'); ${cappedHang}`],
    { detached: true, stdio: ['ignore', 'pipe', 'ignore'] },
  );
  children.push(child);
  await once(child.stdout, 'data');
  if (!child.pid) throw new Error('Missing fixture PID');
  const identity = processIdentity(child.pid);
  expect(identity?.start).toBeTruthy();
  return {
    pid: child.pid,
    pgid: child.pid,
    binary: 'fake-harness',
    cwd: stateDir,
    startedAt: new Date().toISOString(),
    osStartTime: identity?.start ?? null,
  };
}
async function abandon(stateDir: string): Promise<void> {
  // A real crash marks both the legacy guard and the directory lock with the same dead pid, since
  // one process acquires both; fake death in both so recovery reaches the directory lock's orphan
  // handling instead of stopping at a guard that still looks alive.
  for (const path of [
    join(stateDir, 'run', 'lock', 'owner.json'),
    join(stateDir, 'run.json.lock', 'owner.json'),
  ]) {
    const owner = JSON.parse(await fs.readFile(path, 'utf8')) as Record<string, unknown>;
    await fs.writeFile(path, JSON.stringify({ ...owner, pid: 2_000_000_000, osStartTime: null }));
  }
}

describe.skipIf(process.platform === 'win32')('durable harness ownership', () => {
  it('persists private run/step/attempt records and removes them only after reaping', async ({
    stateDir,
  }) => {
    const lock = await lockRun(stateDir, 'run');
    const child = await childProcess(stateDir);
    const lease = await lock.trackProcess(context, child);
    const path = join(stateDir, 'run', 'lock', 'processes', `${String(child.pid)}.json`);
    const raw = await fs.readFile(path, 'utf8');
    expect(JSON.parse(raw)).toMatchObject({ ...context, ...child });
    expect((await fs.stat(path)).mode & 0o777).toBe(0o600);
    expect((await inspectRunOwnership({ stateDir, runId: 'run' })).processes[0]).toMatchObject({
      state: 'alive',
    });
    await expect(lease.release()).rejects.toBeInstanceOf(OrphanProcessesError);
    const firstChild = children[0];
    if (!firstChild) throw new Error('Missing child');
    const exited = once(firstChild, 'exit');
    process.kill(-child.pid, 'SIGKILL');
    await exited;
    await lease.release();
    await lease.release();
    await expect(fs.stat(path)).rejects.toMatchObject({ code: 'ENOENT' });
    await lock();
    expect(await inspectRunOwnership({ stateDir, runId: 'run' })).toEqual({
      locked: false,
      owner: null,
      processes: [],
      locks: [],
    });
  });

  it('refuses recovery with live children, then kills confirmed orphans before replacing ownership', async ({
    stateDir,
  }) => {
    const lock = await lockRun(stateDir, 'run');
    const child = await childProcess(stateDir);
    await lock.trackProcess(context, child);
    await abandon(stateDir);
    const before = await fs.readFile(join(stateDir, 'run', 'lock', 'owner.json'), 'utf8');
    await expect(lockRun(stateDir, 'run')).rejects.toMatchObject({
      code: 'run.orphans',
      runId: 'run',
    });
    expect(await fs.readFile(join(stateDir, 'run', 'lock', 'owner.json'), 'utf8')).toBe(before);
    expect(groupState(child)).toBe('alive');
    const inspected = await inspectRunOwnership({ stateDir, runId: 'run' });
    expect(inspected.owner?.state).toBe('dead');
    expect(inspected.processes[0]?.state).toBe('alive');
    const next = await lockRun(stateDir, 'run', { killOrphans: true, killGraceMs: 50 });
    expect(groupState(child)).toBe('dead');
    await next();
  });

  it('finishes stopping orphans after the first interrupt and leaves replacement work unstarted', async ({
    stateDir,
  }) => {
    const lock = await lockRun(stateDir, 'run');
    const child = await childProcess(stateDir);
    await lock.trackProcess(context, child);
    await abandon(stateDir);
    const controller = new AbortController();
    const supervisor = new ProcessSupervisor();
    const send = process.kill.bind(process);
    const reason = new Error('Recovery interrupted.');
    const kill = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      const sent = send(pid, signal);
      if (pid === -child.pid && signal === 'SIGTERM') controller.abort(reason);
      return sent;
    });
    await expect(
      lockRun(stateDir, 'run', {
        killOrphans: true,
        killGraceMs: 50,
        signal: controller.signal,
        processSupervisor: supervisor,
      }),
    ).rejects.toBe(reason);
    expect(groupState(child)).toBe('dead');
    expect(kill).toHaveBeenCalledWith(-child.pid, 'SIGKILL');
    expect((await inspectRunOwnership({ stateDir, runId: 'run' })).owner?.state).toBe('dead');
    kill.mockClear();
    expect(supervisor.forceKill()).toEqual([]);
    expect(kill).not.toHaveBeenCalled();
    const next = await lockRun(stateDir, 'run');
    await next();
  });

  it('never signals a reused PID and permits recovery without stopping the unrelated process', async ({
    stateDir,
  }) => {
    const lock = await lockRun(stateDir, 'run');
    const child = await childProcess(stateDir);
    await lock.trackProcess(context, { ...child, osStartTime: 'earlier OS birth identity' });
    await abandon(stateDir);
    expect((await inspectRunOwnership({ stateDir, runId: 'run' })).processes[0]?.state).toBe(
      'reused',
    );
    const kill = vi.spyOn(process, 'kill');
    const next = await lockRun(stateDir, 'run', { killOrphans: true, killGraceMs: 50 });
    expect(kill.mock.calls.every(([, signal]) => signal === 0)).toBe(true);
    expect(groupState(child)).toBe('alive');
    await next();
  });

  it('retains unconfirmed identity and malformed process records without sending signals', async ({
    stateDir,
  }) => {
    const lock = await lockRun(stateDir, 'run');
    const child = await childProcess(stateDir);
    await lock.trackProcess(context, { ...child, osStartTime: null });
    await abandon(stateDir);
    const path = join(stateDir, 'run', 'lock', 'processes', 'malformed.json');
    await fs.writeFile(path, '{bad');
    const kill = vi.spyOn(process, 'kill');
    await expect(
      lockRun(stateDir, 'run', { killOrphans: true, killGraceMs: 10 }),
    ).rejects.toBeInstanceOf(OrphanProcessesError);
    expect(kill.mock.calls.every(([, signal]) => signal === 0)).toBe(true);
    const result = await inspectRunOwnership({ stateDir, runId: 'run' });
    expect(result.processes.map((entry) => entry.state)).toEqual(['unknown', 'unknown']);
    expect(await fs.readFile(path, 'utf8')).toBe('{bad');
    expect(await fs.readdir(join(stateDir, 'run', 'lock'))).not.toContain('recovery');
  });

  it('retains children on release and allows recovery while the original embedder is still alive', async ({
    stateDir,
  }) => {
    const lock = await lockRun(stateDir, 'run');
    const child = await childProcess(stateDir);
    await lock.trackProcess(context, child);
    await expect(lock()).rejects.toBeInstanceOf(OrphanProcessesError);
    expect((await inspectRunOwnership({ stateDir, runId: 'run' })).owner?.state).toBe('released');
    const next = await lockRun(stateDir, 'run', { killOrphans: true, killGraceMs: 10 });
    expect(groupState(child)).toBe('dead');
    await next();
  });

  it('treats registry write failure as infrastructure failure instead of retry or settled data', async ({
    stateDir,
    runs,
  }) => {
    const binary = join(stateDir, 'fake');
    const executed = join(stateDir, 'executed');
    await fs.writeFile(
      binary,
      `#!/usr/bin/env node\nif (process.argv.includes('--version')) { console.log('1.0.0'); process.exit(0); }\nprocess.stdin.on('data', () => require('node:fs').writeFileSync(${JSON.stringify(executed)}, 'unexpected')); ${cappedHang}`,
      { mode: 0o700 },
    );
    const original = actualFs.open;
    const opened = vi.spyOn(fs, 'open').mockImplementation((path, flags, mode) => {
      if (String(path).includes('/processes/'))
        return Promise.reject(Object.assign(new Error('disk full'), { code: 'ENOSPC' }));
      return original(path, flags, mode);
    });
    let calls = 0;
    const native = new CliHarness({ claudeBinary: binary, killGraceMs: 30 });
    const workflow = defineWorkflow({
      name: 'registry-error',
      version: '1',
      input: z.null(),
      output: z.string(),
      run: async (ctx) => {
        const result = await ctx.claude.text('call', {
          prompt: 'task',
          retry: { maxAttempts: 3 },
          onError: 'return',
        });
        return result.ok ? result.value.output : 'incorrect fallback';
      },
    });
    let error: unknown;
    try {
      await runs.run(workflow, {
        runId: 'run',
        stateDir,
        input: null,
        harness: {
          invoke: (request, invocation) => {
            calls++;
            return native.invoke(request, invocation);
          },
        },
      });
    } catch (cause) {
      error = cause;
    }
    expect(error).toMatchObject({
      name: 'WorkflowRunError',
      cause: expect.any(CheckpointError) as unknown,
    });
    expect((error as CheckpointError).message).toContain('disk full');
    expect(calls).toBe(1);
    expect(await fs.readFile(executed, 'utf8').catch(() => null)).toBeNull();
    expect((await readRun({ stateDir, runId: 'run' })).steps['call']?.status).not.toBe(
      'settled-failed',
    );
    opened.mockRestore();
  });
});

it('reports incomplete and remote ownership without claiming local child identities', async ({
  stateDir,
}) => {
  const lockPath = join(stateDir, 'run', 'lock');
  await fs.mkdir(lockPath, { recursive: true });
  expect((await inspectRunOwnership({ stateDir, runId: 'run' })).warning).toBeTruthy();
  await fs.writeFile(
    join(lockPath, 'owner.json'),
    JSON.stringify({ pid: process.pid, token: 'remote', host: `${hostname()}-remote` }),
  );
  expect((await inspectRunOwnership({ stateDir, runId: 'run' })).owner?.state).toBe('remote');
});

it('observes records of any owner token when the lock has no readable owner', async ({
  stateDir,
}) => {
  const lockPath = join(stateDir, 'run', 'lock');
  await fs.mkdir(join(lockPath, 'processes'), { recursive: true });
  const record = {
    pid: 2_000_000_000,
    pgid: 2_000_000_000,
    binary: 'fake-harness',
    cwd: stateDir,
    startedAt: new Date().toISOString(),
    osStartTime: null,
    runId: 'run',
    stepId: 'review/3',
    attempt: 1,
    ownerToken: 'whoever',
  };
  await fs.writeFile(join(lockPath, 'processes', '2000000000.json'), JSON.stringify(record));
  await fs.writeFile(
    join(lockPath, 'processes', '7.json'),
    JSON.stringify({ ...record, pid: 7, pgid: 7, runId: 'other' }),
  );
  const [byToken, other] = await inspectProcesses(lockPath, 'run', 'mine');
  // Sorted by file name: 2000000000.json, then 7.json.
  expect(byToken).toMatchObject({ state: 'unknown', process: null });
  expect(other).toMatchObject({ state: 'unknown', process: null });
  const [anyToken, stillOther] = await inspectProcesses(lockPath, 'run', null);
  expect(anyToken).toMatchObject({ state: 'dead', process: { ownerToken: 'whoever' } });
  // A null token skips only the token comparison: the run ID must still match.
  expect(stillOther).toMatchObject({ state: 'unknown', process: null });
});

describe('inspecting a lock without a readable owner', () => {
  const owners = [
    ['missing', undefined],
    ['corrupt', '{'],
  ] as const;

  it.for(owners)(
    'lists its child records when owner.json is %s',
    async ([, owner], { stateDir }) => {
      const child = await childProcess(stateDir);
      const lockPath = join(stateDir, 'run', 'lock');
      await fs.mkdir(join(lockPath, 'processes'), { recursive: true });
      if (owner !== undefined) await fs.writeFile(join(lockPath, 'owner.json'), owner);
      await fs.writeFile(
        join(lockPath, 'processes', `${String(child.pid)}.json`),
        JSON.stringify({ ...child, ...context, ownerToken: 'whoever' }),
      );
      await fs.writeFile(join(lockPath, 'processes', '0.json'), 'not json');
      const ownership = await inspectRunOwnership({ stateDir, runId: 'run' });
      expect(ownership).toMatchObject({ locked: true, owner: null });
      expect(ownership.warning).toBeTruthy();
      expect(ownership.processes).toMatchObject([
        { file: '0.json', process: null, state: 'unknown' },
        { process: { pid: child.pid, stepId: 'review/3' }, state: 'alive' },
      ]);
      // The hint agrees with what unlock does, and the recovery verdict does not change.
      expect(unlockAdvice(ownership)).toBeNull();
      expect(classifyRecovery(ownership)).toBe('held');
      await expect(unlockRun({ runId: 'run', stateDir })).rejects.toMatchObject({
        code: 'run.orphans',
      });
    },
  );

  it('reports one unknown entry when the records cannot be listed', async ({ stateDir }) => {
    const lockPath = join(stateDir, 'run', 'lock');
    await fs.mkdir(lockPath, { recursive: true });
    await fs.writeFile(join(lockPath, 'processes'), 'not a directory');
    // The same holds behind a readable, dead owner.
    for (const owner of [
      '{',
      JSON.stringify({ pid: 2_000_000_000, host: hostname(), token: 't' }),
    ]) {
      await fs.writeFile(join(lockPath, 'owner.json'), owner);
      const ownership = await inspectRunOwnership({ stateDir, runId: 'run' });
      expect(ownership).toMatchObject({
        owner: null,
        processes: [{ file: 'processes', process: null, state: 'unknown' }],
      });
      expect(ownership.processes[0]?.detail).toContain('ENOTDIR');
      expect(unlockAdvice(ownership)).toBeNull();
      expect(classifyRecovery(ownership)).toBe('held');
    }
  });
});

it('names the owner in an orphan refusal when the caller gives one', () => {
  const processes = [
    { file: '1.json', process: null, state: 'unknown' as const, detail: 'bad record' },
  ];
  const plain = new OrphanProcessesError('run', processes);
  expect(plain.details).toEqual({ processes: [{ ...processes[0] }] });
  expect(plain.message).not.toMatch(/Owner/);
  const owned = new OrphanProcessesError('run', processes, {
    pid: 42,
    host: 'here',
    state: 'dead',
  });
  expect(owned).toBeInstanceOf(OrphanProcessesError);
  expect(owned).toBeInstanceOf(RunRefusedError);
  expect(owned.code).toBe('run.orphans');
  expect(owned.details).toEqual({ processes, owner: { pid: 42, host: 'here', state: 'dead' } });
  expect(owned.message).toMatch(/\(1\.json: bad record\)\. Owner PID 42 on here \(dead\)\./u);
  expect(owned.message).toMatch(/Stop confirmed processes with --kill-orphans/u);
  const ownerless = new OrphanProcessesError('run', processes, null);
  expect(ownerless.details).toEqual({ processes, owner: null });
  expect(ownerless.message).toMatch(/no readable owner metadata/u);
});

it('keeps the resume wording of an orphan refusal byte for byte', () => {
  const processes = [
    { file: '1.json', process: null, state: 'unknown' as const, detail: 'bad record' },
  ];
  const remedy =
    ' Stop confirmed processes with --kill-orphans, or wait. Unverified identities are never signaled; inspect the retained lock.';
  const head = 'Run run has 1 live or unverified harness processes (1.json: bad record).';
  expect(new OrphanProcessesError('run', processes).message).toBe(`${head}${remedy}`);
  expect(
    new OrphanProcessesError('run', processes, { pid: 42, host: 'here', state: 'dead' }).message,
  ).toBe(`${head} Owner PID 42 on here (dead).${remedy}`);
  expect(new OrphanProcessesError('run', processes, null).message).toBe(
    `${head} The lock has no readable owner metadata.${remedy}`,
  );
});
