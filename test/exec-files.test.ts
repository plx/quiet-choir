import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  realpath,
  rm,
  symlink,
  writeFile,
  stat,
} from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, vi } from 'vitest';
import {
  defineWorkflow,
  readRun,
  z,
  NodeProcessRunner,
  ExecError,
  ConfigurationError,
  HarnessError,
  WorkflowRunError,
  guardFile,
  writeAnswer,
  type WorkflowContext,
  type ProcessRunner,
  type ExecOptions,
  type ExecStepError,
  type ExecResult,
  type CapturedOutput,
  type Command,
} from '../src/index.js';
import { inspectRun } from '../src/workflow/loader/inspection.js';
import { formatRunSummary } from '../src/cli/inspection-view.js';
import { RehearsalHarness } from '../src/workflow/loader/rehearsal.js';
import { OutputCapture } from '../src/processes/capture.js';
import { FileEffectError, fileFailure } from '../src/workflow/runtime/file-error.js';
import { fileDigest } from '../src/workflow/runtime/files.js';
import { enableRealStorageSync } from './setup/durable-sync.js';
import { cappedHang } from './setup/hang.js';
import { it } from './setup/state-dir.js';

const definition = (run: (ctx: WorkflowContext) => Promise<unknown>) =>
  defineWorkflow({ name: 'exec-files', version: '1', input: z.null(), output: z.unknown(), run });
const setup = (cwd: string) => ({ cwd, stateDir: join(cwd, 'state'), runId: 'test', input: null });
const native = new NodeProcessRunner();
const reply = {
  code: 0,
  signal: null,
  stdout: 'hello',
  stderr: '',
  truncated: false,
  durationMs: 1,
};
const node = (code: string): Command => [process.execPath, '-e', code];

it('runs argv with literal metacharacters and supplies cwd, stdin, attempt, and engine environment', async ({
  cwd,
  runs,
}) => {
  const command = node(
    `let data='';process.stdin.on('data',c=>data+=c);process.stdin.on('end',()=>console.log(JSON.stringify({cwd:process.cwd(),env:process.env,input:data,args:process.argv.slice(1)})));`,
  );
  const run = await runs.run(
    definition(async (ctx) => {
      expect(ctx.cwd).toBe(cwd);
      await ctx.step('context', {
        input: null,
        schema: z.null(),
        run: (context) => {
          expect(context.cwd).toBe(cwd);
          return null;
        },
      });
      return ctx
        .within('scope')
        .exec.json('argv', [...(command as readonly [string, ...string[]]), '$(echo unsafe); *'], {
          schema: z.object({
            cwd: z.string(),
            env: z.record(z.string(), z.string()),
            input: z.string(),
            args: z.array(z.string()),
          }),
          env: { ONLY: 'present' },
          inheritEnv: false,
          input: 'private stdin',
        });
    }),
    { ...setup(cwd), processRunner: native },
  );
  expect(run.output).toMatchObject({
    cwd,
    input: 'private stdin',
    args: ['$(echo unsafe); *'],
    env: {
      ONLY: 'present',
      QUIET_CHOIR_IDEMPOTENCY_KEY: 'test/scope/argv',
      QUIET_CHOIR_RUN_ID: 'test',
      QUIET_CHOIR_STEP_ID: 'scope/argv',
      QUIET_CHOIR_ATTEMPT: '1',
    },
  });
  expect((run.output as { env: Record<string, string> }).env['HOME']).toBeUndefined();
  expect(run.steps['scope/argv']?.identity).not.toHaveProperty('timeoutMs');
});

it('keeps explicit env and stdin out of records when command output does not echo them', async ({
  cwd,
  runs,
}) => {
  const run = await runs.run(
    definition((ctx) =>
      ctx.exec('quiet', node(''), {
        env: { SECRET: 'env-secret-value' },
        input: 'stdin-secret-value',
      }),
    ),
    { ...setup(cwd), processRunner: native },
  );
  const record = JSON.stringify(run);
  expect(record).not.toContain('env-secret-value');
  expect(record).not.toContain('stdin-secret-value');
  expect(run.steps['quiet']?.exec).toMatchObject({ structured: false, inheritEnv: true });
});

it('saves failed exits and stderr tails, then resumes with raised execution policy', async ({
  cwd,
  runs,
}) => {
  let limits: ExecOptions = { timeoutMs: 3000, maxOutputBytes: 2048 };
  const workflow = definition((ctx) =>
    ctx.exec(
      'red',
      node(
        `process.stderr.write('x'.repeat(3000)+'TAIL');process.exitCode=process.env.QUIET_CHOIR_ATTEMPT==='1'?7:0;`,
      ),
      limits,
    ),
  );
  await expect(runs.run(workflow, { ...setup(cwd), processRunner: native })).rejects.toThrow(
    'Command exited with 7',
  );
  const before = await readRun(setup(cwd));
  expect(before.steps['red']).toMatchObject({
    status: 'failed',
    execError: { code: 7, truncated: true, stderrTail: 'x'.repeat(1020) + 'TAIL' },
  });
  expect(before.steps['red']?.attemptHistory?.[0]).toMatchObject({
    errorKind: 'process',
    execError: { code: 7 },
  });
  limits = { timeoutMs: 6000, maxOutputBytes: 8192, retry: { maxAttempts: 2 } };
  const after = await runs.run(workflow, { ...setup(cwd), processRunner: native, resume: true });
  expect(after.steps['red']?.fingerprint).toBe(before.steps['red']?.fingerprint);
  expect(after.steps['red']?.attemptHistory?.[1]?.policy).toMatchObject(limits);
  expect(after.steps['red']?.execError).toBeUndefined();
});

it('replays red-as-data and plain/json scoped results without a process adapter', async ({
  cwd,
  runs,
}) => {
  let fail = true;
  const invoke = vi.fn<ProcessRunner['run']>((request) =>
    Promise.resolve({
      ...reply,
      code: 9,
      stdout: request.schema ? '{"answer":42}' : 'red',
    }),
  );
  const workflow = definition(async (ctx) => {
    const red = await ctx.within('s').exec('red', ['fake'], { okExitCodes: 'any' });
    const json = await ctx.within('s').exec.json('json', ['fake'], {
      okExitCodes: 'any',
      schema: z.object({ answer: z.number() }),
    });
    if (fail) throw new Error('later');
    return { red, json };
  });
  await expect(
    runs.run(workflow, { ...setup(cwd), processRunner: { run: invoke } }),
  ).rejects.toThrow('later');
  fail = false;
  const run = await runs.run(workflow, { ...setup(cwd), resume: true });
  expect(run.output).toMatchObject({ red: { code: 9 }, json: { answer: 42 } });
  expect(run.steps['s/json']?.output).toEqual({ answer: 42 });
  expect(invoke).toHaveBeenCalledTimes(2);
});

it.for([
  'command',
  'cwd',
  'env',
  'input',
  'inheritEnv',
  'scrubEnv',
  'passEnv',
  'okExitCodes',
] as const)('rejects completed %s drift before executing', async (field, { cwd, runs }) => {
  let command: Command = ['fake'];
  let settings: ExecOptions = field === 'passEnv' ? { inheritEnv: false } : {};
  const invoke = vi.fn<ProcessRunner['run']>(() => Promise.resolve(reply));
  const workflow = definition(async (ctx) => {
    await ctx.exec('one', command, settings);
    throw new Error('later');
  });
  await expect(
    runs.run(workflow, { ...setup(cwd), processRunner: { run: invoke } }),
  ).rejects.toThrow('later');
  if (field === 'command') command = ['other'];
  else if (field === 'cwd') settings = { cwd: '..' };
  else if (field === 'env') settings = { env: { CHANGED: 'yes' } };
  else if (field === 'input') settings = { input: 'changed' };
  else if (field === 'inheritEnv') settings = { inheritEnv: false };
  else if (field === 'scrubEnv') settings = { scrubEnv: true };
  else if (field === 'passEnv') settings = { inheritEnv: false, passEnv: ['PATH'] };
  else settings = { okExitCodes: 'any' };
  await expect(
    runs.run(workflow, { ...setup(cwd), resume: true, processRunner: { run: invoke } }),
  ).rejects.toThrow('changed on a completed step');
  expect(invoke).toHaveBeenCalledTimes(1);
});

it('replays a completed command under larger policy and retries unfinished schema failures selectively', async ({
  cwd,
  runs,
}) => {
  let fail = true;
  let limits: ExecOptions = { timeoutMs: 1000, maxOutputBytes: 100 };
  const invoke = vi.fn<ProcessRunner['run']>((_request, call) =>
    Promise.resolve({
      ...reply,
      stdout: call.attempt === 1 ? 'invalid' : '{"ok":true}',
    }),
  );
  const workflow = definition(async (ctx) => {
    const result = await ctx.exec.json('json', ['fake'], {
      ...limits,
      retry: { maxAttempts: 2, on: ['schema'], delayMs: 0 },
      schema: z.object({ ok: z.boolean() }),
    });
    if (fail) throw new Error('later');
    return result;
  });
  await expect(
    runs.run(workflow, { ...setup(cwd), processRunner: { run: invoke } }),
  ).rejects.toThrow('later');
  const before = await readRun(setup(cwd));
  expect(before.steps['json']?.attemptHistory?.[0]).toMatchObject({
    errorKind: 'schema',
    execError: { stdoutTail: 'invalid' },
  });
  limits = { timeoutMs: 9000, maxOutputBytes: 1000 };
  fail = false;
  expect((await runs.run(workflow, { ...setup(cwd), resume: true })).output).toEqual({ ok: true });
  expect(invoke).toHaveBeenCalledTimes(2);
});

it('keeps the ends of a cut stream apart, without killing the command (#764)', async ({
  cwd,
  runs,
}) => {
  // Three bytes for each euro sign, so a cap can split one.
  const command = node(
    `process.stdout.write('HEAD'+'€'.repeat(5000)+'TAIL');process.stderr.write('warning');`,
  );
  const run = await runs.run(
    definition(async (ctx) => ({
      both: await ctx.exec('both', command, { maxOutputBytes: 8 }),
      head: await ctx.exec('head', command, { maxOutputBytes: 8, overflow: 'head' }),
      tail: await ctx.exec('tail', command, { maxOutputBytes: 8, overflow: 'tail' }),
      whole: await ctx.exec('whole', node("process.stdout.write('€')")),
      inner: await ctx.step('inner', {
        input: null,
        schema: z.json(),
        run: async ({ exec }) =>
          (await exec(command, { maxOutputBytes: 9, overflow: 'head' })) as never,
      }),
    })),
    { ...setup(cwd), processRunner: native },
  );
  // A split character is in neither end, and its bytes are counted with the omitted ones.
  const cut = { code: 0, truncated: true, stderr: 'warning' };
  expect(run.output).toMatchObject({
    both: { ...cut, stdout: { head: 'HEAD', tail: 'TAIL', omittedBytes: 15_000 } },
    head: { ...cut, stdout: { head: 'HEAD€', tail: '', omittedBytes: 15_001 } },
    tail: { ...cut, stdout: { head: '', tail: '€TAIL', omittedBytes: 15_001 } },
    whole: { stdout: '€', stderr: '', truncated: false },
    inner: { ...cut, stdout: { head: 'HEAD€', tail: '', omittedBytes: 15_001 } },
  });
  const saved = await readRun(setup(cwd));
  expect(saved.steps['both']?.output).toEqual((run.output as { both: unknown }).both);
  expect(saved.steps['inner']?.innerCommands?.commands[0]?.result?.stdout).toEqual({
    head: 'HEAD€',
    tail: '',
    omittedBytes: 15_001,
  });
  // What is kept is policy: neither the mode nor the cap is identity.
  expect(saved.steps['both']?.identity).not.toHaveProperty('overflow');
});

it('keeps the ends of a failed command apart, and says how much is missing (#764)', async ({
  cwd,
  runs,
}) => {
  const run = await runs.run(
    definition(async (ctx) => ({
      // The capture is cut, so nothing is known about the text between its ends.
      cut: await ctx.exec(
        'cut',
        node(`process.stderr.write('HEAD'+'.'.repeat(5000)+'TAIL');process.exitCode=3`),
        { maxOutputBytes: 8, onError: 'return' },
      ),
      // The capture is complete, but the saved failure keeps only its ends.
      long: await ctx.exec(
        'long',
        node(`process.stdout.write('a'.repeat(5000));process.exitCode=3`),
        { onError: 'return' },
      ),
      json: await ctx.exec.json('json', node(`process.stdout.write('"'+'j'.repeat(5000)+'"')`), {
        maxOutputBytes: 3000,
        schema: z.string(),
        onError: 'return',
      }),
    })),
    { ...setup(cwd), processRunner: native },
  );
  const output = run.output as unknown as Record<'cut' | 'long' | 'json', { error: ExecStepError }>;
  expect(output.cut.error).toMatchObject({
    message: 'Command exited with 3. stderr: HEAD … TAIL',
    stderrHead: 'HEAD',
    stderrTail: 'TAIL',
    stderrOmittedBytes: 5000,
    truncated: true,
  });
  expect(output.cut.error).not.toHaveProperty('stdoutOmittedBytes');
  expect(output.long.error).toMatchObject({ stdoutOmittedBytes: 2952, truncated: false });
  // The command was stopped at the cap, so this counts what it had printed by then.
  const { kind, stdoutHead, stdoutTail, stdoutOmittedBytes = 0 } = output.json.error;
  expect({ kind, head: stdoutHead?.length, tail: stdoutTail?.length }).toEqual({
    kind: 'output-limit',
    head: 1024,
    tail: 1024,
  });
  expect(stdoutOmittedBytes).toBeGreaterThan(3000 - 2048);
});

it('never splits a character at the ends that a failure keeps (#764)', () => {
  const kept = (stdout: CapturedOutput) =>
    new ExecError('m', 'process', {
      code: 1,
      signal: null,
      stdout,
      stderr: '',
      truncated: typeof stdout !== 'string',
      durationMs: 1,
    }).diagnostics;
  // Every emoji is two code units and four bytes, and the letter puts each pair at an odd index.
  const [before, after] = [`a${'😀'.repeat(3000)}`, `${'😀'.repeat(3000)}a`];
  const [head, tail] = [`a${'😀'.repeat(511)}`, `${'😀'.repeat(511)}a`];
  // Cut in the head, cut in the tail, and both, from one text and from two captured ends.
  expect(kept(before)).toMatchObject({
    stdoutHead: head,
    stdoutTail: '😀'.repeat(512),
    stdoutOmittedBytes: 4 * (3000 - 511 - 512),
  });
  expect(kept(after)).toMatchObject({
    stdoutHead: '😀'.repeat(512),
    stdoutTail: tail,
    stdoutOmittedBytes: 4 * (3000 - 512 - 511),
  });
  expect(kept({ head: before, tail: after, omittedBytes: 10 })).toMatchObject({
    stdoutHead: head,
    stdoutTail: tail,
    stdoutOmittedBytes: 10 + 2 * 4 * (3000 - 511),
  });
  // A character that the tail gives up is still in the head when there is room for it.
  const short = kept(`${'😀'.repeat(600)}a`);
  expect(`${short.stdoutHead ?? ''}${short.stdoutTail}`).toBe(`${'😀'.repeat(600)}a`);
  expect(short).not.toHaveProperty('stdoutOmittedBytes');
});

