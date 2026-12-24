import { expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineWorkflow, readRun, runWorkflow, type AgentProgress } from '../src/index.js';
import { ClaudeAdapter, CodexAdapter } from '../src/harnesses/builtins/adapters.js';
import {
  assertHarnessConformance,
  childEnvironment,
  createFakeBinary,
  createInvocationStream,
  JsonLines,
  promptedStructuredOutput,
  runProcess,
  standaloneInvocation,
  defineHarness,
  HarnessError,
  z,
  type AgentRequest,
  type HarnessAdapter,
  type HarnessConformanceCase,
  type HarnessInvocation,
} from '../src/harness-kit.js';
import { cappedHang } from './setup/hang.js';

const reportAgent = fileURLToPath(new URL('./bin/report-agent.mjs', import.meta.url));
const sessionAgent = fileURLToPath(new URL('./bin/session-agent.mjs', import.meta.url));

type Builtin = 'claude' | 'codex';
type ConformanceOptions = Parameters<typeof assertHarnessConformance>[0];
const conformance = {
  text: 'hello',
  failureReason: 'fake native failure',
  structured: { ok: true },
  reports: { refused: { ok: 'no' }, accepted: { ok: true } },
} as const;

/** What the fake agent of a report scenario does, as `test/bin/report-agent.mjs` reads it. */
function reportTurns(scenario: HarnessConformanceCase): object[] | undefined {
  const report = (result: unknown, subagent = false) => ({
    call: 'report',
    input: { result },
    subagent,
  });
  const { refused, accepted } = conformance.reports;
  switch (scenario) {
    case 'report':
      return [report(refused), report(accepted), { text: 'Bye.' }];
    case 'report-missing':
      return [{ text: 'Done.' }];
    case 'report-subagent':
      return [report(accepted, true), { text: 'Bye.' }];
    case 'report-hang':
      return [report(accepted), { hang: true }];
    case 'report-exit':
      return [report(accepted), { exit: 3 }];
    default:
      return undefined;
  }
}

/** Native events a built-in fake answers with in one scenario. */
function builtinEvents(harness: Builtin, scenario: HarnessConformanceCase): unknown[] {
  const text = scenario === 'structured' ? '{"ok":true}' : 'hello';
  const failure = scenario === 'protocol-error' || scenario === 'nonzero-stdout';
  const burst = scenario === 'progress';
  if (harness === 'claude')
    return [
      // The progress scenario's burst: native activity the adapter reports through onProgress.
      ...(burst
        ? [
            { type: 'system', subtype: 'init', session_id: 'fake-session', model: 'fake-model' },
            ...['Read', 'Grep', 'Edit'].map((name) => ({
              type: 'assistant',
              message: { content: [{ type: 'tool_use', name, input: { file_path: 'a.ts' } }] },
              session_id: 'fake-session',
            })),
            {
              type: 'assistant',
              message: { content: [{ type: 'text', text }] },
              session_id: 'fake-session',
            },
          ]
        : []),
      scenario === 'rate-limit'
        ? {
            type: 'result',
            subtype: 'error_during_execution',
            is_error: true,
            api_error_status: 429,
            result: 'rate limited',
            session_id: 'fake-session',
          }
        : {
            type: 'result',
            subtype: failure ? 'error_during_execution' : 'success',
            is_error: failure,
            result: failure ? 'fake native failure' : text,
            ...(scenario === 'structured' ? { structured_output: { ok: true } } : {}),
            session_id: 'fake-session',
          },
    ];
  return [
    { type: 'thread.started', thread_id: 'fake-thread' },
    ...(burst
      ? ['ls', 'pwd', 'date'].map((command) => ({
          type: 'item.completed',
          item: { type: 'command_execution', command, status: 'completed' },
        }))
      : []),
    ...(scenario === 'rate-limit'
      ? [
          {
            type: 'turn.failed',
            error: {
              message: JSON.stringify({ status: 429, error: { message: 'quota exceeded' } }),
            },
          },
        ]
      : failure
        ? [{ type: 'turn.failed', error: { message: 'fake native failure' } }]
        : [
            { type: 'item.completed', item: { type: 'agent_message', text } },
            { type: 'turn.completed' },
          ]),
  ];
}

