import { describe, expect, it } from 'vitest';

import { formatArgv } from '../src/workflow/runtime/commands.js';
import type { RunLockView, RunOwnership } from '../src/workflow/runtime/lock.js';
import type { HarnessProcessInspection } from '../src/workflow/runtime/process-registry.js';
import type { RunRecord, StepRecord } from '../src/workflow/runtime/record.js';
import {
  damagedRecordCode,
  interruptedRemovalShape,
  ownershipHold,
  removalRefusal,
  removalVerdict,
  type InterruptedRemovalEntry,
  type InterruptedRemovalFacts,
  type RemovalVerdict,
} from '../src/workflow/runtime/removal-decision.js';

// Removal guards as a pure table: no state directory, lock or process.
type OwnerState = NonNullable<RunLockView['owner']>['state'];
type MarkerState = NonNullable<RunLockView['recovery']>['state'];
type ChildState = 'none' | HarnessProcessInspection['state'];

function lock(
  kind: RunLockView['kind'],
  owner: OwnerState | 'unreadable' | null,
  recovery: MarkerState | 'unreadable' | null = null,
): RunLockView {
  return {
    kind,
    path: `/state/${kind}`,
    owner:
      owner === null || owner === 'unreadable'
        ? null
        : { pid: 4242, host: owner === 'remote' ? 'far' : 'here', state: owner, osStartTime: null },
    recovery:
      recovery === null || recovery === 'unreadable'
        ? null
        : { pid: 4343, host: recovery === 'remote' ? 'far' : 'here', state: recovery },
    ...(owner === 'unreadable' ? { warning: 'owner.json: Unexpected token' } : {}),
    ...(recovery === 'unreadable' ? { warning: 'recovery.json: Unexpected token' } : {}),
  };
}

function observed(locks: readonly RunLockView[], children: ChildState = 'none'): RunOwnership {
  const first = locks[0];
  return {
    locked: locks.length > 0,
    owner: first?.owner ?? null,
    processes:
      children === 'none'
        ? []
        : [
            { file: '1.json', process: null, state: 'dead' },
            { file: '2.json', process: null, state: children },
          ],
    locks,
  };
}

function run(status: RunRecord['status'], waiting = false): Pick<RunRecord, 'status' | 'steps'> {
  const step = (state: StepRecord['status']): StepRecord =>
    ({ kind: 'ask', status: state }) as unknown as StepRecord;
  return {
    status,
    steps: { done: step('completed'), ...(waiting ? { question: step('waiting') } : {}) },
  };
}

/** The observation with a lock that was moved aside while its owner may still run. */
function displaced(ownership: RunOwnership, state: 'alive' | 'unknown'): RunOwnership {
  const path = '/state/run-1/lock.7.uuid.gone';
  return { ...ownership, displaced: [{ path, pid: 4444, host: 'here', state }] };
}

const unlocked = observed([]);
const dead = observed([lock('primary', 'dead'), lock('guard', 'dead')]);

