import { isAuthorsFailure } from './attempt-failure.js';

/** One run of a `ctx.step` callback under its time limit (`StepDefinition.timeoutMs`). @internal */
export interface CallbackLimit {
  /** What the callback and its commands follow: the attempt's signal, and the limit. */
  readonly signal: AbortSignal;
  /**
   * Run the callback until it ends by itself, and then fail with kind `timeout` if the limit had
   * passed. Only a failure over the configuration or a prompt stands, because a saved or repeated
   * timeout would hide it. The callback is never abandoned: it could still work while a retry or
   * another run starts.
   */
  readonly run: <T>(callback: () => T | Promise<T>) => Promise<T>;
}

/** Bound one run of step `id`'s callback; without `timeoutMs` only `signal` can stop it. @internal */
export function callbackLimit(
  id: string,
  signal: AbortSignal,
  timeoutMs: number | undefined,
): CallbackLimit {
  if (timeoutMs === undefined) return { signal, run: async (callback) => callback() };
  const limit = new AbortController();
  return {
    signal: AbortSignal.any([signal, limit.signal]),
    run: async (callback) => {
      const started = performance.now();
      const expire = (): void => {
        // An attempt that is being cancelled stays cancelled.
        if (signal.aborted) return;
        limit.abort(
          Object.assign(new Error(`Step ${id} exceeded its ${String(timeoutMs)}ms time limit.`), {
            code: 'ETIMEDOUT',
          }),
        );
      };
      const timer = setTimeout(expire, timeoutMs);
      let stands = false;
      try {
        return await callback();
      } catch (error) {
        stands = isAuthorsFailure(error);
        throw error;
      } finally {
        clearTimeout(timer);
        // The timer cannot fire while the callback blocks the event loop.
        if (performance.now() - started >= timeoutMs) expire();
        // It replaces what the callback returned or threw, which may only reflect the abort.
        if (!stands) limit.signal.throwIfAborted();
      }
    },
  };
}
