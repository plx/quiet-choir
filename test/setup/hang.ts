/**
 * JavaScript for a child process that hangs until it is stopped, for ten minutes at most.
 *
 * quiet-choir starts commands and harness CLIs in process groups of their own. A test worker or a
 * CLI smoke that is killed cannot clean up, and its children then outlive it, so every script that
 * hangs on purpose ends itself in the end. The cap is far above any test timeout and equals the
 * default time limit of a CLI smoke, which starts before its children do.
 */
export const cappedHang = 'setTimeout(() => process.exit(1), 600_000);';
