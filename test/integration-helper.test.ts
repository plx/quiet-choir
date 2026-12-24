import { pinnedFork } from '../src/workflow/runtime/fork.js';
import type { ForkProvenance } from '../src/workflow/runtime/replay-model.js';
/* eslint-disable @typescript-eslint/require-await -- Deliberately immediate asynchronous fakes. */
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import {
  defineWorkflow,
  runWorkflow,
  readRun,
  summarizeUsage,
  z,
  type AgentUsage,
  type JsonValue,
  type WorkflowContext,
} from '../src/index.js';
import { agentIdentity } from '../src/workflow/runtime/identity.js';
import { digest } from '../src/workflow/runtime/json.js';
import { parseRunRecord } from '../src/workflow/runtime/record.js';

const directories: string[] = [];
async function setup() {
  const stateDir = await mkdtemp(join(tmpdir(), 'choir-helper-'));
  directories.push(stateDir);
  return { stateDir, runId: 'helper', input: null };
}
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});
const base = { name: 'helper', version: '1', input: z.null(), output: z.string() };
const usage = { inputTokens: 2, outputTokens: 1, costUsd: 0.2 };

/** A helper as an extension author writes one: one labelled step around an injected service. */
const tracker = (
  ctx: Pick<WorkflowContext, 'step'>,
  send: (
    title: string,
    context: { readonly signal: AbortSignal; readonly idempotencyKey: string },
  ) => Promise<{ output: JsonValue; usage: AgentUsage }>,
) => ({
  file: (id: string, title: string) =>
    ctx.step(id, {
      input: { title },
      schema: z.object({ issue: z.string() }),
      meta: { integration: 'tracker', op: 'file' },
      async run({ signal, idempotencyKey, reportUsage }) {
        const response = await send(title, { signal, idempotencyKey });
        reportUsage(response.usage);
        return z.object({ issue: z.string() }).parse(response.output);
      },
    }),
});

it('records one ordinary effect per helper call and retains separate usage on replay', async () => {
  const options = await setup();
  const keys: string[] = [];
  const definition = defineWorkflow({
    ...base,
    async run(ctx) {
      const { issue } = await tracker(ctx, async (_title, context) => {
        keys.push(context.idempotencyKey);
        expect(context.signal.aborted).toBe(false);
        return { output: { issue: 'QC-1' }, usage };
      }).file('ticket', 'Broken build');
      await ctx.codex.value('note', { prompt: issue });
      return issue;
    },
  });
  const runOptions = {
    ...options,
    maxRunAgentAttempts: 1,
    harness: { invoke: async () => ({ text: 'noted', sessionId: null }) },
  };
  const result = await runWorkflow(definition, runOptions);
  expect(Object.keys(result.steps)).toEqual(['ticket', 'note']);
  expect(result.steps['ticket']).toMatchObject({
    kind: 'step',
    meta: { integration: 'tracker', op: 'file' },
    attemptHistory: [{ integration: 'tracker', usage }],
  });
  expect(summarizeUsage(result)).toMatchObject({
    attempts: 1,
    integrationUsage: { attempts: 1, costUsd: 0.2 },
    byIntegration: { tracker: { attempts: 1, costUsd: 0.2 } },
  });
  await runWorkflow(definition, { ...runOptions, resume: true, acceptCodeChange: true });
  expect(keys).toEqual(['helper/ticket']);
});

it('retains helper usage on local validation failure and includes cost when gating new agents', async () => {
  const options = await setup();
  const bad = defineWorkflow({
    ...base,
    async run(ctx) {
      await tracker(ctx, async () => ({ output: { issue: 7 }, usage })).file('bad', 'x');
      return 'unreachable';
    },
  });
  await expect(runWorkflow(bad, options)).rejects.toThrow();
  expect(summarizeUsage(await readRun(options))).toMatchObject({
    attempts: 0,
    integrationUsage: { attempts: 1, outcomes: { failed: 1 }, costUsd: 0.2 },
  });
  const capped = defineWorkflow({
    ...base,
    async run(ctx) {
      await ctx.step('billed', {
        input: null,
        schema: z.null(),
        run({ reportUsage }) {
          reportUsage(usage);
          return null;
        },
      });
      return ctx.codex.value('agent', { prompt: 'x' });
    },
  });
  const cappedOptions = {
    ...(await setup()),
    maxRunCostUsd: 0.1,
    harness: {
      invoke: async () => {
        throw new Error('must not invoke');
      },
    },
  };
  await expect(runWorkflow(capped, cappedOptions)).rejects.toThrow('maxRunCostUsd');
  expect(summarizeUsage(await readRun(cappedOptions)).attempts).toBe(0);
});

