import type * as fs from 'node:fs/promises';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Mock } from 'vitest';

/**
 * Make the next recovery of the dead lock at `lock` strand a live one: `displaced` replaces the dead
 * lock just before it is moved to its tombstone, and `third` takes the path just before the rename
 * back, which then fails with ENOTEMPTY. Both are `owner.json` contents. Returns the function that
 * ends the interleaving.
 */
export function strandLock(
  rename: Mock<typeof fs.rename>,
  actual: typeof fs.rename,
  lock: string,
  owners: { readonly displaced: string; readonly third: string },
): () => void {
  rename.mockImplementation(async (from, to) => {
    const aside = from === lock && String(to).endsWith('.gone');
    const back = String(from).endsWith('.gone') && to === lock;
    if (aside || back) {
      await rm(lock, { recursive: true, force: true });
      await mkdir(lock);
      await writeFile(join(lock, 'owner.json'), aside ? owners.displaced : owners.third);
    }
    return actual(from, to);
  });
  return () => {
    rename.mockImplementation(actual);
  };
}
