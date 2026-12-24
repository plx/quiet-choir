import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import type { AgentRequest, HarnessAdapter } from '../workflow/runtime/harness-model.js';
import type {
  AgentOptions,
  ExecutionPolicy,
  HarnessInvocation,
  HarnessProcess,
  HarnessResponse,
  JsonValue,
  ReportPort,
  ReportVerdict,
  ReviewFinding,
} from '../workflow/runtime/model.js';
import type { AgentProgress } from '../workflow/runtime/agent-stream-model.js';
import { errorKind } from '../workflow/runtime/step-error.js';
import { conversationPath } from '../workflow/runtime/conversation-files.js';
import { reviewAnswerSchema } from '../workflow/runtime/review-schema.js';
import { groupState } from '../processes/identity.js';

/**
 * Required fake CLI scenarios; do not point this suite at an inference-capable installation. In
 * `progress` the fake emits a burst of at least two progress-producing native events with no delay,
 * then succeeds with `options.text`; the suite's `onProgress` observer throws after recording each
 * event, and the call must still resolve. The adapter must report at least one event.
 *
 * The `report` scenarios run only with {@link HarnessConformanceOptions.reports}. Their fake agent
 * uses the report tool that the adapter offers it: in `report` it hands in `refused` and, once it
 * was told so, `accepted`, then ends; in `report-missing` it ends without a report; in
 * `report-subagent` only a subagent reports `accepted`; in `report-hang` it hands in `accepted` and
 * then keeps running until stopped; in `report-exit` it does so and then ends with a failure.
 *
 * The `review` scenarios run only with {@link HarnessConformanceOptions.review}, and their fixture's
 * request has `review`. In `review` the fake reports the findings that the option lists, in
 * `review-clean` it reports a clean change, in `review-unusable` it answers with something that is no
 * review, and in `review-missing-usage` it answers as in `review` without saying what it used.
 *
 * The `continue` scenario runs only with {@link HarnessConformanceOptions.sessions}, and starts the
 * fake three times. Each time the fake writes {@link HarnessConformanceProbe.told}. The first time it
 * reports a session, writes its conversation where `sessionFiles` of the adapter says, and keeps
 * running until stopped. The second time it goes on with that session and succeeds with
 * `options.text`. The third time it starts a session that must leave no conversation, and succeeds.
 */
export type HarnessConformanceCase =
  | 'text'
  | 'structured'
  | 'missing-usage'
  | 'protocol-error'
  | 'nonzero-stdout'
  | 'abort'
  | 'registration-before-input'
  | 'session'
  | 'transcript'
  | 'timeout'
  | 'rate-limit'
  | 'env'
  | 'progress'
  | 'report'
  | 'report-missing'
  | 'report-subagent'
  | 'report-hang'
  | 'report-exit'
  | 'review'
  | 'review-clean'
  | 'review-unusable'
  | 'review-missing-usage'
  | 'continue';

/**
 * Absolute paths, in a private per-scenario directory, of the marker files a fake CLI writes so the
 * suite can observe it without parsing the CLI's protocol. A fake may write them in every scenario.
 */
export interface HarnessConformanceProbe {
  /** The scenario's private directory, removed after the scenario. */
  readonly directory: string;
  /** Created by the fake as soon as it starts, before it reads stdin. */
  readonly started: string;
  /** Created by the fake when stdin first yields data or reaches EOF. */
  readonly input: string;
  /** Written by the fake as `JSON.stringify(Object.keys(process.env))` in the env scenario. */
  readonly environment: string;
  /**
   * Written by the fake in the continue scenario, each time it starts and before it reports its
   * session, as the JSON of `{ session, message }`: the native ID of the session that it was asked to
   * go on with, or null, and what its agent was told, the prompt or the message.
   */
  readonly told: string;
}