it("fails a plain command past its cap under overflow: 'fail', and a larger cap reruns it (#790)", async ({
  cwd,
  runs,
}) => {
  const listing = node("process.stdout.write('S'+'x'.repeat(5000))");
  const chunk = { overflow: 'fail', maxOutputBytes: 400 } as const;
  let settings: { readonly overflow: 'fail'; readonly maxOutputBytes: number } = chunk;
  const workflow = definition(async (ctx) => {
    const settled = await ctx.exec('settled', listing, { ...chunk, onError: 'return' });
    const inner = await ctx.step('inner', {
      input: null,
      schema: z.json(),
      run: async ({ exec }) => (await exec(listing, { ...chunk, onError: 'return' })) as never,
    });
    const listed = await ctx.exec('listed', listing, settings);
    return { settled, inner, listed: listed.stdout.length };
  });
  const limited = `${process.execPath} exceeded its 400-byte output limit.`;
  await expect(runs.run(workflow, { ...setup(cwd), processRunner: native })).rejects.toThrow(
    `Step listed (exec) failed: ${limited}`,
  );
  expect((await readRun(setup(cwd))).steps['listed']).toMatchObject({
    status: 'failed',
    output: null,
    execError: { truncated: true, started: true },
  });
  // The cap and the mode are policy: neither is recorded, and neither refuses a resume.
  settings = { overflow: 'fail', maxOutputBytes: 8192 };
  const resumed = await runs.run(workflow, {
    ...setup(cwd),
    resume: true,
    processRunner: native,
  });
  const failure = { ok: false, error: { kind: 'output-limit', message: limited, truncated: true } };
  expect(resumed.output).toMatchObject({ settled: failure, inner: failure, listed: 5001 });
  expect(resumed.steps['listed']?.exec).not.toHaveProperty('overflow');
  expect(resumed.steps['listed']?.identity).not.toHaveProperty('overflow');
});

it('keeps truncating by default, retries an overflow, and refuses a truncated result under fail (#790, #764)', async ({
  cwd,
  runs,
}) => {
  const captures: string[] = [];
  let complete = false;
  // A custom runner can also return an incomplete capture instead of failing.
  const processRunner: ProcessRunner = {
    run: (request) => {
      captures.push(request.capture);
      return Promise.resolve({ ...reply, truncated: !complete });
    },
  };
  let mode: Pick<ExecOptions, 'overflow'> = {};
  let tail = true;
  const workflow = definition(async (ctx) => {
    const { truncated } = await ctx.exec('plain', ['fake'], mode);
    if (tail) throw new Error('tail');
    return truncated;
  });
  await expect(runs.run(workflow, { ...setup(cwd), processRunner })).rejects.toThrow('tail');
  tail = false;
  mode = { overflow: 'fail' };
  // `fail` returns plain strings, so it never returns what a truncating call saved.
  await expect(runs.run(workflow, { ...setup(cwd), processRunner, resume: true })).rejects.toThrow(
    /Step plain is saved with incomplete output, .* new step ID, or fork the run and invalidate/u,
  );
  expect((await readRun(setup(cwd))).steps['plain']?.status).toBe('completed');
  mode = { overflow: 'head' };
  const resumed = await runs.run(workflow, { ...setup(cwd), processRunner, resume: true });
  expect(resumed.output).toBe(true);
  expect(captures).toEqual(['truncate']);

  const failing = definition((ctx) =>
    ctx.exec('retried', ['fake'], {
      overflow: 'fail',
      retry: { maxAttempts: 2, delayMs: 0, on: ['output-limit'] },
    }),
  );
  const run = { ...setup(cwd), runId: 'retried', processRunner };
  await expect(runs.run(failing, run)).rejects.toThrow('Command output is incomplete.');
  expect(captures).toEqual(['truncate', 'error', 'error']);
  const step = (await readRun(run)).steps['retried'];
  expect(step?.attemptHistory).toMatchObject([
    { errorKind: 'output-limit', failureOrigin: 'other' },
    { errorKind: 'output-limit', failureOrigin: 'other' },
  ]);
  complete = true;
  expect((await runs.run(failing, { ...run, resume: true })).status).toBe('completed');

  for (const overflow of ['truncate', 'head', 'tail'] as const) {
    const json = definition((ctx) =>
      ctx.exec.json('json', ['fake'], { schema: z.string(), overflow }),
    );
    await expect(runs.run(json, { ...run, runId: `json-${overflow}` })).rejects.toThrow(
      `Exec overflow: '${overflow}' is for plain commands; exec.json never truncates.`,
    );
  }
  expect(captures).toHaveLength(4);
});

it('rejects json output overflow and truncated fixture output with output-limit diagnostics', async ({
  cwd,
  runs,
}) => {
  const workflow = definition((ctx) =>
    ctx.exec.json('large', node(`console.log(JSON.stringify({large:'x'.repeat(20000)}));`), {
      maxOutputBytes: 80,
      schema: z.object({ large: z.string() }),
    }),
  );
  await expect(runs.run(workflow, { ...setup(cwd), processRunner: native })).rejects.toThrow(
    'output limit',
  );
  expect((await readRun(setup(cwd))).steps['large']?.attemptHistory?.[0]?.errorKind).toBe(
    'output-limit',
  );
  await expect(
    runs.run(workflow, {
      ...setup(cwd),
      runId: 'fixture',
      processRunner: {
        run: () => Promise.resolve({ ...reply, truncated: true, stdout: '{"large":"valid"}' }),
      },
    }),
  ).rejects.toThrow('truncated');
});

it('records ExecOptions.meta on the step, outside identity and policy, and rejects non-JSON labels', async ({
  cwd,
  runs,
}) => {
  const runner: ProcessRunner = {
    run: () => Promise.resolve({ ...reply, stdout: '{"ok":true}' }),
  };
  const labelled = (meta: ExecOptions['meta'], tail = false) =>
    definition(async (ctx) => {
      const value = await ctx.exec.json('read', ['gh', 'api', 'graphql'], {
        schema: z.object({ ok: z.boolean() }),
        ...(meta === undefined ? {} : { meta }),
      });
      if (tail) throw new Error('Injected tail failure');
      return value;
    });
  const github = { integration: 'github', op: 'pr.view' };
  const labelledRun = await runs.run(labelled(github), {
    ...setup(cwd),
    runId: 'labelled',
    processRunner: runner,
  });
  const other = await runs.run(labelled({ integration: 'other', nested: [1, null] }), {
    ...setup(cwd),
    runId: 'other',
    processRunner: runner,
  });
  const plain = await runs.run(labelled(undefined), {
    ...setup(cwd),
    runId: 'plain',
    processRunner: runner,
  });
  expect(labelledRun.steps['read']?.meta).toEqual(github);
  expect(other.steps['read']?.meta).toEqual({ integration: 'other', nested: [1, null] });
  expect(plain.steps['read']).not.toHaveProperty('meta');
  for (const run of [other, plain]) {
    expect(run.steps['read']?.fingerprint).toBe(labelledRun.steps['read']?.fingerprint);
    expect(run.steps['read']?.identity).toEqual(labelledRun.steps['read']?.identity);
  }
  expect(JSON.stringify(labelledRun.steps['read']?.attemptHistory)).not.toContain('github');
  const inspected = await inspectRun({ ...setup(cwd), runId: 'labelled' });
  expect(formatRunSummary(inspected.summary)).toContain('completed read  github.pr.view');
  // A changed label never refuses a resume: the completed command replays.
  let calls = 0;
  const counting: ProcessRunner = {
    run: (request, invocation) => {
      calls++;
      return runner.run(request, invocation);
    },
  };
  await expect(
    runs.run(labelled(github, true), { ...setup(cwd), runId: 'relabel', processRunner: counting }),
  ).rejects.toThrow('Injected tail failure');
  await expect(
    runs.run(labelled({ integration: 'renamed' }, true), {
      ...setup(cwd),
      runId: 'relabel',
      processRunner: counting,
      resume: true,
    }),
  ).rejects.toThrow('Injected tail failure');
  expect(calls).toBe(1);
  for (const [index, meta] of [
    { op: () => 'x' },
    { op: Number.NaN },
    'github',
    { nested: { value: undefined } },
  ].entries())
    await expect(
      runs.run(labelled(meta as unknown as ExecOptions['meta']), {
        ...setup(cwd),
        runId: `bad-${String(index)}`,
        processRunner: counting,
      }),
    ).rejects.toThrow();
  expect(calls).toBe(1);
});

it('flags an explicit shell and its diagnostics in inspect without counting it as agent usage', async ({
  cwd,
  runs,
}) => {
  await expect(
    runs.run(
      definition((ctx) => ctx.exec('shell', { shell: 'echo diagnostic >&2; exit 3' })),
      { ...setup(cwd), processRunner: native },
    ),
  ).rejects.toThrow('Command exited');
  const inspected = await inspectRun(setup(cwd));
  expect(formatRunSummary(inspected.summary)).toContain('[SHELL]');
  expect(formatRunSummary(inspected.summary)).toContain('diagnostic');
  expect(inspected.summary.usage.attempts).toBe(0);
  expect(inspected.summary.steps[0]?.exec?.command).toEqual({
    shell: 'echo diagnostic >&2; exit 3',
  });
});

it('requires an adapter only for live work and does not hide ignored structured failures', async ({
  cwd,
  runs,
}) => {
  const missingAdapter: unknown = await runs
    .run(
      definition((ctx) => ctx.exec('one', ['fake'])),
      setup(cwd),
    )
    .catch((error: unknown) => error);
  expect(missingAdapter).toBeInstanceOf(WorkflowRunError);
  if (!(missingAdapter instanceof WorkflowRunError)) throw missingAdapter;
  expect(missingAdapter.cause).toBeInstanceOf(ConfigurationError);
  expect((missingAdapter.cause as Error).message).toContain('No process adapter');
  const run = vi.fn<ProcessRunner['run']>(() => Promise.resolve({ ...reply, stdout: 'not json' }));
  await expect(
    runs.run(
      definition((ctx) => {
        void ctx.exec.json('ignored', ['fake'], { schema: z.number() });
        return Promise.resolve(1);
      }),
      { ...setup(cwd), runId: 'ignored', processRunner: { run } },
    ),
  ).rejects.toThrow();
  expect((await readRun({ ...setup(cwd), runId: 'ignored' })).steps['ignored']?.status).toBe(
    'failed',
  );
});

it('treats a missing process adapter as fatal inside a settled map instead of settling fallback data', async ({
  cwd,
  runs,
}) => {
  // Mirrors the settled-map hazard from the review thread: ctx.exec must reject the whole run
  // instead of letting the map journal a fallback item and complete.
  const mapError: unknown = await runs
    .run(
      definition((ctx) =>
        ctx.map('items', [0], { concurrency: 1, onError: 'return' }, () =>
          ctx.exec('cmd', ['fake']),
        ),
      ),
      { ...setup(cwd), runId: 'settled-map' },
    )
    .catch((error: unknown) => error);
  expect(mapError).toBeInstanceOf(WorkflowRunError);
  if (!(mapError instanceof WorkflowRunError)) throw mapError;
  expect(mapError.cause).toBeInstanceOf(ConfigurationError);
  expect(
    (await readRun({ ...setup(cwd), runId: 'settled-map' })).maps?.['items']?.items[0]?.status,
  ).toBe('running');
});

it('rejects nested commands and reserved environment keys before spawning', async ({
  cwd,
  runs,
}) => {
  const run = vi.fn<ProcessRunner['run']>(() => Promise.resolve(reply));
  await expect(
    runs.run(
      definition((ctx) =>
        ctx.step('outer', {
          input: null,
          schema: z.unknown(),
          run: () => ctx.exec('nested', ['fake']),
        }),
      ),
      { ...setup(cwd), processRunner: { run } },
    ),
  ).rejects.toThrow('Nested durable');
  await expect(
    runs.run(
      definition((ctx) => ctx.exec('invalid', ['fake'], { env: { QUIET_CHOIR_ATTEMPT: 'spoof' } })),
      { ...setup(cwd), runId: 'reserved', processRunner: { run } },
    ),
  ).rejects.toThrow('reserved');
  expect(run).not.toHaveBeenCalled();
});

