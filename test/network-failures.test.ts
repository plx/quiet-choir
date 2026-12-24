// The kind `network` (#950): a connection that a program could not make, or lost before the answer.
// It says nothing about the work, so it is tried again and never saved as a final failure. What the
// programs print is in test/stream-protocol.test.ts and in the captures of test/fixtures/harness/.
import { chmod, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect } from 'vitest';
import {
  CliHarness,
  defineWorkflow,
  HarnessError,
  readRun,
  z,
  type Harness,
  type WorkflowContext,
} from '../src/index.js';
import { patterns } from '../src/std/index.js';
import { testInvocation } from './harness-invocation.js';
import { cappedHang } from './setup/hang.js';
import { it, type RunScope } from './setup/state-dir.js';

const started = { type: 'thread.started', thread_id: 'thread' };
/** What Codex 0.157.1, 0.160.0 and 0.180.0 print about every ten to 120 seconds without a network. */
const waiting = {
  type: 'error',
  message: 'Reconnecting... waiting for network (Connection failed: error sending request)',
};
const item = { type: 'item.completed', item: { type: 'agent_message', text: 'done' } };

/** A Codex that prints `events` and then hangs. */
async function hangingCodex(directory: string, events: readonly unknown[]): Promise<CliHarness> {
  const codexBinary = join(directory, 'codex');
  await writeFile(
    codexBinary,
    `#!${process.execPath}\nif (process.argv.includes('--version')) { console.log('fake 0.180.0'); process.exit(); }\nprocess.stdout.write(${JSON.stringify(events.map((event) => `${JSON.stringify(event)}\n`).join(''))}); ${cappedHang}\n`,
  );
  await chmod(codexBinary, 0o700);
  return new CliHarness({ codexBinary, killGraceMs: 20 });
}

describe('a Codex that a time limit stops', () => {
  it.for([
    ['its deadline', { timeoutMs: 1500 }, 'exceeded its 1500ms deadline.'],
    ['its idle deadline', { idleTimeoutMs: 1500 }, 'produced no output for 1500ms'],
  ] as const)(
    'has kind network when it was waiting for the network at %s',
    async ([, limit, message], { stateDir }) => {
      const harness = await hangingCodex(stateDir, [started, waiting, waiting]);
      const error: unknown = await harness
        .invoke(
          {
            harness: 'codex',
            options: { prompt: 'x', ...limit },
            cwd: stateDir,
            outputSchema: null,
          },
          testInvocation(),
        )
        .catch((cause: unknown) => cause);
      expect(error).toBeInstanceOf(HarnessError);
      expect(error).toMatchObject({
        kind: 'network',
        sessionId: 'thread',
        usage: null,
        diagnostics: { toolUses: 0, finishedItems: 0 },
      });
      expect(String(error)).toContain(message);
      expect(String(error)).toContain('codex was waiting for the network.');
    },
  );

  it('keeps kind timeout when it went on after it had waited', async ({ stateDir }) => {
    const harness = await hangingCodex(stateDir, [started, waiting, item]);
    await expect(
      harness.invoke(
        {
          harness: 'codex',
          options: { prompt: 'x', timeoutMs: 1500 },
          cwd: stateDir,
          outputSchema: null,
        },
        testInvocation(),
      ),
    ).rejects.toMatchObject({ code: 'ETIMEDOUT' });
  });
});

describe('a call that lost its connection', () => {
  /** An adapter whose first `lost` sessions lose their connection before any work. */
  function agent(lost: number): Harness & { readonly prompts: string[] } {
    const prompts: string[] = [];
    return {
      prompts,
      invoke(request) {
        prompts.push(request.options.prompt);
        if (prompts.length > lost)
          return Promise.resolve({
            text: 'ok',
            sessionId: null,
            usage: { inputTokens: 1, outputTokens: 1, costUsd: 1 },
          });
        return Promise.reject(
          new HarnessError({
            harness: 'claude',
            kind: 'network',
            exit: { code: 1, signal: null },
            failure: null,
            reason: 'API Error: No internet route',
            stderr: '',
            stdout: '',
            usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
          }),
        );
      },
    };
  }
  const workflow = (body: (ctx: WorkflowContext) => Promise<unknown>) =>
    defineWorkflow({
      name: 'network',
      version: '1',
      input: z.null(),
      output: z.unknown(),
      run: body,
    });
  const start = (
    runs: RunScope,
    stateDir: string,
    harness: Harness,
    body: (ctx: WorkflowContext) => Promise<unknown>,
    resume = false,
  ) => runs.run(workflow(body), { runId: 'run', stateDir, input: null, harness, resume });

  it("is tried again under on: ['transient']", async ({ stateDir, runs }) => {
    const harness = agent(1);
    const { output, steps } = await start(runs, stateDir, harness, async (ctx) => {
      const retry = { maxAttempts: 2, delayMs: 0, on: ['transient'] as const };
      return (await ctx.claude.text('ask', { prompt: 'ask', retry })).output;
    });
    expect(output).toBe('ok');
    expect(steps['ask']?.attemptHistory?.map(({ errorKind }) => errorKind)).toEqual([
      'network',
      undefined,
    ]);
  });

  it('fails a map with std.patterns.throwOn, and each resume tries it again', async ({
    stateDir,
    runs,
  }) => {
    const harness = agent(5);
    const body = (ctx: WorkflowContext) =>
      ctx.map(
        'seats',
        ['one'],
        { concurrency: 1, onError: 'return', throwOn: patterns.throwOn },
        async (prompt) => (await ctx.claude.text('ask', { prompt })).output,
      );
    // Five sessions without any work, which is more than a step may have of those that count.
    for (const resume of [false, true, true, true, true])
      await expect(start(runs, stateDir, harness, body, resume)).rejects.toThrow('No internet');
    const failed = await readRun({ stateDir, runId: 'run' });
    expect(failed).toMatchObject({
      rootCause: { stepId: 'seats/0/ask', errorKind: 'network' },
      recoveryHint:
        'Resume with --resume once the cause is fixed or has passed; completed steps are reused and the failed step runs again.',
    });
    expect(failed.budgetStop).toBeUndefined();
    const { output } = await start(runs, stateDir, harness, body, true);
    expect(output).toEqual([{ ok: true, value: 'ok' }]);
    expect(harness.prompts).toHaveLength(6);
  });
});
