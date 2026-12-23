import { describe, expect, it } from 'vitest';

import type { RunLockView, RunOwnership } from '../src/workflow/runtime/lock.js';
import type { HarnessProcessInspection } from '../src/workflow/runtime/process-registry.js';
import type { StepRecord } from '../src/workflow/runtime/record.js';
import {
  classifyRecovery,
  countCompletedSteps,
  crashLoopMessage,
  decideStaleRecovery,
  decideUnlock,
  STALE_RECOVERY_CAP,
  unlockAdvice,
  type RecoveryClass,
  type UnlockDecision,
  type UnlockHolder,
  type UnlockObservation,
} from '../src/workflow/runtime/recovery-decision.js';

// Recovery rules as a pure table: no state directory, lock or process.
type OwnerState = NonNullable<RunOwnership['owner']>['state'];
type MarkerState = NonNullable<RunLockView['recovery']>['state'];
type ProcessStates = 'none' | HarnessProcessInspection['state'];

function lock(
  kind: RunLockView['kind'],
  owner: OwnerState | null,
  recovery: MarkerState | null = null,
): RunLockView {
  return {
    kind,
    path: `/state/${kind}`,
    owner: owner === null ? null : { pid: 4242, host: 'here', state: owner, osStartTime: null },
    recovery: recovery === null ? null : { pid: 4343, host: 'here', state: recovery },
  };
}

/** A primary lock (the top-level owner) with an optional marker, plus an optional guard lock. */
function ownership(
  owner: OwnerState | null,
  processes: ProcessStates,
  options: { recovery?: MarkerState | null; guard?: RunLockView } = {},
): RunOwnership {
  return {
    locked: true,
    owner: owner === null ? null : { pid: 4242, host: 'here', state: owner, osStartTime: null },
    processes:
      processes === 'none'
        ? []
        : [
            { file: '1.json', process: null, state: 'dead' },
            { file: '2.json', process: null, state: processes },
          ],
    locks: [
      lock('primary', owner, options.recovery ?? null),
      ...(options.guard ? [options.guard] : []),
    ],
  };
}

const owners: readonly (OwnerState | null)[] = [
  null,
  'alive',
  'unknown',
  'remote',
  'dead',
  'released',
];
const markers: readonly (MarkerState | null)[] = [null, 'alive', 'unknown', 'remote', 'dead'];
const processStates: readonly ProcessStates[] = ['none', 'dead', 'reused', 'alive', 'unknown'];

function expected(
  owner: OwnerState | null,
  processes: ProcessStates,
  recovery: MarkerState | null = null,
): RecoveryClass {
  if (owner !== 'dead' && owner !== 'released') return 'held';
  if (recovery !== null && recovery !== 'dead') return 'held';
  return processes === 'alive' || processes === 'unknown' ? 'orphans' : 'reclaimable';
}

