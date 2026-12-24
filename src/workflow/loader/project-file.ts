/**
 * The project file (#773, ADR 0073): `quiet-choir.json` at the root of the checkout in which a run
 * works. This module finds it and reads it strictly. Nobody has approved anything when its messages
 * appear, so they never print text from the repository as it is.
 */
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import type { ProcessSupervisor } from '../../processes/supervisor.js';
import { WorktreeGit } from '../../worktrees/git.js';
import {
  asciiJson,
  printable,
  type ConfigurationEntry,
  type ConfigurationLayer,
} from '../runtime/configuration-layers.js';
import { isLaunchFailure } from '../runtime/exec-error.js';
import type { ProcessRunner } from '../runtime/exec-model.js';
import { hookEvents } from '../runtime/hooks-model.js';
import { projectCwd } from '../runtime/paths.js';
import { lookupInvocation, resolveCommonGitDir } from '../runtime/worktree-admin-lock.js';
import { gitRefused, within } from '../runtime/worktrees.js';
import { jsonErrorPosition } from './json-position.js';

/** The name of the project file. @internal */
export const projectFileName = 'quiet-choir.json';

const maxFileBytes = 64 * 1024;
const maxCommandLength = 500;
const maxPrintedCharacters = 80;

/** What a repository's file asks for, and which repository it belongs to. @internal */
export interface ProjectFile {
  /** Absolute path of the file. */
  readonly path: string;
  /** The root of its checkout. */
  readonly root: string;
  /** The Git directory that all linked worktrees of its repository share. */
  readonly gitDirectory: string;
  /** Do not copy ignored files. */
  readonly files?: 'off' | undefined;
  /** The command for new checkouts: one line of printable ASCII. */
  readonly command?: string | undefined;
}

/** A project file that a run cannot use. The CLI reports it as `usage.project_config`. @internal */
export class ProjectFileError extends Error {
  public constructor(
    message: string,
    /** The file. */
    public readonly path: string,
  ) {
    super(message);
    this.name = 'ProjectFileError';
  }
}

/** How the file is looked up. @internal */
export interface ProjectLookup {
  readonly runner: ProcessRunner;
  readonly signal?: AbortSignal | undefined;
  readonly processSupervisor?: ProcessSupervisor | undefined;
}

/** Where the file of a directory is, or would be. @internal */
export interface ProjectLocation extends Pick<ProjectFile, 'path' | 'root' | 'gitDirectory'> {
  /** Whether there is something at `path`. */
  readonly present: boolean;
  /** Files of the same name between the directory and the root, relative to the root. */
  readonly nested: readonly string[];
}

/**
 * Text that a repository chose, such as a key or the name of a directory: a JSON string with
 * everything outside printable ASCII escaped, cut after 80 characters. Otherwise a terminal code in
 * it could clear the screen and show false advice. @internal
 */
export function repositoryText(text: string): string {
  let shown = '';
  for (const character of text) {
    const next = asciiJson(character).slice(1, -1);
    if (shown.length + next.length > maxPrintedCharacters) return `"${shown}"...`;
    shown += next;
  }
  return `"${shown}"`;
}

function refuse(path: string, problem: string): never {
  throw new ProjectFileError(
    `${printable(path)} ${problem} Correct the file, or run with --skip-config project to leave it out.`,
    path,
  );
}

/** An object of the file at `where`, with `allowed` as its only keys. */
function section(
  path: string,
  value: unknown,
  where: string,
  allowed: readonly string[],
): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    refuse(path, `${where === '' ? 'must hold' : `has ${where}, which must be`} a JSON object.`);
  const unknown = Object.keys(value).find((key) => !allowed.includes(key));
  if (unknown !== undefined)
    refuse(
      path,
      `has the unknown key ${repositoryText(unknown)}${where === '' ? '' : ` in ${where}`}. Allowed there: ${allowed.join(', ')}.`,
    );
  return value as Record<string, unknown>;
}

