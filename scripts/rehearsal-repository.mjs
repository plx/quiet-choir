// The Git repository that a rehearsal of the packages starts in. A dry run resolves the commits of a
// review with read-only Git and not through a fixture, so the made-up heads of the fixtures under
// packages/rehearsals/ have to be real commits there. rehearse-packages.mjs and
// test/skills-cli-smoke.mjs share it.
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { devNull } from 'node:os';
import { join } from 'node:path';

/** The pull request heads in the fixtures that Codex reviews. */
const HEADS = [
  '0a1b2c3d4e5f60718293a4b5c6d7e8f901234567',
  '1b2c3d4e5f60718293a4b5c6d7e8f90123456789',
];

/**
 * Create the repository at `directory`, which must not exist: `origin/main` and one commit for each
 * of {@link HEADS}. A replacement ref gives the commit the fixture's ID, so that Git resolves it,
 * checks it out and pins it as any other.
 */
export async function createRehearsalRepository(directory) {
  await mkdir(directory);
  const git = (...args) =>
    execFileSync(
      'git',
      ['-c', 'user.name=Rehearsal', '-c', 'user.email=rehearsal@example.com', ...args],
      {
        cwd: directory,
        encoding: 'utf8',
        env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: '1' },
      },
    ).trim();
  const commit = async (text) => {
    await writeFile(join(directory, 'widget.txt'), text);
    git('add', '.');
    git('commit', '--quiet', '-m', text);
    return git('rev-parse', 'HEAD');
  };
  git('init', '--quiet', '--initial-branch=main');
  git('update-ref', 'refs/remotes/origin/main', await commit('main'));
  for (const head of HEADS) git('update-ref', `refs/replace/${head}`, await commit(head));
}
