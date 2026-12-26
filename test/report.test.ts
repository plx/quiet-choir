// The report tool, which typed calls answer through by default (#24): the runtime's gate, the helper
// that offers the tool, and whole calls through a fake Claude Code and a fake Codex that speak MCP to
// that helper. The real programs are checked by `npm run test:contract:report`.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, vi } from 'vitest';
import {
  ClaudeAdapter,
  CliHarness,
  ConfigurationError,
  defineHarness,
  defineRoster,
  defineWorkflow,
  FixtureHarness,
  HarnessError,
  NodeProcessRunner,
  readRun,
  z,
  type ClaudeOptions,
  type CodexOptions,
  type FixtureCall,
  type Harness,
  type HarnessInvocation,
  type JsonValue,
  type ReportPort,
  type ReportVerdict,
  type RunRecord,
} from '../src/index.js';
import {
  attachHarnessEvidence,
  reportServer,
  serveReport,
  type PromptText,
} from '../src/harness-kit.js';
import { reportHelper } from '../src/harness-kit/report-helper.js';
import { reportTools } from '../src/harness-kit/report.js';
import { planInvocation } from '../src/harnesses/invocation.js';
import { madeByMainAgent } from '../src/harnesses/native-cli.js';
import { HarnessStream } from '../src/harnesses/stream.js';
import { rootCauseErrorKind } from '../src/workflow/loader/failure-kind.js';
import { fixturesFromRun } from '../src/workflow/loader/fixtures.js';
import { RehearsalHarness } from '../src/workflow/loader/rehearsal.js';
import type { AttemptReport } from '../src/workflow/runtime/record.js';
import { ReportGate } from '../src/workflow/runtime/report-gate.js';
import { assertSynchronous, schemaJson } from '../src/workflow/runtime/schema.js';
import { it, type RunScope } from './setup/state-dir.js';

type Program = 'claude' | 'codex';
/** What a test that starts a run destructures; Vitest finds fixtures by their names there. */
interface Test {
  readonly stateDir: string;
  readonly cwd: string;
  readonly runs: RunScope;
}
const programs = ['claude', 'codex'] as const;
const Plan = z
  .object({ items: z.array(z.object({ id: z.string() })) })
  .superRefine((plan, context) => {
    plan.items.forEach((item, index) => {
      const id = `T${String(index + 1)}`;
      if (item.id !== id)
        context.addIssue({
          code: 'custom',
          path: ['items', index, 'id'],
          message: `${item.id} should be numbered ${id}`,
        });
    });
  });
const items = (...ids: string[]) => ({ items: ids.map((id) => ({ id })) });
const good = items('T1');
const usage = { inputTokens: 1, outputTokens: 1, costUsd: 0.01 };

function gate(schema: z.ZodType = Plan) {
  const record: AttemptReport = { rejected: 0 };
  const save = vi.fn(() => Promise.resolve());
  const onRefused = vi.fn();
  const judge = new ReportGate({ directory: '/nowhere', schema, record, save, onRefused });
  return { judge, record, save, onRefused };
}

describe('the gate', () => {
  it('refuses with one line per broken rule and accepts the corrected answer', async () => {
    const { judge, record, save } = gate();
    expect(await judge.submit(items('T9', 'T7'))).toEqual({
      accepted: false,
      final: false,
      message:
        'Rejected (1 of 5). Fix these and call report again:\n' +
        '- items.0.id: T9 should be numbered T1\n- items.1.id: T7 should be numbered T2',
    });
    expect(await judge.submit(good)).toEqual({
      accepted: true,
      final: true,
      message: 'Accepted. Your task is finished. End your turn now.',
    });
    expect(save).toHaveBeenCalledTimes(2);
    expect(record).toEqual({
      rejected: 1,
      accepted: { at: expect.any(String) as string, value: good },
    });
    judge.close();
  });

  it('keeps the first answer', async () => {
    const { judge, record } = gate();
    await judge.submit(good);
    for (const late of [judge.submit(items('T1', 'T2')), judge.decline('No.')])
      expect(await late).toEqual({
        accepted: true,
        final: true,
        message: 'Your first report stands. End your turn now.',
      });
    expect(judge.answer('claude', { text: '', sessionId: null })).toEqual(good);
    expect(record.declined).toBeUndefined();
    judge.close();
  });

  it('judges parallel reports one after the other', async () => {
    const { judge } = gate();
    const verdicts = await Promise.all([judge.submit(items('T9')), judge.submit(good)]);
    expect(verdicts.map(({ accepted }) => accepted)).toEqual([false, true]);
    judge.close();
  });

  it('says accepted only after the verdict was saved, and never when it was not', async () => {
    const { judge, save } = gate();
    save.mockRejectedValueOnce(new Error('disk full'));
    await expect(judge.submit(good)).rejects.toThrow('disk full');
    expect(judge.final).toBe(false);
  });

  it('ends after five refusals', async () => {
    const { judge } = gate();
    for (let count = 1; count < 5; count++)
      expect(await judge.submit(items(...Array<string>(count).fill('x')))).toMatchObject({
        final: false,
      });
    const last = await judge.submit({ items: 1 });
    expect(last).toMatchObject({ accepted: false, final: true });
    expect(last.message).toContain('Rejected (5 of 5). No more reports are read.');
    expect((await judge.submit(good)).message).toBe('No more reports are read. End your turn now.');
    expect(() => judge.answer('claude', { text: 'Bye', sessionId: null })).toThrow(z.ZodError);
    judge.close();
  });

  it('ends after three refusals in a row for the same rule at the same place', async () => {
    const { judge } = gate();
    expect((await judge.submit(items('T9'))).final).toBe(false);
    expect((await judge.submit(items('T1', 'T9'))).final).toBe(false);
    // Another wrong number at the same place is the same failure.
    expect((await judge.submit(items('T1', 'T8'))).final).toBe(false);
    expect(await judge.submit(items('T1', 'T7'))).toMatchObject({ accepted: false, final: true });
    judge.close();
  });

  it('bounds the refusal to 20 lines of 300 characters', async () => {
    const { judge } = gate(
      z.unknown().superRefine((_, context) => {
        for (let index = 0; index < 25; index++)
          context.addIssue({ code: 'custom', path: [index], message: '\u{1f600}'.repeat(400) });
      }),
    );
    const lines = (await judge.submit({})).message.split('\n').slice(1);
    expect(lines).toHaveLength(21);
    expect(lines.at(-1)).toBe('- and 5 more');
    for (const line of lines.slice(0, 20)) {
      expect(line.length).toBeLessThanOrEqual(302);
      expect(line).not.toMatch(/[\uD800-\uDFFF](?![\uD800-\uDFFF])$/u);
      expect(line.at(-1)).toBe('…');
    }
  });

  it('asks for the wrapper and for a reason', async () => {
    const { judge } = gate();
    expect((await judge.submit(undefined)).message).toContain(
      '- result: Missing. Put the whole answer in `result`.',
    );
    expect((await judge.decline('  ')).message).toContain('- reason: Say what stopped you');
    expect((await judge.submit({ items: [{ id: -0 }] })).message).toContain('- result: ');
  });

  it('reports a schema that cannot check at all as its own error', async () => {
    const { judge } = gate(
      z.string().transform(() => {
        throw new TypeError('broken transform');
      }),
    );
    expect(await judge.submit('x')).toMatchObject({ accepted: false, final: true });
    expect(() => judge.answer('claude', { text: '', sessionId: null })).toThrow('broken transform');
    judge.close();
  });
});