/** The command of a hook, which a person has to be able to read in full before the approval. */
function readCommand(path: string, event: string, value: unknown): string {
  const where = `hooks[${JSON.stringify(event)}]`;
  if (typeof value !== 'string')
    refuse(path, `has ${where}, which must be one shell command as a JSON string.`);
  const characters = Array.from(value);
  const wrong = characters.findIndex((character) => !/^[\x20-\x7e]$/u.test(character));
  if (wrong !== -1)
    refuse(
      path,
      `has a command in ${where} with U+${(characters[wrong]?.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')} at position ${String(wrong + 1)}. A command is one line of printable ASCII characters.`,
    );
  if (value.trim() === '') refuse(path, `has an empty command in ${where}.`);
  if (value.length > maxCommandLength)
    refuse(
      path,
      `has a command in ${where} with ${String(value.length)} characters; the limit is ${String(maxCommandLength)}. Put longer work into a script in the repository.`,
    );
  return value;
}

/** Validate the text of a project file. Every key is known, and a wrong one is an error. @internal */
export function parseProjectFile(
  path: string,
  text: string,
): Pick<ProjectFile, 'files' | 'command'> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    // Node's own message quotes the file.
    const before = text.slice(0, jsonErrorPosition(text)).split('\n');
    refuse(
      path,
      `is not valid JSON (line ${String(before.length)}, column ${String((before.at(-1) ?? '').length + 1)}).`,
    );
  }
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    // Before the keys, because a later version may have others.
    if (!Object.hasOwn(value, 'version')) refuse(path, 'has no version. Add "version": 1.');
    const { version } = value as { version: unknown };
    if (Number.isInteger(version) && (version as number) > 1)
      throw new ProjectFileError(
        `${printable(path)} has version ${String(version)}, and this quiet-choir reads version 1. Update quiet-choir, or run with --skip-config project.`,
        path,
      );
    if (version !== 1) refuse(path, 'has a version that is not 1.');
  }
  const root = section(path, value, '', ['version', 'hooks', 'worktrees']);
  const hooks = Object.hasOwn(root, 'hooks')
    ? section(path, root['hooks'], 'hooks', hookEvents)
    : {};
  const worktrees = Object.hasOwn(root, 'worktrees')
    ? section(path, root['worktrees'], 'worktrees', ['files'])
    : {};
  if (Object.hasOwn(worktrees, 'files') && worktrees['files'] !== 'off')
    refuse(path, 'has worktrees.files, which can only be "off".');
  const event = 'worktree.created';
  return {
    ...(Object.hasOwn(worktrees, 'files') ? { files: 'off' } : {}),
    ...(Object.hasOwn(hooks, event) ? { command: readCommand(path, event, hooks[event]) } : {}),
  };
}

const errorCode = (error: unknown): string =>
  error instanceof Error && 'code' in error ? String(error.code) : 'unknown error';