/**
 * The built-in conformance fixture: a fake CLI that marks its start and first input, reports its
 * environment names, then answers with the scenario's native events or hangs until stopped.
 */
function builtinFixture(
  harness: Builtin,
  makeAdapter: (binary: string) => HarnessAdapter = (binary) =>
    harness === 'claude'
      ? new ClaudeAdapter({ binary, killGraceMs: 25 })
      : new CodexAdapter({ binary, killGraceMs: 25 }),
): ConformanceOptions['fixture'] {
  return async (scenario, probe) => {
    const continues = scenario === 'continue';
    const hang = scenario === 'abort' || scenario === 'timeout' || continues;
    const turns = reportTurns(scenario);
    const stdout = builtinEvents(harness, scenario)
      .map((value) => JSON.stringify(value) + '\n')
      .join('');
    const exitCode = ['nonzero-stdout', 'rate-limit'].includes(scenario) ? 1 : 0;
    const binary = await createFakeBinary(
      `fake-${harness}`,
      `
      import { writeFileSync } from 'node:fs';
      writeFileSync(${JSON.stringify(probe.started)}, '');
      let marked = false;
      const mark = () => {
        if (!marked) writeFileSync(${JSON.stringify(probe.input)}, '');
        marked = true;
      };
      for await (const _ of process.stdin) mark();
      mark();
      writeFileSync(${JSON.stringify(probe.environment)}, JSON.stringify(Object.keys(process.env)));
      ${hang ? cappedHang : `process.stdout.write(${JSON.stringify(stdout)}); process.exitCode = ${String(exitCode)};`}
    `,
    );
    const call = {
      runId: 'conformance',
      stepId: scenario,
      attempt: 1,
      idempotencyKey: `conformance/${scenario}`,
    };
    return {
      adapter: makeAdapter(continues ? sessionAgent : turns ? reportAgent : binary.path),
      request: {
        harness,
        revision: 1,
        ...call,
        call,
        options: {
          prompt: 'hello',
          ...(turns
            ? {
                env: {
                  QUIET_CHOIR_FAKE_AGENT: JSON.stringify({ program: harness, turns, stuck: true }),
                },
              }
            : {}),
          ...(continues
            ? {
                env: {
                  CLAUDE_CONFIG_DIR: join(probe.directory, 'home'),
                  CODEX_HOME: join(probe.directory, 'home'),
                  QUIET_CHOIR_FAKE_SESSIONS: JSON.stringify({
                    program: harness,
                    told: probe.told,
                    sessions: [
                      [{ text: 'Working.' }, { hang: true }],
                      [{ text: 'hello' }],
                      [{ text: 'hello' }],
                    ],
                  }),
                },
              }
            : {}),
        },
        cwd: binary.directory,
        outputSchema:
          scenario === 'structured' || turns
            ? {
                type: 'object',
                properties: { ok: { type: 'boolean' } },
                required: ['ok'],
                additionalProperties: false,
              }
            : null,
      },
      ...(hang ? {} : { expectedStdout: stdout }),
      dispose: () => binary.dispose(),
    };
  };
}

// measured: 3.4-3.5 s alone on a busy machine (2.9-3.1 s before the five report scenarios; eighteen
// fake-CLI launches, five of them with a report helper each, plus the 250 ms registration hold and
// the 250 ms timeout), before the three launches of the continue scenario (0.3 s)
const builtinSuiteTimeoutMs = 12_000;
// measured: 'ignores the timeout' 0.6 s alone (an in-process adapter for the scenarios before it,
// then the real hanging Claude fake for the 100 ms timeout plus its 100 ms deadline); the other
// three take 1.3-2.7 s ('leaks CLAUDECODE' is the slowest)
const negativeSuiteTimeoutMs = 12_000;

for (const harness of ['claude', 'codex'] as const)
  it(
    `${harness} passes the public adapter conformance suite with fake binaries`,
    async () => {
      await assertHarnessConformance({
        ...conformance,
        sessions: { outputTokens: 1 },
        fixture: builtinFixture(harness),
      });
    },
    builtinSuiteTimeoutMs,
  );

