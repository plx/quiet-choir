import * as fs from 'node:fs/promises';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { listPendingRunsById } from '../src/workflow/runtime/inbox.js';
import { defaultStateDir, prepareStateDirectory } from '../src/workflow/runtime/paths.js';
import {
  findRunCandidates,
  maxRunCandidates,
  missingRunError,
  readRequiredRun,
} from '../src/workflow/runtime/read-required-run.js';
import { RunRefusedError } from '../src/workflow/runtime/run-errors.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof fs>();
  return { ...actual, lstat: vi.fn(actual.lstat) };
});
const actualFs = await vi.importActual<typeof fs>('node:fs/promises');

let root: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'choir-candidates-')));
  vi.stubEnv('XDG_STATE_HOME', join(root, 'xdg'));
  vi.stubEnv('QUIET_CHOIR_STATE_DIR', undefined);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

/** Register a project's default root and save a checkpoint marker for `runId` in it. */
async function registeredRun(project: string, runId: string): Promise<string> {
  const stateDir = defaultStateDir(project);
  await mkdir(project, { recursive: true });
  await prepareStateDirectory(stateDir, project);
  await mkdir(join(stateDir, runId), { recursive: true });
  await writeFile(join(stateDir, runId, 'run.json'), '{}');
  return stateDir;
}

async function refusal(promise: Promise<unknown>): Promise<RunRefusedError> {
  const error: unknown = await promise.catch((cause: unknown) => cause);
  if (!(error instanceof RunRefusedError))
    throw new Error(`Expected a refusal, got ${String(error)}`);
  return error;
}

describe('run.not_found candidates', () => {
  it('names the registered project root that holds the run when read from a subdirectory', async () => {
    const project = join(root, 'proj');
    const projectRoot = await registeredRun(project, 't2');
    const sub = join(project, 'sub');
    await mkdir(sub);
    const error = await refusal(readRequiredRun({ runId: 't2', cwd: sub }));
    expect(error.code).toBe('run.not_found');
    expect(error.details).toMatchObject({
      stateDir: defaultStateDir(sub),
      count: 0,
      available: [],
      candidates: [{ stateDir: projectRoot, cwd: project }],
    });
    expect(error.message).toContain(
      `Found in ${projectRoot} (project ${project}); rerun with --state-dir ${projectRoot}.`,
    );
  });

  it('finds a legacy .quiet-choir/runs checkpoint in an ancestor', async () => {
    const project = join(root, 'legacy');
    const legacy = join(project, '.quiet-choir', 'runs');
    await mkdir(legacy, { recursive: true });
    await writeFile(join(legacy, 'old.json'), '{}');
    const nested = join(project, 'a', 'b');
    await mkdir(nested, { recursive: true });
    const error = await refusal(readRequiredRun({ runId: 'old', cwd: nested }));
    expect(error.details).toMatchObject({ candidates: [{ stateDir: legacy, cwd: project }] });
  });

  it("finds a registered project's legacy root from an unrelated directory", async () => {
    const project = join(root, 'registered');
    await registeredRun(project, 'other-run');
    const legacy = join(project, '.quiet-choir', 'runs');
    await mkdir(join(legacy, 'moved'), { recursive: true });
    await writeFile(join(legacy, 'moved', 'run.json'), '{}');
    const elsewhere = join(root, 'elsewhere');
    await mkdir(elsewhere);
    const error = await refusal(readRequiredRun({ runId: 'moved', cwd: elsewhere }));
    expect(error.details).toMatchObject({ candidates: [{ stateDir: legacy, cwd: project }] });
  });

  it('keeps the message and reports no candidates when nothing holds the run', async () => {
    await registeredRun(join(root, 'proj'), 'present');
    const error = await refusal(readRequiredRun({ runId: 'absent', cwd: root }));
    expect(error.details).toMatchObject({ candidates: [] });
    expect(error.message).toMatch(/--state-dir resolves against the current directory\.$/u);
  });

  it('searches an explicit state directory first and never lists it as a candidate', async () => {
    const projectRoot = await registeredRun(join(root, 'proj'), 'r1');
    const explicit = join(root, 'explicit');
    const error = await refusal(readRequiredRun({ runId: 'r1', stateDir: explicit, cwd: root }));
    expect(error.details).toMatchObject({
      stateDir: explicit,
      candidates: [{ stateDir: projectRoot, cwd: join(root, 'proj') }],
    });
    const searched = await missingRunError({ runId: 'r1', stateDir: projectRoot, cwd: root });
    expect(searched.details).toMatchObject({ stateDir: projectRoot, candidates: [] });
  });

  it('caps and sorts the candidates', async () => {
    const roots: string[] = [];
    for (let index = 0; index < maxRunCandidates + 2; index++)
      roots.push(await registeredRun(join(root, `p${String(index).padStart(2, '0')}`), 'shared'));
    const found = await findRunCandidates('shared', join(root, 'none'), root);
    expect(found.map((candidate) => candidate.stateDir)).toEqual(roots.sort().slice(0, 10));
    const error = await refusal(readRequiredRun({ runId: 'shared', cwd: root }));
    expect(error.message).toContain(`${String(maxRunCandidates - 1)} more in details.candidates.`);
  });

  it('ignores an unreadable registry, so the code stays run.not_found', async () => {
    await writeFile(join(root, 'xdg'), 'not a directory');
    const error = await refusal(readRequiredRun({ runId: 'r1', stateDir: join(root, 's') }));
    expect(error.code).toBe('run.not_found');
    expect(error.details).toMatchObject({ candidates: [] });
  });
});