/** The text of the file at `path`: a regular file, never a link, of at most 64 KiB. */
async function readText(path: string): Promise<string> {
  const notRegular = 'must be a regular file, not a link or a directory.';
  try {
    if (!(await lstat(path)).isFile()) refuse(path, notRegular);
    // The flags matter if it is replaced in between: a named pipe would block the open.
    await using file = await open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const info = await file.stat();
    if (!info.isFile()) refuse(path, notRegular);
    const bytes = info.size > maxFileBytes ? undefined : await file.readFile();
    if (bytes === undefined || bytes.length > maxFileBytes) refuse(path, 'is larger than 64 KiB.');
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch (error) {
    if (error instanceof ProjectFileError) throw error;
    if (error instanceof TypeError) refuse(path, 'is not valid UTF-8.');
    return refuse(path, `cannot be read (${errorCode(error)}).`);
  }
}

/** Read and validate the file at a location that has one. @internal */
export async function readProjectFile(location: ProjectLocation): Promise<ProjectFile> {
  const { path, root, gitDirectory } = location;
  return { path, root, gitDirectory, ...parseProjectFile(path, await readText(path)) };
}

/** The project files in `cwd` and its parents, nearest first. It starts no process. */
async function candidates(cwd: string): Promise<string[]> {
  const found: string[] = [];
  for (let directory = projectCwd(cwd); ; directory = dirname(directory)) {
    const path = join(directory, projectFileName);
    const exists = await lstat(path).then(
      () => true,
      // Any other failure is reported once it is clear that this file counts.
      (error: unknown) => !['ENOENT', 'ENOTDIR'].includes(errorCode(error)),
    );
    if (exists) found.push(path);
    if (dirname(directory) === directory) return found;
  }
}

/**
 * Where the project file of `cwd` is: at the root of its checkout, as Git without any `GIT_*`
 * variable names it. Undefined, without a Git process, when neither `cwd` nor a parent has a file of
 * that name; `noWorktree` when Git finds no working tree there. @internal
 */
export async function locateProjectFile(
  cwd: string,
  lookup: ProjectLookup,
): Promise<ProjectLocation | { readonly noWorktree: string } | undefined> {
  const found = await candidates(cwd);
  const [nearest] = found;
  if (nearest === undefined) return undefined;
  const signal = lookup.signal ?? new AbortController().signal;
  let root: string;
  let gitDirectory: string;
  try {
    root = await realpath(
      await new WorktreeGit(lookup.runner, true).text(
        cwd,
        ['rev-parse', '--show-toplevel'],
        lookupInvocation(signal, lookup.processSupervisor),
      ),
    );
    gitDirectory = await resolveCommonGitDir(cwd, lookup.runner, signal, lookup.processSupervisor);
  } catch (error) {
    if (signal.aborted) throw error;
    if (gitRefused(error) || isLaunchFailure(error)) return { noWorktree: nearest };
    throw new ProjectFileError(
      `Git could not say to which repository ${printable(nearest)} belongs: ${printable(error instanceof Error ? error.message : String(error))}`,
      nearest,
    );
  }
  const path = join(root, projectFileName);
  return {
    path,
    root,
    gitDirectory,
    present: found.includes(path),
    nested: found
      .filter((file) => file !== path && within(root, file))
      .map((file) => relative(root, file)),
  };
}

/** One line about the project file for the operator. @internal */
export interface ProjectNotice {
  readonly level: 'info' | 'warn';
  readonly message: string;
}

/**
 * The project file of a run that works in `cwd`, as an execution and `workflow tick` read it. A file
 * that cannot be used rejects with a {@link ProjectFileError}; so does a missing one that the last
 * execution of the `saved` run used, because its agents would then work without what it asked for.
 * @internal
 */
export async function runProjectFile(
  cwd: string,
  lookup: ProjectLookup,
  saved?: {
    readonly id: string;
    readonly configuration?: readonly ConfigurationEntry[] | undefined;
  },
): Promise<{ readonly file?: ProjectFile; readonly notices: readonly ProjectNotice[] }> {
  const location = await locateProjectFile(cwd, lookup);
  if (location !== undefined && 'path' in location) {
    const [nested] = location.nested;
    const counts = printable(location.path);
    if (!location.present && nested !== undefined)
      throw new ProjectFileError(
        `${repositoryText(nested)} is not read. Move it to ${counts}, or run with --skip-config project to leave it out.`,
        join(location.root, nested),
      );
    if (location.present)
      return {
        file: await readProjectFile(location),
        notices: location.nested.map((file) => ({
          level: 'warn',
          message: `${repositoryText(file)} is not read. Only ${counts} counts.`,
        })),
      };
  }
  const used = saved?.configuration?.find(
    (entry) => entry.source === 'project' && entry.effective,
  )?.path;
  if (saved !== undefined && used !== undefined)
    throw new ProjectFileError(
      `Run ${saved.id} last used ${printable(used)}, which is not there any more. Restore the file, or resume with --skip-config project to go on without it.`,
      used,
    );
  return {
    notices:
      location !== undefined && 'noWorktree' in location
        ? [
            {
              level: 'info',
              message: `${printable(location.noWorktree)} is not used, because Git finds no working tree at ${printable(cwd)}.`,
            },
          ]
        : [],
  };
}

/** The layer of a project file. `approvedAt` is when a person approved its command. @internal */
export function projectLayer(file: ProjectFile, approvedAt?: string): ConfigurationLayer {
  return {
    source: 'project',
    path: file.path,
    ...(file.files === undefined ? {} : { worktrees: { files: file.files } }),
    ...(file.command === undefined ? {} : { hooks: { 'worktree.created': file.command } }),
    ...(approvedAt === undefined ? {} : { approvedAt }),
  };
}
