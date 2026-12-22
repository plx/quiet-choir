import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, expectTypeOf, vi } from 'vitest';
import {
  checkResume,
  defineWorkflow,
  readRun,
  runWorkflow,
  RunRefusedError,
  WorkflowInputError,
  z,
  type AgentClient,
  type AgentOptions,
  type ErrorMode,
  type Harness,
  type HarnessRequest,
  type JsonValue,
  type ProcessRunner,
  type Settled,
  type WorkflowContext,
  type WorkflowEvent,
} from '../src/index.js';
import { legacyWorkflowFingerprint } from '../src/workflow/runtime/legacy.js';
import { writeRun } from '../src/workflow/runtime/store.js';
import { it } from './setup/state-dir.js';

const roots: string[] = [];
async function setup() {
  const stateDir = await mkdtemp(join(tmpdir(), 'choir-values-'));
  roots.push(stateDir);
  return { stateDir, runId: 'values', input: {} };
}
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
const usage = { inputTokens: 2, outputTokens: 3, costUsd: 0.01 };
const reply = { text: 'hello', sessionId: 'native-session', usage };
const workflow = (run: (ctx: WorkflowContext) => Promise<string>) =>
  defineWorkflow({
    name: 'values',
    version: '1',
    input: z.object({}),
    output: z.string(),
    run,
  });

it.each(['claude', 'codex'] as const)(
  '%s value reuses object/text records and emits detached completion accounting once',
  async (provider) => {
    const options = await setup();
    const invoke = vi.fn<Harness['invoke']>((request) =>
      Promise.resolve({
        ...reply,
        text: request.outputSchema ? '{"answer":42}' : 'hello',
      }),
    );
    const schema = z.object({ answer: z.number() });
    let direct = false;
    let fail = true;
    const events: WorkflowEvent[] = [];
    const definition = workflow(async (ctx) => {
      const client: AgentClient<AgentOptions> = ctx.within('scope')[provider];
      const a = direct
        ? await client.value('one', { prompt: 'same', schema })
        : (await client.object('one', { prompt: 'same', schema })).output;
      const b = direct
        ? await client.value('two', { prompt: 'same' })
        : (await client.text('two', { prompt: 'same' })).output;
      if (fail) throw new Error('resume here');
      return `${String(a.answer)} ${b}`;
    });
    const onEvent = (event: WorkflowEvent) => {
      events.push(structuredClone(event));
      if (event.usage) Object.assign(event.usage, { costUsd: 999 });
    };
    await expect(
      runWorkflow(definition, { ...options, harness: { invoke }, onEvent }),
    ).rejects.toThrow('resume here');
    const before = await readRun(options);
    const completed = events.filter((event) => event.type === 'step.completed');
    expect(completed).toHaveLength(2);
    expect(
      completed.every(
        (event) => event.sessionId === reply.sessionId && event.usage?.costUsd === usage.costUsd,
      ),
    ).toBe(true);
    direct = true;
    fail = false;
    events.length = 0;
    const after = await runWorkflow(definition, {
      ...options,
      harness: { invoke },
      onEvent,
      resume: true,
    });
    expect(after.output).toBe('42 hello');
    expect(after.steps).toEqual(before.steps);
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(events.filter((event) => event.type === 'step.replayed')).toHaveLength(2);
    expect(
      events.every((event) => event.usage === undefined && event.sessionId === undefined),
    ).toBe(true);
    const live = await runWorkflow(definition, {
      ...options,
      runId: 'direct',
      harness: { invoke },
    });
    for (const id of ['scope/one', 'scope/two']) {
      expect(live.steps[id]).toMatchObject({
        kind: 'agent',
        harness: provider,
        revision: 1,
        identity: before.steps[id]?.identity,
        fingerprint: before.steps[id]?.fingerprint,
        output: {
          output: (before.steps[id]?.output as { output: unknown }).output,
          sessionId: reply.sessionId,
          usage,
          diagnostics: {
            transcript: { path: expect.stringContaining('/direct/attempts/') as unknown },
          },
        },
      });
    }
  },
);

it('returns typed settled values and preserves settled failure replay across helper changes', async () => {
  const options = await setup();
  const invoke = vi.fn<Harness['invoke']>((request) =>
    request.options.prompt === 'bad'
      ? Promise.reject(new Error('unavailable'))
      : Promise.resolve(reply),
  );
  let direct = true;
  let fail = true;
  const definition = workflow(async (ctx) => {
    const success = await ctx.codex.value('good', { prompt: 'ok', onError: 'return' });
    expectTypeOf(success).toEqualTypeOf<Settled<string>>();
    expect(success).toEqual({ ok: true, value: 'hello' });
    const failure = direct
      ? await ctx.claude.value('bad', {
          prompt: 'bad',
          schema: z.object({ n: z.number() }),
          onError: 'return',
        })
      : await ctx.claude.object('bad', {
          prompt: 'bad',
          schema: z.object({ n: z.number() }),
          onError: 'return',
        });
    expect(failure).toMatchObject({ ok: false, error: { message: 'unavailable' } });
    if (fail) throw new Error('tail');
    return 'done';
  });
  await expect(runWorkflow(definition, { ...options, harness: { invoke } })).rejects.toThrow(
    'tail',
  );
  const before = await readRun(options);
  fail = false;
  direct = false;
  const after = await runWorkflow(definition, { ...options, harness: { invoke }, resume: true });
  expect(after.steps).toEqual(before.steps);
  expect(invoke).toHaveBeenCalledTimes(2);
});

it.each([false, true])('owns ignored value failures (structured=%s)', async (structured) => {
  const options = await setup();
  const invoke = vi.fn<Harness['invoke']>(() => Promise.reject(new Error('owned failure')));
  const definition = workflow((ctx) => {
    if (structured)
      void ctx
        .within('worker')
        .codex.value('call', { prompt: 'p', schema: z.object({ n: z.number() }) });
    else void ctx.within('worker').claude.value('call', { prompt: 'p' });
    return Promise.resolve('not successful');
  });
  await expect(runWorkflow(definition, { ...options, harness: { invoke } })).rejects.toThrow(
    'Unawaited workflow operation "worker/call"',
  );
  expect((await readRun(options)).steps['worker/call']?.status).toBe('failed');
});

