// A `git` that fails chosen calls of one subcommand and is the real git otherwise, for the retry
// tests of the packages' Git steps.
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { vi } from 'vitest';

/** How a shimmed call fails: what it prints to stderr, after an optional shell command. */
export interface GitFailure {
  readonly stderr: string;
  readonly before?: string;
}

/**
 * Put a `git` under `dir` first on PATH, until `vi.unstubAllEnvs()`. Its `subcommand` calls are
 * counted from 1, and a call whose number is a key of `failures` exits 1 without running git.
 * Returns a function that reads how many `subcommand` calls were made.
 */
export async function shimGit(
  dir: string,
  subcommand: string,
  failures: Readonly<Record<number, GitFailure>>,
): Promise<() => Promise<number>> {
  const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const bin = join(dir, 'git-shim');
  const calls = join(bin, 'calls');
  await mkdir(bin);
  await writeFile(calls, '');
  for (const [call, { stderr, before = ':' }] of Object.entries(failures)) {
    await writeFile(join(bin, `stderr-${call}`), stderr);
    await writeFile(join(bin, `fail-${call}`), `${before}\ncat '${bin}/stderr-${call}' >&2\n`);
  }
  await writeFile(
    join(bin, 'git'),
    `#!/bin/sh
if [ "$1" = '${subcommand}' ]; then
  echo call >> '${calls}'
  n=$(($(wc -l < '${calls}')))
  if [ -f "${bin}/fail-$n" ]; then
    PATH='${process.env['PATH'] ?? ''}' sh "${bin}/fail-$n"
    exit 1
  fi
fi
exec '${real}' "$@"
`,
  );
  await chmod(join(bin, 'git'), 0o755);
  vi.stubEnv('PATH', `${bin}${delimiter}${process.env['PATH'] ?? ''}`);
  return async () => (await readFile(calls, 'utf8')).split('\n').length - 1;
}