/** One test scenario's fake-backed installation and cleanup. */
export interface HarnessConformanceFixture<O extends AgentOptions> {
  /** Adapter connected only to test resources. */
  readonly adapter: HarnessAdapter<O>;
  /** Durable-shaped request for the scenario. */
  readonly request: AgentRequest<O>;
  /**
   * The exact stdout bytes the fake writes; required in the transcript scenario, where the bytes
   * the adapter delivers to `invocation.onOutput('stdout', ...)` must equal it.
   */
  readonly expectedStdout?: string | Uint8Array;
  /** Release caller-owned files after the invocation settles. */
  readonly dispose?: () => Promise<void>;
}

/** Adapter-specific fixture construction; the shared suite owns contract assertions. */
export interface HarnessConformanceOptions<O extends AgentOptions> {
  /**
   * Construct a fake-backed adapter and request for each scenario. Abort and timeout fakes must
   * remain running until stopped. The probe names the marker files the fake writes. The progress
   * fake emits a burst of native activity (at least two progress-producing events, no delay), then
   * succeeds. Every scenario also checks that `invocation.onProgress` deliveries respect the
   * throttle: after the first `init` event, at most one event per 100 ms.
   */
  readonly fixture: (
    scenario: HarnessConformanceCase,
    probe: HarnessConformanceProbe,
  ) => Promise<HarnessConformanceFixture<O>>;
  /** Expected plain response. */
  readonly text: string;
  /** Native failure reason expected in both protocol and nonzero-exit errors. */
  readonly failureReason: string;
  /** Expected JSON value in the structured response text. */
  readonly structured: JsonValue;
  /**
   * For an adapter that hands in answers through `invocation.report`; omission leaves the report
   * scenarios out. The suite stands in for the runtime: it refuses `refused` and accepts `accepted`.
   */
  readonly reports?: {
    /** The first answer of the `report` scenario. */
    readonly refused: JsonValue;
    /** The right answer. */
    readonly accepted: JsonValue;
    /** False for a program that has no subagents, which leaves out `report-subagent`. */
    readonly subagents?: boolean;
  };
  /**
   * For an adapter whose definition says `review: 'native'`; omission leaves the review scenarios
   * out, because the suite does not see the definition. Holds what the `review` fake reports, and the
   * severity, file and line that each finding must have in the answer.
   */
  readonly review?: {
    /** The expected findings, in order; at least one. */
    readonly findings: readonly Pick<ReviewFinding, 'severity' | 'file' | 'line'>[];
  };
  /**
   * For an adapter whose definition says `sessionResume: true`; omission leaves the continue scenario
   * out, because the suite does not see the definition.
   */
  readonly sessions?: {
    /**
     * What the second start of the fake uses, or null when its program does not say. A program that
     * reports a total of the whole conversation has a fake that does so too, and the adapter has to
     * take the first start off.
     */
    readonly outputTokens: number | null;
  };
  /**
   * Milliseconds allowed to settle cancellation in the abort scenario; defaults to 2000. The
   * timeout scenario also uses it when {@link HarnessConformanceOptions.timeoutDeadlineMs} is unset.
   */
  readonly abortDeadlineMs?: number;
  /**
   * The timeout scenario's limit in milliseconds, set on both `request.options.timeoutMs` and
   * `invocation.policy.timeoutMs`; defaults to 250.
   */
  readonly timeoutMs?: number;
  /**
   * Milliseconds after `timeoutMs` that the timeout scenario allows the adapter to settle the
   * timed-out call; defaults to `abortDeadlineMs` (2000). It is independent of the abort scenario,
   * which keeps using `abortDeadlineMs`.
   */
  readonly timeoutDeadlineMs?: number;
}

