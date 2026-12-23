/**
 * JavaScript for a child process that hangs until it is stopped, for ten minutes at most.
 *
 * quiet-choir starts commands, harness CLIs and detached runners in process groups of their own. A
 * test worker or a CLI smoke that is killed cannot clean up, and its children then outlive it, so
 * every script that hangs on purpose ends itself in the end. The cap is far above any test timeout
 * and equals the default time limit of a CLI smoke, which starts before its children do.
 */
export const cappedHang = 'setTimeout(() => process.exit(1), 600_000);';

/**
 * JavaScript that ends a process after the same ten minutes but does not keep it alive until then.
 * For a script or a workflow file that polls for something only the test provides, such as a file.
 */
export const lifetimeCap = 'setTimeout(() => process.exit(1), 600_000).unref();';

/**
 * The same cap for a shell command that leads a process group, as a prefix: it ends the group. The
 * test must stop the group when it is done, because the pending `sleep` belongs to it.
 */
export const groupCap = '(sleep 600; kill 0) >/dev/null 2>&1 &\n';