it('excludes step labels from identity and rejects late usage reporters', async () => {
  const options = await setup();
  let label = 'first';
  let late: ((value: typeof usage) => void) | undefined;
  const definition = defineWorkflow({
    ...base,
    async run(ctx) {
      return ctx.step('local', {
        meta: { label },
        input: null,
        schema: z.string(),
        run({ reportUsage }) {
          late = reportUsage;
          return 'saved';
        },
      });
    },
  });
  const first = await runWorkflow(definition, options);
  expect(() => late?.(usage)).toThrow('active local callback');
  label = 'second';
  const next = await runWorkflow(definition, { ...options, resume: true, acceptCodeChange: true });
  expect(next.steps['local']?.fingerprint).toBe(first.steps['local']?.fingerprint);
});

it('pins built-in revision-one digests to predecessor e25f264 and normalizes its recorded names on read', async () => {
  // Generated by the actual predecessor identity function before the provider rename.
  expect(
    digest(
      agentIdentity(
        {
          harness: 'claude',
          revision: 1,
          cwd: '/repo',
          outputSchema: null,
          options: {
            prompt: 'golden',
            isolation: 'restricted',
            ...{ tools: [], allowedTools: [] },
          },
        },
        { type: 'string' },
      ),
    ),
  ).toBe('eba9c4cc41cf4e7947e5d6a17985c9dc8b9b73a7a8c1a19f9b71198e302fd7c4');
  expect(
    digest(
      agentIdentity(
        {
          harness: 'codex',
          revision: 1,
          cwd: '/repo',
          outputSchema: null,
          options: {
            prompt: 'golden',
            isolation: 'restricted',
            // Pinned before #341 with reasoningEffort: Codex effort keeps that identity slot.
            ...{ sandbox: 'read-only', effort: 'high' },
          },
        },
        { type: 'string' },
      ),
    ),
  ).toBe('54cb5c4986fa7137d459cde11de005fae90ab1854887030c95b8387d90ef3e5e');
  const result = await runWorkflow(
    defineWorkflow({
      ...base,
      async run(ctx) {
        return ctx.codex.value('old', { prompt: 'x' });
      },
    }),
    { ...(await setup()), harness: { invoke: async () => ({ text: 'saved', sessionId: null }) } },
  );
  const legacy = structuredClone(result);
  const step = legacy.steps['old'];
  if (!step) throw new Error('Missing step');
  step.kind = 'codex';
  delete step.harness;
  delete step.revision;
  for (const request of [
    step.request,
    ...(step.attemptHistory?.map((attempt) => attempt.request) ?? []),
  ]) {
    if (!request) continue;
    Object.assign(request, { provider: request.harness });
    Reflect.deleteProperty(request, 'harness');
    Reflect.deleteProperty(request, 'revision');
  }
  const bytes = JSON.stringify(legacy);
  const normalized = parseRunRecord(bytes, 'helper');
  expect(normalized.steps['old']).toMatchObject({
    kind: 'agent',
    harness: 'codex',
    revision: 1,
    fingerprint: result.steps['old']?.fingerprint,
    request: { harness: 'codex' },
  });
  expect(JSON.stringify(legacy)).toBe(bytes);
  const oldSource = { ...legacy, id: 'old-source', formatVersion: 6 };
  const oldState = await setup();
  const path = join(oldState.stateDir, 'old-source.json');
  const saved = JSON.stringify(oldSource);
  await writeFile(path, saved);
  const pin: ForkProvenance = {
    runId: 'old-source',
    stateDir: oldState.stateDir,
    sourceDigest: digest(oldSource),
    fingerprint: oldSource.workflow.fingerprint,
    reuse: 'prefix',
    invalidate: [],
    differences: [],
    at: oldSource.createdAt,
    cursor: 0,
    reuseClosed: false,
  };
  expect((await pinnedFork(pin))?.steps['old']?.kind).toBe('agent');
  expect(pin.reuseClosed).toBe(false);
  expect(await readFile(path, 'utf8')).toBe(saved);
  await writeFile(path, JSON.stringify({ ...oldSource, error: 'changed source' }));
  expect(await pinnedFork(pin)).toBeUndefined();
  expect(pin.reuseClosed).toBe(true);
});