const scenarios: readonly HarnessConformanceCase[] = [
  'text',
  'structured',
  'missing-usage',
  'protocol-error',
  'nonzero-stdout',
  'abort',
  'registration-before-input',
  'session',
  'transcript',
  'timeout',
  'rate-limit',
  'env',
  'progress',
];
const reportScenarios: readonly HarnessConformanceCase[] = [
  'report',
  'report-missing',
  'report-subagent',
  'report-hang',
  'report-exit',
];
const reviewScenarios: readonly HarnessConformanceCase[] = [
  'review',
  'review-clean',
  'review-unusable',
  'review-missing-usage',
];
/** Host agent-session variables the env scenario sets; none may reach the fake. */
const hostVariables = [
  'CLAUDECODE',
  'CLAUDE_CODE_BRIDGE_SESSION_ID',
  'CLAUDE_PLUGIN_DATA',
  'CODEX_COMPANION_SESSION_ID',
  'CODEX_COMPANION_TRANSCRIPT_PATH',
] as const;
/**
 * Minimum gap, in milliseconds, between delivered progress events after the first `init` event. The
 * contract is one event per 100 ms (`createInvocationStream` throttles to it); the 20 ms of
 * slack covers the observer's timestamp lagging the adapter's throttle clock by a synchronous call
 * that a GC pause can stretch. Load only widens gaps, while an unthrottled burst lands within a few
 * milliseconds.
 */
const progressFloorMs = 80;
/** The documented bound the throttle assertion enforces, for its failure message. */
const progressIntervalMs = 100;
/** How long registration waits for the fake's started marker before failing the fixture. */
const startDeadlineMs = 10_000;
/** How long registration is held, after the fake started, while watching for early input. */
const registrationHoldMs = 250;
const pollMs = 10;

const delay = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

/** Stands in for the runtime's side of the report tool and records what the adapter handed in. */
class RecordingPort implements ReportPort {
  /** Every answer handed in, and `undefined` for a refusal to answer. */
  public readonly submitted: unknown[] = [];
  /** Resolves with the first final verdict. */
  public readonly done: Promise<void>;
  #finish: () => void = () => undefined;

  public constructor(
    public readonly directory: string,
    private readonly accepted: JsonValue,
  ) {
    this.done = new Promise((resolve) => {
      this.#finish = resolve;
    });
  }

  public submit(result: unknown): Promise<ReportVerdict> {
    this.submitted.push(result);
    if (!isDeepStrictEqual(result, this.accepted))
      return Promise.resolve({
        accepted: false,
        final: false,
        message: 'Rejected (1 of 5). Fix this and call report again:\n- conformance refusal',
      });
    this.#finish();
    return Promise.resolve({
      accepted: true,
      final: true,
      message: 'Accepted. Your task is finished. End your turn now.',
    });
  }

  public decline(): Promise<ReportVerdict> {
    this.submitted.push(undefined);
    this.#finish();
    return Promise.resolve({ accepted: true, final: true, message: 'Noted. End your turn now.' });
  }
}

interface Registration {
  /** Times the lease's release was called. */
  releases: number;
  /** Whether the process group was gone at each release. */
  readonly goneAtRelease: boolean[];
  /** Whether a release happened after invoke settled. */
  releasedLate: boolean;
}

/** What the suite's invocation observed during one scenario. */
class Recording {
  public settled = false;
  public readonly registrations: Registration[] = [];
  public readonly sessions: { readonly id: string; readonly late: boolean }[] = [];
  public readonly stdout: Uint8Array[] = [];
  public readonly progress: { readonly event: AgentProgress; readonly at: number }[] = [];
  /** What the throwing progress observer throws, so a rejection can be traced back to it. */
  public readonly observerFailure = new Error('conformance progress observer failure');
  /** Pending registration holds, awaited before assertions. */
  public readonly holds: Promise<void>[] = [];
  public inputBeforeRegistration = false;
  public fixtureError: string | undefined;

  public constructor(
    private readonly probe: HarnessConformanceProbe,
    private readonly hold: boolean,
    private readonly throwFromProgress: boolean,
  ) {}