describe('classifyRecovery', () => {
  it('treats a missing lock as free', () => {
    expect(classifyRecovery({ locked: false, owner: null, processes: [], locks: [] })).toBe('free');
  });

  it.each(
    owners.flatMap((owner) =>
      markers.flatMap((recovery) =>
        processStates.map((processes) => [owner, recovery, processes] as const),
      ),
    ),
  )(
    'classifies owner %s with recovery marker %s and processes %s',
    (owner, recovery, processes) => {
      expect(classifyRecovery(ownership(owner, processes, { recovery }))).toBe(
        expected(owner, processes, recovery),
      );
    },
  );

  it.each(
    owners.flatMap((guard) =>
      markers.flatMap((recovery) =>
        (['dead', 'released'] as const).map((primary) => [primary, guard, recovery] as const),
      ),
    ),
  )(
    'with a reclaimable %s primary, classifies a guard owned %s with recovery marker %s',
    (primary, guard, recovery) => {
      expect(
        classifyRecovery(ownership(primary, 'none', { guard: lock('guard', guard, recovery) })),
      ).toBe(expected(guard, 'none', recovery));
    },
  );

  it('holds a run whose guard alone is locked by a live owner, and frees one without locks', () => {
    const guardOnly: RunOwnership = {
      locked: true,
      owner: { pid: 4242, host: 'here', state: 'dead', osStartTime: null },
      processes: [],
      locks: [lock('primary', 'dead'), lock('guard', 'alive')],
    };
    expect(classifyRecovery(guardOnly)).toBe('held');
    expect(classifyRecovery({ ...guardOnly, locks: [lock('guard', 'dead', 'dead')] })).toBe(
      'reclaimable',
    );
  });

  it('holds a reclaimable owner when any lock carries a warning', () => {
    const warned: RunLockView = { ...lock('guard', 'dead'), warning: 'recovery.json: bad JSON' };
    expect(classifyRecovery(ownership('dead', 'none', { guard: warned }))).toBe('held');
  });

  it('falls back to the top-level owner when the observation has no per-lock view', () => {
    const base = { locked: true, processes: [], locks: [] } as const;
    expect(
      classifyRecovery({ ...base, owner: { pid: 1, host: 'h', state: 'dead', osStartTime: null } }),
    ).toBe('reclaimable');
    expect(
      classifyRecovery({
        ...base,
        owner: { pid: 1, host: 'h', state: 'alive', osStartTime: null },
      }),
    ).toBe('held');
  });

  it('holds an unreadable lock even with a warning and no processes', () => {
    expect(
      classifyRecovery({
        locked: true,
        owner: null,
        processes: [],
        warning: 'bad owner.json',
        locks: [],
      }),
    ).toBe('held');
  });
});

function step(status: StepRecord['status']): Pick<StepRecord, 'status'> {
  return { status };
}

describe('countCompletedSteps', () => {
  it('counts only completed steps', () => {
    const steps = {
      a: step('completed'),
      b: step('completed'),
      c: step('settled-failed'),
      d: step('superseded'),
      e: step('waiting'),
      f: step('running'),
      g: step('failed'),
      h: step('withdrawn'),
      i: step('cancelled'),
    } as unknown as Record<string, StepRecord>;
    expect(countCompletedSteps({ steps })).toBe(2);
    expect(countCompletedSteps({ steps: {} })).toBe(0);
  });
});

describe('decideStaleRecovery', () => {
  const at = '2026-09-30T00:00:00.000Z';
  const earlier = '2026-09-29T00:00:00.000Z';

  it.each([
    ['first recovery', undefined, 4, { kind: 'recover', staleRecovery: { count: 1 } }],
    [
      'same baseline 1 -> 2',
      { count: 1, completedSteps: 4 },
      4,
      { kind: 'recover', staleRecovery: { count: 2 } },
    ],
    [
      'same baseline 2 -> 3',
      { count: 2, completedSteps: 4 },
      4,
      { kind: 'recover', staleRecovery: { count: 3 } },
    ],
    [
      'cap with same baseline',
      { count: 3, completedSteps: 4 },
      4,
      { kind: 'crash-loop', count: 3 },
    ],
    [
      'cap with a grown baseline resets',
      { count: 3, completedSteps: 3 },
      4,
      { kind: 'recover', staleRecovery: { count: 1 } },
    ],
    [
      'changed baseline at 2 resets',
      { count: 2, completedSteps: 5 },
      4,
      { kind: 'recover', staleRecovery: { count: 1 } },
    ],
  ] as const)('%s', (_name, previous, completedSteps, decision) => {
    const result = decideStaleRecovery(
      previous === undefined ? undefined : { ...previous, at: earlier },
      completedSteps,
      at,
    );
    if (decision.kind === 'crash-loop') expect(result).toEqual(decision);
    else
      expect(result).toEqual({
        kind: 'recover',
        staleRecovery: { count: decision.staleRecovery.count, completedSteps, at },
      });
  });

  it('caps at three and names the explicit resume', () => {
    expect(STALE_RECOVERY_CAP).toBe(3);
    const message = crashLoopMessage('r1', 3, '/state/runs');
    expect(message).toContain('cap 3');
    expect(message).toContain(
      'run quiet-choir workflow resume r1 --state-dir /state/runs to retry',
    );
  });

  it('starts the explicit resume with the launcher and shell-quotes the state directory', () => {
    const launched = crashLoopMessage('r1', 3, '/state/runs', ['/x/node', '/y/run.js']);
    expect(launched).toContain('/x/node /y/run.js workflow resume r1 --state-dir /state/runs to');
    expect(launched).not.toContain("'quiet-choir");
    expect(launched).not.toContain('quiet-choir workflow');
    expect(crashLoopMessage('r1', 3, '/my state/runs')).toContain(
      "quiet-choir workflow resume r1 --state-dir '/my state/runs' to retry",
    );
  });
});

