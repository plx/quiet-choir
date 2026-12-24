import { describe, expect, it } from 'vitest';

import {
  failureNextCommands,
  formatArgv,
  maxAnswerEntries,
  queuedNextCommands,
  relaunchNextCommands,
  runNextCommands,
  type FailureNextContext,
} from '../src/workflow/loader/next-commands.js';
import { divergenceRefusal, forkCommand } from '../src/workflow/loader/code-change-preflight.js';
import {
  ReplayDivergenceError,
  ReplaySkippedError,
  SettledMapChangedError,
  StepIdentityChangedError,
} from '../src/workflow/runtime/run-errors.js';
import type { JsonValue } from '../src/workflow/runtime/model.js';
import { chooseRecoveryHint, type RecoveryCause } from '../src/workflow/runtime/recovery-hint.js';
import type { RunRecord } from '../src/workflow/runtime/store.js';

const launcher = ['/x/node', '/y/bin/run.js'];
const prefix = [...launcher, 'workflow'];
const stateDir = '/state/runs';
const entrypoint = '/project/review.workflow.ts';

function question(audience: 'human' | 'agent' | 'any') {
  return { request: { audience }, rejections: [] };
}

/** A run with one recorded step, so a failed run has work to reuse. */
function run(overrides: Record<string, unknown> = {}): RunRecord {
  return {
    id: 'r1',
    status: 'failed',
    formatVersion: 7,
    launch: { entrypoint, tsconfig: null },
    steps: { prepare: { status: 'completed', kind: 'step' } },
    ...overrides,
  } as unknown as RunRecord;
}

const resume = (...flags: string[]) => [
  ...prefix,
  'resume',
  'r1',
  '--state-dir',
  stateDir,
  ...flags,
];
const fork = (from: string) => [
  ...prefix,
  'execute',
  from,
  '--fork-from',
  'r1',
  '--run-id',
  '<NEW_RUN_ID>',
  '--state-dir',
  stateDir,
];
/** Only `execute` can resupply input: `resume` and `check-resume` take no `--input`. */
const resumeInput = (...flags: string[]) => [
  ...prefix,
  'execute',
  '--resume',
  '--run-id',
  'r1',
  '--state-dir',
  stateDir,
  ...flags,
  '--input',
  '<INPUT_JSON>',
];
const forkInput = [...fork(entrypoint), '--input', '<INPUT_JSON>'];
const grantResume = (name: string, ...flags: string[]) => resume('--grant', name, ...flags);
const answer = (stepId: string, human = false) => [
  ...prefix,
  'answer',
  'r1',
  stepId,
  '--state-dir',
  stateDir,
  '--json',
  '<ANSWER_JSON>',
  ...(human ? ['--by', 'human:<NAME>'] : []),
];

describe('runNextCommands', () => {
  it.each<[string, RunRecord['status'] | 'stale', readonly (readonly string[])[]]>([
    ['failed', 'failed', [resume()]],
    ['stale', 'stale', [resume()]],
    ['completed', 'completed', []],
    ['running', 'running', []],
    ['cancelled', 'cancelled', []],
  ])('a %s run', (_label, status, expected) => {
    expect(runNextCommands(run(), status, stateDir, launcher).map((entry) => entry.argv)).toEqual(
      expected,
    );
  });

  it('answers waiting questions (at most five), skips plain waits, then resumes', () => {
    const steps: Record<string, unknown> = {
      poll: { status: 'waiting', kind: 'wait' },
      done: { status: 'completed', kind: 'ask', question: question('agent') },
    };
    for (let index = 0; index < 7; index++)
      steps[`ask-${String(index)}`] = {
        status: 'waiting',
        kind: 'ask',
        question: question(index === 0 ? 'human' : 'any'),
      };
    const next = runNextCommands(
      run({ status: 'suspended', steps }),
      'suspended',
      stateDir,
      launcher,
    );
    expect(next.map((entry) => entry.argv)).toEqual([
      ...Array.from({ length: maxAnswerEntries }, (_, index) =>
        answer(`ask-${String(index)}`, index === 0),
      ),
      resume(),
    ]);
    expect(next[0]?.why).toBe(
      'Answer ask-0: substitute <ANSWER_JSON> with a human decision and <NAME> with the name of the human who gave it.',
    );
    expect(next[1]?.why).not.toContain('--by');
    expect(next.at(-1)?.why).toContain('answered or due');
  });

  it('explains an interrupted suspension', () => {
    const next = runNextCommands(
      run({ status: 'suspended', interruptedBy: { reason: 'SIGINT', at: 'now' } }),
      'suspended',
      stateDir,
    );
    expect(next).toEqual([
      {
        why: expect.stringContaining('interrupted') as string,
        argv: ['quiet-choir', 'workflow', 'resume', 'r1', '--state-dir', stateDir],
      },
    ]);
  });

  it('explains a window-gate suspension and when tick resumes it', () => {
    const next = runNextCommands(
      run({
        status: 'suspended',
        nextWakeAt: 1_791_360_000_000,
        budgetStop: {
          stepId: 'two',
          metric: 'maxWindowUtilization',
          limit: 0.5,
          observed: 0.84,
          at: '2026-10-04T00:00:00.000Z',
          harness: 'claude',
          window: 'seven_day',
          resetsAt: 1_791_360_000,
        },
      }),
      'suspended',
      stateDir,
    );
    expect(next).toEqual([
      {
        why: 'The --max-window-utilization gate suspended the run until 2026-10-07T08:00:00.000Z; workflow tick resumes it after then, and an earlier resume suspends it again.',
        argv: ['quiet-choir', 'workflow', 'resume', 'r1', '--state-dir', stateDir],
      },
    ]);
  });

  it('offers nothing for an embedded run without a stored entrypoint', () => {
    expect(runNextCommands(run({ launch: undefined }), 'failed', stateDir, launcher)).toEqual([]);
  });
});

function failure(overrides: Partial<FailureNextContext>): readonly (readonly string[])[] {
  return failureNextCommands({
    code: 'workflow.failed',
    details: null,
    run: run(),
    runId: 'r1',
    stateDir,
    launcher,
    rehearsal: false,
    ...overrides,
  }).map((entry) => entry.argv);
}

const compatibility = (changed: string[], canAcceptCodeChange: boolean): JsonValue => ({
  compatible: false,
  changed,
  unchanged: [],
  canAcceptCodeChange,
});
/** The compatibility report of an omitted input that the current schema cannot restore. */
const unrestored = (changed: string[], canResupplyInput = true): JsonValue => ({
  compatible: false,
  changed,
  unchanged: [],
  canAcceptCodeChange: false,
  reason: 'input_not_restorable',
  canResupplyInput,
  inputRequired: true,
});
/** The report of a supplied input, for a run whose saved input the current schema cannot restore. */
const supplied = (changed: string[], canAcceptCodeChange: boolean): JsonValue => ({
  compatible: false,
  changed,
  unchanged: [],
  canAcceptCodeChange,
  inputRequired: true,
});

