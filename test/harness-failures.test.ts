import { WorkflowRunError } from '../src/index.js';
import { testInvocation } from './harness-invocation.js';
import { chmod, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { CliHarness, HarnessError, defineWorkflow, readRun, runWorkflow, z } from '../src/index.js';
import type {
  AgentClient,
  ClaudeOptions,
  CodexOptions,
  HarnessRequestInput,
} from '../src/index.js';
import { parseCodex } from '../src/harnesses/protocol.js';
import { errorKindSchema } from '../src/workflow/runtime/step-error.js';
import { it as isolated } from './setup/state-dir.js';

const directories: string[] = [];
const signal = new AbortController().signal;
const captureSchema = z
  .object({
    provider: z.enum(['claude', 'codex']),
    version: z.string(),
    code: z.number(),
    stdout: z.string(),
    stderr: z.string(),
    structured: z.boolean(),
    expected: z.object({
      reason: z.string(),
      terminalReason: z.string().nullable(),
      apiStatus: z.number().nullable(),
      kind: errorKindSchema,
    }),
  })
  .transform(({ provider, ...capture }) => ({ ...capture, harness: provider }));
const fixtureDirectory = new URL('./fixtures/harness/', import.meta.url);
const captures = await Promise.all(
  (await readdir(fixtureDirectory))
    .filter(
      (name) =>
        name.endsWith('.json') &&
        !name.endsWith('-success.json') &&
        !name.endsWith('-checkpoint.json'),
    )
    .map(async (name) => ({
      name,
      ...captureSchema.parse(JSON.parse(await readFile(new URL(name, fixtureDirectory), 'utf8'))),
    })),
);

async function binaryFor(
  stdout: string,
  stderr = '',
  code = 1,
): Promise<{ directory: string; binary: string }> {
  const directory = await mkdtemp(join(tmpdir(), 'quiet-choir-failures-'));
  directories.push(directory);
  const binary = join(directory, 'agent');
  await writeFile(
    binary,
    `#!${process.execPath}\nprocess.stdout.write(${JSON.stringify(stdout)}); process.stderr.write(${JSON.stringify(stderr)}); process.exitCode = ${String(code)};`,
  );
  await chmod(binary, 0o700);
  return { directory, binary };
}

function request(provider: 'claude' | 'codex'): HarnessRequestInput {
  return {
    harness: provider,
    options: { prompt: 'fixture' },
    outputSchema: null,
    cwd: process.cwd(),
  };
}

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(
    directories.splice(0).map(async (directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe('captured exit-1 failures', () => {
  it.each(captures)(
    'persists diagnostics and attempt usage from $name ($version)',
    async (capture) => {
      const directory = await mkdtemp(join(tmpdir(), 'quiet-choir-captured-cli-'));
      directories.push(directory);
      const binary = fileURLToPath(new URL(`./bin/fake-${capture.harness}.mjs`, import.meta.url));
      vi.stubEnv('QUIET_CHOIR_FAKE_SCENARIO', capture.name.replace(/\.json$/u, ''));
      const harness = new CliHarness({ claudeBinary: binary, codexBinary: binary });
      const definition = defineWorkflow({
        name: 'failure-capture',
        version: '1',
        input: z.null(),
        output: z.string(),
        async run(ctx) {
          const client: AgentClient<ClaudeOptions | CodexOptions> = ctx[capture.harness];
          if (capture.structured)
            return (
              await client.object('agent', {
                prompt: 'fixture',
                schema: z.object({ answer: z.string() }),
              })
            ).output.answer;
          return (await client.text('agent', { prompt: 'fixture' })).output;
        },
      });
      const options = {
        runId: 'capture',
        stateDir: directory,
        input: null,
        harness,
        // Two equal failures in a row would end the step before the last resume.
        maxStepAgentAttempts: null,
      };
      for (const resume of [false, true]) {
        const failure: unknown = await runWorkflow(definition, { ...options, resume }).catch(
          (error: unknown) => error,
        );
        expect(failure).toBeInstanceOf(WorkflowRunError);
        if (!(failure instanceof WorkflowRunError)) throw failure;
        const error = failure.cause;
        expect(failure.stepId).toBe('agent');
        expect(error).toBeInstanceOf(HarnessError);
        if (!(error instanceof HarnessError)) throw new Error('Expected HarnessError');
        expect(error.message).toContain(capture.expected.reason);
        expect(error.message).toContain('[exit code 1]');
        expect(error.exit).toEqual({ code: 1, signal: null });
        expect(error.failure).toMatchObject({
          terminalReason: capture.expected.terminalReason,
          apiStatus: capture.expected.apiStatus,
        });
        if (capture.expected.terminalReason)
          expect(error.message).toContain(capture.expected.terminalReason);
        if (capture.expected.apiStatus)
          expect(error.message).toContain(`HTTP ${String(capture.expected.apiStatus)}`);
        expect(error.failure?.reason).not.toMatch(/^Reconnecting/u);
        expect(error.kind).toBe(capture.expected.kind);
        if (capture.name === 'claude-auth.json') expect(error.message).not.toContain('success');
        expect(error.stderrTail).toBe(capture.stderr.trim().slice(-1024));
        const saved = await readRun({ stateDir: directory, runId: 'capture' });
        expect(saved.steps['agent']?.error).toBe(error.message);
        expect(saved.steps['agent']?.failedAttempts).toHaveLength(resume ? 2 : 1);
        expect(saved.steps['agent']?.attemptHistory?.at(-1)?.errorKind).toBe(capture.expected.kind);
        expect(saved.rootCause).toMatchObject({
          stepId: 'agent',
          errorKind: capture.expected.kind,
        });
        expect(saved.steps['agent']?.failedAttempts?.at(-1)).toEqual({
          attempt: resume ? 2 : 1,
          sessionId: error.sessionId,
          usage: error.usage,
        });
        if (capture.harness === 'claude') {
          const raw = z
            .object({
              usage: z.json(),
              modelUsage: z.record(
                z.string(),
                z.object({
                  inputTokens: z.number(),
                  cacheReadInputTokens: z.number(),
                  cacheCreationInputTokens: z.number(),
                  outputTokens: z.number(),
                }),
              ),
              total_cost_usd: z.number(),
            })
            .parse(JSON.parse(capture.stdout));
          const models = Object.values(raw.modelUsage);
          expect(error.usage).toMatchObject({
            inputTokens: models.length
              ? models.reduce(
                  (sum, model) =>
                    sum +
                    model.inputTokens +
                    model.cacheReadInputTokens +
                    model.cacheCreationInputTokens,
                  0,
                )
              : null,
            outputTokens: models.length
              ? models.reduce((sum, model) => sum + model.outputTokens, 0)
              : null,
            costUsd: raw.total_cost_usd,
            reported: { usage: raw.usage },
          });
        } else expect(error.usage).toBeNull();
      }
      const completed = await runWorkflow(definition, {
        ...options,
        resume: true,
        allowHarnessChange: true,
        harness: {
          invoke() {
            return Promise.resolve({
              text: capture.structured ? '{"answer":"recovered"}' : 'recovered',
              sessionId: null,
              usage: { inputTokens: 1, outputTokens: 1, costUsd: null },
            });
          },
        },
      });
      expect(completed.output).toBe('recovered');
      expect(completed.steps['agent']?.failedAttempts).toHaveLength(2);
    },
  );
});

it('prefers terminal failure text over unrelated stderr and bounds diagnostic tails', async () => {
  const { binary } = await binaryFor(
    JSON.stringify({
      type: 'result',
      subtype: 'error_max_turns',
      errors: ['turn limit'],
      is_error: true,
    }),
    'irrelevant MCP log '.repeat(1000),
  );
  const error: unknown = await new CliHarness({ claudeBinary: binary })
    .invoke(request('claude'), testInvocation(signal))
    .catch((error: unknown) => error);
  expect(error).toBeInstanceOf(HarnessError);
  if (!(error instanceof HarnessError)) throw new Error('Expected HarnessError');
  expect(error.message).toMatch(/^claude error_max_turns: turn limit \[exit code 1\]; stderr:/u);
  expect(error.stderrTail).toHaveLength(1024);
  expect(error.stdoutTail).toBe('');
});

it.each(['', 'not-json'.repeat(1000)])(
  'reports an unusable stdout protocol with both bounded tails',
  async (stdout) => {
    const { binary } = await binaryFor(stdout, 'stderr'.repeat(1000), 9);
    const error: unknown = await new CliHarness({ codexBinary: binary })
      .invoke(request('codex'), testInvocation(signal))
      .catch((error: unknown) => error);
    expect(error).toBeInstanceOf(HarnessError);
    if (!(error instanceof HarnessError)) throw new Error('Expected HarnessError');
    expect(error.exit.code).toBe(9);
    expect(error.message).toContain('exit code 9');
    if (stdout === '') expect(error.message).toContain('no protocol output');
    expect(error.failure).toBeNull();
    expect(error.usage).toBeNull();
    expect(error.stderrTail).toHaveLength(1024);
    expect(error.stdoutTail).toBe(stdout.slice(-1024));
  },
);

it.each([
  { stdout: '{"type":"thread.started","thread_id":"t-1"}\n', sawProtocol: true },
  { stdout: '\n\n', sawProtocol: false },
])('reserves "no protocol output" for silent stdout ($stdout)', async ({ stdout, sawProtocol }) => {
  const { binary } = await binaryFor(stdout, '', 9);
  const error: unknown = await new CliHarness({ codexBinary: binary })
    .invoke(request('codex'), testInvocation(signal))
    .catch((error: unknown) => error);
  expect(error).toBeInstanceOf(HarnessError);
  if (!(error instanceof HarnessError)) throw new Error('Expected HarnessError');
  expect(error.message).toContain('exit code 9');
  if (sawProtocol) {
    expect(error.message).not.toContain('no protocol output');
    // Early session evidence survives the failed turn.
    expect(error.sessionId).toBe('t-1');
  } else expect(error.message).toContain('no protocol output');
});

it.each([0, 1])('fails a protocol error on exit %s without quoting plain text', async (code) => {
  const { binary } = await binaryFor(
    '{"type":"result","subtype":"success","is_error":true,"result":"auth expired"}',
    '',
    code,
  );
  await expect(
    new CliHarness({ claudeBinary: binary }).invoke(request('claude'), testInvocation(signal)),
  ).rejects.toThrow(`claude error: auth expired [exit code ${String(code)}]`);
});

it('retains usage when a success envelope is followed by a nonzero exit', async () => {
  const { binary } = await binaryFor(
    '{"type":"result","subtype":"success","result":"done","session_id":"session","usage":{"input_tokens":4,"output_tokens":2},"total_cost_usd":0.01}',
  );
  await expect(
    new CliHarness({ claudeBinary: binary }).invoke(request('claude'), testInvocation(signal)),
  ).rejects.toMatchObject({
    name: 'HarnessError',
    exit: { code: 1, signal: null },
    failure: null,
    sessionId: 'session',
    usage: {
      inputTokens: null,
      outputTokens: null,
      costUsd: 0.01,
      reported: { usage: { input_tokens: 4, output_tokens: 2 } },
    },
  });
});

it('prefers turn.failed and unwraps nested API errors without trusting reconnect notices', () => {
  expect(
    parseCodex(
      [
        { type: 'error', message: 'Reconnecting... 1/3' },
        {
          type: 'turn.failed',
          error: { message: JSON.stringify({ status: 429, error: { message: 'quota exceeded' } }) },
          usage: { input_tokens: 2, output_tokens: 1 },
        },
        { type: 'error', message: 'unrelated later notice' },
      ]
        .map((event) => JSON.stringify(event))
        .join('\n'),
    ),
  ).toMatchObject({
    kind: 'failure',
    failure: {
      reason: 'quota exceeded; notices: Reconnecting... 1/3; unrelated later notice',
      subtype: 'turn.failed',
      apiStatus: 429,
      usage: { inputTokens: 2, outputTokens: 1, costUsd: null },
    },
  });
  expect(parseCodex('{"type":"error","message":"Reconnecting... 1/3"}')).toMatchObject({
    kind: 'failure',
    failure: {
      reason:
        'Codex output ended without turn.completed; the call may have been interrupted.; notices: Reconnecting... 1/3',
    },
  });
});

isolated(
  "saves the answer that Claude's own structured output refused last, and does not retry it unless told to",
  async ({ stateDir, runs }) => {
    const { stdout } = z
      .object({ stdout: z.string() })
      .parse(
        JSON.parse(
          await readFile(
            new URL('./fixtures/harness-stream/claude-structured-retries.json', import.meta.url),
            'utf8',
          ),
        ),
      );
    const { binary } = await binaryFor(stdout);
    const run = async (runId: string, on?: readonly ['schema']) => {
      const definition = defineWorkflow({
        name: 'structured-retries',
        version: '1',
        input: z.null(),
        output: z.null(),
        async run(ctx) {
          await ctx.claude.value('agent', {
            prompt: 'fixture',
            schema: z.object({ answer: z.string() }),
            answerBy: 'native',
            retry: { maxAttempts: 2, delayMs: 0, ...(on === undefined ? {} : { on }) },
          });
          return null;
        },
      });
      const options = { runId, stateDir, input: null };
      const harness = new CliHarness({ claudeBinary: binary });
      await expect(runs.run(definition, { ...options, harness })).rejects.toThrow(
        '/answer: must be string',
      );
      return (await readRun(options)).steps['agent']?.attemptHistory ?? [];
    };
    const [only, ...others] = await run('once');
    expect(others).toEqual([]);
    expect(only).toMatchObject({ errorKind: 'schema', response: '{"answer":42}' });
    expect(only?.usage?.costUsd).toBeGreaterThan(0);
    expect(await run('twice', ['schema'])).toHaveLength(2);
  },
);

isolated(
  'tells a Codex rate limit before any work from one after a finished item',
  async ({ stateDir, runs }) => {
    const line = (event: object) => `${JSON.stringify(event)}\n`;
    const finished = (type: string) =>
      line({ type: 'item.completed', item: { id: type, type, text: 'x', message: 'x' } });
    const limited =
      line({ type: 'thread.started', thread_id: 't' }) +
      // Codex reports a notice of its own as an item too.
      finished('error');
    const failed = line({ type: 'turn.failed', error: { message: 'Rate limit exceeded (fake)' } });
    const sessions = async (runId: string, stdout: string) => {
      const { binary } = await binaryFor(stdout);
      const definition = defineWorkflow({
        name: 'codex-limit',
        version: '1',
        input: z.null(),
        output: z.null(),
        async run(ctx) {
          await ctx.codex.text('agent', { prompt: 'fixture' });
          return null;
        },
      });
      const options = { runId, stateDir };
      const harness = new CliHarness({ codexBinary: binary });
      for (let n = 0; n < 4; n++)
        await expect(
          runs.run(definition, {
            ...options,
            harness,
            ...(n === 0 ? { input: null } : { resume: true }),
          }),
        ).rejects.toThrow();
      return (await readRun(options)).steps['agent']?.attemptHistory ?? [];
    };
    const before = await sessions('before', limited + failed);
    expect(before).toHaveLength(4);
    expect(before[0]).toMatchObject({ errorKind: 'rate-limit', diagnostics: { finishedItems: 0 } });
    const after = await sessions('after', limited + finished('reasoning') + failed);
    expect(after).toHaveLength(3);
    expect(after[0]).toMatchObject({ diagnostics: { finishedItems: 1, toolUses: 0 } });
  },
);
