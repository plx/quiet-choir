import { brandError, isBranded } from './error-brand.js';
import { z } from 'zod';
import { clockNow, MAX_EPOCH_MS, systemClock } from './clock.js';
import type { ErrorKind } from './model.js';
import {
  RateLimitTracker,
  windowStop,
  windowStopDescription,
  type WindowStop,
} from './rate-limit.js';
import type { RunRecord } from './record.js';
import { describeStepSessions, refusalAdvice, type StepSessionRefusal } from './step-sessions.js';
import type { BudgetObservation } from './usage-model.js';
import { summarizeSpend, summarizeUsage, unreportedCostCeiling } from './usage-summary.js';
import type { WorkflowClock } from './wait-model.js';

/** Sticky operator limits, outside workflow and effect identity. Null means unlimited. */
export interface RunBudgetPolicy {
  /** Stop new agent attempts after this much reported cost; already admitted calls may overshoot. */
  readonly maxRunCostUsd: number | null;
  /** Maximum locally admitted agent attempts across all executions, including unknown usage. */
  readonly maxRunAgentAttempts: number | null;
  /**
   * Refuse a new agent attempt while the admitting harness's latest recorded subscription window
   * (`diagnostics.rateLimit`) reports at least this utilization, 0 to 1. When every exceeded window
   * has a known reset the run suspends until then; otherwise it fails like the other caps. Absent
   * (older records) or null means unlimited.
   */
  readonly maxWindowUtilization?: number | null;
  /**
   * Sessions one agent step may start with an unchanged definition, over all executions. Two equal
   * failures in a row stop the step earlier while the limit is 3 or less. Null switches both rules
   * off; absent (older records) means 3.
   */
  readonly maxStepAgentAttempts?: number | null;
}

/** Saved explanation of the most recent operator stop; cleared when a new execution starts. */
export interface RunBudgetStop {
  /** Agent effect which was refused, without adding a new attempt. */
  readonly stepId: string;
  /** Limit that prevented admission. */
  readonly metric: keyof RunBudgetPolicy;
  /** Configured threshold. */
  readonly limit: number;
  /**
   * What the limit was compared with: the cost, with `assumedCostUsd` in it; the admitted attempts of
   * the run; the window utilization, which may exceed 1; or the sessions of the step.
   */
  readonly observed: number;
  /** Refusal timestamp, not an estimate of when spending crossed the threshold. */
  readonly at: string;
  /** For `maxWindowUtilization`: the harness whose report closed the gate. */
  readonly harness?: string;
  /** For `maxWindowUtilization`: the native name of the exceeded window, such as `seven_day`. */
  readonly window?: string;
  /** For `maxWindowUtilization`: the window's reset in Unix epoch seconds as reported, or null. */
  readonly resetsAt?: number | null;
  /**
   * For `maxRunCostUsd`: the part of `observed` that no harness reported. Each session of unknown
   * cost counts as its own `maxBudgetUsd`. Absent when every cost was reported.
   */
  readonly assumedCostUsd?: number;
  /** For `maxStepAgentAttempts`: the smallest value that admits another session of the step. */
  readonly nextLimit?: number;
  /**
   * For `maxStepAgentAttempts`: how the last session that counts failed. Absent when it was
   * interrupted.
   */
  readonly errorKind?: ErrorKind;
}

const budgetFlags: Readonly<Record<keyof RunBudgetPolicy, string>> = {
  maxRunCostUsd: '--max-run-cost-usd',
  maxRunAgentAttempts: '--max-run-agent-attempts',
  maxWindowUtilization: '--max-window-utilization',
  maxStepAgentAttempts: '--max-step-agent-attempts',
};

/** The CLI flag of the cap behind a run-budget stop, for messages and recovery hints. @internal */
export function runBudgetFlag(metric: keyof RunBudgetPolicy): string {
  return budgetFlags[metric];
}

const spendSchema = z.strictObject({
  agentAttempts: z.int().nonnegative(),
  costUsd: z.number().nonnegative().nullable(),
  unknownCostAttempts: z.int().nonnegative(),
  inputTokens: z.number().nonnegative().nullable(),
  outputTokens: z.number().nonnegative().nullable(),
  unknownTokenAttempts: z.int().nonnegative(),
});