  public invocation(
    request: AgentRequest,
    signal: AbortSignal,
    policy: ExecutionPolicy,
  ): HarnessInvocation {
    return {
      runId: 'conformance',
      stepId: request.stepId,
      attempt: request.attempt,
      signal,
      policy,
      sessionId: null,
      transcriptPath: join(this.probe.directory, 'transcript.log'),
      trackProcess: (child) => this.track(child),
      onSession: (id) => {
        this.sessions.push({ id, late: this.settled });
        return Promise.resolve();
      },
      onOutput: (stream, chunk) => {
        if (stream === 'stdout') this.stdout.push(Uint8Array.from(chunk));
        return Promise.resolve();
      },
      onProgress: (event) => {
        this.progress.push({ event, at: performance.now() });
        if (this.throwFromProgress) throw this.observerFailure;
      },
    };
  }

  private track(child: HarnessProcess): Promise<{ release(): Promise<void> }> {
    const registration: Registration = { releases: 0, goneAtRelease: [], releasedLate: false };
    this.registrations.push(registration);
    const lease = {
      release: () => {
        registration.releases++;
        registration.goneAtRelease.push(groupState(child) === 'dead');
        if (this.settled) registration.releasedLate = true;
        return Promise.resolve();
      },
    };
    if (!this.hold || this.registrations.length > 1) return Promise.resolve(lease);
    const held = this.watch().then(() => lease);
    this.holds.push(held.then(() => undefined));
    return held;
  }

  /** Hold the first registration open after the fake starts, noting any input that arrives. */
  private async watch(): Promise<void> {
    const startBy = performance.now() + startDeadlineMs;
    while (!existsSync(this.probe.started)) {
      if (performance.now() > startBy) {
        this.fixtureError = `fixture fake did not create probe.started within ${String(startDeadlineMs)}ms of spawn`;
        return;
      }
      await delay(pollMs);
    }
    const holdUntil = performance.now() + registrationHoldMs;
    for (;;) {
      if (existsSync(this.probe.input)) {
        this.inputBeforeRegistration = true;
        return;
      }
      if (performance.now() >= holdUntil) return;
      await delay(pollMs);
    }
  }
}

/** Rethrow any failure as an AssertionError that names the scenario and keeps the original as cause. */
function named(scenario: HarnessConformanceCase, error: unknown): assert.AssertionError {
  const detail = error instanceof Error ? error.message : String(error);
  const failure = new assert.AssertionError({
    message: `Conformance scenario ${scenario}: ${detail}`,
  });
  failure.cause = error;
  return failure;
}

/** The assertion for a progress-scenario rejection, noting whether the observer's error escaped. */
function progressRejection(error: unknown, marker: Error): assert.AssertionError {
  let escaped = false;
  for (let current: unknown = error, depth = 0; depth < 8; depth++) {
    if (current === marker) escaped = true;
    current = current instanceof Error ? current.cause : undefined;
  }
  const detail = error instanceof Error ? error.message : String(error);
  const failure = new assert.AssertionError({
    message: `Adapter must swallow exceptions thrown by invocation.onProgress, but the call rejected with "${detail}"${escaped ? ' (the observer error escaped)' : ''}.`,
  });
  failure.cause = error;
  return failure;
}

/**
 * Fail when progress was delivered faster than the documented throttle: after the first `init`
 * event, at most one event per 100 ms may reach `invocation.onProgress`.
 */
function assertThrottled(
  progress: readonly { readonly event: AgentProgress; readonly at: number }[],
) {
  const firstInit = progress.findIndex(({ event }) => event.kind === 'init');
  for (let index = 1; index < progress.length; index++) {
    if (index === firstInit) continue;
    const gap = (progress[index]?.at ?? 0) - (progress[index - 1]?.at ?? 0);
    assert.ok(
      gap >= progressFloorMs,
      `Adapter delivered progress events ${String(Math.round(gap))}ms apart; after the first init event at most one event per ${String(progressIntervalMs)} ms may reach invocation.onProgress (createInvocationStream throttles this).`,
    );
  }
}

