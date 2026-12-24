import { brandError, isBranded } from './error-brand.js';
import { errorMessage } from './fan-out.js';
import type { JsonValue } from './model.js';
import type { RunRecord } from './store.js';

/**
 * Stable machine-readable workflow command failures; numeric exits belong to the CLI.
 *
 * `watch.timeout` means a bounded wait (`workflow inspect --watch --timeout`, `workflow events
 * --follow --timeout` or `workflow cancel --timeout`) stopped while the run had not ended; the run
 * itself keeps running. `run.unowned` means `workflow cancel` found no live local process owning a
 * run that has not ended, so there was nothing to signal. `run.active` means `workflow rm` refused,
 * without `--force`, a run that is running or suspended or still has a waiting step.
 * `watch.record_not_created` means a `--wait-created` watch never saw the run's record appear
 * within its bound. `worktree.locked` means `workflow unlock --worktree-admin` refused to clear a
 * repository's worktree administration lock whose holder is alive, unverifiable or on a foreign
 * host; it names no run. `usage.project_config` means the repository's `quiet-choir.json` was
 * refused, or a resume misses the one that the run last used; nothing ran and nothing was saved.
 */
export type CliErrorCode =
  | 'answer.invalid'
  | 'answer.conflict'
  | 'usage.flag'
  | 'usage.file_not_found'
  | 'usage.entrypoint'
  | 'usage.run_id'
  | 'usage.input_json'
  | 'usage.input_file'
  | 'usage.input_schema'
  | 'usage.resume_requires_run_id'
  | 'usage.project_config'
  | 'run.exists'
  | 'run.not_found'
  | 'run.locked'
  | 'run.incompatible'
  | 'run.input_changed'
  | 'run.unreadable'
  | 'run.orphans'
  | 'run.unowned'
  | 'run.active'
  | 'load.typecheck'
  | 'load.import'
  | 'load.definition'
  | 'workflow.failed'
  | 'workflow.interrupted'
  | 'workflow.storage'
  | 'start.timeout'
  | 'start.exited'
  | 'watch.timeout'
  | 'watch.record_not_created'
  | 'worktree.locked';

const cliErrorCodes: Readonly<Record<CliErrorCode, true>> = {
  'answer.invalid': true,
  'answer.conflict': true,
  'usage.flag': true,
  'usage.file_not_found': true,
  'usage.entrypoint': true,
  'usage.run_id': true,
  'usage.input_json': true,
  'usage.input_file': true,
  'usage.input_schema': true,
  'usage.resume_requires_run_id': true,
  'usage.project_config': true,
  'run.exists': true,
  'run.not_found': true,
  'run.locked': true,
  'run.incompatible': true,
  'run.input_changed': true,
  'run.unreadable': true,
  'run.orphans': true,
  'run.unowned': true,
  'run.active': true,
  'load.typecheck': true,
  'load.import': true,
  'load.definition': true,
  'workflow.failed': true,
  'workflow.interrupted': true,
  'workflow.storage': true,
  'start.timeout': true,
  'start.exited': true,
  'watch.timeout': true,
  'watch.record_not_created': true,
  'worktree.locked': true,
};

/** Whether a string read from another process's document is a known {@link CliErrorCode}. @internal */
export function isCliErrorCode(value: unknown): value is CliErrorCode {
  return typeof value === 'string' && Object.hasOwn(cliErrorCodes, value);
}

/** A run cannot start with the requested checkpoint or ownership. */
export class RunRefusedError extends Error {
  static {
    brandError(this, 'RunRefusedError');
  }

  /** Recognize an instance from any quiet-choir module instance, such as a CLI workflow's own import. */
  public static override [Symbol.hasInstance](value: unknown): value is RunRefusedError {
    return isBranded(this, value);
  }