it('schema-only inference accepts enum literals, and value infers structured/dynamic modes', async () => {
  const options = await setup();
  const invoke = vi.fn<Harness['invoke']>((request) =>
    Promise.resolve({ ...reply, text: request.outputSchema ? '{"verdict":"pass"}' : 'hello' }),
  );
  const schema = z.object({ verdict: z.enum(['pass', 'fail']) });
  const definition = defineWorkflow({
    name: 'inference',
    version: '1',
    input: z.object({}),
    output: schema,
    async run(ctx) {
      const literal = await ctx.step('literal', {
        input: null,
        schema: z.enum(['a', 'b']),
        run: () => 'a' as const,
      });
      expectTypeOf(literal).toEqualTypeOf<'a' | 'b'>();
      const object = await ctx.claude.value('object', { prompt: 'p', schema });
      expectTypeOf(object).toEqualTypeOf<{ verdict: 'pass' | 'fail' }>();
      const settled = await ctx.codex.value('settled', { prompt: 'p', schema, onError: 'return' });
      expectTypeOf(settled).toEqualTypeOf<Settled<{ verdict: 'pass' | 'fail' }>>();
      const mode: ErrorMode = options.runId === 'values' ? 'return' : 'throw';
      const dynamic = await ctx.claude.value('dynamic', { prompt: 'p', schema, onError: mode });
      expectTypeOf(dynamic).toEqualTypeOf<
        { verdict: 'pass' | 'fail' } | Settled<{ verdict: 'pass' | 'fail' }>
      >();
      expect(dynamic).toEqual({ ok: true, value: { verdict: 'pass' } });
      const text = await ctx.codex.value('text', { prompt: 'p', onError: mode });
      expectTypeOf(text).toEqualTypeOf<string | Settled<string>>();
      return { verdict: 'pass' };
    },
  });
  expect((await runWorkflow(definition, { ...options, harness: { invoke } })).output).toEqual({
    verdict: 'pass',
  });
});

it('omits undefined at all five boundaries and passes only saved input/results on fresh execution and replay', async () => {
  const options = { ...(await setup()), grants: ['all'] as const };
  const requests: HarnessRequest[] = [];
  const schema = z.object({ note: z.string().optional() });
  let fail = true;
  const local = vi.fn(() => ({ note: undefined }));
  const seen: object[] = [];
  const definition = defineWorkflow({
    name: 'optional',
    version: '1',
    strictProfiles: false,
    input: schema,
    output: schema,
    async run(ctx, input) {
      seen.push(input);
      expect(Object.hasOwn(input, 'note')).toBe(false);
      const result = await ctx.step('local', {
        input: { note: input.note, nested: { note: input.note } },
        schema,
        run: local,
      });
      expect(Object.hasOwn(result, 'note')).toBe(false);
      const agent = await ctx.claude.value('agent', {
        prompt: 'p',
        schema,
        settings: { nested: { keep: true, omitted: undefined } } as never,
        model: undefined,
      } as never);
      expect(agent).toEqual({});
      if (fail) throw new Error('retry body');
      return { note: input.note };
    },
  });
  const harness: Harness = {
    invoke(request) {
      requests.push(request);
      return Promise.resolve({ ...reply, text: '{}' });
    },
  };
  await expect(
    runWorkflow(definition, { ...options, input: { note: undefined }, harness }),
  ).rejects.toThrow('retry body');
  fail = false;
  const after = await runWorkflow(definition, { ...options, harness, resume: true });
  expect(after.input).toEqual({});
  expect(after.output).toEqual({});
  expect(seen).toEqual([{}, {}]);
  expect(local).toHaveBeenCalledTimes(1);
  expect(requests).toHaveLength(1);
  expect(requests[0]?.options).not.toHaveProperty('model');
  expect(requests[0]?.options).toMatchObject({ settings: { nested: { keep: true } } });
  expect((await runWorkflow(definition, { ...options, harness, resume: true })).output).toEqual({});
});

it.each(['input', 'dependencies', 'request', 'step output', 'final output'] as const)(
  'names the %s boundary and exact invalid array path',
  async (boundary) => {
    const options = await setup();
    const schema = z.object({ findings: z.array(z.string().optional()) });
    const bad = { findings: ['one', 'two', undefined] };
    const definition = defineWorkflow({
      name: 'invalid',
      version: '1',
      input: schema,
      output: schema,
      async run(ctx) {
        if (boundary === 'dependencies')
          await ctx.step('triage/3', { input: bad as never, schema: z.null(), run: () => null });
        if (boundary === 'request')
          // Strict profiles type settings as never; the cast probes the request JSON boundary.
          await ctx.claude.value('triage/3', { prompt: 'p', settings: bad as never });
        if (boundary === 'step output')
          return ctx.step('triage/3', { input: null, schema, run: () => bad });
        return bad;
      },
    });
    const label =
      boundary === 'input'
        ? 'Workflow input'
        : boundary === 'final output'
          ? 'Workflow output'
          : `Step "triage/3" ${boundary === 'request' ? 'agent request' : boundary === 'dependencies' ? 'dependencies' : 'output'}`;
    const path = boundary === 'request' ? '$.options.settings.findings[2]' : '$.findings[2]';
    await expect(
      runWorkflow(definition, { ...options, input: boundary === 'input' ? bad : { findings: [] } }),
    ).rejects.toThrow(`${label} is not JSON at ${path}: undefined array element`);
  },
);

