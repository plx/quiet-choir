import { mkdir, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, expectTypeOf, vi } from 'vitest';
import {
  defineWorkflow,
  ExecError,
  NodeProcessRunner,
  readRun,
  z,
  type Command,
  type CommandPollOptions,
  type CommandPollSource,
  type DeadlineOutcome,
  type ExecOptions,
  type ExecResult,
  type ExecStepError,
  type HarnessInvocation,
  type JsonValue,
  type OutputExcerpt,
  type PollCommandExecOptions,
  type PollErrorPolicy,
  type PollOptions,
  type PollOutcome,
  type PollSource,
  type ProcessRunner,
  type ProcessRunRequest,
  type Settled,
  type StepContext,
  type StepExecOptions,
  type WorkflowContext,
  type WorktreeHandle,
} from '../src/index.js';
import { FixtureProcessRunner } from '../src/harnesses/fixture-exec.js';
import { RehearsalHarness } from '../src/workflow/loader/rehearsal.js';
import * as std from '../src/std/index.js';
import { retainedBytes } from '../src/workflow/runtime/exec-output.js';
import { prepareExec } from '../src/workflow/runtime/exec.js';
import {
  MAX_INNER_COMMAND_BYTES,
  MAX_INNER_COMMANDS,
  MAX_RUN_INNER_COMMAND_BYTES,
  recordInnerCommands,
  type InnerCommand,
  type InnerCommands,
} from '../src/workflow/runtime/inner-commands.js';
import { cappedHang } from './setup/hang.js';
import { it } from './setup/state-dir.js';

const definition = (run: (ctx: WorkflowContext) => Promise<unknown>) =>
  defineWorkflow({ name: 'step-exec', version: '1', input: z.null(), output: z.unknown(), run });
const setup = (cwd: string, runId = 'test') => ({
  cwd,
  stateDir: join(cwd, 'state'),
  runId,
  input: null,
});
const reply = (stdout = '', code = 0): ExecResult => ({
  code,
  signal: null,
  stdout,
  stderr: '',
  truncated: false,
  durationMs: 1,
});
const node = (code: string): Command => [process.execPath, '-e', code];

/** A runner that records each request and invocation and answers with `answer`. */
function recorder(answer: (request: ProcessRunRequest) => ExecResult = () => reply('{}')) {
  const seen: { request: ProcessRunRequest; invocation: HarnessInvocation }[] = [];
  const runner: ProcessRunner = {
    run: (request, invocation) => {
      seen.push({ request, invocation });
      return Promise.resolve(answer(request));
    },
  };
  return { seen, runner };
}

/** A poll that completes on its first check with whatever `observe` returns. */
function poll<T>(
  ctx: WorkflowContext,
  id: string,
  schema: z.ZodType<T>,
  observe: PollSource<T>['observe'],
  extra: { readonly onError?: PollErrorPolicy; readonly observeTimeoutMs?: number } = {},
) {
  return ctx.poll(id, { input: null, schema, every: 1, timeoutMs: 60_000, observe, ...extra });
}

describe('types', () => {
  it('types exec and exec.json in step callbacks and poll observers', () => {
    const schema = z.object({ number: z.number() });
    interface Pr {
      number: number;
    }
    const check = (ctx: WorkflowContext, handle: WorktreeHandle) => {
      void ctx.step('typed', {
        input: null,
        schema: z.null(),
        run: (context) => {
          expectTypeOf(context.exec.json(['gh', 'pr', 'view'], { schema })).toEqualTypeOf<
            Promise<Pr>
          >();
          expectTypeOf(
            context.exec.json(['gh', 'pr', 'view'], { schema, onError: 'return' }),
          ).toEqualTypeOf<Promise<Settled<Pr, ExecStepError>>>();
          expectTypeOf(context.exec(['gh', 'pr', 'view'])).toEqualTypeOf<Promise<ExecResult>>();
          expectTypeOf(context.exec(['gh'], { onError: 'return' })).toEqualTypeOf<
            Promise<Settled<ExecResult, ExecStepError>>
          >();
          void context.exec(['gh'], { live: true });
          void context.exec.json(['gh'], { schema, live: true });
          // @ts-expect-error inner commands cannot select a worktree.
          void context.exec(['gh'], { worktree: handle });
          // @ts-expect-error inner commands are never retried by the runtime.
          void context.exec(['gh'], { retry: { maxAttempts: 2 } });
          void context.exec.json(['gh'], { schema, meta: { op: 'pr.view' } });
          return null;
        },
      });
      void poll(ctx, 'observed', schema, async (context) => {
        expectTypeOf(context.exec.json(['gh', 'pr', 'view'], { schema })).toEqualTypeOf<
          Promise<Pr>
        >();
        expectTypeOf(
          context.exec.json(['gh', 'pr', 'view'], { schema, onError: 'return' }),
        ).toEqualTypeOf<Promise<Settled<Pr, ExecStepError>>>();
        expectTypeOf(context.exec.json(['gh'], { schema, live: true })).toEqualTypeOf<
          Promise<Pr>
        >();
        expectTypeOf(context.exec(['gh'], { live: true, onError: 'return' })).toEqualTypeOf<
          Promise<Settled<ExecResult, ExecStepError>>
        >();
        // @ts-expect-error inner commands cannot select a worktree.
        void context.exec(['gh'], { worktree: handle });
        void context.exec(['gh'], { meta: { op: 'pr.view' } });
        // A poll context is still usable where a step context is expected.
        expectTypeOf(context).toExtend<StepContext>();
        return { done: true, value: await context.exec.json(['gh'], { schema }) };
      });
    };
    expect(check).toBeTypeOf('function');
  });
});