/**
 * Run portable adapter contract assertions against caller-owned fakes, without a test-framework
 * dependency. Every scenario passes the adapter a recording {@link HarnessInvocation} as its third
 * argument. The env scenario sets host-session variables in `process.env` and restores them
 * afterwards, so do not run this suite concurrently with environment-sensitive code in one process.
 */
export async function assertHarnessConformance<O extends AgentOptions>(
  options: HarnessConformanceOptions<O>,
): Promise<void> {
  const { reports } = options;
  assert.notEqual(options.review?.findings.length, 0, 'review.findings must list a finding.');
  for (const scenario of [
    ...scenarios,
    ...(reports === undefined
      ? []
      : reportScenarios.filter(
          (name) => name !== 'report-subagent' || reports.subagents !== false,
        )),
    ...(options.review ? reviewScenarios : []),
    ...(options.sessions ? (['continue'] as const) : []),
  ]) {
    const directory = await mkdtemp(join(tmpdir(), 'quiet-choir-conformance-'));
    const probe: HarnessConformanceProbe = {
      directory,
      started: join(directory, 'started'),
      input: join(directory, 'input'),
      environment: join(directory, 'environment.json'),
      told: join(directory, 'told.json'),
    };
    const saved = new Map(hostVariables.map((name) => [name, process.env[name]]));
    try {
      if (scenario === 'env')
        for (const name of hostVariables) process.env[name] = `conformance-host-${name}`;
      await runScenario(options, scenario, probe);
    } catch (error) {
      throw named(scenario, error);
    } finally {
      for (const [name, value] of saved)
        if (value === undefined) Reflect.deleteProperty(process.env, name);
        else process.env[name] = value;
      await rm(directory, { recursive: true, force: true });
    }
  }
}

/** The three starts of the continue scenario. */
async function assertContinue<O extends AgentOptions>(
  options: HarnessConformanceOptions<O>,
  { adapter, request }: HarnessConformanceFixture<O>,
  probe: HarnessConformanceProbe,
): Promise<void> {
  const files = adapter.sessionFiles?.(request);
  assert.ok(files, 'Adapter must say in sessionFiles where the conversation of this call will be.');
  assert.ok(isAbsolute(files.directory), 'sessionFiles.directory must be absolute.');
  assert.ok(
    files.patterns[0]?.split('/').at(-1)?.includes('{session}'),
    'The first of sessionFiles.patterns must name the conversation, with {session} in its last segment.',
  );
  const told = async () =>
    JSON.parse(await readFile(probe.told, 'utf8')) as Readonly<Record<string, unknown>>;
  /** Start the program, and say which session it reported. */
  const start = (attempt: number, extra: Partial<HarnessInvocation>) => {
    const controller = new AbortController();
    const recording = new Recording(probe, false, false);
    const own = { ...request, attempt, call: { ...request.call, attempt } };
    const settled = Promise.resolve()
      .then(() =>
        adapter.invoke(own, controller.signal, {
          ...recording.invocation(own, controller.signal, {}),
          sessionId: randomUUID(),
          ...extra,
        }),
      )
      .finally(() => {
        controller.abort();
      });
    return { controller, settled, session: () => recording.sessions[0]?.id };
  };

  const first = start(1, { keepSession: true });
  const failure = first.settled.then(
    () => 'it succeeded',
    (error: unknown) => String(error),
  );
  let path: string | undefined;
  const until = performance.now() + startDeadlineMs;
  while (path === undefined) {
    await delay(pollMs);
    const over = await Promise.race([failure, delay(0)]);
    assert.ok(
      over === undefined,
      `The first start must run until it is stopped, but ${String(over)}`,
    );
    const session = first.session();
    if (session !== undefined) path = await conversationPath(files, session);
    assert.ok(
      path !== undefined || performance.now() < until,
      `No conversation of session ${String(session)} where sessionFiles says; honor invocation.keepSession.`,
    );
  }
  first.controller.abort(new Error('conformance stop'));
  await failure;
  assert.equal((await told())['session'], null, 'The first start has no session to go on with.');

  const sessionId = first.session() ?? '';
  const message = 'conformance: go on';
  const second = await start(2, {
    keepSession: true,
    continueFrom: { sessionId, message, path },
  }).settled;
  assert.deepEqual(
    await told(),
    { session: sessionId, message },
    'Adapter must go on with the session of invocation.continueFrom, and send its message and not the prompt.',
  );
  assert.equal(second.text, options.text);
  assert.equal(
    second.usage?.outputTokens ?? null,
    options.sessions?.outputTokens ?? null,
    'The usage of a continued session must be its own, without what the conversation had used before.',
  );

  const third = start(3, {});
  assert.equal((await third.settled).text, options.text);
  const unkept = third.session();
  assert.equal(
    unkept === undefined ? undefined : await conversationPath(files, unkept),
    undefined,
    'Without invocation.keepSession the program must leave no conversation on disk.',
  );
}

