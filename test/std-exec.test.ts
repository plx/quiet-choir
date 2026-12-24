// quiet-choir/std exec helpers (#588): json, git and committedArtifact against a real temporary Git
// repository, with an inert harness (none of these workflows calls an agent).
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, expectTypeOf, it } from 'vitest';
import {
  NodeProcessRunner,
  defineWorkflow,
  readRun,
  runWorkflow,
  z,
  ExecError,
  type ExecOptions,
  type Harness,
  type Settled,
  type WorkflowContext,
  type WorkflowDefinition,
  type ProcessRunner,
  type WriteFileResult,
} from '../src/index.js';
import * as std from '../src/std/index.js';
import { digest } from '../src/workflow/runtime/json.js';

const execute = promisify(execFile);
let root: string;
let repo: string;

const inert: Harness = {
  kind: 'std-exec-inert',
  invoke() {
    throw new Error('These workflows call no agent.');
  },
};

async function git(...args: string[]): Promise<string> {
  const identity = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid'];
  const { stdout } = await execute('git', [...identity, '-c', 'commit.gpgSign=false', ...args], {
    cwd: repo,
  });
  return stdout;
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'choir-std-exec-')));
  repo = join(root, 'repo');
  await mkdir(repo);
  await git('init', '--quiet');
  const hooks = join(root, 'empty-hooks');
  await mkdir(hooks);
  await git('config', '--local', 'core.hooksPath', hooks);
  await mkdir(join(root, 'outside'));
  await writeFile(join(repo, 'exists.md'), 'old\n');
  await symlink(join(root, 'outside'), join(repo, 'link'));
  await git('add', '--all');
  await git('commit', '--quiet', '-m', 'base');
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** A workflow whose body is `body`, run with a real process runner and runtime worktrees. */
function workflow<O>(
  output: z.ZodType<O>,
  body: (ctx: WorkflowContext) => Promise<O>,
): WorkflowDefinition<null, O> {
  return defineWorkflow({
    name: 'std-exec',
    version: '1',
    input: z.null(),
    output,
    run: (ctx) => body(ctx),
  });
}
const options = (runId: string) => ({
  runId,
  cwd: repo,
  stateDir: join(root, 'state'),
  fingerprint: 'std-exec-v1',
  input: null,
  harness: inert,
  processRunner: new NodeProcessRunner(),
  worktrees: { root: join(root, 'worktrees') },
});

it('json pretty-prints with two spaces', () => {
  expect(std.exec.json({ a: [1, 'b'] })).toBe('{\n  "a": [\n    1,\n    "b"\n  ]\n}');
});

it.each([[undefined], [() => 1], [Symbol('s')]])(
  'json refuses a value JSON.stringify cannot serialize to text (%s)',
  (value) => {
    expect(() => std.exec.json(value)).toThrow(new TypeError('Value is not JSON-serializable'));
  },
);

it('git returns complete stdout, and fails its step on output past the cap (#790)', async () => {
  const head = (await git('rev-parse', 'HEAD')).trim();
  const read = workflow(z.string(), (ctx) => std.exec.git(ctx, 'head', ['rev-parse', 'HEAD']));
  const result = await runWorkflow(read, options('git'));
  expect(result.output?.trim()).toBe(head);
  const capped = (maxOutputBytes: number) =>
    workflow(z.string(), (ctx) =>
      std.exec.git(ctx, 'head', ['rev-parse', 'HEAD'], { maxOutputBytes }),
    );
  const run = options('git-truncated');
  const refused = 'Step head (exec) failed: git exceeded its 8-byte output limit.';
  await expect(runWorkflow(capped(8), run)).rejects.toThrow(refused);
  const step = async () => (await readRun(run)).steps['head'];
  expect(await step()).toMatchObject({
    status: 'failed',
    output: null,
    attemptHistory: [{ errorKind: 'output-limit' }],
  });
  // The step is unfinished, so a resume runs Git again: with the same cap it fails again, and with
  // a larger one it returns everything.
  await expect(runWorkflow(capped(8), { ...run, resume: true })).rejects.toThrow(refused);
  const resumed = await runWorkflow(capped(4096), { ...run, resume: true });
  expect(resumed.output?.trim()).toBe(head);
  expect(await step()).toMatchObject({ status: 'completed', attempts: 3 });
});