  /** Preserve the underlying error without parsing its message. */
  public constructor(
    /** Stable refusal classification. */
    public readonly code: Extract<CliErrorCode, `run.${string}`>,
    /** Checkpoint whose acquisition or compatibility was refused. */
    public readonly runId: string,
    message: string,
    /** Serializable ownership, compatibility, or filesystem diagnostics. */
    public readonly details: JsonValue = null,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'RunRefusedError';
  }
}

/**
 * `workflow unlock --worktree-admin` refused to clear a repository's worktree administration lock,
 * which belongs to no run: its owner or recoverer is alive, unverifiable or on a foreign host, or it
 * changed during the unlock. `details.next` carries the unlock command to run once that is resolved.
 * @internal
 */
export class WorktreeAdminLockRefusedError extends Error {
  static {
    brandError(this, 'WorktreeAdminLockRefusedError');
  }

  /** Recognize an instance from any quiet-choir module instance, such as a CLI workflow's own import. */
  public static override [Symbol.hasInstance](
    value: unknown,
  ): value is WorktreeAdminLockRefusedError {
    return isBranded(this, value);
  }

  /** Stable refusal classification. */
  public readonly code = 'worktree.locked';

  public constructor(
    message: string,
    /** Serializable lock, holder and `next` diagnostics. */
    public readonly details: JsonValue,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'WorktreeAdminLockRefusedError';
  }
}

/** A workflow input failed its schema before the body or effects ran. */
export class WorkflowInputError extends Error {
  static {
    brandError(this, 'WorkflowInputError');
  }

  /** Recognize an instance from any quiet-choir module instance, such as a CLI workflow's own import. */
  public static override [Symbol.hasInstance](value: unknown): value is WorkflowInputError {
    return isBranded(this, value);
  }

  /** Stable usage classification. */
  public readonly code = 'usage.input_schema';

  /**
   * Retain serializable validation issues and the original validator error, whose message is used
   * unless one is given.
   */
  public constructor(
    /** Serializable validator issues. */
    public readonly details: JsonValue,
    cause: unknown,
    message: string = cause instanceof Error ? cause.message : String(cause),
  ) {
    super(message, { cause });
    this.name = 'WorkflowInputError';
  }
}

/**
 * Abort reason that marks an external interruption, such as a process signal or a tick deadline,
 * rather than a deliberate cancel. When a run's `RunOptions.signal` aborts with this reason and the
 * abort interrupts the run, the runner drains in-flight work and saves a resumable `suspended`
 * checkpoint with `nextWakeAt` set to now and an `interruptedBy` note, then still rejects with
 * {@link WorkflowRunError}. Any other abort reason saves `cancelled`. Both also hold when the body
 * catches the interruption and throws an error of its own; a step that had failed by itself still
 * saves `failed`. `RunOptions.drainSignal` takes the same reason, and lets running agent calls,
 * commands and `ctx.step` callbacks with a `timeoutMs` finish first.
 *
 * @example
 * ```ts
 * controller.abort(new RunInterruptedError('Worker shutting down.'));
 * ```
 */
export class RunInterruptedError extends Error {
  static {
    brandError(this, 'RunInterruptedError');
  }

  /** Recognize an instance from any quiet-choir module instance, such as a CLI workflow's own import. */
  public static override [Symbol.hasInstance](value: unknown): value is RunInterruptedError {
    return isBranded(this, value);
  }

  /** The message becomes the saved run's `interruptedBy.reason`. */
  public constructor(message = 'Workflow interrupted.', options?: ErrorOptions) {
    super(message, options);
    this.name = 'RunInterruptedError';
  }
}

/**
 * A failed, cancelled, or interrupted-and-suspended workflow whose final checkpoint was saved
 * successfully. An interrupted run's saved status is `suspended` with `interruptedBy` set.
 */
export class WorkflowRunError extends Error {
  static {
    brandError(this, 'WorkflowRunError');
  }

  /** Recognize an instance from any quiet-choir module instance, such as a CLI workflow's own import. */
  public static override [Symbol.hasInstance](value: unknown): value is WorkflowRunError {
    return isBranded(this, value);
  }