/**
 * A program with the report tool, in process, in the place of the built-in adapters: `agent` gets the
 * port and the run's signal.
 */
function inProcess(
  agent: (report: ReportPort, invocation: HarnessInvocation) => Promise<string | undefined>,
): Harness {
  return {
    kind: 'cli',
    invoke: async (_request, invocation) => {
      if (!invocation.report) throw new Error('No report port.');
      const text = (await agent(invocation.report, invocation)) ?? 'Bye.';
      return { text, sessionId: 'session', usage };
    },
  };
}
const workflow = (
  options: Omit<ClaudeOptions, 'prompt'> & { readonly answerBy?: 'report' | 'native' } = {},
  schema: z.ZodType = Plan,
) =>
  defineWorkflow({
    name: 'report',
    version: '1',
    input: z.null(),
    output: z.json(),
    run: async (ctx) =>
      z.json().parse(
        await ctx.claude.value('call', {
          prompt: 'Plan.',
          schema,
          ...options,
        }),
      ),
  });
const attempts = (record: Pick<RunRecord, 'steps'>) => record.steps['call']?.attemptHistory ?? [];

describe('a call', () => {
  const runId = 'report';

  it('has the verdict in the saved run before the agent hears it', async ({ stateDir, runs }) => {
    const seen: unknown[] = [];
    const harness = inProcess(async (report) => {
      for (const result of [items('T9'), good]) {
        await report.submit(result);
        seen.push(attempts(await readRun({ stateDir, runId }))[0]?.report);
      }
      return undefined;
    });
    const done = await runs.run(workflow(), { input: null, runId, stateDir, harness });
    expect(done.output).toEqual(good);
    const at = expect.any(String) as string;
    expect(seen).toEqual([{ rejected: 1 }, { rejected: 1, accepted: { at, value: good } }]);
    // The step's own output holds the answer now, and the raw reports are gone.
    expect(attempts(done)[0]?.report).toEqual({ rejected: 1, accepted: { at } });
    const kept = await readdir(join(stateDir, runId, 'artifacts'), { recursive: true });
    expect(kept.filter((path) => path.includes('report'))).toEqual([]);
  });

  it('needs a report: text alone fails with the last message as evidence', async ({
    stateDir,
    runs,
  }) => {
    const harness = inProcess(() => Promise.resolve('{"items":[{"id":"T1"}]}'));
    const done = await runs.run(workflow({ onError: 'return' }), {
      input: null,
      runId,
      stateDir,
      harness,
    });
    expect(done.output).toEqual({
      ok: false,
      error: {
        kind: 'no-report',
        attempts: 1,
        message:
          "claude ended its session without a report. Its last message is saved as the attempt's response.",
      },
    });
    expect(attempts(done)[0]).toMatchObject({
      errorKind: 'no-report',
      response: '{"items":[{"id":"T1"}]}',
      report: { rejected: 0 },
      usage,
    });
  });

  it('fails as schema when the last report was refused, and keeps that report', async ({
    stateDir,
    runs,
  }) => {
    const harness = inProcess(async (report) => {
      await report.submit(items('T9'));
      return 'I give up.';
    });
    const done = await runs.run(
      workflow({ onError: 'return', retry: { maxAttempts: 2, delayMs: 0, on: ['schema'] } }),
      { input: null, runId, stateDir, harness },
    );
    expect(done.output).toEqual({
      ok: false,
      error: { kind: 'schema', attempts: 2, message: 'items.0.id: T9 should be numbered T1' },
    });
    expect(attempts(done)[1]).toMatchObject({
      response: '{"items":[{"id":"T9"}]}',
      validationIssues: [{ path: ['items', 0, 'id'] }],
      report: { rejected: 1 },
    });
  });

  it.for(['report', 'native'] as const)(
    'throws a broken rule as an Error with a stack, answered by %s',
    async (answerBy, { stateDir, runs }) => {
      const harness: Harness = {
        invoke: async (_request, { report }) => {
          await report?.submit(items('T9'));
          return { text: JSON.stringify(items('T9')), sessionId: null, usage };
        },
      };
      let caught: unknown;
      const definition = defineWorkflow({
        name: 'report',
        version: '1',
        input: z.null(),
        output: z.null(),
        run: async (ctx) => {
          await ctx.claude
            .value('call', { prompt: 'Plan.', schema: Plan, answerBy })
            .catch((error: unknown) => (caught = error));
          return null;
        },
      });
      const done = await runs.run(definition, { input: null, runId, stateDir, harness });
      expect(caught).toBeInstanceOf(Error);
      expect(caught).toBeInstanceOf(z.ZodError);
      expect(attempts(done)[0]?.errorStack).toMatch(/^ZodError: [^]*\n {4}at /u);
    },
  );

  it('never repeats a refusal, whatever retry.on says', async ({ stateDir, runs }) => {
    const agent = vi.fn(async (report: ReportPort) => {
      await report.decline('The file is missing.');
      return undefined;
    });
    const done = await runs.run(
      workflow({
        onError: 'return',
        retry: { maxAttempts: 3, delayMs: 0, on: ['declined', 'unknown'] },
      }),
      { input: null, runId, stateDir, harness: inProcess(agent) },
    );
    expect(done.output).toEqual({
      ok: false,
      error: { kind: 'declined', attempts: 1, message: 'The file is missing.' },
    });
    expect(agent).toHaveBeenCalledTimes(1);
    expect(attempts(done)[0]?.report?.declined?.reason).toBe('The file is missing.');
  });

  it('counts an accepted report when the program then fails, and says how it ended', async ({
    stateDir,
    runs,
  }) => {
    const harness = inProcess(async (report) => {
      await report.submit(good);
      throw new HarnessError({
        harness: 'claude',
        exit: { code: 1, signal: null },
        failure: null,
        reason: 'lost its connection',
        stderr: '',
        stdout: '',
        usage,
        sessionId: 'session',
      });
    });
    const done = await runs.run(workflow(), { input: null, runId, stateDir, harness });
    expect(done.output).toEqual(good);
    expect(done.steps['call']?.warnings).toEqual([
      'The report was accepted, but the program did not end well: claude lost its connection [exit code 1]',
    ]);
    expect(attempts(done)[0]).toMatchObject({ status: 'completed', usage, sessionId: 'session' });
  });

  it('still fails a call that must not have refused tools', async ({ stateDir, runs }) => {
    const harness: Harness = {
      kind: 'cli',
      invoke: async (_request, { report }) => {
        await report?.submit(good);
        return { text: '', sessionId: null, usage, permissionDenials: 1 };
      },
    };
    const done = await runs.run(workflow({ onError: 'return', onPermissionDenied: 'fail' }), {
      input: null,
      runId,
      stateDir,
      harness,
    });
    expect(done.output).toMatchObject({ ok: false, error: { kind: 'permission' } });
  });

  it('does not take an unknown number of refused tools for none after an accepted report', async ({
    stateDir,
    runs,
  }) => {
    const failure = (permissionDenials?: number) =>
      new HarnessError({
        harness: 'claude',
        exit: { code: 1, signal: null },
        failure: null,
        reason: 'lost its connection',
        stderr: '',
        stdout: '',
        ...(permissionDenials === undefined ? {} : { permissionDenials }),
      });
    // What the adapter attaches when the deadline ends a program after its last event.
    const late = (permissionDenials: number) => {
      const error = new Error('The deadline is over.');
      attachHarnessEvidence(error, {
        sessionId: null,
        usage: null,
        diagnostics: { permissionDenials },
        rawText: null,
        responseTruncated: false,
      });
      return error;
    };
    const ending = async (id: string, onPermissionDenied: 'fail' | 'warn', error: Error) => {
      const harness = inProcess(async (report) => {
        await report.submit(good);
        throw error;
      });
      const { output, steps } = await runs.run(
        workflow({ onError: 'return', onPermissionDenied }),
        { input: null, runId: id, stateDir, harness },
      );
      return { output, warnings: steps['call']?.warnings, report: attempts({ steps })[0]?.report };
    };
    const counts = { output: { ok: true, value: good } };
    const at = expect.any(String) as string;
    const unknown = {
      warnings: [
        "The accepted report does not count: onPermissionDenied is 'fail', and claude ended before it said whether it had refused a tool.",
      ],
      // Still on record, so that a person sees what the agent handed in.
      report: { rejected: 0, accepted: { at, value: good } },
    };
    expect(await ending('unknown', 'fail', failure())).toMatchObject({
      ...unknown,
      output: { ok: false, error: { kind: 'protocol' } },
    });
    expect(await ending('plain', 'fail', new Error('killed'))).toMatchObject({
      ...unknown,
      output: { ok: false, error: { kind: 'unknown', message: 'killed' } },
    });
    for (const [name, error] of [
      ['failed', failure],
      ['late', late],
    ] as const) {
      expect(await ending(`${name}-none`, 'fail', error(0))).toMatchObject(counts);
      expect(await ending(`${name}-one`, 'fail', error(1))).toMatchObject({
        output: { ok: false, error: { kind: 'permission' } },
      });
      expect(await ending(`${name}-warn`, 'warn', error(1))).toMatchObject({
        ...counts,
        warnings: [
          expect.stringContaining('The report was accepted, but'),
          'Role text: 1 permission denials reported.',
        ],
      });
    }
    expect(await ending('unknown-warn', 'warn', failure())).toMatchObject(counts);
  });

  it('does not say that a report counts when none was accepted', async ({ stateDir, runs }) => {
    for (const [id, agent] of [
      ['schema', (report: ReportPort) => report.submit(items('T9'))],
      ['declined', (report: ReportPort) => report.decline('No.')],
    ] as const) {
      const harness = inProcess(async (report) => {
        while (!(await agent(report)).final);
        throw new HarnessError({
          harness: 'claude',
          kind: 'rate-limit',
          exit: { code: 1, signal: null },
          failure: null,
          reason: 'rate limited',
          stderr: '',
          stdout: '',
        });
      });
      const done = await runs.run(workflow({ onError: 'return', onPermissionDenied: 'fail' }), {
        input: null,
        runId: id,
        stateDir,
        harness,
      });
      expect(done.output).toMatchObject({ ok: false, error: { kind: id } });
      expect(done.steps['call']?.warnings).toEqual([
        'The session was over without an accepted report, and the program did not end well: claude rate limited [exit code 1]',
      ]);
    }
  });

  it('stops a program 60 seconds after its final report, and not earlier', async ({
    stateDir,
    runs,
  }) => {
    let stopped: (() => void) | undefined;
    const accepted = new Promise<void>((resolve) => (stopped = resolve));
    const harness = inProcess(async (report, { signal }) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      await report.submit(good);
      stopped?.();
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          vi.useRealTimers();
          reject(new Error('stopped'));
        });
      });
    });
    try {
      const running = runs.run(workflow(), { input: null, runId, stateDir, harness });
      await accepted;
      vi.advanceTimersByTime(59_999);
      expect(vi.isFakeTimers()).toBe(true);
      vi.advanceTimersByTime(1);
      expect(vi.isFakeTimers()).toBe(false);
      const done = await running;
      expect(done.output).toEqual(good);
      expect(done.steps['call']?.warnings?.[0]).toContain('60 seconds after its final report');
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps an accepted report when the run is cancelled, but no refusal', async ({
    stateDir,
    runs,
  }) => {
    for (const [id, output] of [
      ['accepted', good],
      ['declined', undefined],
    ] as const) {
      const controller = new AbortController();
      const harness = inProcess(async (report, { signal }) => {
        await (output ? report.submit(output) : report.decline('No.'));
        controller.abort(new Error('stop'));
        signal.throwIfAborted();
        return undefined;
      });
      const failed = await runs
        .run(workflow(), {
          input: null,
          runId: id,
          stateDir,
          harness,
          signal: controller.signal,
        })
        .catch((error: unknown) => error);
      expect(failed).toBeInstanceOf(Error);
      const { steps } = await readRun({ stateDir, runId: id });
      expect(steps['call']).toMatchObject(
        output ? { status: 'completed' } : { status: 'cancelled' },
      );
    }
  });

  it('is policy: a finished step replays under either way, with one identity', async ({
    stateDir,
    runs,
  }) => {
    const definition = (answerBy?: 'report' | 'native') =>
      workflow(answerBy === undefined ? {} : { answerBy });
    const harness: Harness = {
      kind: 'cli',
      invoke: async (request, { report }) => {
        expect(request.options).not.toHaveProperty('answerBy');
        await report?.submit(good);
        return { text: JSON.stringify(good), sessionId: null, usage };
      },
    };
    const options = { input: null, stateDir, fingerprint: 'report' } as const;
    const ways = ['report', 'native', undefined] as const;
    const steps = [];
    for (const answerBy of ways) {
      const id = answerBy ?? 'default';
      const { steps: made } = await runs.run(definition(answerBy), {
        ...options,
        runId: id,
        harness,
      });
      steps.push(made['call']);
    }
    // The default reports, and nothing that a replay compares says so.
    expect(steps.map((step) => step?.attemptHistory?.[0]?.report !== undefined)).toEqual([
      true,
      false,
      true,
    ]);
    expect(new Set(steps.map((step) => step?.fingerprint)).size).toBe(1);
    expect(steps[1]?.identity).toEqual(steps[0]?.identity);
    expect(steps[2]?.identity).toEqual(steps[0]?.identity);
    for (const [from, now] of [
      ['native', undefined],
      ['default', 'native'],
    ] as const) {
      const forked = await runs.run(definition(now), {
        ...options,
        runId: `fork-of-${from}`,
        forkFrom: { runId: from },
        harness: {
          kind: 'cli',
          invoke: () => Promise.reject(new Error('The step is finished.')),
        },
      });
      expect(forked.output).toEqual(good);
    }
  });

  it.for<[string, Pick<Harness, 'kind'>, boolean]>([
    ['the built-in adapters', new CliHarness(), true],
    ['one of them alone', new ClaudeAdapter(), true],
    ['a fixture', new FixtureHarness({ version: 1, calls: [] }), true],
    ['a dry run', new RehearsalHarness({ kind: 'cli', config: {} }), true],
    ['an adapter of the operator', {}, false],
    ['one with a kind of its own', { kind: 'recorder' }, false],
    // Only the kind says it, so an adapter that borrows one of these has to know the tool.
    ["one with the kind 'cli'", { kind: 'cli' }, true],
    ["one with the kind 'fixture'", { kind: 'fixture' }, true],
    ["one with the kind 'dry-run'", { kind: 'dry-run' }, true],
  ])(
    'follows the call, and by default what %s can do',
    async ([, { kind }, reports], { stateDir, runs }) => {
      const seen: boolean[] = [];
      const harness: Harness = {
        ...(kind === undefined ? {} : { kind }),
        invoke: async (_request, { report }) => {
          seen.push(report !== undefined);
          await report?.submit(good);
          return { text: JSON.stringify(good), sessionId: null, usage };
        },
      };
      for (const [id, options] of [
        ['default', {}],
        ['report', { answerBy: 'report' }],
        ['native', { answerBy: 'native' }],
      ] as const) {
        const done = await runs.run(workflow(options), {
          input: null,
          runId: id,
          stateDir,
          harness,
        });
        expect(done.output).toEqual(good);
      }
      expect(seen).toEqual([reports, true, false]);
    },
  );

  it('is chosen per call, also of a roster entry and a bound agent', async ({ stateDir, runs }) => {
    const definition = defineWorkflow({
      name: 'report',
      version: '1',
      input: z.null(),
      output: z.json(),
      roster: defineRoster({ Planner: { harness: 'claude', model: 'opus' } }),
      run: async (ctx) => {
        // @ts-expect-error -- answerBy belongs to a call.
        expect(() => ctx.claude.bind({ answerBy: 'native' })).toThrow('it is a per-call option');
        const bound = ctx.claude.bind({ model: 'opus' });
        const outputs: JsonValue[] = [];
        for (const [way, call] of [
          ['default', { prompt: 'Plan.', schema: Plan }],
          ['native', { prompt: 'Plan.', schema: Plan, answerBy: 'native' }],
        ] as const)
          outputs.push(
            await ctx.claude.value(`${way}/raw`, call),
            await ctx.roster.Planner.value(`${way}/entry`, call),
            await bound.value(`${way}/bound`, call),
          );
        // A call without a schema has no answer to report.
        outputs.push(await ctx.claude.value('text', { prompt: 'Say hello.', answerBy: 'report' }));
        return outputs;
      },
    });
    const reported: string[] = [];
    const harness: Harness = {
      kind: 'cli',
      invoke: async ({ outputSchema, call }, { report }) => {
        if (report) reported.push(call.stepId);
        await report?.submit(good);
        return {
          text: outputSchema === null ? 'Hello.' : JSON.stringify(good),
          sessionId: null,
          usage,
        };
      },
    };
    const done = await runs.run(definition, { input: null, runId, stateDir, harness });
    expect(done.output).toEqual([...Array<JsonValue>(6).fill(good), 'Hello.']);
    expect(reported).toEqual(['default/raw', 'default/entry', 'default/bound']);
  });

  it('refuses a role that denies the tool when the call is planned, and names the way out', async ({
    stateDir,
    cwd,
    runs,
    onTestFinished,
  }) => {
    onTestFinished(() => void vi.unstubAllEnvs());
    const definition = (answerBy?: 'native') =>
      defineWorkflow({
        name: 'report',
        version: '1',
        input: z.null(),
        output: z.json(),
        roster: defineRoster({ Planner: { harness: 'claude', disallowedTools: ['mcp__*'] } }),
        run: async (ctx) =>
          ctx.roster.Planner.value('call', {
            prompt: 'Plan.',
            schema: z.object({ id: z.string() }),
            onError: 'return',
            ...(answerBy ? { answerBy } : {}),
          }),
      });
    const log = join(cwd, 'log');
    vi.stubEnv('QUIET_CHOIR_FAKE_AGENT', JSON.stringify({ program: 'claude', turns: [], log }));
    const claudeBinary = fileURLToPath(new URL('./bin/report-agent.mjs', import.meta.url));
    const options = { input: null, stateDir, cwd } as const;
    await expect(
      runs.run(definition(), {
        ...options,
        runId: 'live',
        harness: new CliHarness({ claudeBinary }),
      }),
    ).rejects.toThrow(
      'The rule "mcp__*" forbids the report tool; narrow the rule, or use answerBy: \'native\'.',
    );
    const [failed] = attempts(await readRun({ stateDir, runId: 'live' }));
    // The kind that is never retried, settled or counted as a session.
    expect(failed).toMatchObject({ errorKind: 'configuration' });
    expect(existsSync(log)).toBe(false);
    // A dry run plans the same call, so it finds the same problem, and the same way out.
    const dry = async (runId: string, answerBy?: 'native') => {
      const harness = new RehearsalHarness({ kind: 'cli', config: {} });
      return runs.run(definition(answerBy), {
        ...options,
        runId,
        harness,
        rehearsal: harness.hooks,
      });
    };
    await expect(dry('dry')).rejects.toThrow('forbids the report tool');
    expect((await dry('dry-native', 'native')).output).toMatchObject({ ok: true });
  });

  it('refuses a schema with an asynchronous refinement before an agent starts', async ({
    stateDir,
    runs,
  }) => {
    const invoke = vi.fn<Harness['invoke']>();
    const known = z.string().refine((value) => Promise.resolve(value !== ''));
    for (const [id, schema] of Object.entries({
      refine: z.object({ id: known }),
      superRefine: z.string().superRefine(async () => {
        await Promise.resolve();
      }),
      // The made-up value breaks the pattern and the format, and the refinement still runs.
      pattern: z.object({ id: z.string().regex(/^T\d+$/u), mail: z.email(), owner: known }),
      record: z.record(z.string(), known),
      // Its own failure on a made-up value stays out of the way.
      rejects: z.array(z.string().refine(() => Promise.reject(new Error('No such file.')))),
    }))
      for (const answerBy of ['report', 'native'] as const) {
        const runId = `${id}-${answerBy}`;
        await expect(
          runs.run(workflow({ onError: 'return', answerBy }, schema), {
            input: null,
            runId,
            stateDir,
            harness: { kind: 'cli', invoke },
          }),
        ).rejects.toThrow('Step call: A refinement of the schema is asynchronous');
        const failed = await readRun({ stateDir, runId });
        expect(failed.steps).toEqual({});
        expect(rootCauseErrorKind(failed)).toBe('configuration');
      }
    expect(invoke).not.toHaveBeenCalled();
  });

  it('lets a schema through when each refinement is synchronous', () => {
    const Tree: z.ZodType = z.lazy(() =>
      z.discriminatedUnion('op', [
        z.object({ op: z.literal('all'), left: Tree, right: Tree }),
        z.object({ op: z.literal('any'), left: Tree, right: Tree }),
        z.object({ op: z.literal('leaf') }),
      ]),
    );
    for (const schema of [
      Tree,
      z.object({}),
      z.object({
        paths: z.array(
          z
            .string()
            .transform((path) => path)
            .pipe(z.string()),
        ),
      }),
      z.string().refine((text) => new URL(text).protocol === 'https:'),
    ])
      expect(() => {
        assertSynchronous(schema, schemaJson(schema));
      }).not.toThrow();
  });

  it('is what a tool adapter always gets, and what a prompted one refuses', async ({
    stateDir,
    runs,
  }) => {
    const other = (structuredOutput: 'tool' | 'prompted') =>
      defineHarness({
        name: 'other',
        revision: 1,
        options: z.object({ prompt: z.string() }),
        capabilities: { structuredOutput },
        createAdapter: () => ({
          invoke: async (_request, _signal, invocation) => {
            await invocation?.report?.submit(good);
            return { text: '', sessionId: null };
          },
        }),
      });
    const call = (kind: 'tool' | 'prompted', answerBy?: 'report' | 'native') =>
      runs.run(
        defineWorkflow({
          name: 'report',
          version: '1',
          input: z.null(),
          output: Plan,
          harnesses: [other(kind)],
          run: (ctx) =>
            ctx.agent('other').value('call', {
              prompt: 'Plan.',
              schema: Plan,
              ...(answerBy ? { answerBy } : {}),
            }),
        }),
        { input: null, runId: `${kind}-${answerBy ?? 'default'}`, stateDir },
      );
    expect((await call('tool')).output).toEqual(good);
    expect((await call('tool', 'report')).output).toEqual(good);
    await expect(call('tool', 'native')).rejects.toThrow('returns answers only as reports');
    await expect(call('prompted', 'report')).rejects.toThrow(
      "Harness other does not support answerBy: 'report'",
    );
  });

  it('refuses an unknown value', async ({ stateDir, runs }) => {
    const harness = inProcess(() => Promise.resolve(undefined));
    await expect(
      runs.run(workflow({ answerBy: 'tool' as 'report' }), {
        input: null,
        runId,
        stateDir,
        harness,
      }),
    ).rejects.toThrow("answerBy must be 'report' or 'native'.");
  });
});