/** The result schema of a `ctx.budget` step, part of its identity. @internal */
export const budgetObservationSchema: z.ZodType<BudgetObservation> = z.strictObject({
  run: spendSchema,
  scope: spendSchema,
  caps: z.strictObject({
    maxRunCostUsd: z.number().nonnegative().nullable(),
    maxRunAgentAttempts: z.int().nonnegative().nullable(),
  }),
});

/** Read what `record` has spent, in total and in the steps that `inScope` accepts. @internal */
export function observeBudget(
  record: RunRecord,
  policy: RunBudgetPolicy,
  inScope: (stepId: string) => boolean,
): BudgetObservation {
  const steps = Object.fromEntries(Object.entries(record.steps).filter(([id]) => inScope(id)));
  return {
    run: summarizeSpend(record),
    scope: summarizeSpend({ ...record, steps }),
    caps: {
      maxRunCostUsd: policy.maxRunCostUsd,
      maxRunAgentAttempts: policy.maxRunAgentAttempts,
    },
  };
}

/** Said when a run with a cost cap uses Codex, which the cap cannot bound. @internal */
export const codexCostNotice =
  'Codex reports no cost, so --max-run-cost-usd does not count its sessions; bound them with --max-run-agent-attempts.';

/** `maxRunCostUsd limit 5 reached (5.5 recorded, 0.5 of it assumed for unreported costs)`. @internal */
export function reachedDescription(stop: RunBudgetStop): string {
  const assumed =
    stop.assumedCostUsd === undefined
      ? ''
      : `, ${String(stop.assumedCostUsd)} of it assumed for unreported costs`;
  return `${stop.metric} limit ${String(stop.limit)} reached (${String(stop.observed)} recorded${assumed})`;
}

/** A latched operator stop, delivered only after admitted agent attempts drain. */
export class RunBudgetExceededError extends Error {
  static {
    brandError(this, 'RunBudgetExceededError');
  }

  /** Recognize an instance from any quiet-choir module instance, such as a CLI workflow's own import. */
  public static override [Symbol.hasInstance](value: unknown): value is RunBudgetExceededError {
    return isBranded(this, value);
  }

  /** Stable machine-readable classification. */
  public readonly code = 'QUIET_CHOIR_RUN_BUDGET';
  /** Run whose next attempt was refused. */
  public readonly runId: string;
  /** Persistable refusal evidence. */
  public readonly stop: RunBudgetStop;

  /**
   * Construct an actionable refusal without implying a hard billing ceiling. `wakeAt` is the epoch
   * millisecond reset of a `maxWindowUtilization` stop, or null when the run cannot wait for it.
   * `explanation` replaces the message, as for a `maxStepAgentAttempts` stop, which says how the
   * step's sessions ended.
   */
  public constructor(
    runId: string,
    stop: RunBudgetStop,
    wakeAt: number | null = null,
    explanation?: string,
  ) {
    const flag = runBudgetFlag(stop.metric);
    const reached =
      stop.metric === 'maxWindowUtilization'
        ? windowStopDescription(stop, wakeAt)
        : reachedDescription(stop);
    super(
      explanation ??
        `Run ${runId}: ${reached}; refused agent step ${stop.stepId}. Active attempts were allowed to finish. Resume with a higher ${flag} value or ${flag} off; completed calls replay without new spend.`,
    );
    this.name = 'RunBudgetExceededError';
    this.runId = runId;
    this.stop = stop;
  }
}

/** Validate serialized policy before creating or importing a workflow. @internal */
export const runBudgetSchema = z.object({
  maxRunCostUsd: z.number().nonnegative().nullable(),
  maxRunAgentAttempts: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable(),
  // Optional, so records written before the gate read unchanged and reads never fill it in.
  maxWindowUtilization: z.number().min(0).max(1).nullable().optional(),
  maxStepAgentAttempts: z
    .number()
    .int()
    .positive()
    .max(Number.MAX_SAFE_INTEGER)
    .nullable()
    .optional(),
});