  /** Persisted run identifier. */
  public readonly runId: string;
  /** Effect responsible for the failure; null for a body failure or run interruption. */
  public readonly stepId: string | null;

  /** Keep the saved snapshot and the prior rejection (including any checkpoint aggregate) as cause. */
  public constructor(
    /** Successfully persisted failed, cancelled, or interrupted snapshot from this invocation. */
    public readonly run: RunRecord,
    cause: unknown,
  ) {
    const stepId = run.rootCause?.stepId ?? null;
    const detail = errorMessage(cause);
    super(
      stepId === null
        ? detail
        : `Step ${stepId.length > 80 ? `${stepId.slice(0, 80)}…` : stepId} (${run.steps[stepId]?.harness ?? run.steps[stepId]?.kind ?? run.rootCause?.effect ?? 'unknown'}) failed: ${detail}`,
      { cause },
    );
    this.name = 'WorkflowRunError';
    this.runId = run.id;
    this.stepId = run.rootCause?.stepId ?? null;
  }
}

/**
 * A resumed body reached a completed or settled-failed step whose identity no longer matches its
 * record. Replay never reuses such a step, even with `acceptCodeChange`. An accepted resume detects
 * this on a disposable copy first and rejects with this error itself, before the run is changed;
 * the CLI's `--accept-code-change` reports that as `run.incompatible`. A plain resume, or an
 * accepted one whose preflight could not reach the step, fails the run and reports it as the cause
 * of {@link WorkflowRunError}.
 *
 * @example
 * ```ts
 * for (let error: unknown = failure; error instanceof Error; error = error.cause)
 *   if (error instanceof StepIdentityChangedError) console.log(error.stepId, error.components);
 * ```
 */
export class StepIdentityChangedError extends Error {
  static {
    brandError(this, 'StepIdentityChangedError');
  }

  /** Recognize an instance from any quiet-choir module instance, such as a CLI workflow's own import. */
  public static override [Symbol.hasInstance](value: unknown): value is StepIdentityChangedError {
    return isBranded(this, value);
  }

  /** Step whose recorded identity differs. */
  public readonly stepId: string;
  /** Identity components that differ, such as `prompt` or `callback`; empty when only the digest differs. */
  public readonly components: readonly string[];
  /** The recorded step's terminal status. */
  public readonly status: 'completed' | 'settled-failed';

  public constructor(
    message: string,
    details: {
      readonly stepId: string;
      readonly components: readonly string[];
      readonly status: 'completed' | 'settled-failed';
    },
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'StepIdentityChangedError';
    this.stepId = details.stepId;
    this.components = Object.freeze([...details.components]);
    this.status = details.status;
  }
}

/**
 * A resumed body finished without revisiting recorded work, so its control flow changed: completed
 * steps or settled-failed steps (`steps`), settled maps with committed items (`maps`), or completed
 * or settled child frames (`child-frames`). The end-of-body checks run in the order child frames,
 * maps, steps, and only the first failing check is reported. An accepted resume detects this on a
 * disposable copy first and rejects with this error itself, before the run is changed; the CLI's
 * `--accept-code-change` reports that as `run.incompatible`. A plain resume, or an accepted one
 * whose preflight could not reach the end of the body, fails the run and reports it as the cause of
 * {@link WorkflowRunError}.
 *
 * @example
 * ```ts
 * for (let error: unknown = failure; error instanceof Error; error = error.cause)
 *   if (error instanceof ReplaySkippedError) console.log(error.kind, error.skipped, error.healed);
 * ```
 */
export class ReplaySkippedError extends Error {
  static {
    brandError(this, 'ReplaySkippedError');
  }

  /** Recognize an instance from any quiet-choir module instance, such as a CLI workflow's own import. */
  public static override [Symbol.hasInstance](value: unknown): value is ReplaySkippedError {
    return isBranded(this, value);
  }

