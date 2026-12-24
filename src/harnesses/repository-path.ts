import { realpath } from 'node:fs/promises';
import { isAbsolute, normalize, relative, sep } from 'node:path';

/**
 * A path as a reviewer wrote it, relative to the repository `root`. A reviewer builds absolute paths
 * from its working directory, which can be spelled through a symbolic link. @internal
 */
export async function repositoryPath(path: string, root: string): Promise<string> {
  if (!isAbsolute(path)) return normalize(path).split(sep).join('/');
  for (const place of [path, await realpath(path).catch(() => path)]) {
    const inside = relative(root, place);
    if (inside !== '' && inside.split(sep)[0] !== '..' && !isAbsolute(inside))
      return inside.split(sep).join('/');
  }
  return path;
}
