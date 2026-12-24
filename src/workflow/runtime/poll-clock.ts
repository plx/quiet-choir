/**
 * Registry key under which a rehearsal tells a built-in helper's poll observer how far the check's
 * virtual clock is ahead of the real one, in milliseconds. Built-in helpers only; it is not part of
 * the public API. The checks of a rehearsed poll run back to back, so an observer that measures a
 * window with the wall clock, such as `waitChecks`' `graceMs`, adds this offset to see the window
 * pass. It is an offset, not a time, so a custom workflow clock never mixes with the wall clock. A
 * live check carries no value. A registry symbol keeps it working when the workflow's quiet-choir
 * import and the CLI's runtime are different module instances. @internal
 */
export const pollClockKey: unique symbol = Symbol.for('quiet-choir.poll-clock');

/** A poll context carrying a {@link pollClockKey} value; intersect it with the context. @internal */
export interface InternalPollClock {
  readonly [pollClockKey]?: number;
}