/** A turn of the fake agent in `test/bin/report-agent.mjs`. */
type Turn =
  | { readonly text: string; readonly write?: string }
  | { readonly call: string; readonly input: JsonValue; readonly subagent?: boolean }
  | { readonly hang: true }
  | { readonly exit: number };
const report = (result: JsonValue, subagent = false): Turn => ({
  call: 'report',
  input: { result },
  subagent,
});

describe.each(programs)('a whole call of %s', (program: Program) => {
  const runId = 'whole';
  const binary = fileURLToPath(new URL('./bin/report-agent.mjs', import.meta.url));
  const definition = (
    turns: readonly Turn[],
    { agent, ...options }: { readonly agent?: object } & Record<string, unknown> = {},
  ) =>
    defineWorkflow({
      name: 'whole',
      version: '1',
      input: z.null(),
      output: z.json(),
      run: async (ctx) => {
        const call = {
          prompt: 'Plan.',
          schema: Plan,
          onError: 'return',
          env: { QUIET_CHOIR_FAKE_AGENT: JSON.stringify({ program, turns, ...agent }) },
          ...options,
        } as const;
        return z
          .json()
          .parse(
            await (program === 'claude'
              ? ctx.claude.value('call', call)
              : ctx.codex.value('call', call)),
          );
      },
    });
  const start = async (
    { stateDir, cwd, runs }: Test,
    turns: readonly Turn[],
    options?: Parameters<typeof definition>[1],
    work = cwd,
  ) =>
    runs.run(definition(turns, options), {
      input: null,
      runId,
      stateDir,
      cwd: work,
      harness: new CliHarness({ claudeBinary: binary, codexBinary: binary, killGraceMs: 50 }),
      processRunner: new NodeProcessRunner(),
      worktrees: { root: join(cwd, 'worktrees') },
    });

  it('reminds, corrects and ends in one session', async ({ stateDir, cwd, runs }) => {
    const log = join(cwd, 'log');
    const done = await start(
      { stateDir, cwd, runs },
      [{ text: 'All done.' }, report(items('T9')), report(good), { text: 'Bye.' }],
      { agent: { log } },
    );
    expect(done.output).toEqual({ ok: true, value: good });
    const [served, reminder, refused, accepted] = (await readFile(log, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(served?.['tools']).toMatchObject([{ name: 'report' }, { name: 'decline' }]);
    expect(reminder?.['decision']).toBe('block');
    expect(refused).toMatchObject({
      isError: true,
      content: [{ text: expect.stringContaining('T9 should be numbered T1') as string }],
    });
    expect(accepted).not.toHaveProperty('isError');
    expect(attempts(done)[0]).toMatchObject({
      report: { rejected: 1 },
      diagnostics: { toolUses: 0 },
    });
    expect(done.steps['call']?.warnings).toBeUndefined();
  });

  it('saves a refusal to answer', async ({ stateDir, cwd, runs }) => {
    const test = { stateDir, cwd, runs };
    const done = await start(test, [{ call: 'decline', input: { reason: 'No input.' } }]);
    expect(done.output).toEqual({
      ok: false,
      error: { kind: 'declined', attempts: 1, message: 'No input.' },
    });
  });

  it('lets the agent go after three reminders', async ({ stateDir, cwd, runs }) => {
    const test = { stateDir, cwd, runs };
    const done = await start(
      test,
      ['1', '2', '3', '4', 'never said'].map((text) => ({ text })),
    );
    expect(done.output).toMatchObject({ ok: false, error: { kind: 'no-report' } });
    expect(attempts(done)[0]?.response).toBe('4');
  });

  it("refuses a subagent's report", async ({ stateDir, cwd, runs }) => {
    const test = { stateDir, cwd, runs };
    const alone = await start(test, [report(good, true), { text: 'Bye.' }]);
    expect(alone.output).toMatchObject({ ok: false, error: { kind: 'no-report' } });
    expect(attempts(alone)[0]?.report).toEqual({ rejected: 0 });
  });

  it('counts a report whose program ends with an error', async ({ stateDir, cwd, runs }) => {
    const test = { stateDir, cwd, runs };
    // Claude Code ends by itself after an accepted report, unless it is stuck.
    const turns = [report(items('T9')), report(good), { exit: 3 }];
    const done = await start(test, turns, { agent: { stuck: true } });
    expect(done.output).toEqual({ ok: true, value: good });
    expect(done.steps['call']?.warnings).toEqual([
      expect.stringMatching(
        new RegExp(`^The report was accepted, .* did not end well: ${program} .*exit code 3`, 'u'),
      ),
    ]);
  });

  it('takes a schema that native output refuses, if it converts to JSON Schema', async ({
    stateDir,
    cwd,
    runs,
  }) => {
    const test = { stateDir, cwd, runs };
    const answer = ['a', { b: [1] }];
    const done = await start(test, [report(answer)], {
      schema: z.tuple([z.string(), z.unknown()]),
    });
    expect(done.output).toEqual({ ok: true, value: answer });
    // Refused before the agent starts, whatever onError says.
    await expect(
      runs.run(definition([], { schema: z.object({ on: z.date() }) }), {
        input: null,
        runId: 'date',
        stateDir,
        cwd,
        harness: new CliHarness({ claudeBinary: binary, codexBinary: binary }),
      }),
    ).rejects.toThrow('Date cannot be represented in JSON Schema');
  });

  it('has a refused report on record when the session is then cut off', async ({
    stateDir,
    cwd,
    runs,
  }) => {
    const log = join(cwd, 'log');
    const stop = new AbortController();
    const running = runs
      .run(definition([report(items('T9')), { hang: true }], { agent: { log } }), {
        input: null,
        runId,
        stateDir,
        cwd,
        harness: new CliHarness({ claudeBinary: binary, codexBinary: binary, killGraceMs: 50 }),
        signal: stop.signal,
      })
      .catch((error: unknown) => error);
    await vi.waitFor(
      async () => {
        expect(await readFile(log, 'utf8')).toContain('Rejected (1 of 5)');
      },
      { timeout: 4000 },
    );
    stop.abort(new Error('stop'));
    expect(await running).toBeInstanceOf(Error);
    expect(attempts(await readRun({ stateDir, runId }))[0]).toMatchObject({
      status: 'cancelled',
      report: { rejected: 1 },
    });
  });

  it('captures the files of a worktree call after the program has ended', async ({
    stateDir,
    cwd,
    runs,
  }) => {
    const test = { stateDir, cwd, runs };
    const repository = join(cwd, 'repository');
    await mkdir(repository);
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repository });
    git('init', '-q');
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'x');
    const done = await start(
      test,
      [{ write: 'before.txt', text: 'x' }, report(good), { write: 'after.txt', text: 'x' }],
      { worktree: true, ...(program === 'codex' ? { sandbox: 'workspace-write' } : {}) },
      repository,
    );
    expect(done.output).toEqual({ ok: true, value: good });
    expect(attempts(done)[0]?.worktree).toMatchObject({
      // Claude Code ends with the report, so only Codex gets to write after it.
      files: (program === 'codex' ? ['after.txt', 'before.txt'] : ['before.txt']).map(
        (path) => expect.objectContaining({ path }) as unknown,
      ),
    });
  });
});