describe('command poll types', () => {
  it('infers the output, value and note types of a command poll and keeps it apart from observe', () => {
    const checks = z.array(z.object({ name: z.string(), state: z.string() }));
    type Checks = z.infer<typeof checks>;
    const check = async (ctx: WorkflowContext) => {
      const outcome = await ctx.poll('ci', {
        input: { pr: 1 },
        schema: z.enum(['green', 'red']),
        every: 30_000,
        timeoutMs: 600_000,
        command: ['gh', 'pr', 'checks', '1', '--json', 'name,state'],
        output: checks,
        commandOptions: { maxOutputBytes: 65_536, env: { GH_PAGER: '' } },
        live: true,
        done: (output, previous) => {
          expectTypeOf(output).toEqualTypeOf<Checks>();
          expectTypeOf(previous.note).toEqualTypeOf<JsonValue | null>();
          expectTypeOf(previous.checks).toEqualTypeOf<number>();
          // A literal value keeps its type against an enum schema without `as const`.
          return output.every((entry) => entry.state === 'SUCCESS')
            ? { done: true, value: 'green' }
            : { done: false, note: { pending: output.length } };
        },
      });
      expectTypeOf(outcome).toEqualTypeOf<PollOutcome<'green' | 'red'> | DeadlineOutcome>();
      await ctx.poll<boolean, Checks, { seen: boolean }>('typed-note', {
        input: null,
        schema: z.boolean(),
        every: 1,
        deadline: 1,
        command: { shell: 'gh pr checks 1 --json name,state' },
        output: checks,
        // done may be asynchronous.
        done: async (_output, previous) => {
          expectTypeOf(previous.note).toEqualTypeOf<{ seen: boolean } | null>();
          return Promise.resolve({ done: false, note: { seen: true } });
        },
      });
      // With noteSchema, N is inferred: no type arguments needed.
      await ctx.poll('schema-note', {
        input: null,
        schema: z.boolean(),
        every: 1,
        deadline: 1,
        command: ['gh', 'pr', 'checks', '1'],
        output: checks,
        noteSchema: z.object({ green: z.boolean() }),
        done: (output, previous) => {
          expectTypeOf(output).toEqualTypeOf<Checks>();
          expectTypeOf(previous.note).toEqualTypeOf<{ green: boolean } | null>();
          return { done: false, note: { green: previous.note?.green ?? output.length === 0 } };
        },
      });
      // ctx.wait accepts the command form too; there done's output is unknown, so narrow it.
      const waited = await ctx.wait('either', {
        timeoutMs: 1,
        poll: {
          input: null,
          schema: z.literal('done'),
          every: 1,
          command: ['gh', 'pr', 'view'],
          output: z.object({ state: z.string() }),
          done: (output) => {
            expectTypeOf(output).toEqualTypeOf<unknown>();
            return (output as { state: string }).state === 'MERGED'
              ? { done: true, value: 'done' }
              : { done: false };
          },
        },
      });
      expectTypeOf(waited).toEqualTypeOf<PollOutcome<'done'> | DeadlineOutcome>();
    };
    expect(check).toBeTypeOf('function');
    // The two forms exclude each other, and a command poll's options have no timeoutMs or onError.
    expectTypeOf<CommandPollSource<null>['observe']>().toEqualTypeOf<undefined>();
    expectTypeOf<PollSource<null>['command']>().toEqualTypeOf<undefined>();
    expectTypeOf<PollCommandExecOptions>().not.toHaveProperty('timeoutMs');
    expectTypeOf<PollCommandExecOptions>().not.toHaveProperty('onError');
    expectTypeOf<PollCommandExecOptions>().not.toHaveProperty('live');
    expectTypeOf<PollCommandExecOptions>().toHaveProperty('maxOutputBytes');
    expectTypeOf<{
      input: null;
      schema: z.ZodNull;
      every: 1;
      timeoutMs: 1;
      command: ['gh'];
      output: z.ZodNull;
      done: () => { done: false };
      observe: () => Promise<{ done: false }>;
    }>().not.toExtend<CommandPollOptions<null, null>>();
    expectTypeOf<{
      input: null;
      schema: z.ZodNull;
      every: 1;
      timeoutMs: 1;
      command: ['gh'];
      output: z.ZodNull;
      commandOptions: { timeoutMs: 1 };
      done: () => { done: false };
    }>().not.toExtend<CommandPollOptions<null, null>>();
  });

  it('keeps literal terminal values in poll callbacks and infers T only from schema', () => {
    type Color = PollOutcome<'green' | 'red'> | DeadlineOutcome;
    const check = async (ctx: WorkflowContext, ready: boolean) => {
      const color = z.enum(['green', 'red']);
      const output = z.object({ ok: z.boolean() });
      // Callbacks without parameters, with conditional and statement returns, in both forms.
      expectTypeOf(
        await ctx.poll('observe-zero-conditional', {
          input: null,
          schema: color,
          every: 1,
          timeoutMs: 1,
          // eslint-disable-next-line @typescript-eslint/require-await -- the shape under test.
          observe: async () => (ready ? { done: true, value: 'green' } : { done: false }),
        }),
      ).toEqualTypeOf<Color>();
      expectTypeOf(
        await ctx.poll('observe-zero-statements', {
          input: null,
          schema: color,
          every: 1,
          timeoutMs: 1,
          // eslint-disable-next-line @typescript-eslint/require-await -- the shape under test.
          observe: async () => {
            if (ready) return { done: true, value: 'red' };
            return { done: false, note: 'waiting' };
          },
        }),
      ).toEqualTypeOf<Color>();
      expectTypeOf(
        await ctx.poll('done-zero-conditional', {
          input: null,
          schema: color,
          every: 1,
          deadline: 1,
          command: ['gh', 'pr', 'checks'],
          output,
          done: () => (ready ? { done: true, value: 'green' } : { done: false }),
        }),
      ).toEqualTypeOf<Color>();
      expectTypeOf(
        await ctx.poll('done-zero-statements', {
          input: null,
          schema: color,
          every: 1,
          deadline: 1,
          command: ['gh', 'pr', 'checks'],
          output,
          done: () => {
            if (ready) return { done: true, value: 'red' };
            return { done: false };
          },
        }),
      ).toEqualTypeOf<Color>();
      // T comes from the schema, never from a callback's literal.
      expectTypeOf(
        await ctx.poll('observe-string', {
          input: null,
          schema: z.string(),
          every: 1,
          timeoutMs: 1,
          // eslint-disable-next-line @typescript-eslint/require-await -- the shape under test.
          observe: async () => ({ done: true, value: 'green' }),
        }),
      ).toEqualTypeOf<PollOutcome<string> | DeadlineOutcome>();
      expectTypeOf(
        await ctx.poll('done-string', {
          input: null,
          schema: z.string(),
          every: 1,
          timeoutMs: 1,
          command: ['gh'],
          output,
          done: () => ({ done: true, value: 'green' }),
        }),
      ).toEqualTypeOf<PollOutcome<string> | DeadlineOutcome>();
      // N still comes from noteSchema and O from output.
      await ctx.poll('observe-noted', {
        input: null,
        schema: color,
        every: 1,
        timeoutMs: 1,
        noteSchema: z.object({ seen: z.number() }),
        // eslint-disable-next-line @typescript-eslint/require-await -- the shape under test.
        observe: async ({ previous }) => {
          expectTypeOf(previous.note).toEqualTypeOf<{ seen: number } | null>();
          return previous.note ? { done: true, value: 'red' } : { done: false, note: { seen: 1 } };
        },
      });
      await ctx.poll('done-noted', {
        input: null,
        schema: color,
        every: 1,
        timeoutMs: 1,
        command: ['gh'],
        output,
        noteSchema: z.object({ seen: z.number() }),
        done: (result, previous) => {
          expectTypeOf(result).toEqualTypeOf<{ ok: boolean }>();
          expectTypeOf(previous.note).toEqualTypeOf<{ seen: number } | null>();
          return result.ok ? { done: true, value: 'green' } : { done: false, note: { seen: 1 } };
        },
      });
      // An array literal is accepted against an array schema, and T stays the schema's own type.
      expectTypeOf(
        await ctx.poll('observe-array', {
          input: null,
          schema: z.array(z.number()),
          every: 1,
          timeoutMs: 1,
          // eslint-disable-next-line @typescript-eslint/require-await -- the shape under test.
          observe: async () => (ready ? { done: true, value: [1, 2] } : { done: false }),
        }),
      ).toEqualTypeOf<PollOutcome<number[]> | DeadlineOutcome>();
      // A prebuilt source is still accepted.
      const prebuilt: PollOptions<'green' | 'red'> = {
        input: null,
        schema: color,
        every: 1,
        timeoutMs: 1,
        observe: () => Promise.resolve({ done: true, value: 'green' }),
      };
      expectTypeOf(await ctx.poll('prebuilt', prebuilt)).toEqualTypeOf<Color>();
      await ctx.poll('empty-command', {
        input: null,
        schema: color,
        every: 1,
        timeoutMs: 1,
        // @ts-expect-error a command poll's argv cannot be empty.
        command: [],
        output,
        done: () => ({ done: false }),
      });
    };
    expect(check).toBeTypeOf('function');
  });
});

