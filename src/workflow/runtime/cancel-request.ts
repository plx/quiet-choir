import { readFileSync } from 'node:fs';
import { rm, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { runCancelRequestPath, runLockPath } from './paths.js';
import { atomicStorageWrite } from './storage-io.js';
import type { RunRecord } from './store.js';

/**
 * A `workflow cancel` request, bound to the lock token of the one execution it targets. Every lock
 * acquisition draws a fresh token, so a request left over from an earlier execution never matches a
 * later one, in the same process or another (ADR 0039). A request still bound to the token of an
 * owner that was force-killed before it saved is honoured by tick's stale recovery, which ends the
 * run as cancelled when it retires exactly that owner's lock (ADR 0058). Retiring the lock uses the
 * token up, so tick first marks the request as accepted, and a later tick can finish what a failed
 * save or a crash left undone. See {@link cancelRequestApplies}.
 */
const cancelRequestSchema = z.object({
  version: z.literal(1),
  /** Identifies this request, so its writer removes only its own file. */
  requestId: z.string().min(1),
  /** The targeted owner's lock token, read from its `owner.json`. */
  token: z.string().min(1),
  pid: z.number().int().positive(),
  host: z.string(),
  osStartTime: z.string(),
  requestedAt: z.string(),
  /**
   * Set by a tick that decided, under the run lock, to honour this request: the number of the run's
   * latest execution then, or 0 for a record without one. Any later execution makes it inert.
   */
  accepted: z.object({ execution: z.number().int().nonnegative() }).optional(),
});

/** A stored cancel request. @internal */
export type CancelRequest = z.infer<typeof cancelRequestSchema>;

/** Only the owner fields the match needs; the lock module owns the full schema. */
const ownerTokenSchema = z.object({ pid: z.number().int().positive(), token: z.string() });

/** Atomically replace the run's cancel request and return its path. @internal */
export async function writeCancelRequest(
  stateDir: string,
  runId: string,
  request: CancelRequest,
): Promise<string> {
  const path = runCancelRequestPath(stateDir, runId);
  await atomicStorageWrite(path, `${JSON.stringify(cancelRequestSchema.parse(request))}\n`);
  return path;
}

/** The request stored at `path`, or undefined when it is missing or unreadable. @internal */
export async function readCancelRequest(path: string): Promise<CancelRequest | undefined> {
  try {
    return cancelRequestSchema.parse(JSON.parse(await readFile(path, 'utf8')));
  } catch {
    return undefined;
  }
}

/** The run fields that decide whether a cancel request still applies to it. */
type CancellableRun = Pick<RunRecord, 'status' | 'executions'>;

function latestExecution(run: CancellableRun): number {
  return run.executions?.at(-1)?.n ?? 0;
}

/**
 * Whether tick's stale recovery ends the unfinished `run` for `request` (ADR 0058). Either the
 * request names `token`, the token of the dead or released owner whose lock that tick retires, or an
 * earlier tick accepted it and the run has executed nothing since. An explicit resume starts a new
 * execution, so the later decision wins. @internal
 */
export function cancelRequestApplies(
  request: CancelRequest,
  run: CancellableRun,
  token: string | undefined,
): boolean {
  if (run.status !== 'running' && run.status !== 'suspended') return false;
  return request.token === token || request.accepted?.execution === latestExecution(run);
}

/**
 * The run's stored cancel request when it applies to `run` under `token` (see
 * {@link cancelRequestApplies}), or undefined. Only tick decides on it, holding the run lock and
 * passing the token of the lock it retired; with the token of a lock merely observed the answer is a
 * lock-free hint. @internal
 */
export async function readApplicableCancelRequest(
  stateDir: string,
  run: CancellableRun & Pick<RunRecord, 'id'>,
  token: string | undefined,
): Promise<CancelRequest | undefined> {
  const request = await readCancelRequest(runCancelRequestPath(stateDir, run.id));
  return request && cancelRequestApplies(request, run, token) ? request : undefined;
}

/**
 * Durably mark `request` as accepted for `run`'s latest execution, before the caller, which holds
 * the run lock, saves the run cancelled. The request keeps its `requestId`. @internal
 */
export async function acceptCancelRequest(
  stateDir: string,
  run: CancellableRun & Pick<RunRecord, 'id'>,
  request: CancelRequest,
): Promise<void> {
  await writeCancelRequest(stateDir, run.id, {
    ...request,
    accepted: { execution: latestExecution(run) },
  });
}

/**
 * The token in the run's current `owner.json`, whoever that owner is and whether or not it is alive,
 * or undefined when there is no readable owner. @internal
 */
export async function readOwnerToken(stateDir: string, runId: string): Promise<string | undefined> {
  try {
    return ownerTokenSchema.parse(
      JSON.parse(await readFile(join(runLockPath(stateDir, runId), 'owner.json'), 'utf8')),
    ).token;
  } catch {
    return undefined;
  }
}

/**
 * Remove the request at `path` only while it is still the one with `requestId`; best effort, since a
 * leftover request can never match a later execution. @internal
 */
export async function removeCancelRequest(path: string, requestId: string): Promise<void> {
  try {
    const current = cancelRequestSchema.parse(JSON.parse(await readFile(path, 'utf8')));
    if (current.requestId === requestId) await rm(path, { force: true });
  } catch {
    /* Missing, replaced or unreadable: nothing of ours to remove. */
  }
}

/**
 * The cancel request aimed at this process's current ownership of the run, if any. It matches only
 * when the request's token is the token in the run's current `owner.json` and both name this
 * process. Reads are synchronous, so an abort listener can decide before the abort propagates; any
 * read or parse failure means no request. @internal
 */
export function matchingCancelRequestSync(
  stateDir: string,
  runId: string,
): { readonly requestedAt: string } | undefined {
  try {
    const request = cancelRequestSchema.parse(
      JSON.parse(readFileSync(runCancelRequestPath(stateDir, runId), 'utf8')),
    );
    const owner = ownerTokenSchema.parse(
      JSON.parse(readFileSync(join(runLockPath(stateDir, runId), 'owner.json'), 'utf8')),
    );
    return request.token === owner.token && owner.pid === process.pid && request.pid === process.pid
      ? { requestedAt: request.requestedAt }
      : undefined;
  } catch {
    return undefined;
  }
}
