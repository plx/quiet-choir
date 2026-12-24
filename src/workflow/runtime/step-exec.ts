import { z } from 'zod';
import { CheckpointError } from './checkpoint.js';
import { ConfigurationError } from './configuration-error.js';
import { executeCommand, liveIsolationMessage, prepareExec, processRequest } from './exec.js';
import { commandStarted } from './exec-error.js';
import { execResultSchema, stepExecOptionsSchema } from './exec-schema.js';
import { InnerCommandRecorder, type InnerCommands } from './inner-commands.js';
import type {
  Command,
  ExecSummary,
  ProcessRunner,
  StepExecFunction,
  StepExecOptions,
} from './exec-model.js';
import type { HarnessInvocation } from './model.js';
import { schemaJson } from './schema.js';
import { errorKind, execStepError } from './step-error.js';

// The defaults of the durable `ctx.exec` effect; RunOptions.policy rules never apply here.
const defaultTimeoutMs = 300_000;
const defaultMaxOutputBytes = 1_048_576;

/** What a callback's `context.exec` is bound to. @internal */
export interface StepExecDependencies {
  /** The owning step or wait, for messages. */
  readonly owner: { readonly kind: 'step' | 'wait'; readonly id: string };
  /** The callback's actual cwd; a relative `cwd` option resolves against it. */
  readonly cwd: string;
  /** The parent attempt, used for a returned failure's `attempts`. */
  readonly attempt: number;
  /** The parent's signal; a child is stopped when it aborts or when the handle closes. */
  readonly signal: AbortSignal;
  /** Whether the step has a `worktree`, whose commands cannot be live. */
  readonly isolated: boolean;
  /** Ownership of the child under the parent's ID and attempt, cancelled by `signal`. */
  readonly invocation: (signal: AbortSignal) => HarnessInvocation;
  /** The runner for a call; `live` says that it was declared `live: true`. */
  readonly runner: (live: boolean) => ProcessRunner | undefined;
  /** Whether the callback or observation is still running. */
  readonly active: () => boolean;
  /** Report an `exec.json` schema, for rehearsal diagnostics. */
  readonly onSchema?: (schema: z.ZodType) => void;
}

/**
 * Build the non-durable `context.exec` of a step callback or poll observer. Every call writes no
 * checkpoint: it prepares the command like `ctx.exec`, marks the request `nested`, and runs it
 * under the parent's invocation. {@link StepExecHandle.close} refuses later calls, aborts calls
 * still running and waits for them to finish. Each command that reaches the process runner is
 * recorded for fixture export ({@link StepExecHandle.records}); a command with no runner records
 * nothing.
 * @internal
 */
export function createStepExec(dependencies: StepExecDependencies): StepExecHandle {
  const pending = new Set<Promise<unknown>>();
  const recorder = new InnerCommandRecorder(dependencies.attempt);
  let closed = false;
  // Created on the first call, so a callback that never runs a command costs no signal.
  let controller: AbortController | undefined;
  let combined: AbortSignal | undefined;
  const scope: CallScope = {
    active: () => !closed && dependencies.active(),
    signal: () => {
      controller ??= new AbortController();
      combined ??= AbortSignal.any([dependencies.signal, controller.signal]);
      return combined;
    },
    runner: (live, summary) => {
      const runner = dependencies.runner(live);
      return runner && recorded(runner, recorder, summary, live);
    },
  };
  const run = (command: Command, options: unknown, schema: z.ZodType | null): Promise<unknown> => {
    const call = execute(dependencies, scope, command, options, schema);
    pending.add(call);
    // A command the callback never awaited is terminated when the parent settles; its rejection is
    // expected, so it never surfaces as unhandled.
    void call.catch(() => undefined).finally(() => pending.delete(call));
    return call;
  };
  const exec = ((command: Command, options?: unknown) =>
    run(command, options, null)) as StepExecFunction;
  Object.defineProperty(exec, 'json', {
    value: (command: Command, options: unknown) => {
      const schema: unknown =
        options !== null && typeof options === 'object' && 'schema' in options
          ? options.schema
          : undefined;
      if (!(schema instanceof z.ZodType))
        return Promise.reject(
          new Error(`${label(dependencies)}: context.exec.json requires a Zod schema.`),
        );
      return run(command, options, schema);
    },
    enumerable: true,
  });
  return {
    exec,
    close: async (reason) => {
      closed = true;
      controller?.abort(reason);
      await Promise.allSettled([...pending]);
    },
    records: () => recorder.records(),
  };
}