it('git replays a step completed before overflow existed, and refuses a truncated one (#790)', async () => {
  const runner = (truncated: boolean, stdout: string): ProcessRunner => ({
    run: () =>
      Promise.resolve({ code: 0, signal: null, stdout, stderr: '', truncated, durationMs: 1 }),
  });
  const spawned: ProcessRunner = { run: () => Promise.reject(new Error('Git ran again')) };
  for (const truncated of [false, true]) {
    const run = { ...options(`git-saved-${String(truncated)}`), processRunner: spawned };
    let tail = true;
    // What the earlier helper recorded: a plain `ctx.exec`, which completes truncated.
    const saved = workflow(z.string(), async (ctx) => {
      if (!tail) return std.exec.git(ctx, 'log', ['log'], { maxOutputBytes: 1_000_000 });
      await ctx.exec('log', ['git', 'log'], { onError: 'throw' });
      throw new Error('tail');
    });
    await expect(
      runWorkflow(saved, { ...run, processRunner: runner(truncated, 'listing') }),
    ).rejects.toThrow('tail');
    tail = false;
    const resumed = runWorkflow(saved, { ...run, resume: true });
    if (truncated)
      await expect(resumed).rejects.toThrow(
        /Step log is saved with incomplete output, .* new step ID, or fork the run and invalidate the step\./u,
      );
    else expect((await resumed).output).toBe('listing');
  }
});

it('git names the reason that Git printed, and keeps the kind and diagnostics (#763)', async () => {
  let thrown: unknown;
  const missing = workflow(z.string(), async (ctx) => {
    try {
      return await std.exec.git(ctx, 'rev', ['rev-parse', '--verify', 'nope^{commit}']);
    } catch (error) {
      thrown = error;
      throw error;
    }
  });
  await expect(runWorkflow(missing, options('missing-revision'))).rejects.toThrow(
    'Step rev (exec) failed: Command exited with 128. stderr: fatal: Needed a single revision',
  );
  expect(thrown).toBeInstanceOf(ExecError);
  expect(thrown).toMatchObject({
    kind: 'process',
    diagnostics: { code: 128, started: true, stderrTail: 'fatal: Needed a single revision\n' },
  });
});

it('git always throws a failure, even when the options were widened to onError return', async () => {
  const widened: ExecOptions = { onError: 'return' };
  const failing = workflow(z.string(), async (ctx) => {
    try {
      await std.exec.git(ctx, 'missing', ['rev-parse', '--verify', 'refs/heads/none'], widened);
      return 'returned';
    } catch (error) {
      return error instanceof ExecError ? 'ExecError' : 'other';
    }
  });
  const failure = await runWorkflow(failing, options('git-widened-failure'));
  expect(failure.output).toBe('ExecError');
  const head = (await git('rev-parse', 'HEAD')).trim();
  const succeeding = workflow(z.string(), (ctx) =>
    std.exec.git(ctx, 'head', ['rev-parse', 'HEAD'], widened),
  );
  const result = await runWorkflow(succeeding, options('git-widened-success'));
  expect(result.output?.trim()).toBe(head);
});

it('committedArtifact writes a nested file, merges it into the checkout and returns the receipt', async () => {
  const content = '# Notes\n';
  const publish = workflow(
    z.object({
      path: z.string(),
      sha256: z.string(),
      bytes: z.number(),
      previousSha256: z.null(),
    }),
    async (ctx) => {
      const receipt = await std.exec.committedArtifact(ctx, 'docs/notes/out.md', content);
      return { ...receipt, previousSha256: null };
    },
  );
  const result = await runWorkflow(publish, options('publish'));
  expect(result.output).toEqual({
    path: join(repo, 'docs/notes/out.md'),
    sha256: createHash('sha256').update(content).digest('hex'),
    bytes: Buffer.byteLength(content),
    previousSha256: null,
  });
  expect(await readFile(join(repo, 'docs/notes/out.md'), 'utf8')).toBe(content);
  expect(await git('show', 'HEAD:docs/notes/out.md')).toBe(content);
  expect(await git('status', '--porcelain')).toBe('');
  expect(Object.keys(result.steps)).toEqual(
    expect.arrayContaining(['document', 'write', 'publish']),
  );
  // The write is identified by a versioned constant, not the library's callback text, so a release
  // that only reformats the helper keeps completed writes replayable.
  const write = (await readRun({ stateDir: join(root, 'state'), runId: 'publish' })).steps['write'];
  expect(write?.identity).not.toHaveProperty('callback');
  expect(write?.identity?.['version']).toBe(digest('committed-artifact/1'));
});

