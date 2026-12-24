import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import type * as fs from 'node:fs/promises';
import { hostname } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, describe, expect, vi } from 'vitest';
import { ProcessSupervisor } from '../src/processes/supervisor.js';
import type { ProcessRunner } from '../src/workflow/runtime/exec-model.js';
import type { HarnessProcess } from '../src/workflow/runtime/model.js';
import { observeUnlock, publishLock, removeObservedLock } from '../src/workflow/runtime/lock.js';
import { WorktreeAdminLockRefusedError } from '../src/workflow/runtime/run-errors.js';
import {
  acquireWorktreeAdminLock,
  inspectWorktreeAdminLock,
  resolveCommonGitDir,
  unlockWorktreeAdminLock,
  worktreeAdminLockPath,
} from '../src/workflow/runtime/worktree-admin-lock.js';
import { it as stateDirIt, type RunScope } from './setup/state-dir.js';
import { holdAdminLock } from './worktree-admin-holder.js';

/** A one-shot hook run just before a matching rename, which then proceeds for real. */
const renameHook = vi.hoisted(() => ({
  current: undefined as
    | { readonly matches: (from: string, to: string) => boolean; readonly before: () => unknown }
    | undefined,
}));
/** A one-shot hook run just before a matching open, which then proceeds for real. */
const openHook = vi.hoisted(() => ({
  current: undefined as
    { readonly matches: (path: string) => boolean; readonly before: () => unknown } | undefined,
}));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof fs>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof fs.open>) => {
      const hook = openHook.current;
      if (hook?.matches(String(args[0]))) {
        openHook.current = undefined;
        await hook.before();
      }
      return actual.open(...args);
    },
    rename: async (...[from, to]: Parameters<typeof fs.rename>): Promise<void> => {
      const hook = renameHook.current;
      if (hook?.matches(String(from), String(to))) {
        renameHook.current = undefined;
        await hook.before();
      }
      return actual.rename(from, to);
    },
  };
});

/** Run `before` once, just before the next rename from `from` to a path ending in `suffix`. */
function beforeRename(from: string, suffix: string, before: () => unknown): void {
  renameHook.current = {
    matches: (source, target) => source === from && target.endsWith(suffix),
    before,
  };
}

const it = stateDirIt.extend<{
  /** The common Git directory of a repository; only its path matters here. */
  common: string;
  /** Where the administration lock of `common` lives. */
  lockPath: string;
}>({
  common: async ({ cwd }, use) => {
    await use(cwd);
  },
  lockPath: async ({ common }, use) => {
    const path = worktreeAdminLockPath(common);
    await use(path);
    // Some tests take these permissions away, and then the directory could not be removed.
    await chmod(dirname(path), 0o700).catch(() => undefined);
    await chmod(path, 0o700).catch(() => undefined);
  },
});
afterEach(() => {
  renameHook.current = undefined;
  openHook.current = undefined;
  vi.restoreAllMocks();
});

const signal = new AbortController().signal;

/** The PID of a process that has already exited. */
function deadPid(): number {
  return spawnSync(process.execPath, ['-e', '']).pid;
}

/** Write a lock directory as another owner left it, without publishing through the lock module. */
async function plant(
  lockPath: string,
  owner: { pid: number; host?: string; token?: string; released?: boolean } | string,
  recovery?: { pid: number; host?: string; token?: string },
): Promise<void> {
  await mkdir(lockPath, { recursive: true });
  await writeFile(
    join(lockPath, 'owner.json'),
    typeof owner === 'string'
      ? owner
      : JSON.stringify({ host: hostname(), token: randomUUID(), osStartTime: null, ...owner }),
  );
  if (recovery)
    await writeFile(
      join(lockPath, 'recovery.json'),
      JSON.stringify({ host: hostname(), token: randomUUID(), osStartTime: null, ...recovery }),
    );
}

/** The lock's current `owner.json`, parsed. */
async function ownerJson(lockPath: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(join(lockPath, 'owner.json'), 'utf8')) as Record<
    string,
    unknown
  >;
}

/** Fail the next retire of the lock (its rename to a tombstone) with an errno-coded EIO. */
function failNextRetire(lockPath: string): void {
  beforeRename(lockPath, '.gone', () => {
    throw Object.assign(new Error('EIO: injected i/o error, rename'), { code: 'EIO' });
  });
}