/** Wrap a built-in Claude adapter so it changes only how it treats the invocation. */
function wrapped(
  change: (
    request: AgentRequest,
    invocation: HarnessInvocation,
  ) => readonly [AgentRequest, HarnessInvocation],
): (binary: string) => HarnessAdapter {
  return (binary) => {
    const inner = new ClaudeAdapter({ binary, killGraceMs: 25 }) as unknown as HarnessAdapter;
    return {
      invoke(request, signal, invocation) {
        if (!invocation) throw new Error('The conformance suite must pass an invocation.');
        const [changed, forwarded] = change(request, invocation);
        return inner.invoke(changed, signal, forwarded);
      },
    };
  };
}
const unregistered = () => Promise.resolve({ release: () => Promise.resolve() });

it.each([
  {
    failure: 'never calls trackProcess',
    adapter: wrapped((request, invocation) => [
      request,
      { ...invocation, trackProcess: unregistered },
    ]),
    message: /^Conformance scenario registration-before-input: .*trackProcess/u,
  },
  {
    failure: 'sends input before registration resolves',
    adapter: wrapped((request, invocation) => [
      request,
      {
        ...invocation,
        trackProcess: (child) => {
          // Starts the durable registration but writes input without waiting for it.
          void invocation.trackProcess(child);
          return unregistered();
        },
      },
    ]),
    message: /^Conformance scenario registration-before-input: .*input/u,
  },
  {
    failure: 'ignores the timeout',
    adapter: wrapped((request, invocation) => {
      const options = { ...request.options };
      const policy = { ...invocation.policy };
      delete options.timeoutMs;
      delete policy.timeoutMs;
      return [
        { ...request, options },
        { ...invocation, policy },
      ];
    }),
    message: /^Conformance scenario timeout: .*still running 100ms after the timeout/u,
    // Only the timeout scenario needs the real (hanging) adapter; the in-process one honors the
    // scenarios before it, which keeps this case fast. The small limits are safe because the
    // adapter never settles: load can only delay the failure.
    mixed: true,
    extra: { timeoutMs: 100, timeoutDeadlineMs: 100 },
  },
  {
    failure: 'leaks CLAUDECODE',
    adapter: (binary: string) =>
      new ClaudeAdapter({ binary, scrubEnv: false, killGraceMs: 25 }) as unknown as HarnessAdapter,
    message: /^Conformance scenario env: .*CLAUDECODE/u,
  },
])(
  'fails an adapter that $failure, naming the scenario',
  async ({ adapter, message, mixed, extra }) => {
    const before = process.env['CLAUDECODE'];
    const real = builtinFixture('claude', adapter);
    const honest = scripted(undefined);
    const fixture: ConformanceOptions['fixture'] = mixed
      ? (scenario, probe) => (scenario === 'timeout' ? real : honest)(scenario, probe)
      : real;
    await expect(assertHarnessConformance({ ...conformance, ...extra, fixture })).rejects.toThrow(
      message,
    );
    // The env scenario restores the host's variables even when the adapter fails it.
    expect(process.env['CLAUDECODE']).toBe(before);
  },
  negativeSuiteTimeoutMs,
);

type Defect =
  | 'live-release'
  | 'double-session'
  | 'no-expected-stdout'
  | 'wrong-transcript'
  | 'unclassified-429'
  | 'propagating-progress'
  | 'unthrottled-progress'
  | 'silent-progress'
  | 'lost-report'
  | 'invented-report'
  | 'any-report'
  | 'deaf-report';

/**
 * An in-process adapter that honors every scenario before the one its defect breaks, so each
 * contract check is shown to fail without a native process. Without a defect it honors every
 * scenario; its timeout path rejects with `ETIMEDOUT` when `invocation.policy.timeoutMs` elapses.
 */