describe('a record with a missing part', () => {
  const time = '2026-01-01T00:00:00.000Z';
  /** A whole record of the first storage format, saved flat as `<id>.json`. */
  const flat = (id: string) =>
    JSON.stringify({
      formatVersion: 1,
      id,
      workflow: { name: 'example', version: '1', fingerprint: null },
      status: 'completed',
      cwd: '/',
      input: null,
      output: null,
      error: null,
      steps: {},
      createdAt: time,
      updatedAt: time,
    });
  let stateDir: string;
  beforeEach(async () => {
    stateDir = join(root, 'runs');
    await mkdir(join(stateDir, 'half'), { recursive: true });
  });
  /** Run `change` once, after the first failed read and before the look for a record file. */
  const afterFirstRead = (change: () => Promise<unknown>) =>
    vi.mocked(fs.lstat).mockImplementationOnce(async (path) => {
      await change();
      return actualFs.lstat(path);
    });

  it('is run.unreadable when run.json has no journal', async () => {
    await writeFile(join(stateDir, 'half', 'run.json'), '{}');
    const error = await refusal(readRequiredRun({ runId: 'half', stateDir }));
    expect(error.code).toBe('run.unreadable');
    expect(error.details).toEqual({ stateDir, filesystemCode: 'ENOENT' });
    expect(error.message).toContain(join(stateDir, 'half', 'journal.jsonl'));
  });

  it('is run.unreadable when a flat record names a missing backup', async () => {
    await writeFile(
      join(stateDir, 'old.json'),
      JSON.stringify({ formatVersion: 7, migrationPending: 1, id: 'old' }),
    );
    const error = await refusal(readRequiredRun({ runId: 'old', stateDir }));
    expect(error.code).toBe('run.unreadable');
    expect(error.details).toEqual({ stateDir, filesystemCode: 'ENOENT' });
  });

  it('is run.not_found when no record file exists', async () => {
    const error = await refusal(readRequiredRun({ runId: 'half', stateDir }));
    expect(error.code).toBe('run.not_found');
    expect(error.details).toMatchObject({ stateDir, count: 0, candidates: [] });
  });

  it('reads a record that appears after the first read', async () => {
    afterFirstRead(() => writeFile(join(stateDir, 'late.json'), flat('late')));
    await expect(readRequiredRun({ runId: 'late', stateDir })).resolves.toMatchObject({
      id: 'late',
      status: 'completed',
    });
    afterFirstRead(() => writeFile(join(stateDir, 'later.json'), flat('later')));
    await expect(listPendingRunsById({ stateDir, runIds: ['later'] })).resolves.toEqual({
      groups: [],
      found: ['later'],
    });
  });

  it('is run.not_found when a record with a missing part is removed meanwhile', async () => {
    await writeFile(join(stateDir, 'half', 'run.json'), '{}');
    vi.mocked(fs.lstat).mockImplementationOnce(async (path) => {
      const stats = await actualFs.lstat(path);
      await rm(join(stateDir, 'half'), { recursive: true });
      return stats;
    });
    const error = await refusal(readRequiredRun({ runId: 'half', stateDir }));
    expect(error.code).toBe('run.not_found');
  });
});