describe('host agent-session scrub (scrubEnv)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });
  const host = {
    CLAUDECODE: '1',
    CLAUDE_CODE_ENTRYPOINT: 'cli',
    CODEX_THREAD_ID: 'thread-1',
    TRACEPARENT: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01',
    EXTRA_SESSION_MARKER: 'extra',
    ANTHROPIC_API_KEY: 'sk-fixture',
    CLAUDE_CODE_OAUTH_TOKEN: 'oauth-fixture',
    CLAUDE_CODE_USE_BEDROCK: '1',
    CODEX_HOME: '/fixture/codex-home',
    UNRELATED_SETTING: 'kept',
  };
  const printEnv = node('process.stdout.write(JSON.stringify(process.env))');
  const envSchema = z.record(z.string(), z.string());

  it('removes host session variables, keeps the rest, applies env last and delivers run metadata', async ({
    cwd,
    runs,
  }) => {
    for (const [name, value] of Object.entries(host)) vi.stubEnv(name, value);
    const run = await runs.run(
      definition(async (ctx) => ({
        scrubbed: await ctx.exec.json('scrubbed', printEnv, {
          schema: envSchema,
          scrubEnv: ['EXTRA_SESSION_MARKER'],
          env: { CLAUDECODE: 'explicit' },
        }),
        builtin: await ctx.exec.json('builtin', printEnv, { schema: envSchema, scrubEnv: true }),
        inherited: await ctx.exec.json('inherited', printEnv, { schema: envSchema }),
      })),
      { ...setup(cwd), processRunner: native },
    );
    const output = run.output as Record<
      'scrubbed' | 'builtin' | 'inherited',
      Record<string, string>
    >;
    const { scrubbed, builtin, inherited } = output;
    for (const name of ['CLAUDE_CODE_ENTRYPOINT', 'CODEX_THREAD_ID', 'TRACEPARENT']) {
      expect(scrubbed, name).not.toHaveProperty(name);
      expect(builtin, name).not.toHaveProperty(name);
    }
    expect(builtin).not.toHaveProperty('CLAUDECODE');
    // The explicit overlay applies after the scrub, so it can restore a scrubbed name.
    expect(scrubbed['CLAUDECODE']).toBe('explicit');
    // An extra exact name is removed only where it was requested.
    expect(scrubbed).not.toHaveProperty('EXTRA_SESSION_MARKER');
    expect(builtin['EXTRA_SESSION_MARKER']).toBe('extra');
    for (const environment of [scrubbed, builtin]) {
      expect(environment).toMatchObject({
        ANTHROPIC_API_KEY: 'sk-fixture',
        CLAUDE_CODE_OAUTH_TOKEN: 'oauth-fixture',
        CLAUDE_CODE_USE_BEDROCK: '1',
        CODEX_HOME: '/fixture/codex-home',
        UNRELATED_SETTING: 'kept',
      });
      expect(environment['PATH']).toBe(process.env['PATH']);
    }
    expect(scrubbed).toMatchObject({
      QUIET_CHOIR_IDEMPOTENCY_KEY: 'test/scrubbed',
      QUIET_CHOIR_RUN_ID: 'test',
      QUIET_CHOIR_STEP_ID: 'scrubbed',
      QUIET_CHOIR_ATTEMPT: '1',
    });
    expect(builtin['QUIET_CHOIR_STEP_ID']).toBe('builtin');
    // Without scrubEnv the full host environment is still inherited.
    expect(inherited).toMatchObject(host);
    // Only the requested extra names are recorded, never host values or the removed names.
    expect(run.steps['scrubbed']?.exec?.scrubEnv).toEqual(['EXTRA_SESSION_MARKER']);
    expect(run.steps['builtin']?.exec?.scrubEnv).toEqual([]);
    expect(run.steps['inherited']?.exec).not.toHaveProperty('scrubEnv');
    const saved = JSON.stringify((await readRun(setup(cwd))).steps['scrubbed']);
    expect(saved).not.toContain('CODEX_THREAD_ID');
    expect(saved).not.toContain('thread-1');
  });

  it('replays a completed scrubbed command without a process runner', async ({ cwd, runs }) => {
    const invoke = vi.fn<ProcessRunner['run']>(() => Promise.resolve(reply));
    let fail = true;
    const workflow = definition(async (ctx) => {
      const result = await ctx.exec('one', ['fake'], { scrubEnv: ['B_NAME', 'A_NAME', 'B_NAME'] });
      if (fail) throw new Error('later');
      return result.stdout;
    });
    await expect(
      runs.run(workflow, { ...setup(cwd), processRunner: { run: invoke } }),
    ).rejects.toThrow('later');
    expect(invoke.mock.calls[0]?.[0].scrubEnv).toEqual(['A_NAME', 'B_NAME']);
    fail = false;
    const run = await runs.run(workflow, { ...setup(cwd), resume: true });
    expect(run.output).toBe('hello');
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('rejects scrubEnv with inheritEnv: false and malformed names before spawning', async ({
    cwd,
    runs,
  }) => {
    const run = vi.fn<ProcessRunner['run']>(() => Promise.resolve(reply));
    for (const [index, [settings, message]] of (
      [
        [{ scrubEnv: true, inheritEnv: false }, 'cannot be combined with inheritEnv: false'],
        [{ scrubEnv: [], inheritEnv: false }, 'cannot be combined with inheritEnv: false'],
        [{ scrubEnv: ['NOT-VALID'] }, 'Invalid environment variable name to scrub'],
        [{ scrubEnv: ['1START'] }, 'Invalid environment variable name to scrub'],
      ] as const
    ).entries())
      await expect(
        runs.run(
          definition((ctx) => ctx.exec('invalid', ['fake'], settings as ExecOptions)),
          { ...setup(cwd), runId: `invalid-${String(index)}`, processRunner: { run } },
        ),
      ).rejects.toThrow(message);
    expect(run).not.toHaveBeenCalled();
  });
});

describe('host variables passed by name (passEnv, #792)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });
  const names = ['PATH', 'QC_PASSED', 'QC_OVERLAID', 'QC_MISSING', 'toString'];
  const minimal: ExecOptions = { inheritEnv: false, passEnv: names };
  const printEnv = node('process.stdout.write(JSON.stringify(process.env))');
  const envSchema = z.record(z.string(), z.string());
  const stubHost = (value: string) => {
    vi.stubEnv('QC_PASSED', value);
    vi.stubEnv('QC_OVERLAID', 'host');
    vi.stubEnv('QC_UNNAMED', 'host-only');
    vi.stubEnv('QC_MISSING', undefined);
  };

  it('delivers exactly the named host variables, the overlay on top and the run metadata', async ({
    cwd,
    runs,
  }) => {
    stubHost('host-value');
    const run = await runs.run(
      definition((ctx) =>
        ctx.exec.json('env', printEnv, {
          ...minimal,
          schema: envSchema,
          env: { QC_OVERLAID: 'overlay', QC_ADDED: 'added' },
        }),
      ),
      { ...setup(cwd), processRunner: native },
    );
    const output = run.output as Record<string, string>;
    // macOS adds this one to every child.
    delete output['__CF_USER_TEXT_ENCODING'];
    expect(output).toEqual({
      PATH: process.env['PATH'],
      QC_PASSED: 'host-value',
      QC_OVERLAID: 'overlay',
      QC_ADDED: 'added',
      QUIET_CHOIR_IDEMPOTENCY_KEY: 'test/env',
      QUIET_CHOIR_RUN_ID: 'test',
      QUIET_CHOIR_STEP_ID: 'env',
      QUIET_CHOIR_ATTEMPT: '1',
    });
  });

  it('reuses a completed command after a passed value changed, refuses a changed list, and records no value', async ({
    cwd,
    runs,
  }) => {
    stubHost('secret-host-value');
    let settings: ExecOptions = minimal;
    const workflow = definition(async (ctx) => {
      await ctx.exec('one', node(''), settings);
      if (tail) throw new Error('later');
      return 'done';
    });
    let tail = true;
    await expect(runs.run(workflow, { ...setup(cwd), processRunner: native })).rejects.toThrow(
      'later',
    );
    const saved = await readRun(setup(cwd));
    expect(saved.steps['one']?.exec?.passEnv).toEqual([...names].sort());
    expect(JSON.stringify(saved)).not.toContain('secret-host-value');
    expect(JSON.stringify((await inspectRun(setup(cwd))).summary)).not.toContain(
      'secret-host-value',
    );

    tail = false;
    vi.stubEnv('QC_PASSED', 'another-value');
    const spawned = vi.fn<ProcessRunner['run']>();
    const resume = () =>
      runs.run(workflow, { ...setup(cwd), resume: true, processRunner: { run: spawned } });
    for (const passEnv of [['PATH'], [...names, 'HOME'], []]) {
      settings = { ...minimal, passEnv };
      await expect(resume()).rejects.toThrow('passEnv changed on a completed step');
    }
    settings = { ...minimal, passEnv: [...names].reverse() };
    expect((await resume()).output).toBe('done');
    expect(spawned).not.toHaveBeenCalled();
  });

  it('rejects passEnv with the inherited environment, malformed names and reserved names before spawning', async ({
    cwd,
    runs,
  }) => {
    const run = vi.fn<ProcessRunner['run']>(() => Promise.resolve(reply));
    const invalid = 'Invalid or reserved environment variable name to pass';
    for (const [index, [settings, message]] of (
      [
        [{ passEnv: ['PATH'] }, 'Exec passEnv requires inheritEnv: false'],
        [{ passEnv: ['PATH'], inheritEnv: true }, 'Exec passEnv requires inheritEnv: false'],
        [{ passEnv: ['A=B'], inheritEnv: false }, invalid],
        [{ passEnv: ['1START'], inheritEnv: false }, invalid],
        [{ passEnv: ['QUIET_CHOIR_RUN_ID'], inheritEnv: false }, invalid],
      ] as const
    ).entries())
      await expect(
        runs.run(
          definition((ctx) => ctx.exec('invalid', ['fake'], settings)),
          { ...setup(cwd), runId: `invalid-${String(index)}`, processRunner: { run } },
        ),
      ).rejects.toThrow(message);
    expect(run).not.toHaveBeenCalled();
    // An empty list asks for nothing, so it is allowed anywhere and is not part of the request.
    await runs.run(
      definition((ctx) => ctx.exec('none', ['fake'], { passEnv: [] })),
      { ...setup(cwd), runId: 'none', processRunner: { run } },
    );
    expect(run.mock.calls[0]?.[0]).not.toHaveProperty('passEnv');
  });
});

it('dry-run synthesizes commands and reports them without creating command output files', async ({
  cwd,
  runs,
}) => {
  const rehearsal = new RehearsalHarness({ kind: 'cli', config: {} });
  const run = await runs.run(
    definition(async (ctx) => {
      await ctx.exec('plain', node(`require('node:fs').writeFileSync('unsafe','x')`));
      return ctx.exec.json('json', ['fake'], { schema: z.object({ ok: z.literal(true) }) });
    }),
    {
      ...setup(cwd),
      harness: rehearsal,
      rehearsal: rehearsal.hooks,
      processRunner: rehearsal.processRunner,
    },
  );
  expect(run.output).toEqual({ ok: true });
  expect(rehearsal.report(run).commands).toHaveLength(2);
  await expect(readFile(join(cwd, 'unsafe'))).rejects.toThrow();
});

it('dry-run synthesizes a guardFile baseline without spawning a child process', async ({
  cwd,
  runs,
}) => {
  const rehearsal = new RehearsalHarness({ kind: 'cli', config: {} });
  const run = await runs.run(
    definition((ctx) =>
      guardFile(ctx, 'guard', 'guarded.txt', () => Promise.resolve('body result')),
    ),
    {
      ...setup(cwd),
      harness: rehearsal,
      rehearsal: rehearsal.hooks,
      processRunner: rehearsal.processRunner,
    },
  );
  expect(run.output).toBe('body result');
  const stepIds = rehearsal.report(run).commands.map((command) => command.stepId);
  expect(stepIds).toEqual(expect.arrayContaining(['guard/baseline', 'guard/restore']));
  // A real guardProgram run would need `guarded.txt` to exist for baseline and would create it on
  // restore; neither happened, so the commands above were synthesized rather than spawned.
  await expect(readFile(join(cwd, 'guarded.txt'))).rejects.toThrow();
});

it('atomically writes files and replays read snapshots and hash-only receipts', async ({
  cwd,
  runs,
}) => {
  let fail = true;
  const workflow = definition(async (ctx) => {
    const created = await ctx
      .within('f')
      .writeFile('write', 'nested/out.txt', 'private content', { ifMatch: null });
    const snapshot = await ctx.within('f').readFile('read', 'nested/out.txt');
    if (fail) throw new Error('later');
    return { created, snapshot };
  });
  await expect(runs.run(workflow, setup(cwd))).rejects.toThrow('later');
  const before = await readRun(setup(cwd));
  expect(JSON.stringify(before.steps['f/write'])).not.toContain('private content');
  expect(before.steps['f/write']?.output).toEqual({
    path: join(cwd, 'nested/out.txt'),
    sha256: fileDigest('private content'),
    bytes: 15,
    previousSha256: null,
  });
  await writeFile(join(cwd, 'nested/out.txt'), 'external change');
  fail = false;
  const after = await runs.run(workflow, { ...setup(cwd), resume: true });
  expect(after.output).toMatchObject({ snapshot: { content: 'private content' } });
  expect(await readFile(join(cwd, 'nested/out.txt'), 'utf8')).toBe('external change');
  expect(await readdir(join(cwd, 'nested'))).toEqual(['out.txt']);
});

describe('permissions of what writeFile creates (#798)', () => {
  const mode = async (path: string) => ((await stat(path)).mode & 0o777).toString(8);
  /** Run `body` under `mask`, like a process started with that umask. */
  async function masked<T>(mask: number, body: () => Promise<T>): Promise<T> {
    const previous = process.umask(mask);
    try {
      return await body();
    } finally {
      process.umask(previous);
    }
  }

  it.for([
    ['022', '644', '755'],
    ['002', '664', '775'],
    ['077', '600', '700'],
  ] as const)(
    'follow a umask of %s inside cwd and stay private outside it',
    async ([mask, file, directory], { cwd, runs }) => {
      const outside = `${cwd}-outside`;
      const state = join(cwd, 'state');
      await mkdir(join(cwd, 'open'), { mode: 0o755 });
      await symlink(cwd, join(cwd, 'open', 'here'));
      try {
        await mkdir(outside);
        await symlink(outside, join(cwd, 'out'));
        await masked(Number.parseInt(mask, 8), () =>
          runs.run(
            definition(async (ctx) => {
              const allowed = { allowOutsideCwd: true };
              await ctx.writeFile('new', 'docs/a/file.md', 'text');
              // The option alone does not make a file private: where it lies does.
              await ctx.writeFile('allowed', 'docs/b/file.md', 'text', allowed);
              await ctx.writeFile('linked-in', 'open/here/c/file.md', 'text', allowed);
              await ctx.writeFile('outside', join(outside, 'a/file.md'), 'text', allowed);
              await ctx.writeFile('linked-out', 'out/b/file.md', 'text', allowed);
              return null;
            }),
            { ...setup(cwd), stateDir: state },
          ),
        );
        for (const path of ['docs', 'docs/a', 'docs/b', 'c'])
          expect(await mode(join(cwd, path)), path).toBe(directory);
        for (const path of ['docs/a/file.md', 'docs/b/file.md', 'c/file.md'])
          expect(await mode(join(cwd, path)), path).toBe(file);
        for (const path of ['a', 'b']) {
          expect(await mode(join(outside, path)), path).toBe('700');
          expect(await mode(join(outside, path, 'file.md')), path).toBe('600');
        }
        expect(await mode(join(cwd, 'open'))).toBe('755');
        // A run's own state stays private whatever the umask is.
        expect(await mode(join(state, 'test'))).toBe('700');
        expect(await mode(join(state, 'test', 'run.json'))).toBe('600');
      } finally {
        await rm(outside, { recursive: true, force: true });
      }
    },
  );

  it('keep an existing file as it is, and are not part of the identity', async ({ cwd, runs }) => {
    await writeFile(join(cwd, 'existing'), 'old');
    await chmod(join(cwd, 'existing'), 0o664);
    let fail = true;
    const workflow = definition(async (ctx) => {
      await ctx.writeFile('replace', 'existing', 'new');
      await ctx.writeFile('create', 'created', 'text');
      if (fail) throw new Error('tail');
      return null;
    });
    await masked(0o022, () => expect(runs.run(workflow, setup(cwd))).rejects.toThrow('tail'));
    expect(await mode(join(cwd, 'existing'))).toBe('664');
    expect(await mode(join(cwd, 'created'))).toBe('644');
    fail = false;
    const saved = (await readRun(setup(cwd))).steps['create'];
    const resumed = await masked(0o077, () => runs.run(workflow, { ...setup(cwd), resume: true }));
    expect(resumed.steps['create']).toEqual(saved);
    expect(await mode(join(cwd, 'created'))).toBe('644');
  });
});

it('supports expected hashes, create-only conflicts, and desired-content idempotency', async ({
  cwd,
  runs,
}) => {
  const file = join(cwd, 'file');
  await writeFile(file, 'old');
  const run = await runs.run(
    definition(async (ctx) => {
      const old = await ctx.readFile('old', 'file');
      const replaced = await ctx.writeFile('replace', 'file', 'new', { ifMatch: old.sha256 });
      const noop = await ctx.writeFile('noop', 'file', 'new', { ifMatch: old.sha256 });
      const createNoop = await ctx.writeFile('create-noop', 'file', 'new', { ifMatch: null });
      return { replaced, noop, createNoop };
    }),
    setup(cwd),
  );
  expect(run.output).toMatchObject({
    replaced: { previousSha256: fileDigest('old') },
    noop: { previousSha256: fileDigest('new') },
    createNoop: { previousSha256: fileDigest('new') },
  });
  await expect(
    runs.run(
      definition((ctx) => ctx.writeFile('conflict', 'file', 'bad', { ifMatch: null })),
      { ...setup(cwd), runId: 'conflict' },
    ),
  ).rejects.toThrow('ifMatch');
  expect(await readFile(file, 'utf8')).toBe('new');
});