describe('step callbacks', () => {
  it('rejects worktree, retry, a bad live and a non-JSON label at runtime before reaching the runner', async ({
    cwd,
    runs,
  }) => {
    const { seen, runner } = recorder();
    for (const [index, options] of [
      { live: 'yes' },
      { worktree: true },
      { retry: { maxAttempts: 2 } },
      { meta: { op: () => undefined } },
    ].entries()) {
      const failure = await runs
        .run(
          definition((ctx) =>
            ctx.step('parent', {
              input: null,
              schema: z.unknown(),
              // A JavaScript author can pass anything; the strict schema refuses it.
              run: (context) => context.exec(['gh'], options as unknown as Record<string, never>),
            }),
          ),
          { ...setup(cwd, `bad-${String(index)}`), processRunner: runner },
        )
        .catch((error: unknown) => error);
      expect(String(failure)).toMatch(/Step parent: invalid context\.exec options/u);
      expect(String(failure)).toContain(Object.keys(options)[0]);
    }
    expect(seen).toEqual([]);
  });

  it('passes meta to the runner as a label and records it nowhere (#675)', async ({
    cwd,
    runs,
  }) => {
    const { seen, runner } = recorder();
    const parent = (ctx: WorkflowContext, meta: Record<string, JsonValue> | undefined) =>
      ctx.step('parent', {
        input: null,
        schema: z.unknown(),
        run: (context) => context.exec.json(['gh'], { schema: z.unknown(), ...(meta && { meta }) }),
      });
    const labelled = await runs.run(
      definition((ctx) => parent(ctx, { integration: 'github', op: 'pr.head' })),
      { ...setup(cwd, 'labelled'), processRunner: runner },
    );
    const plain = await runs.run(
      definition((ctx) => parent(ctx, undefined)),
      { ...setup(cwd, 'plain'), processRunner: runner },
    );
    expect(seen.map(({ request }) => request.meta)).toEqual([
      { integration: 'github', op: 'pr.head' },
      undefined,
    ]);
    expect(seen[1]?.request).not.toHaveProperty('meta');
    expect(labelled.steps['parent']).not.toHaveProperty('meta');
    expect(labelled.steps['parent']?.innerCommands).toEqual(plain.steps['parent']?.innerCommands);
  });

  it('runs under the parent step and attempt with exec defaults, overrides and env overlay', async ({
    cwd,
    runs,
  }) => {
    const { seen, runner } = recorder((request) => reply(request.schema ? '{"n":1}' : 'plain'));
    await mkdir(join(cwd, 'sub'));
    const run = await runs.run(
      definition((ctx) =>
        ctx.step('parent', {
          input: null,
          schema: z.unknown(),
          run: async (context) => {
            const plain = await context.exec(['gh', 'pr', 'list'], { env: { TOKEN_HINT: 'x' } });
            const parsed = await context.exec.json(['gh', 'pr', 'view'], {
              schema: z.object({ n: z.number() }),
              cwd: 'sub',
              timeoutMs: 1234,
              maxOutputBytes: 99,
              input: 'stdin',
            });
            return { plain: plain.stdout, parsed };
          },
        }),
      ),
      { ...setup(cwd), processRunner: runner },
    );
    expect(run.output).toEqual({ plain: 'plain', parsed: { n: 1 } });
    expect(seen.map(({ invocation }) => [invocation.stepId, invocation.attempt])).toEqual([
      ['parent', 1],
      ['parent', 1],
    ]);
    expect(seen[0]?.request).toEqual({
      command: ['gh', 'pr', 'list'],
      cwd,
      env: { TOKEN_HINT: 'x' },
      inheritEnv: true,
      input: '',
      timeoutMs: 300_000,
      maxOutputBytes: 1_048_576,
      capture: 'truncate',
      schema: null,
      nested: true,
    });
    expect(seen[1]?.request).toMatchObject({
      cwd: join(cwd, 'sub'),
      input: 'stdin',
      timeoutMs: 1234,
      maxOutputBytes: 99,
      capture: 'error',
      nested: true,
    });
    expect(seen[1]?.request.schema).toMatchObject({ type: 'object' });
    // Inner commands write no checkpoint and no step record of their own.
    expect(Object.keys(run.steps)).toEqual(['parent']);
    const saved = await readRun(setup(cwd));
    expect(Object.keys(saved.steps)).toEqual(['parent']);
    expect(saved.steps['parent']?.exec).toBeUndefined();
  });

  it('rejects a reserved environment key and an exec.json call without a schema', async ({
    cwd,
    runs,
  }) => {
    const { seen, runner } = recorder();
    const reserved = runs.run(
      definition((ctx) =>
        ctx.step('parent', {
          input: null,
          schema: z.unknown(),
          run: (context) => context.exec(['gh'], { env: { QUIET_CHOIR_STEP_ID: 'spoof' } }),
        }),
      ),
      { ...setup(cwd, 'reserved'), processRunner: runner },
    );
    await expect(reserved).rejects.toThrow('reserved');
    const schemaless = runs.run(
      definition((ctx) =>
        ctx.step('parent', {
          input: null,
          schema: z.unknown(),
          run: (context) => context.exec.json(['gh'], {} as { schema: z.ZodType }),
        }),
      ),
      { ...setup(cwd, 'schemaless'), processRunner: runner },
    );
    await expect(schemaless).rejects.toThrow(
      'Step parent: context.exec.json requires a Zod schema.',
    );
    expect(seen).toEqual([]);
  });

  it('gives the child the parent step metadata and idempotency key', async ({ cwd, runs }) => {
    const run = await runs.run(
      definition((ctx) =>
        ctx.step('parent', {
          input: null,
          schema: z.unknown(),
          run: async (context) => ({
            key: context.idempotencyKey,
            env: await context.exec.json(
              node(
                `const e=process.env;console.log(JSON.stringify({key:e.QUIET_CHOIR_IDEMPOTENCY_KEY,step:e.QUIET_CHOIR_STEP_ID,attempt:e.QUIET_CHOIR_ATTEMPT,run:e.QUIET_CHOIR_RUN_ID}))`,
              ),
              { schema: z.record(z.string(), z.string()) },
            ),
          }),
        }),
      ),
      { ...setup(cwd), processRunner: new NodeProcessRunner() },
    );
    expect(run.output).toEqual({
      key: 'test/parent',
      env: { key: 'test/parent', step: 'parent', attempt: '1', run: 'test' },
    });
  });

  it('prefers execRunner and lets exec fixture rules answer inner commands by the parent ID', async ({
    cwd,
    runs,
  }) => {
    const real = recorder(() => reply('real'));
    const fixtures = new FixtureProcessRunner(
      {
        version: 1,
        calls: [],
        exec: [
          { step: 'parent', argvPrefix: ['gh', 'pr', 'view'], json: { state: 'OPEN' } },
          { step: 'parent', argvPrefix: ['gh', 'pr', 'checks'], stdout: 'green' },
        ],
      },
      real.runner,
    );
    const unused = recorder();
    const run = await runs.run(
      definition((ctx) =>
        ctx.step('parent', {
          input: null,
          schema: z.unknown(),
          run: async (context) => ({
            view: await context.exec.json(['gh', 'pr', 'view', '1'], {
              schema: z.object({ state: z.string() }),
            }),
            checks: (await context.exec(['gh', 'pr', 'checks', '1'])).stdout,
            other: (await context.exec(['gh', 'api', 'user'])).stdout,
          }),
        }),
      ),
      { ...setup(cwd), processRunner: unused.runner, execRunner: fixtures },
    );
    expect(run.output).toEqual({ view: { state: 'OPEN' }, checks: 'green', other: 'real' });
    expect(real.seen.map(({ request }) => request.command)).toEqual([['gh', 'api', 'user']]);
    expect(unused.seen).toEqual([]);
  });

  it('answers identical inner commands of one step differently by call, and per attempt', async ({
    cwd,
    runs,
  }) => {
    const real = recorder(() => reply('real'));
    const fixtures = new FixtureProcessRunner(
      {
        version: 1,
        calls: [],
        exec: [
          { step: 'parent', attempt: 2, call: 1, stdout: 'retry' },
          { step: 'parent', call: 1, stdout: 'a' },
          { step: 'parent', call: 2, stdout: 'b' },
        ],
        commands: 'fixture',
      },
      real.runner,
    );
    let attempts = 0;
    const run = await runs.run(
      definition((ctx) =>
        ctx.step('parent', {
          input: null,
          schema: z.unknown(),
          retry: { maxAttempts: 2, delayMs: 1 },
          run: async (context) => {
            const first = (await context.exec(['gh', 'pr', 'checks'])).stdout;
            const second = (await context.exec(['gh', 'pr', 'checks'])).stdout;
            if (++attempts === 1) throw new Error('retry once');
            return { first, second };
          },
        }),
      ),
      { ...setup(cwd), processRunner: recorder().runner, execRunner: fixtures },
    );
    // The retry reruns the callback, so attempt 2 restarts at call 1.
    expect(attempts).toBe(2);
    expect(run.output).toEqual({ first: 'retry', second: 'b' });
    expect(real.seen).toEqual([]);
  });

  it('records an uncaught inner failure as ExecError with bounded tails in the attempt history', async ({
    cwd,
    runs,
  }) => {
    const failing = node(
      `process.stdout.write('o'.repeat(3000));process.stderr.write('e'.repeat(3000));process.exit(3)`,
    );
    const failure = await runs
      .run(
        definition((ctx) =>
          ctx.step('parent', {
            input: null,
            schema: z.unknown(),
            run: (context) => context.exec(failing),
          }),
        ),
        { ...setup(cwd), processRunner: new NodeProcessRunner() },
      )
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    const step = (await readRun(setup(cwd))).steps['parent'];
    expect(step?.status).toBe('failed');
    const attempt = step?.attemptHistory?.[0];
    expect(attempt?.errorKind).toBe('process');
    expect(attempt?.execError).toMatchObject({ code: 3, signal: null });
    expect(attempt?.execError?.stdoutTail).toBe('o'.repeat(1024));
    expect(attempt?.execError?.stderrTail).toBe('e'.repeat(1024));
    expect(step?.execError).toEqual(attempt?.execError);
  });

  it('throws ExecError kinds to a catching callback and settles onError return without saving it', async ({
    cwd,
    runs,
  }) => {
    const { runner } = recorder((request) =>
      Array.isArray(request.command) && request.command[0] === 'fail'
        ? { ...reply('{"partial":true}', 4), stderr: 'x'.repeat(2000) }
        : reply('not json'),
    );
    const run = await runs.run(
      definition((ctx) =>
        ctx.step('parent', {
          input: null,
          schema: z.unknown(),
          run: async (context) => {
            const process = await context.exec(['fail']).catch((error: unknown) => error);
            const schema = await context.exec
              .json(['bad'], { schema: z.object({ ok: z.boolean() }) })
              .catch((error: unknown) => error);
            const settled = await context.exec.json(['fail'], {
              schema: z.object({ ok: z.boolean() }),
              onError: 'return',
            });
            const succeeded = await context.exec(['ok'], { onError: 'return', okExitCodes: 'any' });
            return {
              process: process instanceof ExecError ? process.kind : 'other',
              schema:
                schema instanceof ExecError ? [schema.kind, schema.parsed === undefined] : 'other',
              settled,
              succeeded: succeeded.ok,
            };
          },
        }),
      ),
      { ...setup(cwd), processRunner: runner },
    );
    expect(run.output).toEqual({
      process: 'process',
      schema: ['schema', true],
      settled: {
        ok: false,
        error: {
          message: `Command exited with 4. stderr: ${'x'.repeat(512)} … ${'x'.repeat(512)}`,
          kind: 'process',
          attempts: 1,
          code: 4,
          signal: null,
          stdoutTail: '{"partial":true}',
          stderrHead: 'x'.repeat(976),
          stderrTail: 'x'.repeat(1024),
          truncated: false,
          durationMs: 1,
          started: true,
          parsed: { partial: true },
        },
      },
      succeeded: true,
    });
    const saved = await readRun(setup(cwd));
    expect(Object.keys(saved.steps)).toEqual(['parent']);
    expect(saved.steps['parent']?.status).toBe('completed');
    expect(saved.steps['parent']?.settledError).toBeUndefined();
  });

  it('terminates an un-awaited inner command when its callback returns and refuses later calls', async ({
    cwd,
    runs,
  }) => {
    const pidFile = join(cwd, 'pid');
    let late: StepContext['exec'] | undefined;
    let abandoned: Promise<unknown> | undefined;
    await runs.run(
      definition((ctx) =>
        ctx.step('parent', {
          input: null,
          schema: z.null(),
          run: async (context) => {
            abandoned = context.exec(
              node(
                `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));${cappedHang}`,
              ),
            );
            // Return only once the child is running, so the abort really has to stop it.
            await vi.waitFor(() => readFile(pidFile, 'utf8'), { timeout: 5000, interval: 20 });
            late = context.exec;
            return null;
          },
        }),
      ),
      { ...setup(cwd), processRunner: new NodeProcessRunner() },
    );
    // The run waited for the terminated command before completing its step.
    await expect(abandoned).rejects.toThrow(/cancelled/u);
    const pid = Number(await readFile(pidFile, 'utf8'));
    expect(() => process.kill(pid, 0)).toThrow();
    await expect(late?.(['gh'])).rejects.toThrow(
      'Step parent: context.exec must be called while its callback is active.',
    );
    expect(await readRun(setup(cwd))).toMatchObject({ status: 'completed' });
  });
});

