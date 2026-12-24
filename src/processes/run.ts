import { OutputCapture } from './capture.js';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { addAbortListener } from 'node:events';
import { groupMembersExited, groupState, processIdentity, signalProcess } from './identity.js';
import { outputLimitError } from './output-limit.js';
import type { CapturedOutput } from '../workflow/runtime/exec-model.js';
import type { HarnessInvocation, HarnessProcess } from '../workflow/runtime/model.js';

/**
 * Resource limits and command details for a single headless invocation, whose streams are text. A
 * {@link CommandProcessRequest} may also keep the ends of a longer stream.
 */
export interface ProcessRequest {
  /** Incremental protocol capture, with backpressure and no buffered stdout. */
  readonly stream?: {
    /** Combined stdout/stderr safety limit, independent of retained parser data. */
    readonly maxBytes: number;
    /** Consume a stdout chunk before reading another from that stream. */
    readonly stdout: (chunk: Uint8Array) => void | Promise<void>;
    /** Consume a stderr chunk; the result also retains its final 64 KiB. */
    readonly stderr: (chunk: Uint8Array) => void | Promise<void>;
  };
  /** Executable path or command on PATH. */
  readonly binary: string;
  /** Overlay on the inherited process environment. */
  readonly env?: Readonly<Record<string, string>>;
  /** False supplies only the explicit overlay, without the parent environment. */
  readonly inheritEnv?: boolean;
  /**
   * What `maxOutputBytes` caps. `combined-error`, the default for native protocols, stops the
   * process when both streams together pass it; the error's `processResult` then keeps the end of a
   * stream longer than the cap. `error` caps each stream on its own and stops the process too; its
   * `processResult` keeps both ends of such a stream, as an `OutputExcerpt`.
   */
  readonly capture?: 'combined-error' | 'error';
  /** Arguments passed directly to the executable without a shell. */
  readonly args: readonly string[];
  /** Working directory for the executable. */
  readonly cwd: string;
  /**
   * Prompt sent to stdin only after durable process registration; an empty input closes stdin
   * without a write, still after registration. A child that closes stdin or exits before reading
   * it (`EPIPE`, `ENOTCONN`) does not fail the call: its exit status decides the outcome.
   */
  readonly input: string;
  /** Leader wall-clock deadline in milliseconds. */
  readonly timeoutMs: number;
  /**
   * Optional idle deadline in milliseconds. It is armed once the input has been fully flushed to
   * the child's stdin, or stdin has closed (after durable registration), and re-armed by every
   * stdout/stderr chunk, so neither input-write nor stream-consumer backpressure counts as
   * idleness. On expiry the group is terminated like the wall deadline, with code
   * `QUIET_CHOIR_IDLE_TIMEOUT`.
   */
  readonly idleTimeoutMs?: number;
  /** Combined stdout/stderr size limit in bytes. */
  readonly maxOutputBytes: number;
  /** Grace period between SIGTERM and SIGKILL. */
  readonly killGraceMs: number;
  /** Maximum pipe drain after leader exit; defaults to 2000ms. */
  readonly drainMs?: number;
  /** Force settlement this long after SIGKILL; defaults to 500ms. */
  readonly backstopMs?: number;
  /** Signal for cancelling the invocation. */
  readonly signal: AbortSignal;
  /** Runtime ownership port; standalone diagnostics may omit durable tracking. */
  readonly trackProcess?: HarnessInvocation['trackProcess'];
}

/** A process whose streams are capped each on its own, as those of a `ctx.exec` command are. */
export interface CommandProcessRequest extends Omit<ProcessRequest, 'capture' | 'stream'> {
  /**
   * What to do with a stream longer than `maxOutputBytes`. `error` stops the process, as in a
   * {@link ProcessRequest}. The others let it finish, and the stream is an `OutputExcerpt` in the
   * result: `truncate` keeps both of its ends, `head` only the start and `tail` only the end.
   */
  readonly capture: 'truncate' | 'head' | 'tail' | 'error';
}

