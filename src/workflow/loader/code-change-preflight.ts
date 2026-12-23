import {
  formatArgv,
  inputFlag,
  workflowArgv,
  type CommandLauncher,
  type NextCommand,
} from '../runtime/commands.js';
import type { JsonValue } from '../runtime/model.js';
import {
  ReplayDivergenceError,
  ReplaySkippedError,
  RunRefusedError,
  SettledMapChangedError,
  type AcceptedReplayDivergence,
  type StepIdentityChangedError,
} from '../runtime/run-errors.js';

/** The singular `skipped` value of a `details.divergent` entry for each kind of skipped record. */
const skippedEntry = { steps: 'step', maps: 'map', 'child-frames': 'child-frame' } as const;

/** How an entry's reason ends when the fork only has to replay under the new code. */
const forkReuse = 'Fork a new run under the current code, reusing matching completed steps.';

/** How a refusal message names each kind of skipped record. */
const skippedNoun = {
  steps: 'recorded steps',
  maps: 'settled maps',
  'child-frames': 'completed or settled child frames',
} as const;

/**
 * The ID a fork invalidates: the changed step or settled map, the first skipped or not yet revisited
 * record, or the first step that may depend on a healed step's failure.
 */
function invalidatedId(
  change: Pick<StepIdentityChangedError, 'stepId'> | AcceptedReplayDivergence,
): string {
  if (change instanceof SettledMapChangedError) return change.mapId;
  if (change instanceof ReplayDivergenceError)
    return change.steps[0] ?? change.maps[0] ?? '<STEP_ID>';
  return change instanceof ReplaySkippedError ? (change.skipped[0] ?? '<STEP_ID>') : change.stepId;
}

/**
 * Where a refusal's fork command starts the new run: a module `entrypoint`, or a package directory
 * with the `workflow` it selects (ADR 0065 section 2).
 */
interface ForkTarget {
  readonly runId: string;
  readonly stateDir: string;
  readonly entrypoint: string;
  readonly workflow?: string;
  /** The saved input would not restore, so the fork command needs an `--input`. */
  readonly inputRequired?: boolean;
}

/** The fork command that replaces a refused accepted resume, spelled like `resumeCommand`. @internal */
export function forkCommand(
  change: Pick<StepIdentityChangedError, 'stepId'> | AcceptedReplayDivergence,
  target: ForkTarget,
  launcher?: CommandLauncher,
): string[] {
  return workflowArgv(
    launcher,
    'execute',
    target.entrypoint,
    ...(target.workflow === undefined ? [] : ['--workflow', target.workflow]),
    '--fork-from',
    target.runId,
    '--reuse',
    'matching',
    '--invalidate',
    invalidatedId(change),
    '--run-id',
    '<NEW_RUN_ID>',
    '--state-dir',
    target.stateDir,
    ...(target.inputRequired ? inputFlag : []),
  );
}

/**
 * The refused accepted resume without `--strict-replay`, for a refusal that only strict replay
 * raises. Like every resume entry, it relies on the stored entrypoint; `resume` takes no `--input`.
 */
function lenientResumeCommand(target: ForkTarget, launcher?: CommandLauncher): string[] {
  return workflowArgv(
    launcher,
    ...(target.inputRequired ? ['execute', '--resume', '--run-id'] : ['resume']),
    target.runId,
    '--state-dir',
    target.stateDir,
    '--accept-code-change',
    ...(target.inputRequired ? inputFlag : []),
  );
}

/** Name the first of several IDs and count the others, for an entry's one-line reason. */
function firstOf(ids: readonly string[]): string {
  return ids.length > 1 ? `${ids[0] ?? ''} and ${String(ids.length - 1)} more` : (ids[0] ?? '');
}

/** What a refusal says about one divergence. */
interface DivergenceReport {
  /** The sentence naming what diverged. */
  readonly finding: string;
  /** What `--accept-code-change` does not accept, or where strict replay stops, with the flag. */
  readonly rule: string;
  /** Why to run the fork command: the kind and status that diverged, and what the fork redoes. */
  readonly why: string;
  /** The `details.divergent` entries. */
  readonly divergent: JsonValue[];
}

/**
 * Describe a divergence. Each kind's prose, `why` and details are built in one branch, so they
 * cannot name different kinds or statuses.
 */
