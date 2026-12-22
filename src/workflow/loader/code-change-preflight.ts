import {
  formatArgv,
  inputFlag,
  workflowArgv,
  type CommandLauncher,
  type NextCommand,
} from '../runtime/commands.js';
import type { JsonValue } from '../runtime/model.js';
import {
  ReplaySkippedError,
  RunRefusedError,
  SettledMapChangedError,
  type StepIdentityChangedError,
} from '../runtime/run-errors.js';

/** The singular `skipped` value of a `details.divergent` entry for each kind of skipped record. */
const skippedEntry = { steps: 'step', maps: 'map', 'child-frames': 'child-frame' } as const;

/** How a refusal message names each kind of skipped record. */
const skippedNoun = {
  steps: 'recorded steps',
  maps: 'settled maps',
  'child-frames': 'completed or settled child frames',
} as const;

/** The ID a fork invalidates: the changed step or settled map, or the first skipped record. */
function invalidatedId(
  change: Pick<StepIdentityChangedError, 'stepId'> | ReplaySkippedError | SettledMapChangedError,
): string {
  if (change instanceof SettledMapChangedError) return change.mapId;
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
  change: Pick<StepIdentityChangedError, 'stepId'> | ReplaySkippedError | SettledMapChangedError,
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

/** What a refusal says about one divergence. */
interface DivergenceReport {
  /** The sentence naming what diverged. */
  readonly finding: string;
  /** What `--accept-code-change` does not accept, read after the flag's name. */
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
function divergenceReport(
  change: StepIdentityChangedError | ReplaySkippedError | SettledMapChangedError,
): DivergenceReport {
  if (change instanceof SettledMapChangedError) {
    const finding = change.legacy
      ? `Settled map ${change.mapId} changed after an item completed; its journal predates per-component fingerprints, so the changed component is unknown.`
      : `Settled map ${change.mapId}: ${change.components.join(', ') || 'identity'} changed after an item completed.`;
    return {
      finding,
      rule: 'accepts only a mapper change',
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
    const others = change.skipped.length - 1;
    return {
      finding: `The changed workflow skipped ${noun} (${change.skipped.join(', ')})${change.healed.length ? ` after healed steps (${change.healed.join(', ')})` : ''}.`,
      rule: 'still requires the body to revisit every completed step, settled map and child frame',
      // The message and details list every skipped ID; the entry names the one the fork invalidates.
      why: `The changed workflow skipped ${noun} (${invalidatedId(change)}${others > 0 ? ` and ${String(others)} more` : ''}). Fork a new run under the current code, reusing matching completed steps.`,
      divergent: change.skipped.map((stepId) => ({ stepId, skipped: skippedEntry[change.kind] })),
    };
  }
  const finding = `Step ${change.stepId}: ${change.components.join(', ') || 'identity'} changed on a ${change.status} step.`;
  return {
    finding,
    rule: `never reuses a changed ${change.status} step`,
    why: `${finding} Fork a new run that reruns it and reuses the other matching steps.`,
    divergent: [{ stepId: change.stepId, components: [...change.components] }],
  };
}

/** A divergence refusal with the `next` entry that replaces the refused resume. @internal */
export interface DivergenceRefusal {
  readonly error: RunRefusedError;
  readonly next: NextCommand;
}

/**
 * The `run.incompatible` refusal for an accepted resume whose replay would fail on a changed
 * completed step, on recorded work the changed body skips, or on a settled map changed beyond its
 * mapper. `details.divergent` names the changed step (`{stepId, components}`), the changed settled
 * map (`{stepId, components, map: true}`, plus `legacy: true` and no components for a journal that
 * predates per-component fingerprints) or each skipped ID (`{stepId, skipped}`, where `skipped` is
 * `step`, `map` or `child-frame`), and `details.next` holds the fork command's bare argv. `next` is
 * the same argv with a `why` naming what diverged, for the failure's top-level `next`; when the fork
 * needs an `--input`, the `why` says so too. @internal
 */
export function divergenceRefusal(
  change: StepIdentityChangedError | ReplaySkippedError | SettledMapChangedError,
  target: ForkTarget,
  launcher?: CommandLauncher,
): DivergenceRefusal {
  const argv = forkCommand(change, target, launcher);
  const { finding, rule, why, divergent } = divergenceReport(change);
  return {
    error: new RunRefusedError(
      'run.incompatible',
      target.runId,
      `${finding} --accept-code-change ${rule}, so this resume would record the change, clear the saved outcome and then fail; nothing was changed. Fork a new run instead: ${formatArgv(argv)}`,
      { divergent, next: [argv] },
      { cause: change },
    ),
    next: {
      why: target.inputRequired
        ? `${why} Substitute <INPUT_JSON> with its input, because the current input schema cannot restore the saved one.`
        : why,
      argv,
    },
  };
}