it('committedArtifact accepts a parent whose name only begins with two dots', async () => {
  const publish = workflow(z.number(), async (ctx) => {
    return (await std.exec.committedArtifact(ctx, '..generated/out.md', 'x')).bytes;
  });
  expect((await runWorkflow(publish, options('dotted'))).output).toBe(1);
  expect(await readFile(join(repo, '..generated/out.md'), 'utf8')).toBe('x');
});

it.each(['../x.md', '.git/x.md', '/abs/x.md', 'a\\b.md', 'a//b.md', './x.md', ''])(
  'committedArtifact refuses the path %j before any effect',
  async (path) => {
    const publish = workflow(z.null(), async (ctx) => {
      await std.exec.committedArtifact(ctx, path, 'x');
      return null;
    });
    await expect(runWorkflow(publish, options('bad-path'))).rejects.toThrow(
      'Use a repository-relative path without dot segments or .git',
    );
  },
);

it('committedArtifact refuses an existing file and a parent that escapes the checkout', async () => {
  const existing = workflow(z.null(), async (ctx) => {
    await std.exec.committedArtifact(ctx, 'exists.md', 'new\n');
    return null;
  });
  await expect(runWorkflow(existing, options('existing'))).rejects.toThrow(
    'Artifact exists.md already exists at HEAD; pass ifMatch to replace it',
  );
  expect(await readFile(join(repo, 'exists.md'), 'utf8')).toBe('old\n');
  const escaping = workflow(z.null(), async (ctx) => {
    await std.exec.committedArtifact(ctx, 'link/x.md', 'x');
    return null;
  });
  await expect(runWorkflow(escaping, options('escaping'))).rejects.toThrow(
    'Artifact parent escapes checkout',
  );
});

it.each(['C:/outside/file', 'C:outside', 'c:\\x', '/abs/file', 'z:'])(
  'committedArtifact refuses the absolute or drive-letter path %s before any effect',
  async (path) => {
    const refused = workflow(z.null(), async (ctx) => {
      await std.exec.committedArtifact(ctx, path, 'x');
      return null;
    });
    await expect(runWorkflow(refused, options('drive-path'))).rejects.toThrow(
      'Use a repository-relative path without dot segments or .git',
    );
    expect(await git('worktree', 'list', '--porcelain')).not.toContain('document');
    expect(await git('branch', '--list')).not.toContain('document');
  },
);

it('committedArtifact replays after a tail failure without writing again', async () => {
  const publish = workflow(z.string(), async (ctx) => {
    const receipt = await ctx.scope('notes', () =>
      std.exec.committedArtifact(ctx, 'notes.md', 'once\n'),
    );
    await ctx.step('tail', {
      input: null,
      schema: z.null(),
      run({ attempt }) {
        if (attempt === 1) throw new Error('Injected tail failure');
        return null;
      },
    });
    return receipt.sha256;
  });
  await expect(runWorkflow(publish, options('resume'))).rejects.toThrow('Injected tail failure');
  const result = await runWorkflow(publish, { ...options('resume'), resume: true });
  expect(result.status).toBe('completed');
  expect(result.steps['notes/write']?.attempts).toBe(1);
  expect(result.steps['notes/publish']?.attempts).toBe(1);
  expect(await readFile(join(repo, 'notes.md'), 'utf8')).toBe('once\n');
});