describe('failureNextCommands', () => {
  it.each<[string, Partial<FailureNextContext>, readonly (readonly string[])[]]>([
    ['workflow.failed with a saved failed run', {}, [resume()]],
    ['workflow.failed without a readable run', { run: null }, []],
    ['workflow.failed whose run is still marked running', { run: run({ status: 'running' }) }, []],
    [
      'workflow.interrupted with a resumable suspension',
      { code: 'workflow.interrupted', run: run({ status: 'suspended' }) },
      [resume()],
    ],
    [
      'workflow.interrupted with a cancelled run',
      { code: 'workflow.interrupted', run: run({ status: 'cancelled' }) },
      [],
    ],
    [
      'start.timeout after the stopped runner saved a resumable suspension',
      { code: 'start.timeout', run: run({ status: 'suspended' }) },
      [resume()],
    ],
    ['start.timeout without a record', { code: 'start.timeout', run: null, runId: null }, []],
    ['start.exited', { code: 'start.exited', run: null, runId: null }, []],
    [
      'watch.timeout on a running run',
      { code: 'watch.timeout', run: run({ status: 'running' }) },
      [],
    ],
    ['watch.record_not_created', { code: 'watch.record_not_created', run: null }, []],
    ['run.orphans', { code: 'run.orphans' }, [resume('--kill-orphans')]],
    [
      'run.orphans of an embedded run',
      { code: 'run.orphans', run: run({ launch: undefined }) },
      [],
    ],
    [
      'run.incompatible for a code-only change',
      { code: 'run.incompatible', details: compatibility(['code'], true) },
      [resume('--accept-code-change'), fork(entrypoint)],
    ],
    [
      'run.incompatible for a code change on a completed run',
      {
        code: 'run.incompatible',
        details: compatibility(['code'], true),
        run: run({ status: 'completed' }),
      },
      [fork(entrypoint)],
    ],
    [
      'run.incompatible for a cwd change',
      { code: 'run.incompatible', details: compatibility(['cwd'], false) },
      [fork(entrypoint)],
    ],
    [
      'run.incompatible for a cwd change of a format-1 run (fork refuses legacy checkpoints)',
      {
        code: 'run.incompatible',
        details: compatibility(['cwd'], false),
        run: run({ formatVersion: 1 }),
      },
      [],
    ],
    [
      'run.incompatible for a code change of a format-1 run keeps only the resume entry',
      {
        code: 'run.incompatible',
        details: compatibility(['code'], true),
        run: run({ formatVersion: 1 }),
      },
      [resume('--accept-code-change')],
    ],
    [
      'run.incompatible for a cwd change of a format-6 run',
      {
        code: 'run.incompatible',
        details: compatibility(['cwd'], false),
        run: run({ formatVersion: 6 }),
      },
      [fork(entrypoint)],
    ],
    [
      'run.incompatible for a different requested entrypoint of a format-1 run',
      {
        code: 'run.incompatible',
        details: { storedEntrypoint: entrypoint, requestedEntrypoint: '/elsewhere/w.ts' },
        run: run({ formatVersion: 1 }),
      },
      [resume()],
    ],
    [
      'run.incompatible for a missing stored entrypoint of a format-1 run',
      {
        code: 'run.incompatible',
        details: { storedEntrypoint: entrypoint, reason: 'entrypoint_missing' },
        run: run({ formatVersion: 1 }),
      },
      [],
    ],
    [
      'run.incompatible for a workflow name change',
      { code: 'run.incompatible', details: compatibility(['name', 'code'], false) },
      [],
    ],
    [
      'run.incompatible for a different requested entrypoint',
      {
        code: 'run.incompatible',
        details: { storedEntrypoint: entrypoint, requestedEntrypoint: '/elsewhere/w.ts' },
      },
      [resume(), fork('/elsewhere/w.ts')],
    ],
    [
      'run.incompatible for a missing stored entrypoint',
      {
        code: 'run.incompatible',
        details: { storedEntrypoint: entrypoint, reason: 'entrypoint_missing' },
      },
      [fork('<ENTRYPOINT>')],
    ],
    [
      'run.incompatible for a harness change',
      { code: 'run.incompatible', details: { previousKind: 'cli', requestedKind: 'fixture' } },
      [],
    ],
    ['run.incompatible without details', { code: 'run.incompatible' }, []],
    [
      'run.input_changed for a supplied input that differs',
      { code: 'run.input_changed', details: compatibility(['input'], false) },
      [],
    ],
    [
      'run.input_changed for a saved input that cannot be restored',
      { code: 'run.input_changed', details: unrestored(['input']) },
      [resumeInput(), forkInput],
    ],
    [
      'run.incompatible from check-resume for a saved input that cannot be restored',
      { code: 'run.incompatible', details: unrestored(['input']) },
      [resumeInput(), forkInput],
    ],
    [
      'an unrestorable input keeps the launch policy its resume would need',
      {
        code: 'run.input_changed',
        details: unrestored(['input']),
        run: run({
          launch: {
            entrypoint,
            tsconfig: null,
            policy: { harness: { kind: 'cli' }, waitMode: 'block' },
          },
        }),
      },
      [[...resumeInput(), '--wait-mode', 'block'], forkInput],
    ],
    [
      'an unrestorable input beside a code change',
      { code: 'run.incompatible', details: unrestored(['code', 'input schema', 'input']) },
      [resumeInput('--accept-code-change'), forkInput],
    ],
    [
      'an unrestorable input beside a code change of a completed run',
      {
        code: 'run.incompatible',
        details: unrestored(['code', 'input']),
        run: run({ status: 'completed' }),
      },
      [forkInput],
    ],
    [
      'an unrestorable input of a completed run whose code is unchanged',
      {
        code: 'run.input_changed',
        details: unrestored(['input']),
        run: run({ status: 'completed' }),
      },
      [resumeInput(), forkInput],
    ],
    [
      'an unrestorable input beside a cwd change, which no resume passes',
      { code: 'run.incompatible', details: unrestored(['cwd', 'input'], false) },
      [forkInput],
    ],
    [
      'an unrestorable input of a format-1 run (fork refuses legacy checkpoints)',
      {
        code: 'run.input_changed',
        details: unrestored(['input']),
        run: run({ formatVersion: 1 }),
      },
      [resumeInput()],
    ],
    [
      'an unrestorable input beside a workflow name change',
      { code: 'run.incompatible', details: unrestored(['name', 'input'], false) },
      [],
    ],
    [
      'an unrestorable input of an embedded run',
      {
        code: 'run.input_changed',
        details: unrestored(['input']),
        run: run({ launch: undefined }),
      },
      [],
    ],
    [
      'a supplied original input beside a code change, when the saved one cannot be restored',
      { code: 'run.incompatible', details: supplied(['code', 'input schema'], true) },
      [resumeInput('--accept-code-change'), forkInput],
    ],
    [
      'a supplied original input beside a code change of a completed run',
      {
        code: 'run.incompatible',
        details: supplied(['code'], true),
        run: run({ status: 'completed' }),
      },
      [forkInput],
    ],
    [
      'a supplied input that differs beside a code change, when the saved one cannot be restored',
      { code: 'run.incompatible', details: supplied(['code', 'input'], false) },
      [forkInput],
    ],
    [
      'only a supplied input that differs, when the saved one cannot be restored',
      { code: 'run.input_changed', details: supplied(['input'], false) },
      [],
    ],
    [
      'an unrestorable input in a rehearsal',
      { code: 'run.input_changed', details: unrestored(['input']), rehearsal: true },
      [],
    ],
    [
      'run.not_found with candidates (at most five)',
      {
        code: 'run.not_found',
        run: null,
        details: {
          candidates: [
            ...Array.from({ length: 6 }, (_, index) => ({
              stateDir: `/c${String(index)}`,
              cwd: '/p',
            })),
          ],
        },
      },
      Array.from({ length: 5 }, (_, index) => [
        ...prefix,
        'inspect',
        'r1',
        '--state-dir',
        `/c${String(index)}`,
      ]),
    ],
    [
      'run.not_found of a --fork-from source inspects the missing run, not the named one',
      {
        code: 'run.not_found',
        runId: 'new-run',
        run: null,
        details: { runId: 'r1', candidates: [{ stateDir: '/c0', cwd: '/p' }] },
      },
      [[...prefix, 'inspect', 'r1', '--state-dir', '/c0']],
    ],
    [
      'run.not_found of a settled leftover launch directory, after the candidates',
      {
        code: 'run.not_found',
        runId: 'new-run',
        run: null,
        details: {
          runId: 'r1',
          stateDir: '/searched',
          candidates: [{ stateDir: '/c0', cwd: '/p' }],
          leftoverLaunch: { path: '/searched/r1', log: null, removable: true },
        },
      },
      [
        [...prefix, 'inspect', 'r1', '--state-dir', '/c0'],
        [...prefix, 'rm', 'r1', '--state-dir', '/searched'],
      ],
    ],
    [
      'run.not_found of a leftover launch directory that may be in flight',
      {
        code: 'run.not_found',
        details: {
          runId: 'r1',
          stateDir: '/searched',
          candidates: [],
          leftoverLaunch: { path: '/searched/r1', log: null, removable: false },
        },
      },
      [],
    ],
    ['run.not_found without candidates', { code: 'run.not_found', details: { count: 0 } }, []],
    ['a rehearsal failure', { rehearsal: true }, []],
    ['a failure without a run ID', { runId: null }, []],
    ['load.typecheck', { code: 'load.typecheck' }, []],
    ['run.locked', { code: 'run.locked' }, []],
  ])('%s', (_label, overrides, expected) => {
    expect(failure(overrides)).toEqual(expected);
  });

  it('carries a divergence refusal fork command, built with the same launcher', () => {
    const change = new StepIdentityChangedError('changed', {
      stepId: 'review',
      components: ['callback'],
      status: 'completed',
    });
    const {
      error: refusal,
      next: [next],
    } = divergenceRefusal(change, { runId: 'r1', stateDir, entrypoint }, launcher);
    const expected = forkCommand(change, { runId: 'r1', stateDir, entrypoint }, launcher);
    expect(expected.slice(0, 3)).toEqual(prefix);
    expect(refusal.message).toContain(formatArgv(expected));
    expect(next.argv).toEqual(expected);
    expect(failure({ code: 'run.incompatible', details: refusal.details })).toEqual([expected]);
  });

  it('adds an input to a divergence fork command only when the saved one cannot be restored', () => {
    const change = new StepIdentityChangedError('changed', {
      stepId: 'review',
      components: ['callback'],
      status: 'completed',
    });
    const target = { runId: 'r1', stateDir, entrypoint };
    const plain = forkCommand(change, { ...target, inputRequired: false }, launcher);
    expect(plain).toEqual(forkCommand(change, target, launcher));
    const {
      next: [without],
    } = divergenceRefusal(change, target, launcher);
    expect(without.why).not.toContain('<INPUT_JSON>');
    const {
      error: refusal,
      next: [next],
    } = divergenceRefusal(change, { ...target, inputRequired: true }, launcher);
    const expected = [...plain, '--input', '<INPUT_JSON>'];
    expect(refusal.message).toContain(formatArgv(expected));
    expect(failure({ code: 'run.incompatible', details: refusal.details })).toEqual([expected]);
    expect(next).toEqual({
      why: `${without.why} Substitute <INPUT_JSON> with its input, because the current input schema cannot restore the saved one.`,
      argv: expected,
    });
  });

  it('carries a skip refusal fork command naming the first skipped ID, built with the same launcher', () => {
    const skip = new ReplaySkippedError('skipped', {
      kind: 'maps',
      skipped: ['reviews', 'audits'],
    });
    const {
      error: refusal,
      next: [next],
    } = divergenceRefusal(skip, { runId: 'r1', stateDir, entrypoint }, launcher);
    const expected = forkCommand(skip, { runId: 'r1', stateDir, entrypoint }, launcher);
    expect(expected.slice(0, 3)).toEqual(prefix);
    expect(
      expected.slice(expected.indexOf('--invalidate'), expected.indexOf('--invalidate') + 2),
    ).toEqual(['--invalidate', 'reviews']);
    expect(refusal.message).toContain(
      'The changed workflow skipped settled maps (reviews, audits).',
    );
    expect(refusal.message).toContain(formatArgv(expected));
    expect(next.argv).toEqual(expected);
    expect(refusal.details).toEqual({
      divergent: [
        { stepId: 'reviews', skipped: 'map' },
        { stepId: 'audits', skipped: 'map' },
      ],
      next: [expected],
    });
    expect(failure({ code: 'run.incompatible', details: refusal.details })).toEqual([expected]);
  });

  it.for([
    {
      legacy: false,
      components: ['items', 'keys'],
      head: 'Settled map round/reviews: items, keys changed after an item completed.',
    },
    {
      legacy: true,
      components: [],
      head: 'Settled map round/reviews changed after an item completed; its journal predates per-component fingerprints, so the changed component is unknown.',
    },
  ])(
    'carries a settled-map refusal fork command invalidating the map ID (legacy: $legacy)',
    ({ legacy, components, head }) => {
      const change = new SettledMapChangedError('changed', {
        mapId: 'round/reviews',
        components,
        legacy,
      });
      const {
        error: refusal,
        next: [next],
      } = divergenceRefusal(change, { runId: 'r1', stateDir, entrypoint }, launcher);
      const expected = forkCommand(change, { runId: 'r1', stateDir, entrypoint }, launcher);
      expect(expected.slice(0, 3)).toEqual(prefix);
      expect(
        expected.slice(expected.indexOf('--invalidate'), expected.indexOf('--invalidate') + 2),
      ).toEqual(['--invalidate', 'round/reviews']);
      expect(refusal.code).toBe('run.incompatible');
      expect(refusal.message).toContain(head);
      expect(refusal.message).toContain('--accept-code-change accepts only a mapper change');
      expect(refusal.message).toContain('nothing was changed');
      expect(refusal.message).toContain(formatArgv(expected));
      expect(next.argv).toEqual(expected);
      expect(refusal.details).toEqual({
        divergent: [
          { stepId: 'round/reviews', components, map: true, ...(legacy ? { legacy: true } : {}) },
        ],
        next: [expected],
      });
      expect(failure({ code: 'run.incompatible', details: refusal.details })).toEqual([expected]);
    },
  );

  const reruns = 'Fork a new run that reruns it and reuses the other matching steps.';
  const remaps = 'Fork a new run that runs the map again and reuses matching completed steps.';
  const reuses = 'Fork a new run under the current code, reusing matching completed steps.';
  const revisits =
    '--accept-code-change still requires the body to revisit every completed step, settled map and child frame';
  it.for<{
    name: string;
    change: StepIdentityChangedError | ReplaySkippedError | SettledMapChangedError;
    /** The refusal message, up to the sentence every divergence shares. */
    refused: string;
    why: string;
    invalidate: string;
    divergent: JsonValue;
  }>([
    {
      name: 'a changed completed step',
      change: new StepIdentityChangedError('changed', {
        stepId: 'review',
        components: ['prompt', 'schema'],
        status: 'completed',
      }),
      refused:
        'Step review: prompt, schema changed on a completed step. --accept-code-change never reuses a changed completed step',
      why: `Step review: prompt, schema changed on a completed step. ${reruns}`,
      invalidate: 'review',
      divergent: [{ stepId: 'review', components: ['prompt', 'schema'] }],
    },
    {
      name: 'a changed settled-failed step',
      change: new StepIdentityChangedError('changed', {
        stepId: 'review',
        components: ['callback'],
        status: 'settled-failed',
      }),
      refused:
        'Step review: callback changed on a settled-failed step. --accept-code-change never reuses a changed settled-failed step',
      why: `Step review: callback changed on a settled-failed step. ${reruns}`,
      invalidate: 'review',
      divergent: [{ stepId: 'review', components: ['callback'] }],
    },
    {
      name: 'a changed step whose component is unknown',
      change: new StepIdentityChangedError('changed', {
        stepId: 'review',
        components: [],
        status: 'completed',
      }),
      refused:
        'Step review: identity changed on a completed step. --accept-code-change never reuses a changed completed step',
      why: `Step review: identity changed on a completed step. ${reruns}`,
      invalidate: 'review',
      divergent: [{ stepId: 'review', components: [] }],
    },
    {
      name: 'a changed map',
      change: new SettledMapChangedError('changed', {
        mapId: 'round/reviews',
        components: ['items', 'keys'],
        legacy: false,
      }),
      refused:
        'Settled map round/reviews: items, keys changed after an item completed. --accept-code-change accepts only a mapper change',
      why: `Settled map round/reviews: items, keys changed after an item completed. ${remaps}`,
      invalidate: 'round/reviews',
      divergent: [{ stepId: 'round/reviews', components: ['items', 'keys'], map: true }],
    },
    {
      name: 'a changed map with a legacy journal',
      change: new SettledMapChangedError('changed', {
        mapId: 'round/reviews',
        components: [],
        legacy: true,
      }),
      refused:
        'Settled map round/reviews changed after an item completed; its journal predates per-component fingerprints, so the changed component is unknown. --accept-code-change accepts only a mapper change',
      why: `Settled map round/reviews changed after an item completed; its journal predates per-component fingerprints, so the changed component is unknown. ${remaps}`,
      invalidate: 'round/reviews',
      divergent: [{ stepId: 'round/reviews', components: [], map: true, legacy: true }],
    },
    {
      name: 'a skipped step',
      change: new ReplaySkippedError('skipped', { kind: 'steps', skipped: ['scan'] }),
      refused: `The changed workflow skipped recorded steps (scan). ${revisits}`,
      why: `The changed workflow skipped recorded steps (scan). ${reuses}`,
      invalidate: 'scan',
      divergent: [{ stepId: 'scan', skipped: 'step' }],
    },
    {
      name: 'skipped steps after a healed one, naming only the first',
      change: new ReplaySkippedError('skipped', {
        kind: 'steps',
        skipped: ['scan', 'fallback', 'report'],
        healed: ['build'],
      }),
      refused: `The changed workflow skipped recorded steps (scan, fallback, report) after healed steps (build). ${revisits}`,
      why: `The changed workflow skipped recorded steps (scan and 2 more). ${reuses}`,
      invalidate: 'scan',
      divergent: ['scan', 'fallback', 'report'].map((stepId) => ({ stepId, skipped: 'step' })),
    },
    {
      name: 'a skipped map',
      change: new ReplaySkippedError('skipped', { kind: 'maps', skipped: ['reviews'] }),
      refused: `The changed workflow skipped settled maps (reviews). ${revisits}`,
      why: `The changed workflow skipped settled maps (reviews). ${reuses}`,
      invalidate: 'reviews',
      divergent: [{ stepId: 'reviews', skipped: 'map' }],
    },
    {
      name: 'skipped child frames',
      change: new ReplaySkippedError('skipped', {
        kind: 'child-frames',
        skipped: ['release', 'audit'],
      }),
      refused: `The changed workflow skipped completed or settled child frames (release, audit). ${revisits}`,
      why: `The changed workflow skipped completed or settled child frames (release and 1 more). ${reuses}`,
      invalidate: 'release',
      divergent: ['release', 'audit'].map((stepId) => ({ stepId, skipped: 'child-frame' })),
    },
  ])('explains the fork for $name', ({ change, refused, why, invalidate, divergent }) => {
    const argv = [
      ...prefix,
      'execute',
      entrypoint,
      '--fork-from',
      'r1',
      '--reuse',
      'matching',
      '--invalidate',
      invalidate,
      '--run-id',
      '<NEW_RUN_ID>',
      '--state-dir',
      stateDir,
    ];
    const { error, next } = divergenceRefusal(
      change,
      { runId: 'r1', stateDir, entrypoint },
      launcher,
    );
    expect(next).toEqual([{ why, argv }]);
    expect(error.code).toBe('run.incompatible');
    expect(error.message).toBe(
      `${refused}, so this resume would record the change, clear the saved outcome and then fail; nothing was changed. Fork a new run instead: ${formatArgv(argv)}`,
    );
    expect(error.details).toEqual({ divergent, next: [argv] });
    // A failure that kept only the details keeps the argv and claims no kind or status.
    expect(
      failureNextCommands({
        code: 'run.incompatible',
        details: error.details,
        run: run(),
        runId: 'r1',
        stateDir,
        launcher,
        rehearsal: false,
      }),
    ).toEqual([
      {
        why: 'Replay would leave the recorded path; fork a new run under the current code, reusing matching completed steps.',
        argv,
      },
    ]);
  });

  it.for([
    {
      name: 'recorded work not revisited before a live step',
      change: new ReplayDivergenceError('stopped', {
        reason: 'before-live',
        stepId: 'late',
        steps: ['scan', 'plan'],
        maps: ['reviews'],
      }),
      refused:
        'If every unfinished step succeeds at once, the changed workflow reaches live step late before it revisits recorded steps (scan, plan) and settled maps (reviews).',
      why: `If every unfinished step succeeds at once, the changed workflow reaches live step late before it revisits recorded steps (scan and 1 more) and settled maps (reviews). ${reuses}`,
      invalidate: [],
      divergent: [
        { stepId: 'scan', skipped: 'step', before: 'late' },
        { stepId: 'plan', skipped: 'step', before: 'late' },
        { stepId: 'reviews', skipped: 'map', before: 'late' },
      ],
    },
    {
      name: 'a settled map alone not revisited before a live step',
      change: new ReplayDivergenceError('stopped', {
        reason: 'before-live',
        stepId: 'late',
        steps: [],
        maps: ['reviews'],
      }),
      refused:
        'If every unfinished step succeeds at once, the changed workflow reaches live step late before it revisits settled maps (reviews).',
      why: `If every unfinished step succeeds at once, the changed workflow reaches live step late before it revisits settled maps (reviews). ${reuses}`,
      invalidate: [],
      divergent: [{ stepId: 'reviews', skipped: 'map', before: 'late' }],
    },
    {
      name: 'a healed step',
      change: new ReplayDivergenceError('stopped', {
        reason: 'healed',
        stepId: 'build',
        steps: ['fallback', 'report'],
      }),
      refused:
        'Step build failed before and is assumed to succeed now, and later recorded steps (fallback, report) may depend on its failure.',
      why: 'Step build failed before and is assumed to succeed now, and later recorded steps (fallback and 1 more) may depend on its failure. Fork a new run under the current code that runs fallback again and reuses the other matching completed steps.',
      invalidate: ['--invalidate', 'fallback'],
      divergent: [{ stepId: 'build', healed: true, dependents: ['fallback', 'report'] }],
    },
  ])(
    'offers the fork and the resume without strict replay for $name (#422)',
    ({ change, refused, why, invalidate, divergent }) => {
      const launch = { entrypoint, tsconfig: null };
      const target = { runId: 'r1', stateDir, entrypoint, launch };
      const fork = [
        ...[...prefix, 'execute', entrypoint, '--fork-from', 'r1', '--reuse', 'matching'],
        ...[...invalidate, '--run-id', '<NEW_RUN_ID>', '--state-dir', stateDir],
      ];
      const { error, next } = divergenceRefusal(change, target, launcher);
      const resumed = resume('--accept-code-change');
      expect(next).toEqual([
        { why, argv: fork },
        {
          why: 'Or accept the change without --strict-replay, which only warns about this (refused without changes if a completed step changed or is skipped).',
          argv: resumed,
        },
      ]);
      expect(error.message).toBe(
        `${refused} --strict-replay stops there, so this resume would record the change, clear the saved outcome and then fail; nothing was changed. Fork a new run instead: ${formatArgv(fork)}. Or resume without --strict-replay, which only warns: ${formatArgv(resumed)}`,
      );
      expect(error.details).toEqual({ divergent, next: [fork, resumed] });
      // `resume` takes no --input, so a run whose saved input cannot be restored resumes by execute.
      expect(
        divergenceRefusal(change, { ...target, inputRequired: true }, launcher).next[1]?.argv,
      ).toEqual(resumeInput('--accept-code-change'));
    },
  );

  it('spells the resume without strict replay for the launch the run recorded (#422)', () => {
    const change = new ReplayDivergenceError('stopped', {
      reason: 'before-live',
      stepId: 'late',
      steps: ['early'],
    });
    const target = { runId: 'r1', stateDir, entrypoint };
    const command = (rest: object) =>
      divergenceRefusal(change, { ...target, ...rest }, launcher).next[1]?.argv;
    // The recorded policy flags end the command, as they end every resume entry.
    const launch = {
      entrypoint,
      tsconfig: null,
      policy: {
        harness: { kind: 'fixture', fixtures: [{ path: '/project/fx.json', sha256: 'f' }] },
        waitMode: 'suspend',
        worktrees: { keep: 'all' },
      },
    };
    const policy = ['--harness', 'fixture:/project/fx.json', '--worktree-keep', 'all'];
    expect(command({ launch })).toEqual([...resume('--accept-code-change'), ...policy]);
    expect(command({ launch, inputRequired: true })).toEqual([
      ...resumeInput('--accept-code-change'),
      ...policy,
    ]);
    // `resume` refuses a run without a stored entrypoint, so the command names the file or package.
    const embedded = ['--resume', '--run-id', 'r1', '--state-dir', stateDir];
    expect(command({})).toEqual([
      ...[...prefix, 'execute', entrypoint, ...embedded, '--accept-code-change'],
    ]);
    expect(
      command({ entrypoint: '/x.quiet-choir', workflow: 'main', inputRequired: true }),
    ).toEqual([
      ...[...prefix, 'execute', '/x.quiet-choir', '--workflow', 'main', ...embedded],
      ...['--accept-code-change', '--input', '<INPUT_JSON>'],
    ]);
  });

  describe('run.locked', () => {
    const unlock = ['quiet-choir', 'workflow', 'unlock', 'r1', '--state-dir', stateDir];
    const entry = { why: 'Rerun once the owner has exited.', argv: unlock };
    const locked = (details: JsonValue, overrides: Partial<FailureNextContext> = {}) =>
      failureNextCommands({
        code: 'run.locked',
        details,
        run: null,
        runId: 'r1',
        stateDir,
        launcher,
        rehearsal: false,
        ...overrides,
      });

    it('passes the details.next entries the runtime built through', () => {
      const forced = { why: 'Only if far is gone.', argv: [...unlock, '--force-remote'] };
      expect(locked({ next: [entry, forced] })).toEqual([entry, forced]);
    });

    it.each<[string, JsonValue]>([
      ['no details', null],
      ['details without next', { lockPath: '/lock' }],
      ['a next that is not a list', { next: 'quiet-choir workflow unlock r1' }],
      ['a bare argv list, as run.incompatible divergence uses', { next: [unlock] }],
    ])('gives nothing for %s', (_label, details) => {
      expect(locked(details)).toEqual([]);
    });

    it('drops malformed entries and keeps the valid ones', () => {
      expect(
        locked({
          next: [
            { why: 'no argv' },
            { why: 'empty argv', argv: [] },
            { why: 'non-string argv', argv: ['quiet-choir', 1] },
            { argv: unlock },
            { why: 7, argv: unlock },
            'quiet-choir',
            null,
            entry,
          ],
        }),
      ).toEqual([entry]);
    });

    it('gives nothing for a rehearsal or without a run ID', () => {
      expect(locked({ next: [entry] }, { rehearsal: true })).toEqual([]);
      expect(locked({ next: [entry] }, { runId: null })).toEqual([]);
    });
  });

  describe('run.unreadable', () => {
    const remove = ['quiet-choir', 'workflow', 'rm', 'r1', '--state-dir', stateDir, '--unreadable'];
    const entry = { why: 'Remove the run whose record is damaged.', argv: remove };
    const unreadable = (details: JsonValue, overrides: Partial<FailureNextContext> = {}) =>
      failureNextCommands({
        code: 'run.unreadable',
        details,
        run: null,
        runId: 'r1',
        stateDir,
        launcher,
        rehearsal: false,
        ...overrides,
      });

    it('passes the details.next entry rm built through', () => {
      expect(unreadable({ stateDir, filesystemCode: null, next: [entry] })).toEqual([entry]);
    });

    it('gives nothing for another command’s run.unreadable, which has no details.next', () => {
      expect(unreadable({ stateDir, filesystemCode: 'EACCES' })).toEqual([]);
      expect(unreadable(null)).toEqual([]);
    });

    it('drops malformed entries and keeps the valid ones', () => {
      expect(
        unreadable({
          next: [{ why: 'no argv' }, { why: 'empty argv', argv: [] }, { argv: remove }, entry],
        }),
      ).toEqual([entry]);
    });
  });

  describe('worktree.locked', () => {
    const unlock = ['quiet-choir', 'workflow', 'unlock', '--worktree-admin', '/repo/.git'];
    const entry = { why: 'Rerun once PID 7 on here has exited.', argv: unlock };
    const locked = (details: JsonValue, overrides: Partial<FailureNextContext> = {}) =>
      failureNextCommands({
        code: 'worktree.locked',
        details,
        run: null,
        runId: null,
        stateDir: null,
        launcher,
        rehearsal: false,
        ...overrides,
      });

    it('passes details.next through although the refusal names no run or state directory', () => {
      const forced = { why: 'Only if far is gone.', argv: [...unlock, '--force-remote'] };
      expect(locked({ next: [entry, forced] })).toEqual([entry, forced]);
      expect(locked({ next: [entry, { why: 'no argv' }] })).toEqual([entry]);
    });

    it('gives nothing without details.next or for a rehearsal', () => {
      expect(locked({ lockPath: '/repo/.git/quiet-choir/worktree-admin.lock' })).toEqual([]);
      expect(locked({ next: [entry] }, { rehearsal: true })).toEqual([]);
    });
  });
});

