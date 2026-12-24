import { existsSync } from 'node:fs';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';

/**
 * A stand-in for waft that copies the plain names in the source's `.worktreeinclude`, logs its
 * arguments to `<bin>/waft.log`, and fails when the source has a file `waft-fails`. Like the real one
 * it leaves a name alone that the checkout already has.
 */
const script = `#!/bin/sh
echo "$@" >> "$(dirname "$0")/waft.log"
while [ $# -gt 0 ]; do
  case "$1" in
    --source) from=$2; shift ;;
    --dest) to=$2; shift ;;
  esac
  shift
done
if [ -e "$from/waft-fails" ]; then echo 'no space left' >&2; exit 3; fi
while read -r name; do
  if [ -e "$from/$name" ] && [ ! -e "$to/$name" ]; then
    mkdir -p "$(dirname "$to/$name")"
    cp -R "$from/$name" "$(dirname "$to/$name")"
  fi
done < "$from/.worktreeinclude"
`;

/** `PATH` without any directory that holds a real waft. */
export function pathWithoutWaft(): string {
  return (process.env['PATH'] ?? '')
    .split(delimiter)
    .filter((directory) => directory !== '' && !existsSync(join(directory, 'waft')))
    .join(delimiter);
}

/** Install the fake in `bin` and return a `PATH` that finds it. */
export async function installFakeWaft(bin: string): Promise<string> {
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, 'waft'), script);
  await chmod(join(bin, 'waft'), 0o755);
  return `${bin}${delimiter}${pathWithoutWaft()}`;
}