it.for(['read', 'write'] as const)(
  'requires explicit outside-cwd permission for %s and symlink targets',
  async (operation, { cwd, runs }) => {
    const outside = await realpath(await mkdtemp(join(tmpdir(), 'choir-outside-')));
    try {
      await writeFile(join(outside, 'file'), 'outside');
      await symlink(outside, join(cwd, 'link'));
      const workflow = definition((ctx) =>
        operation === 'read'
          ? ctx.readFile('file', 'link/file')
          : ctx.writeFile('file', 'link/file', 'changed'),
      );
      await expect(runs.run(workflow, setup(cwd))).rejects.toThrow('escapes cwd');
      await expect(
        runs.run(
          definition((ctx) => ctx.readFile('direct', join(outside, 'file'))),
          { ...setup(cwd), runId: 'absolute' },
        ),
      ).rejects.toThrow('escapes cwd');
      const allowed = await runs.run(
        definition((ctx) =>
          operation === 'read'
            ? ctx.readFile('file', 'link/file', { allowOutsideCwd: true })
            : ctx.writeFile('file', 'link/file', 'changed', { allowOutsideCwd: true }),
        ),
        { ...setup(cwd), runId: 'allowed' },
      );
      expect(allowed.status).toBe('completed');
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  },
);

it('rejects oversized snapshots, directories, and dangling links; size increases permit resume', async ({
  cwd,
  runs,
}) => {
  await writeFile(join(cwd, 'file'), '12345');
  let maxBytes = 4;
  const workflow = definition((ctx) => ctx.readFile('read', 'file', { maxBytes }));
  await expect(runs.run(workflow, setup(cwd))).rejects.toThrow('snapshot limit');
  maxBytes = 5;
  expect((await runs.run(workflow, { ...setup(cwd), resume: true })).output).toEqual({
    content: '12345',
    sha256: fileDigest('12345'),
  });
  await expect(
    runs.run(
      definition((ctx) => ctx.readFile('dir', '.')),
      { ...setup(cwd), runId: 'dir' },
    ),
  ).rejects.toThrow('regular file');
  await symlink('missing', join(cwd, 'dangling'));
  await expect(
    runs.run(
      definition((ctx) => ctx.writeFile('dangling', 'dangling', 'bad')),
      { ...setup(cwd), runId: 'dangling' },
    ),
  ).rejects.toThrow('Dangling');
});

it('rejects invalid UTF-8 instead of saving a lossy snapshot', async ({ cwd, runs }) => {
  await writeFile(join(cwd, 'binary'), Buffer.from([0xff, 0xfe, 0x00, 0x80]));
  const workflow = definition((ctx) => ctx.readFile('read', 'binary'));
  await expect(runs.run(workflow, setup(cwd))).rejects.toThrow(
    'File is not valid UTF-8; use a local callback for binary content.',
  );
  expect((await readRun(setup(cwd))).steps['read']?.status).toBe('failed');
});

it('round-trips a BOM-prefixed file with the BOM intact and a matching sha256', async ({
  cwd,
  runs,
}) => {
  const bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('hello', 'utf8')]);
  await writeFile(join(cwd, 'bom.txt'), bytes);
  const run = await runs.run(
    definition((ctx) => ctx.readFile('read', 'bom.txt')),
    setup(cwd),
  );
  expect(run.output).toEqual({ content: '﻿hello', sha256: fileDigest(bytes) });
  const written = await runs.run(
    definition((ctx) => ctx.writeFile('write', 'bom-out.txt', '﻿hello', { ifMatch: null })),
    { ...setup(cwd), runId: 'write' },
  );
  expect(written.output).toMatchObject({ sha256: fileDigest(bytes) });
  expect(await readFile(join(cwd, 'bom-out.txt'))).toEqual(bytes);
});

it('refuses write content drift and permits retry after an ifMatch conflict', async ({
  cwd,
  runs,
}) => {
  await writeFile(join(cwd, 'file'), 'external');
  const workflow = definition((ctx) =>
    ctx.writeFile('replace', 'file', 'desired', { ifMatch: fileDigest('expected') }),
  );
  await expect(runs.run(workflow, setup(cwd))).rejects.toThrow('ifMatch');
  await writeFile(join(cwd, 'file'), 'expected');
  expect((await runs.run(workflow, { ...setup(cwd), resume: true })).status).toBe('completed');
  let content = 'one';
  const failed = definition(async (ctx) => {
    await ctx.writeFile('write', 'other', content);
    throw new Error('later');
  });
  await expect(runs.run(failed, { ...setup(cwd), runId: 'drift' })).rejects.toThrow('later');
  content = 'two';
  await expect(runs.run(failed, { ...setup(cwd), runId: 'drift', resume: true })).rejects.toThrow(
    'changed on a completed',
  );
});

it.for(['restore', 'error'] as const)(
  'guardFile restores uncommitted CRLF through raw Git blobs (%s)',
  async (onChange, { cwd, runs }) => {
    await native.run(
      {
        command: ['git', 'init', '-q'],
        cwd,
        env: {},
        inheritEnv: true,
        input: '',
        timeoutMs: 3000,
        maxOutputBytes: 1024,
        capture: 'error',
        schema: null,
      },
      {
        signal: new AbortController().signal,
        runId: 'init',
        stepId: 'init',
        attempt: 1,
        trackProcess: () => Promise.resolve({ release: () => Promise.resolve() }),
      },
    );
    const original = 'uncommitted\r\nfix\r\n';
    await writeFile(join(cwd, 'file'), original);
    let calls = 0;
    const workflow = definition((ctx) =>
      guardFile(
        ctx,
        'guard',
        'file',
        async () => {
          calls++;
          await ctx.writeFile('mutate', 'file', 'broken\n');
          return { done: true };
        },
        { onChange },
      ),
    );
    if (onChange === 'error')
      await expect(runs.run(workflow, { ...setup(cwd), processRunner: native })).rejects.toThrow(
        'changed and was restored',
      );
    else
      expect((await runs.run(workflow, { ...setup(cwd), processRunner: native })).output).toEqual({
        done: true,
      });
    expect(await readFile(join(cwd, 'file'), 'utf8')).toBe(original);
    expect(JSON.stringify(await readRun(setup(cwd)))).not.toContain(original);
    if (onChange === 'error')
      await expect(
        runs.run(workflow, { ...setup(cwd), resume: true, processRunner: native }),
      ).rejects.toThrow('changed and was restored');
    expect(calls).toBe(1);
  },
);

it.for(['restore', 'error'] as const)(
  'guardFile restores a chmod-only permission change (%s)',
  async (onChange, { cwd, runs }) => {
    const workflow = definition(async (ctx) => {
      await ctx.exec('init', ['git', 'init', '-q']);
      await ctx.writeFile('original', 'file', 'same bytes');
      await chmod(join(cwd, 'file'), 0o644);
      return guardFile(
        ctx,
        'guard',
        'file',
        async () => {
          await chmod(join(cwd, 'file'), 0o755);
          return 'done';
        },
        { onChange },
      );
    });
    if (onChange === 'error')
      await expect(runs.run(workflow, { ...setup(cwd), processRunner: native })).rejects.toThrow(
        'Guarded file changed and was restored',
      );
    else
      expect((await runs.run(workflow, { ...setup(cwd), processRunner: native })).output).toBe(
        'done',
      );
    expect((await stat(join(cwd, 'file'))).mode & 0o777).toBe(0o644);
    expect(await readFile(join(cwd, 'file'), 'utf8')).toBe('same bytes');
  },
);

// Root bypasses file permission checks, so it never sees the EACCES this case exercises.
it.skipIf(process.getuid?.() === 0)(
  'guardFile restores a file whose read permission the body removed',
  async ({ cwd, runs }) => {
    const workflow = definition(async (ctx) => {
      await ctx.exec('init', ['git', 'init', '-q']);
      await ctx.writeFile('original', 'file', 'readable baseline');
      await chmod(join(cwd, 'file'), 0o644);
      return guardFile(ctx, 'guard', 'file', async () => {
        await ctx.writeFile('mutate', 'file', 'broken');
        await chmod(join(cwd, 'file'), 0o000);
        return 'done';
      });
    });
    expect((await runs.run(workflow, { ...setup(cwd), processRunner: native })).output).toBe(
      'done',
    );
    expect((await stat(join(cwd, 'file'))).mode & 0o777).toBe(0o644);
    expect(await readFile(join(cwd, 'file'), 'utf8')).toBe('readable baseline');
  },
);

it('guardFile pins its baseline blob so git gc cannot prune it before restore', async ({
  cwd,
  runs,
}) => {
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' });
  const workflow = definition(async (ctx) => {
    await ctx.exec('init', ['git', 'init', '-q']);
    await ctx.writeFile('original', 'file', 'uncommitted baseline');
    return guardFile(ctx, 'guard', 'file', async () => {
      await ctx.writeFile('mutate', 'file', 'broken');
      expect(git('for-each-ref', '--format=%(objecttype)', 'refs/quiet-choir/guards/')).toBe(
        'blob\n',
      );
      git('reflog', 'expire', '--expire=now', '--all');
      git('gc', '--quiet', '--prune=now');
      return 'done';
    });
  });
  expect((await runs.run(workflow, { ...setup(cwd), processRunner: native })).output).toBe('done');
  expect(await readFile(join(cwd, 'file'), 'utf8')).toBe('uncommitted baseline');
  expect(git('for-each-ref', 'refs/quiet-choir/')).toBe('');
});

it('guardFile restores after an ordinary body failure and replays that terminal failure', async ({
  cwd,
  runs,
}) => {
  const workflow = definition(async (ctx) => {
    await ctx.exec('init', ['git', 'init', '-q']);
    await ctx.writeFile('original', 'file', 'preserved');
    return guardFile(ctx, 'guard', 'file', async () => {
      await ctx.writeFile('mutate', 'file', 'broken');
      throw new Error('body failed');
    });
  });
  await expect(runs.run(workflow, { ...setup(cwd), processRunner: native })).rejects.toThrow(
    'Guarded body failed',
  );
  expect(await readFile(join(cwd, 'file'), 'utf8')).toBe('preserved');
  await expect(runs.run(workflow, { ...setup(cwd), resume: true })).rejects.toThrow(
    'Guarded body failed',
  );
  expect(await readFile(join(cwd, 'file'), 'utf8')).toBe('preserved');
});

it('guardFile repeats its whole body in a fork that invalidates every step of the guard', async ({
  cwd,
  runs,
}) => {
  const seen: string[] = [];
  const workflow = definition(async (ctx) => {
    await ctx.exec('init', ['git', 'init', '-q']);
    await ctx.writeFile('original', 'file', 'baseline');
    return guardFile(ctx, 'guard', 'file', async () => {
      await ctx.writeFile('mutate', 'file', 'mutated');
      return ctx.step('judge', {
        input: null,
        schema: z.string(),
        run: async () => {
          seen.push(await readFile(join(cwd, 'file'), 'utf8'));
          if (seen.length === 1) throw new Error('body failed');
          return 'done';
        },
      });
    });
  });
  const options = { ...setup(cwd), processRunner: native };
  await expect(runs.run(workflow, options)).rejects.toThrow('Guarded body failed');
  const fork = (runId: string, step: string) =>
    runs.run(workflow, { ...options, runId, forkFrom: { runId: 'test', invalidate: [step] } });
  expect((await fork('whole', 'guard/**')).output).toBe('done');
  expect(seen).toEqual(['mutated', 'mutated']);
  // The mutation is reused, although the restore undid it.
  expect((await fork('one', 'guard/body/0/judge')).output).toBe('done');
  expect(seen).toEqual(['mutated', 'mutated', 'baseline']);
  expect(await readFile(join(cwd, 'file'), 'utf8')).toBe('baseline');
});

describe('guardFile after a body failure that says "not now" (#921)', () => {
  type Around = (ctx: WorkflowContext, guard: () => Promise<string>) => Promise<string>;
  const guarded = (around: Around = (_ctx, guard) => guard()) => {
    const state = {
      kind: 'rate-limit' as 'rate-limit' | 'overloaded' | 'network' | 'authentication' | undefined,
      restores: true,
      tail: false,
      /** What the file held at each agent call. */
      seen: [] as string[],
    };
    const options = (cwd: string) => ({
      ...setup(cwd),
      harness: {
        async invoke() {
          state.seen.push(await readFile(join(cwd, 'file'), 'utf8'));
          if (state.kind !== undefined)
            throw new HarnessError({
              harness: 'claude',
              kind: state.kind,
              exit: { code: 1, signal: null },
              failure: null,
              reason: state.kind,
              stderr: '',
              stdout: '',
            });
          return {
            text: 'judged',
            sessionId: null,
            usage: { inputTokens: null, outputTokens: null, costUsd: null },
          };
        },
      },
      processRunner: {
        run: (request, invocation) =>
          !state.restores && invocation.stepId.endsWith('restore')
            ? Promise.reject(new ExecError('restore unavailable', 'process'))
            : native.run(request, invocation),
      } satisfies ProcessRunner,
    });
    const workflow = definition(async (ctx) => {
      await ctx.exec('init', ['git', 'init', '-q']);
      await ctx.writeFile('original', 'file', 'baseline');
      const verdict = await around(ctx, () =>
        guardFile(ctx, 'guard', 'file', async () => {
          await ctx.writeFile('mutate', 'file', 'mutated');
          return ctx.claude.value('judge', { prompt: 'judge the mutation' });
        }),
      );
      await ctx.writeFile('after', 'file', 'after the guard');
      if (state.tail) throw new Error('tail');
      return verdict;
    });
    return { state, options, workflow };
  };
  const content = (cwd: string) => readFile(join(cwd, 'file'), 'utf8');

  it('restores the file and fails the run, and each resume runs the whole body again', async ({
    cwd,
    runs,
  }) => {
    const { state, options, workflow } = guarded();
    const failure: unknown = await runs
      .run(workflow, options(cwd))
      .catch((error: unknown) => error);
    if (!(failure instanceof WorkflowRunError)) throw new Error('Expected a failed run.');
    expect(failure.message).toContain('Guarded body failed');
    expect(failure.run.rootCause).toMatchObject({
      stepId: 'guard/body/0/judge',
      errorKind: 'rate-limit',
    });
    expect(await content(cwd)).toBe('baseline');

    // The next body starts from the file as it is now, so an edit between the runs is kept.
    await writeFile(join(cwd, 'file'), 'edited by hand');
    state.kind = 'overloaded';
    await expect(runs.run(workflow, { ...options(cwd), resume: true })).rejects.toThrow(
      'Guarded body failed',
    );
    expect(await content(cwd)).toBe('edited by hand');
    for (const kind of ['network', 'authentication'] as const) {
      state.kind = kind;
      await expect(runs.run(workflow, { ...options(cwd), resume: true })).rejects.toThrow(
        'Guarded body failed',
      );
    }

    state.kind = undefined;
    state.tail = true;
    await expect(runs.run(workflow, { ...options(cwd), resume: true })).rejects.toThrow('tail');
    // The body wrote its mutation again before every call.
    expect(state.seen).toEqual(['mutated', 'mutated', 'mutated', 'mutated', 'mutated']);

    // A body that succeeded is final: it does not run again, and nothing is restored again.
    state.tail = false;
    const finished = await runs.run(workflow, { ...options(cwd), resume: true });
    expect(finished.output).toBe('judged');
    expect(finished.warnings).toBeUndefined();
    expect(state.seen).toHaveLength(5);
    expect(await content(cwd)).toBe('after the guard');
    expect(Object.keys(finished.steps).filter((id) => id.endsWith('/restore'))).toEqual([
      'guard/restore',
      'guard/round-2/restore',
      'guard/round-3/restore',
      'guard/round-4/restore',
      'guard/round-5/restore',
    ]);
  });

  it('restores on the resume, before the next body, when the first restore failed', async ({
    cwd,
    runs,
  }) => {
    const { state, options, workflow } = guarded();
    state.restores = false;
    await expect(runs.run(workflow, options(cwd))).rejects.toThrow('restore unavailable');
    expect(await content(cwd)).toBe('mutated');
    Object.assign(state, { kind: undefined, restores: true });
    const finished = await runs.run(workflow, { ...options(cwd), resume: true });
    expect(finished.output).toBe('judged');
    const { blob } = finished.steps['guard/baseline']?.output as { blob: string };
    expect(finished.steps['guard/round-2/baseline']?.output).toMatchObject({ blob });
  });

  describe('when the workflow takes a fallback and goes on', () => {
    const fallback = async (ctx: WorkflowContext) => {
      const output = await ctx.step('fallback', {
        input: null,
        schema: z.string(),
        run: () => 'fell back',
      });
      await ctx.ask('gate', { prompt: 'Continue?', schema: z.boolean() });
      return output;
    };

    it('keeps the fallback when a settled map saves the failure', async ({ cwd, runs }) => {
      const { state, options, workflow } = guarded(async (ctx, guard) => {
        const [judged] = await ctx.map('once', [0], { concurrency: 1, onError: 'return' }, guard);
        return judged?.ok ? judged.value : fallback(ctx);
      });
      expect((await runs.run(workflow, options(cwd))).status).toBe('suspended');
      expect(await content(cwd)).toBe('baseline');
      state.kind = undefined;
      const waiting = await runs.run(workflow, { ...options(cwd), resume: true });
      expect(waiting.status).toBe('suspended');
      expect(waiting.maps?.['once']?.items[0]?.outcome).toMatchObject({
        ok: false,
        error: { kind: 'rate-limit' },
      });
      await writeAnswer({ ...options(cwd), stepId: 'gate', value: true });
      const finished = await runs.run(workflow, { ...options(cwd), resume: true });
      expect(finished.output).toBe('fell back');
      expect(state.seen).toHaveLength(1);
    });

    it('runs the body again on every resume when the workflow caught the failure', async ({
      cwd,
      runs,
    }) => {
      const { state, options, workflow } = guarded((ctx, guard) =>
        guard().catch(() => fallback(ctx)),
      );
      expect((await runs.run(workflow, options(cwd))).status).toBe('suspended');
      const waiting = await runs.run(workflow, { ...options(cwd), resume: true });
      expect(waiting.status).toBe('suspended');
      expect(state.seen).toHaveLength(2);
      // The fallback was no durable decision, so a body that succeeds leaves the recorded path.
      state.kind = undefined;
      await expect(runs.run(workflow, { ...options(cwd), resume: true })).rejects.toThrow(
        'Replay skipped recorded steps (fallback)',
      );
    });
  });
});