describe('poll observers', () => {
  it('runs inner commands under the wait ID and lets onError.classify see ExecError', async ({
    cwd,
    runs,
  }) => {
    let calls = 0;
    const { seen, runner } = recorder((request) =>
      ++calls === 1 ? reply('', 1) : reply(request.schema ? '{"merged":true}' : ''),
    );
    const classified: unknown[] = [];
    const run = await runs.run(
      definition((ctx) =>
        poll(
          ctx,
          'pr-merged',
          z.object({ merged: z.boolean() }),
          async (context) => {
            await context.exec(['gh', 'pr', 'checks']);
            const value = await context.exec.json(['gh', 'pr', 'view'], {
              schema: z.object({ merged: z.boolean() }),
            });
            return { done: true, value };
          },
          {
            onError: {
              tolerate: 2,
              classify: (error) => {
                classified.push(error);
                return 'transient';
              },
              retryAfterMs: () => 0,
            },
          },
        ),
      ),
      { ...setup(cwd), processRunner: runner, waitMode: 'block' },
    );
    expect(run.output).toMatchObject({ by: 'poll', value: { merged: true } });
    expect(classified).toHaveLength(1);
    expect(classified[0]).toBeInstanceOf(ExecError);
    expect((classified[0] as ExecError).diagnostics.code).toBe(1);
    expect(seen.map(({ invocation }) => [invocation.stepId, invocation.attempt])).toEqual([
      ['pr-merged', 1],
      ['pr-merged', 1],
      ['pr-merged', 1],
    ]);
    expect(seen.every(({ request }) => request.nested === true)).toBe(true);
    expect(Object.keys(run.steps)).toEqual(['pr-merged']);
  });

  it('passes the meta of an observer and of a command poll to the runner (#675)', async ({
    cwd,
    runs,
  }) => {
    const { seen, runner } = recorder();
    await runs.run(
      definition(async (ctx) => {
        await poll(ctx, 'observed', z.unknown(), async (context) => ({
          done: true,
          value: await context.exec.json(['gh'], { schema: z.unknown(), meta: { op: 'pr.head' } }),
        }));
        return ctx.poll('command', {
          input: null,
          schema: z.null(),
          every: 1,
          timeoutMs: 60_000,
          command: ['gh'],
          commandOptions: { meta: { op: 'pr.state' } },
          output: z.unknown(),
          done: () => ({ done: true, value: null }),
        });
      }),
      { ...setup(cwd), processRunner: runner, waitMode: 'block' },
    );
    expect(seen.map(({ request }) => request.meta)).toEqual([
      { op: 'pr.head' },
      { op: 'pr.state' },
    ]);
  });

  it('stops an inner command when observeTimeoutMs aborts the observation', async ({
    cwd,
    runs,
  }) => {
    const pidFile = join(cwd, 'pid');
    const failure = await runs
      .run(
        definition((ctx) =>
          poll(
            ctx,
            'slow',
            z.null(),
            async (context) => {
              const hanging = context.exec(
                node(
                  `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));${cappedHang}`,
                ),
              );
              await hanging;
              return { done: true, value: null };
            },
            { observeTimeoutMs: 1500 },
          ),
        ),
        { ...setup(cwd), processRunner: new NodeProcessRunner(), waitMode: 'block' },
      )
      .catch((error: unknown) => error);
    expect(String(failure)).toContain('observeTimeoutMs');
    // The child writes its PID within milliseconds; only a stalled machine could abort it first,
    // and then it never ran long enough to matter.
    const pid = await readFile(pidFile, 'utf8').catch(() => null);
    if (pid !== null) expect(() => process.kill(Number(pid), 0)).toThrow();
  });

  it('answers the repeated identical command of a block-mode poll differently on each check', async ({
    cwd,
    runs,
  }) => {
    const State = z.object({ state: z.string() });
    const fixtures = () =>
      new FixtureProcessRunner(
        {
          version: 1,
          calls: [],
          exec: [
            { step: 'ci', call: 1, json: { state: 'pending' } },
            { step: 'ci', call: 2, json: { state: 'success' } },
          ],
          commands: 'fixture',
        },
        recorder().runner,
      );
    let observed = 0;
    const observer = await runs.run(
      definition((ctx) =>
        poll(ctx, 'ci', z.object({ state: z.literal('success') }), async (context) => {
          observed++;
          const checks = await context.exec.json(['gh', 'pr', 'checks'], { schema: State });
          return checks.state === 'success'
            ? { done: true, value: { state: 'success' as const } }
            : { done: false };
        }),
      ),
      {
        ...setup(cwd, 'observer'),
        processRunner: recorder().runner,
        execRunner: fixtures(),
        waitMode: 'block',
      },
    );
    expect(observed).toBe(2);
    expect(observer.output).toMatchObject({ by: 'poll', value: { state: 'success' } });

    let done = 0;
    const command = await runs.run(
      definition((ctx) =>
        ctx.poll('ci', {
          input: null,
          schema: z.literal('success'),
          every: 1,
          timeoutMs: 60_000,
          command: ['gh', 'pr', 'checks'],
          output: State,
          done: (output) => {
            done++;
            return output.state === 'success'
              ? { done: true, value: 'success' as const }
              : { done: false };
          },
        }),
      ),
      {
        ...setup(cwd, 'command'),
        processRunner: recorder().runner,
        execRunner: fixtures(),
        waitMode: 'block',
      },
    );
    expect(done).toBe(2);
    expect(command.output).toMatchObject({ by: 'poll', value: 'success' });
  });

  it('uses execRunner for live outside a rehearsal and never spawns in an accepted-change preflight', async ({
    cwd,
    runs,
  }) => {
    const exec = recorder(() => reply('{"open":true}'));
    const process = recorder(() => reply('{"open":false}'));
    const observed = (ctx: WorkflowContext) =>
      poll(ctx, 'live', z.object({ open: z.boolean() }), async (context) => ({
        done: true,
        value: await context.exec.json(['gh', 'pr', 'view'], {
          schema: z.object({ open: z.boolean() }),
          live: true,
        }),
      }));
    const normal = await runs.run(definition(observed), {
      ...setup(cwd, 'normal'),
      processRunner: process.runner,
      execRunner: exec.runner,
      waitMode: 'block',
    });
    expect(normal.output).toMatchObject({ value: { open: true } });
    expect(process.seen).toEqual([]);
    // The preflight passes the rehearsal's synthesizing runner as processRunner, so live is
    // synthesized too.
    const rehearsal = new RehearsalHarness({ kind: 'cli', config: {} });
    const preflight = await runs.run(definition(observed), {
      ...setup(cwd, 'preflight'),
      harness: rehearsal,
      rehearsal: rehearsal.hooks,
      processRunner: rehearsal.processRunner,
      waitMode: 'block',
    });
    expect(preflight.status).toBe('completed');
    expect(rehearsal.report(preflight).commands).toEqual([
      expect.objectContaining({
        stepId: 'live',
        parentStepId: 'live',
        outputSource: 'synthesized',
      }),
    ]);
  });
});

