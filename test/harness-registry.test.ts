/* eslint-disable @typescript-eslint/require-await -- Deliberately immediate asynchronous fake adapters. */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import {
  defineHarness,
  defineWorkflow,
  runWorkflow,
  readRun,
  z,
  type AgentRequest,
  type HarnessDeclaration,
  type HarnessAdapter,
  type HarnessInvocation,
} from '../src/index.js';
import { RehearsalHarness } from '../src/workflow/loader/rehearsal.js';
import { describeWorkflow } from '../src/workflow/runtime/definition.js';

const directories: string[] = [];
async function setup() {
  const stateDir = await mkdtemp(join(tmpdir(), 'choir-registry-'));
  directories.push(stateDir);
  return { stateDir, runId: 'registered', input: null };
}
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});
const response = (text: string) => ({ text, sessionId: null });
const base = { name: 'registry', version: '1', input: z.null(), output: z.string() };
const third = defineHarness({
  name: 'third',
  revision: 1,
  options: z.object({
    prompt: z.string(),
    thinking: z.string().optional(),
    timeoutMs: z.number().positive().optional(),
  }),
  capabilities: { structuredOutput: 'native' },
  access: () => 'none',
  policy: ['timeoutMs'],
});
function workflow(registration: HarnessDeclaration = third) {
  return defineWorkflow({
    ...base,
    harnesses: [registration],
    async run(ctx) {
      return ctx.agent('third').value('answer', { prompt: 'hello' });
    },
  });
}

it('dispatches explicit adapters before catch-all before factories and supplies durable identity', async () => {
  const requests: AgentRequest[] = [];
  let factories = 0;
  const registration = defineHarness({
    ...third,
    createAdapter: () => {
      factories++;
      return {
        invoke: async (request) => {
          requests.push(request);
          return response('factory');
        },
      };
    },
  });
  const adapter: HarnessAdapter = {
    invoke: async (request) => {
      requests.push(request);
      return response('explicit');
    },
  };
  const definition = workflow(registration);
  const fallback = { invoke: async () => response('fallback') };
  const first = await runWorkflow(definition, {
    ...(await setup()),
    adapters: { third: adapter },
    harness: fallback,
  });
  expect(first.output).toBe('explicit');
  expect(requests[0]).toMatchObject({
    harness: 'third',
    revision: 1,
    runId: 'registered',
    stepId: 'answer',
    attempt: 1,
    idempotencyKey: 'registered/answer',
  });
  expect(first.steps['answer']).toMatchObject({ kind: 'agent', harness: 'third', revision: 1 });
  expect((await runWorkflow(definition, { ...(await setup()), harness: fallback })).output).toBe(
    'fallback',
  );
  expect(factories).toBe(0);
  expect((await runWorkflow(definition, await setup())).output).toBe('factory');
  expect(factories).toBe(1);
});

it('preflights duplicate and missing declarations before local effects', async () => {
  let local = 0;
  const definition = defineWorkflow({
    ...base,
    harnesses: [third],
    async run(ctx) {
      return ctx.step('local', {
        input: null,
        schema: z.string(),
        run: () => {
          local++;
          return 'local';
        },
      });
    },
  });
  await expect(runWorkflow(definition, await setup())).rejects.toThrow(
    'No harness adapter configured for third',
  );
  await expect(
    runWorkflow({ ...definition, harnesses: [third, third] }, await setup()),
  ).rejects.toThrow('duplicate harness third');
  expect(local).toBe(0);
});

it('replays completed registered calls without constructing an adapter and refuses missing names or revisions', async () => {
  const options = await setup();
  let factories = 0;
  const registered = defineHarness({
    ...third,
    createAdapter: () => {
      factories++;
      return { invoke: async () => response('saved') };
    },
  });
  await runWorkflow(workflow(registered), options);
  await runWorkflow(workflow(registered), { ...options, resume: true, acceptCodeChange: true });
  expect(factories).toBe(1);
  expect(
    (await runWorkflow(workflow(), { ...options, resume: true, acceptCodeChange: true })).output,
  ).toBe('saved');
  await expect(
    runWorkflow(
      { ...workflow(), harnesses: [] },
      { ...options, resume: true, acceptCodeChange: true, allowHarnessChange: true },
    ),
  ).rejects.toThrow('no longer declared');
  await expect(
    runWorkflow(workflow({ ...third, revision: 2 }), {
      ...options,
      resume: true,
      acceptCodeChange: true,
    }),
  ).rejects.toThrow('now revision 2');
});