describe('decideUnlock', () => {
  type HolderSpec = UnlockHolder['state'] | 'remote-dead' | 'remote-alive' | null;
  type MarkerSpec = Exclude<HolderSpec, 'released'> | 'unreadable';
  const holder = (spec: Exclude<HolderSpec, null>, token: string): UnlockHolder => {
    const remote = spec.startsWith('remote-');
    return {
      pid: 4242,
      host: remote ? 'elsewhere' : 'here',
      token,
      remote,
      state: remote
        ? spec === 'remote-alive'
          ? 'alive'
          : 'dead'
        : (spec as UnlockHolder['state']),
    };
  };
  function observed(
    kind: UnlockObservation['kind'],
    owner: HolderSpec,
    recovery: MarkerSpec = null,
    processes: ProcessStates = 'none',
  ): UnlockObservation {
    return {
      kind,
      path: `/state/${kind}`,
      owner: owner === null ? null : holder(owner, `${kind}-owner`),
      recovery:
        recovery === null || recovery === 'unreadable'
          ? recovery
          : (holder(recovery, `${kind}-marker`) as UnlockObservation['recovery']),
      processes:
        processes === 'none'
          ? []
          : [
              { file: '1.json', process: null, state: 'dead' },
              { file: '2.json', process: null, state: processes },
            ],
    };
  }
  const summary = (decision: UnlockDecision): string =>
    decision.kind === 'remove'
      ? 'remove'
      : decision.kind === 'orphans'
        ? `orphans ${decision.lock.kind}`
        : `locked ${decision.lock.kind} ${decision.role} ${decision.reason}`;

  const owners: readonly HolderSpec[] = [
    null,
    'alive',
    'unknown',
    'dead',
    'released',
    'remote-dead',
    'remote-alive',
  ];
  const markers: readonly MarkerSpec[] = [
    null,
    'unreadable',
    'alive',
    'unknown',
    'dead',
    'remote-dead',
    'remote-alive',
  ];

  /** The rules restated for one primary lock: remote, then locally live, then orphans. */
  function expectedUnlock(
    owner: HolderSpec,
    recovery: MarkerSpec,
    processes: ProcessStates,
    forceRemote: boolean,
  ): string {
    const remote = (spec: string | null): boolean => spec?.startsWith('remote-') ?? false;
    const live = (spec: string | null): 'alive' | 'unknown' | undefined =>
      spec === 'alive' || spec === 'remote-alive'
        ? 'alive'
        : spec === 'unknown'
          ? 'unknown'
          : undefined;
    if (!forceRemote && remote(owner)) return 'locked primary owner remote';
    if (!forceRemote && remote(recovery)) return 'locked primary recovery remote';
    const ownerLive = live(owner);
    if (ownerLive) return `locked primary owner ${ownerLive}`;
    const markerLive = live(recovery);
    if (markerLive) return `locked primary recovery ${markerLive}`;
    if (processes === 'alive' || processes === 'unknown') return 'orphans primary';
    return 'remove';
  }

  it.each(
    owners.flatMap((owner) =>
      markers.flatMap((recovery) =>
        processStates.flatMap((processes) =>
          [false, true].map((force) => [owner, recovery, processes, force] as const),
        ),
      ),
    ),
  )(
    'decides owner %s, marker %s, processes %s, forceRemote %s',
    (owner, recovery, processes, force) => {
      expect(summary(decideUnlock([observed('primary', owner, recovery, processes)], force))).toBe(
        expectedUnlock(owner, recovery, processes, force),
      );
    },
  );

  it('removes nothing-to-judge observations: no locks, null owners and unreadable markers', () => {
    expect(decideUnlock([], false)).toEqual({ kind: 'remove' });
    expect(
      summary(
        decideUnlock([observed('primary', null), observed('guard', null, 'unreadable')], false),
      ),
    ).toBe('remove');
  });

  it('judges every lock before removing any, and applies precedence across locks', () => {
    // A live guard owner holds the run even when the primary is removable.
    expect(
      summary(decideUnlock([observed('primary', 'dead'), observed('guard', 'alive')], false)),
    ).toBe('locked guard owner alive');
    // A remote guard outranks a live primary owner; the flag lets the live one decide.
    const mixed = [observed('primary', 'alive'), observed('guard', 'remote-dead')];
    expect(summary(decideUnlock(mixed, false))).toBe('locked guard owner remote');
    expect(summary(decideUnlock(mixed, true))).toBe('locked primary owner alive');
    // A live guard marker outranks orphans in the primary.
    expect(
      summary(
        decideUnlock(
          [observed('primary', 'dead', null, 'alive'), observed('guard', 'dead', 'unknown')],
          false,
        ),
      ),
    ).toBe('locked guard recovery unknown');
    // Orphans in the guard are found after a clean primary, with that lock's records.
    const orphans = decideUnlock(
      [observed('primary', 'released', null, 'dead'), observed('guard', null, 'dead', 'unknown')],
      false,
    );
    expect(orphans).toMatchObject({ kind: 'orphans', lock: { kind: 'guard', owner: null } });
    expect(orphans.kind === 'orphans' && orphans.processes.map((entry) => entry.state)).toEqual([
      'dead',
      'unknown',
    ]);
  });

  it('carries the refused holder', () => {
    const decision = decideUnlock([observed('primary', 'dead', 'remote-dead')], false);
    expect(decision).toMatchObject({
      kind: 'locked',
      role: 'recovery',
      reason: 'remote',
      holder: { token: 'primary-marker', host: 'elsewhere' },
    });
  });
});