describe.for([
  ['a body command', false],
  ["a step callback's command (#929)", true],
] as const)('%s declared live (#793)', ([, inStep]) => {
  const list = (ctx: WorkflowContext, live: boolean | undefined) => {
    const settings = live === undefined ? {} : { live };
    if (!inStep)
      return ctx.exec('list', ['git', 'ls-files'], settings).then(({ stdout }) => stdout);
    return ctx.step('list', {
      input: null,
      schema: z.unknown(),
      run: async ({ exec }) => (await exec(['git', 'ls-files'], settings)).stdout,
    });
  };
  const listing = (live: boolean | undefined) => definition((ctx) => list(ctx, live));
  const rules = (stdout: string) =>
    new RehearsalHarness({
      kind: 'fixture',
      config: {},
      fixtures: { version: 1, calls: [], exec: [{ step: 'list', stdout }] },
    });

  it('changes nothing outside a rehearsal: neither the runner nor the saved step', async ({
    cwd,
    runs,
  }) => {
    const process = recorder(() => reply('from processRunner'));
    const exec = recorder(() => reply('from execRunner'));
    const saved = [];
    for (const live of [undefined, true, false]) {
      const base = { ...setup(cwd, `live-${String(live)}`), processRunner: process.runner };
      const run = await runs.run(listing(live), { ...base, execRunner: exec.runner });
      expect(run.output).toBe('from execRunner');
      const {
        identity,
        fingerprint,
        exec: summary,
        output,
        attemptHistory,
      } = run.steps['list'] ?? {};
      saved.push({ identity, fingerprint, summary, output, policy: attemptHistory?.[0]?.policy });
    }
    expect(process.seen).toEqual([]);
    expect(saved[1]).toEqual(saved[0]);
    expect(saved[2]).toEqual(saved[0]);
    expect(JSON.stringify(saved)).not.toContain('live');
  });

  it('runs for real in a rehearsal, also when an exec rule matches it', async ({ cwd, runs }) => {
    const process = recorder(() => reply('real'));
    for (const live of [true, false]) {
      const rehearsal = rules('from a rule');
      const run = await runs.run(listing(live), {
        ...setup(cwd, `rehearsed-${String(live)}`),
        harness: rehearsal,
        rehearsal: rehearsal.hooks,
        processRunner: rehearsal.recordLive(process.runner),
        execRunner: rehearsal.processRunner,
      });
      expect(run.output).toBe(live ? 'real' : 'from a rule');
      const report = rehearsal.report(run);
      expect(report.commands).toEqual([
        expect.objectContaining({
          stepId: 'list',
          parentStepId: inStep ? 'list' : null,
          outputSource: live ? 'live' : 'fixture',
        }),
      ]);
      // Like an observer's, it is not counted: the rule went unused.
      expect(report.staleExecFixtures).toEqual(live ? [0] : []);
    }
    expect(process.seen).toHaveLength(1);
  });

  it('spawns nothing in the preflight of an accepted code change', async ({ cwd, runs }) => {
    const process = recorder(() => reply('real'));
    let fail = true;
    let bodies = 0;
    const workflow = definition(async (ctx) => {
      bodies++;
      await ctx.now('first');
      if (fail) throw new Error('tail');
      return list(ctx, true);
    });
    const run = { ...setup(cwd), processRunner: process.runner };
    await expect(runs.run(workflow, run)).rejects.toThrow('tail');
    fail = false;
    const resumed = await runs.run(workflow, {
      ...run,
      fingerprint: 'changed',
      acceptCodeChange: true,
      resume: true,
    });
    expect(resumed.output).toBe('real');
    // The failed run, the preflight and the resume; only the last one ran the command.
    expect(bodies).toBe(3);
    expect(process.seen).toHaveLength(1);
  });

  it('is a boolean', async ({ cwd, runs }) => {
    const process = recorder();
    await expect(
      runs.run(listing('yes' as unknown as true), {
        ...setup(cwd),
        processRunner: process.runner,
      }),
    ).rejects.toThrow('live');
    expect(process.seen).toEqual([]);
  });
});

describe('std.exec and live commands', () => {
  it('forwards live to the command (#793)', async ({ cwd, runs }) => {
    const process = recorder(() => reply(`${'a'.repeat(40)}\n`));
    const rehearsal = new RehearsalHarness({ kind: 'cli', config: {} });
    const head = await runs.run(
      definition((ctx) => std.exec.head(ctx, 'base', { live: true })),
      {
        ...setup(cwd, 'head'),
        harness: rehearsal,
        rehearsal: rehearsal.hooks,
        processRunner: rehearsal.recordLive(process.runner),
        execRunner: rehearsal.processRunner,
      },
    );
    expect(head.output).toBe('a'.repeat(40));
    expect(process.seen).toHaveLength(1);
  });
});