it('blames the configuration when Codex could not start the tool', async ({ stateDir, runs }) => {
  const binary = fileURLToPath(new URL('./bin/report-agent.mjs', import.meta.url));
  const definition = defineWorkflow({
    name: 'report',
    version: '1',
    input: z.null(),
    output: z.json(),
    run: async (ctx) =>
      z.json().parse(
        await ctx.codex.value('call', {
          prompt: 'Plan.',
          schema: Plan,
          onError: 'return',
          env: {
            QUIET_CHOIR_FAKE_AGENT: JSON.stringify({ program: 'codex', starts: false, turns: [] }),
          },
        }),
      ),
  });
  await expect(
    runs.run(definition, {
      input: null,
      runId: 'unstarted',
      stateDir,
      cwd: stateDir,
      harness: new CliHarness({ codexBinary: binary, killGraceMs: 50 }),
    }),
  ).rejects.toThrow(
    /codex did not start the report tool, so the agent had no way to answer\..*No such file/u,
  );
  const { steps } = await readRun({ stateDir, runId: 'unstarted' });
  expect(steps['call']).toMatchObject({ status: 'failed' });
  expect(steps['call']?.attemptHistory?.[0]?.errorKind).toBe('configuration');
});

it('stops Claude Code when the agent cannot see the tool, and saves nothing as a failure', async ({
  stateDir,
  runs,
}) => {
  const binary = fileURLToPath(new URL('./bin/report-agent.mjs', import.meta.url));
  const failed = await runs
    .run(
      workflow({
        onError: 'return',
        env: {
          QUIET_CHOIR_FAKE_AGENT: JSON.stringify({
            program: 'claude',
            offer: false,
            turns: [{ hang: true }],
          }),
        },
      }),
      {
        input: null,
        runId: 'hidden',
        stateDir,
        cwd: stateDir,
        harness: new CliHarness({ claudeBinary: binary, killGraceMs: 50 }),
      },
    )
    .catch((error: unknown) => error);
  expect(String(failed)).toContain(
    'Claude Code did not offer the tool mcp__quiet-choir__report, so the session was stopped (server quiet-choir: connected).',
  );
  const { steps } = await readRun({ stateDir, runId: 'hidden' });
  expect(steps['call']).toMatchObject({ status: 'failed' });
  expect(steps['call']?.attemptHistory?.[0]?.errorKind).toBe('configuration');
});