/**
 * Captured output and termination status for a bounded process. The streams of a
 * {@link ProcessRequest} are text; in streaming mode stdout is empty and stderr keeps its end. A
 * stream of a {@link CommandProcessRequest} is an `OutputExcerpt` when it was longer than its cap.
 */
export interface ProcessResult<TOutput extends CapturedOutput = string> {
  /** Leader exit code, or null when terminated by signal. */
  readonly code: number | null;
  /** Observed terminating signal, or null for an ordinary exit. */
  readonly signal: NodeJS.Signals | null;
  /** Bounded standard output; streaming mode sends bytes to callbacks instead. */
  readonly stdout: TOutput;
  /** Bounded standard error, including the retained tail in streaming mode. */
  readonly stderr: TOutput;
  /** Cleanup or inherited-pipe diagnostics that do not discard a valid result. */
  readonly warnings: readonly string[];
  /** Whether capture or pipe draining omitted bytes. */
  readonly truncated: boolean;
  /** Elapsed monotonic wall time for the owned invocation. */
  readonly durationMs: number;
}

/** The failure of a process that never started; `phase` marks it, whatever its errno code. */
function launchError(binary: string, cause: unknown): Error {
  const code = cause instanceof Error && 'code' in cause ? cause.code : undefined;
  return Object.assign(
    new Error(
      code === 'ENOENT'
        ? `Cannot start ${binary}. Check the executable, PATH, and the working directory.`
        : `Cannot start ${binary}: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    ),
    { code, phase: 'spawn' },
  );
}

/** Settle independently of inherited pipes, reaping the owned group on every exit path. */
export function runProcess(request: ProcessRequest): Promise<ProcessResult>;
/** Run a command, and keep the ends of a stream longer than its cap apart. */
export function runProcess(request: CommandProcessRequest): Promise<ProcessResult<CapturedOutput>>;
export function runProcess(
  request: ProcessRequest | (CommandProcessRequest & { readonly stream?: undefined }),
): Promise<ProcessResult<CapturedOutput>> {
  request.signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const started = performance.now();
    const startedAt = new Date().toISOString();
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(request.binary, [...request.args], {
        cwd: request.cwd,
        env: { ...(request.inheritEnv === false ? {} : process.env), ...request.env },
        detached: process.platform !== 'win32',
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      // Node throws some launch errors, such as E2BIG and ENOTDIR, instead of emitting 'error'.
      reject(launchError(request.binary, error));
      return;
    }
    // A protocol's streams are text, so one that passes its cap keeps only its end.
    const perStream =
      !request.stream && request.capture !== undefined && request.capture !== 'combined-error';
    const keep = !perStream
      ? 'tail'
      : request.capture === 'head' || request.capture === 'tail'
        ? request.capture
        : 'both';
    const stdout = new OutputCapture(request.stream ? 0 : request.maxOutputBytes, keep);
    const stderr = new OutputCapture(request.stream ? 65_536 : request.maxOutputBytes, keep);
    const captured = (capture: OutputCapture): CapturedOutput => {
      const output = capture.output();
      return perStream || typeof output === 'string' ? output : output.tail;
    };
    const deliveries = new Set<Promise<void>>();
    const pipeDeliveries = new Map<typeof child.stdout, Promise<void>>();
    const warnings: string[] = [];
    let bytes = 0;
    let failure: Error | undefined;
    let settled = false;
    let exited = false;
    let pipesEnded = 0;
    let pipesTruncated = false;
    let reaped = child.pid === undefined;
    let code: number | null = null;
    let signal: NodeJS.Signals | null = null;
    let escalation: NodeJS.Timeout | undefined;
    let backstop: NodeJS.Timeout | undefined;
    let drain: NodeJS.Timeout | undefined;
    let delivery: NodeJS.Timeout | undefined;
    let poll: NodeJS.Timeout | undefined;
    let idle: NodeJS.Timeout | undefined;
    let idleArmed = false;
    let cleaning = false;
    const descriptor: HarnessProcess | undefined =
      child.pid === undefined
        ? undefined
        : {
            pid: child.pid,
            pgid: process.platform === 'win32' ? null : child.pid,
            binary: request.binary,
            cwd: request.cwd,
            startedAt,
            osStartTime: processIdentity(child.pid)?.start ?? null,
          };
    let registration: ReturnType<HarnessInvocation['trackProcess']> | undefined;
    const warn = (message: string): void => {
      if (!warnings.includes(message)) warnings.push(message);
    };
    const kill = (sent: NodeJS.Signals): void => {
      if (!descriptor || reaped) return;
      try {
        const current = processIdentity(descriptor.pid);
        if (descriptor.osStartTime && current?.start && current.start !== descriptor.osStartTime) {
          reaped = true;
          return;
        }
        signalProcess(descriptor, sent);
      } catch (error) {
        // macOS refuses to signal a group that holds only zombies, such as a leader Node has not yet
        // waited for. That group has already exited; the exit handler and the refresh poll still
        // confirm reaping before the ownership record is released.
        if (
          (error as NodeJS.ErrnoException | undefined)?.code === 'EPERM' &&
          groupMembersExited(descriptor)
        )
          return;
        warn(
          `Could not send ${sent} to ${request.binary}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    };
    const refresh = (): void => {
      // Once observed gone, this numeric group ID is no longer ours, even if reused while pipes drain.
      if (!reaped) reaped = !descriptor || groupState(descriptor) === 'dead';
    };
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      clearTimeout(idle);
      clearTimeout(escalation);
      clearTimeout(backstop);
      clearTimeout(drain);
      clearTimeout(delivery);
      clearInterval(poll);
      subscription[Symbol.dispose]();
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      child.unref();
      void (async () => {
        // Backpressure bounds queued chunks, including Node's exit-time pipe flush.
        // Durable session/transcript callbacks finish before ownership is released; a consumer
        // that never settles leaves that unconfirmed, so the ownership record is kept.
        const backstopMs = request.backstopMs ?? 500;
        let timer: NodeJS.Timeout | undefined;
        const delivered = await Promise.race([
          Promise.all(deliveries).then(() => true),
          new Promise<false>((resolve) => {
            timer = setTimeout(resolve, backstopMs, false);
          }),
        ]);
        clearTimeout(timer);
        if (!delivered) {
          failure ??= Object.assign(
            new Error(`${request.binary} output consumer did not settle after the process ended.`),
            { code: 'QUIET_CHOIR_CONSUMER_STALLED' },
          );
          warn(`Output consumer did not settle within ${String(backstopMs)}ms of process cleanup.`);
        }
        try {
          const lease = await registration?.catch((error: unknown) => {
            failure ??= error instanceof Error ? error : new Error(String(error));
            return undefined;
          });
          if (lease && reaped && delivered) await lease.release();
          else if (lease)
            warn(
              'Process cleanup could not be confirmed; its ownership record was retained for inspect and recovery.',
            );
        } catch (error) {
          if (!failure)
            warn(
              `Process record cleanup: ${error instanceof Error ? error.message : String(error)}`,
            );
        }
        const result: ProcessResult<CapturedOutput> = {
          code,
          signal,
          stdout: captured(stdout),
          stderr: captured(stderr),
          warnings,
          truncated: (!request.stream && (stdout.truncated || stderr.truncated)) || pipesTruncated,
          durationMs: Math.max(0, Math.round(performance.now() - started)),
        };
        if (failure) {
          Object.assign(failure, { processResult: result });
          if (warnings.length) {
            Object.assign(failure, { processWarnings: warnings });
            failure.message += ` Cleanup: ${warnings.join(' ')}`;
          }
          reject(failure);
        } else resolve(result);
      })();
    };
    const maybeFinish = (): void => {
      if (settled || !exited || !reaped || pipesEnded !== 2) return;
      if (deliveries.size === 0) finish();
      // Settled consumers call back here; a stalled one is bounded by this deadline and finish().
      else delivery ??= setTimeout(finish, request.drainMs ?? 2000);
    };
    /**
     * A timer callback that judges the pipes only after pending I/O has been read. After the event
     * loop stalls, Node runs expired timers before it polls, so EOF and exit can be waiting unread.
     * The number of polls is fixed, so a descendant that writes forever stays bounded; what the
     * kernel still holds once the writers are gone takes fewer.
     */
    const afterPending =
      (judge: () => void, polls = 4): (() => void) =>
      () => {
        if (settled) return;
        if (polls === 0) judge();
        else setImmediate(afterPending(judge, polls - 1));
      };
    const beginCleanup = (): void => {
      if (cleaning || settled) return;
      cleaning = true;
      refresh();
      if (!reaped) {
        if (!failure) warn('Reaping leftover process group after leader exit.');
        kill('SIGTERM');
      }
      poll = setInterval(() => {
        refresh();
        maybeFinish();
      }, 40);
      escalation = setTimeout(() => {
        refresh();
        if (!reaped) {
          kill('SIGKILL');
          warn('Process cleanup escalated to SIGKILL.');
        }
        // A reaped, exited leader without a failure is already bounded by the drain timer; a
        // backstop here would truncate a short grace's valid output before that drain ends.
        if (exited && reaped && !failure) return;
        backstop = setTimeout(
          afterPending(() => {
            refresh();
            if (pipesEnded !== 2) {
              pipesTruncated = true;
              warn('Closed inherited output pipes at the process cleanup backstop.');
            }
            if (!exited && !failure)
              failure = new Error('Process leader did not exit after SIGKILL.');
            finish();
          }),
          request.backstopMs ?? 500,
        );
      }, request.killGraceMs);
      maybeFinish();
    };
    const stop = (error: Error): void => {
      if (failure || settled) return;
      failure = error;
      beginCleanup();
    };
    const abort = (): void => {
      // A completed leader's valid result remains available while cleanup drains its pipes.
      if (exited) return;
      stop(
        Object.assign(
          new Error(`${request.binary} invocation cancelled.`, { cause: request.signal.reason }),
          { code: 'ABORT_ERR' },
        ),
      );
    };
    const deadline = setTimeout(() => {
      stop(
        Object.assign(
          new Error(`${request.binary} exceeded its ${String(request.timeoutMs)}ms deadline.`),
          { code: 'ETIMEDOUT' },
        ),
      );
    }, request.timeoutMs);
    const idleTimeoutMs = request.idleTimeoutMs;
    const armIdle = (): void => {
      if (idleTimeoutMs === undefined || !idleArmed || settled || failure || exited) return;
      clearTimeout(idle);
      idle = setTimeout(() => {
        if (settled || failure || exited) return;
        // A chunk still held by the consumer is quiet-choir's backpressure, not the child's
        // silence; its settlement re-arms the timer.
        if (pipeDeliveries.size > 0) {
          armIdle();
          return;
        }
        stop(
          Object.assign(
            new Error(
              `${request.binary} produced no output for ${String(idleTimeoutMs)}ms (idleTimeoutMs).`,
            ),
            { code: 'QUIET_CHOIR_IDLE_TIMEOUT' },
          ),
        );
      }, idleTimeoutMs);
    };
    const subscription = addAbortListener(request.signal, abort);
    const collect = (capture: OutputCapture, chunk: Buffer): void => {
      bytes += chunk.length;
      if (!request.stream || capture === stderr) capture.append(chunk);
      const exceeded = request.stream
        ? bytes > request.stream.maxBytes
        : !perStream
          ? bytes > request.maxOutputBytes
          : request.capture === 'error' && capture.truncated;
      if (exceeded)
        stop(
          outputLimitError(
            request.stream
              ? `${request.binary} exceeded maxStreamBytes (${String(request.stream.maxBytes)} bytes).`
              : `${request.binary} exceeded its ${String(request.maxOutputBytes)}-byte output limit.`,
          ),
        );
    };
    const deliver = (
      pipe: typeof child.stdout,
      consume: (chunk: Uint8Array) => void | Promise<void>,
      chunk: Buffer,
    ): void => {
      if (settled || failure) return;
      pipe.pause();
      const pending = (pipeDeliveries.get(pipe) ?? Promise.resolve())
        .then(() => {
          if (!failure) return consume(chunk);
        })
        .catch((error: unknown) => {
          failure ??= error instanceof Error ? error : new Error(String(error));
          if (!settled) beginCleanup();
        })
        .finally(() => {
          deliveries.delete(pending);
          if (pipeDeliveries.get(pipe) === pending) {
            pipeDeliveries.delete(pipe);
            if (!settled) pipe.resume();
          }
          armIdle();
          maybeFinish();
        });
      pipeDeliveries.set(pipe, pending);
      deliveries.add(pending);
    };
    child.stdout.on('data', (chunk: Buffer) => {
      armIdle();
      collect(stdout, chunk);
      if (request.stream) deliver(child.stdout, request.stream.stdout, chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      armIdle();
      collect(stderr, chunk);
      if (request.stream) deliver(child.stderr, request.stream.stderr, chunk);
    });
    for (const stream of [child.stdout, child.stderr]) {
      stream.once('end', () => {
        pipesEnded++;
        maybeFinish();
      });
      stream.on('error', (error: Error) => {
        stop(error);
      });
    }
    child.stdin.on('error', (error: NodeJS.ErrnoException) => {
      // EPIPE and ENOTCONN (macOS, for a socket whose peer is gone) mean the child closed its read
      // end or already exited, possibly before Node reports 'exit'; its exit status decides.
      if (
        error.code !== 'EPIPE' &&
        error.code !== 'ENOTCONN' &&
        error.code !== 'ERR_STREAM_DESTROYED'
      )
        stop(error);
    });
    child.once('error', (error) => {
      if (settled) return;
      failure = launchError(request.binary, error);
      if (!descriptor) finish();
      else beginCleanup();
    });
    child.once('exit', (exitCode, exitSignal) => {
      if (settled) return;
      exited = true;
      code = exitCode;
      signal = exitSignal;
      clearTimeout(deadline);
      clearTimeout(idle);
      drain = setTimeout(
        afterPending(() => {
          if (pipesEnded !== 2) {
            pipesTruncated = true;
            warn(
              'Closed inherited output pipes after the leader drain deadline; output may be truncated.',
            );
          }
          child.stdout.destroy();
          child.stderr.destroy();
          pipesEnded = 2;
          maybeFinish();
        }),
        request.drainMs ?? 2000,
      );
      beginCleanup();
      refresh();
      maybeFinish();
    });
    if (descriptor && request.trackProcess) {
      // Calling this before yielding also installs the runner's synchronous second-signal ownership.
      try {
        registration = request.trackProcess(descriptor);
      } catch (error) {
        registration = Promise.reject(error instanceof Error ? error : new Error(String(error)));
      }
    }
    void Promise.resolve(registration).then(
      () => {
        if (settled || failure) return;
        // A leader that has already exited has no reader left for the input. (Node also destroys
        // stdin when it reports 'exit'; this does not rely on that.)
        if (exited) {
          child.stdin.destroy();
          return;
        }
        // The child cannot produce protocol output before it has its input, and registration
        // (a checkpoint save) may be slow under load, so idleness is measured once stdin has been
        // fully flushed to the child ('finish') or closed. A large prompt the child reads slowly is
        // input backpressure, not idleness. A child that closes stdin early never emits 'finish'
        // (its EPIPE is swallowed above), so 'close' and 'error' also start the timer.
        const startIdle = (): void => {
          if (idleArmed) return;
          idleArmed = true;
          armIdle();
        };
        child.stdin.once('finish', startIdle);
        child.stdin.once('close', startIdle);
        child.stdin.once('error', startIdle);
        // An empty input closes stdin with no zero-length write; EOF still follows registration.
        if (request.input === '') child.stdin.end();
        else child.stdin.end(request.input);
      },
      (error: unknown) => {
        // Registration may itself abort the run synchronously. Preserve its infrastructure
        // failure instead of the cancellation notification that raced the rejected promise.
        failure = error instanceof Error ? error : new Error(String(error));
        beginCleanup();
      },
    );
    if (request.signal.aborted) abort();
  });
}
