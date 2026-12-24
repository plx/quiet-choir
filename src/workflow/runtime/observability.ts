import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { digest, jsonValue } from './json.js';
import { environmentSummary } from './agent-environment.js';
import { resolveIsolation } from './agent-isolation.js';
import type { JsonValue, HarnessRequestInput, ClaudeOptions, CodexOptions } from './model.js';
import type { AttemptPolicy } from './policy.js';
import type { RunRecord } from './store.js';
import type {
  ExecutionRecord,
  PhaseInfo,
  PhaseOptions,
  RequestSummary,
  RunEvent,
} from './observability-model.js';

/** Payload retention before the event-journal work; compact signature counts survive eviction. @internal */
export const MAX_RUN_EVENTS = 500;

/** Capture a stack/cause chain without retaining live Error objects. @internal */
export function errorStack(error: unknown): string | null {
  const seen = new Set<unknown>();
  const stacks: string[] = [];
  while (error instanceof Error && !seen.has(error) && seen.size < 32) {
    seen.add(error);
    if (error.stack) stacks.push(error.stack);
    error = error.cause;
  }
  return stacks.length ? stacks.join('\nCaused by: ').slice(0, 65_536) : null;
}

/** The allowed rules of a Claude request, unless they only repeat its tools. */
function allowedRules(request: HarnessRequestInput): Pick<RequestSummary, 'allowedTools'> {
  if (request.harness !== 'claude') return {};
  const { tools = [], allowedTools } = request.options as ClaudeOptions;
  return allowedTools === undefined || isDeepStrictEqual(allowedTools, tools)
    ? {}
    : { allowedTools: [...allowedTools] };
}

/**
 * Summarize the request after profile, policy, and harness defaults are resolved. `promptTemplate`
 * is the name of the Prompt the call passed as `prompt`, when it passed one (ADR 0064 section 5).
 * @internal
 */
export function requestSummary(
  request: HarnessRequestInput,
  execution: AttemptPolicy,
  promptTemplate?: string,
): RequestSummary {
  const options = request.options;
  return {
    isolation: resolveIsolation(options).isolation,
    ...(request.harness === 'codex'
      ? { instructions: (options as CodexOptions).instructions ?? 'native' }
      : {}),
    environment: environmentSummary(options.env),
    harness: request.harness,
    revision: request.revision ?? 1,
    model: execution.requestedModel,
    profile: execution.profile ?? null,
    limits: {
      timeoutMs: execution.policy.timeoutMs ?? null,
      idleTimeoutMs: execution.policy.idleTimeoutMs ?? null,
      maxTurns: request.harness === 'claude' ? (execution.policy.maxTurns ?? null) : null,
      maxBudgetUsd: request.harness === 'claude' ? (execution.policy.maxBudgetUsd ?? null) : null,
      sandbox:
        request.harness === 'codex' ? ((request.options as CodexOptions).sandbox ?? null) : null,
      killGraceMs: execution.policy.killGraceMs ?? null,
    },
    tools:
      request.harness === 'claude' && (request.options as ClaudeOptions).tools
        ? [...((request.options as ClaudeOptions).tools ?? [])]
        : null,
    ...allowedRules(request),
    ...(options.addDirs?.length ? { addDirs: [...options.addDirs] } : {}),
    cwd: request.cwd,
    structured: request.outputSchema !== null,
    promptSha256: createHash('sha256').update(options.prompt).digest('hex'),
    promptPreview: options.prompt.slice(0, 200),
    ...(promptTemplate === undefined ? {} : { promptTemplate }),
  };
}

interface PhaseFrame {
  phase: PhaseInfo | null;
}

/** Own asynchronous saves for synchronous observational APIs without making them durable effects. @internal */
export class RunObservations {
  public readonly execution: ExecutionRecord;
  readonly #record: RunRecord;
  readonly #save: () => Promise<void>;
  readonly #notify: (event: RunEvent, replayed: boolean) => void;
  readonly #storage = new AsyncLocalStorage<PhaseFrame>();
  readonly #root: PhaseFrame = { phase: null };
  readonly #active = new Set<PhaseFrame>();
  readonly #prior: Record<string, number>;
  readonly #counts: Record<string, number> = {};
  readonly #pending = new Set<Promise<void>>();
  readonly #frame: () => string | null;
  #scheduled: { readonly callbacks: (() => void)[] } | undefined;
  #error: Error | undefined;

  public constructor(
    record: RunRecord,
    save: () => Promise<void>,
    notify: (event: RunEvent, replayed: boolean) => void,
    frame: () => string | null = () => null,
  ) {
    this.#record = record;
    this.#save = save;
    this.#notify = notify;
    this.#frame = frame;
    this.#prior = { ...record.eventCounts };
    this.execution = {
      n: (record.executions?.at(-1)?.n ?? 0) + 1,
      pid: process.pid,
      startedAt: new Date().toISOString(),
      endedAt: null,
      outcome: 'running',
      error: null,
      errorStack: null,
    };
    (record.executions ??= []).push(this.execution);
    record.events ??= [];
    record.eventCounts ??= {};
    record.phase = null;
    record.errorStack = null;
  }