describe('the events of a program', () => {
  const invocation: HarnessInvocation = {
    runId: 'run',
    stepId: 'step',
    attempt: 1,
    signal: new AbortController().signal,
    trackProcess: () => Promise.resolve({ release: () => Promise.resolve() }),
  };
  const stream = (program: Program) =>
    new HarnessStream(program, false, 1024 * 1024, invocation, null, true);
  const feed = (target: HarnessStream, event: object) =>
    target.stdout(Buffer.from(`${JSON.stringify(event)}\n`));

  it('list the tool also behind many others', async () => {
    const init = (tools: string[]) => ({ type: 'system', subtype: 'init', session_id: 's', tools });
    const others = Array.from({ length: 200 }, (_, index) => `mcp__other__${String(index)}`);
    const ours = ['mcp__quiet-choir__report', 'mcp__quiet-choir__decline'];
    await expect(feed(stream('claude'), init([...others, ...ours]))).resolves.toBeUndefined();
    await expect(feed(stream('claude'), init(others))).rejects.toThrow(ConfigurationError);
  });

  it('say who called the tool', async () => {
    const claude = stream('claude');
    const call = (id: string, parent: string | null) => ({
      type: 'assistant',
      session_id: 's',
      parent_tool_use_id: parent,
      message: { content: [{ type: 'tool_use', id, name: 'mcp__quiet-choir__report', input: {} }] },
    });
    await feed(claude, call('main', null));
    expect(claude.sawSubagent).toBe(false);
    await feed(claude, call('sub', 'toolu_parent'));
    expect(claude.sawSubagent).toBe(true);
    const by = (id: string) => claude.reporter({ 'claudecode/toolUseId': id });
    expect(['main', 'sub', 'other'].map(by)).toEqual(['main', 'subagent', undefined]);
    const codex = stream('codex');
    expect(codex.reporter({ threadId: 'a', sessionId: 'a' })).toBe('main');
    expect(codex.reporter({ threadId: 'b', sessionId: 'a' })).toBe('subagent');
    expect(codex.reporter({})).toBeUndefined();
    await feed(codex, { type: 'item.started', item: { id: '1', type: 'collab_tool_call' } });
    expect(codex.sawSubagent).toBe(true);
  });

  it('decide for the main agent when they say nothing, unless a subagent has worked', async () => {
    const told = (sawSubagent: boolean, caller?: 'main' | 'subagent') => ({
      sawSubagent,
      reporter: () => caller,
    });
    const main = (target: ReturnType<typeof told>, ended = false) =>
      madeByMainAgent(target, {}, () => ended, ended ? 60_000 : 60);
    expect(await main(told(true, 'main'))).toBe(true);
    expect(await main(told(false, 'subagent'))).toBe(false);
    expect(await main(told(false))).toBe(true);
    expect(await main(told(true))).toBe(false);
    expect(await main(told(false), true)).toBe(true);
  });
});

