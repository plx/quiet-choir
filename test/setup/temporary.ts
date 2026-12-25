import { existsSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const inRepository = (folder: string): boolean =>
  existsSync(join(folder, '.git')) || (dirname(folder) !== folder && inRepository(dirname(folder)));

/**
 * The folder for temporary files of a test that needs to be outside any Git repository. A walk to the
 * Git root goes on above the test's own folder, and some sandboxes leave a `/tmp/.git`.
 */
export const outsideRepositories: string =
  [tmpdir(), '/var/tmp', homedir()].find((folder) => existsSync(folder) && !inRepository(folder)) ??
  tmpdir();