describe('head/tail byte capture', () => {
  it.for([1, 2, 7, 16])('bounds arbitrary chunk boundaries at %i bytes', (limit) => {
    const content = 'abcdefghijklmnopqrstuvwxyz';
    const half = Math.ceil(limit / 2);
    for (const [keep, head, tail] of [
      ['both', half, limit - half],
      ['head', limit, 0],
      ['tail', 0, limit],
    ] as const) {
      const capture = new OutputCapture(limit, keep);
      for (const chunk of ['abc', 'defgh', 'ijklmnop', 'qrstuvwxyz'])
        capture.append(Buffer.from(chunk));
      expect(capture.output(), keep).toEqual({
        head: content.slice(0, head),
        tail: content.slice(content.length - tail),
        omittedBytes: content.length - limit,
      });
      expect(capture.truncated).toBe(true);
    }
  });
  it.for([
    [64, [1]],
    [65, [3, 7, 1]],
    [1000, [5, 64, 1, 700, 2, 1500]],
  ] as const)('keeps head and tail across many chunks past a %i-byte cap', ([limit, sizes]) => {
    const capture = new OutputCapture(limit);
    let reference = '';
    for (let index = 0; reference.length < limit * 20; index++) {
      const size = sizes[index % sizes.length] ?? 1;
      const chunk = Array.from({ length: size }, (_, offset) =>
        String.fromCharCode(97 + ((reference.length + offset) % 26)),
      ).join('');
      reference += chunk;
      capture.append(Buffer.from(chunk));
      const head = reference.slice(0, Math.ceil(limit / 2));
      const tail = reference.slice(-Math.floor(limit / 2));
      expect(capture.output()).toEqual(
        reference.length > limit
          ? { head, tail, omittedBytes: reference.length - limit }
          : reference,
      );
    }
    expect(capture.truncated).toBe(true);
  });
  it('preserves intact utf8 and counts partial characters at the cut as omitted', () => {
    const intact = new OutputCapture(9);
    intact.append(Buffer.from('a😀b'));
    expect(intact.output()).toBe('a😀b');
    const truncated = new OutputCapture(7);
    truncated.append(Buffer.from('a😀middle😀z'));
    // Of 16 bytes only `a` and `z` are whole characters within the cap.
    expect(truncated.output()).toEqual({ head: 'a', tail: 'z', omittedBytes: 14 });
    for (const [limit, head] of [
      [1, 'é'.slice(1)],
      [2, 'é'],
      [4, 'é'],
      [5, 'é€'],
      [8, 'é€'],
      [9, 'é€😀'],
    ] as const) {
      const start = new OutputCapture(limit, 'head');
      start.append(Buffer.from('é€😀!'));
      expect(start.output(), String(limit)).toEqual({
        head,
        tail: '',
        omittedBytes: 10 - Buffer.byteLength(head),
      });
    }
  });
});

it('classifies ExecError while preserving only a bounded head and tail of each stream', () => {
  const text = (length: number) =>
    Array.from({ length }, (_, index) => String.fromCharCode(97 + (index % 26))).join('');
  for (const [length, head] of [
    [0, undefined],
    [1000, undefined],
    [1024, undefined],
    [1025, 1],
    [1500, 476],
    [2048, 1024],
    [5000, 1024],
  ] as const) {
    const stream = text(length);
    const { diagnostics } = new ExecError('failure', 'process', { ...reply, stderr: stream });
    expect(diagnostics.stderrTail).toBe(stream.slice(-1024));
    // Never an overlap, and no key at all when the tail holds everything.
    expect(diagnostics.stderrHead).toBe(head === undefined ? undefined : stream.slice(0, head));
    expect(Object.hasOwn(diagnostics, 'stderrHead')).toBe(head !== undefined);
    expect(diagnostics).not.toHaveProperty('stdoutHead');
  }
});

it.for(['timeout', 'cancel'] as const)(
  'reaps shell descendants on %s',
  { timeout: 10000 },
  async (mode, { cwd, runs }) => {
    const { processIdentity, groupState } = await import('../src/processes/identity.js');
    const { setTimeout: delay } = await import('node:timers/promises');
    const controller = new AbortController();
    let leader = 0;
    const runner: ProcessRunner = {
      run: (request, invocation) =>
        native.run(request, {
          ...invocation,
          trackProcess: (child) => {
            leader = child.pid;
            return invocation.trackProcess(child);
          },
        }),
    };
    const command: Command = [
      'sh',
      '-c',
      '(sleep 30) & child=$!; printf "%s" "$child" > "$CHILD_FILE"; wait',
    ];
    const work = runs.run(
      definition((ctx) =>
        ctx.exec('children', command, {
          env: { CHILD_FILE: join(cwd, 'child') },
          timeoutMs: mode === 'timeout' ? 1500 : 5000,
        }),
      ),
      { ...setup(cwd), processRunner: runner, signal: controller.signal },
    );
    const assertion = expect(work).rejects.toThrow();
    let child = 0;
    for (let i = 0; i < 100; i++) {
      child = Number(await readFile(join(cwd, 'child'), 'utf8').catch(() => '0'));
      if (child > 1) break;
      await delay(10);
    }
    if (mode === 'cancel') controller.abort(new Error('interrupt'));
    await assertion;
    expect(child).toBeGreaterThan(1);
    expect(leader).toBeGreaterThan(1);
    expect(groupState({ pid: leader, pgid: leader })).toBe('dead');
    expect(
      processIdentity(child)?.zombie ?? groupState({ pid: child, pgid: null }) === 'dead',
    ).toBe(true);
    expect((await readRun(setup(cwd))).steps['children']?.attemptHistory?.[0]?.errorKind).toBe(
      mode === 'cancel' ? 'cancelled' : 'timeout',
    );
  },
);

it('does not retry failed process registration or deliver stdin before its durable ownership', async ({
  cwd,
  runs,
}) => {
  const { FileRunStore } = await import('../src/index.js');
  const { groupState } = await import('../src/processes/identity.js');
  const { stateDir } = setup(cwd);
  const fileStore = new FileRunStore(stateDir);
  let pid = 0;
  let attempts = 0;
  const store = {
    stateDir,
    read: fileStore.read.bind(fileStore),
    list: fileStore.list.bind(fileStore),
    open: async (...args: Parameters<typeof fileStore.open>) => {
      const owned = await fileStore.open(...args);
      return {
        read: owned.read.bind(owned),
        append: owned.append.bind(owned),
        compact: owned.compact.bind(owned),
        artifacts: owned.artifacts.bind(owned),
        release: owned.release.bind(owned),
        trackProcess: (_call: unknown, child: { pid: number }) => {
          attempts++;
          pid = child.pid;
          return Promise.reject(new Error('registry unavailable'));
        },
      };
    },
  };
  await expect(
    runs.run(
      definition((ctx) =>
        ctx.exec(
          'registration',
          node(
            `process.stdin.on('data',()=>require('node:fs').writeFileSync('received','bad'));${cappedHang}`,
          ),
          { input: 'task', retry: { maxAttempts: 3, delayMs: 0 } },
        ),
      ),
      { ...setup(cwd), processRunner: native, store },
    ),
  ).rejects.toThrow('Could not record process');
  expect(attempts).toBe(1);
  expect(groupState({ pid, pgid: pid })).toBe('dead');
  await expect(readFile(join(cwd, 'received'))).rejects.toThrow();
});

it('applies sticky exec output/timeout policy and keeps agent-only controls out of commands', async ({
  cwd,
  runs,
}) => {
  const calls: unknown[] = [];
  const run = await runs.run(
    definition((ctx) => ctx.exec('one', ['fake'])),
    {
      ...setup(cwd),
      policy: [{ kind: 'exec', timeoutMs: 2000, maxOutputBytes: 4000 }],
      processRunner: {
        run: (request) => {
          calls.push(request);
          return Promise.resolve(reply);
        },
      },
    },
  );
  expect(calls).toMatchObject([{ timeoutMs: 2000, maxOutputBytes: 4000 }]);
  expect(run.steps['one']?.attemptHistory?.[0]?.sources).toMatchObject({
    timeoutMs: 'override:0',
    maxOutputBytes: 'override:0',
  });
  await expect(
    runs.run(
      definition((ctx) => ctx.exec('one', ['fake'])),
      { ...setup(cwd), runId: 'invalid-policy', policy: [{ kind: 'exec', maxTurns: 5 }] },
    ),
  ).rejects.toThrow('Does not apply');
});

it.for(['fsync', 'conflict'] as const)(
  'preserves the target and removes temporary files after publication %s failure',
  async (failure, { cwd }) => {
    enableRealStorageSync();
    const fs = (await import('node:fs/promises')).default;
    const { syncBuiltinESMExports } = await import('node:module');
    const { replaceFile } = await import('../src/workflow/runtime/files.js');
    const path = join(cwd, 'file');
    await writeFile(path, 'original');
    const originalOpen = fs.open;
    vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      const handle = await originalOpen(...args);
      if (String(args[0]).includes('/.quiet-choir-')) {
        const sync = handle.sync.bind(handle);
        vi.spyOn(handle, 'sync').mockImplementation(async () => {
          if (failure === 'fsync') throw new Error('injected sync failure');
          await fs.writeFile(path, 'concurrent writer');
          await sync();
        });
      }
      return handle;
    });
    syncBuiltinESMExports();
    try {
      await expect(
        replaceFile(
          path,
          'replacement',
          { ifMatch: fileDigest('original') },
          new AbortController().signal,
          'label/file',
        ),
      ).rejects.toMatchObject(
        failure === 'fsync'
          ? { message: 'injected sync failure' }
          : {
              message: `File ifMatch failed before publication: baseline changed; label/file has sha256 ${fileDigest('concurrent writer')}, not the expected ${fileDigest('original')}.`,
              reason: 'changed',
              path: 'label/file',
              foundSha256: fileDigest('concurrent writer'),
            },
      );
    } finally {
      vi.restoreAllMocks();
      syncBuiltinESMExports();
    }
    expect(await readFile(path, 'utf8')).toBe(
      failure === 'fsync' ? 'original' : 'concurrent writer',
    );
    expect(await readdir(cwd)).toEqual(['file']);
  },
);

it('names a racing creator when an exclusive publication finds the file', async ({ cwd }) => {
  const fs = (await import('node:fs/promises')).default;
  const { syncBuiltinESMExports } = await import('node:module');
  const { replaceFile } = await import('../src/workflow/runtime/files.js');
  const path = join(cwd, 'file');
  const originalLink = fs.link;
  vi.spyOn(fs, 'link').mockImplementation(async (...args) => {
    await fs.writeFile(path, 'concurrent writer');
    return originalLink(...args);
  });
  syncBuiltinESMExports();
  try {
    await expect(
      replaceFile(path, 'replacement', { ifMatch: null }, new AbortController().signal, 'file'),
    ).rejects.toMatchObject({
      message: `File ifMatch failed before publication: baseline changed; file already exists (sha256 ${fileDigest('concurrent writer')}); ifMatch: null creates only a missing file.`,
      reason: 'exists',
      foundSha256: fileDigest('concurrent writer'),
      code: 'EEXIST',
    });
  } finally {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
  }
  expect(await readFile(path, 'utf8')).toBe('concurrent writer');
  expect(await readdir(cwd)).toEqual(['file']);
});

it('names a filesystem failure by its code and the workflow path, and leaves an abort alone', () => {
  const { signal } = new AbortController();
  const errno = (code: string) =>
    Object.assign(new Error(`${code}: open '/private/root/a.md'`), { code, syscall: 'open' });
  for (const [verb, code, reason, message] of [
    ['read', 'ENOENT', 'missing', 'ENOENT: cannot read a.md; the file does not exist.'],
    // A write creates a missing file, so this is a directory that vanished under it.
    ['write', 'ENOENT', 'io', 'ENOENT: cannot write a.md.'],
    ['read', 'EACCES', 'io', 'EACCES: cannot read a.md.'],
  ] as const) {
    const cause = errno(code);
    const failure = fileFailure(verb, 'a.md', cause, signal);
    expect(failure).toBeInstanceOf(FileEffectError);
    expect(failure).toMatchObject({ reason, path: 'a.md', message, code, cause });
    expect(failure).not.toHaveProperty('foundSha256');
  }
  const other = new Error('not a filesystem call');
  expect(fileFailure('read', 'a.md', other, signal)).toBe(other);
  const refused = new FileEffectError('not-regular', 'a.md', 'refused');
  expect(refused).not.toHaveProperty('code');
  expect(fileFailure('read', 'a.md', refused, signal)).toBe(refused);
  const aborted = errno('EIO');
  expect(fileFailure('read', 'a.md', aborted, AbortSignal.abort(aborted))).toBe(aborted);
});