function scripted(defect: Defect | undefined): ConformanceOptions['fixture'] {
  return (scenario, probe) => {
    const call = {
      runId: 'conformance',
      stepId: scenario,
      attempt: 1,
      idempotencyKey: `conformance/${scenario}`,
    };
    const adapter: HarnessAdapter = {
      async invoke(_request, signal, invocation) {
        if (!invocation) throw new Error('The conformance suite must pass an invocation.');
        if (scenario === 'protocol-error' || scenario === 'nonzero-stdout')
          throw new Error('fake native failure');
        if (scenario === 'abort' || scenario === 'timeout')
          return new Promise((_resolve, reject) => {
            const timer = setTimeout(() => {
              reject(Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }));
            }, invocation.policy?.timeoutMs ?? 60_000);
            signal.addEventListener('abort', () => {
              clearTimeout(timer);
              reject(new Error('aborted'));
            });
          });
        if (scenario === 'rate-limit') {
          if (defect === 'unclassified-429') throw new Error('HTTP 429 without a classified kind');
          throw new HarnessError({
            harness: 'scripted',
            kind: 'rate-limit',
            exit: { code: 1, signal: null },
            failure: null,
            reason: 'HTTP 429',
            stderr: '',
            stdout: '',
          });
        }
        if (scenario === 'registration-before-input') {
          writeFileSync(probe.started, '');
          // A reaped child's PID stands in for a finished process; the test runner's is still alive.
          const pid =
            defect === 'live-release' ? process.pid : spawnSync(process.execPath, ['-e', '']).pid;
          const lease = await invocation.trackProcess({
            pid,
            pgid: null,
            binary: 'scripted',
            cwd: tmpdir(),
            startedAt: new Date().toISOString(),
            osStartTime: null,
          });
          writeFileSync(probe.input, '');
          await lease.release();
        }
        const { report } = invocation;
        if (report) {
          const { refused, accepted } = conformance.reports;
          if (scenario === 'report') await report.submit(refused);
          const none = scenario === 'report-missing' || scenario === 'report-subagent';
          if (
            none
              ? scenario === 'report-missing'
                ? defect === 'invented-report'
                : defect === 'any-report'
              : defect !== 'lost-report'
          )
            await report.submit(accepted);
          if (scenario === 'report-hang')
            await new Promise((_resolve, reject) => {
              if (defect !== 'deaf-report')
                signal.addEventListener('abort', () => {
                  reject(new Error('aborted'));
                });
            });
          if (scenario === 'report-exit') throw new Error('exited with code 3');
          return { text: 'Bye.', sessionId: null };
        }
        if (scenario === 'session') {
          await invocation.onSession?.('scripted-session');
          if (defect === 'double-session') await invocation.onSession?.('scripted-session');
          return { text: 'hello', sessionId: 'scripted-session' };
        }
        if (scenario === 'env') writeFileSync(probe.environment, '[]');
        if (scenario === 'progress' && defect !== 'silent-progress') {
          const burst: readonly AgentProgress[] = [
            { kind: 'init', summary: 'scripted initialized' },
            ...['Read', 'Grep', 'Edit', 'Bash'].map((name) => ({
              kind: 'tool' as const,
              summary: `scripted tool: ${name}`,
            })),
          ];
          if (defect === 'propagating-progress')
            // Calls the observer directly, so the observer's exception escapes the call.
            for (const event of burst) invocation.onProgress?.(event);
          else if (defect === 'unthrottled-progress')
            // Swallows observer exceptions but delivers the whole burst.
            for (const event of burst)
              try {
                invocation.onProgress?.(event);
              } catch {
                // Isolated, like createInvocationStream, but not throttled.
              }
          else {
            const stream = createInvocationStream({ invocation });
            for (const event of burst) stream.progress(event);
          }
        }
        if (scenario === 'transcript')
          await invocation.onOutput?.(
            'stdout',
            Buffer.from(defect === 'wrong-transcript' ? 'other' : 'hello'),
          );
        return { text: scenario === 'structured' ? '{"ok":true}' : 'hello', sessionId: null };
      },
    };
    return Promise.resolve({
      adapter,
      request: {
        harness: 'scripted',
        revision: 1,
        ...call,
        call,
        options: { prompt: 'hello' },
        cwd: tmpdir(),
        outputSchema: null,
      },
      ...(defect === 'no-expected-stdout' ? {} : { expectedStdout: 'hello' }),
    });
  };
}

type ContinueDefect =
  | 'no-session-files'
  | 'vague-session-files'
  | 'keeps-nothing'
  | 'starts-again'
  | 'running-total'
  | 'always-keeps';