it('committedArtifact publishes beside a new file that the run wrote itself (#759)', async () => {
  const publish = workflow(z.string(), async (ctx) => {
    await ctx.writeFile('draft', 'docs/draft.md', 'draft\n', { ifMatch: null });
    return (await std.exec.committedArtifact(ctx, 'docs/final.md', 'final\n')).sha256;
  });
  expect((await runWorkflow(publish, options('beside'))).status).toBe('completed');
  expect(await git('show', 'HEAD:docs/final.md')).toBe('final\n');
  expect(await git('status', '--porcelain')).toBe('?? docs/draft.md\n');
  // The same file in the way is refused, and stays as it is.
  const collide = workflow(z.string(), async (ctx) => {
    await ctx.writeFile('draft', 'notes.md', 'draft\n', { ifMatch: null });
    return (await std.exec.committedArtifact(ctx, 'notes.md', 'final\n')).sha256;
  });
  await expect(runWorkflow(collide, options('collide'))).rejects.toThrow('Git merge failed');
  expect(await readFile(join(repo, 'notes.md'), 'utf8')).toBe('draft\n');
});

const hash = (content: string): string => createHash('sha256').update(content).digest('hex');
const head = async (): Promise<string> => (await git('rev-parse', 'HEAD')).trim();

/** Publish `content` to `path`, then fail once after the body, so a resume replays the outcome. */
function publishOnce(
  path: string,
  content: string,
  artifact?: std.exec.CommittedArtifactOptions,
): WorkflowDefinition<null, unknown> {
  return workflow(z.unknown(), async (ctx) => {
    const outcome = await std.exec.committedArtifact(ctx, path, content, artifact);
    await ctx.step('tail', {
      input: null,
      schema: z.null(),
      run({ attempt }) {
        if (attempt === 1) throw new Error('Injected tail failure');
        return null;
      },
    });
    return outcome;
  });
}

it.each([undefined, {}, { ifMatch: null }, { ifMatch: undefined, onError: 'throw' as const }])(
  'committedArtifact keeps the identity of a write without a baseline (%j)',
  async (artifact) => {
    const publish = workflow(z.unknown(), (ctx) =>
      std.exec.committedArtifact(ctx, 'notes.md', 'once\n', artifact),
    );
    await runWorkflow(publish, options('identity'));
    const write = (await readRun(options('identity'))).steps['write'];
    // Recorded with the helper as it was before `ifMatch` and `onError` existed (#789), so writes
    // completed by then still replay. `cwd` and `worktree` name temporary paths.
    expect(write?.identity).toMatchObject({
      input: 'ac1c73a2f2f2c80c0baf4887d57ca63ddab20f50944f9453785843a3223690eb',
      onError: 'a8ae35eaddff8b9970e3075d77d711798ddfa511a5391581aef83e1a8ebbf64f',
      schema: '199490fad0bd9dd1925ebbce2ed02f949ef0396fcbabcd41baa5ffa3b1ea49b2',
      version: 'caaa0e72519502405f124a8df379dfc74e5ce5a6e42f8236ab0b08b80a38faa3',
    });
    expect(Object.keys(write?.identity ?? {}).sort()).toEqual(
      ['cwd', 'input', 'kind', 'onError', 'schema', 'version', 'worktree'].sort(),
    );
  },
);

it('committedArtifact replaces the committed version that ifMatch names', async () => {
  const publish = publishOnce('exists.md', 'new\n', { ifMatch: hash('old\n') });
  await expect(runWorkflow(publish, options('replace'))).rejects.toThrow('Injected tail failure');
  expect(await readFile(join(repo, 'exists.md'), 'utf8')).toBe('new\n');
  expect(await git('show', 'HEAD:exists.md')).toBe('new\n');
  expect(await git('status', '--porcelain')).toBe('');
  const published = await head();
  // The replay keeps the baseline it found; it does not read the new file as another version.
  const result = await runWorkflow(publish, { ...options('replace'), resume: true });
  expect(result.output).toEqual({
    path: join(repo, 'exists.md'),
    sha256: hash('new\n'),
    bytes: 4,
    previousSha256: hash('old\n'),
  });
  expect(result.steps['write']?.attempts).toBe(1);
  expect(await head()).toBe(published);
});

it('committedArtifact with ifMatch accepts content that is already committed, as writeFile does', async () => {
  const before = await head();
  const publish = workflow(z.unknown(), (ctx) =>
    std.exec.committedArtifact(ctx, 'exists.md', 'old\n', { ifMatch: hash('older\n') }),
  );
  const result = await runWorkflow(publish, options('present'));
  expect(result.output).toMatchObject({ sha256: hash('old\n'), previousSha256: hash('old\n') });
  expect(await head()).toBe(before);
});

