import type { FileFailureReason } from './file-model.js';

/**
 * A file effect's failure with the facts that its settled form keeps (`FileStepError`). It
 * has a `code` only when a filesystem call failed, because callers tell those failures from what
 * the runtime found in the file itself. It needs no brand (ADR 0028): one run's own module instance
 * raises and reads it. @internal
 */
export class FileEffectError extends Error {
  /** SHA-256 of the content that failed `ifMatch`, or null for a missing file. */
  declare public readonly foundSha256?: string | null;
  /** The errno code of the filesystem call that failed. */
  declare public readonly code?: string;

  public constructor(
    /** What went wrong. */
    public readonly reason: FileFailureReason,
    /** The path as the workflow passed it. */
    public readonly path: string,
    message: string,
    options: ErrorOptions & {
      readonly foundSha256?: string | null | undefined;
      readonly code?: string | undefined;
    } = {},
  ) {
    super(message, options);
    this.name = 'FileEffectError';
    if (options.foundSha256 !== undefined) this.foundSha256 = options.foundSha256;
    if (options.code !== undefined) this.code = options.code;
  }
}

/** Whether a filesystem call failed, rather than a check or an abort. */
function isErrno(error: unknown): error is Error & { readonly code: string } {
  return (
    error instanceof Error &&
    'syscall' in error &&
    'code' in error &&
    typeof error.code === 'string'
  );
}

/**
 * The failure of one attempt's file work, named by the path the workflow passed: Node's own message
 * has the absolute path. An abort reason and an error that already says more stay as they are.
 * @internal
 */
export function fileFailure<E>(
  verb: 'read' | 'write',
  path: string,
  error: E,
  signal?: AbortSignal,
): E | FileEffectError {
  if (signal?.aborted || !isErrno(error)) return error;
  const { code } = error;
  const absent = verb === 'read' && code === 'ENOENT';
  return new FileEffectError(
    absent ? 'missing' : 'io',
    path,
    `${code}: cannot ${verb} ${path}${absent ? '; the file does not exist' : ''}.`,
    { cause: error, code },
  );
}