it('resumes a failed guard restore without rerunning its journaled body', async ({ cwd, runs }) => {
  let bodies = 0;
  const processRunner: ProcessRunner = {
    run: (request, invocation) =>
      invocation.stepId === 'guard/restore' && invocation.attempt === 1
        ? Promise.reject(new ExecError('restore unavailable', 'process'))
        : native.run(request, invocation),
  };
  const workflow = definition(async (ctx) => {
    await ctx.exec('init', ['git', 'init', '-q']);
    await ctx.writeFile('original', 'file', 'baseline');
    return guardFile(ctx, 'guard', 'file', async () => {
      bodies++;
      await ctx.writeFile('mutate', 'file', 'changed');
      return 'done';
    });
  });
  await expect(runs.run(workflow, { ...setup(cwd), processRunner })).rejects.toThrow(
    'restore unavailable',
  );
  expect(await readFile(join(cwd, 'file'), 'utf8')).toBe('changed');
  expect((await runs.run(workflow, { ...setup(cwd), processRunner, resume: true })).output).toBe(
    'done',
  );
  expect(await readFile(join(cwd, 'file'), 'utf8')).toBe('baseline');
  expect(bodies).toBe(1);
});

describe('failures that say whether and how long the process ran (#760, #761)', () => {
  interface Case {
    readonly command: (cwd: string) => Command;
    readonly options?: ExecOptions;
    readonly expected: Record<string, unknown>;
  }
  const launch = { kind: 'process', code: null, signal: null, truncated: false, started: false };
  const cases: Record<string, Case> = {
    missing: { command: () => ['qc-test-missing-binary'], expected: launch },
    directory: { command: () => node(''), options: { cwd: 'absent' }, expected: launch },
    unreadable: { command: (cwd) => [join(cwd, 'plain.txt')], expected: launch },
    // Node throws these two from spawn() instead of emitting an 'error' event.
    'not-a-directory': { command: (cwd) => [join(cwd, 'plain.txt', 'tool')], expected: launch },
    'too-big': {
      command: () => node(''),
      options: { env: { BIG: 'x'.repeat(3 * 1024 * 1024) } },
      expected: launch,
    },
    exit: {
      command: () => node('process.exit(3)'),
      expected: { kind: 'process', code: 3, signal: null, truncated: false, started: true },
    },
    killed: {
      command: () => node("process.kill(process.pid,'SIGKILL')"),
      expected: { kind: 'process', code: null, signal: 'SIGKILL', truncated: false, started: true },
    },
    timeout: {
      command: () => node('setInterval(()=>{},1000)'),
      options: { timeoutMs: 300 },
      expected: { kind: 'timeout', signal: 'SIGTERM', truncated: false, started: true },
    },
    truncated: {
      command: () => node("process.stdout.write('x'.repeat(5000));process.exitCode=3"),
      options: { maxOutputBytes: 400 },
      expected: { truncated: true, started: true },
    },
  };

  it.for(Object.entries(cases))(
    'settles a failure (%s) with the same fields in every form, live and on replay',
    async ([name, { command, options, expected }], { cwd, runs }) => {
      await writeFile(join(cwd, 'plain.txt'), 'not executable', { mode: 0o600 });
      const settings = { ...options, onError: 'return' } as const;
      const json = { ...settings, schema: z.null() };
      let tail = true;
      const workflow = definition(async (ctx) => {
        const [plain, parsed, [inner, innerJson]] = await Promise.all([
          ctx.exec('plain', command(cwd), settings),
          ctx.exec.json('json', command(cwd), json),
          ctx.step('inner', {
            input: null,
            schema: z.tuple([z.json(), z.json()]),
            run: async ({ exec }) =>
              (await Promise.all([
                exec(command(cwd), settings),
                exec.json(command(cwd), json),
              ])) as never,
          }),
        ]);
        if (tail) throw new Error('tail');
        return { plain, json: parsed, inner, 'inner-json': innerJson };
      });
      await expect(runs.run(workflow, { ...setup(cwd), processRunner: native })).rejects.toThrow(
        'tail',
      );
      tail = false;
      const spawned = vi.fn<ProcessRunner['run']>();
      const resumed = await runs.run(workflow, {
        ...setup(cwd),
        processRunner: { run: spawned },
        resume: true,
      });
      expect(spawned).not.toHaveBeenCalled();
      const output = resumed.output as Record<
        string,
        { ok: boolean; error: Record<string, unknown> }
      >;
      for (const form of ['plain', 'json', 'inner', 'inner-json']) {
        const { ok, error } = output[form] ?? expect.fail(form);
        expect(ok).toBe(false);
        expect(error, form).toMatchObject(expected);
        expect(error['durationMs'], form).toBeGreaterThanOrEqual(name === 'timeout' ? 250 : 0);
        // An inner failure is only part of its parent's result.
        if (form.startsWith('inner')) continue;
        const step = resumed.steps[form];
        expect(step?.settledError, form).toEqual(error);
        // The process time of the final attempt, as its diagnostics hold it.
        expect(step?.execError?.durationMs).toBe(error['durationMs']);
        expect(step?.execError?.started).toBe(error['started']);
      }
      const text = formatRunSummary((await inspectRun(setup(cwd))).summary);
      const { started, signal, code } = output['plain']?.error ?? {};
      expect(text).toContain(
        started === false ? 'Command did not start' : `Command exit: ${String(signal ?? code)}`,
      );
    },
  );

  it('keeps the first line of a long stderr after an exit and a timeout, live, on replay and in inspect (#762)', async ({
    cwd,
    runs,
  }) => {
    const print =
      "printf 'Error: Cannot find module dep\\n' >&2; head -c 5000 /dev/zero | tr '\\0' x >&2; printf SUMMARY >&2";
    const shell = (end: string): Command => ['sh', '-c', `${print}; ${end}`];
    let tail = true;
    const workflow = definition(async (ctx) => {
      const exit = await ctx.exec('exit', shell('exit 1'), { onError: 'return' });
      const hung = await ctx.exec('hung', shell('exec sleep 30'), {
        timeoutMs: 700,
        onError: 'return',
      });
      if (tail) throw new Error('tail');
      return [exit, hung];
    });
    await expect(runs.run(workflow, { ...setup(cwd), processRunner: native })).rejects.toThrow(
      'tail',
    );
    tail = false;
    const resumed = await runs.run(workflow, { ...setup(cwd), resume: true });
    const [exit, hung] = resumed.output as { error: Record<string, string> }[];
    expect(exit?.error).toMatchObject({ kind: 'process', code: 1 });
    expect(hung?.error).toMatchObject({ kind: 'timeout', signal: 'SIGTERM' });
    for (const failure of [exit, hung]) {
      expect(failure?.error['stderrHead']).toHaveLength(1024);
      expect(failure?.error['stderrHead']).toMatch(/^Error: Cannot find module dep\n/u);
      expect(failure?.error['stderrTail']).toMatch(/SUMMARY$/u);
      expect(failure?.error).not.toHaveProperty('stdoutHead');
    }
    expect(resumed.steps['exit']?.attemptHistory?.[0]?.execError?.stderrHead).toBe(
      exit?.error['stderrHead'],
    );
    const text = formatRunSummary((await inspectRun(setup(cwd))).summary);
    expect(text).toContain('Command exit: 1; stderr head: "Error: Cannot find module dep');
    expect(text).toContain('Command exit: SIGTERM; stderr head: "Error: Cannot find module dep');
  });

  it('reads the launch marker of a custom runner, on its error or the cause, and guesses nothing', async ({
    cwd,
    runs,
  }) => {
    const marked = () =>
      Object.assign(new Error('no such container'), { code: 'EFAULT', phase: 'spawn' });
    const errors: Record<string, () => Error> = {
      plain: marked,
      wrapped: () => new ExecError('no container', 'process', undefined, { cause: marked() }),
      // An empty result beside the marker does not mean that the process ran.
      result: () =>
        new ExecError('no container', 'process', { ...reply, code: null }, { cause: marked() }),
      stated: () => new ExecError('no container', 'process', undefined, { started: false }),
      unmarked: () => new Error('spawn tool ENOENT'),
      bare: () => new ExecError('Cannot start tool.', 'process'),
      unknown: () => new ExecError('Cannot start tool.', 'process', reply, { started: null }),
      ran: () => new ExecError('lost', 'process', reply),
    };
    const run = await runs.run(
      definition(async (ctx) => {
        const started: Record<string, unknown> = {};
        for (const id of Object.keys(errors)) {
          const settled = await ctx.exec(id, ['tool'], { onError: 'return' });
          const inner = await ctx.step(`${id}/inner`, {
            input: null,
            schema: z.json(),
            run: async ({ exec }) => (await exec(['tool'], { onError: 'return' })) as never,
          });
          const field = (value: unknown) => {
            const { error } = value as { error: { started?: boolean } };
            return Object.hasOwn(error, 'started') ? error.started : 'absent';
          };
          started[id] = [field(settled), field(inner)];
        }
        return started;
      }),
      {
        ...setup(cwd),
        processRunner: {
          run: (_request, { stepId }) =>
            Promise.reject(errors[stepId.replace('/inner', '')]?.() ?? new Error('unexpected')),
        },
      },
    );
    expect(run.output).toEqual({
      plain: [false, false],
      wrapped: [false, false],
      result: [false, false],
      stated: [false, false],
      unmarked: ['absent', 'absent'],
      bare: ['absent', 'absent'],
      unknown: ['absent', 'absent'],
      ran: [true, true],
    });
  });
});