describe('the helper', () => {
  const setup = async (directory: string, waitMs?: number) => {
    await writeFile(
      join(directory, 'tools.json'),
      JSON.stringify(reportTools({ type: 'array', items: { type: 'string' } })),
    );
    const sent: Record<string, unknown>[] = [];
    const handle = reportHelper(directory, (message) => sent.push(message), waitMs);
    let id = 0;
    return async (method: string, params: Record<string, unknown> = {}) => {
      await handle({ id: ++id, method, params });
      return sent.find((message) => message['id'] === id);
    };
  };
  const text = (message: Record<string, unknown> | undefined) =>
    (message?.['result'] as { content: { text: string }[] }).content[0]?.text;

  it('speaks MCP and says when it was asked for its tools', async ({ cwd }) => {
    const ask = await setup(cwd);
    expect(await ask('initialize', { protocolVersion: '2025-01-01' })).toMatchObject({
      result: { protocolVersion: '2025-01-01', serverInfo: { name: 'quiet-choir' } },
    });
    expect(await ask('ping')).toMatchObject({ result: {} });
    expect(await ask('server/discover')).toMatchObject({ error: { code: -32601 } });
    expect(await ask('tools/call', { name: 'other' })).toMatchObject({ result: { isError: true } });
    expect(existsSync(join(cwd, 'listed'))).toBe(false);
    expect(await ask('tools/list')).toMatchObject({
      result: { tools: [{ name: 'report' }, { name: 'decline' }] },
    });
    expect(existsSync(join(cwd, 'listed'))).toBe(true);
  });

  it('keeps a report that nobody judges, and lets the agent end', async ({ cwd }) => {
    const ask = await setup(cwd, 120);
    expect(text(await ask('tools/call', { name: 'may_stop' }))).toContain('"decision":"block"');
    const answer = await ask('tools/call', { name: 'report', arguments: { result: ['a'] } });
    expect(answer).not.toHaveProperty('result.isError');
    expect(text(answer)).toBe('Saved, but nobody has checked it yet. End your turn now.');
    expect(JSON.parse(await readFile(join(cwd, 'report-1.json'), 'utf8'))).toEqual({
      tool: 'report',
      arguments: { result: ['a'] },
      meta: {},
    });
    expect(text(await ask('tools/call', { name: 'may_stop' }))).toBe('{}');
    expect(text(await ask('tools/call', { name: 'after_report' }))).toContain('"continue":false');
  });

  it('shares the numbers with a second helper of the attempt, and tells when it cannot save', async ({
    cwd,
  }) => {
    const [first, second] = [await setup(cwd, 60), await setup(cwd, 60)];
    await Promise.all([first, second].map((ask) => ask('tools/call', { name: 'report' })));
    expect((await readdir(cwd)).sort()).toEqual(['report-1.json', 'report-2.json', 'tools.json']);
    const gone = await setup(cwd, 60);
    await writeFile(join(cwd, 'verdict-3.json'), 'not JSON');
    expect(text(await gone('tools/call', { name: 'report' }))).toContain(
      'The report could not be saved',
    );
  });

  it('is served with the caller checked, and close judges what is still there', async ({ cwd }) => {
    const judged: unknown[] = [];
    const verdict = (accepted: boolean): Promise<ReportVerdict> =>
      Promise.resolve({ accepted, final: accepted, message: accepted ? 'Accepted.' : 'No.' });
    const server = await serveReport(
      {
        directory: cwd,
        submit: (result) => verdict(judged.push(result) > 1),
        decline: (reason) => verdict(judged.push({ reason }) > 1),
      },
      { schema: {}, fromMainAgent: ({ who }) => who !== 'subagent' },
    );
    expect(server.listed()).toBe(false);
    const ask = await setup(cwd);
    const call = (name: string, input: JsonValue, who = 'main') =>
      ask('tools/call', { name, arguments: input, _meta: { who } });
    expect(text(await call('report', { result: 1 }, 'subagent'))).toBe(
      'Only the main agent may report. Return your findings to it.',
    );
    expect(text(await call('report', { result: 2 }))).toBe('No.');
    const last = call('decline', { reason: 7 });
    await vi.waitFor(() => {
      expect(existsSync(join(cwd, 'report-3.json'))).toBe(true);
    });
    await server.close();
    expect(text(await last)).toBe('Accepted.');
    expect(judged).toEqual([2, { reason: '' }]);
  });

  it('passes on the failure of a verdict that could not be saved', async ({ cwd }) => {
    const server = await serveReport(
      {
        directory: cwd,
        submit: () => Promise.reject(new Error('disk full')),
        decline: () => Promise.reject(new Error('disk full')),
      },
      { schema: {} },
    );
    const ask = await setup(cwd, 60);
    await ask('tools/call', { name: 'report', arguments: { result: 1 } });
    await expect(server.close()).rejects.toThrow('disk full');
  });

  it('puts the schema where the program does not shorten it', () => {
    const Node = z.object({
      name: z.string(),
      get children() {
        return z.array(Node);
      },
    });
    const schema = z.toJSONSchema(Node, { target: 'draft-7' }) as JsonValue;
    const tools = (describeSchema: boolean) =>
      (reportTools(schema, describeSchema) as { tools: Record<string, unknown>[] }).tools;
    expect(tools(true)[0]?.['description']).toContain(JSON.stringify(schema));
    expect(String(tools(false)[0]?.['description']).length).toBeLessThan(2048);
    expect(tools(false)[0]?.['inputSchema']).toMatchObject({
      type: 'object',
      required: ['result'],
      properties: {
        result: { properties: { children: { items: { $ref: '#/properties/result' } } } },
      },
    });
    const named = reportTools({
      $schema: 's',
      definitions: { a: { type: 'string', enum: ['$ref'] } },
      properties: { $ref: { $ref: '#/definitions/a' }, b: { const: { $ref: '#' } } },
    }) as { tools: { inputSchema: unknown }[] };
    expect(named.tools[0]?.inputSchema).toEqual({
      $schema: 's',
      type: 'object',
      properties: {
        result: {
          properties: { $ref: { $ref: '#/definitions/a' }, b: { const: { $ref: '#' } } },
        },
      },
      required: ['result'],
      additionalProperties: false,
      definitions: { a: { type: 'string', enum: ['$ref'] } },
    });
  });

  it('writes a tuple so that Codex keeps the tool', () => {
    const shown = (schema: z.ZodType) =>
      (
        reportTools(z.toJSONSchema(schema, { target: 'draft-7' }) as JsonValue) as {
          tools: { inputSchema: { properties: { result: unknown } } }[];
        }
      ).tools[0]?.inputSchema.properties.result;
    const [text, number] = [{ type: 'string' }, { type: 'number' }];
    expect(shown(z.tuple([z.string(), z.number(), z.string()]))).toEqual({
      type: 'array',
      prefixItems: [text, number, text],
      items: { anyOf: [text, number] },
      minItems: 3,
      maxItems: 3,
    });
    expect(shown(z.object({ items: z.tuple([z.string()]).rest(z.number()) }))).toMatchObject({
      properties: { items: { prefixItems: [text], items: { anyOf: [text, number] }, minItems: 1 } },
    });
    expect(shown(z.tuple([z.string()]))).toMatchObject({ prefixItems: [text], items: text });
    expect(shown(z.tuple([]))).toEqual({ type: 'array', items: {}, maxItems: 0 });
    expect(shown(z.literal([1, 2]))).toEqual({ type: 'number', enum: [1, 2] });
  });

  it('starts from the file next to it, with an empty NODE_OPTIONS', () => {
    const { command, args, env } = reportServer('/attempt');
    expect(command).toBe(process.execPath);
    expect(existsSync(args[0] ?? '')).toBe(true);
    expect(args[1]).toBe('/attempt');
    expect(env).toEqual({ NODE_OPTIONS: '' });
  });
});