describe('unlockAdvice', () => {
  const hostOf = (state: OwnerState) => ({ pid: 1, host: 'elsewhere', state, osStartTime: null });
  const remoteLock = (kind: RunLockView['kind'], owner: OwnerState, recovery?: MarkerState) => ({
    kind,
    path: `/state/${kind}`,
    owner: owner === 'remote' ? hostOf('remote') : hostOf(owner),
    recovery: recovery === undefined ? null : { pid: 2, host: 'elsewhere', state: recovery },
  });
  const advice = (value: RunOwnership) => unlockAdvice(value);
  const processesOf = (state: HarnessProcessInspection['state']): HarnessProcessInspection[] => [
    { file: '1.json', process: null, state },
  ];

  it('gives no hint for an unlocked run', () => {
    expect(advice({ locked: false, owner: null, processes: [], locks: [] })).toBeNull();
  });

  it('gives no hint for an alive or unknown owner', () => {
    expect(advice(ownership('alive', 'none'))).toBeNull();
    expect(advice(ownership('unknown', 'none'))).toBeNull();
  });

  it('suggests unlock for a dead or released owner', () => {
    expect(advice(ownership('dead', 'none'))).toEqual({ kind: 'unlock' });
    expect(advice(ownership('released', 'none'))).toEqual({ kind: 'unlock' });
    expect(advice(ownership('dead', 'dead'))).toEqual({ kind: 'unlock' });
  });

  it('names the host of a remote owner', () => {
    const value: RunOwnership = {
      ...ownership('remote', 'none'),
      locks: [remoteLock('primary', 'remote')],
    };
    expect(advice(value)).toEqual({ kind: 'force-remote', host: 'elsewhere' });
  });

  it('judges the recovery marker as well as the owner', () => {
    expect(advice(ownership('dead', 'none', { recovery: 'alive' }))).toBeNull();
    expect(advice(ownership('dead', 'none', { recovery: 'unknown' }))).toBeNull();
    expect(advice(ownership('dead', 'none', { recovery: 'dead' }))).toEqual({ kind: 'unlock' });
    expect(
      advice({ ...ownership('dead', 'none'), locks: [remoteLock('primary', 'dead', 'remote')] }),
    ).toEqual({
      kind: 'force-remote',
      host: 'elsewhere',
    });
  });

  it('suggests unlock for damaged metadata when nothing is alive', () => {
    // owner.json unreadable: owner null, lock warning.
    const damagedOwner: RunLockView = { ...lock('primary', null), warning: 'owner.json: bad JSON' };
    expect(advice({ ...ownership(null, 'none'), locks: [damagedOwner] })).toEqual({
      kind: 'unlock',
    });
    // recovery.json unreadable: recovery null, lock warning, dead owner.
    const damagedMarker: RunLockView = {
      ...lock('primary', 'dead'),
      warning: 'recovery.json: bad JSON',
    };
    expect(advice({ ...ownership('dead', 'none'), locks: [damagedMarker] })).toEqual({
      kind: 'unlock',
    });
    // A live owner wins over a warning on the same lock.
    const aliveWarned: RunLockView = {
      ...lock('primary', 'alive'),
      warning: 'recovery.json: bad JSON',
    };
    expect(advice({ ...ownership('alive', 'none'), locks: [aliveWarned] })).toBeNull();
  });

  it('judges the children of a lock without a readable owner', () => {
    const damaged = { locks: [{ ...lock('primary', null), warning: 'owner.json: bad JSON' }] };
    for (const state of ['alive', 'unknown'] as const) {
      const value = { ...ownership(null, state), ...damaged };
      expect(advice(value)).toBeNull();
      expect(classifyRecovery(value)).toBe('held');
    }
    for (const state of ['dead', 'reused'] as const)
      expect(advice({ ...ownership(null, state), ...damaged })).toEqual({ kind: 'unlock' });
  });

  it('handles observations without a per-lock view', () => {
    expect(
      advice({ locked: true, owner: null, processes: [], warning: 'lock: EACCES', locks: [] }),
    ).toEqual({ kind: 'unlock' });
    expect(
      advice({
        locked: true,
        owner: { pid: 1, host: 'here', state: 'dead', osStartTime: null },
        processes: [],
        locks: [],
      }),
    ).toEqual({ kind: 'unlock' });
    expect(
      advice({
        locked: true,
        owner: { pid: 1, host: 'here', state: 'alive', osStartTime: null },
        processes: [],
        locks: [],
      }),
    ).toBeNull();
  });

  it('gives no hint while a child is alive or unknown, unless the owner is remote', () => {
    expect(advice(ownership('dead', 'alive'))).toBeNull();
    expect(advice(ownership('dead', 'unknown'))).toBeNull();
    expect(advice(ownership('dead', 'reused'))).toEqual({ kind: 'unlock' });
    // Inspection masks a remote owner's children as unknown; unlock refuses the host first.
    expect(
      advice({
        ...ownership('remote', 'none'),
        processes: processesOf('unknown'),
        locks: [remoteLock('primary', 'remote')],
      }),
    ).toEqual({ kind: 'force-remote', host: 'elsewhere' });
  });

  it('lets a local child block a remote recoverer but not a remote owner', () => {
    const remoteRecoverer = (state: HarnessProcessInspection['state']): RunOwnership => ({
      ...ownership('dead', 'none'),
      processes: processesOf(state),
      locks: [remoteLock('primary', 'dead', 'remote')],
    });
    // The owner is dead, so its children are really observed: unlock would refuse the orphans.
    expect(advice(remoteRecoverer('alive'))).toBeNull();
    expect(advice(remoteRecoverer('unknown'))).toBeNull();
    expect(advice(remoteRecoverer('dead'))).toEqual({ kind: 'force-remote', host: 'elsewhere' });
    // A remote owner masks its children, however they read.
    expect(
      advice({
        ...ownership('remote', 'none'),
        processes: processesOf('alive'),
        locks: [remoteLock('primary', 'remote')],
      }),
    ).toEqual({ kind: 'force-remote', host: 'elsewhere' });
  });

  it('lets a live local holder beat a remote one in another lock', () => {
    expect(
      advice({
        ...ownership('remote', 'none'),
        locks: [remoteLock('primary', 'remote'), lock('guard', 'alive')],
      }),
    ).toBeNull();
  });
});
