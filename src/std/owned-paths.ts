/**
 * The path rule for code that gives an agent a set of files: which paths may be owned, and whether
 * a changed file is one of them. `isolatedEdits` and `std.data.ownedChange` share it. Internal: it
 * is not exported from `quiet-choir/std`.
 *
 * @module
 */
import { isRepoPath } from './types.js';

/**
 * An owned path without trailing slashes.
 *
 * @param path - A repository-relative file or directory.
 * @param owner - Who owns it, for the message, such as `ownedChange`.
 * @returns The path as Git spells it.
 * @throws TypeError - `<owner> owns "<path>", which is not a repository-relative path.`
 */
export function ownedPath(path: string, owner: string): string {
  const trimmed = path.replace(/\/+$/u, '');
  if (!isRepoPath(trimmed)) {
    throw new TypeError(
      `${owner} owns ${JSON.stringify(path)}, which is not a repository-relative path.`,
    );
  }
  return trimmed;
}

/**
 * Whether `file` is one of `owns` or inside one of them, comparing whole path segments.
 *
 * @param file - A repository-relative path, as Git spells it.
 * @param owns - Paths that {@link ownedPath} returned.
 * @returns Whether one of `owns` covers `file`.
 */
export function isOwned(file: string, owns: readonly string[]): boolean {
  return owns.some((path) => file === path || file.startsWith(`${path}/`));
}