describe('launch policy on next entries', () => {
  const policy = {
    harness: {
      kind: 'fixture',
      fixtures: [
        { path: '/p/f.json', sha256: 'a'.repeat(64) },
        { name: 'third', path: '/p/t.json', sha256: 'b'.repeat(64) },
      ],
    },
    waitMode: 'block',
  };
  const flags = [
    '--harness',
    'fixture:/p/f.json',
    '--harness',
    'third=fixture:/p/t.json',
    '--wait-mode',
    'block',
  ];
  const sticky = (overrides: Record<string, unknown> = {}) =>
    run({ launch: { entrypoint, tsconfig: null, policy }, ...overrides });
  const defaults = (overrides: Record<string, unknown> = {}) =>
    run({
      launch: {
        entrypoint,
        tsconfig: null,
        policy: { harness: { kind: 'cli' }, waitMode: 'suspend' },
      },
      ...overrides,
    });

  it('repeats a fixture/block policy on every resume entry of a run', () => {
    for (const status of ['failed', 'stale'] as const)
      expect(runNextCommands(sticky(), status, stateDir, launcher).map(({ argv }) => argv)).toEqual(
        [resume(...flags)],
      );
    const suspended = sticky({
      status: 'suspended',
      steps: { ask: { status: 'waiting', kind: 'ask', question: question('any') } },
    });
    // The answer entry only delivers; the resume entry after it carries the policy.
    expect(
      runNextCommands(suspended, 'suspended', stateDir, launcher).map(({ argv }) => argv),
    ).toEqual([answer('ask'), resume(...flags)]);
  });

  it.each<[string, Partial<FailureNextContext>, readonly (readonly string[])[]]>([
    ['workflow.failed', {}, [resume(...flags)]],
    ['run.orphans', { code: 'run.orphans' }, [resume('--kill-orphans', ...flags)]],
    [
      'run.incompatible for a code-only change (the fork is a new launch)',
      { code: 'run.incompatible', details: compatibility(['code'], true) },
      [resume('--accept-code-change', ...flags), fork(entrypoint)],
    ],
    [
      'run.incompatible for a different requested entrypoint',
      {
        code: 'run.incompatible',
        details: { storedEntrypoint: entrypoint, requestedEntrypoint: '/elsewhere/w.ts' },
      },
      [resume(...flags), fork('/elsewhere/w.ts')],
    ],
  ])('%s carries the policy flags on its resume entries', (_label, overrides, expected) => {
    expect(failure({ run: sticky(), ...overrides })).toEqual(expected);
  });

  it('adds no flags for a cli/suspend policy', () => {
    expect(runNextCommands(defaults(), 'failed', stateDir, launcher)[0]?.argv).toEqual(resume());
    expect(failure({ run: defaults(), code: 'run.orphans' })).toEqual([resume('--kill-orphans')]);
    expect(
      failure({
        run: defaults(),
        code: 'run.incompatible',
        details: compatibility(['code'], true),
      }),
    ).toEqual([resume('--accept-code-change'), fork(entrypoint)]);
  });
});