describe('inner command records (#317)', () => {
  /** A deferred answer, so a test can settle commands in any order. */
  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  }

  it('records commands in the order they reach the runner, whatever order they settle in', async ({
    cwd,
    runs,
  }) => {
    const pending: { command: Command; answer: ReturnType<typeof deferred<ExecResult>> }[] = [];
    const runner: ProcessRunner = {
      run: (request) => {
        const answer = deferred<ExecResult>();
        pending.push({ command: request.command, answer });
        // Settle in reverse arrival order once all three have arrived.
        if (pending.length === 3)
          for (const [index, entry] of [...pending].reverse().entries())
            setTimeout(() => {
              entry.answer.resolve(reply(JSON.stringify(`out-${String(index)}`)));
            }, index * 5);
        return answer.promise;
      },
    };
    await runs.run(
      definition((ctx) =>
        ctx.step('parent', {
          input: null,
          schema: z.null(),
          run: async (context) => {
            await Promise.all([
              context.exec(['gh', 'a']),
              context.exec(['gh', 'b']),
              context.exec.json(['gh', 'c'], { schema: z.string() }),
            ]);
            return null;
          },
        }),
      ),
      { ...setup(cwd), processRunner: runner },
    );
    const inner = (await readRun(setup(cwd))).steps['parent']?.innerCommands;
    expect(inner?.attempt).toBe(1);
    expect(inner?.commands.map((entry) => entry.command)).toEqual(
      pending.map((entry) => entry.command),
    );
    expect(inner?.commands.map((entry) => entry.result?.stdout)).toEqual([
      '"out-2"',
      '"out-1"',
      '"out-0"',
    ]);
    const structured = inner?.commands.find((entry) => entry.structured);
    expect(structured?.command).toEqual(['gh', 'c']);
    expect(inner).not.toHaveProperty('omitted');
  });

  it('keeps a contiguous prefix within the command and byte bounds and counts the rest', async ({
    cwd,
    runs,
  }) => {
    const many = recorder(() => reply('x'));
    await runs.run(
      definition((ctx) =>
        ctx.step('parent', {
          input: null,
          schema: z.null(),
          run: async (context) => {
            for (let index = 0; index <= MAX_INNER_COMMANDS; index++)
              await context.exec(['gh', String(index)]);
            return null;
          },
        }),
      ),
      { ...setup(cwd, 'many'), processRunner: many.runner },
    );
    const counted = (await readRun(setup(cwd, 'many'))).steps['parent']?.innerCommands;
    expect(counted?.commands).toHaveLength(MAX_INNER_COMMANDS);
    expect(counted?.commands.at(-1)?.command).toEqual(['gh', String(MAX_INNER_COMMANDS - 1)]);
    expect(counted?.omitted).toBe(1);

    // Three 400 KiB outputs pass 1 MiB at the third; a small fourth is still omitted.
    const big = 'b'.repeat(400 * 1024);
    const large = recorder((request) =>
      reply((request.command as readonly string[])[1] === 'small' ? 's' : big),
    );
    await runs.run(
      definition((ctx) =>
        ctx.step('parent', {
          input: null,
          schema: z.null(),
          run: async (context) => {
            for (const name of ['one', 'two', 'three', 'small'])
              await context.exec(['gh', name], { maxOutputBytes: 2 * MAX_INNER_COMMAND_BYTES });
            return null;
          },
        }),
      ),
      { ...setup(cwd, 'large'), processRunner: large.runner },
    );
    const bounded = (await readRun(setup(cwd, 'large'))).steps['parent']?.innerCommands;
    expect(bounded?.commands.map((entry) => entry.command)).toEqual([
      ['gh', 'one'],
      ['gh', 'two'],
    ]);
    expect(bounded?.omitted).toBe(2);
  });

  it('gives a step the prefix that fits in what the other steps leave of the run bound (#524)', () => {
    const third = Math.floor(MAX_RUN_INNER_COMMAND_BYTES / 3);
    const command = (bytes: number): InnerCommand => ({
      command: ['gh'],
      envSha256: '',
      inputSha256: '',
      structured: false,
      // Two bytes a character: the bound counts UTF-8 bytes, of both streams.
      result: {
        ...{ code: 0, signal: null, truncated: false },
        stdout: '\u00e9'.repeat(bytes / 4),
        stderr: '\u00e9'.repeat(bytes / 4),
      },
    });
    const failed: InnerCommand = {
      ...{ command: ['gh'], envSha256: '', inputSha256: '', structured: false },
      error: { kind: 'process', message: 'no output' },
    };
    const record = (commands: InnerCommand[], omitted?: number): InnerCommands => ({
      attempt: 1,
      commands,
      ...(omitted === undefined ? {} : { omitted }),
    });
    const even = third - (third % 4);
    const steps: Record<string, { innerCommands?: InnerCommands }> = {
      other: { innerCommands: record([command(even)]) },
      quiet: {},
      retried: { innerCommands: record([command(even), command(even)]) },
    };
    const { retried } = steps as { retried: { innerCommands?: InnerCommands } };
    // The record a retry replaces does not count, so its successor of the same size fits.
    const same = record([command(even), command(even)]);
    recordInnerCommands(steps, retried, same);
    expect(retried.innerCommands).toBe(same);
    // Three do not. A later small command is omitted too, so the rest stays a prefix.
    recordInnerCommands(
      steps,
      retried,
      record([failed, command(even), command(even), command(even), command(4)], 7),
    );
    expect(retried.innerCommands?.commands).toHaveLength(3);
    expect(retried.innerCommands?.omitted).toBe(9);
    // A record from before the bound may already be past it: then nothing more is kept.
    steps['old'] = { innerCommands: record([command(even), command(even), command(even)]) };
    recordInnerCommands(steps, retried, record([failed]));
    expect(retried.innerCommands).toEqual({ attempt: 1, commands: [], omitted: 1 });
    recordInnerCommands(steps, retried, undefined);
    expect(retried).not.toHaveProperty('innerCommands');
  });

  // measured: 4.7 s alone on a 4-core machine at a load of 20 (saving 16 MB of output three times)
  it(
    'bounds the recorded output of a run across a map, a resume, a wait and a fork (#524)',
    { timeout: 30_000 },
    async ({ cwd, runs }) => {
      const megabyte = 'm'.repeat(1_000_000);
      let large = (name: string) => name.startsWith('item') || ['late', 'polled'].includes(name);
      let ready = false;
      const runner: ProcessRunner = {
        run: ({ command }) => {
          const name = (command as readonly string[])[1] ?? '';
          if (name === 'gate' && !ready) return Promise.reject(new Error('not ready'));
          return Promise.resolve(reply(large(name) ? megabyte : 's'));
        },
      };
      const parent = (ctx: Pick<WorkflowContext, 'step'>, name: string) =>
        ctx.step('parent', {
          input: name,
          schema: z.null(),
          run: async (context) => {
            await context.exec(['gh', name]);
            return null;
          },
        });
      const workflow = definition(async (ctx) => {
        await ctx.scope('first', () => parent(ctx, 'first'));
        const items = Array.from({ length: 18 }, (_, index) => `item ${String(index)}`);
        await ctx.map('items', items, { concurrency: 1 }, (item) => parent(ctx, item));
        for (const name of ['gate', 'late', 'small'])
          await ctx.scope(name, () => parent(ctx, name));
        await poll(ctx, 'polled', z.null(), async (context) => {
          await context.exec(['gh', 'polled']);
          return { done: true, value: null };
        });
        return null;
      });
      /** How many commands each parent kept and omitted, and the run's recorded output. */
      const recorded = async (runId: string) => {
        const steps = Object.entries((await readRun(setup(cwd, runId))).steps);
        const inner = steps.map(([id, step]) => [id, step.innerCommands] as const);
        return {
          omitted: inner.filter(([, entry]) => entry?.commands.length === 0).map(([id]) => id),
          kept: inner.filter(([, entry]) => entry?.commands.length === 1).length,
          bytes: inner
            .flatMap(([, entry]) => entry?.commands ?? [])
            .reduce((sum, entry) => sum + retainedBytes(entry.result?.stdout ?? ''), 0),
        };
      };
      await expect(
        runs.run(workflow, { ...setup(cwd, 'source'), processRunner: runner }),
      ).rejects.toThrow('not ready');
      // `first` and 16 items of 1 MB fit in 16 MiB, and the failed gate has no output.
      const omittedItems = ['items/16/parent', 'items/17/parent'];
      expect(await recorded('source')).toEqual({
        omitted: omittedItems,
        kept: 18,
        bytes: 16_000_001,
      });
      // A resume counts what the first process recorded: 1 MB more does not fit, from a step or from
      // a wait's terminal check, and one byte does.
      ready = true;
      await runs.run(workflow, { ...setup(cwd, 'source'), resume: true, processRunner: runner });
      const resumed = { omitted: [...omittedItems, 'late/parent'], kept: 19, bytes: 16_000_003 };
      expect(await recorded('source')).toEqual({
        ...resumed,
        omitted: [...resumed.omitted, 'polled'],
      });
      // A fork counts a copied record like its own: here the live first step takes the place of
      // item 15's. The wait is not copied: it polls again, and its one byte now fits.
      large = (name) => name === 'first';
      await runs.run(workflow, {
        ...setup(cwd, 'fork'),
        forkFrom: { runId: 'source', reuse: 'matching', invalidate: ['first/*'] },
        processRunner: runner,
      });
      expect(await recorded('fork')).toEqual({
        omitted: ['items/15/parent', ...resumed.omitted],
        kept: 19,
        bytes: 16_000_003,
      });
    },
  );

  it('records a runner rejection as an error and drops the record on an attempt without commands', async ({
    cwd,
    runs,
  }) => {
    let attempts = 0;
    const runner: ProcessRunner = {
      run: () =>
        Promise.reject(
          Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT', syscall: 'spawn gh' }),
        ),
    };
    const run = (runId: string, onSettled?: (attempt: number) => Promise<void> | void) =>
      runs.run(
        definition((ctx) =>
          ctx.step('parent', {
            input: null,
            schema: z.null(),
            retry: { maxAttempts: 2, delayMs: 1 },
            run: async (context) => {
              attempts++;
              await onSettled?.(attempts);
              if (attempts === 1) await context.exec(['gh', 'missing']);
              return null;
            },
          }),
        ),
        { ...setup(cwd, runId), processRunner: runner },
      );
    // Attempt 1 fails on the missing command; attempt 2 runs none.
    let saved: unknown;
    await run('retry', async (attempt) => {
      if (attempt === 2)
        saved = (await readRun(setup(cwd, 'retry'))).steps['parent']?.innerCommands;
    });
    expect(saved).toEqual({
      attempt: 1,
      commands: [
        expect.objectContaining({
          command: ['gh', 'missing'],
          error: { kind: 'process', message: 'spawn gh ENOENT' },
        }),
      ],
    });
    const step = (await readRun(setup(cwd, 'retry'))).steps['parent'];
    expect(step?.status).toBe('completed');
    expect(step).not.toHaveProperty('innerCommands');
  });

  it('stores only the environment and stdin digests', async ({ cwd, runs }) => {
    const env = { SECRET_TOKEN: 'env-secret-value' };
    const input = 'stdin-secret-value';
    const runner = recorder(() => reply('done'));
    await runs.run(
      definition((ctx) =>
        ctx.step('parent', {
          input: null,
          schema: z.string(),
          run: async (context) =>
            (await context.exec(['gh', 'auth'], { env, input, overflow: 'fail' })).stdout,
        }),
      ),
      { ...setup(cwd), processRunner: runner.runner },
    );
    expect(runner.seen[0]?.request.env).toEqual(env);
    const directory = join(cwd, 'state', 'test');
    for (const name of await readdir(directory, { recursive: true })) {
      const text = await readFile(join(directory, name), 'utf8').catch(() => '');
      expect(text, name).not.toContain('env-secret-value');
      expect(text, name).not.toContain('stdin-secret-value');
    }
    const { summary } = await prepareExec(['gh', 'auth'], { env, input }, cwd, false);
    const [entry] = (await readRun(setup(cwd))).steps['parent']?.innerCommands?.commands ?? [];
    expect(entry?.envSha256).toBe(summary.envSha256);
    expect(entry?.inputSha256).toBe(summary.inputSha256);
    expect(Object.keys(entry ?? {}).sort()).toEqual([
      'command',
      'envSha256',
      'inputSha256',
      'result',
      'structured',
    ]);
  });

  it('leaves the step fingerprint and identity alone', async ({ cwd, runs }) => {
    let issue = true;
    const workflow = definition((ctx) =>
      ctx.step('parent', {
        input: null,
        schema: z.null(),
        run: async (context) => {
          // A closed-over value is not part of the identity, so both runs share one.
          if (issue) await context.exec(['gh', 'status']);
          return null;
        },
      }),
    );
    await runs.run(workflow, { ...setup(cwd, 'with'), processRunner: recorder().runner });
    issue = false;
    await runs.run(workflow, { ...setup(cwd, 'without'), processRunner: recorder().runner });
    const withInner = (await readRun(setup(cwd, 'with'))).steps['parent'];
    const without = (await readRun(setup(cwd, 'without'))).steps['parent'];
    expect(withInner?.innerCommands?.commands).toHaveLength(1);
    expect(without).not.toHaveProperty('innerCommands');
    expect(withInner?.fingerprint).toBe(without?.fingerprint);
    expect(withInner?.identity).toEqual(without?.identity);
  });

  it('reruns nothing when a completed run resumes, and replaces the record when an interrupted callback reruns', async ({
    cwd,
    runs,
  }) => {
    const workflow = (command: Command, hang: boolean) =>
      definition((ctx) =>
        ctx.step('parent', {
          input: null,
          schema: z.null(),
          run: async (context) => {
            await context.exec(command);
            if (hang)
              await new Promise((_, reject) => {
                context.signal.addEventListener('abort', () => {
                  reject(context.signal.reason as Error);
                });
              });
            return null;
          },
        }),
      );
    await runs.run(workflow(['gh', 'once'], false), {
      ...setup(cwd, 'done'),
      processRunner: recorder().runner,
    });
    const before = (await readRun(setup(cwd, 'done'))).steps['parent'];
    const again = recorder();
    const resumed = await runs.run(workflow(['gh', 'once'], false), {
      ...setup(cwd, 'done'),
      resume: true,
      processRunner: again.runner,
    });
    expect(resumed.status).toBe('completed');
    expect(again.seen).toEqual([]);
    expect((await readRun(setup(cwd, 'done'))).steps['parent']).toEqual(before);

    const controller = new AbortController();
    const first = recorder();
    const interrupted = runs.run(workflow(['gh', 'first'], true), {
      ...setup(cwd, 'cut'),
      processRunner: {
        run: (request, invocation) => {
          setTimeout(() => {
            controller.abort(new Error('interrupted'));
          }, 5);
          return first.runner.run(request, invocation);
        },
      },
      signal: controller.signal,
    });
    await expect(interrupted).rejects.toThrow();
    expect(first.seen).toHaveLength(1);
    const rerun = recorder();
    const completed = await runs.run(workflow(['gh', 'second'], false), {
      ...setup(cwd, 'cut'),
      resume: true,
      processRunner: rerun.runner,
    });
    expect(completed.status).toBe('completed');
    expect(rerun.seen.map(({ request }) => request.command)).toEqual([['gh', 'second']]);
    const inner = (await readRun(setup(cwd, 'cut'))).steps['parent']?.innerCommands;
    expect(inner?.attempt).toBe(2);
    expect(inner?.commands.map((entry) => entry.command)).toEqual([['gh', 'second']]);
  });

  it('keeps only a wait terminal observation, and nothing for a wait that ends by deadline', async ({
    cwd,
    runs,
  }) => {
    let checks = 0;
    const polled = await runs.run(
      definition((ctx) =>
        poll(ctx, 'ci', z.literal('green'), async (context) => {
          checks++;
          const out = await context.exec(['gh', 'check', String(checks)]);
          return checks === 3 ? { done: true, value: out.stdout as 'green' } : { done: false };
        }),
      ),
      {
        ...setup(cwd, 'poll'),
        processRunner: recorder(() => reply('green')).runner,
        waitMode: 'block',
      },
    );
    expect(polled.output).toMatchObject({ by: 'poll', value: 'green', checks: 3 });
    const inner = (await readRun(setup(cwd, 'poll'))).steps['ci']?.innerCommands;
    expect(inner).toEqual({
      attempt: 1,
      commands: [expect.objectContaining({ command: ['gh', 'check', '3'] })],
    });

    const expired = await runs.run(
      definition((ctx) =>
        ctx.poll('late', {
          input: null,
          schema: z.null(),
          every: 1,
          timeoutMs: 30,
          observe: async (context) => {
            await context.exec(['gh', 'never']);
            return { done: false };
          },
        }),
      ),
      { ...setup(cwd, 'late'), processRunner: recorder().runner, waitMode: 'block' },
    );
    expect(expired.output).toMatchObject({ by: 'deadline' });
    expect((await readRun(setup(cwd, 'late'))).steps['late']).not.toHaveProperty('innerCommands');
  });
});