it('preserves schema field order in returned values and serialized downstream prompts across replay', async () => {
  const options = await setup();
  const schema = z.object({
    z: z.string(),
    a: z.object({ z: z.number(), a: z.number() }),
    omitted: z.string().optional(),
  });
  const expected = '{"z":"last","a":{"z":2,"a":1}}';
  let fail = true;
  const invoke = vi.fn<Harness['invoke']>((request) =>
    Promise.resolve({ ...reply, text: request.outputSchema ? expected : request.options.prompt }),
  );
  const definition = defineWorkflow({
    name: 'field-order',
    version: '1',
    input: schema,
    output: z.string(),
    async run(ctx, input) {
      expect(JSON.stringify(input)).toBe(expected);
      await ctx.codex.value('input', { prompt: JSON.stringify(input) });
      const local = await ctx.step('local', {
        input: null,
        schema,
        run: () => ({ z: 'last', a: { z: 2, a: 1 }, omitted: undefined }),
      });
      const agent = await ctx.claude.value('agent', { prompt: 'first', schema });
      expect(JSON.stringify(local)).toBe(expected);
      expect(JSON.stringify(agent)).toBe(expected);
      const result = await ctx.codex.value('downstream', { prompt: JSON.stringify(agent) });
      if (fail) throw new Error('tail');
      return result;
    },
  });
  await expect(
    runWorkflow(definition, {
      ...options,
      input: { z: 'last', a: { z: 2, a: 1 }, omitted: undefined },
      harness: { invoke },
    }),
  ).rejects.toThrow('tail');
  fail = false;
  expect(
    (
      await runWorkflow(definition, {
        stateDir: options.stateDir,
        runId: options.runId,
        harness: { invoke },
        resume: true,
      })
    ).output,
  ).toBe(expected);
  expect(invoke).toHaveBeenCalledTimes(3);
});

it('passes record input keys in the order a resume without input parses them back', async () => {
  const options = await setup();
  const seen: string[] = [];
  let fail = true;
  const invoke = vi.fn<Harness['invoke']>((request) =>
    Promise.resolve({ ...reply, text: request.options.prompt }),
  );
  const definition = defineWorkflow({
    name: 'record-order',
    version: '1',
    input: z.object({ table: z.record(z.string(), z.number()) }),
    output: z.string(),
    async run(ctx, input) {
      seen.push(JSON.stringify(input));
      const result = await ctx.codex.value('echo', { prompt: JSON.stringify(input.table) });
      if (fail) throw new Error('tail');
      return result;
    },
  });
  await expect(
    runWorkflow(definition, {
      ...options,
      input: { table: { z: 1, a: 2 } },
      harness: { invoke },
    }),
  ).rejects.toThrow('tail');
  fail = false;
  const resumed = await runWorkflow(definition, {
    stateDir: options.stateDir,
    runId: options.runId,
    harness: { invoke },
    resume: true,
  });
  expect(resumed.output).toBe('{"a":2,"z":1}');
  expect(seen).toEqual(['{"table":{"a":2,"z":1}}', '{"table":{"a":2,"z":1}}']);
  expect(invoke).toHaveBeenCalledTimes(1);
});

/**
 * A value whose JSON text differs in every copy: as produced (`raw`), as the body reads it
 * (`reportText`: schema field order, record keys sorted), and as stored (`storedText`: every key
 * sorted). `raw` also carries undefined members, which only a local callback can return; a JSON
 * runner prints it without them.
 */
const reportSchema = z.object({
  title: z.string(),
  counts: z.record(z.string(), z.number()),
  note: z.string().optional(),
  author: z.object({ name: z.string(), email: z.string().optional(), id: z.number() }),
});
type Report = z.infer<typeof reportSchema>;
const raw: Report = {
  counts: { zeta: 1, alpha: 2 },
  note: undefined,
  author: { id: 7, email: undefined, name: 'Ada' },
  title: 'Weekly',
};
const reportText =
  '{"title":"Weekly","counts":{"alpha":2,"zeta":1},"author":{"name":"Ada","id":7}}';
const storedText =
  '{"author":{"id":7,"name":"Ada"},"counts":{"alpha":2,"zeta":1},"title":"Weekly"}';

/**
 * The snapshot a finished run leaves on disk, its journal compacted into it. `readRun` sorts every
 * key again as it reads, so only these bytes show the order the checkpoint stores.
 */
const storedRun = (target: { readonly stateDir: string; readonly runId: string }) =>
  readFile(join(target.stateDir, target.runId, 'run.json'), 'utf8');

/** Change `value` in place at every level, so any copy that still shares part of it shows it. */
function scribble(value: object): void {
  const members: unknown[] = Object.values(value);
  for (const member of members) if (typeof member === 'object' && member !== null) scribble(member);
  Object.assign(value, { scribbled: true });
}

/** One way to run `raw` through a durable effect, as a callback or through a fixture runner. */
interface ProducingEffect {
  readonly effect: string;
  readonly launch: (ctx: WorkflowContext, produce: () => Report) => Promise<Report>;
}
it.for<ProducingEffect>([
  {
    effect: 'a local step',
    launch: (ctx, produce) =>
      ctx.step('produce', { input: null, schema: reportSchema, run: () => produce() }),
  },
  {
    effect: 'a structured agent',
    launch: (ctx) => ctx.claude.value('produce', { prompt: 'report', schema: reportSchema }),
  },
  {
    effect: 'exec.json',
    launch: (ctx) => ctx.exec.json('produce', ['report', '--json'], { schema: reportSchema }),
  },
])(
  'gives downstream work the same JSON text live and replayed, detached from the stored copy: $effect',
  async ({ launch }, { stateDir, runs }) => {
    const target = { stateDir, runId: 'durable' };
    // Every launch, whether the callback or a runner makes it, counts here.
    const produce = vi.fn(() => structuredClone(raw));
    const harness: Harness = {
      invoke: () => Promise.resolve({ ...reply, text: JSON.stringify(produce()) }),
    };
    const processRunner: ProcessRunner = {
      run: () =>
        Promise.resolve({
          code: 0,
          signal: null,
          stdout: JSON.stringify(produce()),
          stderr: '',
          truncated: false,
          durationMs: 1,
        }),
    };
    let fail = true;
    const downstream = vi.fn((text: string) => {
      if (fail) throw new Error('tail');
      return text;
    });
    const definition = workflow(async (ctx) => {
      const value = await launch(ctx, produce);
      const text = JSON.stringify(value);
      // Before the next checkpoint, so a stored copy that shares the value would save the change.
      scribble(value);
      return ctx.step('downstream', {
        input: text,
        schema: z.string(),
        run: () => downstream(text),
      });
    });
    const options = { ...target, input: {}, harness, processRunner };
    await expect(runs.run(definition, options)).rejects.toThrow('tail');
    // Only the effect's output can hold this text: a runner's own text is stored escaped.
    expect(await storedRun(target)).toContain(storedText);
    const before = await readRun(target);

    fail = false;
    const after = await runs.run(definition, { ...options, resume: true });
    expect(downstream.mock.calls).toEqual([[reportText], [reportText]]);
    expect(after.output).toBe(reportText);
    expect(produce).toHaveBeenCalledTimes(1);
    expect(after.steps['produce']).toEqual(before.steps['produce']);
    expect((await readRun(target)).steps['produce']).toEqual(before.steps['produce']);
  },
);