/** Another process acquires and releases the lock, without this one acquiring it again. */
async function anotherProcessAcquires(common: string, runs: RunScope): Promise<void> {
  const holder = holdAdminLock(runs, common, 0);
  await holder.held;
  expect(await holder.exited).toMatchObject({ code: 0 });
}

/** The lock's directory holds nothing: no lock, no publish directory, no tombstone. */
async function expectNoResidue(lockPath: string): Promise<void> {
  expect(await readdir(dirname(lockPath))).toEqual([]);
}

it('places the lock in a private quiet-choir directory of the common Git dir', ({
  common,
  lockPath,
}) => {
  expect(lockPath).toBe(join(common, 'quiet-choir', 'worktree-admin.lock'));
});

it('acquires and releases without leaving a lock or strays, and tolerates a repeated release', async ({
  common,
  lockPath,
}) => {
  const release = await acquireWorktreeAdminLock(common, { signal });
  const owner = JSON.parse(await readFile(join(lockPath, 'owner.json'), 'utf8')) as {
    pid: number;
    host: string;
  };
  expect(owner).toMatchObject({ pid: process.pid, host: hostname() });
  await release();
  await release();
  await expectNoResidue(lockPath);
});

it('recovers a dead owner automatically', async ({ common, lockPath }) => {
  await plant(lockPath, { pid: deadPid() });
  const release = await acquireWorktreeAdminLock(common, { signal });
  await release();
  await expectNoResidue(lockPath);
});

it('reclaims the recovery marker of a dead recoverer', async ({ common, lockPath }) => {
  await plant(lockPath, { pid: deadPid() }, { pid: deadPid() });
  const release = await acquireWorktreeAdminLock(common, { signal });
  await release();
  await expectNoResidue(lockPath);
});

it('takes over an empty lock directory left by an older build', async ({ common, lockPath }) => {
  await mkdir(lockPath, { recursive: true });
  const release = await acquireWorktreeAdminLock(common, { signal });
  await release();
  await expectNoResidue(lockPath);
});

it('reclaims a lock this process leaked instead of waiting for itself', async ({
  common,
  lockPath,
}) => {
  // Owned by this live PID under a token no acquire in this process holds.
  await plant(lockPath, { pid: process.pid });
  const release = await acquireWorktreeAdminLock(common, { signal, stuckAfterMs: 0 });
  await release();
  await expectNoResidue(lockPath);
});

it('hands a lock whose release fails to recovery so another process acquires it', async ({
  common,
  lockPath,
  runs,
}) => {
  const release = await acquireWorktreeAdminLock(common, { signal });
  const { token } = await ownerJson(lockPath);
  failNextRetire(lockPath);
  await expect(release()).rejects.toMatchObject({ code: 'EIO' });
  // The verified lock now names this live process as released, with no temporary file left.
  expect(await ownerJson(lockPath)).toMatchObject({
    pid: process.pid,
    host: hostname(),
    token,
    released: true,
  });
  expect(await readdir(lockPath)).toEqual(['owner.json']);
  expect(await inspectWorktreeAdminLock(common)).toMatchObject({
    owner: { pid: process.pid, token, state: 'released' },
  });
  await anotherProcessAcquires(common, runs);
  await expectNoResidue(lockPath);
});

it('never hands off a lock that a failed retire left to another owner', async ({
  common,
  lockPath,
}) => {
  const release = await acquireWorktreeAdminLock(common, { signal });
  const replacement = JSON.stringify({
    pid: process.ppid,
    host: hostname(),
    token: randomUUID(),
    osStartTime: null,
  });
  // As if the retire had moved the lock before failing and another owner then published one.
  beforeRename(lockPath, '.gone', async () => {
    await rm(lockPath, { recursive: true });
    await mkdir(lockPath);
    await writeFile(join(lockPath, 'owner.json'), replacement);
    throw Object.assign(new Error('EIO: injected i/o error, rename'), { code: 'EIO' });
  });
  await expect(release()).rejects.toMatchObject({ code: 'EIO' });
  expect(await readdir(lockPath)).toEqual(['owner.json']);
  expect(await readFile(join(lockPath, 'owner.json'), 'utf8')).toBe(replacement);
});

/** A name the hand-off's temporary file in the lock directory can have. */
const handOffTemporary = /^owner\.[0-9a-f-]{36}\.tmp$/u;

