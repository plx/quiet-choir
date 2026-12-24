import { createHash } from 'node:crypto';
import { z, type WorkflowContext, type JsonValue } from 'quiet-choir';
import { exec } from 'quiet-choir/std';

// Git output must be complete (a silently truncated manifest cannot prove coverage), and
// publication through a managed checkout keeps later lifecycle writers on committed artifacts.
export const { git, json, committedArtifact, assertClean } = exec;

export const Sha = z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u);
export const Digest = z.string().regex(/^[a-f0-9]{64}$/u);
export const Path = z
  .string()
  .min(1)
  .max(500)
  .refine(
    (value) =>
      !value.startsWith('/') &&
      !value.includes('\\') &&
      value
        .split('/')
        .every((part) => part !== '..' && part !== '.' && part !== '' && part !== '.git') &&
      !value.includes('\0'),
    'Use a repository-relative path without dot segments or .git',
  );
export const Argv = z.tuple([z.string().min(1)]).rest(z.string());
export const Receipt = z.object({
  path: z.string(),
  sha256: Digest,
  bytes: z.number().int().nonnegative(),
  previousSha256: Digest.nullable(),
});
export const digest = (value: string) => createHash('sha256').update(value).digest('hex');
// Checkpoint transport may reorder object keys; array order remains semantic.
export function canonical(value: JsonValue): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object')
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key] ?? null)}`)
      .join(',')}}`;
  return JSON.stringify(value);
}

export async function gitWindow(ctx: WorkflowContext, since: string, until: string) {
  const start = Sha.parse(
    (
      await git(ctx, 'since', ['rev-parse', '--verify', '--end-of-options', `${since}^{commit}`])
    ).trim(),
  );
  const end = Sha.parse(
    (
      await git(ctx, 'until', ['rev-parse', '--verify', '--end-of-options', `${until}^{commit}`])
    ).trim(),
  );
  const manifest = z
    .array(Sha)
    .parse(
      (await git(ctx, 'manifest', ['rev-list', '--reverse', `${start}..${end}`, '--']))
        .trim()
        .split('\n')
        .filter(Boolean),
    );
  return { start, end, manifest };
}

// A completed read, unlike `assertClean`: a changed checkout makes the finished evidence suspect,
// so a resume refuses again. Start a new run instead.
export async function assertUnchanged(ctx: WorkflowContext, id: string) {
  const status = await git(ctx, id, ['status', '--porcelain=v1', '--untracked-files=all']);
  if (status !== '') throw new Error(`Expected a clean repository (${id}): ${status}`);
}