  /** What the body skipped: recorded steps, settled maps, or child frames. */
  public readonly kind: 'steps' | 'maps' | 'child-frames';
  /** Step, map-journal or child-frame IDs that were recorded but not revisited, in record order. */
  public readonly skipped: readonly string[];
  /** Failed steps that now succeeded in this execution; only a `steps` skip names any. */
  public readonly healed: readonly string[];

  public constructor(
    message: string,
    details: {
      readonly kind: 'steps' | 'maps' | 'child-frames';
      readonly skipped: readonly string[];
      readonly healed?: readonly string[];
    },
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'ReplaySkippedError';
    this.kind = details.kind;
    this.skipped = Object.freeze([...details.skipped]);
    this.healed = Object.freeze([...(details.healed ?? [])]);
  }
}

/**
 * A settled map (`ctx.map` with a `key`/`version` journal) refused its saved journal because
 * something other than a completed item's outcome moved after an item completed: its `items`,
 * `keys`, `version` or `cwd` changed, the `mapper` changed without `acceptCodeChange`, or the
 * journal predates per-component fingerprints (`legacy`, where the changed component is unknown).
 * The message names the changed components and says to fork a new run.
 *
 * An accepted resume (`acceptCodeChange`) admits a mapper-only change, but never any other
 * change. It therefore replays on a disposable copy first, and when the copy meets a non-mapper
 * refusal the resume rejects with this error itself, bare and before the run is changed (#303);
 * the CLI's `--accept-code-change` reports that as `run.incompatible`. A plain resume, or an
 * accepted one whose preflight could not reach the map, fails the run and reports this error as
 * the cause of {@link WorkflowRunError}.
 *
 * @example
 * ```ts
 * for (let error: unknown = failure; error instanceof Error; error = error.cause)
 *   if (error instanceof SettledMapChangedError) console.log(error.mapId, error.components);
 * ```
 */
export class SettledMapChangedError extends Error {
  static {
    brandError(this, 'SettledMapChangedError');
  }

  /** Recognize an instance from any quiet-choir module instance, such as a CLI workflow's own import. */
  public static override [Symbol.hasInstance](value: unknown): value is SettledMapChangedError {
    return isBranded(this, value);
  }

  /** The qualified journal ID of the settled map. */
  public readonly mapId: string;
  /**
   * The map components that differ (`items`, `keys`, `mapper`, `version`, `cwd`), in that order;
   * empty for a legacy journal, where the changed component is unknown.
   */
  public readonly components: readonly string[];
  /** Whether the journal predates per-component fingerprints, so no component can be named. */
  public readonly legacy: boolean;

  public constructor(
    message: string,
    details: {
      readonly mapId: string;
      readonly components: readonly string[];
      readonly legacy: boolean;
    },
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'SettledMapChangedError';
    this.mapId = details.mapId;
    this.components = Object.freeze([...details.components]);
    this.legacy = details.legacy;
  }
}

/**
 * Whether only the mapper changed, which `acceptCodeChange` accepts. A legacy journal is never
 * mapper-only. @internal
 */
export function isMapperOnlyChange(error: SettledMapChangedError): boolean {
  return !error.legacy && error.components.length === 1 && error.components[0] === 'mapper';
}

/**
 * Strict replay (`strictReplay`, the CLI's `--strict-replay`) stopped a resumed body where an
 * ordinary resume only warns: before a live step while recorded work with an earlier place had not
 * been revisited (`before-live`), or, once a step that had failed succeeded, before the next live
 * step, because later recorded steps may depend on the failure (`healed`). Order is a heuristic
 * when branches run concurrently. A body that finishes without revisiting recorded work raises
 * {@link ReplaySkippedError} instead.
 *
 * An accepted resume (`acceptCodeChange` with `strictReplay`) detects this on a disposable copy
 * first and rejects with this error itself, before the run is changed; the CLI's
 * `--accept-code-change` reports that as `run.incompatible`. The copy assumes that every unfinished
 * effect succeeds at once, so it can stop where a live run would not: resume without strict replay,
 * or fork. A plain resume, or an accepted one whose preflight could not reach the stop, fails the
 * run and reports this error as the cause of {@link WorkflowRunError}.
 *
 * @example
 * ```ts
 * for (let error: unknown = failure; error instanceof Error; error = error.cause)
 *   if (error instanceof ReplayDivergenceError) console.log(error.reason, error.stepId, error.steps);
 * ```
 */