it.for(['the temporary file', 'the rename'] as const)(
  'never marks released a lock that replaced this one just before the hand-off creates %s',
  async (point, { common, lockPath }) => {
    const release = await acquireWorktreeAdminLock(common, { signal });
    const mine = await ownerJson(lockPath);
    const third = { pid: process.ppid, host: hostname(), token: randomUUID(), osStartTime: null };
    const failure = Object.assign(new Error('EIO: injected i/o error, rename'), { code: 'EIO' });
    const tombstone = `${lockPath}.gone`;
    // A stale mismatching retire moves this live lock aside, and a third owner publishes a new one.
    const swap = async (): Promise<void> => {
      await rename(lockPath, tombstone);
      expect(await publishLock(lockPath, third)).toBe('published');
    };
    beforeRename(lockPath, '.gone', () => {
      if (point === 'the temporary file')
        openHook.current = {
          matches: (path) => dirname(path) === lockPath && handOffTemporary.test(basename(path)),
          before: swap,
        };
      else
        renameHook.current = {
          matches: (from, to) =>
            handOffTemporary.test(basename(from)) && to === join(lockPath, 'owner.json'),
          before: swap,
        };
      throw failure;
    });
    await expect(release()).rejects.toBe(failure);
    expect(openHook.current ?? renameHook.current).toBeUndefined();
    // The new lock is exactly as published, with no temporary file left in it.
    expect(await readdir(lockPath)).toEqual(['owner.json']);
    expect(await readFile(join(lockPath, 'owner.json'), 'utf8')).toBe(JSON.stringify(third));
    // The moved lock keeps this acquire's owner unreleased.
    expect(JSON.parse(await readFile(join(tombstone, 'owner.json'), 'utf8'))).toEqual(mine);
  },
);

/** Directory modes do not stop writes: on Windows, or as root. */
const modesUnenforced = process.platform === 'win32' || process.getuid?.() === 0;

it.skipIf(modesUnenforced)(
  'never hangs a later acquire in another process after a release fails',
  async ({ common, lockPath, runs }) => {
    const release = await acquireWorktreeAdminLock(common, { signal });
    const { token } = await ownerJson(lockPath);
    // The retire rename needs a writable parent; without it the lock stays behind.
    await chmod(dirname(lockPath), 0o500);
    await expect(release()).rejects.toMatchObject({ code: 'EACCES' });
    // The hand-off renames only inside the lock directory, whose mode is its own.
    expect(await ownerJson(lockPath)).toMatchObject({ pid: process.pid, token, released: true });
    await chmod(dirname(lockPath), 0o700);
    expect(await readdir(dirname(lockPath))).toEqual(['worktree-admin.lock']);
    await anotherProcessAcquires(common, runs);
    await expectNoResidue(lockPath);
  },
);

