import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import childProcess from 'node:child_process';
import { existsSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CliHarness,
  FixtureHarness,
  HarnessError,
  parseHarnessFixtures,
  synthesizeOutput,
  ConfigurationError,
  defineWorkflow,
  readRun,
  runWorkflow,
  WorkflowRunError,
  writeAnswer,
  z,
  type Harness,
  type HarnessRequest,
  type BuiltinHarnessRequestInput as HarnessRequestInput,
  type WorkflowContext,
  type CodexOptions,
  type PromptText,
  NodeProcessRunner,
  type ProcessRunner,
  type RunOptions,
  type RunRecord,
} from '../src/index.js';
import { ThresholdLogger } from '../src/application/execution.js';
import { WorkflowExecutor } from '../src/workflow/loader/executor.js';
import { analyzeTypecheckEntrypoint } from '../src/workflow/typecheck/plan.js';
import { TypecheckProgramCache } from '../src/workflow/typecheck/program-cache.js';
import { RehearsalHarness, rehearsalState } from '../src/workflow/loader/rehearsal.js';
import { writeCancelRequest } from '../src/workflow/runtime/cancel-request.js';
import { helperRefinements } from '../src/workflow/runtime/helper-refinements.js';
import { schemaJson } from '../src/workflow/runtime/schema.js';
import { fixturesFromRun } from '../src/workflow/loader/fixtures.js';
import {
  readHarnessSelection,
  type HarnessSelection,
} from '../src/workflow/loader/harness-selection.js';
import { materializeInvocation } from '../src/harnesses/invocation.js';
import { testInvocation } from './harness-invocation.js';

// One program cache for the file, so each compile of the engine source after the first reuses its
// parse and checks (see CONTRIBUTING.md, "Test timeouts and storage sync").
const typecheckCache = new TypecheckProgramCache();

