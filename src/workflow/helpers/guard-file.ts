import { createHash } from 'node:crypto';
import { z } from 'zod';
import { execIdentityKey, type InternalExecIdentity } from '../runtime/exec-identity.js';
import type { Command, ExecOptions } from '../runtime/exec-model.js';
import type { MapStepError } from '../runtime/fan-out.js';
import type { ErrorKind, Settled, WorkflowContext } from '../runtime/model.js';
import { GUARD_PROGRAM_VERSION, guardProgram } from './guard-program.js';

/** The real argv runs the program; the identity names it by version and arguments only. */
function guardStep<S extends z.ZodType>(
  schema: S,
  args: readonly string[],
): readonly [
  Command,
  Omit<ExecOptions, 'onError'> & InternalExecIdentity & { readonly schema: S },
] {
  return [
    [process.execPath, '--input-type=module', '-e', guardProgram, ...args],
    {
      schema,
      [execIdentityKey]: { name: 'guardFile', version: GUARD_PROGRAM_VERSION, args: [...args] },
    },
  ];
}

/** Policy for a single durable guarded body. */
export interface GuardFileOptions {
  /** Restore silently by default, or restore and then fail if the body changed the file. */
  readonly onChange?: 'restore' | 'error';
  /** Maximum UTF-8 baseline/current bytes, default 1048576. */
  readonly maxBytes?: number;
  /** Revision for dependencies captured by the body but absent from its source. */
  readonly version?: string;
}

/** The kinds that say "not now", as every pattern of `quiet-choir/std` lists them in `throwOn`. */
const notNow: readonly ErrorKind[] = ['rate-limit', 'overloaded', 'network', 'authentication'];

/** Save the file, run the body once and restore the file, under the current scope. */
async function guardOnce<T>(
  ctx: WorkflowContext,
  path: string,
  maxBytes: string,
  identity: string,
  body: () => Promise<T>,
): Promise<{ file: string; outcome: Settled<T, MapStepError>; changed: boolean }> {
  const baseline = await ctx.exec.json(
    'baseline',
    ...guardStep(
      z.object({
        path: z.string(),
        blob: z.string().min(1),
        mode: z.number().int().nonnegative(),
        // No pattern here: dry-run must synthesize it; the restore program validates the ref.
        ref: z.string().min(1),
      }),
      ['baseline', path, maxBytes],
    ),
  );
  // A terminal body prevents a later resume from mutating again after restore has already replayed.
  const [outcome] = await ctx.map(
    'body',
    [{ path: baseline.path, blob: baseline.blob, identity }],
    { concurrency: 1, onError: 'return' },
    () => body(),
  );
  if (!outcome) throw new Error('Guard body outcome is missing.');
  const { changed } = await ctx.exec.json(
    'restore',
    ...guardStep(z.object({ changed: z.boolean() }), [
      'restore',
      baseline.path,
      maxBytes,
      baseline.blob,
      String(baseline.mode),
      baseline.ref,
    ]),
  );
  return { file: baseline.path, outcome, changed };
}

/**
 * Preserve an uncommitted UTF-8 Git blob and restore in code after one journaled body outcome.
 * The body must return JSON. Its success or ordinary failure is terminal for this guard ID. After a
 * `rate-limit`, `overloaded`, `network` or `authentication` failure the file is restored and the run fails, and a resume runs the
 * whole body again, under new step IDs (`round-2/…`), because the file is back at its baseline. That
 * also happens when the workflow caught the failure. For a durable fallback, call the guard in a
 * one-item `ctx.map` with `onError: 'return'` and branch on its result.
 * No concurrent-writer protection or automatic restore before an interrupted body reruns.
 */
export function guardFile<T>(
  ctx: WorkflowContext,
  id: string,
  path: string,
  body: () => Promise<T>,
  options: GuardFileOptions = {},
): Promise<T> {
  return ctx.scope(id, async () => {
    const settings = z
      .strictObject({
        onChange: z.enum(['restore', 'error']).default('restore'),
        maxBytes: z.number().int().positive().max(2_147_482_623).default(1_048_576),
        version: z.string().min(1).optional(),
      })
      .parse(options);
    if (typeof body !== 'function') throw new Error('guardFile requires a body callback.');
    const identity = createHash('sha256')
      .update(
        JSON.stringify({
          source: Function.prototype.toString.call(body),
          version: settings.version ?? null,
          onChange: settings.onChange,
        }),
      )
      .digest('hex');
    for (let round = 1; ; round++) {
      // What the body threw in this execution; it stays empty when a saved outcome replays.
      const thrown: unknown[] = [];
      const guard = () =>
        guardOnce(ctx, path, String(settings.maxBytes), identity, async () => {
          try {
            return await body();
          } catch (error) {
            thrown.push(error);
            throw error;
          }
        });
      // A body that completed some steps cannot go on after the restore undid their changes to the
      // file. Each round is therefore a new guard, and the earlier ones replay as they ended.
      const { file, outcome, changed } = await (round === 1
        ? guard()
        : ctx.scope(`round-${String(round)}`, guard));
      if (outcome.ok) {
        if (changed && settings.onChange === 'error')
          throw new Error(`Guarded file changed and was restored: ${file}`);
        return outcome.value;
      }
      const message = `Guarded body failed: ${outcome.error.message}`;
      if (!notNow.includes(outcome.error.kind)) throw new Error(message);
      if (thrown.length > 0) throw new Error(message, { cause: thrown[0] });
      // The outcome replayed, so an earlier execution had this failure and this one starts a round.
      // That also holds when the workflow caught it, as for an agent call that throws.
    }
  });
}