it('validates unknown options and text-only structured calls before an attempt', async () => {
  const options = await setup();
  const definition = defineWorkflow({
    ...base,
    harnesses: [third],
    async run(ctx) {
      return ctx.agent('third').value('bad', { prompt: 'x', ...{ unknown: 'no' } });
    },
  });
  let calls = 0;
  await expect(
    runWorkflow(definition, {
      ...options,
      adapters: {
        third: {
          invoke: async () => {
            calls++;
            return response('bad');
          },
        },
      },
    }),
  ).rejects.toThrow('unknown');
  expect(calls).toBe(0);
  expect((await readRun(options)).steps).toEqual({});
  const textOnly = { ...third, capabilities: { structuredOutput: 'none' as const } };
  await expect(
    runWorkflow(
      defineWorkflow({
        ...base,
        harnesses: [textOnly],
        async run(ctx) {
          // @ts-expect-error Runtime also rejects structured calls made by untyped code.
          return ctx.agent('third').value('structured', { prompt: 'x', schema: z.string() });
        },
      }),
      { ...(await setup()), adapters: { third: { invoke: async () => response('"bad"') } } },
    ),
  ).rejects.toThrow('does not support structured output');
});

it('keeps declared policy changes out of replay identity while semantic options invalidate reuse', async () => {
  const options = await setup();
  const adapter = { invoke: async () => response('saved') };
  const make = (thinking: string, timeoutMs: number) =>
    defineWorkflow({
      ...base,
      harnesses: [third],
      async run(ctx) {
        return ctx
          .within('scope')
          .agent('third')
          .value('answer', { prompt: 'x', thinking, timeoutMs });
      },
    });
  await runWorkflow(make('first', 100), { ...options, adapters: { third: adapter } });
  expect(
    (
      await runWorkflow(make('first', 200), {
        ...options,
        resume: true,
        acceptCodeChange: true,
        adapters: { third: adapter },
      })
    ).output,
  ).toBe('saved');
  await expect(
    runWorkflow(make('changed', 200), {
      ...options,
      resume: true,
      acceptCodeChange: true,
      adapters: { third: adapter },
    }),
  ).rejects.toThrow(/changed/u);
});

// The grant and child-delegation halves of this case moved onto roster entries in
// roster-grants.test.ts and roster-delegation.test.ts.
it('refuses a raw registered capability key under strictProfiles', async () => {
  const tool = defineHarness({
    ...third,
    name: 'tool',
    options: z.object({ prompt: z.string(), tools: z.array(z.string()).optional() }),
    policy: [],
    capabilityKeys: ['tools'],
    sensitiveOptions: [],
    access: (options) => (options.tools?.length ? 'exec' : 'none'),
  });
  const adapter = { invoke: async () => response('done') };
  const raw = defineWorkflow({
    ...base,
    strictProfiles: true,
    harnesses: [tool],
    // The failed overload's result type would otherwise surface as a second error on run.
    async run(ctx): Promise<string> {
      // @ts-expect-error -- strictProfiles omits the declared capability key tools at type level too.
      return ctx.agent('tool').value('raw', { prompt: 'x', tools: ['shell'] });
    },
  });
  await expect(
    runWorkflow(raw, { ...(await setup()), adapters: { tool: adapter }, grants: ['exec'] }),
  ).rejects.toThrow('strictProfiles');
});

it('permits adapter-free replay of catch-all outputs and checks fresh child registrations before root effects', async () => {
  const options = await setup();
  await runWorkflow(workflow(), {
    ...options,
    harness: { kind: 'fixture', invoke: async () => response('saved') },
  });
  expect(
    (await runWorkflow(workflow(), { ...options, resume: true, acceptCodeChange: true })).output,
  ).toBe('saved');
  let effects = 0;
  const child = workflow();
  const parent = defineWorkflow({
    ...base,
    name: 'parent',
    children: [child],
    async run(ctx) {
      await ctx.step('before-child', {
        input: null,
        schema: z.null(),
        run: () => {
          effects++;
          return null;
        },
      });
      return ctx.workflow('child', child, null);
    },
  });
  await expect(runWorkflow(parent, await setup())).rejects.toThrow(
    'No harness adapter configured for third',
  );
  expect(effects).toBe(0);
});