const roots: string[] = [];
async function setup() {
  const stateDir = await realpath(await mkdtemp(join(tmpdir(), 'choir-rehearsal-')));
  roots.push(stateDir);
  return { stateDir, runId: 'rehearsal', input: null };
}
afterEach(async () => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
/** Every file under a state directory, by relative path, with its text. */
async function stateFiles(stateDir: string): Promise<Record<string, string>> {
  const files = (await readdir(stateDir, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .sort();
  return Object.fromEntries(
    await Promise.all(
      files.map(async (path): Promise<[string, string]> => [
        relative(stateDir, path),
        await readFile(path, 'utf8'),
      ]),
    ),
  );
}
function workflow(run: (ctx: WorkflowContext) => Promise<string>) {
  return defineWorkflow({
    name: 'rehearsal',
    version: '1',
    input: z.null(),
    output: z.string(),
    run,
  });
}
function request(stepId = 'one', provider: 'claude' | 'codex' = 'claude'): HarnessRequest {
  return {
    harness: provider,
    revision: 1,
    runId: 'fixture',
    stepId,
    attempt: 1,
    idempotencyKey: `fixture/${stepId}`,
    cwd: process.cwd(),
    options: { prompt: 'prompt' },
    outputSchema: null,
    call: { runId: 'fixture', stepId, attempt: 1, idempotencyKey: `fixture/${stepId}` },
  };
}
const response = {
  text: 'ok',
  sessionId: null,
  usage: { inputTokens: null, outputTokens: null, costUsd: null },
};
const json = (schema: z.ZodType) =>
  JSON.parse(JSON.stringify(z.toJSONSchema(schema, { target: 'draft-7' }))) as Parameters<
    typeof synthesizeOutput
  >[0];

describe('durable harness call identity', () => {
  it('attaches full identity to metadata and live attempts, keeping keys stable on resume', async () => {
    const options = await setup();
    const requests: HarnessRequest[] = [];
    const harness: Harness = {
      metadata: vi.fn((input: HarnessRequest) => {
        requests.push(input);
        return Promise.resolve({ binary: 'fake', version: '1' });
      }),
      invoke: vi.fn((input: HarnessRequest) => {
        requests.push(input);
        return input.call.attempt === 1
          ? Promise.reject(new Error('retry later'))
          : Promise.resolve(response);
      }),
    };
    const definition = workflow(
      async (ctx) =>
        (await ctx.within('scope').codex.text('call', { prompt: 'same prompt' })).output,
    );
    await expect(runWorkflow(definition, { ...options, harness })).rejects.toThrow('retry later');
    const before = await readRun(options);
    const after = await runWorkflow(definition, { ...options, harness, resume: true });
    expect(requests.map((entry) => entry.call)).toEqual(
      [1, 1, 2, 2].map((attempt) => ({
        runId: 'rehearsal',
        stepId: 'scope/call',
        attempt,
        idempotencyKey: 'rehearsal/scope/call',
      })),
    );
    expect(after.steps['scope/call']?.fingerprint).toBe(before.steps['scope/call']?.fingerprint);
    expect(after.steps['scope/call']?.identity).not.toHaveProperty('call');
  });

  it.each([false, true])(
    'refuses unpinned isolation in a captured pre-metadata format-6 checkpoint (value=%s)',
    async (direct) => {
      const options = {
        ...(await setup()),
        runId: 'legacy',
        cwd: '/',
        fingerprint: 'rehearsal-compatibility',
        resume: true,
      };
      await writeFile(
        join(options.stateDir, 'legacy.json'),
        await readFile(
          new URL('./fixtures/harness/pre-rehearsal-checkpoint.json', import.meta.url),
        ),
      );
      const invoke = vi.fn((input: HarnessRequest) => {
        expect(input.call).toEqual({
          runId: 'legacy',
          stepId: 'second',
          attempt: 2,
          idempotencyKey: 'legacy/second',
        });
        return Promise.resolve(response);
      });
      const definition = defineWorkflow({
        name: 'pre-rehearsal',
        version: '1',
        input: z.null(),
        output: z.string(),
        async run(ctx) {
          const first = direct
            ? await ctx.claude.value('first', { prompt: 'first' })
            : (await ctx.claude.text('first', { prompt: 'first' })).output;
          const second = direct
            ? await ctx.codex.value('second', { prompt: 'second' })
            : (await ctx.codex.text('second', { prompt: 'second' })).output;
          return first + second;
        },
      });
      const before = await readRun(options);
      await expect(runWorkflow(definition, { ...options, harness: { invoke } })).rejects.toThrow(
        'option.isolation changed',
      );
      expect(invoke).not.toHaveBeenCalled();
      const after = await readRun(options);
      expect(after.steps['first']?.fingerprint).toBe(before.steps['first']?.fingerprint);
      expect(after.steps['second']?.fingerprint).toBe(before.steps['second']?.fingerprint);
    },
  );
});

describe('fixture routing and export', () => {
  it('uses ordered glob/provider/attempt routing and keeps normal validation', async () => {
    const harness = new FixtureHarness({
      version: 1,
      calls: [
        { step: 'review/*', harness: 'codex', attempt: 1, error: 'simulated' },
        { step: 'review/**', harness: 'codex', output: { answer: 2 }, usage: { costUsd: 0.01 } },
        { step: '**', text: 'fallback' },
      ],
    });
    await expect(harness.invoke(request('review/a', 'codex'), testInvocation())).rejects.toThrow(
      'Step review/a: simulated',
    );
    const second = {
      ...request('review/a', 'codex'),
      call: { ...request().call, stepId: 'review/a', attempt: 2 },
    };
    await expect(harness.invoke(second, testInvocation())).resolves.toMatchObject({
      text: '{"answer":2}',
      usage: { costUsd: 0.01 },
    });
    await expect(
      harness.invoke(request('review/a/b', 'codex'), testInvocation()),
    ).resolves.toMatchObject({ text: '{"answer":2}' });
    await expect(
      harness.invoke(request('review/a', 'claude'), testInvocation()),
    ).resolves.toMatchObject({ text: 'fallback' });
    const options = await setup();
    await expect(
      runWorkflow(
        workflow(
          async (ctx) =>
            (
              await ctx.codex.object('review/a/b', {
                prompt: 'x',
                schema: z.object({ answer: z.string() }),
              })
            ).output.answer,
        ),
        { ...options, harness },
      ),
    ).rejects.toMatchObject({ stepId: 'review/a/b' });
    expect((await readRun(options)).steps['review/a/b']?.status).toBe('failed');
  });
  it('names unmatched calls, rejects ambiguous rules, honors null outputs, and cancels without matching', async () => {
    expect(() =>
      parseHarnessFixtures({ version: 1, calls: [{ step: 'x', output: {}, text: 'oops' }] }),
    ).toThrow('Exactly one');
    expect(() =>
      parseHarnessFixtures({ version: 1, calls: [{ step: 'x[', output: {} }] }),
    ).toThrow();
    expect(() =>
      parseHarnessFixtures({ version: 1, calls: [{ step: 'x', output: undefined }] }),
    ).toThrow('Exactly one');
    const harness = new FixtureHarness({ version: 1, calls: [{ step: 'nil', output: null }] });
    await expect(harness.invoke(request('unknown'), testInvocation())).rejects.toThrow(
      'step unknown (claude, attempt 1)',
    );
    await expect(harness.invoke(request('nil'), testInvocation())).resolves.toMatchObject({
      text: 'null',
    });
    expect(() =>
      harness.invoke(request('unknown'), testInvocation(AbortSignal.abort(new Error('stop')))),
    ).toThrow('stop');
  });
  it('exports all successful agent outputs, preserving text and structured strings on replay', async () => {
    const options = await setup();
    const definition = workflow(async (ctx) => {
      const text = await ctx.claude.text('text', { prompt: 'x' });
      const value = await ctx.codex.object('value', { prompt: 'x', schema: z.string() });
      await ctx.step('local', { input: null, schema: z.number(), run: () => 3 });
      return text.output + value.output;
    });
    const harness = new FixtureHarness({
      version: 1,
      calls: [
        { step: 'text', text: 'plain' },
        { step: 'value', output: 'structured' },
      ],
    });
    const first = await runWorkflow(definition, { ...options, harness });
    const fixtures = fixturesFromRun(first);
    expect(fixtures.calls.map((entry) => entry.step)).toEqual(['text', 'value']);
    const second = await runWorkflow(definition, {
      ...options,
      runId: 'export',
      harness: new FixtureHarness(fixtures),
    });
    expect(second.output).toBe('plainstructured');
    expect(() => fixturesFromRun({ ...first, status: 'failed' })).toThrow('completed run');
  });
  it('exports settled agent failures as error rules in execution order and replays them as settled failures', async () => {
    const options = await setup();
    const definition = workflow(async (ctx) => {
      const first = await ctx.claude.text('first', { prompt: 'x' });
      const broken = await ctx.codex.text('broken', { prompt: 'x', onError: 'return' });
      const last = await ctx.claude.text('last', { prompt: 'x' });
      return `${first.output}|${broken.ok ? broken.value.output : broken.error.message}|${last.output}`;
    });
    const source = await runWorkflow(definition, {
      ...options,
      harness: new FixtureHarness({
        version: 1,
        calls: [
          { step: 'first', text: 'one' },
          { step: 'broken', error: 'boom' },
          { step: 'last', text: 'three' },
        ],
      }),
    });
    expect(source.status).toBe('completed');
    expect(source.steps['broken']?.status).toBe('settled-failed');
    const fixtures = fixturesFromRun(source);
    expect(fixtures.calls).toEqual([
      expect.objectContaining({ step: 'first', harness: 'claude', output: 'one' }),
      { step: 'broken', harness: 'codex', error: 'boom' },
      expect.objectContaining({ step: 'last', harness: 'claude', output: 'three' }),
    ]);
    const replay = await runWorkflow(definition, {
      ...options,
      runId: 'replay',
      harness: new FixtureHarness(fixtures),
    });
    expect(replay.status).toBe('completed');
    expect(replay.steps['broken']?.status).toBe('settled-failed');
    expect(replay.steps['broken']?.settledError?.message).toBe(
      source.steps['broken']?.settledError?.message,
    );
    expect(replay.output).toBe(source.output);
    expect(fixturesFromRun(replay)).toEqual(fixtures);
  });
  it('exports an absorbed missing adapter without its kind, which no replay could have (#514)', async () => {
    const options = await setup();
    const definition = workflow((ctx) =>
      ctx.claude.text('ask', { prompt: 'x' }).then(
        (result) => result.output,
        (error: unknown) => (error instanceof ConfigurationError ? 'fatal' : 'ordinary'),
      ),
    );
    const source = await runWorkflow(definition, options);
    expect(source.output).toBe('fatal');
    expect(source.steps['ask']?.attemptHistory?.[0]?.errorKind).toBe('configuration');
    const fixtures = fixturesFromRun(source);
    expect(fixtures.calls).toEqual([
      { step: 'ask', harness: 'claude', error: source.steps['ask']?.error },
    ]);
    const replay = await runWorkflow(definition, {
      ...options,
      runId: 'replay',
      harness: new FixtureHarness(fixtures),
    });
    expect(fixturesFromRun(replay)).toEqual(fixtures);
  });
  it('exports an unprefixed settled message verbatim and never an empty error', async () => {
    const options = await setup();
    const definition = workflow(async (ctx) => {
      const broken = await ctx.claude.text('broken', { prompt: 'x', onError: 'return' });
      return broken.ok ? broken.value.output : broken.error.message;
    });
    const source = await runWorkflow(definition, {
      ...options,
      harness: new FixtureHarness({ version: 1, calls: [{ step: 'broken', error: 'boom' }] }),
    });
    const settled = source.steps['broken'];
    if (settled?.settledError === undefined) throw new Error('expected a settled failure');
    const withMessage = (message: string | undefined, kind = settled.settledError?.kind) =>
      fixturesFromRun({
        ...source,
        steps: {
          broken: {
            ...settled,
            settledError:
              message === undefined ? undefined : { ...settled.settledError, kind, message },
          },
        },
      } as typeof source);
    expect(withMessage('rate limited').calls).toEqual([
      { step: 'broken', harness: 'claude', error: 'rate limited' },
    ]);
    expect(withMessage('Step other: x').calls[0]).toMatchObject({ error: 'Step other: x' });
    expect(withMessage('', 'schema').calls[0]).toMatchObject({ error: 'Settled schema failure' });
    expect(withMessage('Step broken: ', 'schema').calls[0]).toMatchObject({
      error: 'Settled schema failure',
    });
    expect(withMessage(undefined).calls[0]).toMatchObject({ error: 'Settled unknown failure' });
    // Only a real category is exported: a recorded `unknown` and a missing error stay kindless.
    expect(withMessage('boom', 'unknown').calls[0]).not.toHaveProperty('kind');
    expect(withMessage(undefined).calls[0]).not.toHaveProperty('kind');
    expect(withMessage('boom', 'schema').calls).toEqual([
      { step: 'broken', harness: 'claude', error: 'boom', kind: 'schema' },
    ]);
    expect(withMessage('', 'schema').calls[0]).toEqual({
      step: 'broken',
      harness: 'claude',
      error: 'Settled schema failure',
      kind: 'schema',
    });
    expect(() => parseHarnessFixtures(withMessage(''))).not.toThrow();
  });
  it('exports an agent failure absorbed by a body try/catch and replays it without an unmatched step', async () => {
    const options = await setup();
    const definition = workflow(async (ctx) => {
      const first = await ctx.claude.text('first', { prompt: 'x' });
      let caught = '';
      try {
        await ctx.codex.text('broken', { prompt: 'x' });
      } catch (error) {
        caught = error instanceof Error ? error.message : String(error);
      }
      const last = await ctx.claude.text('last', { prompt: 'x' });
      return `${first.output}|${caught}|${last.output}`;
    });
    const source = await runWorkflow(definition, {
      ...options,
      harness: new FixtureHarness({
        version: 1,
        calls: [
          { step: 'first', text: 'one' },
          { step: 'broken', error: 'boom' },
          { step: 'last', text: 'three' },
        ],
      }),
    });
    expect(source.status).toBe('completed');
    expect(source.steps['broken']?.status).toBe('failed');
    expect(source.output).toContain('boom');
    const fixtures = fixturesFromRun(source);
    expect(fixtures.calls).toEqual([
      expect.objectContaining({ step: 'first', harness: 'claude', output: 'one' }),
      { step: 'broken', harness: 'codex', error: 'boom' },
      expect.objectContaining({ step: 'last', harness: 'claude', output: 'three' }),
    ]);
    const replay = await runWorkflow(definition, {
      ...options,
      runId: 'replay',
      harness: new FixtureHarness(fixtures),
    });
    expect(replay.status).toBe('completed');
    expect(replay.steps['broken']?.status).toBe('failed');
    expect(replay.steps['broken']?.error).toBe(source.steps['broken']?.error);
    expect(replay.output).toBe(source.output);
    expect(replay.output).not.toContain('No fixture matches step');
    expect(fixturesFromRun(replay)).toEqual(fixtures);
  });
  it('exports an agent failure inside a settled map item and replays it as the same settled item', async () => {
    const options = await setup();
    const definition = workflow(async (ctx) => {
      const settled = await ctx.map(
        'items',
        [0, 1],
        { concurrency: 1, onError: 'return' },
        async (item) => (await ctx.claude.text('ask', { prompt: `p${String(item)}` })).output,
      );
      return settled.map((entry) => (entry.ok ? entry.value : entry.error.message)).join('|');
    });
    const source = await runWorkflow(definition, {
      ...options,
      harness: new FixtureHarness({
        version: 1,
        calls: [
          { step: 'items/0/ask', error: 'boom' },
          { step: 'items/1/ask', text: 'fine' },
        ],
      }),
    });
    expect(source.status).toBe('completed');
    expect(source.steps['items/0/ask']?.status).toBe('failed');
    expect(source.steps['items/1/ask']?.status).toBe('completed');
    const fixtures = fixturesFromRun(source);
    expect(fixtures.calls).toEqual([
      { step: 'items/0/ask', harness: 'claude', error: 'boom' },
      expect.objectContaining({ step: 'items/1/ask', harness: 'claude', output: 'fine' }),
    ]);
    const replay = await runWorkflow(definition, {
      ...options,
      runId: 'replay',
      harness: new FixtureHarness(fixtures),
    });
    expect(replay.status).toBe('completed');
    expect(replay.steps['items/0/ask']?.status).toBe('failed');
    expect(replay.steps['items/0/ask']?.error).toBe(source.steps['items/0/ask']?.error);
    expect(replay.output).toBe(source.output);
    expect(replay.output).not.toContain('No fixture matches step');
    expect(fixturesFromRun(replay)).toEqual(fixtures);
  });
  it('exports an unprefixed failed-step message verbatim and never an empty error', async () => {
    const options = await setup();
    const definition = workflow(async (ctx) => {
      try {
        await ctx.claude.text('broken', { prompt: 'x' });
      } catch {
        // The failure is absorbed so the run completes with a failed step.
      }
      return 'done';
    });
    const source = await runWorkflow(definition, {
      ...options,
      harness: new FixtureHarness({ version: 1, calls: [{ step: 'broken', error: 'boom' }] }),
    });
    const failed = source.steps['broken'];
    if (failed?.status !== 'failed') throw new Error('expected a failed step');
    const kind = failed.attemptHistory?.at(-1)?.errorKind ?? 'unknown';
    const withError = (error: string | null, attempts = true) =>
      fixturesFromRun({
        ...source,
        steps: {
          broken: {
            ...failed,
            error,
            ...(attempts ? {} : { attemptHistory: undefined }),
          },
        },
      } as typeof source);
    expect(withError('rate limited').calls).toEqual([
      { step: 'broken', harness: 'claude', error: 'rate limited' },
    ]);
    expect(withError('Step other: x').calls[0]).toMatchObject({ error: 'Step other: x' });
    expect(withError('Step broken: boom').calls[0]).toMatchObject({ error: 'boom' });
    expect(withError('').calls[0]).toMatchObject({ error: `Failed ${kind} failure` });
    expect(withError('Step broken: ').calls[0]).toMatchObject({ error: `Failed ${kind} failure` });
    expect(withError(null).calls[0]).toMatchObject({ error: `Failed ${kind} failure` });
    expect(withError(null, false).calls[0]).toMatchObject({ error: 'Failed unknown failure' });
    expect(() => parseHarnessFixtures(withError(''))).not.toThrow();
    expect(() => parseHarnessFixtures(withError(null, false))).not.toThrow();
    // The kind comes from the last attempt: a real category is exported, `unknown`, `cancelled`
    // (fatal on replay) and a missing attempt or kind are not.
    const lastKind = (errorKind: string | undefined) => {
      const attempt = { ...failed.attemptHistory?.at(-1), errorKind };
      return fixturesFromRun({
        ...source,
        steps: { broken: { ...failed, error: 'boom', attemptHistory: [attempt] } },
      } as typeof source).calls[0];
    };
    expect(lastKind('rate-limit')).toEqual({
      step: 'broken',
      harness: 'claude',
      error: 'boom',
      kind: 'rate-limit',
    });
    for (const unexported of ['unknown', 'cancelled', undefined])
      expect(lastKind(unexported)).toEqual({ step: 'broken', harness: 'claude', error: 'boom' });
    expect(withError('boom', false).calls[0]).not.toHaveProperty('kind');
  });
  it('exports a settled failure kind and replays the same kind-based branch', async () => {
    const options = await setup();
    const definition = workflow(async (ctx) => {
      const broken = await ctx.codex.text('broken', {
        prompt: 'x',
        onError: 'return',
        retry: { maxAttempts: 1 },
      });
      if (broken.ok) return broken.value.output;
      return broken.error.kind === 'timeout' ? 'wait' : 'give-up';
    });
    const source = await runWorkflow(definition, {
      ...options,
      harness: new FixtureHarness({
        version: 1,
        calls: [{ step: 'broken', error: 'slow', kind: 'timeout' }],
      }),
    });
    expect(source.status).toBe('completed');
    expect(source.output).toBe('wait');
    expect(source.steps['broken']?.settledError?.kind).toBe('timeout');
    const fixtures = fixturesFromRun(source);
    expect(fixtures.calls).toEqual([
      { step: 'broken', harness: 'codex', error: 'slow', kind: 'timeout' },
    ]);
    const replay = await runWorkflow(definition, {
      ...options,
      runId: 'replay',
      harness: new FixtureHarness(fixtures),
    });
    expect(replay.steps['broken']?.settledError?.kind).toBe('timeout');
    expect(replay.output).toBe(source.output);
    expect(fixturesFromRun(replay)).toEqual(fixtures);
    // Without the exported kind the replay settles as `unknown` and takes the other branch.
    const stripped = {
      version: 1 as const,
      calls: [{ step: 'broken', harness: 'codex' as const, error: 'slow' }],
    };
    const kindless = await runWorkflow(definition, {
      ...options,
      runId: 'kindless',
      harness: new FixtureHarness(stripped),
    });
    expect(kindless.output).toBe('give-up');
  });
  it('exports an absorbed failure kind and replays the same kind-based branches', async () => {
    const options = await setup();
    const definition = workflow(async (ctx) => {
      const settled = await ctx.map(
        'items',
        [0, 1],
        { concurrency: 1, onError: 'return' },
        async (item) =>
          (await ctx.claude.text('ask', { prompt: `p${String(item)}`, retry: { maxAttempts: 1 } }))
            .output,
      );
      let caught = '';
      try {
        await ctx.codex.text('broken', { prompt: 'x', retry: { maxAttempts: 1 } });
      } catch (error) {
        caught = error instanceof HarnessError ? error.kind : 'other';
      }
      return `${settled.map((entry) => (entry.ok ? entry.value : entry.error.kind)).join('|')}|${caught}`;
    });
    const source = await runWorkflow(definition, {
      ...options,
      harness: new FixtureHarness({
        version: 1,
        calls: [
          { step: 'items/0/ask', error: 'limited', kind: 'rate-limit' },
          { step: 'items/1/ask', text: 'fine' },
          { step: 'broken', error: 'slow', kind: 'timeout' },
        ],
      }),
    });
    expect(source.status).toBe('completed');
    expect(source.output).toBe('rate-limit|fine|timeout');
    expect(source.steps['items/0/ask']?.status).toBe('failed');
    const fixtures = fixturesFromRun(source);
    expect(fixtures.calls).toEqual([
      { step: 'items/0/ask', harness: 'claude', error: 'limited', kind: 'rate-limit' },
      expect.objectContaining({ step: 'items/1/ask', output: 'fine' }),
      { step: 'broken', harness: 'codex', error: 'slow', kind: 'timeout' },
    ]);
    const replay = await runWorkflow(definition, {
      ...options,
      runId: 'replay',
      harness: new FixtureHarness(fixtures),
    });
    expect(replay.output).toBe(source.output);
    expect(fixturesFromRun(replay)).toEqual(fixtures);
  });
  it('validates inline and @file config, resolves relative executables, and defers module loading', async () => {
    const { stateDir } = await setup();
    const config = { claudeBinary: './fake/claude', maxOutputBytes: 33554432 };
    await writeFile(join(stateDir, 'config.json'), JSON.stringify(config));
    const a = await readHarnessSelection('cli', JSON.stringify(config), stateDir);
    expect(await readHarnessSelection('cli', '@config.json', stateDir)).toEqual(a);
    expect(a.config).toEqual({ ...config, claudeBinary: join(stateDir, 'fake/claude') });
    expect(
      (await readHarnessSelection('cli', '{"killGraceMs":42}', stateDir, 10)).config.killGraceMs,
    ).toBe(10);
    await writeFile(join(stateDir, 'fixture.json'), '{"version":1,"calls":[]}');
    expect((await readHarnessSelection('fixture:fixture.json', undefined, stateDir)).kind).toBe(
      'fixture',
    );
    await expect(readHarnessSelection('cli', '{"unknown":1}', stateDir)).rejects.toThrow();
    await expect(readHarnessSelection('cli', '{"killGraceMs":0}', stateDir)).rejects.toThrow();
    await expect(
      readHarnessSelection('module:./never-import.ts', undefined, stateDir),
    ).rejects.toThrow('defineWorkflow({ harnesses })');
    await expect(readHarnessSelection('fixture:', undefined, stateDir)).rejects.toThrow(
      '--harness',
    );
  });
});

describe('rehearsal configuration failures', () => {
  const answer = z.object({ answer: z.string() });
  const settling = workflow(async (ctx) => {
    const result = await ctx.claude.object('ask', {
      prompt: 'x',
      schema: answer,
      onError: 'return',
    });
    return result.ok ? result.value.output.answer : `settled: ${result.error.message}`;
  });

  it('rejects an unmatched fixture without settling it, so a corrected resume completes', async () => {
    const options = await setup();
    const missing = new FixtureHarness({ version: 1, calls: [] });
    await expect(runWorkflow(settling, { ...options, harness: missing })).rejects.toThrow(
      'No fixture matches step ask (claude, attempt 1).',
    );
    const step = (await readRun(options)).steps['ask'];
    expect(step?.status).toBe('failed');
    expect(step?.settledError).toBeUndefined();
    const fixed = new FixtureHarness({
      version: 1,
      calls: [{ step: 'ask', output: { answer: 'ok' } }],
    });
    const result = await runWorkflow(settling, { ...options, harness: fixed, resume: true });
    expect(result.output).toBe('ok');
    expect(result.steps['ask']?.status).toBe('completed');
  });

  it('rejects an unsatisfiable dry-run synthesis with its step and pointer instead of settling', async () => {
    const options = await setup();
    const harness = new RehearsalHarness({ kind: 'cli', config: {} });
    const definition = workflow(async (ctx) => {
      const result = await ctx.claude.object('code', {
        prompt: 'x',
        schema: z.object({ code: z.string().regex(/^[0-9]+$/u) }),
        onError: 'return',
      });
      return result.ok ? result.value.output.code : 'settled';
    });
    await expect(
      runWorkflow(definition, { ...options, harness, rehearsal: harness.hooks }),
    ).rejects.toThrow('Step code at JSON pointer "/code"');
    const step = (await readRun(options)).steps['code'];
    expect(step?.status).toBe('failed');
    expect(step?.settledError).toBeUndefined();
  });

  it('still settles a declared error fixture as an invocation failure', async () => {
    const options = await setup();
    const harness = new FixtureHarness({
      version: 1,
      calls: [{ step: 'ask', error: 'simulated' }],
    });
    const result = await runWorkflow(settling, { ...options, harness });
    expect(result.output).toContain('settled: ');
    expect(result.output).toContain('Step ask: simulated');
    expect(result.steps['ask']?.status).toBe('settled-failed');
  });
});

describe('typed fixture error kinds', () => {
  const retried = (on: readonly ('timeout' | 'rate-limit')[]) =>
    workflow(
      async (ctx) =>
        (await ctx.claude.text('x', { prompt: 'p', retry: { maxAttempts: 2, delayMs: 1, on } }))
          .output,
    );

  it('retries a timeout error rule under retry.on timeout and records its kind', async () => {
    const options = await setup();
    const harness = new FixtureHarness({
      version: 1,
      calls: [
        { step: 'x', attempt: 1, error: 'slow', kind: 'timeout' },
        { step: 'x', text: 'ok' },
      ],
    });
    const result = await runWorkflow(retried(['timeout']), { ...options, harness });
    expect(result.output).toBe('ok');
    expect(result.steps['x']?.attemptHistory?.[0]).toMatchObject({
      errorKind: 'timeout',
      error: 'Step x: slow',
    });
  });

  it('settles a kinded error rule with its kind and the unchanged message', async () => {
    const options = await setup();
    const harness = new FixtureHarness({
      version: 1,
      calls: [{ step: 'x', error: 'slow', kind: 'timeout' }],
    });
    const result = await runWorkflow(
      workflow(async (ctx) => {
        const settled = await ctx.claude.text('x', { prompt: 'p', onError: 'return' });
        return settled.ok ? settled.value.output : `${settled.error.kind}|${settled.error.message}`;
      }),
      { ...options, harness },
    );
    expect(result.output).toBe('timeout|Step x: slow');
    expect(result.steps['x']?.settledError).toMatchObject({
      kind: 'timeout',
      message: 'Step x: slow',
    });
    expect(fixturesFromRun(result).calls).toEqual([
      { step: 'x', harness: 'claude', error: 'slow', kind: 'timeout' },
    ]);
  });

  describe('replays an exported recovery hint without appending it again', () => {
    const settling = workflow(async (ctx) => {
      const settled = await ctx.claude.text('x', {
        prompt: 'p',
        onError: 'return',
        retry: { maxAttempts: 1 },
      });
      return settled.ok ? settled.value.output : `${settled.error.kind}|${settled.error.message}`;
    });
    const roundTrip = async (source: Awaited<ReturnType<typeof runWorkflow>>, hint: string) => {
      const options = await setup();
      const message = source.steps['x']?.settledError?.message ?? '';
      expect(message.split(hint)).toHaveLength(2);
      const fixtures = fixturesFromRun(source);
      const replay = await runWorkflow(settling, {
        ...options,
        runId: 'replay',
        harness: new FixtureHarness(fixtures),
      });
      // A fixture rule prefixes its step, so only an unprefixed adapter message gains `Step x: `.
      const replayed = message.startsWith('Step x: ') ? message : `Step x: ${message}`;
      expect(replay.steps['x']?.settledError?.message).toBe(replayed);
      expect(replay.output).toBe(`${String(source.steps['x']?.settledError?.kind)}|${replayed}`);
      expect(JSON.stringify(fixturesFromRun(replay))).toBe(JSON.stringify(fixtures));
    };

    it.each([
      ['turn-limit', 'Step x hit maxTurns='],
      ['budget-limit', 'Step x hit maxBudgetUsd='],
    ] as const)('for a %s failure', async (kind, hint) => {
      const options = await setup();
      const source = await runWorkflow(settling, {
        ...options,
        harness: new FixtureHarness({ version: 1, calls: [{ step: 'x', error: 'capped', kind }] }),
      });
      expect(source.steps['x']?.settledError?.kind).toBe(kind);
      await roundTrip(source, hint);
    });

    it('for an idle-timeout failure from a plain process error', async () => {
      const options = await setup();
      const stalled: Harness = {
        invoke: () =>
          Promise.reject(
            Object.assign(new Error('fake produced no output for 100ms (idleTimeoutMs).'), {
              code: 'QUIET_CHOIR_IDLE_TIMEOUT',
            }),
          ),
      };
      const source = await runWorkflow(settling, { ...options, harness: stalled });
      expect(source.steps['x']?.settledError?.kind).toBe('idle-timeout');
      expect(fixturesFromRun(source).calls[0]).toMatchObject({ kind: 'idle-timeout' });
      await roundTrip(source, 'Step x produced no output for idleTimeoutMs=');
    });
  });

  it('does not retry a kind that retry.on leaves out', async () => {
    const options = await setup();
    const harness = new FixtureHarness({
      version: 1,
      calls: [
        { step: 'x', attempt: 1, error: 'slow', kind: 'timeout' },
        { step: 'x', text: 'ok' },
      ],
    });
    await expect(runWorkflow(retried(['rate-limit']), { ...options, harness })).rejects.toThrow(
      'Step x: slow',
    );
    const step = (await readRun(options)).steps['x'];
    expect(step?.attempts).toBe(1);
    expect(step?.attemptHistory?.[0]?.errorKind).toBe('timeout');
  });

  it('rejects a kind without an error and an unknown kind', () => {
    expect(() =>
      parseHarnessFixtures({ version: 1, calls: [{ step: 'x', text: 'ok', kind: 'timeout' }] }),
    ).toThrow('kind requires error');
    expect(() =>
      parseHarnessFixtures({ version: 1, calls: [{ step: 'x', error: 'e', kind: 'slow' }] }),
    ).toThrow();
  });
});

describe('deterministic synthesis', () => {
  it('fills enums, minimums, nullable values, escaped pointers, bounded arrays, and tuples', () => {
    const schema = z.object({
      flag: z.boolean(),
      number: z.number().min(-3),
      integer: z.number().int().gt(2),
      values: z.array(z.enum(['first', 'second'])).min(2),
      nullable: z.string().nullable(),
      'a/b~c': z.string(),
      tuple: z.tuple([z.string(), z.number()]),
    });
    const result = synthesizeOutput(json(schema), 'sample');
    expect(result).toEqual({
      flag: false,
      number: -3,
      integer: 3,
      values: ['first', 'first'],
      nullable: 'dry-run:sample/nullable',
      'a/b~c': 'dry-run:sample/a~1b~0c',
      tuple: ['dry-run:sample/tuple/0', 0],
    });
    expect(schema.parse(result)).toEqual(result);
    expect(synthesizeOutput({ type: 'number', maximum: -10 }, 'x')).toBe(-10);
    expect(synthesizeOutput({ type: 'integer', exclusiveMinimum: 2.5 }, 'x')).toBe(3);
    expect(synthesizeOutput({ type: 'number', exclusiveMaximum: -1 }, 'x')).toBeLessThan(-1);
    expect(synthesizeOutput({ type: 'number', minimum: 2, multipleOf: 3 }, 'x')).toBe(3);
    expect(synthesizeOutput({ type: 'string', minLength: 30 }, 'x')).toHaveLength(30);
    expect(synthesizeOutput({ type: 'string', maxLength: 2 }, 'x')).toBe('dr');
    expect(
      synthesizeOutput(
        { type: 'object', minProperties: 1, additionalProperties: { type: 'number' } },
        'x',
      ),
    ).toEqual({ 'dry-run-key-0': 0 });
    expect(synthesizeOutput({ type: ['null', 'string'] }, 'x')).toBe('dry-run:x');
  });
  it("prefers a schema's valid default and falls back from an invalid one", () => {
    const pair = z
      .object({ a: z.number(), b: z.number() })
      .refine(({ a, b }) => a + b === 1)
      .meta({ default: { a: 1, b: 0 } });
    expect(synthesizeOutput(json(z.object({ pair })), 'x')).toEqual({ pair: { a: 1, b: 0 } });
    expect(synthesizeOutput(json(z.string().default('main')), 'x')).toBe('main');
    expect(synthesizeOutput({ type: 'number', minimum: 2, default: 1 }, 'x')).toBe(2);
  });
  it('resolves references and intersections and safely creates unusual property names', () => {
    expect(
      synthesizeOutput(
        {
          type: 'object',
          properties: { ref: { $ref: '#/definitions/item' } },
          definitions: { item: { const: 'fixed' } },
        },
        'x',
      ),
    ).toEqual({ ref: 'fixed' });
    expect(
      synthesizeOutput(
        {
          allOf: [
            { type: 'object', properties: { a: { type: 'string' } } },
            { type: 'object', properties: { b: { type: 'number' } } },
          ],
        },
        'x',
      ),
    ).toEqual({ a: 'dry-run:x/a', b: 0 });
    const schema = JSON.parse(
      '{"type":"object","properties":{"__proto__":{"type":"string"}}}',
    ) as Parameters<typeof synthesizeOutput>[0];
    expect(Object.hasOwn(synthesizeOutput(schema, 'x') as object, '__proto__')).toBe(true);
    expect(synthesizeOutput(true, 'x')).toBe('dry-run:x');
  });
  it.each([z.string().regex(/^ok$/u), z.email(), z.string().regex(/^ok$/u).nullable()])(
    'requires a fixture for unsatisfied pattern/format at its exact pointer',
    (value) => {
      const schema = json(z.object({ nested: z.array(value) }));
      expect(() => synthesizeOutput(schema, 'call', 'calls')).toThrow(
        /Step call at JSON pointer "\/nested\/0".*fixture/su,
      );
    },
  );
  it.each([
    false,
    { enum: [] },
    { $ref: 'https://invalid.example/schema' },
    { $ref: '#/missing' },
    { $ref: '#' },
    { type: 'array', minItems: 1001 },
    { type: 'object', minProperties: 1001 },
    { type: 'string', minLength: 100001 },
    { type: 'array', maxItems: 0 },
  ])('fails boundedly with fixture guidance for %j', (schema) => {
    expect(() => synthesizeOutput(schema, 'bounded', 'calls')).toThrow(/Step bounded.*fixture/su);
    // A caller without a fixture file gets no advice to write one.
    expect(() => synthesizeOutput(schema, 'bounded')).toThrow(/Step bounded.*explicit output/su);
  });
});

describe('rehearsal execution and isolation', () => {
  it('rehearses mixed mapped providers and sleeps without metadata/invoke spawns, and stubs selected locals', async () => {
    const options = await setup();
    const invoke = vi
      .spyOn(CliHarness.prototype, 'invoke')
      .mockRejectedValue(new Error('must not invoke'));
    const metadata = vi
      .spyOn(CliHarness.prototype, 'metadata')
      .mockRejectedValue(new Error('must not probe'));
    const spawn = vi.spyOn(childProcess, 'spawn');
    const exec = vi.spyOn(childProcess, 'execFileSync');
    syncBuiltinESMExports();
    const local = vi.fn(() => 'read local');
    const publish = vi.fn(() => 'must not publish');
    const harness = new RehearsalHarness(
      { kind: 'cli', config: { claudeBinary: '/does-not-exist', codexBinary: '/does-not-exist' } },
      ['publish/**'],
    );
    const definition = workflow(async (ctx) => {
      await ctx.step('read', { input: null, schema: z.string(), run: local });
      const items = (
        await ctx.claude.object('items', {
          prompt: 'list',
          schema: z.object({ values: z.array(z.string()) }),
        })
      ).output.values;
      await ctx.map('review', items, { concurrency: 2 }, (value) =>
        ctx.codex.text('ask', { prompt: value }),
      );
      await ctx.sleep('pause', 3_600_000);
      return ctx.step('publish/report', { input: null, schema: z.string(), run: publish });
    });
    const run = await runWorkflow(definition, {
      ...options,
      harness,
      rehearsal: harness.hooks,
      onEvent: (event) => {
        harness.observe(event);
      },
    });
    expect(run.output).toBe('dry-run:publish/report');
    expect(local).toHaveBeenCalledOnce();
    expect(publish).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
    expect(metadata).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
    expect(exec).not.toHaveBeenCalled();
    const report = harness.report(run);
    expect(report).toMatchObject({
      providerCounts: { claude: 1, codex: 1 },
      nominalClaudeCeilingUsd: 0.5,
      stubbedSteps: ['publish/report'],
      skippedSleeps: ['pause'],
    });
    expect(report.calls[1]?.prompt).toBe('dry-run:items/values/0');
    expect(report.calls[1]?.stepId).toBe('review/0/ask');
    expect(report.warnings.join(' ')).toContain('default/role limits');
  });

  it('reports agent rules that matched no call, by file and per-file index, with a warning (AC2)', async () => {
    const options = await setup();
    const harness = new RehearsalHarness({
      kind: 'fixture',
      config: {},
      named: {
        codex: parseHarnessFixtures({
          version: 1,
          calls: [
            { step: 'two', text: 'from codex' },
            { step: 'never', text: 'unused named rule' },
          ],
        }),
      },
      fixtures: parseHarnessFixtures({
        version: 1,
        calls: [
          { step: 'one', text: 'from global' },
          { step: 'typo-step', text: 'unused global rule' },
        ],
      }),
    });
    const run = await runWorkflow(
      workflow(async (ctx) => {
        const first = await ctx.claude.text('one', { prompt: 'a' });
        const second = await ctx.codex.text('two', { prompt: 'b' });
        return `${first.output}|${second.output}`;
      }),
      { ...options, harness, rehearsal: harness.hooks },
    );
    expect(run.output).toBe('from global|from codex');
    const report = harness.report(run);
    expect(report.staleCallFixtures).toEqual([
      { harness: 'codex', index: 1 },
      { harness: null, index: 1 },
    ]);
    // calls[].fixtureIndex still indexes the combined rules: named files first, then the global file.
    expect(report.calls.map((call) => call.fixtureIndex)).toEqual([2, 0]);
    expect(report.warnings).toContainEqual(
      expect.stringMatching(
        /^Agent fixture rules codex:1, 1 matched no call;.*replayed from a checkpoint are always stale\.$/u,
      ),
    );
  });

  it('reports no stale agent rules and no warning when every rule matched or none exist (AC2)', async () => {
    const options = await setup();
    const harness = new RehearsalHarness({
      kind: 'fixture',
      config: {},
      fixtures: parseHarnessFixtures({ version: 1, calls: [{ step: 'one', text: 'used' }] }),
    });
    const run = await runWorkflow(
      workflow(async (ctx) => (await ctx.claude.text('one', { prompt: 'a' })).output),
      { ...options, harness, rehearsal: harness.hooks },
    );
    const report = harness.report(run);
    expect(report.staleCallFixtures).toEqual([]);
    expect(report.warnings.some((warning) => warning.startsWith('Agent fixture rules'))).toBe(
      false,
    );
    expect(
      new RehearsalHarness({ kind: 'cli', config: {} }).report(null).staleCallFixtures,
    ).toEqual([]);
  });

  it.each([
    {
      name: 'date',
      id: 'late',
      run: (ctx: WorkflowContext) =>
        ctx.claude.object('late', { prompt: 'x', schema: z.object({ date: z.date() }) }),
      message: 'Date cannot',
    },
    {
      name: 'transform',
      id: 'late',
      run: (ctx: WorkflowContext) =>
        ctx.codex.object('late', {
          prompt: 'x',
          schema: z.string().transform((value) => value.length),
        }),
      message: 'Transforms cannot',
    },
    {
      name: 'id',
      id: 'bad id',
      run: (ctx: WorkflowContext) => ctx.claude.text('bad id', { prompt: 'x' }),
      message: 'Invalid step ID',
    },
    {
      name: 'duplicate',
      id: 's/a',
      run: (ctx: WorkflowContext) => ctx.claude.text('s/a', { prompt: 'first' }),
      message: 'Duplicate step ID',
    },
    {
      name: 'undefined',
      id: 'late',
      run: (ctx: WorkflowContext) =>
        ctx.step('late', {
          input: { value: [undefined] } as unknown as null,
          schema: z.null(),
          run: () => null,
        }),
      message: 'undefined array element',
    },
    {
      name: 'class',
      id: 'late',
      run: (ctx: WorkflowContext) =>
        ctx.step('late', {
          input: new Date() as unknown as null,
          schema: z.null(),
          run: () => null,
        }),
      message: 'plain JSON objects',
    },
  ])(
    'attributes late $name errors after exactly five calls, including stack',
    async ({ run: late, id, message }) => {
      const options = await setup();
      const harness = new RehearsalHarness({ kind: 'cli', config: {} });
      const definition = workflow(async (ctx) => {
        for (const name of ['s/a', 'two', 'three', 'four', 'five'])
          await ctx.claude.text(name, { prompt: 'first' });
        await late(ctx);
        return 'unreachable';
      });
      const error: unknown = await runWorkflow(definition, {
        ...options,
        harness,
        rehearsal: harness.hooks,
      }).catch((error: unknown) => error);
      expect(error).toBeInstanceOf(WorkflowRunError);
      if (!(error instanceof WorkflowRunError)) throw new Error('Expected saved failure');
      expect(error.stepId).toBe(id);
      expect(error.message).toContain(message);
      expect(error.run.errorStack).toMatch(/\n\s+at /u);
      expect(harness.report(error.run).calls).toHaveLength(5);
    },
  );

  it('warns about refinements and still applies original Zod validation', async () => {
    const options = await setup();
    const harness = new RehearsalHarness({ kind: 'cli', config: {} });
    await expect(
      runWorkflow(
        workflow(
          async (ctx) =>
            (
              await ctx.claude.object('refined', {
                prompt: 'x',
                schema: z.object({
                  value: z.string().refine((value) => value === 'fixture', 'needs fixture'),
                }),
              })
            ).output.value,
        ),
        { ...options, harness, rehearsal: harness.hooks },
      ),
    ).rejects.toThrow('needs fixture');
    expect(harness.report(await readRun(options)).warnings.join(' ')).toContain(
      'custom Zod refinements',
    );
  });

  const refinementLines = (harness: RehearsalHarness): string[] =>
    harness.report(null).warnings.filter((line) => line.includes('custom Zod refinements'));
  const refined = (): z.ZodType => z.object({ n: z.number() }).refine(() => true);

  it('groups refinements from several authored steps into one warning', async () => {
    const options = await setup();
    const harness = new RehearsalHarness({ kind: 'cli', config: {} });
    await runWorkflow(
      workflow(async (ctx) => {
        for (const id of ['first', 'second', 'third'])
          await ctx.step(id, {
            input: null,
            schema: z.object({ n: z.number() }).refine(() => true),
            run: () => ({ n: 1 }),
          });
        return 'done';
      }),
      { ...options, harness, rehearsal: harness.hooks },
    );
    const lines = refinementLines(harness);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^Steps first, second, third: custom Zod refinements/u);
  });

  it('caps the grouped refinement warning at ten step ids', () => {
    const harness = new RehearsalHarness({ kind: 'cli', config: {} });
    for (let index = 1; index <= 12; index += 1)
      harness.hooks.onSchema?.(`s${String(index)}`, refined());
    const lines = refinementLines(harness);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^Steps s1, s2, s3, s4, s5, s6, s7, s8, s9, s10 and 2 more: custom/u);
    expect(lines[0]).not.toContain('s11');
  });

  it('skips helper-marked refinements but not authored ones around them, and reports stably', () => {
    const harness = new RehearsalHarness({ kind: 'cli', config: {} });
    const marked = helperRefinements(refined());
    harness.hooks.onSchema?.('marked', marked);
    harness.hooks.onSchema?.('embedded', z.object({ inner: marked }));
    expect(refinementLines(harness)).toEqual([]);
    harness.hooks.onSchema?.(
      'wrapped',
      z.object({ inner: marked }).refine(() => true),
    );
    harness.hooks.onSchema?.('plain', refined());
    const first = harness.report(null).warnings;
    expect(refinementLines(harness)).toEqual([
      expect.stringMatching(/^Steps wrapped, plain: custom Zod refinements/u),
    ]);
    expect(harness.report(null).warnings).toEqual(first);
  });

  it('marks a schema without changing its identity or JSON Schema', () => {
    const schema = refined();
    const before = schemaJson(schema);
    expect(helperRefinements(schema)).toBe(schema);
    expect(helperRefinements(schema)).toBe(schema);
    expect(schemaJson(schema)).toEqual(before);
    expect(Object.keys(schema)).not.toContain(String(Symbol.for('quiet-choir.helper-refinements')));
    const frozen = Object.freeze({});
    expect(() => helperRefinements(frozen)).not.toThrow();
    expect(Object.getOwnPropertySymbols(frozen)).toEqual([]);
  });

  it('guards changes before the completed fast path and fork reuse, with explicit opt-in', async () => {
    const options = await setup();
    const definition = workflow(
      async (ctx) => (await ctx.claude.text('one', { prompt: 'x' })).output,
    );
    const fixture = new FixtureHarness({ version: 1, calls: [{ step: 'one', text: 'saved' }] });
    await runWorkflow(definition, { ...options, harness: fixture });
    const cli = new CliHarness({ claudeBinary: '/never-spawn' });
    const before = await readFile(join(options.stateDir, options.runId, 'run.json'), 'utf8');
    await expect(
      runWorkflow(definition, { ...options, harness: cli, resume: true }),
    ).rejects.toThrow('--allow-harness-change');
    await expect(
      runWorkflow(definition, {
        ...options,
        runId: 'fork',
        harness: cli,
        forkFrom: { runId: options.runId },
      }),
    ).rejects.toThrow('--allow-harness-change');
    expect(await readFile(join(options.stateDir, options.runId, 'run.json'), 'utf8')).toBe(before);
    expect(
      (
        await runWorkflow(definition, {
          ...options,
          harness: cli,
          resume: true,
          allowHarnessChange: true,
        })
      ).output,
    ).toBe('saved');
    expect(
      (
        await runWorkflow(definition, {
          ...options,
          runId: 'fork',
          harness: cli,
          forkFrom: { runId: options.runId },
          allowHarnessChange: true,
        })
      ).harness,
    ).toEqual({ kind: 'cli', previousKinds: ['fixture'] });
    const dry = new RehearsalHarness({ kind: 'cli', config: {} });
    await runWorkflow(definition, { ...options, runId: 'dry', harness: dry, rehearsal: dry.hooks });
    await expect(
      runWorkflow(definition, { ...options, runId: 'dry', harness: cli, resume: true }),
    ).rejects.toThrow('harness dry-run');
  });

  it('copies checkpoint bytes into ephemeral storage while leaving source locks and unfinished runs untouched', async () => {
    const options = await setup();
    const definition = workflow(async (ctx) => {
      const first = await ctx.claude.text('one', { prompt: 'first' });
      return first.output + (await ctx.codex.text('two', { prompt: 'second' })).output;
    });
    const fixture = new FixtureHarness({ version: 1, calls: [{ step: 'one', text: 'saved' }] });
    await expect(runWorkflow(definition, { ...options, harness: fixture })).rejects.toThrow(
      'step two',
    );
    await writeFile(join(options.stateDir, 'unrelated.lock'), 'do not touch');
    const before = await Promise.all(
      (await readdir(options.stateDir, { recursive: true, withFileTypes: true }))
        .filter((entry) => entry.isFile())
        .map((entry) => join(entry.parentPath, entry.name))
        .sort()
        .map(async (path) => [path, await readFile(path, 'utf8')]),
    );
    const temporary = await rehearsalState(options.runId, options.stateDir, true);
    try {
      expect(await readdir(temporary.stateDir)).toEqual([options.runId]);
      const harness = new RehearsalHarness({ kind: 'cli', config: {} });
      const run = await runWorkflow(definition, {
        ...options,
        stateDir: temporary.stateDir,
        harness,
        rehearsal: harness.hooks,
        resume: true,
        allowHarnessChange: true,
        onEvent: (event) => {
          harness.observe(event);
        },
      });
      expect(run.output).toBe('saved[dry-run codex two]');
      expect(harness.report(run)).toMatchObject({
        replays: [{ stepId: 'one', kind: 'agent' }],
        providerCounts: { claude: 0, codex: 1 },
      });
    } finally {
      await temporary.dispose();
    }
    expect(
      await Promise.all(
        (await readdir(options.stateDir, { recursive: true, withFileTypes: true }))
          .filter((entry) => entry.isFile())
          .map((entry) => join(entry.parentPath, entry.name))
          .sort()
          .map(async (path) => [path, await readFile(path, 'utf8')]),
      ),
    ).toEqual(before);
    await expect(readdir(temporary.stateDir)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(rehearsalState('missing', options.stateDir, true)).rejects.toThrow('not found');
  });

  /** Rehearse a run as the executor does, passing every event to the collector. */
  async function observed<T extends RunRecord>(
    start: (
      hooks: Pick<RunOptions, 'harness' | 'rehearsal' | 'allowHarnessChange' | 'onEvent'>,
    ) => Promise<T>,
  ) {
    const harness = new RehearsalHarness({ kind: 'cli', config: {} });
    const run = await start({
      harness,
      rehearsal: harness.hooks,
      allowHarnessChange: true,
      onEvent: (event) => {
        harness.observe(event);
      },
    });
    return { run, report: harness.report(run) };
  }
  const local = (id: string, value = id) => ({
    input: null,
    schema: z.string(),
    run: () => {
      if (value === 'fails') throw new Error(id);
      return value;
    },
  });

  it('reports no replays for a first rehearsal of local effects only (#656)', async () => {
    const options = await setup();
    const definition = workflow(async (ctx) => {
      await ctx.now('now');
      await ctx.writeFile('write', 'out.txt', 'x');
      return ctx.step('step', local('step'));
    });
    const { run, report } = await observed((hooks) =>
      runWorkflow(definition, { ...options, ...hooks, cwd: options.stateDir }),
    );
    expect(run.status).toBe('completed');
    expect(Object.keys(run.steps)).toHaveLength(3);
    expect(report.replays).toEqual([]);
  });

  it('lists every saved effect in launch order for a completed resume, whose body does not run (#656)', async () => {
    const options = await setup();
    const definition = workflow(async (ctx) => {
      await ctx.step('b', local('b'));
      await ctx.step('settled', { ...local('settled', 'fails'), onError: 'return' });
      return ctx.step('a', local('a'));
    });
    await runWorkflow(definition, options);
    const { run, report } = await observed((hooks) =>
      runWorkflow(definition, { ...options, ...hooks, resume: true }),
    );
    expect(report.replays).toEqual([
      { stepId: 'b', kind: 'step' },
      { stepId: 'settled', kind: 'step' },
      { stepId: 'a', kind: 'step' },
    ]);
    // The same record under a rehearsal that threw, as a refused resume does, replayed nothing.
    const refused = new RehearsalHarness({ kind: 'cli', config: {} });
    expect(refused.report(run, 'failed').replays).toEqual([]);
  });

  it('summarizes a rehearsal as inspect does, or not at all when nothing was rehearsed (#686)', async () => {
    const options = await setup();
    const kid = defineWorkflow({
      name: 'kid',
      version: '3',
      input: z.null(),
      output: z.string(),
      run: (ctx) => ctx.step('inner', local('inner')),
    });
    const definition = defineWorkflow({
      name: 'rehearsal',
      version: '1',
      input: z.null(),
      output: z.string(),
      children: [kid],
      run: (ctx) => ctx.workflow('kid', kid, null),
    });
    const { run, report } = await observed((hooks) =>
      runWorkflow(definition, { ...options, ...hooks }),
    );
    expect(report.summary).toMatchObject({
      id: run.id,
      status: 'completed',
      recordedStatus: 'completed',
      output: 'inner',
      counts: { total: 1, completed: 1 },
      children: [{ label: 'kid', workflow: { name: 'kid', version: '3' }, status: 'completed' }],
      ownership: { locked: false, owner: null },
    });
    // The temporary state is gone, so nothing points to it.
    expect(report.summary).not.toHaveProperty('stateDir');
    expect(report.summary).not.toHaveProperty('next');
    const failing = workflow((ctx) => ctx.step('broken', local('broken', 'fails')));
    const harness = new RehearsalHarness({ kind: 'cli', config: {} });
    const error: unknown = await runWorkflow(failing, {
      ...options,
      runId: 'failing',
      harness,
      rehearsal: harness.hooks,
      onEvent: (event) => {
        harness.observe(event);
      },
    }).catch((cause: unknown) => cause);
    if (!(error instanceof WorkflowRunError)) throw error;
    expect(harness.report(error.run, 'failed').summary).toMatchObject({
      status: 'failed',
      steps: [{ id: 'broken', status: 'failed' }],
    });
    const refused = new RehearsalHarness({ kind: 'cli', config: {} });
    expect(refused.report(null).summary).toBeNull();
    // The record of a refused resume is the source run's, which another owner may still hold.
    expect(refused.report(run, 'failed').summary).toBeNull();
  });

  it('lists each replayed effect once for a completed run with a child, whose body runs again (#656)', async () => {
    const options = await setup();
    const kid = defineWorkflow({
      name: 'kid',
      version: '1',
      input: z.null(),
      output: z.string(),
      run: (ctx) => ctx.step('inner', local('inner')),
    });
    const definition = defineWorkflow({
      name: 'rehearsal',
      version: '1',
      input: z.null(),
      output: z.string(),
      children: [kid],
      async run(ctx) {
        await ctx.workflow('kid', kid, null);
        return ctx.step('outer', local('outer'));
      },
    });
    await runWorkflow(definition, options);
    const { report } = await observed((hooks) =>
      runWorkflow(definition, { ...options, ...hooks, resume: true }),
    );
    expect(report.replays.map(({ kind }) => kind)).toEqual(['step', 'step']);
    expect(new Set(report.replays.map(({ stepId }) => stepId)).size).toBe(2);
  });

  /** What a rehearsal copy holds besides the run record's own snapshot and journal. */
  const copiedBeyondRecord = async (stateDir: string): Promise<Record<string, string>> =>
    Object.fromEntries(
      Object.entries(await stateFiles(stateDir)).filter(
        ([path]) => !['run.json', 'journal.jsonl'].includes(basename(path)),
      ),
    );

  /** A resume rehearsal of `definition` in `stateDir`, with a dry-run harness. */
  const rehearse = (
    definition: ReturnType<typeof workflow>,
    options: Awaited<ReturnType<typeof setup>>,
    stateDir: string,
  ) => {
    const harness = new RehearsalHarness({ kind: 'cli', config: {} });
    return runWorkflow(definition, {
      ...options,
      stateDir,
      harness,
      rehearsal: harness.hooks,
      resume: true,
      allowHarnessChange: true,
    });
  };

  it('copies a delivered but unconsumed answer into the resume copy and leaves the source delivery', async () => {
    const options = await setup();
    const definition = workflow(async (ctx) => {
      const answer = await ctx.ask('q', { prompt: 'Text?', schema: z.string() });
      return ctx.step('after', { input: null, schema: z.string(), run: () => `${answer}!` });
    });
    expect((await runWorkflow(definition, options)).status).toBe('suspended');
    const delivery = await writeAnswer({ ...options, stepId: 'q', value: 'yes' });
    // Neither a rejected delivery nor a cancel request belongs to the preview.
    await writeFile(`${delivery.path}.rejected.0.json`, 'rejected');
    await writeCancelRequest(options.stateDir, options.runId, {
      version: 1,
      requestId: 'request',
      token: 'earlier-owner',
      pid: process.pid,
      host: 'host',
      osStartTime: 'start',
      requestedAt: new Date().toISOString(),
    });
    const sourceFiles = await stateFiles(options.stateDir);
    const temporary = await rehearsalState(options.runId, options.stateDir, true);
    try {
      const copied = relative(options.stateDir, delivery.path);
      expect(await copiedBeyondRecord(temporary.stateDir)).toEqual({
        [copied]: sourceFiles[copied],
      });
      expect(await rehearse(definition, options, temporary.stateDir)).toMatchObject({
        status: 'completed',
        output: 'yes!',
      });
    } finally {
      await temporary.dispose();
    }
    expect(await stateFiles(options.stateDir)).toEqual(sourceFiles);
  });

  it('rehearses a waiting question with no delivery, or a withdrawn one, up to its suspension', async () => {
    const options = await setup();
    const definition = workflow((ctx) => ctx.ask('q', { prompt: 'Text?', schema: z.string() }));
    expect((await runWorkflow(definition, options)).status).toBe('suspended');
    const suspends = async (): Promise<void> => {
      const temporary = await rehearsalState(options.runId, options.stateDir, true);
      try {
        expect(await copiedBeyondRecord(temporary.stateDir)).toEqual({});
        expect((await rehearse(definition, options, temporary.stateDir)).status).toBe('suspended');
      } finally {
        await temporary.dispose();
      }
    };
    await suspends();
    // A dangling link is what a delivery withdrawn while it is being copied looks like: ENOENT.
    const delivery = await writeAnswer({ ...options, stepId: 'q', value: 'yes' });
    await rm(delivery.path);
    await symlink(join(options.stateDir, 'withdrawn'), delivery.path);
    await suspends();
  });

  it('starts a rehearsal without resume from an empty directory', async () => {
    const options = await setup();
    await runWorkflow(
      workflow(() => Promise.resolve('done')),
      options,
    );
    const temporary = await rehearsalState(options.runId, options.stateDir, false);
    expect(await readdir(temporary.stateDir)).toEqual([]);
    await temporary.dispose();
    await expect(readdir(temporary.stateDir)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('pure native argument planning', () => {
  it.each(['claude', 'codex'] as const)(
    'matches %s materialized argv and keeps artifact-looking user arguments untouched',
    async (provider) => {
      const input: HarnessRequestInput =
        provider === 'claude'
          ? {
              harness: provider,
              cwd: process.cwd(),
              outputSchema: json(z.object({ answer: z.string() })),
              options: {
                prompt: 'hello',
                systemPrompt: 'system',
                mcpServers: {},
                strictMcpConfig: true,
                settings: { alwaysThinkingEnabled: false },
                extraArgs: ['--test-placeholder=<quiet-choir>/system.txt'],
              },
            }
          : {
              harness: provider,
              cwd: process.cwd(),
              outputSchema: json(z.object({ answer: z.string().optional() })),
              options: {
                prompt: 'hello',
                effort: 'high',
                images: ['unread-after-snapshot'],
                extraArgs: ['--test-placeholder=<quiet-choir>/schema.json'],
              },
              imageAttachments: [
                {
                  sha256: 'f'.repeat(64),
                  base64: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64'),
                },
              ],
            };
      const harness = new CliHarness({ claudeBinary: '/fake/claude', codexBinary: '/fake/codex' });
      const plan = harness.plan(input);
      expect(plan.stdin).toBe('hello');
      expect(plan.binary).toBe(`/fake/${provider}`);
      const invocation = await materializeInvocation(plan, input);
      try {
        const normalized = [...invocation.args];
        for (const artifact of plan.artifacts) {
          const value = invocation.args[artifact.argument];
          if (value === undefined) throw new Error('Missing materialized argument');
          const path = value.replace(/^--image=/u, '');
          expect((await readFile(path)).toString('base64')).toBe(artifact.base64);
          normalized[artifact.argument] = value.startsWith('--image=')
            ? `--image=${artifact.placeholder}`
            : artifact.placeholder;
        }
        expect(normalized).toEqual(plan.argv);
        expect(invocation.args).toContain(
          provider === 'claude'
            ? '--test-placeholder=<quiet-choir>/system.txt'
            : '--test-placeholder=<quiet-choir>/schema.json',
        );
      } finally {
        await invocation.dispose();
      }
    },
  );
  it('runs schema and option checks without spawning or reading image paths', () => {
    const harness = new CliHarness();
    expect(() =>
      harness.plan({
        ...request('x', 'codex'),
        harness: 'codex',
        options: { prompt: 'x', images: ['/must-not-read'] },
      }),
    ).toThrow('imageAttachments');
    expect(() =>
      harness.plan({
        ...request('x', 'codex'),
        harness: 'codex',
        options: { prompt: 'x', structuredOutput: 'strict' },
        outputSchema: json(z.object({ value: z.string().optional() })),
      }),
    ).toThrow('optional');
    expect(() => harness.plan({ ...request(), cwd: 'relative' })).toThrow('absolute path');
  });
});

it.each(['claude', 'codex'] as const)(
  'rehearsal argv equals the argv actually spawned through the shipped %s fake',
  async (provider) => {
    const { stateDir: cwd } = await setup();
    const log = join(cwd, 'calls.jsonl');
    const config = {
      claudeBinary: fileURLToPath(new URL('./bin/fake-claude.mjs', import.meta.url)),
      codexBinary: fileURLToPath(new URL('./bin/fake-codex.mjs', import.meta.url)),
    };
    const base = request('parity', provider);
    const input: HarnessRequest = {
      ...base,
      cwd,
      outputSchema: json(z.object({ answer: z.string() })),
      options: { prompt: 'parity', env: { QUIET_CHOIR_FAKE_LOG: log } },
    };
    const rehearsal = new RehearsalHarness({ kind: 'cli', config });
    const context = { ...testInvocation(), stepId: 'parity' };
    await rehearsal.invoke(input, context);
    await new CliHarness(config).invoke(input, context);
    const capture = z
      .object({
        argv: z.array(z.string()),
        cwd: z.string(),
        stdin: z.string(),
        schema: z.json(),
        stepId: z.string(),
        attempt: z.string(),
      })
      .parse(JSON.parse(await readFile(log, 'utf8')));
    const plan = rehearsal.report(null).calls[0]?.plan;
    if (!plan) throw new Error('Expected dry-run plan');
    const normalized = [...capture.argv];
    for (const artifact of plan.artifacts) normalized[artifact.argument] = artifact.placeholder;
    expect(normalized).toEqual(plan.argv);
    expect(capture).toMatchObject({ cwd, stdin: plan.stdin, stepId: 'parity', attempt: '1' });
    expect(capture.schema).toMatchObject({
      type: 'object',
      properties: { answer: { type: 'string' } },
      required: ['answer'],
      additionalProperties: false,
    });
    if (provider === 'claude') expect(capture.schema).toEqual(input.outputSchema);
    else expect(capture.schema).not.toHaveProperty('$schema');
  },
);

it('shows a Codex private CODEX_HOME and its flag in the dry-run plan', async () => {
  const harness = new RehearsalHarness({ kind: 'cli', config: {} });
  const base = request('private-home', 'codex');
  const options: PromptText<CodexOptions> = { prompt: 'prompt', instructions: 'none' };
  await harness.invoke({ ...base, options }, { ...testInvocation(), stepId: 'private-home' });
  const plan = harness.report(null).calls[0]?.plan;
  expect(plan?.codexHome).toBe('private');
  for (const key of ['project_doc_max_bytes=0', 'skills.include_instructions=false'])
    expect(plan?.argv[plan.argv.indexOf(key) - 1]).toBe('--config');
});

it('reports failed planning without claiming a payable call', async () => {
  const harness = new RehearsalHarness({ kind: 'cli', config: {} });
  await expect(
    harness.invoke(
      { ...request('invalid-root'), outputSchema: { type: 'string' } },
      testInvocation(),
    ),
  ).rejects.toThrow('object root');
  expect(harness.report(null)).toMatchObject({
    calls: [{ stepId: 'invalid-root', wouldPay: false, plan: null }],
    nominalClaudeCeilingUsd: 0,
  });
});

it('selects a shipped fake CLI envelope by prompt pattern and logs its original call', async () => {
  const { stateDir: cwd } = await setup();
  const routes = join(cwd, 'routes.json');
  const log = join(cwd, 'calls.jsonl');
  await writeFile(
    routes,
    JSON.stringify({
      version: 1,
      calls: [
        { step: 'different/*', scenario: 'claude-text-success' },
        { prompt: '^pattern-only$', scenario: 'claude-api-error' },
      ],
    }),
  );
  const binary = fileURLToPath(new URL('./bin/fake-claude.mjs', import.meta.url));
  await expect(
    new CliHarness({ claudeBinary: binary }).invoke(
      {
        harness: 'claude',
        cwd,
        outputSchema: null,
        options: {
          prompt: 'pattern-only',
          env: { QUIET_CHOIR_FAKE_ROUTES: routes, QUIET_CHOIR_FAKE_LOG: log },
        },
      },
      testInvocation(),
    ),
  ).rejects.toMatchObject({ exit: { code: 1, signal: null } });
  expect(JSON.parse(await readFile(log, 'utf8')) as unknown).toMatchObject({
    scenario: 'claude-api-error',
    stdin: 'pattern-only',
    schema: null,
    stepId: 'call',
    version: '2.1.283',
  });
});

// One case type-checks a workflow module that imports the engine source. measured: 1.4 s alone; the
// sibling exec-fixtures executor suite budgets 50 s for the same loader compile on CI's slowest leg.
// Node 24 coverage CI shards, six runs (Oct 2026, #715): 16.8-24.8 s for the slowest case.
describe('rehearsed worktrees through the executor', { timeout: 50_000 }, () => {
  /**
   * A temporary repository with a workflow of the given body, executed under the given harness
   * selection. A spy ProcessRunner records every argv that reaches the executor's injected (real)
   * runner and delegates to it.
   */
  async function execute(
    body: string,
    selection: (root: string) => Promise<HarnessSelection> | HarnessSelection,
    fixtureFile: object | undefined,
    options: { dryRun: true; stubSteps?: string[] } | { worktrees: { root: string } },
  ) {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'choir-rehearsal-worktrees-')));
    roots.push(root);
    const git = (...args: string[]) =>
      childProcess
        .execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@localhost', ...args], {
          cwd: root,
          encoding: 'utf8',
        })
        .trim();
    git('init', '-q');
    const repository = dirname(dirname(fileURLToPath(import.meta.url)));
    await writeFile(join(root, 'package.json'), '{"type":"module"}');
    await writeFile(join(root, '.gitignore'), 'node_modules\nstate\n');
    await symlink(join(repository, 'node_modules'), join(root, 'node_modules'));
    const file = join(root, 'workflow.ts');
    await writeFile(
      file,
      `import { defineWorkflow, z } from ${JSON.stringify(join(repository, 'src/index.js'))};
import { committedArtifact } from ${JSON.stringify(join(repository, 'src/std/exec.js'))};
export default defineWorkflow({
  name: 'dry-worktrees', version: '1', input: z.null(), output: z.string(),
  async run(ctx) {
${body}
  },
});
`,
    );
    if (fixtureFile) await writeFile(join(root, 'f.json'), JSON.stringify(fixtureFile));
    git('add', '--all');
    git('commit', '-qm', 'baseline');
    const head = git('rev-parse', 'HEAD');
    const analysis = analyzeTypecheckEntrypoint(file, root);
    if (!analysis.ok) throw new Error('invalid workflow fixture');
    const commands: string[][] = [];
    const native = new NodeProcessRunner();
    const spy: ProcessRunner = {
      run: (request, invocation) => {
        commands.push(Array.isArray(request.command) ? [...(request.command as string[])] : []);
        return native.run(request, invocation);
      },
    };
    const result = await new WorkflowExecutor({
      typecheckCache,
      logger: new ThresholdLogger('silent', () => undefined),
      processRunner: spy,
    }).execute({
      kind: 'workflow.execute',
      typecheck: analysis.plan,
      runId: 'dry',
      stateDir: join(root, 'state'),
      cwd: root,
      input: null,
      resume: false,
      harness: await selection(root),
      ...options,
    });
    if (result.kind !== 'workflow.run.result') throw new Error(JSON.stringify(result));
    const worktrees = () =>
      git('worktree', 'list', '--porcelain')
        .split('\n')
        .filter((line) => line.startsWith('worktree '));
    return { result, commands, head, git, root, worktrees };
  }

  /** Dry-run a one-command, one-worktree-call workflow. */
  async function dryRun(
    selection: (root: string) => Promise<HarnessSelection> | HarnessSelection,
    fixtureFile?: object,
  ) {
    const executed = await execute(
      `await ctx.exec('probe', ['qc-never-spawned', 'status']);
    const edit = await ctx.codex.text('edit', { prompt: 'edit', worktree: true });
    return (await ctx.merge('integrate', [edit.worktree])).commit;`,
      selection,
      fixtureFile,
      { dryRun: true },
    );
    const { rehearsal } = executed.result;
    if (!rehearsal) throw new Error(JSON.stringify(executed.result));
    return { ...executed, rehearsal };
  }

  /**
   * Every command is Git: rev-parse, plus the real ledger's version and status reads, once (#312),
   * with the partial-clone listing and the submodule index listing before the status read. The merge targets a ref, so no merge
   * target check runs.
   */
  function expectReadOnlyGit(commands: readonly string[][]): void {
    expect(commands.length).toBeGreaterThan(0);
    const reads = commands.map((argv) => {
      expect(argv[0]).toBe('git');
      return argv.slice(argv.indexOf('-C') + 2);
    });
    expect(reads.filter((args) => args[0] !== 'rev-parse')).toEqual([
      ['--version'],
      [
        'config',
        '--name-only',
        '--get-regexp',
        '^(extensions\\.partialclone|remote\\..*\\.promisor)$',
      ],
      ['ls-files', '--stage', '-z'],
      ['status', '--porcelain', '--untracked-files=normal', '--no-renames'],
    ]);
  }

  it('sends ctx.exec to the synthesizing runner and only read-only Git to the injected runner', async () => {
    const { result, rehearsal, commands, head, git, root, worktrees } = await dryRun(() => ({
      kind: 'cli',
      config: {},
    }));
    expect(result.run.output).toBe(head);
    // The command never reached the injected runner; Git did, and only for read-only reads.
    expectReadOnlyGit(commands);
    expect(rehearsal.commands).toEqual([
      expect.objectContaining({ stepId: 'probe', outputSource: 'synthesized' }),
    ]);
    expect(rehearsal.calls).toEqual([
      expect.objectContaining({
        stepId: 'edit',
        plan: expect.objectContaining({ argv: expect.any(Array) as unknown }) as unknown,
        worktree: { synthesized: true, base: head, baseSource: 'resolved' },
      }),
    ]);
    expect(rehearsal.calls[0]?.cwd).not.toBe(root);
    expect(rehearsal.merges).toEqual([
      {
        stepId: 'integrate',
        synthesized: true,
        commit: head,
        inputs: 1,
        target: 'ref',
        baseSource: 'resolved',
        merged: [],
        conflicts: [],
      },
    ]);
    expect(rehearsal.warnings).toContainEqual(
      expect.stringContaining('Worktree effects are synthesized'),
    );
    expect(git('for-each-ref', '--format=%(refname)')).toBe(
      'refs/heads/' + git('branch', '--show-current'),
    );
    expect(worktrees()).toHaveLength(1);
  });

  it('serves worktree Git from the real runner under commands: fixture, which no exec rule covers', async () => {
    // The exec rules cover only 'probe'. A Git call routed through the fixture-backed runner would
    // fail with 'No exec fixture matches step', so completing proves Git uses the real runner.
    const { result, rehearsal, commands, head, git, worktrees } = await dryRun(
      (root) => readHarnessSelection('fixture:f.json', undefined, root),
      {
        version: 1,
        calls: [],
        exec: [{ step: 'probe', stdout: 'ok\n' }],
        commands: 'fixture',
      },
    );
    expect(result.run.output).toBe(head);
    expect(rehearsal.merges).toEqual([
      expect.objectContaining({
        stepId: 'integrate',
        baseSource: 'resolved',
        commit: head,
      }),
    ]);
    expect(rehearsal.calls[0]?.worktree).toEqual({
      synthesized: true,
      base: head,
      baseSource: 'resolved',
    });
    expectReadOnlyGit(commands);
    expect(rehearsal.commands).toEqual([
      expect.objectContaining({ stepId: 'probe', outputSource: 'fixture', fixtureIndex: 0 }),
    ]);
    expect(rehearsal.staleExecFixtures).toEqual([]);
    expect(git('for-each-ref', '--format=%(refname)')).toBe(
      'refs/heads/' + git('branch', '--show-current'),
    );
    expect(worktrees()).toHaveLength(1);
  });

  it('plans commands and stubbed steps with a fresh checkout in directories that never exist', async () => {
    const { result, commands, head, git, worktrees } = await execute(
      `const test = await ctx.exec('test', ['qc-never-spawned'], { worktree: true });
    const report = await ctx.exec.json('report', ['qc-never-spawned', '--json'], {
      worktree: { base: 'HEAD' },
      schema: z.object({ passed: z.boolean() }),
    });
    const probe = await ctx.step('probe', {
      worktree: true, input: null, schema: z.string(),
      run: () => { throw new Error('the callback ran'); },
    });
    return JSON.stringify({ test: test.stdout, report, probe });`,
      (root) => readHarnessSelection('fixture:f.json', undefined, root),
      { version: 1, calls: [], exec: [{ step: 'test', stdout: 'from the rule' }] },
      { dryRun: true, stubSteps: ['probe'] },
    );
    const { rehearsal, run } = result;
    expect(JSON.parse(z.string().parse(run.output))).toEqual({
      test: 'from the rule',
      report: { passed: false },
      probe: 'dry-run:probe',
    });
    expectReadOnlyGit(commands);
    for (const id of ['test', 'report', 'probe'])
      expect(run.steps[id]?.worktree).toMatchObject({ base: head, handleId: null, commit: null });
    expect(rehearsal?.stubbedSteps).toEqual(['probe']);
    expect(rehearsal?.commands.map(({ stepId, cwd }) => [stepId, cwd])).toEqual(
      ['test', 'report'].map((id) => [id, run.steps[id]?.worktree?.path]),
    );
    for (const { cwd } of rehearsal?.commands ?? []) expect(existsSync(cwd)).toBe(false);
    expect(rehearsal?.warnings).toContainEqual(
      expect.stringContaining('Worktree effects are synthesized'),
    );
    expect(git('for-each-ref', '--format=%(refname)')).toBe(
      'refs/heads/' + git('branch', '--show-current'),
    );
    expect(worktrees()).toHaveLength(1);
  });

  const replaced = 'a'.repeat(64);
  const replace = `const receipt = await committedArtifact(ctx, 'docs/a.md', 'new', {
      ifMatch: '${replaced}',
    });
    return receipt.previousSha256 ?? 'none';`;
  const written = { version: 1, calls: [], steps: { write: { output: replaced } } };

  it('rehearses a step whose output no synthesis can make from a steps entry (#917)', async () => {
    const select = (root: string) => readHarnessSelection('fixture:f.json', undefined, root);
    const { result, git } = await execute(replace, select, written, { dryRun: true });
    expect(result.run).toMatchObject({ status: 'completed', output: replaced });
    expect(result.rehearsal).toMatchObject({ stubbedSteps: ['write'], staleStepFixtures: [] });
    expect(git('status', '--porcelain')).toBe('');
    // Without the entry the error names the place for it, and so does the refusal of the step.
    const bare = { version: 1, calls: [] };
    await expect(
      execute(replace, select, bare, { dryRun: true, stubSteps: ['write'] }),
    ).rejects.toThrow(
      'must match pattern /^[0-9a-f]{64}$/. Supply its output under \\"steps\\" in',
    );
    await expect(execute(replace, select, bare, { dryRun: true })).rejects.toThrow(
      'give its output under \\"steps\\" in the fixture file',
    );
  });

  it('refuses steps entries without --dry-run, before anything runs (#917)', async () => {
    const select = (root: string) => readHarnessSelection('fixture:f.json', undefined, root);
    await expect(
      execute(replace, select, written, { worktrees: { root: '/nowhere' } }),
    ).rejects.toThrow(
      'The fixture file has steps entries (write), which stub local steps and so require --dry-run.',
    );
  });

  it('answers a command on a real worktree from its fixture without --dry-run', async () => {
    const cache = await realpath(await mkdtemp(join(tmpdir(), 'choir-rehearsal-cache-')));
    roots.push(cache);
    // As above, one exec rule under commands: fixture proves that no Git command needed a rule.
    const { result, commands, head, root, worktrees } = await execute(
      `const tree = await ctx.worktree('tree');
    const { stdout } = await ctx.exec('probe', ['qc-never-spawned', 'status'], { worktree: tree });
    const checkout = await ctx.step('checkout', {
      input: tree.path,
      schema: z.boolean(),
      run: async () => (await import('node:fs')).existsSync(tree.path + '/workflow.ts'),
    });
    return JSON.stringify({ stdout, checkout, base: tree.base, path: tree.path });`,
      (directory) => readHarnessSelection('fixture:f.json', undefined, directory),
      {
        version: 1,
        calls: [],
        exec: [{ step: 'probe', stdout: 'from the rule' }],
        commands: 'fixture',
      },
      { worktrees: { root: cache } },
    );
    expect(result.rehearsal).toBeUndefined();
    expect(result.run).toMatchObject({ status: 'completed', harness: { kind: 'fixture' } });
    const output = JSON.parse(z.string().parse(result.run.output)) as { path: string };
    expect(output).toMatchObject({ stdout: 'from the rule', checkout: true, base: head });
    expect(output.path.startsWith(join(cache, '/'))).toBe(true);
    // The injected runner saw only Git, which really created the checkout; the command never
    // reached it.
    expect(new Set(commands.map(([program]) => program))).toEqual(new Set(['git']));
    expect(commands.some((argv) => argv.includes('worktree') && argv.includes('add'))).toBe(true);
    // Completion removes the checkout, as for any run.
    expect(existsSync(output.path)).toBe(false);
    expect(worktrees()).toEqual([`worktree ${root}`]);
  });
});

// Same loader compile as the suite above; measured: 6.4 s alone for the nine cases (2.1 s the slowest).
describe('dry-run commands from callbacks and observers', { timeout: 40_000 }, () => {
  const innerRun = `async run(ctx, input) {
    const snapshot = await ctx.exec.json('snapshot', ['gh', 'pr', 'view', '1', '--json', 'headRefOid'], {
      schema: z.object({ headRefOid: z.string() }),
    });
    const ci = await ctx.poll('ci', {
      input: null, schema: state, every: 1, timeoutMs: 60_000,
      async observe(context) {
        const live = input.live
          ? (await context.exec.json(['gh', 'pr', 'view', '1', '--json', 'state'], { schema: state, live: true })).state
          : 'none';
        const view = await context.exec.json(['gh', 'pr', 'view', '1', '--json', 'statusCheckRollup'], { schema: state });
        return { done: true, value: { state: live + '+' + view.state } };
      },
    });
    const comment = await ctx.step('comment', {
      input: null, schema: z.unknown(),
      run: (context) => context.exec.json(['gh', 'pr', 'comment', '1', '--body', 'ok'], { schema: z.object({ url: z.string() }) }),
    });
    return { snapshot, ci, comment };
  },`;
  // A command poll: each check runs gh through the run's process runner, rehearsed like ctx.exec.
  const commandPollRun = `run: (ctx, input) => ctx.poll('ci', {
    input: null, schema: z.string(), every: 1, timeoutMs: 60_000,
    command: ['gh', 'pr', 'checks', '1', '--json', 'state'],
    output: state,
    live: input.live,
    done: (output) => ({ done: true, value: output.state }),
  }),`;
  /** A workflow whose poll observer and step callback call gh through context.exec. */
  async function project(run = innerRun): Promise<{ root: string; marker: string; file: string }> {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'choir-rehearsal-inner-')));
    roots.push(root);
    const repository = dirname(dirname(fileURLToPath(import.meta.url)));
    await writeFile(join(root, 'package.json'), '{"type":"module"}');
    await symlink(join(repository, 'node_modules'), join(root, 'node_modules'));
    const marker = join(root, 'gh-calls.log');
    await mkdir(join(root, 'bin'));
    // A fake gh that logs every invocation; a real spawn is visible as a marker line.
    await writeFile(
      join(root, 'bin', 'gh'),
      `#!/bin/sh\necho "$*" >> ${JSON.stringify(marker)}\necho '{"state":"LIVE"}'\n`,
      { mode: 0o755 },
    );
    const file = join(root, 'workflow.ts');
    await writeFile(
      file,
      `import { defineWorkflow, z } from ${JSON.stringify(join(repository, 'src/index.js'))};
import { assertClean } from ${JSON.stringify(join(repository, 'src/std/exec.js'))};
const state = z.object({ state: z.string() });
export default defineWorkflow({
  name: 'dry-inner', version: '1', input: z.object({ live: z.boolean() }), output: z.unknown(),
  ${run}
});
`,
    );
    return { root, marker, file };
  }

  async function rehearse(
    live: boolean,
    run = innerRun,
    harness?: HarnessSelection,
    prepare?: (root: string) => Promise<void>,
  ) {
    const { root, marker, file } = await project(run);
    await prepare?.(root);
    vi.stubEnv('PATH', `${join(root, 'bin')}:${process.env['PATH'] ?? ''}`);
    const analysis = analyzeTypecheckEntrypoint(file, root);
    if (!analysis.ok) throw new Error('invalid workflow fixture');
    const commands: string[][] = [];
    const native = new NodeProcessRunner();
    const spy: ProcessRunner = {
      run: (request, invocation) => {
        commands.push(Array.isArray(request.command) ? [...(request.command as string[])] : []);
        return native.run(request, invocation);
      },
    };
    try {
      const result = await new WorkflowExecutor({
        typecheckCache,
        logger: new ThresholdLogger('silent', () => undefined),
        processRunner: spy,
      }).execute({
        kind: 'workflow.execute',
        typecheck: analysis.plan,
        runId: 'dry',
        stateDir: join(root, 'state'),
        cwd: root,
        input: { live },
        resume: false,
        harness: harness ?? { kind: 'cli', config: {} },
        dryRun: true,
      });
      if (result.kind !== 'workflow.run.result' || !result.rehearsal)
        throw new Error(JSON.stringify(result));
      const spawned = await readFile(marker, 'utf8').catch(() => null);
      return { result, rehearsal: result.rehearsal, commands, spawned };
    } finally {
      vi.unstubAllEnvs();
    }
  }

  it('spawns no gh and lists every command, the inner ones with parentStepId', async () => {
    const { rehearsal, commands, spawned } = await rehearse(false);
    expect(spawned).toBeNull();
    expect(commands.filter((argv) => argv[0] !== 'git')).toEqual([]);
    expect(rehearsal.commands).toEqual([
      expect.objectContaining({
        stepId: 'snapshot',
        parentStepId: null,
        outputSource: 'synthesized',
        command: ['gh', 'pr', 'view', '1', '--json', 'headRefOid'],
      }),
      expect.objectContaining({
        stepId: 'ci',
        parentStepId: 'ci',
        outputSource: 'synthesized',
        command: ['gh', 'pr', 'view', '1', '--json', 'statusCheckRollup'],
      }),
      expect.objectContaining({
        stepId: 'comment',
        parentStepId: 'comment',
        outputSource: 'synthesized',
        command: ['gh', 'pr', 'comment', '1', '--body', 'ok'],
      }),
    ]);
    expect(rehearsal.warnings).toContainEqual(
      expect.stringContaining('except a command declared live: true, which runs for real'),
    );
  });

  it('runs an observer command with live: true for real and reports it as live', async () => {
    const { result, rehearsal, commands, spawned } = await rehearse(true);
    expect(spawned).toBe('pr view 1 --json state\n');
    expect(commands.filter((argv) => argv[0] !== 'git')).toEqual([
      ['gh', 'pr', 'view', '1', '--json', 'state'],
    ]);
    expect(rehearsal.commands.map((entry) => [entry.stepId, entry.outputSource])).toEqual([
      ['snapshot', 'synthesized'],
      ['ci', 'live'],
      ['ci', 'synthesized'],
      ['comment', 'synthesized'],
    ]);
    expect(rehearsal.commands[1]).toMatchObject({
      parentStepId: 'ci',
      command: ['gh', 'pr', 'view', '1', '--json', 'state'],
      fixtureIndex: null,
      error: null,
    });
    expect(result.run.output).toMatchObject({
      ci: { value: { state: expect.stringMatching(/^LIVE\+/u) as unknown } },
    });
  });

  // The body pins the commit and fans out over a Git listing, which a synthesized stdout cannot do.
  const pinnedRun = `async run(ctx, input) {
    const read = { overflow: 'fail', live: input.live } as const;
    const base = await ctx.exec('base', ['git', 'rev-parse', 'HEAD'], read);
    const sha = z.string().regex(/^[a-f0-9]{40}$/u).parse(base.stdout.trim());
    const listed = await ctx.exec('files', ['git', 'ls-files', '--', 'docs'], read);
    const files = listed.stdout.split('\\n').filter(Boolean);
    for (const [index, file] of files.entries())
      await ctx.exec(ctx.id('audit', index), ['gh', 'audit', file]);
    return { sha, files };
  },`;

  /** Make `root` a repository whose one commit holds `docs`, and return the commit. */
  const commitDocs = async (root: string) => {
    const git = (...args: string[]) =>
      childProcess.execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
        cwd: root,
        encoding: 'utf8',
      });
    await mkdir(join(root, 'docs'));
    for (const name of ['a.md', 'b.md', 'c.md']) await writeFile(join(root, 'docs', name), name);
    git('init', '--quiet');
    git('add', 'docs');
    git('commit', '--quiet', '-m', 'docs');
    return git('rev-parse', 'HEAD').trim();
  };

  it('fails std.exec.assertClean in a changed checkout, unless it is told not to look (#929)', async () => {
    const checked = `async run(ctx, input) {
      await assertClean(ctx, 'clean', { allowUntracked: true, ...(input.live ? {} : { live: false }) });
      return null;
    },`;
    const changed = async (root: string) => {
      await commitDocs(root);
      await writeFile(join(root, 'docs', 'b.md'), 'edited');
    };
    await expect(rehearse(true, checked, undefined, changed)).rejects.toThrow(
      'Expected a clean working tree (clean): 1 changed path: M docs/b.md. Commit or discard it',
    );
    const status = [
      'git',
      '-c',
      'status.renames=false',
      '--no-optional-locks',
      'status',
      '--porcelain=v1',
      '--untracked-files=no',
    ];
    const entry = { stepId: 'clean', parentStepId: 'clean', command: status };
    const clean = await rehearse(true, checked, undefined, async (root) => {
      await commitDocs(root);
    });
    expect(clean.result.run.status).toBe('completed');
    expect(clean.commands).toEqual([status]);
    expect(clean.rehearsal.commands).toMatchObject([{ ...entry, outputSource: 'live' }]);
    const unread = await rehearse(false, checked, undefined, changed);
    expect(unread.result.run.status).toBe('completed');
    expect(unread.commands).toEqual([]);
    expect(unread.rehearsal.commands).toMatchObject([{ ...entry, outputSource: 'synthesized' }]);
  });

  it('fetches nothing for std.exec.assertClean in a partial clone, or in a submodule that is one', async () => {
    const git = (cwd: string, ...args: string[]) =>
      childProcess.execFileSync(
        'git',
        ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'protocol.file.allow=always', ...args],
        { cwd, stdio: 'pipe' },
      );
    const objects = async (repository: string) =>
      (await readdir(join(repository, '.git', 'objects'), { recursive: true })).sort();
    const before = new Map<string, string[]>();
    const checked = `async run(ctx) {
      await assertClean(ctx, 'clean', { allowUntracked: true, cwd: 'clone' });
      return null;
    },`;
    const partial = async (root: string) => {
      const [upstream, clone] = [join(root, 'upstream'), join(root, 'clone')];
      const url = pathToFileURL(upstream).href;
      await mkdir(join(upstream, 'docs'), { recursive: true });
      const text = Array.from({ length: 40 }, (_, line) => `line ${String(line)}\n`).join('');
      await writeFile(join(upstream, 'docs', 'a.md'), text);
      git(upstream, 'init', '--quiet');
      git(upstream, 'config', 'uploadpack.allowFilter', 'true');
      git(upstream, 'add', 'docs');
      git(upstream, 'commit', '--quiet', '-m', 'one');
      git(upstream, 'mv', 'docs', 'pages');
      await writeFile(join(upstream, 'pages', 'a.md'), `${text}more\n`);
      git(upstream, 'commit', '--quiet', '-am', 'two');
      git(root, 'clone', '--quiet', '--filter=blob:none', url, clone);
      git(clone, 'clone', '--quiet', '--filter=blob:none', url, 'sub');
      git(clone, 'submodule', '--quiet', 'add', url, './sub');
      // The index now renames a file whose old content was never fetched.
      for (const repository of [clone, join(clone, 'sub')]) {
        git(repository, 'reset', '--quiet', '--soft', 'HEAD~1');
        before.set(repository, await objects(repository));
      }
    };
    await expect(rehearse(true, checked, undefined, partial)).rejects.toThrow(
      '4 changed paths: A  .gitmodules; D  docs/a.md; A  pages/a.md; AM sub. ',
    );
    expect(before.size).toBe(2);
    for (const [repository, listed] of before) expect(await objects(repository)).toEqual(listed);
  });

  it('runs a body command with live: true for real, so the fan-out has the real size (#793)', async () => {
    let head = '';
    const inRepository = async (root: string) => {
      head = await commitDocs(root);
    };
    const { result, rehearsal, commands, spawned } = await rehearse(
      true,
      pinnedRun,
      undefined,
      inRepository,
    );
    expect(result.run.output).toEqual({
      sha: head,
      files: ['docs/a.md', 'docs/b.md', 'docs/c.md'],
    });
    expect(commands).toEqual([
      ['git', 'rev-parse', 'HEAD'],
      ['git', 'ls-files', '--', 'docs'],
    ]);
    expect(spawned).toBeNull();
    expect(
      rehearsal.commands.map((entry) => [entry.stepId, entry.parentStepId, entry.outputSource]),
    ).toEqual([
      ['base', null, 'live'],
      ['files', null, 'live'],
      ['audit/0', null, 'synthesized'],
      ['audit/1', null, 'synthesized'],
      ['audit/2', null, 'synthesized'],
    ]);
    // Without the declaration nothing runs, and the empty stdout is not a commit ID.
    await expect(rehearse(false, pinnedRun, undefined, inRepository)).rejects.toThrow(
      'invalid_format',
    );
  });

  it('rehearses a command poll without spawning gh and lists each check under the wait', async () => {
    const { result, rehearsal, commands, spawned } = await rehearse(false, commandPollRun);
    expect(spawned).toBeNull();
    expect(commands.filter((argv) => argv[0] !== 'git')).toEqual([]);
    const outcome = result.run.output as { by: string; checks: number };
    expect(outcome).toMatchObject({ by: 'poll' });
    expect(rehearsal.commands).toHaveLength(outcome.checks);
    expect(rehearsal.commands).toEqual([
      expect.objectContaining({
        stepId: 'ci',
        parentStepId: 'ci',
        outputSource: 'synthesized',
        command: ['gh', 'pr', 'checks', '1', '--json', 'state'],
      }),
    ]);
  });

  it('runs a command poll with live: true for real and reports it as live', async () => {
    const { result, rehearsal, commands, spawned } = await rehearse(true, commandPollRun);
    expect(spawned).toBe('pr checks 1 --json state\n');
    expect(commands.filter((argv) => argv[0] !== 'git')).toEqual([
      ['gh', 'pr', 'checks', '1', '--json', 'state'],
    ]);
    expect(rehearsal.commands).toEqual([
      expect.objectContaining({ stepId: 'ci', parentStepId: 'ci', outputSource: 'live' }),
    ]);
    expect(result.run.output).toMatchObject({ by: 'poll', value: 'LIVE', checks: 1 });
  });

  /** A command poll that is terminal only when `terminal` holds for its output and previous checks. */
  const checksPollRun = (terminal: string) => `run: (ctx, input) => ctx.poll('ci', {
    input: null, schema: z.string(), every: 1, timeoutMs: 60_000,
    command: ['gh', 'pr', 'checks', '1', '--json', 'state'],
    output: state,
    live: input.live,
    done: (output, previous) => (${terminal}) ? { done: true, value: output.state } : { done: false },
  }),`;
  const ciEntry = (outputSource: string): unknown =>
    expect.objectContaining({
      stepId: 'ci',
      parentStepId: 'ci',
      outputSource,
      command: ['gh', 'pr', 'checks', '1', '--json', 'state'],
    });

  it('rehearses a command poll that turns terminal on its second check, the same every run', async () => {
    const outcomes: unknown[] = [];
    for (let run = 0; run < 3; run++) {
      const { result, rehearsal, spawned } = await rehearse(
        false,
        checksPollRun('previous.checks > 0'),
      );
      expect(spawned).toBeNull();
      expect(result.run.status).toBe('completed');
      expect(rehearsal.commands).toEqual([ciEntry('synthesized'), ciEntry('synthesized')]);
      // `at` is the real clock's; the rest of the outcome must agree across runs.
      outcomes.push({ ...(result.run.output as object), at: null });
    }
    expect(outcomes[0]).toMatchObject({ by: 'poll', checks: 2 });
    expect(outcomes[1]).toEqual(outcomes[0]);
    expect(outcomes[2]).toEqual(outcomes[0]);
  });

  it('runs both checks of a live: true command poll for real', async () => {
    const { result, rehearsal, commands, spawned } = await rehearse(
      true,
      checksPollRun('previous.checks > 0'),
    );
    expect(spawned).toBe('pr checks 1 --json state\npr checks 1 --json state\n');
    expect(commands.filter((argv) => argv[0] !== 'git')).toHaveLength(2);
    expect(rehearsal.commands).toEqual([ciEntry('live'), ciEntry('live')]);
    expect(result.run.output).toMatchObject({ by: 'poll', value: 'LIVE', checks: 2 });
  });

  it('answers each rehearsed check of a command poll from exec fixture rules by call', async () => {
    const rule = (call: number, value: string) => ({
      step: 'ci',
      argvPrefix: ['gh', 'pr', 'checks'],
      call,
      json: { state: value },
    });
    const { result, rehearsal } = await rehearse(
      false,
      checksPollRun("output.state !== 'pending'"),
      {
        kind: 'fixture',
        config: {},
        fixtures: parseHarnessFixtures({
          version: 1,
          calls: [],
          exec: [rule(1, 'pending'), rule(2, 'success')],
        }),
      },
    );
    expect(result.run.output).toMatchObject({ by: 'poll', value: 'success', checks: 2 });
    expect(rehearsal.commands.map((entry) => [entry.outputSource, entry.fixtureIndex])).toEqual([
      ['fixture', 0],
      ['fixture', 1],
    ]);
    expect(rehearsal.staleExecFixtures).toEqual([]);
  });

  it('rehearses an observer poll with one context.exec per check', async () => {
    const observerRun = `run: (ctx) => ctx.poll('ci', {
      input: null, schema: z.string(), every: 1, timeoutMs: 60_000,
      async observe(context) {
        const view = await context.exec.json(['gh', 'pr', 'checks', '1', '--json', 'state'], { schema: state });
        return context.previous.checks === 0 ? { done: false } : { done: true, value: view.state };
      },
    }),`;
    const outcomes: unknown[] = [];
    for (let run = 0; run < 3; run++) {
      const { result, rehearsal } = await rehearse(false, observerRun);
      expect(rehearsal.commands).toEqual([ciEntry('synthesized'), ciEntry('synthesized')]);
      // `at` is the real clock's; the rest of the outcome must agree across runs.
      outcomes.push({ ...(result.run.output as object), at: null });
    }
    expect(outcomes[0]).toMatchObject({ by: 'poll', checks: 2 });
    expect(outcomes[1]).toEqual(outcomes[0]);
    expect(outcomes[2]).toEqual(outcomes[0]);
  });

  it('stops a never-terminal poll at the rehearsal limit with a note', async () => {
    const { result, rehearsal } = await rehearse(false, checksPollRun('false'));
    expect(result.run.status).toBe('suspended');
    expect(result.run.steps['ci']?.wait?.checks).toBe(5);
    expect(rehearsal.commands).toEqual(Array.from({ length: 5 }, () => ciEntry('synthesized')));
    const limit = rehearsal.warnings.findIndex((warning) =>
      warning.startsWith('Wait ci: its poll was still nonterminal after 5 rehearsed checks'),
    );
    expect(limit).toBeGreaterThanOrEqual(0);
    expect(
      rehearsal.warnings.indexOf(
        'Rehearsal stopped at an unresolved external wait. Temporary state is removed; start a real run to keep polling or resume later.',
      ),
    ).toBeGreaterThan(limit);
  });
});