describe('removalVerdict', () => {
  it.each([
    ['completed', false, false, 'remove'],
    ['cancelled', false, false, 'remove'],
    ['failed', false, false, 'remove'],
    ['failed', true, false, 'active'],
    ['completed', true, false, 'active'],
    ['running', false, false, 'active'],
    ['suspended', false, false, 'active'],
    ['suspended', true, false, 'active'],
    ['running', false, true, 'remove'],
    ['suspended', true, true, 'remove'],
    ['failed', true, true, 'remove'],
  ] as const)('status %s, waiting %s, force %s: %s', (status, waiting, force, kind) => {
    for (const ownership of [unlocked, dead])
      expect(removalVerdict(run(status, waiting), ownership, { force }).kind).toBe(kind);
  });

  it('lists waiting steps and the status of an active run', () => {
    expect(removalVerdict(run('failed', true), unlocked, { force: false })).toEqual({
      kind: 'active',
      status: 'failed',
      waiting: ['question'],
    });
  });

  it.each<[string, RunLockView[], string, string]>([
    ['live primary owner', [lock('primary', 'alive')], 'owner', 'alive'],
    ['unknown primary owner', [lock('primary', 'unknown')], 'owner', 'unknown'],
    ['remote primary owner', [lock('primary', 'remote')], 'owner', 'remote'],
    ['live guard owner', [lock('primary', 'dead'), lock('guard', 'alive')], 'owner', 'alive'],
    ['guard alone, live', [lock('guard', 'alive')], 'owner', 'alive'],
    ['live recoverer', [lock('primary', 'dead', 'alive')], 'recovery', 'alive'],
    ['unknown recoverer', [lock('primary', 'released', 'unknown')], 'recovery', 'unknown'],
    ['remote recoverer', [lock('primary', 'dead', 'remote')], 'recovery', 'remote'],
    ['unreadable owner', [lock('primary', 'unreadable')], 'owner', 'unreadable'],
    ['missing owner', [lock('primary', null)], 'owner', 'unreadable'],
    ['unreadable marker', [lock('primary', 'dead', 'unreadable')], 'recovery', 'unreadable'],
  ])('refuses a %s even with force', (_name, locks, role, reason) => {
    for (const force of [false, true])
      for (const children of ['none', 'alive'] as const)
        expect(
          removalVerdict(run('completed'), observed(locks, children), { force }),
        ).toMatchObject({ kind: 'locked', role, reason });
  });

  it('decides by the top-level owner of an observation without lock views', () => {
    const top = (owner: RunOwnership['owner']): RunOwnership => ({
      locked: true,
      owner,
      processes: [],
      locks: [],
      warning: 'owner.json: bad',
    });
    expect(removalVerdict(run('completed'), top(null), { force: true })).toMatchObject({
      kind: 'locked',
      reason: 'unreadable',
      warning: 'owner.json: bad',
    });
    expect(
      removalVerdict(
        run('completed'),
        top({ pid: 1, host: 'h', state: 'alive', osStartTime: null }),
        { force: true },
      ),
    ).toMatchObject({ kind: 'locked', reason: 'alive' });
    expect(
      removalVerdict(
        run('completed'),
        top({ pid: 1, host: 'h', state: 'dead', osStartTime: null }),
        { force: true },
      ).kind,
    ).toBe('remove');
  });

  it.each<[OwnerState, MarkerState | null, ChildState, boolean, RemovalVerdict['kind']]>([
    ['dead', null, 'alive', true, 'orphans'],
    ['dead', null, 'unknown', false, 'orphans'],
    ['released', null, 'alive', true, 'orphans'],
    ['released', 'dead', 'unknown', true, 'orphans'],
    ['dead', null, 'dead', false, 'remove'],
    ['dead', null, 'reused', true, 'remove'],
    ['released', 'dead', 'none', false, 'remove'],
  ])('owner %s, recoverer %s, child %s, force %s: %s', (owner, recovery, children, force, kind) => {
    expect(
      removalVerdict(run('completed'), observed([lock('primary', owner, recovery)], children), {
        force,
      }).kind,
    ).toBe(kind);
  });

  it('ranks orphans ahead of an active status', () => {
    expect(
      removalVerdict(run('running'), observed([lock('primary', 'dead')], 'alive'), {
        force: false,
      }).kind,
    ).toBe('orphans');
  });
});