it('discovers each frame registration even when a child uses another revision of the same harness', async () => {
  const discovered: number[] = [];
  const registration = (revision: number) =>
    defineHarness({
      ...third,
      revision,
      createAdapter: () => ({
        metadata: async () => {
          discovered.push(revision);
          return { binary: 'third', version: String(revision) };
        },
        invoke: async () => response(String(revision)),
      }),
    });
  const child = workflow(registration(2));
  const parent = defineWorkflow({
    ...base,
    name: 'parent',
    harnesses: [registration(1)],
    children: [child],
    async run(ctx) {
      await ctx.agent('third').value('first', { prompt: 'parent' });
      await ctx.agent('third').value('second', { prompt: 'parent' });
      return ctx.workflow('child', child, null);
    },
  });
  const record = await runWorkflow(parent, await setup());
  expect(record.output).toBe('2');
  expect(discovered).toEqual([1, 2]);
  expect(record.harnesses?.['third']?.version).toBe('2');
  expect(record.steps['first']?.attemptHistory?.[0]?.diagnostics).toMatchObject({
    binary: 'third',
    cliVersion: '1',
  });
  expect(record.steps['child/answer']?.attemptHistory?.[0]?.diagnostics).toMatchObject({
    binary: 'third',
    cliVersion: '2',
  });
  expect(record.harnessWarnings?.join(' ')).toContain('third@1 to third@2');
});

it('forwards per-cwd project instruction detection from a registered adapter', async () => {
  const calls: { request: AgentRequest; signal: AbortSignal; invocation?: HarnessInvocation }[] =
    [];
  const invocations: AbortSignal[] = [];
  const registration = defineHarness({
    ...third,
    createAdapter: () => ({
      projectInstructions: async (request, signal, invocation) => {
        calls.push({ request, signal, ...(invocation ? { invocation } : {}) });
        return {
          sources: [
            {
              scope: 'project',
              kind: 'agents',
              path: `${request.cwd}/AGENTS.md`,
              sha256: 'c'.repeat(64),
            },
          ],
          warnings: ['third: one file was unreadable'],
        };
      },
      invoke: async (_request, signal) => {
        invocations.push(signal);
        return response('done');
      },
    }),
  });
  const definition = defineWorkflow({
    ...base,
    harnesses: [registration],
    async run(ctx) {
      await ctx.agent('third').value('first', { prompt: 'one' });
      return ctx.agent('third').value('second', { prompt: 'two' });
    },
  });
  const options = await setup();
  const record = await runWorkflow(definition, { ...options, cwd: options.stateDir });
  expect(record.output).toBe('done');
  expect(calls).toHaveLength(1);
  expect(calls[0]?.request).toMatchObject({ harness: 'third', revision: 1, stepId: 'first' });
  // The run's shared discovery signal, also passed as the invocation's signal.
  expect(calls[0]?.signal).toBe(calls[0]?.invocation?.signal);
  expect(calls[0]?.signal).not.toBe(invocations[0]);
  const saved = await readRun(options);
  expect(saved.projectInstructions).toEqual([
    {
      harness: 'third',
      cwd: saved.cwd,
      sources: [
        {
          scope: 'project',
          kind: 'agents',
          path: `${saved.cwd}/AGENTS.md`,
          sha256: 'c'.repeat(64),
        },
      ],
    },
  ]);
  expect(saved.harnessWarnings).toEqual(['third: one file was unreadable']);
});

it('keeps object-level option refinements when adding runtime fields', async () => {
  const ranged = defineHarness({
    ...third,
    name: 'ranged',
    options: z
      .object({ prompt: z.string(), min: z.number(), max: z.number().optional() })
      .refine((value) => value.max === undefined || value.min <= value.max, {
        error: 'min must not exceed max',
      }),
    policy: [],
  });
  expect(ranged.options.safeParse({ prompt: 'x', min: 2, max: 1 }).success).toBe(false);
  expect(ranged.options.safeParse({ prompt: 'x', min: 1, max: 2, cwd: '.' }).success).toBe(true);
  let calls = 0;
  const adapter = {
    invoke: async () => {
      calls++;
      return response('ranged');
    },
  };
  const call = (options: { min: number; max?: number }) =>
    defineWorkflow({
      ...base,
      harnesses: [ranged],
      defaults: { harnesses: { ranged: { max: 2 } } },
      async run(ctx) {
        return ctx.agent('ranged').value('answer', { prompt: 'x', ...options });
      },
    });
  // Directly supplied options, then a default that only conflicts once merged.
  for (const options of [{ min: 3, max: 2 }, { min: 3 }]) {
    const rejected = await setup();
    await expect(
      runWorkflow(call(options), { ...rejected, adapters: { ranged: adapter } }),
    ).rejects.toThrow('min must not exceed max');
    expect((await readRun(rejected)).steps).toEqual({});
  }
  expect(calls).toBe(0);
  expect(
    (
      await runWorkflow(call({ min: 1 }), {
        ...(await setup()),
        adapters: { ranged: adapter },
      })
    ).output,
  ).toBe('ranged');
  expect(calls).toBe(1);
});

