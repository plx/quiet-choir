import { commandWorktreeSchema } from './worktree-schema.js';
import { z } from 'zod';
import { retryPolicySchema } from './policy.js';

const argument = z.string().refine((value) => !value.includes('\0'), 'NUL is not allowed');
// A name the host agent-session scrub may remove, as CliHarnessOptions.scrubEnv accepts it.
const scrubName = z
  .string()
  .regex(/^[a-zA-Z_][a-zA-Z0-9_]*$/u, 'Invalid environment variable name to scrub');
// A host variable `passEnv` may name. The engine sets its own names, so they are never passed.
const passName = z
  .string()
  .regex(
    /^(?!QUIET_CHOIR_)[a-zA-Z_][a-zA-Z0-9_]*$/u,
    'Invalid or reserved environment variable name to pass',
  );
/** @internal */
export const commandSchema = z.union([
  z.tuple([argument.min(1)], argument),
  z.strictObject({ shell: argument.min(1) }),
]);
/** @internal */
export const execOptionsSchema = z.strictObject({
  worktree: commandWorktreeSchema.optional(),
  cwd: argument.min(1).optional(),
  env: z
    .record(
      argument
        .min(1)
        .refine(
          (key) => !key.includes('=') && !key.startsWith('QUIET_CHOIR_'),
          'Invalid or reserved environment key',
        ),
      argument,
    )
    .optional(),
  inheritEnv: z.boolean().optional(),
  scrubEnv: z.union([z.boolean(), z.array(scrubName)]).optional(),
  passEnv: z.array(passName).optional(),
  input: z.string().optional(),
  okExitCodes: z
    .union([z.literal('any'), z.array(z.number().int().min(0).max(255)).min(1)])
    .optional(),
  timeoutMs: z.number().int().positive().max(2_147_483_647).optional(),
  maxOutputBytes: z.number().int().positive().max(2_147_483_647).optional(),
  overflow: z.enum(['truncate', 'head', 'tail', 'fail']).optional(),
  retry: retryPolicySchema.optional(),
  onError: z.enum(['throw', 'return']).optional(),
  meta: z.record(z.string(), z.json()).optional(),
  live: z.boolean().optional(),
});
/** Options of a step callback's `context.exec`: no worktree, retry or live run. @internal */
export const stepExecOptionsSchema = execOptionsSchema.omit({
  worktree: true,
  retry: true,
  live: true,
});
/** Options of a poll observer's `context.exec`, which may also ask for a live run. @internal */
export const pollExecOptionsSchema = stepExecOptionsSchema.extend({
  live: z.boolean().optional(),
});
/** A stream's text, or its separate ends when it was longer than its cap. @internal */
export const capturedOutputSchema = z.union([
  z.string(),
  z.strictObject({
    head: z.string(),
    tail: z.string(),
    omittedBytes: z.number().int().positive(),
  }),
]);
/**
 * The plain result as step identity hashes it: frozen, so that a completed command recorded before
 * a cut stream kept its ends apart (#764) keeps its fingerprint. Results are validated with
 * {@link execResultSchema}.
 * @internal
 */
export const execResultIdentitySchema = z.object({
  code: z.number().int().nullable(),
  signal: z.string().nullable(),
  stdout: z.string(),
  stderr: z.string(),
  truncated: z.boolean(),
  durationMs: z.number().nonnegative(),
});
/** @internal */
export const execResultSchema = execResultIdentitySchema.extend({
  stdout: capturedOutputSchema,
  stderr: capturedOutputSchema,
});
/** @internal */
export const execSummarySchema = z.object({
  command: commandSchema,
  cwd: z.string(),
  envSha256: z.string().regex(/^[a-f0-9]{64}$/u),
  inheritEnv: z.boolean(),
  // Present only when the scrub is enabled: the sorted extra names, so older summaries are unchanged.
  scrubEnv: z.array(scrubName).exactOptional(),
  // Revision 23 (#792): present only when names are passed, sorted, so older summaries are unchanged.
  passEnv: z.array(passName).exactOptional(),
  inputSha256: z.string().regex(/^[a-f0-9]{64}$/u),
  okExitCodes: z.union([z.literal('any'), z.array(z.number().int())]),
  structured: z.boolean(),
});
/** @internal */
export const execDiagnosticsSchema = z.object({
  code: z.number().int().nullable(),
  signal: z.string().nullable(),
  // Revision 23 (#762): present only when the tail misses the start.
  stdoutHead: z.string().max(1024).optional(),
  stdoutTail: z.string().max(1024),
  // Revision 29 (#764): present only when bytes are missing between the head and the tail.
  stdoutOmittedBytes: z.number().int().positive().optional(),
  stderrHead: z.string().max(1024).optional(),
  stderrTail: z.string().max(1024),
  stderrOmittedBytes: z.number().int().positive().optional(),
  truncated: z.boolean(),
  durationMs: z.number().nonnegative(),
  // Revision 23 (#760): absent when unknown.
  started: z.boolean().optional(),
});