describe('file paths that do not resolve (#756)', () => {
  /** `README.md` is a file, `loop` links to itself, and both dangling links lead outside cwd. */
  const outside = (cwd: string) => `${cwd}-outside`;
  it.beforeEach(async ({ cwd }) => {
    await writeFile(join(cwd, 'README.md'), 'readme');
    await symlink('loop', join(cwd, 'loop'));
    await symlink(outside(cwd), join(cwd, 'dangling'));
  });
  const cases = [
    ['README.md/x.md', 'io', 'ENOTDIR'],
    ['loop', 'io', 'ELOOP'],
    ['loop/x.md', 'io', 'ELOOP'],
    ['dangling', 'not-regular', null],
    ['dangling/x.md', 'not-regular', null],
  ] as const;

  it.for(['read', 'write'] as const)(
    'settle a %s with its reason and replay it on resume',
    async (verb, { cwd, runs }) => {
      let broken = true;
      const workflow = definition(async (ctx) => {
        const results = [];
        for (const [path] of cases) {
          const result =
            verb === 'read'
              ? await ctx.readFile(path, path, { onError: 'return' })
              : await ctx.writeFile(path, path, 'new', { ifMatch: null, onError: 'return' });
          results.push(result.ok ? null : result.error);
        }
        if (broken) throw new Error('tail');
        return results;
      });
      const failures = cases.map(([path, reason, code]) => ({
        message:
          code === null
            ? 'Dangling file symlinks are unsupported.'
            : `${code}: cannot ${verb} ${path}.`,
        kind: 'unknown',
        attempts: 1,
        reason,
        path,
      }));
      await expect(runs.run(workflow, setup(cwd))).rejects.toThrow('tail');
      const saved = await readRun(setup(cwd));
      expect(cases.map(([path]) => saved.steps[path]?.settledError)).toEqual(failures);
      // Nothing was opened or created through the links, and none was replaced.
      await expect(stat(outside(cwd))).rejects.toThrow('ENOENT');
      expect(await readlink(join(cwd, 'dangling'))).toBe(outside(cwd));
      expect(await readFile(join(cwd, 'README.md'), 'utf8')).toBe('readme');
      // A repaired path without a link has the same identity, so its failure still replays.
      await rm(join(cwd, 'README.md'));
      await mkdir(join(cwd, 'README.md'));
      await writeFile(join(cwd, 'README.md/x.md'), 'now readable');
      broken = false;
      const resumed = await runs.run(workflow, { ...setup(cwd), resume: true });
      expect(resumed.output).toEqual(failures);
    },
  );

  // Root bypasses directory permission checks.
  it.skipIf(process.getuid?.() === 0)(
    'settle a path under an unreadable directory',
    async ({ cwd, runs }) => {
      await mkdir(join(cwd, 'locked'), { mode: 0o000 });
      const run = await runs.run(
        definition((ctx) => ctx.readFile('read', 'locked/x.md', { onError: 'return' })),
        setup(cwd),
      );
      expect(run.output).toMatchObject({
        error: { reason: 'io', message: 'EACCES: cannot read locked/x.md.' },
      });
    },
  );

  it.for([
    [
      'a file parent',
      'README.md/x.md',
      async (cwd: string) => {
        await rm(join(cwd, 'README.md'));
        await mkdir(join(cwd, 'README.md'));
        await writeFile(join(cwd, 'README.md/x.md'), 'repaired');
      },
      false,
    ],
    [
      'a dangling symlink',
      'dangling',
      async (cwd: string) => {
        await rm(join(cwd, 'dangling'));
        await writeFile(join(cwd, 'target.md'), 'repaired');
        await symlink('target.md', join(cwd, 'dangling'));
      },
      true,
    ],
  ] as const)(
    'fail the step, not the workflow, for %s, and a plain resume runs the repaired path',
    async ([, path, repair, redefined], { cwd, runs }) => {
      const workflow = definition(async (ctx) => {
        await ctx.now('before');
        return (await ctx.readFile('read', path)).content;
      });
      await expect(runs.run(workflow, setup(cwd))).rejects.toThrow(
        path === 'dangling' ? 'Dangling' : 'ENOTDIR',
      );
      const failed = await readRun(setup(cwd));
      expect(failed.steps['read']).toMatchObject({ status: 'failed', attempts: 1 });
      expect(failed.rootCause).toMatchObject({ stepId: 'read', errorKind: 'unknown' });
      expect(failed.recoveryCause).toEqual({ kind: 'effect' });
      expect(failed.recoveryHint).toContain('Resume with --resume once the cause is fixed');
      await repair(cwd);
      const events: string[] = [];
      const resumed = await runs.run(workflow, {
        ...setup(cwd),
        resume: true,
        onEvent: ({ type, stepId }) => {
          if (stepId === 'read') events.push(type);
        },
      });
      expect(resumed.output).toBe('repaired');
      // The path behind the link is another identity than the unresolved one.
      expect(events.includes('step.redefined')).toBe(redefined);
    },
  );

  it('reject invalid options and paths outside cwd before the effect', async ({ cwd, runs }) => {
    await symlink(tmpdir(), join(cwd, 'outside-link'));
    const back = { onError: 'return' } as const;
    const calls: Record<string, (ctx: WorkflowContext) => Promise<unknown>> = {
      nul: (ctx) => ctx.readFile('step', 'a\0b', back),
      lexical: (ctx) => ctx.readFile('step', '../x', back),
      link: (ctx) => ctx.writeFile('step', 'outside-link/x', 'new', back),
      options: (ctx) => ctx.readFile('step', 'README.md', { ...back, maxBytes: 0 }),
    };
    for (const [runId, call] of Object.entries(calls)) {
      await expect(runs.run(definition(call), { ...setup(cwd), runId }), runId).rejects.toThrow();
      const record = await readRun({ ...setup(cwd), runId });
      expect(record.steps, runId).toEqual({});
      expect(record.recoveryCause, runId).toEqual({ kind: 'authoring' });
    }
  });

  it('do not hide that a sibling in the same map needs a code change', async ({ cwd, runs }) => {
    const workflow = definition((ctx) =>
      ctx.map('items', ['../x', 'none.md'], { concurrency: 2 }, (path) =>
        ctx.readFile('read', path),
      ),
    );
    await expect(runs.run(workflow, setup(cwd))).rejects.toThrow('File path escapes cwd');
    const record = await readRun(setup(cwd));
    expect(record.steps['items/1/read']).toMatchObject({ status: 'failed' });
    expect(record.rootCause?.stepId).toBe('items/0/read');
    expect(record.recoveryCause).toEqual({ kind: 'authoring' });
    expect(record.recoveryHint).toContain('--accept-code-change');
  });

  it('resolve the path again on a retry, and use it only when it is the one in the identity', async ({
    cwd,
    runs,
  }) => {
    const retry = async (runId: string, path: string, repair: () => void) => {
      const run = runs.run(
        definition((ctx) => ctx.readFile('read', path, { onError: 'return' })),
        {
          ...setup(cwd),
          runId,
          policy: [{ kind: 'step', match: 'read', retry: { maxAttempts: 2, delayMs: 0 } }],
          onEvent: ({ type }) => {
            if (type === 'step.failed') repair();
          },
        },
      );
      return (await run).output;
    };
    expect(
      await retry('same', 'README.md/x.md', () => {
        rmSync(join(cwd, 'README.md'));
        mkdirSync(join(cwd, 'README.md'));
        writeFileSync(join(cwd, 'README.md/x.md'), 'repaired');
      }),
    ).toMatchObject({ ok: true, value: { content: 'repaired' } });
    // The repaired link leads to another path, so this run does not read it.
    expect(
      await retry('other', 'dangling', () => {
        rmSync(join(cwd, 'dangling'));
        writeFileSync(join(cwd, 'target.md'), 'repaired');
        symlinkSync('target.md', join(cwd, 'dangling'));
      }),
    ).toMatchObject({ ok: false, error: { reason: 'not-regular', attempts: 2 } });
    // The target that appeared is outside cwd. The failure still says what kept the path from use.
    await rm(join(cwd, 'dangling'));
    await symlink(outside(cwd), join(cwd, 'dangling'));
    try {
      expect(
        await retry('outside', 'dangling', () => {
          writeFileSync(outside(cwd), 'secret');
        }),
      ).toEqual({
        ok: false,
        error: {
          message: 'Dangling file symlinks are unsupported.',
          kind: 'unknown',
          attempts: 2,
          reason: 'not-regular',
          path: 'dangling',
        },
      });
    } finally {
      await rm(outside(cwd));
    }
  });

  it('replay a completed read, or say that its path is broken, never that the step changed', async ({
    cwd,
    runs,
  }) => {
    await mkdir(join(cwd, 'docs'));
    await writeFile(join(cwd, 'docs/a.md'), 'saved');
    await symlink('docs', join(cwd, 'link'));
    let broken = true;
    const workflow = definition(async (ctx) => {
      const direct = await ctx.readFile('direct', 'docs/a.md');
      const linked = await ctx.readFile('linked', 'link/a.md');
      if (broken) throw new Error('tail');
      return [direct.content, linked.content];
    });
    await expect(runs.run(workflow, setup(cwd))).rejects.toThrow('tail');
    broken = false;
    await rm(join(cwd, 'docs'), { recursive: true });
    // `docs/a.md` still has the path it recorded; `link/a.md` recorded the one behind the link.
    await expect(runs.run(workflow, { ...setup(cwd), resume: true })).rejects.toThrow(
      'Step linked (read-file) failed: Dangling file symlinks are unsupported.',
    );
    const refused = await readRun(setup(cwd));
    expect(refused.steps['linked']?.status).toBe('completed');
    expect(refused.recoveryCause).toEqual({ kind: 'effect' });
    expect(refused.recoveryHint).not.toContain('--accept-code-change');
    await mkdir(join(cwd, 'docs'));
    const resumed = await runs.run(workflow, { ...setup(cwd), resume: true });
    expect(resumed.output).toEqual(['saved', 'saved']);
  });

  it('stay the cause when the mapper wraps the broken path of a completed read', async ({
    cwd,
    runs,
  }) => {
    await mkdir(join(cwd, 'docs'));
    await writeFile(join(cwd, 'docs/a.md'), 'saved');
    await symlink('docs', join(cwd, 'link'));
    let broken = true;
    const workflow = definition((ctx) =>
      ctx.map('items', ['link/a.md'], { concurrency: 1 }, async (path) => {
        const file = await ctx.readFile('read', path).catch((cause: unknown) => {
          throw new Error('mapper', { cause });
        });
        if (broken) throw new Error('tail');
        return file.content;
      }),
    );
    await expect(runs.run(workflow, setup(cwd))).rejects.toThrow('tail');
    broken = false;
    await rm(join(cwd, 'docs'), { recursive: true });
    await expect(runs.run(workflow, { ...setup(cwd), resume: true })).rejects.toThrow('mapper');
    const refused = await readRun(setup(cwd));
    expect(refused.steps['items/0/read']?.status).toBe('completed');
    expect(refused.rootCause).toMatchObject({ stepId: 'items/0/read', error: 'mapper' });
    expect(refused.recoveryCause).toEqual({ kind: 'effect' });
  });
});