/**
 * `runner` with each call recorded: the slot is reserved synchronously when the call arrives, so
 * the record's order is the order the runner (and exec fixture rules, which count calls) saw.
 */
function recorded(
  runner: ProcessRunner,
  recorder: InnerCommandRecorder,
  summary: ExecSummary,
  live: boolean,
): ProcessRunner {
  return {
    run: async (request, invocation) => {
      // Reserved before the first await, so in arrival order.
      const slot = recorder.reserve(summary, live);
      let value: unknown;
      try {
        value = await runner.run(request, invocation);
      } catch (error) {
        slot.rejected(
          errorKind(error),
          error instanceof Error ? error.message : String(error),
          commandStarted(error),
        );
        throw error;
      }
      // executeCommand applies the same parse and fails the call when it does not hold.
      const result = execResultSchema.safeParse(value);
      if (result.success) slot.resolved(result.data);
      else slot.rejected(errorKind(result.error), result.error.message);
      return value as z.infer<typeof execResultSchema>;
    },
  };
}

/** A bound `context.exec` and the drain of its calls. @internal */
export interface StepExecHandle {
  readonly exec: StepExecFunction;
  /** Refuse further calls, abort running ones with `reason`, and wait until all have settled. */
  readonly close: (reason: Error) => Promise<void>;
  /**
   * The commands that reached the process runner, for the parent's `innerCommands`; undefined
   * when none did. Read it after {@link StepExecHandle.close}, when every call has settled.
   */
  readonly records: () => InnerCommands | undefined;
}

interface CallScope {
  readonly active: () => boolean;
  readonly signal: () => AbortSignal;
  /** The call's runner, recording the call, or undefined when none is configured. */
  readonly runner: (live: boolean, summary: ExecSummary) => ProcessRunner | undefined;
}

function label({ owner }: StepExecDependencies): string {
  return `${owner.kind === 'step' ? 'Step' : 'Wait'} ${owner.id}`;
}

async function execute(
  dependencies: StepExecDependencies,
  scope: CallScope,
  command: Command,
  options: unknown,
  schema: z.ZodType | null,
): Promise<unknown> {
  if (!scope.active())
    throw new Error(
      `${label(dependencies)}: context.exec must be called while its ${dependencies.owner.kind === 'step' ? 'callback' : 'poll observation'} is active.`,
    );
  const signal = scope.signal();
  signal.throwIfAborted();
  const raw: unknown = options ?? {};
  const fields =
    schema !== null && raw !== null && typeof raw === 'object'
      ? Object.fromEntries(Object.entries(raw).filter(([key]) => key !== 'schema'))
      : raw;
  let parsed: StepExecOptions;
  try {
    parsed = stepExecOptionsSchema.parse(fields) as StepExecOptions;
  } catch (cause) {
    throw new Error(
      `${label(dependencies)}: invalid context.exec options: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    );
  }
  const { live = false, onError, ...settings } = parsed;
  if (live && dependencies.isolated)
    throw new Error(`${label(dependencies)}: ${liveIsolationMessage}`);
  const prepared = await prepareExec(command, settings, dependencies.cwd, schema !== null);
  const outputSchema = schema ?? execResultSchema;
  if (schema !== null) dependencies.onSchema?.(schema);
  const request = processRequest(
    prepared,
    {
      cwd: prepared.summary.cwd,
      timeoutMs: prepared.settings.timeoutMs ?? defaultTimeoutMs,
      maxOutputBytes: prepared.settings.maxOutputBytes ?? defaultMaxOutputBytes,
    },
    schema === null ? null : schemaJson(outputSchema),
    { nested: true, live },
  );
  // The parent may have settled while the command was prepared: never start it then.
  signal.throwIfAborted();
  try {
    const value = await executeCommand(
      scope.runner(live, prepared.summary),
      request,
      dependencies.invocation(signal),
      prepared.summary.okExitCodes,
      schema,
    );
    return onError === 'return' ? { ok: true, value } : value;
  } catch (error) {
    if (onError !== 'return' || !settles(error, signal)) throw error;
    return { ok: false, error: execStepError(error, dependencies.attempt) };
  }
}

/** Whether `onError: 'return'` may turn a failure into a value: never cancellation or setup errors. */
function settles(error: unknown, signal: AbortSignal): boolean {
  return !(
    signal.aborted ||
    error instanceof ConfigurationError ||
    error instanceof CheckpointError ||
    errorKind(error) === 'cancelled'
  );
}