describe('host agent-session scrub (scrubEnv, #337)', () => {
  it('accepts scrubEnv on every exec option type', () => {
    expectTypeOf<{ scrubEnv: true }>().toExtend<ExecOptions>();
    expectTypeOf<{ scrubEnv: readonly ['EXTRA'] }>().toExtend<StepExecOptions>();
    expectTypeOf<{ scrubEnv: string[] }>().toExtend<PollCommandExecOptions>();
    expectTypeOf<{ scrubEnv: 'yes' }>().not.toExtend<ExecOptions>();
  });

  it('normalizes the option into the summary only when it is enabled', async ({ cwd }) => {
    const summary = async (options: ExecOptions) =>
      (await prepareExec(['gh'], options, cwd, false)).summary;
    const plain = await summary({});
    expect(plain).not.toHaveProperty('scrubEnv');
    expect(await summary({ scrubEnv: false })).toEqual(plain);
    expect(await summary({ scrubEnv: false, inheritEnv: false })).not.toHaveProperty('scrubEnv');
    expect(await summary({ scrubEnv: true })).toEqual({ ...plain, scrubEnv: [] });
    expect(await summary({ scrubEnv: [] })).toEqual({ ...plain, scrubEnv: [] });
    expect((await summary({ scrubEnv: ['B_NAME', 'A_NAME', 'B_NAME'] })).scrubEnv).toEqual([
      'A_NAME',
      'B_NAME',
    ]);
    await expect(summary({ scrubEnv: true, inheritEnv: false })).rejects.toThrow(
      'cannot be combined with inheritEnv: false',
    );
    await expect(summary({ scrubEnv: ['A=B'] })).rejects.toThrow(
      'Invalid environment variable name to scrub',
    );
  });

  it('passes the scrub to the runner for context.exec and keeps inner command digests', async ({
    cwd,
    runs,
  }) => {
    const { seen, runner } = recorder(() => reply('done'));
    await runs.run(
      definition((ctx) =>
        ctx.step('parent', {
          input: null,
          schema: z.null(),
          run: async (context) => {
            await context.exec(['gh', 'auth'], { scrubEnv: ['Z_NAME', 'A_NAME'] });
            await context.exec(['gh', 'auth']);
            return null;
          },
        }),
      ),
      { ...setup(cwd), processRunner: runner },
    );
    expect(seen[0]?.request).toMatchObject({
      inheritEnv: true,
      env: {},
      scrubEnv: ['A_NAME', 'Z_NAME'],
      nested: true,
    });
    expect(seen[1]?.request).not.toHaveProperty('scrubEnv');
    const commands = (await readRun(setup(cwd))).steps['parent']?.innerCommands?.commands ?? [];
    // The recorded env digest stays the overlay's, so exec fixture matching is unchanged.
    expect(commands.map((entry) => entry.envSha256)).toEqual([
      commands[1]?.envSha256,
      (await prepareExec(['gh', 'auth'], {}, cwd, false)).summary.envSha256,
    ]);
    expect(commands[0]).not.toHaveProperty('scrubEnv');
  });

  it('rejects an invalid context.exec scrub before spawning', async ({ cwd, runs }) => {
    const { seen, runner } = recorder();
    for (const [index, options] of [
      { scrubEnv: true, inheritEnv: false },
      { scrubEnv: ['NOT-VALID'] },
    ].entries()) {
      const failure = await runs
        .run(
          definition((ctx) =>
            ctx.step('parent', {
              input: null,
              schema: z.unknown(),
              run: (context) => context.exec(['gh'], options as StepExecOptions),
            }),
          ),
          { ...setup(cwd, `bad-scrub-${String(index)}`), processRunner: runner },
        )
        .catch((error: unknown) => error);
      expect(String(failure)).toMatch(
        /cannot be combined with inheritEnv: false|Invalid environment variable name to scrub/u,
      );
    }
    expect(seen).toEqual([]);
  });

  it('passes a command poll scrub to the runner and records it in the wait request', async ({
    cwd,
    runs,
  }) => {
    const { seen, runner } = recorder(() => reply('{"state":"success"}'));
    await runs.run(
      definition((ctx) =>
        ctx.poll('ci', {
          input: null,
          schema: z.literal('success'),
          every: 1,
          timeoutMs: 60_000,
          command: ['gh', 'pr', 'checks'],
          output: z.object({ state: z.string() }),
          commandOptions: { scrubEnv: true },
          done: () => ({ done: true, value: 'success' as const }),
        }),
      ),
      { ...setup(cwd), processRunner: runner },
    );
    expect(seen[0]?.request).toMatchObject({ scrubEnv: [], nested: true });
    const wait = (await readRun(setup(cwd))).steps['ci']?.wait;
    expect(wait?.request.poll?.command?.exec.scrubEnv).toEqual([]);
  });
});