describe("settled commands and files (onError: 'return')", () => {
  it('replays a settled red test on resume without invoking the process runner', async ({
    cwd,
    runs,
  }) => {
    // The m21 scenario: a caught failure used to re-run live on resume and take another branch.
    let broken = true;
    const run = vi.fn<ProcessRunner['run']>(() =>
      Promise.resolve({ ...reply, code: 1, stdout: 'FAIL a.test.ts', stderr: 'boom' }),
    );
    const workflow = definition(async (ctx) => {
      const tested = await ctx.exec('test', ['npm', 'test'], { onError: 'return' });
      await ctx.step('record', {
        input: tested.ok,
        schema: z.string(),
        run: () => {
          if (broken) throw new Error('tail');
          return tested.ok ? 'passed' : 'failed';
        },
      });
      return tested.ok ? 'passed' : { code: tested.error.code, kind: tested.error.kind };
    });
    await expect(runs.run(workflow, { ...setup(cwd), processRunner: { run } })).rejects.toThrow(
      'tail',
    );
    const saved = await readRun(setup(cwd));
    expect(saved.steps['test']).toMatchObject({
      status: 'settled-failed',
      settledError: {
        kind: 'process',
        attempts: 1,
        code: 1,
        signal: null,
        stdoutTail: 'FAIL a.test.ts',
        stderrTail: 'boom',
      },
    });
    expect(saved.steps['test']?.settledError).not.toHaveProperty('parsed');
    broken = false;
    const resumed = await runs.run(workflow, {
      ...setup(cwd),
      processRunner: { run },
      resume: true,
    });
    expect(run).toHaveBeenCalledTimes(1);
    expect(resumed.status).toBe('completed');
    expect(resumed.output).toEqual({ code: 1, kind: 'process' });
  });

  it('keeps the exit code, bounded tails and bounded parsed JSON of a settled exec.json', async ({
    cwd,
    runs,
  }) => {
    const outputs: Record<string, { code: number; stdout: string }> = {
      exit: { code: 1, stdout: JSON.stringify({ failed: ['a'], pad: 'x'.repeat(3000) }) },
      mismatch: { code: 0, stdout: '{"failed":["b"]}' },
      invalid: { code: 1, stdout: '{"failed":' },
      // A string literal of exactly SETTLED_PARSED_MAX_BYTES bytes, and one byte over it.
      bound: { code: 1, stdout: JSON.stringify('y'.repeat(16_384 - 2)) },
      oversized: { code: 1, stdout: JSON.stringify('y'.repeat(16_384 - 1)) },
      plain: { code: 1, stdout: '{"failed":["c"]}' },
    };
    const run = vi.fn<ProcessRunner['run']>((_request, invocation) => {
      const output = outputs[invocation.stepId];
      if (!output) throw new Error(`unexpected ${invocation.stepId}`);
      return Promise.resolve({ ...reply, ...output, stderr: 'e'.repeat(3000) + 'END' });
    });
    const schema = z.object({ passed: z.boolean() });
    const workflow = definition(async (ctx) => {
      for (const id of ['exit', 'mismatch', 'invalid', 'bound', 'oversized'])
        expect((await ctx.exec.json(id, ['fake'], { schema, onError: 'return' })).ok).toBe(false);
      expect((await ctx.exec('plain', ['fake'], { onError: 'return' })).ok).toBe(false);
      return null;
    });
    await runs.run(workflow, { ...setup(cwd), processRunner: { run } });
    const steps = (await readRun(setup(cwd))).steps;
    const settled = (id: string) => steps[id]?.settledError as Record<string, unknown>;
    for (const id of Object.keys(outputs)) {
      expect(steps[id]?.status).toBe('settled-failed');
      expect(settled(id)['stderrTail']).toBe('e'.repeat(1021) + 'END');
      expect((settled(id)['stdoutTail'] as string).length).toBeLessThanOrEqual(1024);
    }
    expect(settled('exit')).toMatchObject({
      kind: 'process',
      code: 1,
      signal: null,
      parsed: { failed: ['a'], pad: 'x'.repeat(3000) },
    });
    expect(settled('exit')['stdoutTail']).toHaveLength(1024);
    expect(settled('mismatch')).toMatchObject({
      kind: 'schema',
      code: 0,
      parsed: { failed: ['b'] },
    });
    expect(settled('bound')['parsed']).toBe('y'.repeat(16_384 - 2));
    for (const id of ['invalid', 'oversized', 'plain']) {
      expect(settled(id)).toMatchObject({ code: 1 });
      expect(settled(id)).not.toHaveProperty('parsed');
    }
  });

  it('settles a failed exec.json without a parsed value that a record cannot hold', async ({
    cwd,
    runs,
  }) => {
    let broken = true;
    const run = vi.fn<ProcessRunner['run']>((_request, invocation) =>
      Promise.resolve({
        ...reply,
        code: invocation.stepId === 'mismatch' ? 0 : 3,
        stdout: invocation.stepId === 'overflow' ? '{"delta":1e999}' : '{"delta":-0.0}',
      }),
    );
    const schema = z.object({ passed: z.boolean() });
    const workflow = definition(async (ctx) => {
      const results = [];
      for (const id of ['exit', 'mismatch', 'overflow'])
        results.push(await ctx.exec.json(id, ['fake'], { schema, onError: 'return' }));
      if (broken) throw new Error('tail');
      return results;
    });
    await expect(runs.run(workflow, { ...setup(cwd), processRunner: { run } })).rejects.toThrow(
      'tail',
    );
    const { steps } = await readRun(setup(cwd));
    for (const [id, stdoutTail] of [
      ['exit', '{"delta":-0.0}'],
      ['mismatch', '{"delta":-0.0}'],
      ['overflow', '{"delta":1e999}'],
    ] as const) {
      expect(steps[id]).toMatchObject({ status: 'settled-failed', settledError: { stdoutTail } });
      expect(steps[id]?.settledError).not.toHaveProperty('parsed');
    }
    broken = false;
    const { output } = await runs.run(workflow, {
      ...setup(cwd),
      processRunner: { run },
      resume: true,
    });
    expect(output).toMatchObject([{ ok: false }, { ok: false }, { ok: false }]);
    expect(run).toHaveBeenCalledTimes(3);
  });

  it('keeps the run resumable when a failure to settle holds a value that a record cannot', async ({
    cwd,
    runs,
  }) => {
    let parsed = -0;
    const runner: ProcessRunner = {
      run: () => Promise.reject(new ExecError('custom', 'process', undefined, { parsed })),
    };
    const workflow = definition((ctx) =>
      ctx.exec.json('call', ['fake'], { schema: z.null(), onError: 'return' }),
    );
    await expect(runs.run(workflow, { ...setup(cwd), processRunner: runner })).rejects.toThrow(
      'Step "call" settled error is not JSON at $.parsed: -0',
    );
    expect((await readRun(setup(cwd))).steps['call']).toMatchObject({ status: 'running' });
    parsed = 1;
    const { output } = await runs.run(workflow, {
      ...setup(cwd),
      processRunner: runner,
      resume: true,
    });
    expect(output).toMatchObject({ ok: false, error: { attempts: 2, parsed: 1 } });
  });

  it('classifies an accepted nonzero exit without JSON on stdout as process, never schema', async ({
    cwd,
    runs,
  }) => {
    const outputs: Record<
      string,
      { code: number; stdout: string; okExitCodes: NonNullable<ExecOptions['okExitCodes']> }
    > = {
      empty: { code: 1, stdout: '', okExitCodes: [0, 1] },
      unclosed: { code: 1, stdout: '[', okExitCodes: [0, 1] },
      mismatch: { code: 1, stdout: '{"failed":["b"]}', okExitCodes: [0, 1] },
      clean: { code: 0, stdout: '', okExitCodes: [0, 1] },
      any: { code: 1, stdout: '', okExitCodes: 'any' },
    };
    const run = vi.fn<ProcessRunner['run']>((_request, invocation) => {
      const output = outputs[invocation.stepId];
      if (!output) throw new Error(`unexpected ${invocation.stepId}`);
      return Promise.resolve({ ...reply, code: output.code, stdout: output.stdout });
    });
    const schema = z.object({ passed: z.boolean() });
    const workflow = definition(async (ctx) => {
      for (const [id, output] of Object.entries(outputs)) {
        const settled = await ctx.exec.json(id, ['fake'], {
          schema,
          okExitCodes: output.okExitCodes,
          onError: 'return',
        });
        expect(settled.ok).toBe(false);
      }
      return null;
    });
    await runs.run(workflow, { ...setup(cwd), processRunner: { run } });
    const steps = (await readRun(setup(cwd))).steps;
    const settled = (id: string) => steps[id]?.settledError as Record<string, unknown>;
    for (const id of ['empty', 'unclosed', 'any']) {
      expect(settled(id)).toMatchObject({ kind: 'process', code: 1, signal: null });
      expect(settled(id)['message']).toMatch(/^Command exited with 1 without JSON on stdout: /u);
      expect(settled(id)).not.toHaveProperty('parsed');
    }
    expect(settled('mismatch')).toMatchObject({
      kind: 'schema',
      code: 1,
      parsed: { failed: ['b'] },
    });
    expect(settled('mismatch')['message']).toBe(
      'Command stdout did not match its JSON schema: passed: Invalid input: expected boolean, received undefined',
    );
    expect(settled('clean')).toMatchObject({ kind: 'schema', code: 0 });
    expect(settled('clean')['message']).toMatch(/^Command stdout did not match its JSON schema: /u);
    expect(settled('clean')).not.toHaveProperty('parsed');
  });

  it('ends the message of a rejected command with what it printed on stderr (#763)', async ({
    cwd,
    runs,
  }) => {
    const reports: Record<string, Partial<ExecResult> & { json?: true; message: string }> = {
      silent: { code: 2, message: 'Command exited with 2.' },
      blank: { code: 2, stderr: ' \n\n', message: 'Command exited with 2.' },
      lines: {
        code: 128,
        stderr: "fatal: ambiguous argument 'nope'\nUse '--':\n\t'git <command>'\n",
        message:
          "Command exited with 128. stderr: fatal: ambiguous argument 'nope' Use '--': 'git <command>'",
      },
      killed: {
        code: null,
        signal: 'SIGKILL',
        stderr: 'out of memory',
        message: 'Command exited with SIGKILL. stderr: out of memory',
      },
      full: {
        code: 1,
        stderr: 'y'.repeat(1024),
        message: `Command exited with 1. stderr: ${'y'.repeat(1024)}`,
      },
      // The reason comes first and a stack trace after it, or the other way round.
      long: {
        code: 1,
        stderr: `Error: no module dep\n${'z'.repeat(5000)}\nSUMMARY`,
        message: `Command exited with 1. stderr: Error: no module dep ${'z'.repeat(491)} … ${'z'.repeat(504)} SUMMARY`,
      },
      'no-json': {
        json: true,
        code: 1,
        stderr: 'gh: HTTP 502\n',
        message:
          'Command exited with 1 without JSON on stdout: Unexpected end of JSON input; stderr: gh: HTTP 502',
      },
    };
    const processRunner: ProcessRunner = {
      run: (_request, { stepId }) => {
        const { code, signal, stderr } = reports[stepId] ?? expect.fail(stepId);
        return Promise.resolve({
          ...reply,
          stdout: '',
          code: code ?? null,
          signal: signal ?? null,
          stderr: stderr ?? '',
        });
      },
    };
    const run = await runs.run(
      definition(async (ctx) => {
        const messages: Record<string, unknown> = {};
        for (const [id, { json }] of Object.entries(reports)) {
          const result = json
            ? await ctx.exec.json(id, ['tool'], {
                schema: z.null(),
                okExitCodes: 'any',
                onError: 'return',
              })
            : await ctx.exec(id, ['tool'], { onError: 'return' });
          messages[id] = result.ok ? 'ok' : [result.error.kind, result.error.message];
        }
        return messages;
      }),
      { ...setup(cwd), processRunner },
    );
    expect(run.output).toEqual(
      Object.fromEntries(
        Object.entries(reports).map(([id, { message }]) => [id, ['process', message]]),
      ),
    );
  });

  it('throws the no-JSON process failure with its SyntaxError cause and retries it on process', async ({
    cwd,
    runs,
  }) => {
    let calls = 0;
    const run = vi.fn<ProcessRunner['run']>(() => {
      calls += 1;
      return Promise.resolve({ ...reply, code: 1, stdout: calls === 1 ? '' : '[' });
    });
    let thrown: unknown;
    await expect(
      runs.run(
        definition(async (ctx) => {
          try {
            return await ctx.exec.json('read', ['fake'], {
              schema: z.array(z.number()),
              okExitCodes: [0, 1],
              retry: { maxAttempts: 2, delayMs: 0, on: ['process'] },
            });
          } catch (error) {
            thrown = error;
            throw error;
          }
        }),
        { ...setup(cwd), processRunner: { run } },
      ),
    ).rejects.toThrow();
    expect(run).toHaveBeenCalledTimes(2);
    expect(thrown).toBeInstanceOf(ExecError);
    const error = thrown as ExecError;
    expect(error.kind).toBe('process');
    expect(error.cause).toBeInstanceOf(SyntaxError);
    expect(error.parsed).toBeUndefined();
    expect(error.diagnostics).toMatchObject({ code: 1, stdoutTail: '[' });
    expect(error.message).toBe(
      `Command exited with 1 without JSON on stdout: ${(error.cause as SyntaxError).message}`,
    );
    const history = (await readRun(setup(cwd))).steps['read']?.attemptHistory ?? [];
    expect(history.map((attempt) => attempt.errorKind)).toEqual(['process', 'process']);
  });

  it('settles a command timeout with kind timeout and replays it', async ({ cwd, runs }) => {
    const workflow = definition(async (ctx) => {
      const result = await ctx.exec('slow', node('setTimeout(() => {}, 30000)'), {
        timeoutMs: 200,
        onError: 'return',
      });
      return result.ok ? 'finished' : result.error.kind;
    });
    expect((await runs.run(workflow, { ...setup(cwd), processRunner: native })).output).toBe(
      'timeout',
    );
    const saved = (await readRun(setup(cwd))).steps['slow'];
    expect(saved).toMatchObject({
      status: 'settled-failed',
      settledError: { kind: 'timeout', code: null },
    });
    const run = vi.fn<ProcessRunner['run']>();
    const resumed = await runs.run(workflow, {
      ...setup(cwd),
      processRunner: { run },
      resume: true,
    });
    expect(resumed.output).toBe('timeout');
    expect(run).not.toHaveBeenCalled();
  });

  it('rejects a missing process adapter without settling, then runs the command live on resume', async ({
    cwd,
    runs,
  }) => {
    const workflow = definition(async (ctx) => {
      const result = await ctx.exec('one', ['fake'], {
        onError: 'return',
        // Accepted, but a configuration failure is fatal before the filter is read (#514).
        retry: { maxAttempts: 3, delayMs: 0, on: ['configuration'] },
      });
      return result.ok ? result.value.stdout : 'settled';
    });
    const error: unknown = await runs.run(workflow, setup(cwd)).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(WorkflowRunError);
    expect((error as WorkflowRunError).cause).toBeInstanceOf(ConfigurationError);
    const failed = await readRun(setup(cwd));
    const step = failed.steps['one'];
    expect(step?.status).toBe('failed');
    expect(step?.settledError).toBeUndefined();
    expect(step?.attemptHistory?.map((attempt) => attempt.errorKind)).toEqual(['configuration']);
    expect(failed.rootCause).toMatchObject({ stepId: 'one', errorKind: 'configuration' });
    const run = vi.fn<ProcessRunner['run']>(() => Promise.resolve(reply));
    const resumed = await runs.run(workflow, {
      ...setup(cwd),
      processRunner: { run },
      resume: true,
    });
    expect(resumed.output).toBe('hello');
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('rejects a cancelled command instead of settling it', async ({ cwd, runs }) => {
    const controller = new AbortController();
    const run: ProcessRunner['run'] = (_request, invocation) =>
      new Promise((_resolve, reject) => {
        invocation.signal.addEventListener('abort', () => {
          reject(invocation.signal.reason as Error);
        });
        controller.abort(new Error('interrupt'));
      });
    await expect(
      runs.run(
        definition((ctx) => ctx.exec('cancel', ['fake'], { onError: 'return' })),
        { ...setup(cwd), processRunner: { run }, signal: controller.signal },
      ),
    ).rejects.toThrow();
    const step = (await readRun(setup(cwd))).steps['cancel'];
    expect(step?.status).toBe('cancelled');
    expect(step?.settledError).toBeUndefined();
  });

  it('settles an oversized read and an ifMatch conflict and replays them after the files change', async ({
    cwd,
    runs,
  }) => {
    await writeFile(join(cwd, 'big'), '12345');
    await writeFile(join(cwd, 'target'), 'external');
    let broken = true;
    const workflow = definition(async (ctx) => {
      const read = await ctx.readFile('read', 'big', { maxBytes: 4, onError: 'return' });
      const write = await ctx.writeFile('write', 'target', 'desired', {
        ifMatch: fileDigest('expected'),
        onError: 'return',
      });
      if (broken) throw new Error('tail');
      return {
        read: read.ok ? read.value.content : read.error.message,
        write: write.ok ? write.value.sha256 : write.error.kind,
      };
    });
    await expect(runs.run(workflow, setup(cwd))).rejects.toThrow('tail');
    const steps = (await readRun(setup(cwd))).steps;
    expect(steps['read']).toMatchObject({
      status: 'settled-failed',
      settledError: { attempts: 1 },
    });
    expect(steps['read']?.settledError?.message).toContain('snapshot limit');
    expect(steps['write']).toMatchObject({
      status: 'settled-failed',
      settledError: { kind: 'unknown', attempts: 1 },
    });
    expect(steps['write']?.settledError?.message).toContain('ifMatch');
    expect(steps['write']?.settledError).not.toHaveProperty('code');
    // Now both effects would succeed live; the settled outcomes still replay.
    await writeFile(join(cwd, 'big'), '1234');
    await writeFile(join(cwd, 'target'), 'expected');
    broken = false;
    const resumed = await runs.run(workflow, { ...setup(cwd), resume: true });
    expect(resumed.output).toMatchObject({ write: 'unknown' });
    expect((resumed.output as { read: string }).read).toContain('snapshot limit');
    expect(await readFile(join(cwd, 'target'), 'utf8')).toBe('expected');
  });

  it('settles each file failure with its own reason and replays it after the files change (#755)', async ({
    cwd,
    runs,
  }) => {
    await writeFile(join(cwd, 'big'), '12345');
    await writeFile(join(cwd, 'binary'), Buffer.from([0xff, 0xfe]));
    await writeFile(join(cwd, 'target'), 'present');
    const present = fileDigest('present');
    const expected = fileDigest('expected');
    let broken = true;
    const workflow = definition(async (ctx) => {
      const back = { onError: 'return' } as const;
      const settled = {
        missing: await ctx.readFile('missing', 'docs/none.md', back),
        directory: await ctx.readFile('directory', '.', back),
        big: await ctx.readFile('big', 'big', { ...back, maxBytes: 4 }),
        binary: await ctx.readFile('binary', 'binary', back),
        create: await ctx.writeFile('create', 'target', 'new', { ...back, ifMatch: null }),
        stale: await ctx.writeFile('stale', 'target', 'new', { ...back, ifMatch: expected }),
        gone: await ctx.writeFile('gone', 'docs/none.md', 'new', { ...back, ifMatch: expected }),
        over: await ctx.writeFile('over', '.', 'new', back),
      };
      if (broken) throw new Error('tail');
      return Object.fromEntries(
        Object.entries(settled).map(([name, result]) => [name, result.ok ? null : result.error]),
      );
    });
    const failure = (reason: string, path: string, message: string, fields: object = {}) => ({
      message,
      kind: 'unknown',
      attempts: 1,
      reason,
      path,
      ...fields,
    });
    const failures = {
      missing: failure(
        'missing',
        'docs/none.md',
        'ENOENT: cannot read docs/none.md; the file does not exist.',
      ),
      directory: failure('not-regular', '.', 'File effects require a regular file.'),
      big: failure('too-large', 'big', 'File exceeds its 4-byte snapshot limit.'),
      binary: failure(
        'not-utf8',
        'binary',
        'File is not valid UTF-8; use a local callback for binary content.',
      ),
      create: failure(
        'exists',
        'target',
        `File ifMatch failed: target already exists (sha256 ${present}); ifMatch: null creates only a missing file.`,
        { foundSha256: present },
      ),
      stale: failure(
        'changed',
        'target',
        `File ifMatch failed: target has sha256 ${present}, not the expected ${expected}.`,
        { foundSha256: present },
      ),
      gone: failure(
        'missing',
        'docs/none.md',
        `File ifMatch failed: docs/none.md is missing; ifMatch expected sha256 ${expected}.`,
        { foundSha256: null },
      ),
      over: failure('not-regular', '.', 'File effects require a regular file.'),
    };
    await expect(runs.run(workflow, setup(cwd))).rejects.toThrow('tail');
    const saved = (await readRun(setup(cwd))).steps;
    for (const [id, error] of Object.entries(failures))
      expect(saved[id], id).toMatchObject({ status: 'settled-failed', settledError: error });
    await expect(stat(join(cwd, 'docs'))).rejects.toThrow('ENOENT');
    // Every effect would now end otherwise; the settled reasons still replay.
    await mkdir(join(cwd, 'docs'));
    await writeFile(join(cwd, 'docs/none.md'), 'expected');
    await writeFile(join(cwd, 'big'), '1');
    await writeFile(join(cwd, 'binary'), 'text');
    await rm(join(cwd, 'target'));
    broken = false;
    expect((await runs.run(workflow, { ...setup(cwd), resume: true })).output).toEqual(failures);
  });

  // Windows has no socket files.
  it.skipIf(process.platform === 'win32')(
    'settles a socket, which cannot even be opened, as not-regular (#755)',
    async ({ cwd, runs }) => {
      const server = createServer();
      await new Promise<void>((resolve) => server.listen(join(cwd, 's.sock'), resolve));
      try {
        const run = await runs.run(
          definition(async (ctx) => [
            await ctx.readFile('read', 's.sock', { onError: 'return' }),
            await ctx.writeFile('write', 's.sock', 'new', { ifMatch: null, onError: 'return' }),
          ]),
          setup(cwd),
        );
        const failure = {
          ok: false,
          error: {
            message: 'File effects require a regular file.',
            kind: 'unknown',
            attempts: 1,
            reason: 'not-regular',
            path: 's.sock',
          },
        };
        expect(run.output).toEqual([failure, failure]);
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    },
  );

  it('does not retry a missing file as a failed command, and rethrows its reason (#755)', async ({
    cwd,
    runs,
  }) => {
    let caught: unknown;
    const workflow = definition(async (ctx) => {
      await ctx.readFile('read', 'none.md').catch((error: unknown) => {
        caught = error;
      });
      return null;
    });
    await runs.run(workflow, {
      ...setup(cwd),
      policy: [
        { kind: 'step', match: 'read', retry: { maxAttempts: 3, delayMs: 0, on: ['process'] } },
      ],
    });
    expect(caught).toMatchObject({ reason: 'missing', path: 'none.md', code: 'ENOENT' });
    const step = (await readRun(setup(cwd))).steps['read'];
    expect(step?.attemptHistory?.map((attempt) => attempt.errorKind)).toEqual(['unknown']);
    expect(step?.error).not.toContain(cwd);
  });

  it.for(['exec', 'readFile', 'writeFile'] as const)(
    'refuses to drop onError from a settled %s on resume',
    async (effect, { cwd, runs }) => {
      await writeFile(join(cwd, 'big'), '12345');
      await writeFile(join(cwd, 'target'), 'external');
      let onError: { readonly onError?: 'return' } = { onError: 'return' };
      const run = vi.fn<ProcessRunner['run']>(() => Promise.resolve({ ...reply, code: 1 }));
      const workflow = definition(async (ctx) => {
        if (effect === 'exec') await ctx.exec('one', ['fake'], onError);
        else if (effect === 'readFile')
          await ctx.readFile('one', 'big', { maxBytes: 4, ...onError });
        else
          await ctx.writeFile('one', 'target', 'desired', {
            ifMatch: fileDigest('expected'),
            ...onError,
          });
        throw new Error('tail');
      });
      await expect(runs.run(workflow, { ...setup(cwd), processRunner: { run } })).rejects.toThrow(
        'tail',
      );
      expect((await readRun(setup(cwd))).steps['one']?.status).toBe('settled-failed');
      onError = {};
      await expect(
        runs.run(workflow, { ...setup(cwd), processRunner: { run }, resume: true }),
      ).rejects.toThrow('onError changed');
      expect(run.mock.calls.length).toBeLessThanOrEqual(1);
    },
  );
});