describe('the leftover launch directory of a failed start', () => {
  let stateDir: string;
  beforeEach(() => {
    stateDir = join(root, 'runs');
  });
  const base = 'Run left not found in';
  const details = () => ({
    runId: 'left',
    stateDir,
    available: [],
    count: 0,
    candidates: [],
  });
  /** `<stateDir>/left/launch/` with these files, last written `ageMs` ago. */
  async function launch(names: readonly string[], ageMs = 0): Promise<string> {
    const directory = join(stateDir, 'left', 'launch');
    await mkdir(directory, { recursive: true });
    const at = new Date(Date.now() - ageMs);
    for (const name of names) {
      await writeFile(join(directory, name), '');
      await fs.utimes(join(directory, name), at, at);
    }
    return directory;
  }
  const twoHours = 2 * 3_600_000;

  it('names a settled leftover and how to remove it, still as run.not_found', async () => {
    const directory = await launch(['1.log', '1.result.json'], twoHours);
    const error = await refusal(readRequiredRun({ runId: 'left', stateDir, cwd: root }));
    const [path, log] = [join(stateDir, 'left'), join(directory, '1.log')];
    expect(error.code).toBe('run.not_found');
    expect(error.message).toBe(
      `${base} ${stateDir} (0 runs present). --state-dir resolves against the current directory. A start of run left failed before it had a record and left ${path} (log ${log}). In this state directory, workflow list shows it and workflow rm left removes it.`,
    );
    expect(error.details).toEqual({
      ...details(),
      leftoverLaunch: { path, log, removable: true },
    });
  });

  it('does not suggest rm while the start may still be running', async () => {
    const directory = await launch(['1.log']);
    const error = await refusal(readRequiredRun({ runId: 'left', stateDir, cwd: root }));
    const [path, log] = [join(stateDir, 'left'), join(directory, '1.log')];
    expect(error.code).toBe('run.not_found');
    expect(error.message).toContain(
      `A start of run left has no record yet and may still be running; its files are in ${path} (log ${log}).`,
    );
    expect(error.message).not.toContain('workflow rm');
    expect(error.details).toMatchObject({ leftoverLaunch: { path, log, removable: false } });
  });

  it('names no log when the leftover has none', async () => {
    await launch(['1.result.json'], twoHours);
    const error = await refusal(readRequiredRun({ runId: 'left', stateDir, cwd: root }));
    expect(error.message).toContain(`left ${join(stateDir, 'left')}. In this state directory`);
    expect(error.details).toMatchObject({ leftoverLaunch: { log: null } });
  });

  it('keeps the message and details of an ID without one', async () => {
    await launch(['1.log', 'notes.txt'], twoHours);
    for (const runId of ['left', 'absent']) {
      const error = await refusal(readRequiredRun({ runId, stateDir, cwd: root }));
      expect(error.message).toBe(
        `Run ${runId} not found in ${stateDir} (0 runs present). --state-dir resolves against the current directory.`,
      );
      expect(error.details).toEqual({ ...details(), runId });
    }
  });
});