  public get phase(): PhaseInfo | null {
    return (this.#storage.getStore() ?? this.#root).phase;
  }

  public run<T>(body: () => T): T {
    return this.#storage.run(this.#root, body);
  }
  /** Keep a child's imperative phase updates out of the parent and concurrent sibling frames. */
  public async isolate<T>(body: () => Promise<T>): Promise<T> {
    const frame: PhaseFrame = { phase: this.phase };
    this.#active.add(frame);
    try {
      return await this.#storage.run(frame, body);
    } finally {
      this.#active.delete(frame);
      this.#updatePhase();
    }
  }

  public lifecycle(
    type: Extract<RunEvent['type'], `run.${string}`>,
    error: unknown = null,
  ): RunEvent {
    if (type !== 'run.started') {
      this.execution.endedAt = new Date().toISOString();
      this.execution.outcome =
        type === 'run.completed'
          ? 'completed'
          : type === 'run.cancelled'
            ? 'cancelled'
            : type === 'run.suspended'
              ? 'suspended'
              : 'failed';
      this.execution.error =
        type === 'run.completed' || type === 'run.suspended'
          ? null
          : error instanceof Error
            ? error.message
            : String(error);
      this.execution.errorStack = errorStack(error);
      this.#record.errorStack = this.execution.errorStack;
    }
    const rootCause = type === 'run.failed' ? this.#record.rootCause : undefined;
    const stepId = rootCause?.stepId ?? null;
    const event: RunEvent = {
      at: new Date().toISOString(),
      execution: this.execution.n,
      type,
      phase: this.phase?.title ?? null,
      total: this.phase?.total ?? null,
      message: this.execution.error,
      data: null,
      stepId,
      // A body failure names no effect and has no kind.
      ...(stepId === null ? {} : { errorKind: rootCause?.errorKind ?? null }),
    };
    this.#append(event);
    return event;
  }

  public setPhase(title: string, options?: PhaseOptions): void {
    const phase = this.checkPhase(title, options);
    (this.#storage.getStore() ?? this.#root).phase = phase;
    this.#updatePhase();
    this.#event('phase', title, null);
  }

  /** Validates a phase before any body launches, so only authoring errors are reported. */
  public checkPhase(title: string, options?: PhaseOptions): PhaseInfo {
    if (typeof title !== 'string' || !title.trim())
      throw new Error('Phase title must be nonempty.');
    const total = options?.total ?? null;
    if (total !== null && (!Number.isSafeInteger(total) || total < 0))
      throw new Error('Phase total must be a nonnegative safe integer.');
    return { title, total };
  }

  public async scoped<T>(phase: PhaseInfo, body: () => Promise<T>): Promise<T> {
    const frame: PhaseFrame = { phase };
    this.#active.add(frame);
    this.#updatePhase();
    try {
      return await this.#storage.run(frame, () => {
        this.#event('phase', phase.title, null);
        return body();
      });
    } finally {
      this.#active.delete(frame);
      this.#updatePhase();
      this.#schedule();
    }
  }

  public log(message: string, data: JsonValue | undefined): void {
    if (typeof message !== 'string') throw new Error('Log message must be a string.');
    this.#event('log', message, data === undefined ? null : jsonValue(data));
  }

  /**
   * Append a runtime-owned entry, such as `wait.tolerated`, stamped with this execution, and return
   * it. It schedules no save: the caller commits it with its own checkpoint and notifies after that
   * save. It never enters the `eventCounts` replay ledger, because it records a runtime
   * observation rather than a body call that replays.
   */
  public appendRuntime(event: Omit<RunEvent, 'execution'>): RunEvent {
    const entry: RunEvent = { ...event, execution: this.execution.n };
    this.#append(entry);
    return entry;
  }

  public async flush(): Promise<void> {
    while (this.#pending.size) await Promise.all(this.#pending);
    if (this.#error !== undefined) throw this.#error;
  }

  #updatePhase(): void {
    this.#record.phase = [...this.#active].at(-1)?.phase ?? this.#root.phase;
  }

  #event(type: 'phase' | 'log', message: string, data: JsonValue): void {
    const phase = this.phase;
    const frame = this.#frame();
    const key = digest({ type, message, data, phase, ...(frame === null ? {} : { frame }) });
    const n = (this.#counts[key] ?? 0) + 1;
    this.#counts[key] = n;
    const replayed = n <= (this.#prior[key] ?? 0);
    const event: RunEvent = {
      at: new Date().toISOString(),
      execution: this.execution.n,
      type,
      phase: phase?.title ?? null,
      total: phase?.total ?? null,
      message,
      data,
      stepId: null,
      ...(frame === null ? {} : { frame }),
    };
    if (!replayed) {
      (this.#record.eventCounts ??= {})[key] = n;
      this.#append(event);
    }
    this.#schedule(() => {
      this.#notify(event, replayed);
    });
  }

  #append(event: RunEvent): void {
    const events = (this.#record.events ??= []);
    events.push(event);
    if (events.length > MAX_RUN_EVENTS) events.splice(0, events.length - MAX_RUN_EVENTS);
  }

  #schedule(after?: () => void): void {
    if (this.#scheduled) {
      if (after) this.#scheduled.callbacks.push(after);
      return;
    }
    const batch = { callbacks: after ? [after] : [] };
    this.#scheduled = batch;
    // Synchronous bursts share one snapshot; every notification still follows a committed save.
    const pending = Promise.resolve()
      .then(() => {
        this.#scheduled = undefined;
        return this.#save();
      })
      .then(
        () => {
          for (const callback of batch.callbacks) {
            try {
              callback();
            } catch {
              /* Observers cannot invalidate persisted observations. */
            }
          }
        },
        (error: unknown) => {
          this.#error ??=
            error instanceof Error ? error : new Error(String(error), { cause: error });
        },
      );
    this.#pending.add(pending);
    void pending.then(() => {
      this.#pending.delete(pending);
    });
  }
}