/** An in-process adapter that keeps conversations as files, and breaks one rule about them. */
function keeping(defect: ContinueDefect | undefined): ConformanceOptions['fixture'] {
  const honest = scripted(undefined);
  return async (scenario, probe) => {
    const fixture = await honest(scenario, probe);
    if (scenario !== 'continue') return fixture;
    const invoke: HarnessAdapter['invoke'] = async (request, signal, invocation) => {
      const { continueFrom, keepSession } = invocation ?? {};
      const goesOn = defect === 'starts-again' ? undefined : continueFrom;
      const session = goesOn?.sessionId ?? `session-${String(request.attempt)}`;
      const message = goesOn?.message ?? request.options.prompt;
      writeFileSync(probe.told, JSON.stringify({ session: goesOn?.sessionId ?? null, message }));
      await invocation?.onSession?.(session);
      if (defect === 'always-keeps' || (keepSession && defect !== 'keeps-nothing'))
        writeFileSync(join(probe.directory, `${session}.jsonl`), 'x');
      if (request.attempt === 1)
        await new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            reject(new Error('aborted'));
          });
          if (defect === 'keeps-nothing') reject(new Error('gone'));
        });
      return {
        text: 'hello',
        sessionId: session,
        usage: { outputTokens: defect === 'running-total' ? 6 : 4 },
      };
    };
    const files = {
      directory: probe.directory,
      patterns: [defect === 'vague-session-files' ? '*.jsonl' : '{session}.jsonl'],
    };
    return {
      ...fixture,
      adapter: defect === 'no-session-files' ? { invoke } : { invoke, sessionFiles: () => files },
    };
  };
}

it.each<[ContinueDefect | undefined, RegExp]>([
  [undefined, /^$/u],
  ['no-session-files', /^Conformance scenario continue: .*must say in sessionFiles/u],
  ['vague-session-files', /^Conformance scenario continue: .*with \{session\} in its last/u],
  ['keeps-nothing', /^Conformance scenario continue: The first start must run until/u],
  ['starts-again', /^Conformance scenario continue: .*must go on with the session/u],
  ['running-total', /^Conformance scenario continue: .*must be its own/u],
  ['always-keeps', /^Conformance scenario continue: .*must leave no conversation on disk/u],
])('checks how an adapter with defect %s goes on with a session', async (defect, message) => {
  const run = assertHarnessConformance({
    ...conformance,
    sessions: { outputTokens: 4 },
    fixture: keeping(defect),
  });
  if (defect === undefined) await run;
  else await expect(run).rejects.toThrow(message);
});

it('leaves the report scenarios out for an adapter that takes no reports', async () => {
  const seen: HarnessConformanceCase[] = [];
  const honest = scripted(undefined);
  const fixture: ConformanceOptions['fixture'] = (scenario, probe) => {
    seen.push(scenario);
    return honest(scenario, probe);
  };
  const { reports, ...rest } = conformance;
  await assertHarnessConformance({ ...rest, fixture });
  expect(seen.filter((name) => name.startsWith('report'))).toEqual([]);
  seen.length = 0;
  await assertHarnessConformance({
    ...rest,
    reports: { ...reports, subagents: false },
    fixture,
  });
  expect(seen.filter((name) => name.startsWith('report'))).toEqual([
    'report',
    'report-missing',
    'report-hang',
    'report-exit',
  ]);
});

/** What the `review` captures of each built-in harness hold. */
const reviews = {
  codex: [
    { severity: 'high', file: 'math.ts', line: 1 },
    { severity: 'medium', file: 'math.ts', line: 2 },
  ],
  claude: [
    { severity: 'high', file: 'math.ts', line: 1 },
    { severity: 'medium', file: 'math.ts', line: 2 },
    { severity: 'low', file: 'math.ts', line: 3 },
  ],
} as const;
const captured = {
  review: 'findings',
  'review-clean': 'clean',
  'review-unusable': 'prose',
  'review-missing-usage': 'findings',
} as const;

