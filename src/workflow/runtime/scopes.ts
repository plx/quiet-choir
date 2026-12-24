import { AsyncLocalStorage } from 'node:async_hooks';
import type { ErrorKind, ErrorKindFilter } from './model.js';
import { namesErrorKind } from './step-error.js';

/**
 * The two signals of a scope. A cancellation or an interruption aborts both. A drain
 * (`RunOptions.drainSignal`) aborts only `signal`. @internal
 */
export interface ScopeSignals {
  /** Aborted when nothing new may start, which also stops local callbacks without a time limit. */
  readonly signal: AbortSignal;
  /** Aborted when all running work must stop. */
  readonly running: AbortSignal;
}

/** The signals of a scope, and whether work of it was left out. @internal */
export interface ScopeState extends ScopeSignals {
  /** Whether an operation of this scope was refused or stopped when the run was. */
  readonly unfinished: boolean;
}

/**
 * Whether what a scope returned must not be kept: the scope was cancelled, or a drain left some of
 * its work out. When everything the scope started was let finish, a drain changes nothing. @internal
 */
export function isStopped(scope: ScopeState): boolean {
  return scope.running.aborted || (scope.signal.aborted && scope.unfinished);
}

/** Ownership of effects launched by a mapper, including its nested scopes. @internal */
export interface MapperScope extends ScopeSignals {
  readonly settled: boolean;
  /** The kinds that a settled scope throws instead of saving. */
  readonly throwOn: readonly ErrorKindFilter[] | undefined;
  /** The ID prefix of the map item that this scope runs, such as `review/a/`; null for any other. */
  readonly item: string | null;
  readonly parents: readonly MapperScope[];
  readonly steps: Set<string>;
  readonly maps: Set<string>;
  readonly children: Set<string>;
  /** Whether an operation of this scope was refused or stopped when the run was. */
  unfinished: boolean;
  /**
   * The refusal of an operation that this scope asked for after the workflow body had ended, if
   * any. What the scope returned must then not be saved, also when nothing stopped the run.
   */
  refusal: Error | undefined;
}

/** Capture cancellation and mapper ownership at operation launch. @internal */
export class ExecutionScopes {
  private readonly storage = new AsyncLocalStorage<MapperScope>();
  /** The scope of the whole run, around every mapper scope. */
  public readonly root: ScopeSignals & { unfinished: boolean };
  public constructor(signals: ScopeSignals) {
    this.root = { ...signals, unfinished: false };
  }
  public get signal(): AbortSignal {
    return this.storage.getStore()?.signal ?? this.root.signal;
  }
  public get running(): AbortSignal {
    return this.storage.getStore()?.running ?? this.root.running;
  }
  public get owners(): readonly MapperScope[] {
    const current = this.storage.getStore();
    return current === undefined ? [] : [...current.parents, current];
  }
  /**
   * The ID prefixes of the map items that the current call runs in, outermost first. The names of a
   * bound view come from where it was made; this comes from where it is called.
   */
  public get items(): string[] {
    return this.owners.flatMap(({ item }) => (item === null ? [] : [item]));
  }
  public create(
    { signal, running }: ScopeSignals,
    {
      settled = false,
      throwOn,
      item = null,
    }: Partial<Pick<MapperScope, 'settled' | 'throwOn' | 'item'>> = {},
  ): MapperScope {
    return {
      signal,
      running,
      settled,
      throwOn,
      item,
      parents: this.owners,
      steps: new Set(),
      maps: new Set(),
      children: new Set(),
      unfinished: false,
      refusal: undefined,
    };
  }
  /**
   * Record that an operation of the current scope, and so of every scope around it, was refused or
   * stopped. The body may have caught that, so its return value alone does not show it. `refusal` is
   * given when the operation came after the body had ended, and not because the run was stopped.
   */
  public markUnfinished(refusal?: Error): void {
    this.root.unfinished = true;
    for (const owner of this.owners) {
      owner.unfinished = true;
      owner.refusal ??= refusal;
    }
  }
  /** Throw the abort reason of the run when the run {@link isStopped}. */
  public throwIfStopped(): void {
    if (isStopped(this.root)) this.root.signal.throwIfAborted();
  }
  public get requiresDeclaredChildren(): boolean {
    return this.owners.some((owner) => owner.settled);
  }
  /**
   * Whether a failure of this kind that nothing catches is saved for good, so that a resume does not
   * repeat the call: by the call itself, or by a settled map or child around it.
   */
  public saves(
    kind: ErrorKind,
    call: Pick<MapperScope, 'settled'> & Partial<Pick<MapperScope, 'throwOn'>>,
  ): boolean {
    return [...this.owners, call].some(
      ({ settled, throwOn }) => settled && !namesErrorKind(throwOn, kind),
    );
  }
  public run<T>(scope: MapperScope, action: () => T): T {
    return this.storage.run(scope, action);
  }
  public step(id: string): void {
    for (const owner of this.owners) owner.steps.add(id);
  }
  public map(id: string): void {
    for (const owner of this.owners) owner.maps.add(id);
  }
  public child(id: string): void {
    for (const owner of this.owners) owner.children.add(id);
  }
}

/** The signal of one attempt, which work with a time limit keeps out of a drain. @internal */
export interface AttemptSignal {
  readonly signal: AbortSignal;
  /**
   * From here on only `running` stops the attempt. Call it right before the agent, the command or a
   * callback with a time limit starts; it throws when the attempt was already stopped.
   */
  readonly keepRunning: () => void;
  /** Stop following the scope once the attempt has settled. */
  readonly dispose: () => void;
}

/** Follow both signals of a scope until the attempt's own work starts. @internal */
export function attemptSignal({ signal, running }: ScopeSignals): AttemptSignal {
  if (signal === running)
    return {
      signal,
      keepRunning: () => {
        signal.throwIfAborted();
      },
      dispose: () => undefined,
    };
  const controller = new AbortController();
  const stop = (): void => {
    controller.abort(signal.reason);
  };
  const dispose = (): void => {
    signal.removeEventListener('abort', stop);
  };
  if (signal.aborted) stop();
  else signal.addEventListener('abort', stop, { once: true });
  return {
    signal: AbortSignal.any([running, controller.signal]),
    keepRunning: () => {
      signal.throwIfAborted();
      dispose();
    },
    dispose,
  };
}