it('names the workflow, the harness and the option that JSON Schema cannot describe (#887)', () => {
  const trimmed = z.string().transform((value) => value.trim());
  const definition = (tag: z.ZodType<string>) => {
    const vault = defineHarness({
      name: 'vault',
      revision: 1,
      options: z.object({ prompt: z.string(), mode: z.string().optional(), tag: tag.optional() }),
      capabilities: { structuredOutput: 'native' },
    });
    return defineWorkflow({
      name: 'tagged',
      version: '1',
      input: z.null(),
      output: z.null(),
      harnesses: [vault],
      run: () => Promise.resolve(null),
    });
  };
  const message =
    'Workflow tagged harness vault: JSON Schema cannot describe tag (Transforms cannot be represented in JSON Schema). End such an option in .pipe(<output schema>), for example z.string().transform(fn).pipe(z.string()).';
  expect(() => describeWorkflow(definition(trimmed))).toThrow(message);
  // A child's registration names the child.
  const parent = defineWorkflow({
    name: 'parent',
    version: '1',
    input: z.null(),
    output: z.null(),
    children: [definition(trimmed)],
    run: () => Promise.resolve(null),
  });
  expect(() => describeWorkflow(parent)).toThrow(message);
  // The advice works, and the printed schema is the one of the option's output.
  const described = describeWorkflow(definition(trimmed.pipe(z.string())));
  expect(described.harnesses.find(({ name }) => name === 'vault')?.options).toMatchObject({
    properties: { tag: { type: 'string' } },
  });
});

it('names the workflow and the fields of an input or output that JSON Schema cannot describe', () => {
  const describeWith = (schemas: { input?: z.ZodType; output?: z.ZodType }) => () =>
    describeWorkflow(
      defineWorkflow({
        name: 'dates',
        version: '1',
        input: schemas.input ?? z.null(),
        output: schemas.output ?? z.null(),
        run: () => Promise.resolve(null),
      }),
    );
  expect(
    describeWith({ input: z.object({ from: z.date(), to: z.date(), name: z.string() }) }),
  ).toThrow('Workflow dates input: JSON Schema cannot describe from, to (Date cannot be');
  expect(describeWith({ output: z.array(z.date()) })).toThrow(
    'Workflow dates output: JSON Schema cannot describe it (Date cannot be',
  );
});

it('rejects a failing adapter factory as configuration instead of settling it', async () => {
  let factories = 0;
  const broken = defineHarness({
    ...third,
    createAdapter: () => {
      factories++;
      throw new Error('missing credentials');
    },
  });
  const definition = defineWorkflow({
    ...base,
    harnesses: [broken],
    async run(ctx) {
      const direct = await ctx.agent('third').value('direct', { prompt: 'x', onError: 'return' });
      return direct.ok ? direct.value : 'settled';
    },
  });
  const options = await setup();
  await expect(runWorkflow(definition, options)).rejects.toThrow(
    'Harness third adapter factory failed: missing credentials',
  );
  expect(factories).toBe(1);
  const failed = await readRun(options);
  expect(failed.steps['direct']).toMatchObject({ status: 'failed' });
  expect(failed.steps['direct']?.settledError).toBeUndefined();
  expect(failed.steps['direct']?.attemptHistory?.at(-1)?.errorKind).toBe('configuration');
  expect(failed.rootCause).toMatchObject({ stepId: 'direct', errorKind: 'configuration' });

  const mapped = defineWorkflow({
    ...base,
    harnesses: [broken],
    async run(ctx) {
      const items = await ctx.map('items', [0], { concurrency: 1, onError: 'return' }, () =>
        ctx.agent('third').value('ask', { prompt: 'x' }),
      );
      return JSON.stringify(items.map((item) => item.ok));
    },
  });
  const mapOptions = await setup();
  await expect(runWorkflow(mapped, mapOptions)).rejects.toThrow('adapter factory failed');
  expect((await readRun(mapOptions)).maps?.['items']?.items[0]?.status).toBe('running');

  // Correcting the configuration on resume runs the unfinished step live.
  const resumed = await runWorkflow(definition, {
    ...options,
    resume: true,
    allowHarnessChange: true,
    adapters: { third: { invoke: async () => response('fixed') } },
  });
  expect(resumed.output).toBe('fixed');
});