describe('cause-aware failed-run entries (#284)', () => {
  const grant: RecoveryCause = { kind: 'grant', profile: 'edit', access: 'write' };
  // Call-site capability overrides ignore roster entry grants, so the entry grants the access class.
  const classGrant: RecoveryCause = {
    kind: 'grant',
    profile: 'text',
    access: 'write',
    classOnly: true,
  };
  // Network access beside write takes two run-wide grants (#779).
  const networkGrant: RecoveryCause = { ...classGrant, access: 'write+network' };
  const causes: readonly [string, RecoveryCause | undefined, readonly (readonly string[])[]][] = [
    ['grant', grant, [grantResume('edit')]],
    ['grant (call-site capability overrides)', classGrant, [grantResume('write')]],
    ['grant (write and network)', networkGrant, [grantResume('write', '--grant', 'network')]],
    ['divergence', { kind: 'divergence' }, [fork(entrypoint)]],
    [
      'map-changed (mapper only)',
      { kind: 'map-changed', mapperOnly: true },
      [resume('--accept-code-change'), fork(entrypoint)],
    ],
    ['map-changed', { kind: 'map-changed', mapperOnly: false }, [fork(entrypoint)]],
    ['configuration', { kind: 'configuration' }, [resume()]],
    [
      'budget',
      { kind: 'budget', flag: '--max-run-cost-usd' },
      [resume('--max-run-cost-usd', '<LIMIT>')],
    ],
    ['authoring', { kind: 'authoring' }, [resume()]],
    ['effect', { kind: 'effect' }, [resume()]],
    ['cancelled', { kind: 'cancelled' }, [resume()]],
    ['absent (a record from an older build)', undefined, [resume()]],
  ];
  const failed = (cause: RecoveryCause | undefined, overrides: Record<string, unknown> = {}) =>
    run({ ...(cause === undefined ? {} : { recoveryCause: cause }), ...overrides });
  const argvs = (entries: readonly { readonly argv: readonly string[] }[]) =>
    entries.map(({ argv }) => argv);

  it.each(causes)('a failed run whose cause is %s', (_label, cause, expected) => {
    const saved = failed(cause);
    expect(argvs(runNextCommands(saved, 'failed', stateDir, launcher))).toEqual(expected);
    for (const code of ['workflow.failed', 'workflow.interrupted', 'start.timeout'] as const)
      expect(failure({ code, run: saved }), code).toEqual(expected);
  });

  // A resume with the grant fixes the failure, so that cause alone keeps its entry (#480).
  it.each(causes)(
    'a failed run whose cause is %s and that recorded nothing gets an entry only for a grant',
    (_label, cause, expected) => {
      const empty = failed(cause, { steps: {} });
      const entries = cause?.kind === 'grant' ? expected : [];
      expect(argvs(runNextCommands(empty, 'failed', stateDir, launcher))).toEqual(entries);
      expect(failure({ run: empty })).toEqual(entries);
      expect(failure({ code: 'start.timeout', run: empty })).toEqual(entries);
    },
  );

  it('gives an empty run an entry exactly when it gets a hint', () => {
    for (const [label, cause] of causes) {
      if (cause === undefined) continue;
      const hint = chooseRecoveryHint({
        cause,
        rehearsal: false,
        recordedWork: false,
        allTerminal: false,
        sourceChanged: false,
        runId: 'r1',
        launchable: true,
      });
      const entries = runNextCommands(failed(cause, { steps: {} }), 'failed', stateDir);
      expect(entries.length > 0, label).toBe(hint !== undefined);
    }
  });

  it.each(causes)('a rehearsal whose cause is %s gets no entry', (_label, cause) => {
    expect(failure({ run: failed(cause), rehearsal: true })).toEqual([]);
  });

  it('counts a settled map without steps as recorded work', () => {
    expect(failure({ run: failed(undefined, { steps: {}, maps: { files: {} } }) })).toEqual([
      resume(),
    ]);
  });

  it('offers no fork for a legacy run', () => {
    const legacy = { formatVersion: 1 };
    expect(failure({ run: failed({ kind: 'divergence' }, legacy) })).toEqual([]);
    expect(failure({ run: failed({ kind: 'map-changed', mapperOnly: false }, legacy) })).toEqual(
      [],
    );
    expect(failure({ run: failed({ kind: 'map-changed', mapperOnly: true }, legacy) })).toEqual([
      resume('--accept-code-change'),
    ]);
    expect(failure({ run: failed({ kind: 'divergence' }, { formatVersion: 6 }) })).toEqual([
      fork(entrypoint),
    ]);
  });

  it('repeats the launch policy on the grant and budget resumes, not on the fork', () => {
    const launch = {
      entrypoint,
      tsconfig: null,
      policy: {
        harness: { kind: 'fixture', fixtures: [{ path: '/p/f.json', sha256: 'a'.repeat(64) }] },
        waitMode: 'block',
      },
    };
    const flags = ['--harness', 'fixture:/p/f.json', '--wait-mode', 'block'];
    expect(failure({ run: failed(grant, { launch }) })).toEqual([grantResume('edit', ...flags)]);
    expect(
      failure({ run: failed({ kind: 'budget', flag: '--max-run-agent-attempts' }, { launch }) }),
    ).toEqual([resume('--max-run-agent-attempts', '<LIMIT>', ...flags)]);
    expect(failure({ run: failed({ kind: 'map-changed', mapperOnly: true }, { launch }) })).toEqual(
      [resume('--accept-code-change', ...flags), fork(entrypoint)],
    );
  });

  it('explains each cause and leaves <LIMIT> bare for the shell', () => {
    const why = (cause: RecoveryCause | undefined) =>
      runNextCommands(failed(cause), 'failed', stateDir).map((entry) => entry.why);
    expect(why(grant)).toEqual([
      'Role edit needs write access; grant it and resume. The grant is saved for later resumes, and completed steps are reused.',
    ]);
    expect(why(classGrant)).toEqual([
      'Role text needs write access for call-site capability overrides, which roster entry grants do not cover; grant the access class and resume. The grant is saved for later resumes, and completed steps are reused.',
    ]);
    expect(why({ kind: 'budget', flag: '--max-run-cost-usd' })).toEqual([
      'A run budget stopped the run and stays in force on resume; substitute <LIMIT> with a higher --max-run-cost-usd value or off. Completed steps are reused.',
    ]);
    expect(why({ kind: 'divergence' })[0]).toContain('fork a new run');
    expect(why({ kind: 'map-changed', mapperOnly: false })[0]).toContain('restore the map');
    // The plain resume of the other causes is byte for byte the entry before #284.
    expect(why({ kind: 'effect' })).toEqual([
      'Resume the failed run; completed steps are reused and failed ones run again.',
    ]);
    const [budget] = runNextCommands(
      failed({ kind: 'budget', flag: '--max-run-cost-usd' }),
      'failed',
      stateDir,
    );
    expect(formatArgv(budget?.argv ?? [])).toBe(
      `quiet-choir workflow resume r1 --state-dir ${stateDir} --max-run-cost-usd <LIMIT>`,
    );
  });

  it('leaves stale and suspended entries alone', () => {
    for (const [, cause] of causes) {
      expect(argvs(runNextCommands(failed(cause), 'stale', stateDir, launcher))).toEqual([
        resume(),
      ]);
      expect(
        argvs(
          runNextCommands(failed(cause, { status: 'suspended' }), 'suspended', stateDir, launcher),
        ),
      ).toEqual([resume()]);
      expect(failure({ code: 'run.orphans', run: failed(cause) })).toEqual([
        resume('--kill-orphans'),
      ]);
    }
  });

  it('offers nothing for an embedded run whatever the cause', () => {
    expect(runNextCommands(failed(grant, { launch: undefined }), 'failed', stateDir)).toEqual([]);
  });
});