export class ReplayDivergenceError extends Error {
  static {
    brandError(this, 'ReplayDivergenceError');
  }

  /** Recognize an instance from any quiet-choir module instance, such as a CLI workflow's own import. */
  public static override [Symbol.hasInstance](value: unknown): value is ReplayDivergenceError {
    return isBranded(this, value);
  }

  /** Where strict replay stopped. */
  public readonly reason: 'before-live' | 'healed';
  /** The live step that was about to start (`before-live`), or the healed step (`healed`). */
  public readonly stepId: string;
  /**
   * The recorded steps involved: completed or settled-failed ones not yet revisited
   * (`before-live`), or later ones that may depend on the healed step's failure (`healed`).
   */
  public readonly steps: readonly string[];
  /** Settled maps not yet revisited; always empty for a `healed` stop. */
  public readonly maps: readonly string[];

  public constructor(
    message: string,
    details: {
      readonly reason: 'before-live' | 'healed';
      readonly stepId: string;
      readonly steps: readonly string[];
      readonly maps?: readonly string[];
    },
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'ReplayDivergenceError';
    this.reason = details.reason;
    this.stepId = details.stepId;
    this.steps = Object.freeze([...details.steps]);
    this.maps = Object.freeze([...(details.maps ?? [])]);
  }
}

/** A divergence an accepted resume refuses before it changes the run. @internal */
export type AcceptedReplayDivergence =
  StepIdentityChangedError | ReplaySkippedError | SettledMapChangedError | ReplayDivergenceError;

/**
 * The first {@link StepIdentityChangedError} in an error's causes, aggregate members (including
 * `FanOutError`) and `WorkflowRunError` cause. @internal
 */
export function findStepIdentityChange(
  error: unknown,
  seen = new Set<unknown>(),
): StepIdentityChangedError | undefined {
  if (!(error instanceof Error) || seen.has(error)) return undefined;
  seen.add(error);
  if (error instanceof StepIdentityChangedError) return error;
  const nested: unknown[] = [
    error.cause,
    ...(error instanceof AggregateError && Array.isArray(error.errors)
      ? (error.errors as unknown[])
      : []),
  ];
  for (const entry of nested) {
    const found = findStepIdentityChange(entry, seen);
    if (found) return found;
  }
  return undefined;
}

/**
 * The first {@link AcceptedReplayDivergence} in an error's causes, aggregate members and
 * `WorkflowRunError` cause. A mapper-only settled-map change is skipped, because the accepted resume
 * admits it. @internal
 */
export function findAcceptedReplayDivergence(
  error: unknown,
  seen = new Set<unknown>(),
): AcceptedReplayDivergence | undefined {
  if (!(error instanceof Error) || seen.has(error)) return undefined;
  seen.add(error);
  if (
    error instanceof StepIdentityChangedError ||
    error instanceof ReplaySkippedError ||
    error instanceof ReplayDivergenceError
  )
    return error;
  if (error instanceof SettledMapChangedError && !isMapperOnlyChange(error)) return error;
  const nested: unknown[] = [
    error.cause,
    ...(error instanceof AggregateError && Array.isArray(error.errors)
      ? (error.errors as unknown[])
      : []),
  ];
  for (const entry of nested) {
    const found = findAcceptedReplayDivergence(entry, seen);
    if (found) return found;
  }
  return undefined;
}

/** Whether an identifier is safe for a checkpoint filename. */
export function isValidRunId(id: string): boolean {
  return /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/u.test(id);
}

/** Shared validation text, also used before CLI module import. @internal */
export const runIdMessage =
  'Run ID must be 1–128 letters, numbers, underscores, or hyphens, starting with a letter or number.';