/** The scripted fixture, with the real adapter for a review over a captured one. */
function capturedReviews(harness: 'claude' | 'codex'): ConformanceOptions['fixture'] {
  return async (scenario, probe) => {
    if (!Object.hasOwn(captured, scenario)) return scripted(undefined)(scenario, probe);
    const name = `${harness}-review-${captured[scenario as keyof typeof captured]}`;
    const capture = JSON.parse(
      readFileSync(new URL(`./fixtures/harness-review/${name}.json`, import.meta.url), 'utf8'),
    ) as { stdout: string; sessions?: { name: string; text: string }[] };
    let { stdout, sessions = [] } = capture;
    if (scenario === 'review-missing-usage') {
      // Codex's second session file is the reviewer's, which has the token count.
      sessions = sessions.slice(0, 1);
      if (harness === 'claude')
        stdout = stdout.replace(/"(?:usage|modelUsage|total_cost_usd)":/gu, '"unknown":');
    }
    const binary = await createFakeBinary(
      `fake-${harness}`,
      `
    import { mkdirSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    let asked = '';
    for await (const bytes of process.stdin) asked += bytes;
    const directory = join(process.env.CODEX_HOME, 'sessions');
    mkdirSync(directory);
    for (const { name, text } of ${JSON.stringify(sessions)}) writeFileSync(join(directory, name), text);
    // Claude's agent passes on what the prompt says, for the commits of this review.
    const args = /"args":"[^"]*"/u;
    process.stdout.write(${JSON.stringify(stdout)}.replace(args, args.exec(asked)?.[0]));
  `,
    );
    const { request } = await scripted(undefined)(scenario, probe);
    const Adapter = harness === 'claude' ? ClaudeAdapter : CodexAdapter;
    return {
      adapter: new Adapter({ binary: binary.path, killGraceMs: 25 }) as unknown as HarnessAdapter,
      request: {
        ...request,
        harness,
        options: { prompt: '', env: { set: { CODEX_HOME: probe.directory } } },
        cwd: binary.directory,
        review: {
          target: scenario === 'review-clean' ? 'commit' : 'base',
          from: 'a',
          to: 'b',
          focus: null,
          root: '/fixture',
        },
      },
      dispose: () => binary.dispose(),
    };
  };
}

it.each(['claude', 'codex'] as const)(
  '%s passes the review scenarios with its captured reviews',
  async (harness) => {
    await assertHarnessConformance({
      ...conformance,
      review: { findings: reviews[harness] },
      fixture: capturedReviews(harness),
    });
  },
  builtinSuiteTimeoutMs,
);

it.each<[string, HarnessConformanceCase, unknown, RegExp]>([
  ['loses a finding', 'review', { findings: [] }, /^Conformance scenario review: .*every finding/u],
  [
    'lowers a severity',
    'review',
    { findings: [{ severity: 'low' }] },
    /^Conformance scenario review: .*with its severity/u,
  ],
  [
    'invents a finding in a clean review',
    'review-clean',
    { findings: [{}] },
    /^Conformance scenario review-clean: .*no findings/u,
  ],
  [
    'passes a reply that is no review',
    'review-unusable',
    { findings: [] },
    /^Conformance scenario review-unusable: .*took a reply that is no review as pass/u,
  ],
  [
    'reports zero for missing usage',
    'review-missing-usage',
    { usage: { inputTokens: 0 } },
    /^Conformance scenario review-missing-usage: .*inputTokens must stay null/u,
  ],
])('fails an adapter that %s', async (_name, broken, change, message) => {
  const finding = (extra: object) => ({
    title: 'x',
    body: '',
    file: 'math.ts',
    line: 1,
    endLine: null,
    severity: 'high',
    preExisting: false,
    native: null,
    ...extra,
  });
  const right: Partial<Record<HarnessConformanceCase, unknown[]>> = {
    review: [finding({}), finding({ severity: 'medium', line: 2 })],
    'review-missing-usage': [finding({}), finding({ severity: 'medium', line: 2 })],
  };
  const fixture: ConformanceOptions['fixture'] = async (scenario, probe) => {
    const honest = await scripted(undefined)(scenario, probe);
    if (!Object.hasOwn(captured, scenario)) return honest;
    const { findings, usage } = (scenario === broken ? change : {}) as {
      findings?: object[];
      usage?: { inputTokens: number };
    };
    const answer = {
      verdict: 'pass',
      verdictFrom: 'harness',
      summary: '',
      findings: findings?.map(finding) ?? right[scenario] ?? [],
      complete: true,
    };
    return {
      ...honest,
      adapter: {
        invoke: () =>
          Promise.resolve({
            text:
              scenario === 'review-unusable' && findings === undefined
                ? 'It seems fine.'
                : JSON.stringify(answer),
            sessionId: null,
            ...(usage === undefined ? {} : { usage }),
          }),
      },
    };
  };
  await expect(
    assertHarnessConformance({ ...conformance, review: { findings: reviews.codex }, fixture }),
  ).rejects.toThrow(message);
});