/** Check the answer of one review scenario as the runtime reads it. */
async function assertReview<O extends AgentOptions>(
  { review }: HarnessConformanceOptions<O>,
  scenario: HarnessConformanceCase,
  invoked: Promise<HarnessResponse>,
): Promise<void> {
  // What the runtime does with a response: a text that is no answer fails the attempt.
  const read = invoked.then(({ text, usage }) => ({
    answer: reviewAnswerSchema.parse(JSON.parse(text)),
    usage,
  }));
  if (scenario === 'review-unusable') {
    const error = await read.then(
      ({ answer }) => assert.fail(`Adapter took a reply that is no review as ${answer.verdict}.`),
      (cause: unknown) => cause,
    );
    if (error instanceof assert.AssertionError) throw error;
    assert.equal(
      errorKind(error),
      'schema',
      "Adapter must fail a reply that is no review with error kind 'schema'.",
    );
    return;
  }
  const { answer, usage } = await read;
  if (scenario === 'review-clean') {
    assert.deepEqual(answer.findings, [], 'A clean review has no findings.');
    assert.equal(answer.verdict, 'pass', 'A clean review passes.');
    return;
  }
  assert.deepEqual(
    answer.findings.map(({ severity, file, line }) => ({ severity, file, line })),
    review?.findings.map(({ severity, file, line }) => ({ severity, file, line })),
    'Adapter must return every finding in order, with its severity, file and line.',
  );
  if (scenario === 'review-missing-usage')
    for (const field of ['inputTokens', 'outputTokens', 'costUsd'] as const)
      assert.equal(usage?.[field] ?? null, null, `Unavailable ${field} must stay null, not zero.`);
}