describe('queuedNextCommands', () => {
  it('resumes with the recorded launch policy behind the launcher', () => {
    const policy = {
      harness: { kind: 'fixture', fixtures: [{ path: '/p/f.json', sha256: 'a'.repeat(64) }] },
      waitMode: 'block',
    };
    const queued = queuedNextCommands(
      run({ status: 'suspended', launch: { entrypoint, tsconfig: null, policy } }),
      stateDir,
      launcher,
    );
    expect(queued).toEqual([
      {
        why: 'An answer is queued; resume the run so its owner ingests it.',
        argv: resume('--harness', 'fixture:/p/f.json', '--wait-mode', 'block'),
      },
    ]);
  });

  it('offers nothing for an embedded run without launch metadata', () => {
    expect(queuedNextCommands(run({ launch: undefined }), stateDir, launcher)).toEqual([]);
  });
});

describe('relaunchNextCommands', () => {
  const unlock = ['unlock', 'r1', '--state-dir', stateDir];
  const entry = (argv: unknown, why: unknown = 'Release.') => ({ why, argv });

  it('rewrites a runner-form entry behind the given launcher', () => {
    const next = [entry(['/x/node', '/abs/bin/run.js', 'workflow', ...unlock])];
    expect(relaunchNextCommands(next, ['quiet-choir'])).toEqual([
      { why: 'Release.', argv: ['quiet-choir', 'workflow', ...unlock] },
    ]);
    expect(relaunchNextCommands(next, launcher)).toEqual([
      { why: 'Release.', argv: [...prefix, ...unlock] },
    ]);
  });

  it('rewrites a development-form entry with loader flags and an installed-form entry', () => {
    const dev = ['/x/node', '--import', 'tsx', '/repo/bin/run.ts', 'workflow', ...unlock];
    const installed = ['quiet-choir', 'workflow', ...unlock];
    expect(relaunchNextCommands([entry(dev), entry(installed)], launcher)).toEqual([
      { why: 'Release.', argv: [...prefix, ...unlock] },
      { why: 'Release.', argv: [...prefix, ...unlock] },
    ]);
  });

  it('falls back to the default launcher when none is given', () => {
    const next = [entry(['/x/node', '/abs/bin/run.js', 'workflow', ...unlock])];
    expect(relaunchNextCommands(next, undefined)).toEqual([
      { why: 'Release.', argv: ['quiet-choir', 'workflow', ...unlock] },
    ]);
    expect(relaunchNextCommands(next, [])).toEqual(relaunchNextCommands(next, undefined));
  });

  it('keeps later words equal to workflow', () => {
    const argv = [
      '/x/node',
      '/abs/bin/run.js',
      'workflow',
      'inspect',
      'workflow',
      '--state-dir',
      'workflow',
    ];
    expect(relaunchNextCommands([entry(argv)], launcher)).toEqual([
      { why: 'Release.', argv: [...prefix, 'inspect', 'workflow', '--state-dir', 'workflow'] },
    ]);
  });

  describe('with the runner launcher', () => {
    const runnerLauncher = [
      '/usr/bin/node',
      '--title',
      'workflow',
      '--import',
      'tsx',
      '/abs/bin/dev.js',
    ];
    const resumeArgs = ['resume', 'r1', '--state-dir', stateDir];

    it('ends the program words after the runner launcher even when one of them is workflow', () => {
      const next = [entry([...runnerLauncher, 'workflow', ...resumeArgs], 'Resume.')];
      expect(relaunchNextCommands(next, ['quiet-choir'], runnerLauncher)).toEqual([
        { why: 'Resume.', argv: ['quiet-choir', 'workflow', ...resumeArgs] },
      ]);
    });

    it('falls back to the first workflow word for entries in other forms', () => {
      const runner = ['/x/node', '/abs/bin/run.js', 'workflow', ...unlock];
      const installed = ['quiet-choir', 'workflow', ...unlock];
      expect(
        relaunchNextCommands([entry(runner), entry(installed)], launcher, runnerLauncher),
      ).toEqual([
        { why: 'Release.', argv: [...prefix, ...unlock] },
        { why: 'Release.', argv: [...prefix, ...unlock] },
      ]);
    });
  });

  it('strips extra keys', () => {
    const next = [{ ...entry(['n', 'workflow', 'x']), extra: true }];
    expect(relaunchNextCommands(next, launcher)).toEqual([
      { why: 'Release.', argv: [...prefix, 'x'] },
    ]);
  });

  it.each([
    ['an object', { argv: ['n', 'workflow', 'x'] }],
    ['a string', 'workflow'],
    ['null', null],
    ['undefined', undefined],
  ])('returns nothing for %s instead of a list', (_name, value) => {
    expect(relaunchNextCommands(value, launcher)).toEqual([]);
  });

  it.each([
    ['a non-object element', 'text'],
    ['a null element', null],
    ['an array element', [['n', 'workflow', 'x']]],
    ['a missing why', { argv: ['n', 'workflow', 'x'] }],
    ['a non-string why', entry(['n', 'workflow', 'x'], 3)],
    ['an argv that is not a list', entry('n workflow x')],
    ['an argv with a non-string word', entry(['n', 'workflow', 7])],
    ['an empty argv', entry([])],
    ['an argv without a workflow word', entry(['n', 'inspect', 'x'])],
    ['workflow as the first word', entry(['workflow', 'x'])],
    ['workflow as the last word', entry(['n', 'workflow'])],
  ])('drops %s', (_name, element) => {
    expect(relaunchNextCommands([element], launcher)).toEqual([]);
  });
});