/** An input whose saved copy its schema parses back unchanged, so a resume may omit it. */
interface RestorableInput {
  readonly label: string;
  readonly schema: z.ZodType<object>;
  readonly input: object;
  /** What the body reads, and what the checkpoint stores. */
  readonly bodyText: string;
  readonly savedText: string;
  readonly changed: object;
}
const restorableInputs: readonly RestorableInput[] = [
  {
    label: 'field order, omitted members, a record',
    schema: reportSchema,
    input: raw,
    bodyText: reportText,
    savedText: storedText,
    changed: { ...raw, counts: { zeta: 1, alpha: 3 } },
  },
  {
    label: 'a schema default',
    schema: z.object({ name: z.string(), attempts: z.number().default(3) }),
    input: { name: 'x' },
    bodyText: '{"name":"x","attempts":3}',
    savedText: '{"attempts":3,"name":"x"}',
    changed: { name: 'x', attempts: 4 },
  },
];
it.for(
  restorableInputs.flatMap((row) => [
    { ...row, resume: 'omitted', supplied: {} },
    { ...row, resume: 'resupplied', supplied: { input: row.input } },
  ]),
)(
  'restores the input as checkResume reports when a resume has it $resume: $label',
  async ({ schema, input, bodyText, savedText, changed, supplied }, { stateDir, runs }) => {
    const target = { stateDir, runId: 'input' };
    const seen: string[] = [];
    let fail = true;
    const definition = defineWorkflow({
      name: 'restored-input',
      version: '1',
      input: schema,
      output: z.string(),
      async run(ctx, value) {
        const text = JSON.stringify(value);
        seen.push(text);
        scribble(value);
        return ctx.step('downstream', {
          input: text,
          schema: z.string(),
          run() {
            if (fail) throw new Error('tail');
            return text;
          },
        });
      },
    });
    await expect(runs.run(definition, { ...target, input })).rejects.toThrow('tail');
    expect(await storedRun(target)).toContain(`"input":${savedText}`);
    fail = false;

    // The report and the resume agree on a refusal, which never reaches the body.
    const refusal = await checkResume(definition, { ...target, input: changed });
    expect(refusal).toMatchObject({ compatible: false, changed: ['input'] });
    await expect(
      runs.run(definition, { ...target, input: changed, resume: true }),
    ).rejects.toMatchObject({
      code: 'run.input_changed',
      message: refusal.message,
      details: refusal,
    });
    expect(seen).toEqual([bodyText]);

    // They agree on the eligible input too, and the body reads the same text again.
    const eligible = await checkResume(definition, { ...target, ...supplied });
    expect(eligible).toMatchObject({ compatible: true, changed: [] });
    const resumed = await runs.run(definition, { ...target, ...supplied, resume: true });
    expect(resumed.output).toBe(bodyText);
    expect(seen).toEqual([bodyText, bodyText]);
    expect(JSON.stringify(resumed.input)).toBe(savedText);
    expect(await storedRun(target)).toContain(`"input":${savedText}`);
  },
);

it.each([
  [
    'an order-dependent record overwrite',
    z.object({
      table: z
        .record(z.string(), z.number())
        .overwrite((table) => Object.fromEntries(Object.keys(table).map((key, n) => [key, n]))),
    }),
    { table: { z: 5, a: 7 } },
  ],
  [
    'a strict object with an undefined extra member',
    z.strictObject({ name: z.string() }),
    { name: 'x', extra: undefined },
  ],
] as const)(
  'resumes with the same supplied input whose parse depends on its copy: %s',
  async (_label, schema: z.ZodType, input) => {
    const options = await setup();
    let fail = true;
    const definition = defineWorkflow({
      name: 'canonical-resume',
      version: '1',
      input: schema,
      output: z.unknown(),
      async run(ctx, parsed) {
        await ctx.step('tail', {
          input: null,
          schema: z.null(),
          run() {
            if (fail) throw new Error('tail');
            return null;
          },
        });
        return parsed;
      },
    });
    await expect(runWorkflow(definition, { ...options, input })).rejects.toThrow('tail');
    fail = false;
    const resumed = await runWorkflow(definition, { ...options, input, resume: true });
    expect(resumed.status).toBe('completed');
    expect(resumed.output).toEqual((await readRun(options)).input);
  },
);

it('passes the body the once-parsed input when the schema overwrite is not idempotent', async () => {
  const options = await setup();
  const seen: number[] = [];
  const definition = defineWorkflow({
    name: 'overwrite-input',
    version: '1',
    input: z.object({ n: z.number().overwrite((n) => n + 1) }),
    output: z.number(),
    run(_ctx, input) {
      seen.push(input.n);
      return Promise.resolve(input.n);
    },
  });
  const result = await runWorkflow(definition, { ...options, input: { n: 1 } });
  expect(seen).toEqual([2]);
  expect(result.output).toBe(2);
  expect(result.input).toEqual({ n: 2 });
  expect((await readRun(options)).input).toEqual({ n: 2 });
});

it('rejects an explicitly invalid value schema before invoking the harness', async () => {
  const options = await setup();
  const invoke = vi.fn<Harness['invoke']>(() =>
    Promise.resolve({ ...reply, text: '"unexpected"' }),
  );
  const definition = workflow((ctx) =>
    ctx.claude.value('bad', {
      prompt: 'p',
      schema: null as unknown as z.ZodType<string>,
    }),
  );
  await expect(runWorkflow(definition, { ...options, harness: { invoke } })).rejects.toThrow(
    'Step bad',
  );
  expect(invoke).not.toHaveBeenCalled();
  expect((await readRun(options)).steps).toEqual({});
});