it('preflights unreached declared children on resume and fork before new root effects', async () => {
  let gates = 0;
  let fail = true;
  const child = workflow();
  const parent = defineWorkflow({
    ...base,
    name: 'parent',
    children: [child],
    async run(ctx) {
      await ctx.step('gate', {
        input: null,
        schema: z.null(),
        run: () => {
          gates++;
          if (fail) throw new Error('not yet');
          return null;
        },
      });
      return ctx.workflow('child', child, null);
    },
  });
  const options = await setup();
  const adapters = { third: { invoke: async () => response('child') } };
  await expect(runWorkflow(parent, { ...options, adapters })).rejects.toThrow('not yet');
  expect(gates).toBe(1);
  fail = false;
  await expect(
    runWorkflow(parent, { ...options, resume: true, allowHarnessChange: true }),
  ).rejects.toThrow('No harness adapter configured for third');
  await expect(
    runWorkflow(parent, {
      ...options,
      runId: 'forked',
      forkFrom: { runId: options.runId },
      allowHarnessChange: true,
    }),
  ).rejects.toThrow('No harness adapter configured for third');
  expect(gates).toBe(1);
  expect((await readRun(options)).children ?? {}).toEqual({});
});

it('replays a recorded declared child without an adapter on resume and fork', async () => {
  let fail = true;
  const child = workflow();
  const parent = defineWorkflow({
    ...base,
    name: 'parent',
    children: [child],
    async run(ctx) {
      const answer = await ctx.workflow('child', child, null);
      await ctx.step('gate', {
        input: null,
        schema: z.null(),
        run: () => {
          if (fail) throw new Error('not yet');
          return null;
        },
      });
      return answer;
    },
  });
  const options = await setup();
  let calls = 0;
  const adapters = {
    third: {
      invoke: async () => {
        calls++;
        return response('child');
      },
    },
  };
  await expect(runWorkflow(parent, { ...options, adapters })).rejects.toThrow('not yet');
  expect(calls).toBe(1);
  fail = false;
  const forked = await runWorkflow(parent, {
    ...options,
    runId: 'forked',
    forkFrom: { runId: options.runId },
    allowHarnessChange: true,
  });
  expect(forked.output).toBe('child');
  const resumed = await runWorkflow(parent, { ...options, resume: true, allowHarnessChange: true });
  expect(resumed.output).toBe('child');
  expect(calls).toBe(1);
});

it('preflights a declared child recorded only under another parent before new root effects', async () => {
  let gates = 0;
  let fail = true;
  const child = workflow();
  const via = (name: string) =>
    defineWorkflow({
      ...base,
      name,
      children: [child],
      async run(ctx) {
        return ctx.workflow('child', child, null);
      },
    });
  const first = via('first');
  const second = via('second');
  const parent = defineWorkflow({
    ...base,
    name: 'parent',
    children: [first, second],
    async run(ctx) {
      const answer = await ctx.workflow('first', first, null);
      await ctx.step('gate', {
        input: null,
        schema: z.null(),
        run: () => {
          gates++;
          if (fail) throw new Error('not yet');
          return null;
        },
      });
      return answer + (await ctx.workflow('second', second, null));
    },
  });
  const options = await setup();
  const adapters = { third: { invoke: async () => response('child') } };
  await expect(runWorkflow(parent, { ...options, adapters })).rejects.toThrow('not yet');
  expect(gates).toBe(1);
  expect(Object.values((await readRun(options)).children ?? {})).toHaveLength(2);
  fail = false;
  await expect(
    runWorkflow(parent, { ...options, resume: true, allowHarnessChange: true }),
  ).rejects.toThrow('No harness adapter configured for third');
  await expect(
    runWorkflow(parent, {
      ...options,
      runId: 'forked',
      forkFrom: { runId: options.runId },
      allowHarnessChange: true,
    }),
  ).rejects.toThrow('No harness adapter configured for third');
  expect(gates).toBe(1);
  const resumed = await runWorkflow(parent, { ...options, resume: true, adapters });
  expect(resumed.output).toBe('childchild');
  expect(gates).toBe(2);
});