describe('formatArgv', () => {
  it('quotes for a POSIX shell and leaves placeholders bare', () => {
    expect(
      formatArgv(['/a b/node', "it's", 'plain-1.2/x', '<ANSWER_JSON>', '<lower>', '$HOME', '']),
    ).toBe(`'/a b/node' 'it'\\''s' plain-1.2/x <ANSWER_JSON> '<lower>' '$HOME' ''`);
  });

  it('leaves the human author placeholder bare but still quotes other angle-bracket values', () => {
    expect(formatArgv(['--by', 'human:<NAME>'])).toBe('--by human:<NAME>');
    expect(
      formatArgv(['human:<name>', 'human:Pat<x>', 'Human:<NAME>', 'human:<NAME>x', 'a:b:<NAME>']),
    ).toBe(`'human:<name>' 'human:Pat<x>' 'Human:<NAME>' 'human:<NAME>x' 'a:b:<NAME>'`);
  });
});

describe('package runs (#584)', () => {
  const root = '/project/demo.quiet-choir';
  const packageRun = (overrides: Record<string, unknown> = {}): RunRecord =>
    run({
      launch: {
        entrypoint: `${root}/workflows/other.ts`,
        tsconfig: null,
        package: { root, name: 'demo', version: '1' },
      },
      workflow: { name: 'other', version: '1' },
      ...overrides,
    });
  const packageFork = (from: string, workflow: string) => [
    ...prefix,
    'execute',
    from,
    '--workflow',
    workflow,
    '--fork-from',
    'r1',
    '--run-id',
    '<NEW_RUN_ID>',
    '--state-dir',
    stateDir,
  ];

  it('forks a diverged package run from its package directory and workflow', () => {
    const next = runNextCommands(
      packageRun({ recoveryCause: { kind: 'divergence' } }),
      'failed',
      stateDir,
      launcher,
    );
    expect(next.map((entry) => entry.argv)).toEqual([packageFork(root, 'other')]);
  });

  it('forks a code-changed package run the same way, after the accepting resume', () => {
    expect(
      failure({
        code: 'run.incompatible',
        details: compatibility(['code'], true),
        run: packageRun(),
      }),
    ).toEqual([resume('--accept-code-change'), packageFork(root, 'other')]);
  });

  it('forks a package run with an explicit input when its saved input cannot be restored', () => {
    expect(
      failure({
        code: 'run.input_changed',
        details: unrestored(['input']),
        run: packageRun(),
      }),
    ).toEqual([resumeInput(), [...packageFork(root, 'other'), '--input', '<INPUT_JSON>']]);
  });

  it('keeps the resume entry and forks a requested package with its workflow', () => {
    expect(
      failure({
        code: 'run.incompatible',
        details: {
          storedEntrypoint: entrypoint,
          requestedEntrypoint: '/elsewhere/x.quiet-choir',
          requestedPackage: '/elsewhere/x.quiet-choir',
          requestedWorkflow: 'main',
        },
      }),
    ).toEqual([resume(), packageFork('/elsewhere/x.quiet-choir', 'main')]);
  });

  it('keeps the recorded workflow in the moved-package fork hint', () => {
    expect(
      failure({
        code: 'run.incompatible',
        details: { storedEntrypoint: `${root}/workflows/other.ts`, reason: 'entrypoint_missing' },
        run: packageRun(),
      }),
    ).toEqual([packageFork('<PACKAGE_DIR>', 'other')]);
  });

  it('spells a package fork target in a divergence refusal', () => {
    const change = new StepIdentityChangedError('changed', {
      stepId: 'review',
      components: ['callback'],
      status: 'completed',
    });
    const target = { runId: 'r1', stateDir, entrypoint: root, workflow: 'other' };
    const expected = forkCommand(change, target, launcher);
    expect(expected.slice(3, 7)).toEqual(['execute', root, '--workflow', 'other']);
    const { error: refusal, next } = divergenceRefusal(change, target, launcher);
    expect(next).toEqual([
      {
        why: 'Step review: callback changed on a completed step. Fork a new run that reruns it and reuses the other matching steps.',
        argv: expected,
      },
    ]);
    expect(failure({ code: 'run.incompatible', details: refusal.details })).toEqual([expected]);
  });
});