async function runScenario<O extends AgentOptions>(
  options: HarnessConformanceOptions<O>,
  scenario: HarnessConformanceCase,
  probe: HarnessConformanceProbe,
): Promise<void> {
  const fixture = await options.fixture(scenario, probe);
  const { adapter, dispose } = fixture;
  if (scenario === 'continue')
    try {
      await assertContinue(options, fixture, probe);
      return;
    } finally {
      await dispose?.();
    }
  const timeoutMs = options.timeoutMs ?? 250;
  const request: AgentRequest<O> =
    scenario === 'timeout'
      ? { ...fixture.request, options: { ...fixture.request.options, timeoutMs } }
      : fixture.request;
  const controller = new AbortController();
  const recording = new Recording(
    probe,
    scenario === 'registration-before-input',
    scenario === 'progress',
  );
  const port =
    options.reports !== undefined && reportScenarios.includes(scenario)
      ? new RecordingPort(join(probe.directory, 'report'), options.reports.accepted)
      : undefined;
  if (port) await mkdir(port.directory, { mode: 0o700 });
  const invocation: HarnessInvocation = {
    ...recording.invocation(
      request,
      controller.signal,
      scenario === 'timeout' ? { timeoutMs } : {},
    ),
    ...(port ? { report: port } : {}),
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const raceDeadline = (ms: number) =>
    new Promise<'deadline'>((resolve) => {
      deadline = setTimeout(() => {
        resolve('deadline');
      }, ms);
    });
  try {
    if (scenario === 'transcript' && fixture.expectedStdout === undefined)
      throw new Error('The fixture must supply expectedStdout for the transcript scenario.');
    const invoked = Promise.resolve().then(() =>
      adapter.invoke(request, controller.signal, invocation),
    );
    const settle = () => {
      recording.settled = true;
    };
    invoked.then(settle, settle);
    if (scenario === 'abort') {
      timer = setTimeout(() => {
        controller.abort(new Error('conformance cancellation'));
      }, 25);
      const result = await Promise.race([
        invoked.then(
          () => 'resolved',
          () => (controller.signal.aborted ? 'aborted' : 'rejected-before-abort'),
        ),
        raceDeadline(options.abortDeadlineMs ?? 2000),
      ]);
      assert.notEqual(
        result,
        'rejected-before-abort',
        'Adapter rejected before cancellation; the abort fixture must stay running until aborted.',
      );
      assert.equal(result, 'aborted', 'Adapter must reject and promptly release work on abort.');
    } else if (port && options.reports) {
      const { refused, accepted } = options.reports;
      if (scenario === 'report-hang') {
        const early = invoked.then(
          () => 'settled',
          () => 'settled',
        );
        assert.equal(
          await Promise.race([port.done.then(() => 'reported'), early]),
          'reported',
          'Adapter must hand in the report while the program is still running.',
        );
        // The runtime aborts too when a program does not end after its final report.
        controller.abort(new Error('conformance end after the final report'));
        assert.equal(
          await Promise.race([early, raceDeadline(options.abortDeadlineMs ?? 2000)]),
          'settled',
          'Adapter must stop a program that hangs after its report when the signal aborts.',
        );
      } else
        // How the program ended is the adapter's to tell; the runtime weighs it against the report.
        await invoked.then(
          () => undefined,
          (error: unknown) => {
            if (scenario !== 'report-exit' && scenario !== 'report-missing') throw error;
          },
        );
      assert.deepEqual(
        port.submitted,
        scenario === 'report'
          ? [refused, accepted]
          : scenario === 'report-missing' || scenario === 'report-subagent'
            ? []
            : [accepted],
        scenario === 'report-subagent'
          ? "Adapter must not hand in a subagent's report as the answer of the call."
          : 'Adapter must hand in exactly the reports that the agent made, in order.',
      );
    } else if (scenario === 'timeout') {
      const timeoutDeadlineMs = options.timeoutDeadlineMs ?? options.abortDeadlineMs ?? 2000;
      const result = await Promise.race([
        invoked.then(
          () => ({ outcome: 'resolved' as const }),
          (error: unknown) => ({
            outcome: 'rejected' as const,
            error,
            aborted: controller.signal.aborted,
          }),
        ),
        raceDeadline(timeoutMs + timeoutDeadlineMs),
      ]);
      assert.ok(
        result !== 'deadline',
        `Adapter must enforce the ${String(timeoutMs)}ms timeout from request.options.timeoutMs or invocation.policy.timeoutMs; it was still running ${String(timeoutDeadlineMs)}ms after the timeout.`,
      );
      assert.equal(
        result.outcome,
        'rejected',
        'Adapter must reject a call that exceeds its timeout.',
      );
      assert.equal(result.aborted, false, 'The timeout must not depend on the abort signal.');
      assert.equal(
        errorKind(result.error),
        'timeout',
        `Adapter must report a timeout as error kind 'timeout'.`,
      );
    } else if (reviewScenarios.includes(scenario)) await assertReview(options, scenario, invoked);
    else if (scenario === 'rate-limit') {
      const error = await invoked.then(
        () => undefined,
        (cause: unknown) => cause ?? new Error('rejected without a reason'),
      );
      assert.ok(error !== undefined, 'Adapter must reject a native 429 failure.');
      assert.equal(
        errorKind(error),
        'rate-limit',
        `Adapter must classify a native 429 failure as error kind 'rate-limit'.`,
      );
    } else if (scenario === 'protocol-error' || scenario === 'nonzero-stdout') {
      await assert.rejects(
        invoked,
        (error: unknown) => error instanceof Error && error.message.includes(options.failureReason),
        `Adapter must reject ${scenario}, preserving native failure evidence.`,
      );
    } else {
      const result = await (scenario === 'progress'
        ? invoked.catch((error: unknown) => {
            throw progressRejection(error, recording.observerFailure);
          })
        : invoked);
      assert.equal(typeof result.text, 'string');
      assert.ok(
        result.sessionId === null || typeof result.sessionId === 'string',
        'Native session identity must be a string or null.',
      );
      if (scenario === 'structured') assert.deepEqual(JSON.parse(result.text), options.structured);
      else assert.equal(result.text, options.text);
      if (scenario === 'missing-usage') {
        for (const field of ['inputTokens', 'outputTokens', 'costUsd'] as const)
          assert.equal(result.usage?.[field] ?? null, null, `Unavailable ${field} must stay null.`);
      }
      if (scenario === 'session') {
        assert.ok(
          typeof result.sessionId === 'string' && result.sessionId.length > 0,
          'The session fixture must report a native session ID in the response.',
        );
        assert.deepEqual(
          recording.sessions,
          [{ id: result.sessionId, late: false }],
          'Adapter must call invocation.onSession exactly once with the reported session ID before settling.',
        );
      }
      if (scenario === 'progress')
        assert.ok(
          recording.progress.length > 0,
          'The progress fixture must make the fake emit native activity that the adapter reports through invocation.onProgress; no event was delivered, so the swallow check would be vacuous.',
        );
      const expected = fixture.expectedStdout;
      if (scenario === 'transcript' && expected !== undefined)
        assert.ok(
          Buffer.concat(recording.stdout).equals(
            typeof expected === 'string' ? Buffer.from(expected) : Buffer.from(expected),
          ),
          `Adapter must deliver exactly the fake's stdout bytes to invocation.onOutput('stdout', ...).`,
        );
    }
    await Promise.all(recording.holds);
    if (recording.fixtureError !== undefined) throw new Error(recording.fixtureError);
    assert.ok(
      recording.sessions.length <= 1,
      'Adapter must call invocation.onSession at most once.',
    );
    assertThrottled(recording.progress);
    if (scenario === 'registration-before-input') {
      await invoked.then(
        () => undefined,
        () => undefined,
      );
      assert.ok(
        recording.registrations.length > 0,
        'Adapter never called invocation.trackProcess for its spawned process.',
      );
      assert.ok(
        !recording.inputBeforeRegistration,
        'Adapter sent input before invocation.trackProcess resolved; register the process before writing stdin.',
      );
      for (const registration of recording.registrations) {
        assert.equal(
          registration.releases,
          1,
          'Adapter must call release() exactly once for each registered process.',
        );
        assert.ok(!registration.releasedLate, 'Adapter must release its process before settling.');
        assert.ok(
          registration.goneAtRelease.every(Boolean),
          'Adapter released its process registration before the process group was reaped.',
        );
      }
    }
    if (scenario === 'env') {
      assert.ok(
        existsSync(probe.environment),
        'The env fixture must write its environment names to probe.environment.',
      );
      const names = JSON.parse(await readFile(probe.environment, 'utf8')) as unknown;
      assert.ok(
        Array.isArray(names),
        'probe.environment must hold a JSON array of environment names.',
      );
      const leaked = hostVariables.filter((name) => names.includes(name));
      assert.deepEqual(
        leaked,
        [],
        `Adapter leaked host-session environment to the fake: ${leaked.join(', ')}.`,
      );
    }
  } finally {
    clearTimeout(timer);
    clearTimeout(deadline);
    controller.abort();
    await dispose?.();
  }
}
