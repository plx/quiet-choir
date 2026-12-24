/**
 * The conversations that agent programs leave on disk for a session that a later attempt may
 * continue, following [ADR 0074](../../../docs/decisions/0074-continue-the-last-session.md).
 *
 * The files belong to the program and lie in its own folder. Before a program starts, its attempt
 * saves where they will be ({@link SessionFiles}), so that they can be found after any crash, and also
 * by `workflow rm`, which has no adapter. Only a file that names the session is ever touched.
 */
import { chmod, lstat, open, readdir, rm, rmdir, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { sessionIds } from './continue-session.js';
import type { SessionFiles } from './model.js';
import type { AttemptRecord } from './record.js';

/** A session ID that can stand in a path; for any other, no file is found. */
const safeId = /^[\w-]{8,128}$/u;
const idMark = '{session}';
/** How much of a file is read to see whose it is. */
const headerBytes = 4096;
/** Clocks of a file system can lag behind; a folder unchanged for longer holds nothing new. */
const toleranceMs = 60_000;

const hasCode = (error: unknown, ...codes: string[]): boolean =>
  error instanceof Error && 'code' in error && codes.includes(String(error.code));
/** The errors of a path that is not there, or that goes through something that is no folder. */
const absent = (error: unknown): boolean => hasCode(error, 'ENOENT', 'ENOTDIR');

async function entries(directory: string): Promise<string[]> {
  try {
    return (await readdir(directory)).sort();
  } catch (error) {
    if (absent(error)) return [];
    throw error;
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (absent(error)) return false;
    throw error;
  }
}

/** Whether something was added to `directory` since `since`. */
async function changedSince(directory: string, since: number): Promise<boolean> {
  try {
    return (await stat(directory)).mtimeMs >= since - toleranceMs;
  } catch (error) {
    if (absent(error)) return false;
    throw error;
  }
}

/** Whether a file says at its start that it belongs to the session. */
async function namesSession(path: string, sessionId: string): Promise<boolean> {
  try {
    await using file = await open(path, 'r');
    const { buffer, bytesRead } = await file.read(Buffer.alloc(headerBytes), 0, headerBytes, 0);
    return buffer.subarray(0, bytesRead).toString('utf8').includes(`"session_id":"${sessionId}"`);
  } catch (error) {
    if (absent(error) || hasCode(error, 'EISDIR')) return false;
    throw error;
  }
}

/** What one pattern of {@link SessionFiles} matches now, in the order of the names. */
async function matches(
  directory: string,
  pattern: string,
  sessionId: string,
  since: number,
): Promise<string[]> {
  const parts = pattern.split('/');
  const last = parts.pop() ?? '';
  if (
    !isAbsolute(directory) ||
    !safeId.test(sessionId) ||
    [...parts, last].some((part) => part === '' || part === '.' || part === '..')
  )
    return [];
  /** The entries of `parent` that `part` names. */
  const inside = async (parent: string, part: string): Promise<string[]> => {
    const name = part.replaceAll(idMark, sessionId);
    if (!name.includes('*')) return (await exists(join(parent, name))) ? [join(parent, name)] : [];
    const text = name.replace(/[.+?^${}()|[\]\\]/gu, '\\$&').replaceAll('*', '.*');
    const pattern = new RegExp(`^${text}$`, 'su');
    return (await entries(parent))
      .filter((entry) => pattern.test(entry))
      .map((entry) => join(parent, entry));
  };
  const each = async (parents: string[], part: string): Promise<string[]> =>
    (await Promise.all(parents.map((parent) => inside(parent, part)))).flat();
  let parents = [directory];
  for (const part of parts) parents = await each(parents, part);
  if (last.includes(idMark)) return each(parents, last);
  // The name does not say whose file it is. Of the folders, only the changed ones can hold a new one.
  const recent = await Promise.all(parents.map((parent) => changedSince(parent, since)));
  const files = await each(
    parents.filter((_, index) => recent[index]),
    last,
  );
  // One at a time: a day can have hundreds, and each needs a file descriptor.
  const own: string[] = [];
  for (const path of files) if (await namesSession(path, sessionId)) own.push(path);
  return own;
}

/** The conversation of session `sessionId`, or undefined when it is not on disk. @internal */
export async function conversationPath(
  { directory, patterns }: SessionFiles,
  sessionId: string,
): Promise<string | undefined> {
  return (await matches(directory, patterns[0] ?? '', sessionId, 0)).at(0);
}

/** Everything on disk that belongs to a session which started at `since`. */
async function sessionPaths(
  { directory, patterns }: SessionFiles,
  sessionId: string,
  since: string,
): Promise<string[]> {
  const found: string[] = [];
  for (const pattern of patterns)
    found.push(...(await matches(directory, pattern, sessionId, Date.parse(since))));
  return [...new Set(found)];
}

/** What is on disk of an attempt's conversation. @internal */
export async function conversationPaths(attempt: AttemptRecord): Promise<string[]> {
  const { conversation, startedAt } = attempt;
  if (conversation === undefined) return [];
  const paths: string[] = [];
  for (const id of sessionIds(attempt))
    paths.push(...(await sessionPaths(conversation, id, startedAt)));
  return [...new Set(paths)];
}

/** The end of the name of the folder with a run's checkouts, which no other run has. */
const runFolder = /[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/u;

/**
 * Whether `directory` is named after the checkout of `attempt`, as the folder is in which Claude Code
 * keeps the conversations of one working directory.
 */
function namedAfterCheckout(directory: string, { worktree }: AttemptRecord): boolean {
  const run = worktree && runFolder.exec(basename(dirname(worktree.path)))?.[0];
  return run !== undefined && basename(directory).includes(run);
}

/**
 * Delete an attempt's conversation, and forget where it was. Returns the deleted paths. When a file
 * cannot be deleted it throws, and the attempt still says where the files are. A folder that is named
 * after the attempt's checkout goes too once it is empty, because the checkout does not stay.
 * @internal
 */
export async function deleteConversation(attempt: AttemptRecord): Promise<string[]> {
  const paths = await conversationPaths(attempt);
  for (const path of paths) await rm(path, { recursive: true, force: true });
  for (const directory of new Set(paths.map((path) => dirname(path))))
    // It stays while another session has files there.
    if (namedAfterCheckout(directory, attempt)) await rmdir(directory).catch(() => undefined);
  delete attempt.conversation;
  return paths;
}

/** How often a running session is looked at until its conversation exists, and afterwards. */
const firstLookMs = 100;
const laterLookMs = 5000;

/**
 * Let only the user read a conversation, while its program runs. A program can name its session
 * before it writes the file, and can add files later, so this looks again until `signal` aborts, and
 * once more then. A problem is no reason to fail the call: it is returned. @internal
 */
export async function keepPrivate(
  attempt: AttemptRecord,
  signal: AbortSignal,
): Promise<string | undefined> {
  const done = new Set<string>();
  try {
    for (;;) {
      const over = signal.aborted;
      for (const path of await conversationPaths(attempt))
        if (!done.has(path)) {
          await chmod(path, (await stat(path)).isDirectory() ? 0o700 : 0o600);
          done.add(path);
        }
      if (over) return undefined;
      await delay(done.size ? laterLookMs : firstLookMs, undefined, { signal }).catch(
        () => undefined,
      );
    }
  } catch (error) {
    return `Could not make the conversation of attempt ${String(attempt.attempt)} private: ${error instanceof Error ? error.message : String(error)}`;
  }
}
