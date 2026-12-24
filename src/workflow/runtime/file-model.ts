import type { ErrorMode, StepError } from './model.js';

/**
 * Guarded UTF-8 write options. There is none for permissions. A new file inside the workflow
 * directory, and each parent directory it needs, get the modes that the umask gives, as from Git or
 * Node. Outside that directory they are private: 0600 and 0700. An existing file keeps its mode, and
 * existing directories do not change.
 */
export interface WriteFileOptions {
  /** Null creates only; a SHA-256 requires that baseline. Desired content already present succeeds. */
  readonly ifMatch?: string | null;
  /**
   * Explicitly permit paths outside the workflow directory, including symlink targets. What it
   * creates there is private to its owner.
   */
  readonly allowOutsideCwd?: boolean;
  /**
   * Throw failures by default, or save the final failure as a {@link FileStepError} and return it as
   * `Settled`.
   */
  readonly onError?: ErrorMode | undefined;
}
/** Memoized UTF-8 read options. */
export interface ReadFileOptions {
  /** Maximum snapshot bytes, default 1048576; overflow fails without saving partial content. */
  readonly maxBytes?: number;
  /** Explicitly permit paths outside the workflow directory, including symlink targets. */
  readonly allowOutsideCwd?: boolean;
  /**
   * Throw failures by default, or save the final failure as a {@link FileStepError} and return it as
   * `Settled`.
   */
  readonly onError?: ErrorMode | undefined;
}
/**
 * Why a file effect failed.
 *
 * - `missing`: the file to read does not exist, or a SHA-256 `ifMatch` found no file.
 * - `exists`: `ifMatch: null` found a file.
 * - `changed`: a SHA-256 `ifMatch` found other content.
 * - `not-regular`: the path is a directory, a device or another non-regular file.
 * - `too-large`: the file exceeds `maxBytes`.
 * - `not-utf8`: the file is not valid UTF-8.
 * - `io`: any other filesystem error, such as a permission error; the message starts with its code.
 */
export type FileFailureReason =
  'missing' | 'exists' | 'changed' | 'not-regular' | 'too-large' | 'not-utf8' | 'io';
/**
 * Saved failure of a settled `readFile` or `writeFile`. The added fields are absent when the runtime
 * cannot say, as in a failure saved before they existed.
 */
export interface FileStepError extends StepError {
  /** What went wrong. */
  readonly reason?: FileFailureReason;
  /** The path as the workflow passed it. */
  readonly path?: string;
  /** For a failed `ifMatch`, the SHA-256 of the content found, or null for a missing file. */
  readonly foundSha256?: string | null;
}
/** Hash-only receipt; the supplied write content is never stored in the effect record. */
export interface WriteFileResult {
  /** Absolute canonical target. */
  readonly path: string;
  /** SHA-256 of the written UTF-8 bytes. */
  readonly sha256: string;
  /** Byte length of the written content. */
  readonly bytes: number;
  /** Hash observed by this attempt before writing, or null for a missing file. */
  readonly previousSha256: string | null;
}
/** Saved text snapshot and the digest of its original bytes. */
export interface ReadFileResult {
  /** UTF-8 decoded content. */
  readonly content: string;
  /** SHA-256 of the original bytes. */
  readonly sha256: string;
}
