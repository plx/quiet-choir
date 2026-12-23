import { lstat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { errorCode } from './checkpoint.js';
import { inspectLaunchLeftover, type LaunchLeftover } from './launch-leftovers.js';
import { defaultStateDir, projectCwd, projectStateDirectories, resolveStateDir } from './paths.js';
import { RunRefusedError } from './run-errors.js';
import { readRun, listRunIds, type ReadRunOptions, type RunRecord } from './store.js';

/** Another runs container that holds the missing run, and the project it belongs to. @internal */
export interface RunCandidate {
  readonly stateDir: string;
  readonly cwd: string;
}

/** At most this many candidate roots are reported for a missing run. @internal */
export const maxRunCandidates = 10;

/** Whether the container has a run record (directory or legacy file) for the ID, readable or not. @internal */
export async function holdsRun(stateDir: string, runId: string): Promise<boolean> {
  for (const path of [join(stateDir, runId, 'run.json'), join(stateDir, `${runId}.json`)])
    try {
      await lstat(path);
      return true;
    } catch {
      /* Absent or unreadable roots are simply not candidates. */
    }
  return false;
}

/**
 * Other roots that hold the run: every registered XDG project root and its legacy
 * `.quiet-choir/runs`, plus the default and legacy roots of the working directory's ancestors.
 * Read errors are ignored, so a candidate search never turns `run.not_found` into another code.
 * @internal
 */
export async function findRunCandidates(
  runId: string,
  searched: string,
  cwd?: string,
): Promise<RunCandidate[]> {
  const roots = new Map<string, string>();
  const add = (stateDir: string, project: string): void => {
    const root = resolve(stateDir);
    if (root !== resolve(searched) && !roots.has(root)) roots.set(root, project);
  };
  const registered = await projectStateDirectories().catch(() => ({ projects: [] }));
  for (const project of registered.projects) {
    add(project.stateDir, project.cwd);
    add(join(project.cwd, '.quiet-choir', 'runs'), project.cwd);
  }
  try {
    for (let directory = projectCwd(cwd); ; directory = dirname(directory)) {
      add(defaultStateDir(directory), directory);
      add(join(directory, '.quiet-choir', 'runs'), directory);
      if (dirname(directory) === directory) break;
    }
  } catch {
    /* An unresolvable working directory only narrows the search. */
  }
  const found: RunCandidate[] = [];
  for (const [stateDir, project] of roots)
    if (await holdsRun(stateDir, runId)) found.push({ stateDir, cwd: project });
  return found
    .sort((a, b) => (a.stateDir < b.stateDir ? -1 : a.stateDir > b.stateDir ? 1 : 0))
    .slice(0, maxRunCandidates);
}

/**
 * The sentence about the launch directory a start left without a record. Only a settled leftover
 * names `workflow rm`, which refuses one whose runner may still create the record.
 */
function leftoverHint({ runId, path, log, removable }: LaunchLeftover): string {
  const where = `${path}${log === null ? '' : ` (log ${log})`}`;
  return removable
    ? ` A start of run ${runId} failed before it had a record and left ${where}. In this state directory, workflow list shows it and workflow rm ${runId} removes it.`
    : ` A start of run ${runId} has no record yet and may still be running; its files are in ${where}.`;
}

/**
 * Explain a missing checkpoint with a bounded directory listing, any other roots holding it and the
 * leftover launch directory of a start that failed before its record. @internal
 */
export async function missingRunError(
  options: ReadRunOptions,
  cause?: unknown,
): Promise<RunRefusedError> {
  const stateDir = resolveStateDir(options);
  const ids = await listRunIds(stateDir).catch((error: unknown) => {
    throw unreadableRunError(options, error);
  });
  const available = ids.slice(0, 20);
  const candidates = await findRunCandidates(options.runId, stateDir, options.cwd).catch(
    (): RunCandidate[] => [],
  );
  const first = candidates[0];
  const found = first
    ? ` Found in ${first.stateDir} (project ${first.cwd}); rerun with --state-dir ${first.stateDir}.${candidates.length > 1 ? ` ${String(candidates.length - 1)} more in details.candidates.` : ''}`
    : '';
  // The hint is an extra: a directory that cannot be inspected never changes the refusal.
  const leftover = await inspectLaunchLeftover(stateDir, options.runId).catch(() => null);
  return new RunRefusedError(
    'run.not_found',
    options.runId,
    `Run ${options.runId} not found in ${stateDir} (${String(ids.length)} runs present${ids.length ? `: ${available.join(', ')}${ids.length > 20 ? ', …' : ''}` : ''}). --state-dir resolves against the current directory.${found}${leftover ? leftoverHint(leftover) : ''}`,
    {
      runId: options.runId,
      stateDir,
      available,
      count: ids.length,
      candidates: candidates.map((candidate) => ({ ...candidate })),
      ...(leftover
        ? {
            leftoverLaunch: {
              path: leftover.path,
              log: leftover.log,
              removable: leftover.removable,
            },
          }
        : {}),
    },
    { cause },
  );
}

/** Preserve filesystem/validation evidence without guessing a code from its message. @internal */
export function unreadableRunError(options: ReadRunOptions, cause: unknown): RunRefusedError {
  return new RunRefusedError(
    'run.unreadable',
    options.runId,
    cause instanceof Error ? cause.message : String(cause),
    { stateDir: resolveStateDir(options), filesystemCode: errorCode(cause) ?? null },
    { cause },
  );
}

/**
 * Read a run, or report it `absent` with the ENOENT that says so. Only a container without a record
 * file for the ID lacks the run: a record with a missing part, such as `run.json` without
 * `journal.jsonl`, is `run.unreadable`, like every other failed read. @internal
 */
export async function readHeldRun(
  options: ReadRunOptions,
): Promise<{ readonly run: RunRecord } | { readonly absent: unknown }> {
  for (let look = 0; ; look++)
    try {
      return { run: await readRun(options) };
    } catch (cause) {
      // A record newer than this build that it cannot parse is already a run.incompatible refusal.
      if (cause instanceof RunRefusedError) throw cause;
      if (errorCode(cause) === 'ENOENT') {
        if (!(await holdsRun(resolveStateDir(options), options.runId))) return { absent: cause };
        // The record may have been created or migrated after the failed read: read it once more.
        if (look === 0) continue;
      }
      throw unreadableRunError(options, cause);
    }
}

/** Typed read boundary for operations that require an existing checkpoint. @internal */
export async function readRequiredRun(options: ReadRunOptions): Promise<RunRecord> {
  const read = await readHeldRun(options);
  if ('absent' in read) throw await missingRunError(options, read.absent);
  return read.run;
}