it.each([
  [
    'another version',
    'exists.md',
    `Artifact exists.md has sha256 ${hash('old\n')}, not the expected ${hash('x')}`,
  ],
  [
    'a missing file',
    'docs/absent.md',
    `Artifact docs/absent.md is missing, not the expected sha256 ${hash('x')}`,
  ],
  ['a symbolic link', 'link', 'Artifact link is not a regular file'],
])(
  'committedArtifact with ifMatch refuses %s and leaves the checkout alone',
  async (_name, path, message) => {
    const before = await head();
    const publish = workflow(z.unknown(), (ctx) =>
      std.exec.committedArtifact(ctx, path, 'new\n', { ifMatch: hash('x') }),
    );
    await expect(runWorkflow(publish, options('mismatch'))).rejects.toThrow(message);
    expect(await head()).toBe(before);
    expect(await git('status', '--porcelain')).toBe('');
    expect(await readFile(join(repo, 'exists.md'), 'utf8')).toBe('old\n');
  },
);

it.each(['', 'old', hash('x').toUpperCase(), `${hash('x')}\n`])(
  'committedArtifact refuses %j as ifMatch before any effect',
  async (ifMatch) => {
    const publish = workflow(z.unknown(), (ctx) =>
      std.exec.committedArtifact(ctx, 'exists.md', 'new\n', { ifMatch, onError: 'return' }),
    );
    const run = options('bad-baseline');
    await expect(runWorkflow(publish, run)).rejects.toThrow(
      'ifMatch must be null or a SHA-256 of 64 lowercase hexadecimal characters',
    );
    expect((await readRun(run)).steps).toEqual({});
  },
);

it("committedArtifact returns the receipt or the saved failure with onError: 'return'", async () => {
  const publish = workflow(z.unknown(), async (ctx) => {
    const settled = await std.exec.committedArtifact(ctx, 'notes.md', 'a', { onError: 'return' });
    expectTypeOf(settled).toEqualTypeOf<Settled<WriteFileResult>>();
    const thrown = await ctx.scope('again', () =>
      std.exec.committedArtifact(ctx, 'more.md', 'b', { ifMatch: null }),
    );
    expectTypeOf(thrown).toEqualTypeOf<WriteFileResult>();
    return [settled, thrown.previousSha256];
  });
  expect((await runWorkflow(publish, options('settled'))).output).toEqual([
    {
      ok: true,
      value: { path: join(repo, 'notes.md'), sha256: hash('a'), bytes: 1, previousSha256: null },
    },
    null,
  ]);
});

it.each([
  ['an existing file', {}, 'exists.md', /^Artifact exists\.md already exists at HEAD/u],
  ['another version', { ifMatch: hash('x') }, 'exists.md', /^Artifact exists\.md has sha256/u],
  ['a dirty checkout', {}, 'notes.md', /uncommitted|clean|dirty/iu],
] as const)(
  "committedArtifact settles %s with onError: 'return', and a resume replays it without Git",
  async (_name, artifact, path, message) => {
    if (path === 'notes.md') await writeFile(join(repo, 'exists.md'), 'edited\n');
    const publish = publishOnce(path, 'new\n', { ...artifact, onError: 'return' });
    await expect(runWorkflow(publish, options('settle'))).rejects.toThrow('Injected tail failure');
    // The cause goes away, and the saved failure stays the answer.
    await git('checkout', '--quiet', '--', '.');
    await git('rm', '--quiet', 'exists.md');
    await git('commit', '--quiet', '-m', 'remove');
    const removed = await head();
    const processRunner: ProcessRunner = {
      run(request) {
        throw new Error(`Unexpected command: ${JSON.stringify(request)}`);
      },
    };
    const result = await runWorkflow(publish, {
      ...options('settle'),
      processRunner,
      resume: true,
    });
    expect(result.output).toMatchObject({ ok: false, error: { attempts: 1 } });
    expect((result.output as { error: { message: string } }).error.message).toMatch(message);
    expect(await head()).toBe(removed);
  },
);