/**
 * Own admission reservations and drain refusals without cancelling paid work. @internal
 *
 * Admission cost does not grow with the step map under the window gate alone (#378). The gate reads
 * the `latestRateLimits` projection from a {@link RateLimitTracker} seeded by one scan of the record
 * on the first window check, folded per step in O(that step's attempts) as admitted attempts settle,
 * and rescanned only when a step that holds a harness's latest report is rewritten so that the
 * report no longer stands (see {@link RunBudget.observe}). The answer equals `latestRateLimits` over
 * the record, except for timing: a new report counts once its attempt has settled and been saved
 * (the runner observes the step on release, before a retry's backoff and after a completion save),
 * as a resumed run would see it, where a full scan also read an in-flight attempt's unsaved report.
 * A seed or rescan while an attempt runs still reads it, ranked by its start, and its settlement
 * replaces it.
 *
 * The cost total is not cached; `check` sums it only while `maxRunCostUsd` is set. It includes
 * integration usage that local steps report through `reportUsage`, which settles outside admission
 * and so has no release to fold it in; it depends on legacy fallbacks and on the order floats are
 * summed in; and `stop.observed` must equal the cost that inspect and run results report, plus
 * `stop.assumedCostUsd`.
 *
 * The step limit (`maxStepAgentAttempts`) is not checked here: `step-sessions.ts` decides it from the
 * step's own attempts, and {@link RunBudget.refuseStep} latches the refusal. It needs no admission
 * slot, because one step never runs twice at a time, so it does not make the run {@link enabled}.
 */
export class RunBudget {
  readonly #record: RunRecord;
  readonly #policy: RunBudgetPolicy;
  readonly #clock: WorkflowClock;
  readonly #queued = new AbortController();
  readonly #idle = new Set<() => void>();
  #attempts: number;
  #active = 0;
  #error: RunBudgetExceededError | undefined;
  #wakeAt: number | null = null;
  // Only with the window gate set; undefined until the first window check and after invalidation.
  #rateLimits: RateLimitTracker | undefined;

  /** `clock` decides which recorded rate-limit windows have expired. */
  public constructor(
    record: RunRecord,
    policy: RunBudgetPolicy,
    clock: WorkflowClock = systemClock,
  ) {
    this.#record = record;
    this.#policy = policy;
    this.#clock = clock;
    this.#attempts = summarizeUsage(record).attempts;
  }
  public get enabled(): boolean {
    return (
      this.#policy.maxRunCostUsd !== null ||
      this.#policy.maxRunAgentAttempts !== null ||
      (this.#policy.maxWindowUtilization ?? null) !== null
    );
  }
  /**
   * Epoch milliseconds at which the latched `maxWindowUtilization` stop's window resets, or null
   * when nothing latched, another cap latched, or the reset is unknown.
   */
  public get wakeAt(): number | null {
    return this.#wakeAt;
  }
  public get signal(): AbortSignal {
    return this.#queued.signal;
  }
  public get error(): RunBudgetExceededError | undefined {
    return this.#error;
  }

  /** Latch a refusal when a cap is reached; `harness` selects the rate-limit report to read. */
  public check(stepId: string, harness: string): RunBudgetExceededError | undefined {
    if (this.#error) return this.#error;
    for (const metric of ['maxRunAgentAttempts', 'maxRunCostUsd'] as const) {
      const limit = this.#policy[metric];
      if (limit === null) continue;
      // An unreported cost is not free: it counts as the session's own cap (#23).
      const assumed = metric === 'maxRunCostUsd' ? unreportedCostCeiling(this.#record) : 0;
      const observed =
        metric === 'maxRunAgentAttempts' ? this.#attempts : this.#reportedCost() + assumed;
      if (observed < limit) continue;
      return this.#latch({
        stepId,
        metric,
        limit,
        observed,
        at: new Date().toISOString(),
        ...(assumed > 0 ? { assumedCostUsd: assumed } : {}),
      });
    }
    if (this.#windowLimit === null) return undefined;
    // Per harness: a Codex admission is never refused by Claude's windows.
    this.#rateLimits ??= this.#seedRateLimits();
    const stop = this.#windowStop(this.#rateLimits.get(harness));
    return stop && this.closeWindow(stepId, harness, stop);
  }

  get #windowLimit(): number | null {
    return this.#policy.maxWindowUtilization ?? null;
  }

  #windowStop(report: Parameters<typeof windowStop>[0]): WindowStop | undefined {
    return this.#windowLimit === null
      ? undefined
      : windowStop(report, this.#windowLimit, clockNow(this.#clock), MAX_EPOCH_MS);
  }

  /**
   * The window that a report says is spent, when the gate is set and the window's reset is known, so
   * that the run can wait for it instead of failing with the attempt that hit it.
   */
  public spentWindow(report: Parameters<typeof windowStop>[0]): WindowStop | undefined {
    const stop = this.#windowStop(report);
    return stop?.wakeAt == null ? undefined : stop;
  }

  /** Latch a window stop for `harness`; the run suspends when `stop` has a wake. */
  public closeWindow(stepId: string, harness: string, stop: WindowStop): RunBudgetExceededError {
    if (this.#error) return this.#error;
    this.#wakeAt = stop.wakeAt;
    return this.#latch({
      stepId,
      metric: 'maxWindowUtilization',
      limit: this.#windowLimit ?? 1,
      observed: stop.observed,
      at: new Date().toISOString(),
      harness,
      window: stop.window,
      resetsAt: stop.resetsAt,
    });
  }