describe('ownershipHold', () => {
  it.each<[string, RunOwnership, string | null, string | null]>([
    ['no lock', unlocked, null, null],
    ['dead owners', dead, null, null],
    ['a live owner', observed([lock('primary', 'alive')]), 'locked', 'alive'],
    ['an unknown owner', observed([lock('primary', 'unknown')]), 'locked', 'unknown'],
    ['a remote owner', observed([lock('guard', 'remote')]), 'locked', 'remote'],
    ['an unreadable owner', observed([lock('primary', 'unreadable')]), 'locked', 'unreadable'],
    [
      'an unreadable owner with a live child',
      observed([lock('primary', 'unreadable')], 'alive'),
      'locked',
      'unreadable',
    ],
    ['a live recoverer', observed([lock('primary', 'dead', 'alive')]), 'locked', 'alive'],
    ['a live orphan', observed([lock('primary', 'dead')], 'alive'), 'orphans', null],
    ['an unknown orphan', observed([lock('primary', 'released')], 'unknown'), 'orphans', null],
    ['a dead child', observed([lock('primary', 'dead')], 'dead'), null, null],
    ['a live displaced owner', displaced(unlocked, 'alive'), 'locked', 'alive'],
    ['an unknown displaced owner', displaced(dead, 'unknown'), 'locked', 'unknown'],
  ])('%s: %s', (_name, ownership, kind, reason) => {
    const hold = ownershipHold(ownership);
    expect(hold?.kind ?? null).toBe(kind);
    if (hold?.kind === 'locked') expect(hold.reason).toBe(reason);
  });

  it('names a lock at its path before a displaced one, and a displaced one before orphans', () => {
    expect(ownershipHold(displaced(observed([lock('guard', 'unknown')]), 'alive'))).toMatchObject({
      role: 'owner',
      reason: 'unknown',
      pid: 4242,
    });
    expect(
      ownershipHold(displaced(observed([lock('primary', 'dead')], 'alive'), 'alive')),
    ).toMatchObject({ kind: 'locked', role: 'displaced', pid: 4444 });
  });

  it('is exactly the lock and orphan part of removalVerdict, whatever the record says', () => {
    const observations = [
      unlocked,
      dead,
      observed([lock('primary', 'alive')]),
      observed([lock('primary', 'dead', 'unknown')]),
      observed([lock('primary', 'dead')], 'alive'),
      displaced(unlocked, 'alive'),
    ];
    for (const ownership of observations)
      for (const record of [run('completed'), run('running'), run('failed', true)])
        for (const force of [false, true]) {
          const verdict = removalVerdict(record, ownership, { force });
          const hold = ownershipHold(ownership);
          if (hold) expect(verdict).toEqual(hold);
          else expect(['remove', 'active']).toContain(verdict.kind);
        }
  });
});