it('does not let a dynamic child with the same identity stand in for a declared child', async () => {
  let gates = 0;
  let fail = true;
  const child = workflow();
  const dynamic = defineWorkflow({
    ...base,
    async run() {
      return 'dynamic';
    },
  });
  const parent = defineWorkflow({
    ...base,
    name: 'parent',
    children: [child],
    async run(ctx) {
      const first = await ctx.workflow('dynamic', dynamic, null);
      await ctx.step('gate', {
        input: null,
        schema: z.null(),
        run: () => {
          gates++;
          if (fail) throw new Error('not yet');
          return null;
        },
      });
      return first + (await ctx.workflow('child', child, null));
    },
  });
  const options = await setup();
  const adapters = { third: { invoke: async () => response('child') } };
  await expect(runWorkflow(parent, { ...options, adapters })).rejects.toThrow('not yet');
  expect(Object.values((await readRun(options)).children ?? {})).toMatchObject([
    { declared: false, workflow: { name: 'registry', version: '1' } },
  ]);
  fail = false;
  await expect(
    runWorkflow(parent, { ...options, resume: true, allowHarnessChange: true }),
  ).rejects.toThrow('No harness adapter configured for third');
  expect(gates).toBe(1);
});

function ocodeWorkflow(declared: Readonly<Record<string, z.ZodType>> = {}) {
  const ocode = defineHarness({
    name: 'ocode',
    revision: 1,
    options: z.object({ prompt: z.string(), timeoutMs: z.number().optional(), ...declared }),
    capabilities: { structuredOutput: 'none' },
    access: () => 'none',
    policy: ['timeoutMs'],
  });
  return defineWorkflow({
    ...base,
    harnesses: [ocode],
    async run(ctx) {
      // The implicit text profile sets maxTurns 10, maxBudgetUsd 0.5 and timeoutMs 300000.
      return (await ctx.agent('ocode').text('ask', { prompt: 'hello' })).output;
    },
  });
}

it.each([
  { declared: {}, recorded: {} },
  { declared: { maxTurns: z.number().optional() }, recorded: { maxTurns: 10 } },
])(
  'records and passes only the limits a custom harness declares ($recorded)',
  async ({ declared, recorded }) => {
    const seen: { request: AgentRequest; invocation: HarnessInvocation | undefined }[] = [];
    const options = await setup();
    const result = await runWorkflow(ocodeWorkflow(declared), {
      ...options,
      adapters: {
        ocode: {
          invoke: async (request, _signal, invocation) => {
            seen.push({ request, invocation });
            return response('done');
          },
        },
      },
    });
    expect(result.output).toBe('done');
    const attempt = result.steps['ask']?.attemptHistory?.[0];
    const pick = (values: object | undefined) =>
      Object.fromEntries(
        Object.entries(values ?? {}).filter(([key]) => ['maxTurns', 'maxBudgetUsd'].includes(key)),
      );
    expect(pick(attempt?.policy)).toEqual(recorded);
    expect(Object.keys(pick(attempt?.sources))).toEqual(Object.keys(recorded));
    expect(attempt?.policy).toHaveProperty('timeoutMs', 300_000);
    expect(seen).toHaveLength(1);
    expect(pick(seen[0]?.invocation?.policy)).toEqual(recorded);
    expect(pick(seen[0]?.request.options)).toEqual(recorded);
    expect(seen[0]?.request.options).toHaveProperty('timeoutMs', 300_000);
  },
);

it('does not warn in rehearsal about limits a custom harness never declares', async () => {
  const rehearsal = new RehearsalHarness({ kind: 'cli', config: {} });
  const result = await runWorkflow(ocodeWorkflow(), {
    ...(await setup()),
    harness: rehearsal,
    rehearsal: rehearsal.hooks,
  });
  expect(result.status).toBe('completed');
  const { warnings, calls } = rehearsal.report(result);
  expect(calls).toMatchObject([{ stepId: 'ask', harness: 'ocode' }]);
  expect(warnings.filter((warning) => /maxTurns|maxBudgetUsd/u.test(warning))).toEqual([]);
  expect(warnings).toContain('Step ask: default/role limits remain in use for timeoutMs.');
});