function divergenceReport(change: AcceptedReplayDivergence): DivergenceReport {
  if (change instanceof SettledMapChangedError) {
    const finding = change.legacy
      ? `Settled map ${change.mapId} changed after an item completed; its journal predates per-component fingerprints, so the changed component is unknown.`
      : `Settled map ${change.mapId}: ${change.components.join(', ') || 'identity'} changed after an item completed.`;
    return {
      finding,
      rule: '--accept-code-change accepts only a mapper change',
      why: `${finding} Fork a new run that runs the map again and reuses matching completed steps.`,
      divergent: [
        {
          stepId: change.mapId,
          components: [...change.components],
          map: true,
          ...(change.legacy ? { legacy: true } : {}),
        },
      ],
    };
  }
  if (change instanceof ReplaySkippedError) {
    const noun = skippedNoun[change.kind];
    return {
      finding: `The changed workflow skipped ${noun} (${change.skipped.join(', ')})${change.healed.length ? ` after healed steps (${change.healed.join(', ')})` : ''}.`,
      rule: '--accept-code-change still requires the body to revisit every completed step, settled map and child frame',
      // The message and details list every skipped ID; the entry names the one the fork invalidates.
      why: `The changed workflow skipped ${noun} (${firstOf(change.skipped)}). ${forkReuse}`,
      divergent: change.skipped.map((stepId) => ({ stepId, skipped: skippedEntry[change.kind] })),
    };
  }
  if (change instanceof ReplayDivergenceError) {
    const { stepId, steps, maps } = change;
    const rule = '--strict-replay stops there';
    if (change.reason === 'healed') {
      const healed = (ids: string): string =>
        `Step ${stepId} failed before and is assumed to succeed now, and later recorded steps (${ids}) may depend on its failure.`;
      return {
        finding: healed(steps.join(', ')),
        rule,
        why: `${healed(firstOf(steps))} ${forkReuse}`,
        divergent: [{ stepId, healed: true, dependents: [...steps] }],
      };
    }
    const early = (list: (ids: readonly string[]) => string): string =>
      `If every unfinished step succeeds at once, the changed workflow reaches live step ${stepId} before it revisits ${[
        ...(steps.length ? [`recorded steps (${list(steps)})`] : []),
        ...(maps.length ? [`settled maps (${list(maps)})`] : []),
      ].join(' and ')}.`;
    return {
      finding: early((ids) => ids.join(', ')),
      rule,
      why: `${early(firstOf)} ${forkReuse}`,
      divergent: [
        ...steps.map((id) => ({ stepId: id, skipped: skippedEntry.steps, before: stepId })),
        ...maps.map((id) => ({ stepId: id, skipped: skippedEntry.maps, before: stepId })),
      ],
    };
  }
  const finding = `Step ${change.stepId}: ${change.components.join(', ') || 'identity'} changed on a ${change.status} step.`;
  return {
    finding,
    rule: `--accept-code-change never reuses a changed ${change.status} step`,
    why: `${finding} Fork a new run that reruns it and reuses the other matching steps.`,
    divergent: [{ stepId: change.stepId, components: [...change.components] }],
  };
}

/** A divergence refusal with the `next` entries that replace the refused resume. @internal */
export interface DivergenceRefusal {
  readonly error: RunRefusedError;
  /** The fork, and for a strict-replay stop also the resume without `--strict-replay`. */
  readonly next: readonly [NextCommand, ...NextCommand[]];
}

/**
 * The `run.incompatible` refusal for an accepted resume whose replay would fail on a changed
 * completed step, on recorded work the changed body skips, on a settled map changed beyond its
 * mapper, or on a stop of the strict replay it asked for. `details.divergent` names the changed
 * step (`{stepId, components}`), the changed settled map (`{stepId, components, map: true}`, plus
 * `legacy: true` and no components for a journal that predates per-component fingerprints), each
 * skipped ID (`{stepId, skipped}`, where `skipped` is `step`, `map` or `child-frame`), each ID not
 * yet revisited where strict replay stopped (the same with `before`, the live step), or the healed
 * step (`{stepId, healed: true, dependents}`). `details.next` holds the fork command's bare argv,
 * then for a strict-replay stop that of the resume without `--strict-replay`. `next` has the same
 * argv values with a `why` naming what diverged, for the failure's top-level `next`; when a command
 * needs an `--input`, its `why` says so too. @internal
 */
export function divergenceRefusal(
  change: AcceptedReplayDivergence,
  target: ForkTarget,
  launcher?: CommandLauncher,
): DivergenceRefusal {
  const { finding, rule, why, divergent } = divergenceReport(change);
  const fork: NextCommand = {
    why: target.inputRequired
      ? `${why} Substitute <INPUT_JSON> with its input, because the current input schema cannot restore the saved one.`
      : why,
    argv: forkCommand(change, target, launcher),
  };
  const lenient: NextCommand | undefined =
    change instanceof ReplayDivergenceError
      ? {
          why: `Or accept the change without --strict-replay, which only warns about this (refused without changes if a completed step changed or is skipped).${target.inputRequired ? ' Substitute <INPUT_JSON> with the original input.' : ''}`,
          argv: lenientResumeCommand(target, launcher),
        }
      : undefined;
  const next = [fork, ...(lenient ? [lenient] : [])] as const;
  return {
    error: new RunRefusedError(
      'run.incompatible',
      target.runId,
      `${finding} ${rule}, so this resume would record the change, clear the saved outcome and then fail; nothing was changed. Fork a new run instead: ${formatArgv(fork.argv)}${lenient ? `. Or resume without --strict-replay, which only warns: ${formatArgv(lenient.argv)}` : ''}`,
      { divergent, next: next.map((entry) => [...entry.argv]) },
      { cause: change },
    ),
    next,
  };
}