/**
 * Input a caller supplies is parsed as new data; input it omits is a saved value the checkpoint
 * already holds parsed, and must survive a second parse unchanged (#829, ADR 0017).
 */
describe('restoring an omitted input', () => {
  /** Raw 1 is saved as 2, and the saved 2 parses to 3, so only the original input can resume it. */
  const increment = z.object({ n: z.number().overwrite((n) => n + 1) });

  /** One completed effect that depends on the input, before a tail that fails until told not to. */
  function tailWorkflow() {
    const state = { fail: true };
    const seen: unknown[] = [];
    const effect = vi.fn(() => 'done');
    const define = (input: z.ZodType) =>
      defineWorkflow({
        name: 'restore',
        version: '1',
        input,
        output: z.unknown(),
        async run(ctx, value) {
          seen.push(structuredClone(value));
          await ctx.step('before', {
            input: value as JsonValue,
            schema: z.string(),
            run: () => effect(),
          });
          await ctx.step('tail', {
            input: null,
            schema: z.null(),
            run() {
              if (state.fail) throw new Error('tail');
              return null;
            },
          });
          return value;
        },
      });
    return { state, seen, effect, define };
  }

  /** Every file under a state directory, so a refusal can prove it wrote nothing. */
  async function files(stateDir: string): Promise<Record<string, string>> {
    const entries = (await readdir(stateDir, { recursive: true, withFileTypes: true }))
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name))
      .sort();
    return Object.fromEntries(
      await Promise.all(
        entries.map(async (path): Promise<[string, string]> => [
          path,
          await readFile(path, 'utf8'),
        ]),
      ),
    );
  }

  const rejection = async (work: Promise<unknown>): Promise<unknown> =>
    work.then(
      () => {
        throw new Error('expected a refusal');
      },
      (error: unknown) => error,
    );
  async function refusal(work: Promise<unknown>): Promise<RunRefusedError> {
    const error = await rejection(work);
    if (!(error instanceof RunRefusedError)) throw error;
    return error;
  }

  it('refuses to restore a non-idempotent input and resumes with the original one', async ({
    stateDir,
    runs,
  }) => {
    const target = { stateDir, runId: 'increment' };
    const { state, seen, effect, define } = tailWorkflow();
    const definition = define(increment);
    await expect(runs.run(definition, { ...target, input: { n: 1 } })).rejects.toThrow('tail');
    expect(seen).toEqual([{ n: 2 }]);
    expect((await readRun(target)).input).toEqual({ n: 2 });
    state.fail = false;

    // Omitted: the report and the refusal agree, before the body, any effect or any write.
    const before = await files(stateDir);
    const omitted = await checkResume(definition, target);
    expect(omitted).toMatchObject({
      compatible: false,
      changed: ['input'],
      canAcceptCodeChange: false,
      reason: 'input_not_restorable',
      canResupplyInput: true,
    });
    expect(omitted.message).toBe(
      'The saved input of run increment cannot be restored: the current input schema parses it to a different value. If that schema still parses the original input to the saved value, supply it again with RunOptions.input or workflow execute --resume --run-id increment --input JSON. Otherwise start a new run, optionally with --fork-from increment and --input JSON.',
    );
    for (const accept of [{}, { acceptCodeChange: true }]) {
      const error = await refusal(runs.run(definition, { ...target, ...accept, resume: true }));
      expect(error).toMatchObject({
        code: 'run.input_changed',
        message: omitted.message,
        details: omitted,
      });
      expect(await checkResume(definition, { ...target, ...accept })).toEqual(omitted);
    }

    // Changed: the saved value itself is not the original input. No restoration was asked for.
    const changed = await checkResume(definition, { ...target, input: { n: 2 } });
    expect(changed).toMatchObject({ compatible: false, changed: ['input'] });
    expect(changed).not.toHaveProperty('reason');
    expect(
      await refusal(runs.run(definition, { ...target, input: { n: 2 }, resume: true })),
    ).toMatchObject({ code: 'run.input_changed', message: changed.message, details: changed });
    expect(await files(stateDir)).toEqual(before);
    expect(seen).toHaveLength(1);

    // Resupplied: it parses to the saved value once, and the completed effect is reused.
    const original = { ...target, input: { n: 1 } };
    expect(await checkResume(definition, original)).toMatchObject({
      compatible: true,
      changed: [],
    });
    const resumed = await runs.run(definition, { ...original, resume: true });
    expect(resumed).toMatchObject({ status: 'completed', input: { n: 2 }, output: { n: 2 } });
    expect(seen).toEqual([{ n: 2 }, { n: 2 }]);
    expect(effect).toHaveBeenCalledTimes(1);

    // A completed run follows the same rule before it returns its stored output.
    const completed = await files(stateDir);
    expect(await refusal(runs.run(definition, { ...target, resume: true }))).toMatchObject({
      code: 'run.input_changed',
      details: { reason: 'input_not_restorable' },
    });
    expect(await runs.run(definition, { ...original, resume: true })).toMatchObject({
      status: 'completed',
      output: { n: 2 },
    });
    expect(await files(stateDir)).toEqual(completed);
    expect(seen).toHaveLength(2);
  });

  it('records a fork input difference from the one parse, and forks no input it cannot restore', async ({
    stateDir,
    runs,
  }) => {
    const source = { stateDir, runId: 'source' };
    const { state, seen, effect, define } = tailWorkflow();
    const definition = define(increment);
    await expect(runs.run(definition, { ...source, input: { n: 1 } })).rejects.toThrow('tail');
    state.fail = false;
    const forkFrom = { runId: 'source' };
    const before = await files(stateDir);

    const omitted = { stateDir, runId: 'omitted', forkFrom };
    expect(await refusal(runs.run(definition, omitted))).toMatchObject({
      code: 'run.input_changed',
      runId: 'omitted',
      message:
        'The saved input of run source cannot be restored: the current input schema parses it to a different value. No fork was created. Supply an input with RunOptions.input, or with --input JSON beside --fork-from source: the original input, or a new one.',
      details: { reason: 'input_not_restorable', forkFrom: { runId: 'source' } },
    });
    expect(await files(stateDir)).toEqual(before);
    await expect(readRun(omitted)).rejects.toHaveProperty('code', 'ENOENT');
    expect(seen).toHaveLength(1);

    // The refused ID is still free, and the original input is no difference.
    const original = await runs.run(definition, { ...omitted, input: { n: 1 } });
    expect(original.forkedFrom?.differences).toEqual([]);
    expect(original).toMatchObject({ input: { n: 2 }, output: { n: 2 } });
    expect(original.steps['before']?.reusedFrom).toMatchObject({ runId: 'source' });
    expect(effect).toHaveBeenCalledTimes(1);

    // Raw 0 is saved as 1: a second parse would make it look like the source's 2.
    for (const n of [0, 4]) {
      const changed = await runs.run(definition, {
        stateDir,
        runId: `changed-${String(n)}`,
        input: { n },
        forkFrom,
      });
      expect(changed.forkedFrom?.differences).toEqual(['input']);
      expect(changed).toMatchObject({ input: { n: n + 1 }, output: { n: n + 1 } });
      expect(changed.steps['before']?.reusedFrom).toBeUndefined();
    }
    expect((await files(stateDir))[join(stateDir, 'source', 'run.json')]).toBe(
      before[join(stateDir, 'source', 'run.json')],
    );
  });

  const plain = z.object({ name: z.string() });
  const defaulted = z.object({ name: z.string(), attempts: z.number().default(3) });
  interface SchemaEdit {
    readonly label: string;
    readonly from: z.ZodType;
    readonly to: z.ZodType;
    readonly input: object;
    /** What an omitted input meets under `acceptCodeChange`; undefined when it is restored. */
    readonly omitted?: 'validate' | 'different value';
    /** Whether the original input still parses to the saved value under the new schema. */
    readonly resupplied: boolean;
  }
  it.for<SchemaEdit>([
    {
      label: 'an optional member is added',
      from: plain,
      to: z.object({ name: z.string(), note: z.string().optional() }),
      input: { name: 'x' },
      resupplied: true,
    },
    {
      label: 'a default is added',
      from: plain,
      to: defaulted,
      input: { name: 'x' },
      omitted: 'different value',
      resupplied: false,
    },
    {
      label: 'a member is dropped',
      from: defaulted,
      to: plain,
      input: { name: 'x' },
      omitted: 'different value',
      resupplied: false,
    },
    {
      label: 'the saved value no longer validates',
      from: plain,
      to: z.object({ name: z.string().min(2) }),
      input: { name: 'x' },
      omitted: 'validate',
      resupplied: false,
    },
    {
      label: 'a non-idempotent schema gains a description',
      from: increment,
      to: increment.describe('Counts up.'),
      input: { n: 1 },
      omitted: 'different value',
      resupplied: true,
    },
  ])(
    'keeps the input gate under an accepted schema change: $label',
    async ({ from, to, input, omitted, resupplied }, { stateDir, runs }) => {
      const target = { stateDir, runId: 'schema' };
      const { state, effect, define } = tailWorkflow();
      await expect(runs.run(define(from), { ...target, input })).rejects.toThrow('tail');
      state.fail = false;
      const saved = (await readRun(target)).input;
      const edited = define(to);
      const before = await files(stateDir);
      const gates = omitted ? ['input schema', 'input'] : ['input schema'];

      // Without acceptance the schema change refuses the resume, whatever the input does.
      const strict = await checkResume(edited, target);
      expect(strict).toMatchObject({ compatible: false, changed: gates });
      expect(await refusal(runs.run(edited, { ...target, resume: true }))).toMatchObject({
        code: 'run.incompatible',
        message: strict.message,
        details: strict,
      });
      // Acceptance waives the schema change, never the input.
      const accepted = { ...target, acceptCodeChange: true };
      const report = await checkResume(edited, accepted);
      expect(report).toMatchObject({ compatible: !omitted, changed: gates });
      if (omitted) {
        expect(report).toMatchObject({
          canAcceptCodeChange: false,
          reason: 'input_not_restorable',
          canResupplyInput: true,
        });
        expect(report.message).toContain(omitted);
        expect(report.message).toContain(
          'workflow execute --resume --accept-code-change --run-id schema --input JSON',
        );
        expect(await refusal(runs.run(edited, { ...accepted, resume: true }))).toMatchObject({
          code: 'run.incompatible',
          message: report.message,
          details: report,
        });
        const fork = { stateDir, runId: 'fork', forkFrom: { runId: 'schema' } };
        const forked = await rejection(runs.run(edited, fork));
        expect(forked).toMatchObject({
          message: expect.stringContaining('No fork was created.') as unknown,
        });
        // A rejected value keeps the public validation error a fork already had for it.
        if (omitted === 'validate') {
          expect(forked).toBeInstanceOf(WorkflowInputError);
          expect(forked).toMatchObject({
            code: 'usage.input_schema',
            details: [{ code: 'too_small', path: ['name'] }],
            // Text output prints no details, so the message names the failing member too.
            message: expect.stringContaining(
              ' schema. name: Too small: expected string to have >=2 characters. No fork',
            ) as unknown,
          });
        } else expect(forked).toMatchObject({ code: 'run.input_changed' });
      } else expect(report).not.toHaveProperty('reason');
      expect(await files(stateDir)).toEqual(before);

      const original = { ...accepted, input };
      const again = await checkResume(edited, original);
      expect(again).toMatchObject({
        compatible: resupplied,
        changed: resupplied ? ['input schema'] : ['input schema', 'input'],
      });
      // A supplied input is never a failed restoration, valid or not; the report only says that a
      // resume or fork cannot leave it out.
      expect(again).not.toHaveProperty('reason');
      expect(again).not.toHaveProperty('canResupplyInput');
      expect(again.inputRequired).toBe(omitted ? true : undefined);
      expect(again.message.includes('Supply the input there too')).toBe(omitted !== undefined);
      expect(again.message.includes('Supplied input does not validate.')).toBe(
        omitted === 'validate',
      );
      const resume = runs.run(edited, { ...original, resume: true });
      if (resupplied) {
        const resumed = await resume;
        expect(resumed).toMatchObject({ status: 'completed', input: saved });
        expect(resumed.codeChanges?.[0]?.components).toEqual(['input schema']);
        expect(effect).toHaveBeenCalledTimes(1);
      } else {
        expect(await rejection(resume)).toMatchObject({
          code: omitted === 'validate' ? 'usage.input_schema' : 'run.incompatible',
        });
        expect(await files(stateDir)).toEqual(before);
      }
    },
  );

  it('needs both the original input and acceptance when code changed too', async ({
    stateDir,
    runs,
  }) => {
    const target = { stateDir, runId: 'code' };
    const { state, effect, define } = tailWorkflow();
    const definition = define(increment);
    const first = { ...target, input: { n: 1 }, fingerprint: 'one' };
    await expect(runs.run(definition, first)).rejects.toThrow('tail');
    state.fail = false;
    const edited = { ...target, fingerprint: 'two', resume: true };
    const supplied = { ...edited, input: { n: 1 } };
    const accept = { acceptCodeChange: true };
    const report = await checkResume(definition, supplied);
    expect(report).toMatchObject({ canAcceptCodeChange: true, inputRequired: true });
    expect(report.message).toMatch(
      /or create a new run with --fork-from code\. Supply the input there too \(RunOptions\.input, or --input JSON on workflow execute\): the current input schema cannot restore the saved one\./u,
    );
    for (const [options, changed] of [
      [edited, ['code', 'input']],
      [{ ...edited, ...accept }, ['code', 'input']],
      [supplied, ['code']],
      [{ ...supplied, ...accept, input: { n: 2 } }, ['code', 'input']],
    ] as const) {
      const report = await checkResume(definition, options);
      expect(report).toMatchObject({ compatible: false, changed });
      expect(await refusal(runs.run(definition, options))).toMatchObject({
        code: 'run.incompatible',
        details: report,
      });
    }
    // The accepted replay is preflighted on a copy with the same supplied input.
    const resumed = await runs.run(definition, { ...supplied, ...accept });
    expect(resumed).toMatchObject({ status: 'completed', output: { n: 2 } });
    expect(effect).toHaveBeenCalledTimes(1);

    // A completed run's outcome is final, so its advice names the fork first, as for code alone.
    const again = await checkResume(definition, { ...target, fingerprint: 'three' });
    expect(again).toMatchObject({ changed: ['code', 'input'], canResupplyInput: true });
    expect(again.message).toMatch(
      /parses it to a different value\. Create a new run with --fork-from code and --input JSON\. To re-finalize this run instead, .* workflow execute --resume --accept-code-change --run-id code --input JSON\.$/u,
    );
  });

  it('refuses an input whose parse is not JSON as invalid when supplied and unrestorable when omitted', async ({
    stateDir,
    runs,
  }) => {
    const target = { stateDir, runId: 'not-json' };
    const { state, seen, define } = tailWorkflow();
    // Only the first parse of the original input has a JSON result.
    const definition = define(
      z.object({ n: z.number() }).overwrite(({ n }) => ({ n: n === 1 ? 2 : Number.NaN })),
    );
    await expect(runs.run(definition, { ...target, input: { n: 1 } })).rejects.toThrow('tail');
    state.fail = false;
    const before = await files(stateDir);
    const restored = await checkResume(definition, target);
    expect(restored).toMatchObject({ changed: ['input'], reason: 'input_not_restorable' });
    expect(restored.message).toContain('parses it to a different value');
    const invalid = await checkResume(definition, { ...target, input: { n: 5 } });
    expect(invalid).toMatchObject({ changed: ['input'], inputRequired: true });
    expect(invalid).not.toHaveProperty('reason');
    expect(invalid.message).toContain('Supplied input does not validate.');
    for (const [input, report] of [
      [{}, restored],
      [{ input: { n: 5 } }, invalid],
    ] as const)
      expect(
        await refusal(runs.run(definition, { ...target, ...input, resume: true })),
      ).toMatchObject({ code: 'run.input_changed', message: report.message, details: report });
    // Without a checkpoint to compare, a supplied one is a plain boundary error, as on a new run.
    const fork = { stateDir, runId: 'fork', forkFrom: { runId: 'not-json' } };
    expect(await refusal(runs.run(definition, fork))).toMatchObject({
      code: 'run.input_changed',
      details: { reason: 'input_not_restorable' },
    });
    await expect(runs.run(definition, { ...fork, input: { n: 5 } })).rejects.toThrow(
      /^Workflow input is not JSON at \$\.n/u,
    );
    expect(await files(stateDir)).toEqual(before);
    expect(seen).toHaveLength(1);
  });

  it('offers no resume when another run gate would refuse the original input too', async ({
    stateDir,
    runs,
  }) => {
    const target = { stateDir, runId: 'gates' };
    const { define } = tailWorkflow();
    const definition = define(increment);
    await expect(runs.run(definition, { ...target, input: { n: 1 } })).rejects.toThrow('tail');
    const version = await checkResume({ ...definition, version: '2' }, target);
    expect(version).toMatchObject({
      changed: ['version', 'input'],
      reason: 'input_not_restorable',
      canResupplyInput: false,
    });
    expect(version.message).toMatch(
      /parses it to a different value\. Start a new run, optionally with --fork-from gates and --input JSON\.$/u,
    );
    // A fork needs the same workflow name.
    const name = await checkResume({ ...definition, name: 'other' }, target);
    expect(name.message).toMatch(/parses it to a different value\. Start a new run\.$/u);
  });

  it('restores and resupplies input for an older checkpoint the same way', async ({
    stateDir,
    runs,
  }) => {
    const { state, seen, effect, define } = tailWorkflow();
    const definition = define(increment);
    const target = { stateDir, runId: 'six' };
    await expect(runs.run(definition, { ...target, input: { n: 1 } })).rejects.toThrow('tail');
    state.fail = false;
    const record = await readRun(target);
    record.formatVersion = 6;
    delete record.seq;
    delete record.engine;
    await rm(join(stateDir, 'six'), { recursive: true });
    await writeRun(stateDir, record);

    // A real format-one record without its agent step, holding a parsed non-idempotent input.
    const fingerprint = 'fixed-source';
    const legacy = defineWorkflow({
      name: 'legacy-v1',
      version: '1',
      input: increment,
      output: z.number(),
      async run(ctx, input) {
        seen.push(structuredClone(input));
        await ctx.step('local', { input: null, schema: z.number(), run: () => 0 });
        await ctx.sleep('pause', 0);
        return input.n;
      },
    });
    const one = JSON.parse(
      await readFile(new URL('./fixtures/storage/v1.json', import.meta.url), 'utf8'),
    ) as { input: unknown; steps: Record<string, unknown>; workflow: Record<string, unknown> };
    delete one.steps['agent'];
    one.input = { n: 2 };
    one.workflow['fingerprint'] = legacyWorkflowFingerprint(legacy, { fingerprint });
    await writeFile(join(stateDir, 'legacy.json'), JSON.stringify(one));

    seen.length = 0;
    const before = await files(stateDir);
    const old = { stateDir, runId: 'legacy', cwd: '/quiet-choir/legacy-project', fingerprint };
    const newer = await checkResume(definition, target);
    expect(newer).toMatchObject({ changed: ['input'], reason: 'input_not_restorable' });
    const oldest = await checkResume(legacy, old);
    expect(oldest).toMatchObject({ changed: ['input'], reason: 'input_not_restorable' });
    // A format-one run can resume but not be forked, so its advice offers no fork.
    expect(oldest.message).toMatch(/^Checkpoint format version 1: The saved input of run legacy /u);
    expect(oldest.message).toMatch(/--run-id legacy --input JSON\. Otherwise start a new run\.$/u);
    expect(await refusal(runs.run(definition, { ...target, resume: true }))).toMatchObject({
      code: 'run.input_changed',
      message: newer.message,
    });
    expect(await refusal(runs.run(legacy, { ...old, resume: true }))).toMatchObject({
      code: 'run.input_changed',
      message: oldest.message,
    });
    expect(await files(stateDir)).toEqual(before);
    expect(seen).toEqual([]);

    const input = { n: 1 };
    expect(await runs.run(definition, { ...target, input, resume: true })).toMatchObject({
      status: 'completed',
      input: { n: 2 },
    });
    expect(effect).toHaveBeenCalledTimes(1);
    expect(await runs.run(legacy, { ...old, input, resume: true })).toMatchObject({
      status: 'completed',
      input: { n: 2 },
      output: 2,
    });
    expect(seen).toEqual([{ n: 2 }, { n: 2 }]);
  });

  it('reports a record this build cannot resume before the input it cannot restore', async ({
    stateDir,
    runs,
  }) => {
    const target = { stateDir, runId: 'drift' };
    const { state, define } = tailWorkflow();
    const definition = define(increment);
    await expect(runs.run(definition, { ...target, input: { n: 1 } })).rejects.toThrow('tail');
    state.fail = false;
    const path = join(stateDir, 'drift', 'run.json');
    const snapshot = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
    await writeFile(path, JSON.stringify({ ...snapshot, futureField: true }));
    const before = await files(stateDir);

    const drift = { reason: 'record_schema', hiddenFields: ['futureField'] };
    const report = await checkResume(definition, target);
    expect(report).toMatchObject({ ...drift, changed: ['input', 'record schema'] });
    expect(report).not.toHaveProperty('canResupplyInput');
    const fork = { stateDir, runId: 'fork', forkFrom: { runId: 'drift' } };
    for (const options of [{ ...target, resume: true }, fork]) {
      const error = await refusal(runs.run(definition, options));
      expect(error).toMatchObject({ code: 'run.incompatible', runId: 'drift', details: drift });
      expect(error.message).toBe(report.message);
    }
    expect(await files(stateDir)).toEqual(before);

    // Formats 2-5 are readable but no input makes them resumable, so their refusal comes first too.
    await writeFile(
      join(stateDir, 'four.json'),
      JSON.stringify({ ...snapshot, id: 'four', formatVersion: 4 }),
    );
    const four = await files(stateDir);
    const older = { stateDir, runId: 'four' };
    for (const input of [{}, { input: { n: 1 } }]) {
      const old = await checkResume(definition, { ...older, ...input });
      expect(old.changed).toContain('checkpoint format');
      expect(old.message).toMatch(/^Checkpoint format version 4 cannot resume or fork /u);
      for (const field of ['reason', 'canResupplyInput', 'inputRequired'])
        expect(old).not.toHaveProperty(field);
      for (const options of [
        { ...older, resume: true },
        { ...fork, forkFrom: { runId: 'four' } },
      ])
        expect(await refusal(runs.run(definition, { ...options, ...input }))).toMatchObject({
          code: 'run.incompatible',
          message: old.message,
        });
    }
    expect(await files(stateDir)).toEqual(four);
  });

  it.for<[string, z.ZodType]>([
    ['changes it', z.looseObject({ token: z.string().overwrite((token) => `${token}!`) })],
    [
      'rejects it',
      z.looseObject({
        token: z
          .string()
          .max(14)
          .overwrite((token) => `${token}!!`),
      }),
    ],
    // Edited in place: without a copy, the loaded record would change too and compare equal.
    [
      'edits it in place',
      z.unknown().overwrite((value) => {
        const input = value as { n: number };
        input.n += 1;
        return input;
      }),
    ],
  ])(
    'never repeats the saved value, for a schema that %s',
    async ([, schema], { stateDir, runs }) => {
      const { state, define } = tailWorkflow();
      const secret = 'correct-horse';
      const target = { stateDir, runId: 'secret' };
      const definition = define(schema);
      await expect(
        runs.run(definition, { ...target, input: { token: secret, n: 1 } }),
      ).rejects.toThrow('tail');
      state.fail = false;
      const before = await files(stateDir);
      const fork = { stateDir, runId: 'fork', forkFrom: { runId: 'secret' } };
      for (const outcome of [
        await checkResume(definition, target),
        await rejection(runs.run(definition, { ...target, resume: true })),
        await rejection(runs.run(definition, fork)),
      ]) {
        const { message, details, ...rest } = outcome as RunRefusedError;
        expect(message).toContain('cannot be restored');
        expect(JSON.stringify([message, details, rest])).not.toContain(secret);
      }
      expect(await files(stateDir)).toEqual(before);
    },
  );
});