describe('removalRefusal', () => {
  const stateDir = '/state';
  const refuse = (verdict: RemovalVerdict) => {
    if (verdict.kind === 'remove') throw new Error('expected a refusal');
    return removalRefusal('run-1', stateDir, verdict);
  };

  it('points a remote owner to unlock --force-remote', () => {
    const refusal = refuse(
      removalVerdict(run('completed'), observed([lock('primary', 'remote')]), { force: true }),
    );
    expect(refusal.code).toBe('run.locked');
    expect(refusal.message).toContain(
      'quiet-choir workflow unlock run-1 --state-dir /state --force-remote',
    );
    expect(refusal.details).toMatchObject({ kind: 'primary', role: 'owner', state: 'remote' });
  });

  it('points unreadable metadata to unlock and a live owner to waiting', () => {
    const unreadable = refuse(
      removalVerdict(run('completed'), observed([lock('primary', 'unreadable')]), { force: true }),
    );
    expect(unreadable.message).toContain('quiet-choir workflow unlock run-1 --state-dir /state,');
    expect(unreadable.message).not.toContain('--force-remote');
    const live = refuse(
      removalVerdict(run('completed'), observed([lock('guard', 'alive')]), { force: true }),
    );
    expect(live.message).toMatch(/guard lock owner PID 4242 on here is alive; --force does not/u);
  });

  it('names the tombstone of a displaced lock and its owner, with no unlock command', () => {
    const refusal = refuse(
      removalVerdict(run('completed'), displaced(unlocked, 'unknown'), { force: true }),
    );
    const tombstone = '/state/run-1/lock.7.uuid.gone';
    expect(refusal).toEqual({
      code: 'run.locked',
      message: `A lock of run run-1 was moved aside to ${tombstone}, and its owner PID 4444 on here is unverifiable; removing the run would delete that lock, and --force does not override it. Check whether that process still works on the run: if so, wait for it to exit or stop it; if not, delete that directory. Then retry.`,
      details: {
        lockPath: tombstone,
        kind: 'primary',
        role: 'displaced',
        pid: 4444,
        host: 'here',
        state: 'unknown',
        tombstone,
      },
    });
  });

  describe('behind a launcher', () => {
    const launcher = [process.execPath, '/abs/bin/run.js'];
    const unlock = [...launcher, 'workflow', 'unlock', 'run-1', '--state-dir', '/state'];
    const refuseWith = (verdict: RemovalVerdict, program?: readonly string[]) => {
      if (verdict.kind === 'remove') throw new Error('expected a refusal');
      return removalRefusal('run-1', stateDir, verdict, program);
    };

    it('builds the remote and unreadable commands from details.next', () => {
      const remote = refuseWith(
        removalVerdict(run('completed'), observed([lock('primary', 'remote')]), { force: true }),
        launcher,
      );
      expect(remote.details).toMatchObject({
        next: [{ why: expect.any(String) as unknown, argv: [...unlock, '--force-remote'] }],
      });
      expect(remote.message).toContain(formatArgv([...unlock, '--force-remote']));
      const unreadable = refuseWith(
        removalVerdict(run('completed'), observed([lock('primary', 'unreadable')]), {
          force: true,
        }),
        launcher,
      );
      expect(unreadable.details).toMatchObject({
        next: [{ why: expect.any(String) as unknown, argv: unlock }],
      });
      expect(unreadable.message).toContain(`${formatArgv(unlock)},`);
      expect(JSON.stringify(unreadable.details)).not.toContain('--force-remote');
    });

    it('starts the orphans recovery command with the launcher', () => {
      const orphans = refuseWith(
        removalVerdict(run('completed'), observed([lock('primary', 'dead')], 'alive'), {
          force: true,
        }),
        launcher,
      );
      expect(orphans.code).toBe('run.orphans');
      expect(orphans.message).toContain(
        formatArgv([
          ...launcher,
          'workflow',
          'resume',
          'run-1',
          '--state-dir',
          '/state',
          '--kill-orphans',
        ]),
      );
      expect(orphans.message).not.toContain('quiet-choir workflow');
    });

    it('falls back to the default launcher and gives live owners no entry', () => {
      const remote = refuseWith(
        removalVerdict(run('completed'), observed([lock('primary', 'remote')]), { force: true }),
      );
      expect(remote.details).toMatchObject({
        next: [
          {
            argv: [
              'quiet-choir',
              'workflow',
              'unlock',
              'run-1',
              '--state-dir',
              '/state',
              '--force-remote',
            ],
          },
        ],
      });
      for (const state of ['alive', 'unknown'] as const) {
        const live = refuseWith(
          removalVerdict(run('completed'), observed([lock('guard', state)]), { force: true }),
          launcher,
        );
        expect(live.details).not.toHaveProperty('next');
        expect(live.message).not.toContain('unlock');
      }
    });
  });

  it('explains orphans and active runs with their details', () => {
    const orphans = refuse(
      removalVerdict(run('completed'), observed([lock('primary', 'dead')], 'alive'), {
        force: true,
      }),
    );
    expect(orphans.code).toBe('run.orphans');
    expect(orphans.message).toContain('--kill-orphans');
    expect(orphans.message).toContain(
      'quiet-choir workflow resume run-1 --state-dir /state --kill-orphans',
    );
    expect(orphans.details).toMatchObject({ owner: { state: 'dead' }, processes: [{}, {}] });
    const active = refuse(removalVerdict(run('failed', true), unlocked, { force: false }));
    expect(active).toMatchObject({
      code: 'run.active',
      details: { status: 'failed', waiting: ['question'] },
    });
    expect(active.message).toContain('still has waiting steps (waiting: question)');
    expect(active.message).toContain('--force');
  });
});