describe('the arguments', () => {
  const claude = (options: Omit<PromptText<ClaudeOptions>, 'prompt'> = {}) => {
    const { argv, artifacts } = planInvocation(
      { harness: 'claude', cwd: '/', outputSchema: null, options: { prompt: 'x', ...options } },
      null,
      '/attempt',
    );
    const file = (name: string) =>
      JSON.parse(
        Buffer.from(
          artifacts.find((artifact) => artifact.name === name)?.base64 ?? '',
          'base64',
        ).toString(),
      ) as Record<string, Record<string, unknown>>;
    return { argv, file };
  };
  const codex = (options: Omit<CodexOptions, 'prompt'> = {}) =>
    planInvocation(
      { harness: 'codex', cwd: '/', outputSchema: null, options: { prompt: 'x', ...options } },
      null,
      '/attempt',
    ).argv;
  const tools = ['mcp__quiet-choir__report', 'mcp__quiet-choir__decline'];

  it('keep what the caller set for Claude Code', () => {
    const { argv, file } = claude({
      tools: ['Read'],
      agent: 'own',
      agents: { own: { description: 'd', prompt: 'p', tools: ['Read'] } },
      mcpServers: { other: { command: 'x' } },
      settings: { a: 1, hooks: { Stop: [{ hooks: ['theirs'] }], Other: [] } },
    });
    expect(argv[argv.indexOf('--allowedTools') + 1]).toBe(['Read', ...tools].join(','));
    expect(argv).not.toContain('--json-schema');
    expect(file('agents.json')['own']?.['tools']).toEqual(['Read', ...tools]);
    expect(Object.keys(file('mcp.json')['mcpServers'] ?? {})).toEqual(['other', 'quiet-choir']);
    expect(file('settings.json')).toMatchObject({
      a: 1,
      hooks: { Stop: [{ hooks: ['theirs'] }, { hooks: [{ tool: 'may_stop' }] }], Other: [] },
    });
  });

  it('refuse a rule that takes the tool away, and a server of the same name', () => {
    const wayOut = (fix: string) => `${fix}, or use answerBy: 'native'.`;
    for (const rule of [
      '*',
      'mcp__*',
      'mcp__quiet-choir',
      'mcp__quiet-choir__report',
      'mcp__quiet-choir__decline(x)',
    ]) {
      expect(() => claude({ disallowedTools: ['Bash', rule] })).toThrow(ConfigurationError);
      expect(() =>
        claude({
          agent: 'a',
          agents: { a: { description: 'd', prompt: 'p', disallowedTools: [rule] } },
        }),
      ).toThrow(`forbids the report tool; ${wayOut('narrow the rule')}`);
    }
    expect(() =>
      claude({ disallowedTools: ['mcp__quiet-choir-2', 'mcp__other__*'] }),
    ).not.toThrow();
    expect(() => claude({ mcpServers: { 'quiet-choir': {} } })).toThrow(ConfigurationError);
    expect(() => claude({ mcpServers: { 'quiet-choir': {} } })).toThrow(wayOut('rename yours'));
    expect(() => codex({ config: { 'mcp_servers.quiet-choir.command': 'x' } })).toThrow(
      ConfigurationError,
    );
    expect(() => codex({ config: { mcp_servers: { 'quiet-choir': {} } } })).toThrow(
      ConfigurationError,
    );
    expect(() => codex({ config: { mcp_servers: { 'quiet-choir': {} } } })).toThrow(
      wayOut('rename yours'),
    );
    expect(() => codex({ config: { 'hooks.Stop': [] } })).toThrow(
      `reminds the agent to report; ${wayOut('remove it')}`,
    );
  });

  it("come after the caller's own configuration for Codex, with a trusted hook", () => {
    const argv = codex({ config: { mcp_servers: { other: { command: 'x' } } } });
    const at = (key: string) => argv.findIndex((arg) => arg.startsWith(`${key}=`));
    expect(at('mcp_servers')).toBeLessThan(at('mcp_servers.quiet-choir.command'));
    expect(argv).toContain('mcp_servers.quiet-choir.required=true');
    expect(argv).toContain('mcp_servers.quiet-choir.tools.report.approval_mode="approve"');
    // Codex computes this checksum from the hook; without it the hook is skipped, silently.
    expect(argv[at('hooks.state')]).toBe(
      'hooks.state={ "/<session-flags>/config.toml:stop:0:0" = { "trusted_hash" = "sha256:7c7439200ba731e40c9a2aa09e88148e47132206cb7eea467343e73acd9ae238" } }',
    );
    expect(argv).not.toContain('--dangerously-bypass-hook-trust');
    expect(argv).not.toContain('--output-schema');
  });
});