it.skipIf(modesUnenforced)(
  'falls back to recovering its own leaked lock when the hand-off also fails',
  async ({ common, lockPath }) => {
    const release = await acquireWorktreeAdminLock(common, { signal });
    const before = await readFile(join(lockPath, 'owner.json'), 'utf8');
    // Neither the retire nor the hand-off's temporary file can be written.
    await chmod(lockPath, 0o500);
    await chmod(dirname(lockPath), 0o500);
    const error = await release().then(
      () => undefined,
      (cause: unknown) => cause,
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain(`${lockPath} could not be released (`);
    expect((error as Error).message).toContain(') or handed to recovery (');
    expect((error as Error).cause).toMatchObject({ code: 'EACCES' });
    expect(await readFile(join(lockPath, 'owner.json'), 'utf8')).toBe(before);
    expect(await inspectWorktreeAdminLock(common)).toMatchObject({
      owner: { pid: process.pid, state: 'alive' },
    });
    await chmod(dirname(lockPath), 0o700);
    await chmod(lockPath, 0o700);
    expect(await readdir(lockPath)).toEqual(['owner.json']);
    // Only this process knows the token is no longer held, so its own next acquire recovers it.
    const again = await acquireWorktreeAdminLock(common, { signal, stuckAfterMs: 0 });
    await again();
    await expectNoResidue(lockPath);
  },
);

it('waits for a live holder in another process, then acquires', async ({
  common,
  lockPath,
  runs,
}) => {
  const holder = holdAdminLock(runs, common, 300);
  await holder.held;
  const release = await acquireWorktreeAdminLock(common, { signal });
  const acquired = Date.now();
  expect(acquired).toBeGreaterThanOrEqual(await holder.released);
  await release();
  expect((await holder.exited).code).toBe(0);
  await expectNoResidue(lockPath);
});

it('rejects with the abort reason while waiting and leaves the holder untouched', async ({
  common,
  lockPath,
}) => {
  // The parent of this test process is alive for the whole test.
  const owner = JSON.stringify({
    pid: process.ppid,
    host: hostname(),
    token: randomUUID(),
    osStartTime: null,
  });
  await plant(lockPath, owner);
  const controller = new AbortController();
  const reason = new Error('stop waiting');
  setTimeout(() => {
    controller.abort(reason);
  }, 100);
  await expect(acquireWorktreeAdminLock(common, { signal: controller.signal })).rejects.toBe(
    reason,
  );
  expect(await readdir(dirname(lockPath))).toEqual(['worktree-admin.lock']);
  expect(await readdir(lockPath)).toEqual(['owner.json']);
  expect(await readFile(join(lockPath, 'owner.json'), 'utf8')).toBe(owner);
});

/** The stuck refusal's message: it names the unlock command and never a manual removal. */
async function stuckMessage(
  common: string,
  lockPath: string,
  stuckAfterMs: number,
): Promise<string> {
  const error = await acquireWorktreeAdminLock(common, { signal, stuckAfterMs }).then(
    () => undefined,
    (cause: unknown) => cause,
  );
  expect(error).toBeInstanceOf(Error);
  const text = (error as Error).message;
  expect(text).not.toContain(`remove ${lockPath}`);
  return text;
}

it('refuses a remote owner after the stuck deadline, naming the lock, host and unlock command', async ({
  common,
  lockPath,
}) => {
  await plant(lockPath, { pid: 4242, host: 'elsewhere.invalid' });
  const started = Date.now();
  const text = await stuckMessage(common, lockPath, 100);
  expect(text).toContain(lockPath);
  expect(text).toContain('PID 4242 on elsewhere.invalid, another host');
  expect(text).toContain(
    `clear it with quiet-choir workflow unlock --worktree-admin ${common} --force-remote.`,
  );
  expect(Date.now() - started).toBeGreaterThanOrEqual(100);
  expect(await readdir(dirname(lockPath))).toEqual(['worktree-admin.lock']);
});

it('refuses unreadable ownership metadata after the stuck deadline, naming the unlock command', async ({
  common,
  lockPath,
}) => {
  await plant(lockPath, '{ torn');
  const text = await stuckMessage(common, lockPath, 50);
  expect(text).toContain(
    `${lockPath} is held by an owner whose metadata is incomplete or unreadable`,
  );
  expect(text).toContain(`clear it with quiet-choir workflow unlock --worktree-admin ${common}.`);
});

it('refuses a dead owner whose recoverer is on another host after the stuck deadline', async ({
  common,
  lockPath,
}) => {
  await plant(lockPath, { pid: deadPid() }, { pid: 4343, host: 'elsewhere.invalid' });
  const text = await stuckMessage(common, lockPath, 50);
  expect(text).toContain('recoverer PID 4343 on elsewhere.invalid, another host');
  expect(text).toContain(`workflow unlock --worktree-admin ${common} --force-remote.`);
  expect(await readdir(lockPath)).toEqual(['owner.json', 'recovery.json']);
});

it('tells the operator to wait for or stop a local holder of unknown liveness before unlocking', async ({
  common,
  lockPath,
}) => {
  const pid = deadPid();
  // kill(pid, 0) fails with EPERM: some process exists under that PID.
  const kill = process.kill.bind(process);
  vi.spyOn(process, 'kill').mockImplementation((target, sig) => {
    if (target === pid) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
    return kill(target, sig);
  });
  await plant(lockPath, { pid });
  const text = await stuckMessage(common, lockPath, 50);
  expect(text).toContain(
    `PID ${String(pid)} on ${hostname()}, whose liveness cannot be determined`,
  );
  expect(text).toContain(
    `Unlock refuses while PID ${String(pid)} may still exist on this machine: wait for it to exit or stop it, then clear the lock with quiet-choir workflow unlock --worktree-admin ${common}.`,
  );
  expect(text).not.toContain('--force-remote');
});

it('refuses to release a lock whose owner changed, and a later acquire still never hangs', async ({
  common,
  lockPath,
}) => {
  const release = await acquireWorktreeAdminLock(common, { signal });
  const replaced = { pid: process.pid, host: hostname(), token: randomUUID(), osStartTime: null };
  await writeFile(join(lockPath, 'owner.json'), JSON.stringify(replaced));
  await expect(release()).rejects.toThrow(`${lockPath} ownership was lost`);
  expect(JSON.parse(await readFile(join(lockPath, 'owner.json'), 'utf8'))).toEqual(replaced);
  // The replacement names this process under a token it does not hold, so it is reclaimed.
  const again = await acquireWorktreeAdminLock(common, { signal, stuckAfterMs: 0 });
  await again();
  await expectNoResidue(lockPath);
});

it('waits for a live recoverer without a stuck deadline', async ({ common, lockPath }) => {
  // A dead owner whose lock the (live) parent of this test process is recovering.
  await plant(lockPath, { pid: deadPid() }, { pid: process.ppid });
  const controller = new AbortController();
  const reason = new Error('stop waiting');
  setTimeout(() => {
    controller.abort(reason);
  }, 100);
  await expect(
    acquireWorktreeAdminLock(common, { signal: controller.signal, stuckAfterMs: 0 }),
  ).rejects.toBe(reason);
  expect(await readdir(lockPath)).toEqual(['owner.json', 'recovery.json']);
});

/** An unlock refusal's error, asserting it is a worktree.locked refusal that names the command. */
async function refusal(
  common: string,
  forceRemote = false,
): Promise<WorktreeAdminLockRefusedError> {
  const error = await unlockWorktreeAdminLock({ commonGitDir: common, forceRemote }).then(
    () => undefined,
    (cause: unknown) => cause,
  );
  expect(error).toBeInstanceOf(WorktreeAdminLockRefusedError);
  const refused = error as WorktreeAdminLockRefusedError;
  expect(refused.code).toBe('worktree.locked');
  return refused;
}

describe('inspectWorktreeAdminLock', () => {
  it('reports nothing when the lock is not held', async ({ common }) => {
    expect(await inspectWorktreeAdminLock(common)).toBeUndefined();
  });

  it('reports a live holder in another process with its token and acquisition time', async ({
    common,
    lockPath,
    runs,
  }) => {
    const holder = holdAdminLock(runs, common, 'forever');
    try {
      await holder.held;
      const view = await inspectWorktreeAdminLock(common);
      const owner = JSON.parse(await readFile(join(lockPath, 'owner.json'), 'utf8')) as {
        token: string;
      };
      expect(view).toEqual({
        commonGitDir: common,
        path: lockPath,
        owner: {
          pid: holder.child.pid,
          host: hostname(),
          token: owner.token,
          state: 'alive',
          osStartTime: null,
          acquiredAt: expect.any(String) as unknown,
        },
        recovery: null,
      });
      expect(new Date(view?.owner?.acquiredAt ?? '').toISOString()).toBe(view?.owner?.acquiredAt);
      // Unlock refuses the live holder and leaves the lock in place.
      const refused = await refusal(common, true);
      expect(refused.details).toMatchObject({
        lockPath,
        commonGitDir: common,
        role: 'owner',
        pid: holder.child.pid,
        state: 'alive',
      });
      expect(await readdir(lockPath)).toEqual(['owner.json']);
    } finally {
      holder.child.kill('SIGKILL');
      await holder.exited;
    }
  });

  it.for([
    ['dead', () => ({ pid: deadPid() })],
    ['released', () => ({ pid: process.pid, released: true })],
    ['remote', () => ({ pid: 4242, host: 'elsewhere.invalid' })],
  ] as const)('reports a %s owner', async ([state, owner], { common, lockPath }) => {
    await plant(lockPath, owner());
    expect(await inspectWorktreeAdminLock(common)).toMatchObject({
      owner: { state },
      recovery: null,
    });
  });

  it('reports unreadable ownership metadata as a warning with no owner', async ({
    common,
    lockPath,
  }) => {
    await plant(lockPath, '{ torn');
    const view = await inspectWorktreeAdminLock(common);
    expect(view).toMatchObject({ owner: null, recovery: null });
    expect(view?.warning).toMatch(/^owner\.json: /u);
  });

  it('reports a dead owner with a remote recoverer', async ({ common, lockPath }) => {
    await plant(lockPath, { pid: deadPid() }, { pid: 4343, host: 'elsewhere.invalid' });
    expect(await inspectWorktreeAdminLock(common)).toMatchObject({
      owner: { state: 'dead' },
      recovery: { pid: 4343, host: 'elsewhere.invalid', state: 'remote' },
    });
  });
});

describe('unlockWorktreeAdminLock', () => {
  it('returns no lock when none is held', async ({ common, lockPath }) => {
    expect(await unlockWorktreeAdminLock({ commonGitDir: common })).toEqual({
      commonGitDir: common,
      lockPath,
      lock: null,
    });
  });

  it('removes a dead owner and its dead recoverer without residue', async ({
    common,
    lockPath,
  }) => {
    const pid = deadPid();
    await plant(lockPath, { pid }, { pid });
    expect(await unlockWorktreeAdminLock({ commonGitDir: common })).toEqual({
      commonGitDir: common,
      lockPath,
      lock: {
        path: lockPath,
        owner: { pid, host: hostname(), state: 'dead' },
        recovery: { pid, host: hostname(), state: 'dead' },
        action: 'removed',
      },
    });
    await expectNoResidue(lockPath);
  });

  it('removes a released owner', async ({ common, lockPath }) => {
    await plant(lockPath, { pid: process.pid, released: true });
    expect((await unlockWorktreeAdminLock({ commonGitDir: common })).lock).toMatchObject({
      owner: { pid: process.pid, state: 'released' },
      action: 'removed',
    });
    await expectNoResidue(lockPath);
  });

  it('clears a lock handed to recovery by a failed release', async ({ common, lockPath }) => {
    const release = await acquireWorktreeAdminLock(common, { signal });
    failNextRetire(lockPath);
    await expect(release()).rejects.toMatchObject({ code: 'EIO' });
    expect((await unlockWorktreeAdminLock({ commonGitDir: common })).lock).toMatchObject({
      owner: { pid: process.pid, host: hostname(), state: 'released' },
      action: 'removed',
    });
    await expectNoResidue(lockPath);
  });

  it('removes unreadable ownership metadata with a warning', async ({ common, lockPath }) => {
    await plant(lockPath, '{ torn');
    const { lock } = await unlockWorktreeAdminLock({ commonGitDir: common });
    expect(lock).toMatchObject({ owner: null, recovery: null, action: 'removed' });
    expect(lock?.warning).toMatch(/^owner\.json: /u);
    await expectNoResidue(lockPath);
  });

  it('refuses a local owner of unknown liveness even with forceRemote', async ({
    common,
    lockPath,
  }) => {
    const pid = deadPid();
    const kill = process.kill.bind(process);
    vi.spyOn(process, 'kill').mockImplementation((target, sig) => {
      if (target === pid) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
      return kill(target, sig);
    });
    await plant(lockPath, { pid });
    const refused = await refusal(common, true);
    expect(refused.message).toContain('is unverifiable; unlock never stops a process');
    expect(refused.details).toMatchObject({ role: 'owner', pid, state: 'unknown' });
    expect(await readdir(lockPath)).toEqual(['owner.json']);
  });

  it('refuses a remote owner without forceRemote, naming --force-remote, and removes it with it', async ({
    common,
    lockPath,
  }) => {
    await plant(lockPath, { pid: deadPid(), host: 'elsewhere.invalid' });
    const refused = await refusal(common);
    expect(refused.message).toContain(
      `rerun with quiet-choir workflow unlock --worktree-admin ${common} --force-remote.`,
    );
    expect(refused.details).toMatchObject({
      lockPath,
      commonGitDir: common,
      role: 'owner',
      host: 'elsewhere.invalid',
      state: 'remote',
      next: [
        {
          why: 'Only if elsewhere.invalid is this machine under an old name or is permanently gone.',
          argv: ['quiet-choir', 'workflow', 'unlock', '--worktree-admin', common, '--force-remote'],
        },
      ],
    });
    expect(await readdir(lockPath)).toEqual(['owner.json']);
    expect(
      (await unlockWorktreeAdminLock({ commonGitDir: common, forceRemote: true })).lock,
    ).toMatchObject({ owner: { host: 'elsewhere.invalid', state: 'dead' }, action: 'removed' });
    await expectNoResidue(lockPath);
  });

  it('refuses a remote recoverer over a dead owner without forceRemote', async ({
    common,
    lockPath,
  }) => {
    await plant(lockPath, { pid: deadPid() }, { pid: deadPid(), host: 'elsewhere.invalid' });
    const refused = await refusal(common);
    expect(refused.details).toMatchObject({ role: 'recovery', state: 'remote' });
    expect(await readdir(lockPath)).toEqual(['owner.json', 'recovery.json']);
  });

  it('names the plain command, behind the given launcher, for a live local holder', async ({
    common,
    lockPath,
  }) => {
    await plant(lockPath, { pid: process.ppid });
    const error = await unlockWorktreeAdminLock({
      commonGitDir: common,
      commandLauncher: ['node', '/abs/bin/run.js'],
    }).catch((cause: unknown) => cause as WorktreeAdminLockRefusedError);
    expect(error).toBeInstanceOf(WorktreeAdminLockRefusedError);
    expect((error as WorktreeAdminLockRefusedError).details).toMatchObject({
      state: 'alive',
      next: [
        {
          argv: ['node', '/abs/bin/run.js', 'workflow', 'unlock', '--worktree-admin', common],
        },
      ],
    });
  });

  it('refuses with changed and keeps the new lock when the owner changes before removal', async ({
    lockPath,
  }) => {
    await plant(lockPath, { pid: deadPid() });
    const observed = await observeUnlock('worktree-admin', lockPath, null);
    const replacement = JSON.stringify({
      pid: process.pid,
      host: hostname(),
      token: randomUUID(),
      osStartTime: null,
    });
    await writeFile(join(lockPath, 'owner.json'), replacement);
    const changed = new Error('changed during unlock');
    if (observed === undefined) throw new Error('The planted lock was not observed.');
    await expect(removeObservedLock(observed, () => changed)).rejects.toBe(changed);
    expect(await readdir(dirname(lockPath))).toEqual(['worktree-admin.lock']);
    expect(await readFile(join(lockPath, 'owner.json'), 'utf8')).toBe(replacement);
  });

  it('removes a dead owner whose recovery marker is unreadable, with a warning', async ({
    common,
    lockPath,
  }) => {
    await plant(lockPath, { pid: deadPid() });
    await writeFile(join(lockPath, 'recovery.json'), '{ torn');
    const { lock } = await unlockWorktreeAdminLock({ commonGitDir: common });
    expect(lock).toMatchObject({ owner: { state: 'dead' }, recovery: null, action: 'removed' });
    expect(lock?.warning).toMatch(/^recovery\.json: /u);
    await expectNoResidue(lockPath);
  });

  it('defers to a live recoverer that claimed the lock after observation', async ({ lockPath }) => {
    await plant(lockPath, { pid: deadPid() });
    const observed = await observeUnlock('worktree-admin', lockPath, null);
    if (observed === undefined) throw new Error('The planted lock was not observed.');
    // The (live) parent of this test process claims recovery before unlock does.
    const claim = JSON.stringify({
      pid: process.ppid,
      host: hostname(),
      token: randomUUID(),
      osStartTime: null,
    });
    await writeFile(join(lockPath, 'recovery.json'), claim);
    const changed = new Error('changed during unlock');
    await expect(removeObservedLock(observed, () => changed)).rejects.toBe(changed);
    expect(await readdir(lockPath)).toEqual(['owner.json', 'recovery.json']);
    expect(await readFile(join(lockPath, 'recovery.json'), 'utf8')).toBe(claim);
  });

  it('holds the recovery claim while it retires, so a concurrent recoverer cannot take the lock', async ({
    common,
    lockPath,
  }) => {
    const pid = deadPid();
    await plant(lockPath, { pid });
    const controller = new AbortController();
    const reason = new Error('stop waiting');
    let contender: Promise<unknown> | undefined;
    beforeRename(lockPath, '.gone', async () => {
      // Unlock holds its claim now: the dead owner's lock carries unlock's live marker.
      const marker = JSON.parse(await readFile(join(lockPath, 'recovery.json'), 'utf8')) as {
        pid: number;
      };
      expect(marker.pid).toBe(process.pid);
      setTimeout(() => {
        controller.abort(reason);
      }, 150);
      // An automatic recoverer waits on the live claim instead of retiring and replacing the lock.
      contender = acquireWorktreeAdminLock(common, {
        signal: controller.signal,
        stuckAfterMs: 0,
        probeOwner: false,
      }).then(
        () => 'acquired',
        (error: unknown) => error,
      );
      expect(await contender).toBe(reason);
      expect(await readdir(lockPath)).toEqual(['owner.json', 'recovery.json']);
      expect(await readdir(dirname(lockPath))).toEqual(['worktree-admin.lock']);
    });
    expect((await unlockWorktreeAdminLock({ commonGitDir: common })).lock).toMatchObject({
      owner: { pid, state: 'dead' },
      action: 'removed',
    });
    expect(await contender).toBe(reason);
    await expectNoResidue(lockPath);
  });

  it('refuses with worktree.locked, never removed, when the lock is replaced before its claim', async ({
    common,
    lockPath,
  }) => {
    const pid = deadPid();
    await plant(lockPath, { pid }, { pid });
    const replacement = JSON.stringify({
      pid: process.ppid,
      host: hostname(),
      token: randomUUID(),
      osStartTime: null,
    });
    // Just before unlock takes the dead marker aside, a recoverer retires the lock and a live
    // owner publishes a new one.
    beforeRename(join(lockPath, 'recovery.json'), '.stale', async () => {
      await rm(lockPath, { recursive: true });
      await mkdir(lockPath);
      await writeFile(join(lockPath, 'owner.json'), replacement);
    });
    const error = await unlockWorktreeAdminLock({ commonGitDir: common }).then(
      (result) => result,
      (cause: unknown) => cause,
    );
    expect(error).toBeInstanceOf(WorktreeAdminLockRefusedError);
    expect(error).toMatchObject({
      code: 'worktree.locked',
      message: `Worktree administration lock ${lockPath} changed during unlock; retry.`,
    });
    // The new lock stays, without unlock's marker.
    expect(await readdir(dirname(lockPath))).toEqual(['worktree-admin.lock']);
    expect(await readdir(lockPath)).toEqual(['owner.json']);
    expect(await readFile(join(lockPath, 'owner.json'), 'utf8')).toBe(replacement);
  });
});

describe('resolveCommonGitDir', () => {
  const child: HarnessProcess = {
    pid: 4242,
    pgid: 4242,
    binary: 'git',
    cwd: '/repo',
    startedAt: '2026-01-01T00:00:00.000Z',
    osStartTime: null,
  };

  /** A runner that spawns a fake child, which `during` observes while it runs. */
  function runnerWith(common: string, during: () => void): ProcessRunner {
    return {
      run: async (_request, invocation) => {
        const registration = await invocation.trackProcess(child);
        during();
        await registration.release();
        return {
          code: 0,
          signal: null,
          stdout: `${common}\n`,
          stderr: '',
          truncated: false,
          durationMs: 1,
        };
      },
    };
  }

  it('registers the rev-parse child with a supervisor until it is reaped', async ({ common }) => {
    const supervisor = new ProcessSupervisor();
    const track = vi.spyOn(supervisor, 'track');
    const forget = vi.fn();
    track.mockImplementation((tracked) => {
      expect(tracked).toBe(child);
      return forget;
    });
    const resolved = await resolveCommonGitDir(
      common,
      runnerWith(common, () => {
        expect(track).toHaveBeenCalledOnce();
        expect(forget).not.toHaveBeenCalled();
      }),
      new AbortController().signal,
      supervisor,
    );
    expect(resolved).toBe(common);
    expect(forget).toHaveBeenCalledOnce();
  });

  it('runs without a supervisor', async ({ common }) => {
    expect(
      await resolveCommonGitDir(
        common,
        runnerWith(common, () => undefined),
        new AbortController().signal,
      ),
    ).toBe(common);
  });
});

it('reports a displaced live lock that could not be put back, and keeps it from the sweep', async ({
  common,
  lockPath,
}) => {
  const live = { pid: process.pid, host: hostname(), token: randomUUID(), osStartTime: null };
  const third = { ...live, token: randomUUID() };
  await plant(lockPath, { pid: deadPid() });
  // Another recoverer replaces the dead owner's lock with a live one just before this retire, and a
  // third owner publishes before the rename back.
  beforeRename(lockPath, '.gone', async () => {
    await rm(lockPath, { recursive: true });
    expect(await publishLock(lockPath, live)).toBe('published');
    renameHook.current = {
      matches: (from, to) => from.endsWith('.gone') && to === lockPath,
      before: async () => {
        expect(await publishLock(lockPath, third)).toBe('published');
      },
    };
  });
  const failure = await acquireWorktreeAdminLock(common, { signal }).then(
    () => undefined,
    (error: unknown) => error,
  );
  const tombstones = async () =>
    (await readdir(dirname(lockPath))).filter((name) => name.endsWith('.gone'));
  const [name] = await tombstones();
  expect(failure).toMatchObject({ cause: { code: 'ENOTEMPTY' } });
  expect((failure as Error).message).toContain(
    `changed during recovery. The lock that was moved aside could not be put back`,
  );
  expect((failure as Error).message).toContain(join(dirname(lockPath), name ?? ''));
  expect(JSON.parse(await readFile(join(lockPath, 'owner.json'), 'utf8'))).toEqual(third);
  // The next owner's sweep leaves the displaced lock, whose owner still runs.
  await rm(lockPath, { recursive: true });
  const release = await acquireWorktreeAdminLock(common, { signal });
  expect(await tombstones()).toEqual([name]);
  await release();
});