it("types complete text only under overflow: 'fail' (#764)", () => {
  type Exec = WorkflowContext['exec'];
  type Inner = StepContext['exec'];
  const typed = (exec: Exec, inner: Inner) => ({
    plain: exec('a', ['x']),
    head: exec('a', ['x'], { overflow: 'head' }),
    fail: exec('a', ['x'], { overflow: 'fail' }),
    settled: exec('a', ['x'], { overflow: 'fail', onError: 'return' }),
    inner: inner(['x']),
    innerFail: inner(['x'], { overflow: 'fail' }),
    innerSettled: inner(['x'], { overflow: 'fail', onError: 'return' }),
  });
  expect(typed).toBeTypeOf('function');
  type Typed = ReturnType<typeof typed>;
  expectTypeOf<Typed['plain']>().resolves.toEqualTypeOf<ExecResult>();
  expectTypeOf<Typed['head']>().resolves.toEqualTypeOf<ExecResult>();
  expectTypeOf<Typed['inner']>().resolves.toEqualTypeOf<ExecResult>();
  expectTypeOf<ExecResult['stdout']>().toEqualTypeOf<string | OutputExcerpt>();
  expectTypeOf<Typed['fail']>().resolves.toEqualTypeOf<ExecResult<string>>();
  expectTypeOf<Typed['innerFail']>().resolves.toEqualTypeOf<ExecResult<string>>();
  type Settling = Settled<ExecResult<string>, ExecStepError>;
  expectTypeOf<Typed['settled']>().resolves.toEqualTypeOf<Settling>();
  expectTypeOf<Typed['innerSettled']>().resolves.toEqualTypeOf<Settling>();
});

it('takes overflow in context.exec but not in a command poll, whose JSON never truncates (#790)', async ({
  cwd,
  runs,
}) => {
  expectTypeOf<{ overflow: 'fail' }>().toExtend<StepExecOptions>();
  expectTypeOf<PollCommandExecOptions>().not.toHaveProperty('overflow');
  const { seen, runner } = recorder();
  await expect(
    runs.run(
      definition((ctx) =>
        ctx.poll('ci', {
          input: null,
          schema: z.null(),
          every: 1,
          timeoutMs: 60_000,
          command: ['gh'],
          output: z.null(),
          commandOptions: { overflow: 'fail' } as PollCommandExecOptions,
          done: () => ({ done: true, value: null }),
        }),
      ),
      { ...setup(cwd), processRunner: runner },
    ),
  ).rejects.toThrow('Poll commandOptions are invalid');
  expect(seen).toEqual([]);
});

describe('host variables passed by name (passEnv, #792)', () => {
  it('accepts passEnv on every exec option type', () => {
    expectTypeOf<{ passEnv: readonly ['PATH'] }>().toExtend<ExecOptions>();
    expectTypeOf<{ passEnv: string[] }>().toExtend<StepExecOptions>();
    expectTypeOf<{ passEnv: string[] }>().toExtend<PollCommandExecOptions>();
    expectTypeOf<{ passEnv: 'PATH' }>().not.toExtend<ExecOptions>();
  });

  it('passes the names to the runner for context.exec and a command poll, and records them in the wait', async ({
    cwd,
    runs,
  }) => {
    const { seen, runner } = recorder(() => reply('{"state":"success"}'));
    const minimal = { inheritEnv: false, passEnv: ['PATH', 'HOME', 'PATH'] };
    await runs.run(
      definition(async (ctx) => {
        await ctx.step('parent', {
          input: null,
          schema: z.null(),
          run: async (context) => {
            await context.exec(['gh', 'auth'], minimal);
            await context.exec(['gh', 'auth'], { inheritEnv: false });
            return null;
          },
        });
        return ctx.poll('ci', {
          input: null,
          schema: z.literal('success'),
          every: 1,
          timeoutMs: 60_000,
          command: ['gh', 'pr', 'checks'],
          output: z.object({ state: z.string() }),
          commandOptions: minimal,
          done: () => ({ done: true, value: 'success' as const }),
        });
      }),
      { ...setup(cwd), processRunner: runner },
    );
    const names = ['HOME', 'PATH'];
    expect(seen[0]?.request).toMatchObject({ inheritEnv: false, env: {}, passEnv: names });
    expect(seen[1]?.request).not.toHaveProperty('passEnv');
    expect(seen[2]?.request).toMatchObject({ passEnv: names, nested: true });
    const { steps } = await readRun(setup(cwd));
    expect(steps['ci']?.wait?.request.poll?.command?.exec.passEnv).toEqual(names);
    // An inner command's record holds only what a fixture rule matches on.
    const inner = steps['parent']?.innerCommands?.commands ?? [];
    expect(inner).toHaveLength(2);
    expect(inner[0]).toEqual(inner[1]);
  });

  it('rejects an invalid passEnv in context.exec and commandOptions before spawning', async ({
    cwd,
    runs,
  }) => {
    const { seen, runner } = recorder();
    for (const [index, options] of [
      { passEnv: ['PATH'] },
      { passEnv: ['QUIET_CHOIR_STEP_ID'], inheritEnv: false },
    ].entries()) {
      const message = /passEnv requires inheritEnv: false|variable name to pass/u;
      const inner = await runs
        .run(
          definition((ctx) =>
            ctx.step('parent', {
              input: null,
              schema: z.unknown(),
              run: (context) => context.exec(['gh'], options),
            }),
          ),
          { ...setup(cwd, `bad-pass-${String(index)}`), processRunner: runner },
        )
        .catch((error: unknown) => error);
      expect(String(inner)).toMatch(message);
      const poll = await runs
        .run(
          definition((ctx) =>
            ctx.poll('ci', {
              input: null,
              schema: z.null(),
              every: 1,
              timeoutMs: 60_000,
              command: ['gh'],
              output: z.null(),
              commandOptions: options,
              done: () => ({ done: true, value: null }),
            }),
          ),
          { ...setup(cwd, `bad-poll-${String(index)}`), processRunner: runner },
        )
        .catch((error: unknown) => error);
      expect(String(poll)).toMatch(message);
    }
    expect(seen).toEqual([]);
  });
});