it.each([
  ['live-release', /^Conformance scenario registration-before-input: .*reaped/u],
  ['double-session', /^Conformance scenario session: .*exactly once/u],
  ['no-expected-stdout', /^Conformance scenario transcript: .*expectedStdout/u],
  ['wrong-transcript', /^Conformance scenario transcript: .*stdout bytes/u],
  ['unclassified-429', /^Conformance scenario rate-limit: .*'rate-limit'/u],
  ['propagating-progress', /^Conformance scenario progress: .*onProgress/u],
  [
    'unthrottled-progress',
    /^Conformance scenario progress: Adapter delivered progress events \d+ms apart; after the first init event at most one event per 100 ms may reach invocation\.onProgress/u,
  ],
  ['silent-progress', /^Conformance scenario progress: .*native activity.*onProgress/u],
  ['lost-report', /^Conformance scenario report: .*exactly the reports/u],
  ['invented-report', /^Conformance scenario report-missing: .*exactly the reports/u],
  ['any-report', /^Conformance scenario report-subagent: .*subagent's report/u],
  ['deaf-report', /^Conformance scenario report-hang: .*hangs after its report/u],
] as const)('fails an in-process adapter with defect %s', async (defect, message) => {
  await expect(
    assertHarnessConformance({ ...conformance, fixture: scripted(defect) }),
  ).rejects.toThrow(message);
});

it('rejects an adapter whose abort scenario fails before cancellation', async () => {
  const request = {
    harness: 'eager',
    revision: 1,
    runId: 'conformance',
    stepId: 'abort',
    attempt: 1,
    idempotencyKey: 'conformance/abort',
    call: {
      runId: 'conformance',
      stepId: 'abort',
      attempt: 1,
      idempotencyKey: 'conformance/abort',
    },
    options: { prompt: 'hello' },
    cwd: tmpdir(),
    outputSchema: null,
  };
  let aborted: boolean | undefined;
  await expect(
    assertHarnessConformance({
      text: 'hello',
      failureReason: 'fake native failure',
      structured: { ok: true },
      fixture: (scenario) =>
        Promise.resolve({
          request,
          adapter: {
            invoke(_request, signal) {
              if (scenario === 'protocol-error' || scenario === 'nonzero-stdout')
                return Promise.reject(new Error('fake native failure'));
              if (scenario === 'abort') {
                aborted = signal.aborted;
                // Correct in every other scenario; only this one rejects without observing abort.
                return Promise.reject(new Error('missing executable'));
              }
              return Promise.resolve({
                text: scenario === 'structured' ? '{"ok":true}' : 'hello',
                sessionId: null,
              });
            },
          },
        }),
    }),
  ).rejects.toThrow('Adapter rejected before cancellation');
  expect(aborted).toBe(false);
});

it('adds a third harness entirely through the public package contracts and fake CLI on PATH', async () => {
  // A JSONL CLI that cannot enforce a schema: it answers with fenced JSON inside prose.
  const binary = await createFakeBinary(
    'third-agent',
    `
    let input = ''; for await (const chunk of process.stdin) input += chunk;
    const request = JSON.parse(input);
    if (!request.prompt.includes('JSON Schema')) throw new Error('missing prompted instructions');
    const answer = [request.prompt.split('\\n')[0], request.provider, request.thinking,
      process.env.CLAUDECODE ?? 'scrubbed'].join(':');
    const lines = [
      { type: 'session', id: 'third-session-1' },
      { type: 'progress', summary: 'thinking' },
      { type: 'answer', text: 'Sure.\\n\`\`\`json\\n' + JSON.stringify({ answer }) + '\\n\`\`\`' },
    ];
    process.stdout.write(lines.map((line) => JSON.stringify(line)).join('\\n') + '\\n');
  `,
  );
  const stateDir = await mkdtemp(join(tmpdir(), 'choir-kit-run-'));
  const seen: AgentRequest[] = [];
  vi.stubEnv('CLAUDECODE', 'host-session-marker');
  try {
    const third = defineHarness({
      name: 'third-agent',
      revision: 7,
      options: z.object({
        prompt: z.string(),
        provider: z.string(),
        thinking: z.enum(['low', 'high']),
      }),
      capabilities: { structuredOutput: 'prompted' },
      access: () => 'none',
      createAdapter(config) {
        const parsed = z.object({ binary: z.string(), path: z.string() }).parse(config);
        return {
          async invoke(request, signal, supplied) {
            seen.push(request);
            const invocation = supplied ?? standaloneInvocation(request, signal);
            const prompted =
              request.outputSchema === null
                ? undefined
                : promptedStructuredOutput(request.outputSchema);
            let answer: string | undefined;
            const lines = new JsonLines(64 * 1024, async (line) => {
              const event = z
                .object({ type: z.string(), id: z.string(), summary: z.string(), text: z.string() })
                .partial()
                .parse(JSON.parse(line));
              if (event.type === 'session' && event.id) await stream.session(event.id);
              if (event.type === 'progress')
                stream.progress({ kind: 'status', summary: event.summary ?? '' });
              if (event.type === 'answer') answer = event.text;
            });
            const stream = createInvocationStream({
              invocation,
              stdout: (chunk) => lines.feed(chunk),
            });
            const environment = childEnvironment({ set: { PATH: parsed.path } });
            const result = await runProcess({
              binary: parsed.binary,
              env: environment.env,
              inheritEnv: false,
              args: [],
              cwd: request.cwd,
              input: JSON.stringify({
                ...request.options,
                prompt: request.options.prompt + (prompted?.instructions ?? ''),
              }),
              signal,
              timeoutMs: invocation.policy?.timeoutMs ?? 5000,
              maxOutputBytes: 64 * 1024,
              stream: { maxBytes: 1024 * 1024, stdout: stream.stdout, stderr: stream.stderr },
              killGraceMs: 25,
              trackProcess: invocation.trackProcess.bind(invocation),
            });
            await lines.finish();
            if (result.code !== 0 || answer === undefined)
              throw new Error(`third-agent failed: ${result.stderr}`);
            // The session reached the runtime only through createInvocationStream.
            return { text: prompted ? prompted.extract(answer) : answer, sessionId: null };
          },
        };
      },
    });
    const workflow = defineWorkflow({
      name: 'third-package',
      version: '1',
      harnesses: [third],
      input: z.null(),
      output: z.object({ answer: z.string() }),
      async run(ctx) {
        return ctx.agent('third-agent').value('answer', {
          prompt: 'question',
          provider: 'openai',
          thinking: 'high',
          schema: z.object({ answer: z.string() }),
        });
      },
    });
    const options = {
      stateDir,
      runId: 'kit',
      cwd: binary.directory,
      input: null,
      harnessConfigurations: {
        'third-agent': { binary: 'third-agent', path: binary.env['PATH'] ?? '' },
      },
    };
    const first = await runWorkflow(workflow, options);
    expect(first.output).toEqual({ answer: 'question:openai:high:scrubbed' });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      harness: 'third-agent',
      revision: 7,
      runId: 'kit',
      stepId: 'answer',
      attempt: 1,
    });
    expect((await readRun(options)).steps['answer']).toMatchObject({
      kind: 'agent',
      harness: 'third-agent',
      revision: 7,
      attemptHistory: [{ status: 'completed', sessionId: 'third-session-1' }],
    });
    await runWorkflow(workflow, { ...options, resume: true, acceptCodeChange: true });
    expect(seen).toHaveLength(1);
  } finally {
    vi.unstubAllEnvs();
    await binary.dispose();
    await rm(stateDir, { recursive: true, force: true });
  }
});