describe('damagedRecordCode', () => {
  // An allowlist: only content failures qualify, so an access or I/O problem never removes a run.
  it.each<[string | null, boolean]>([
    [null, true],
    ['EISDIR', true],
    ['ENOTDIR', true],
    ['EACCES', false],
    ['EPERM', false],
    ['EIO', false],
    ['EMFILE', false],
    ['ENFILE', false],
    ['ENOENT', false],
    ['EBUSY', false],
    ['', false],
  ])('%s qualifies: %s', (code, expected) => {
    expect(damagedRecordCode(code)).toBe(expected);
  });
});

describe('interruptedRemovalShape', () => {
  const lockDir: InterruptedRemovalEntry = { name: 'lock', kind: 'directory', lockStray: false };
  const entry = (
    name: string,
    kind: InterruptedRemovalEntry['kind'] = 'file',
    lockStray = false,
  ): InterruptedRemovalEntry => ({ name, kind, lockStray });
  const directory = (...entries: InterruptedRemovalEntry[]) => ({
    symlinkOrNotDirectory: false,
    entries,
  });
  const facts = (overrides: Partial<InterruptedRemovalFacts> = {}): InterruptedRemovalFacts => ({
    validRunId: true,
    recordPresent: false,
    inboxSibling: false,
    cancelSibling: false,
    backups: 0,
    directory: directory(lockDir),
    ...overrides,
  });

  // Accepted: what a removal stopped after its flat commit point leaves, and nothing else.
  it.each<[string, Partial<InterruptedRemovalFacts>]>([
    ['an absent directory with a backup', { directory: null, backups: 1 }],
    ['an empty directory', { directory: directory() }],
    ['a lock directory only', {}],
    ['a lock directory and backups', { backups: 2 }],
    [
      'a lock and a .gone stray of it',
      { directory: directory(lockDir, entry('lock.123.uuid.gone', 'directory', true)) },
    ],
    [
      'only a .tmp stray of the lock',
      { directory: directory(entry('lock.9.uuid.tmp', 'directory', true)) },
    ],
  ])('accepts %s', (_name, overrides) => {
    expect(interruptedRemovalShape(facts(overrides))).toBe(true);
  });

  // Rejected: anything a live, starting or launch-only run, or a stranger, could hold.
  it.each<[string, Partial<InterruptedRemovalFacts>]>([
    ['a lock that is a file', { directory: directory(entry('lock')) }],
    [
      'journal.jsonl (a run before its first snapshot)',
      { directory: directory(lockDir, entry('journal.jsonl')) },
    ],
    [
      'launch/ (a leftover launch directory)',
      { directory: directory(entry('launch', 'directory')) },
    ],
    ['inbox/', { directory: directory(lockDir, entry('inbox', 'directory')) }],
    ['an unknown file', { directory: directory(entry('notes.txt')) }],
    ['an unknown entry of another kind', { directory: directory(entry('socket', 'other')) }],
    [
      'a stray of another lock name',
      { directory: directory(entry('other.1.uuid.gone', 'directory')) },
    ],
    [
      'a symbolic link or non-directory at the run path',
      { directory: { symlinkOrNotDirectory: true, entries: [] }, backups: 1 },
    ],
    ['no directory and no backups', { directory: null, backups: 0 }],
    ['a record present', { recordPresent: true }],
    ['a record present with only backups', { recordPresent: true, directory: null, backups: 1 }],
    ['a legacy .inbox sibling', { inboxSibling: true }],
    ['a legacy .cancel.json sibling', { cancelSibling: true }],
    ['an invalid ID', { validRunId: false }],
  ])('rejects %s', (_name, overrides) => {
    expect(interruptedRemovalShape(facts(overrides))).toBe(false);
  });
});