  /**
   * Latch the refusal of a step that may start no further session. `caught` says that the workflow
   * went on after the step's last failure, so that every resume would pay for the call again.
   */
  public refuseStep(
    stepId: string,
    refusal: StepSessionRefusal,
    caught: boolean,
  ): RunBudgetExceededError {
    if (this.#error) return this.#error;
    const { change, errorKind, newCount } = refusalAdvice(this.#record, stepId, refusal);
    return this.#latch(
      {
        stepId,
        metric: 'maxStepAgentAttempts',
        limit: refusal.limit,
        observed: refusal.sessions.count,
        at: new Date().toISOString(),
        nextLimit: refusal.nextLimit,
        ...(errorKind === null ? {} : { errorKind }),
      },
      `${describeStepSessions(stepId, refusal)} ${change}, ${newCount ? 'or' : 'then'} pass ${budgetFlags.maxStepAgentAttempts} ${String(refusal.nextLimit)}.${
        caught
          ? ` If the workflow handles this failure itself, onError: 'return' saves it, so that a resume does not repeat the call.`
          : ''
      }`,
    );
  }

  #reportedCost(): number {
    return summarizeSpend(this.#record).costUsd ?? 0;
  }

  #seedRateLimits(): RateLimitTracker {
    const tracker = new RateLimitTracker();
    for (const [stepId, step] of Object.entries(this.#record.steps))
      tracker.observeStep(stepId, step);
    return tracker;
  }

  /**
   * Fold `stepId`'s attempts, as the record holds them now, into the window gate's projection.
   * The runner calls it after an admitted attempt settles (through `enter`'s release, before a
   * retry's backoff, and after a success's completion save, ahead of any transcript discard that
   * delays the release) and after it rewrites a recorded step's kind, harness or request (redefinition
   * and legacy migration). When a report the step held no longer stands, the projection is dropped
   * and the next window check rescans the record once. A no-op until the first window check.
   */
  public observe(stepId: string): void {
    const tracker = this.#rateLimits;
    if (!tracker) return;
    const steps = this.#record.steps;
    if (!tracker.observeStep(stepId, Object.hasOwn(steps, stepId) ? steps[stepId] : undefined))
      this.#rateLimits = undefined;
  }

  #latch(stop: RunBudgetStop, explanation?: string): RunBudgetExceededError {
    this.#record.budgetStop = stop;
    this.#error = new RunBudgetExceededError(this.#record.id, stop, this.#wakeAt, explanation);
    // Only queued limiter requests listen to this signal. Active invocations keep their scope signal.
    this.#queued.abort(this.#error);
    return this.#error;
  }

  /** Reserve an admitted attempt of `stepId`; the release observes the settled step. */
  public enter(stepId: string): () => void {
    this.#attempts++;
    this.#active++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#active--;
      if (this.#active === 0) {
        for (const resolve of this.#idle) resolve();
        this.#idle.clear();
      }
      this.observe(stepId);
    };
  }

  public async refuse(): Promise<never> {
    if (!this.#error) throw new Error('Budget refusal requires a latched limit.');
    if (this.#active > 0)
      await new Promise<void>((resolve) => {
        this.#idle.add(resolve);
      });
    throw this.#error;
  }
}