describe('fixtures', () => {
  const rehearse = (
    { stateDir, runs }: Test,
    call: Partial<FixtureCall>,
    options: Parameters<typeof workflow>[0] = {},
  ) =>
    runs.run(workflow({ onError: 'return', ...options }), {
      input: null,
      runId: 'fixture',
      stateDir,
      harness: new FixtureHarness({ version: 1, calls: [{ step: 'call', ...call }] }),
    });

  it('go through the same gate', async ({ stateDir, cwd, runs }) => {
    const test = { stateDir, cwd, runs };
    const done = await rehearse(test, { reports: [items('T9'), good, items('x')] });
    expect(done.output).toEqual({ ok: true, value: good });
    expect(attempts(done)[0]?.report?.rejected).toBe(1);
  });

  it.for<[string, Partial<FixtureCall>, JsonValue]>([
    ['one right answer', { output: good }, { ok: true, value: good }],
    [
      'one wrong answer',
      { output: items('T9') },
      {
        ok: false,
        error: { kind: 'schema', attempts: 1, message: 'items.0.id: T9 should be numbered T1' },
      },
    ],
    [
      'a refusal',
      { error: 'No input.', kind: 'declined' },
      { ok: false, error: { kind: 'declined', attempts: 1, message: 'No input.' } },
    ],
    [
      'another failure',
      { error: 'Slow down.', kind: 'rate-limit' },
      {
        ok: false,
        error: { kind: 'rate-limit', attempts: 1, message: 'Step call: Slow down.' },
      },
    ],
  ])('rehearse %s', async ([, call, output], { stateDir, cwd, runs }) => {
    const done = await rehearse({ stateDir, cwd, runs }, call);
    expect(done.output).toEqual(output);
    // An exported fixture gives the same outcome again.
    const [exported] = fixturesFromRun(await readRun({ stateDir, runId: 'fixture' })).calls;
    expect(exported).toMatchObject(
      'output' in call && done.output !== null
        ? (output as { ok: boolean }).ok
          ? { output: good }
          : { kind: 'schema' }
        : { kind: call.kind },
    );
  });

  it('rehearse an agent that only writes text', async ({ stateDir, cwd, runs }) => {
    const test = { stateDir, cwd, runs };
    const done = await rehearse(test, { text: 'All done.' });
    expect(done.output).toMatchObject({ ok: false, error: { kind: 'no-report' } });
  });

  it('list several reports only for a call that makes them', async ({ stateDir, cwd, runs }) => {
    const test = { stateDir, cwd, runs };
    await expect(rehearse(test, { reports: [good] }, { answerBy: 'native' })).rejects.toThrow(
      "lists reports, but the call makes none: it has no schema, or answerBy: 'native'.",
    );
    expect(
      () => new FixtureHarness({ version: 1, calls: [{ step: 'x', output: 1, reports: [1] }] }),
    ).toThrow('Exactly one of output, reports, text, or error is required.');
  });
});
