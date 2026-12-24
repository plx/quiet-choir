import { createHash } from 'node:crypto';
import { mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ConfigurationError,
  ExecError,
  FixtureHarness,
  NodeProcessRunner,
  defineWorkflow,
  parseHarnessFixtures,
  readRun,
  runWorkflow,
  z,
  type Command,
  type ExecOptions,
  type ExecResult,
  type FailureOrigin,
  type HarnessFixtures,
  type JsonValue,
  type OutputExcerpt,
  type ProcessRunner,
  type ProcessRunRequest,
  type WorkflowContext,
  type WorkflowDeclaration,
} from '../src/index.js';
import { ThresholdLogger } from '../src/application/execution.js';
import { FixtureExecRules, FixtureProcessRunner } from '../src/harnesses/fixture-exec.js';
import type { FixtureExecCall } from '../src/harnesses/fixture.js';
import { WorkflowExecutor } from '../src/workflow/loader/executor.js';
import { fixturesFromRun } from '../src/workflow/loader/fixtures.js';
import { readHarnessSelection } from '../src/workflow/loader/harness-selection.js';
import { RehearsalHarness } from '../src/workflow/loader/rehearsal.js';
import { staleFixtureWarnings } from '../src/workflow/loader/stale-fixtures.js';
import { digest, jsonValue } from '../src/workflow/runtime/json.js';
import { writeRun, type RunRecord } from '../src/workflow/runtime/store.js';
import { analyzeTypecheckEntrypoint } from '../src/workflow/typecheck/plan.js';
import { TypecheckProgramCache } from '../src/workflow/typecheck/program-cache.js';

// One program cache for the file, so each compile of the engine source after the first reuses its
// parse and checks (see CONTRIBUTING.md, "Test timeouts and storage sync").
const typecheckCache = new TypecheckProgramCache();

const repository = dirname(dirname(fileURLToPath(import.meta.url)));
let root: string;
let stateDir: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'choir-exec-fixtures-')));
  stateDir = join(root, 'state');
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const native = new NodeProcessRunner();
const node = (code: string): Command => [process.execPath, '-e', code];
/** A copy with every measured duration as zero, which is what a command a rule answered reports. */
const unmeasured = <T>(value: T): T =>
  JSON.parse(JSON.stringify(value), (name, entry: unknown) =>
    name === 'durationMs' ? 0 : entry,
  ) as T;
/** The excerpt that a rule holds for output longer than the 2048 characters a failure keeps. */
const ends = (text: string): OutputExcerpt => ({
  head: text.slice(0, 1024),
  tail: text.slice(-1024),
  omittedBytes: Buffer.byteLength(text) - 2048,
});
const definition = <T>(output: z.ZodType<T>, run: (ctx: WorkflowContext) => Promise<T>) =>
  defineWorkflow({ name: 'exec-fixtures', version: '1', input: z.null(), output, run });
const options = (runId = 'run') => ({ cwd: root, stateDir, runId, input: null });
function request(
  command: Command,
  env: Record<string, string> = {},
  input = '',
): ProcessRunRequest {
  return {
    command,
    cwd: '/',
    env,
    inheritEnv: true,
    input,
    timeoutMs: 1000,
    maxOutputBytes: 1000,
    capture: 'truncate',
    schema: null,
  };
}
const at = (stepId: string, attempt = 1) => ({ stepId, attempt });
/** A command a callback or observer issues through `context.exec`. */
const nestedRequest = (command: Command): ProcessRunRequest => ({
  ...request(command),
  nested: true,
});
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
function rules(exec: HarnessFixtures['exec'], commands?: 'fixture') {
  const parsed = parseHarnessFixtures({
    version: 1,
    calls: [],
    exec,
    ...(commands ? { commands } : {}),
  });
  return new FixtureExecRules(parsed.exec, parsed.commands);
}
function rehearsal(fixtures: Omit<HarnessFixtures, 'version' | 'calls'>) {
  const harness = new RehearsalHarness({
    kind: 'fixture',
    config: {},
    fixtures: parseHarnessFixtures({ version: 1, calls: [], ...fixtures }),
  });
  return {
    harness,
    run: { harness, rehearsal: harness.hooks, processRunner: harness.processRunner },
  };
}

describe('exec fixture rules', () => {
  it('validates exactly one of json or stdout, strict keys, step globs, argv prefixes and digests', () => {
    const parse = (rule: object) => parseHarnessFixtures({ version: 1, calls: [], exec: [rule] });
    expect(parse({ step: 'gate-*', json: null }).exec).toEqual([{ step: 'gate-*', json: null }]);
    expect(() => parse({ step: 'x' })).toThrow('Exactly one of json or stdout');
    expect(() => parse({ step: 'x', json: {}, stdout: '' })).toThrow(
      'Exactly one of json or stdout',
    );
    expect(() => parse({ step: 'x', stdout: '', output: 'agent key' })).toThrow();
    expect(() => parse({ exec: 'x', stdout: '' })).toThrow();
    expect(() => parse({ step: 'x[', stdout: '' })).toThrow();
    expect(() => parse({ step: 'x', stdout: '', envSha256: 'abc' })).toThrow();
    expect(() => parse({ step: 'x', stdout: '', inputSha256: sha256('').toUpperCase() })).toThrow();
    expect(() => parse({ step: 'x', stdout: '', argvPrefix: [] })).toThrow();
    expect(() => parse({ step: 'x', stdout: '', code: 256 })).toThrow();
    expect(() => parse({ step: 'x', stdout: '', occurrence: 0 })).toThrow();
    for (const call of [0, -1, 1.5]) expect(() => parse({ step: 'x', stdout: '', call })).toThrow();
    expect(parse({ step: 'x', stdout: '', call: 1 }).exec).toEqual([
      { step: 'x', stdout: '', call: 1 },
    ]);
    expect(() => parseHarnessFixtures({ version: 1, calls: [], commands: 'synthesize' })).toThrow();
    expect(
      parse({
        step: 'x',
        stdout: 'out',
        stderr: 'err',
        code: 2,
        argvPrefix: ['gh'],
        envSha256: digest({}),
        inputSha256: sha256(''),
        attempt: 1,
        occurrence: 1,
      }).exec?.[0],
    ).toMatchObject({ code: 2, argvPrefix: ['gh'] });
  });

  it('accepts exec error rules, keeps result rules valid, and refuses malformed error rules (AC3, AC5)', () => {
    const parse = (rule: object) => parseHarnessFixtures({ version: 1, calls: [], exec: [rule] });
    expect(parse({ step: 'x', error: 'Cannot start gh.' }).exec).toEqual([
      { step: 'x', error: 'Cannot start gh.' },
    ]);
    expect(parse({ step: 'x', error: 'too slow', kind: 'timeout', attempt: 1 }).exec).toEqual([
      { step: 'x', error: 'too slow', kind: 'timeout', attempt: 1 },
    ]);
    expect(() => parse({ step: 'x', error: 'e', stdout: '' })).toThrow('Exactly one of json');
    expect(() => parse({ step: 'x', error: 'e', json: null })).toThrow('Exactly one of json');
    expect(() => parse({ step: 'x', kind: 'timeout', stdout: '' })).toThrow('kind requires error');
    expect(() => parse({ step: 'x', error: 'e', stderr: 'oops' })).toThrow(
      'stderr, code and truncated require json or stdout',
    );
    expect(() => parse({ step: 'x', error: 'e', code: 1 })).toThrow(
      'stderr, code and truncated require json or stdout',
    );
    for (const truncated of [true, false])
      expect(() => parse({ step: 'x', error: 'e', truncated })).toThrow(
        'stderr, code and truncated require json or stdout',
      );
    expect(() => parse({ step: 'x', error: '' })).toThrow();
    expect(() => parse({ step: 'x', error: 'e', kind: 'exploded' })).toThrow();
    const diagnostics = {
      code: null,
      signal: 'SIGTERM',
      stdout: 'half',
      stderr: '',
      truncated: true,
      started: true,
      parsed: { n: null },
    };
    expect(parse({ step: 'x', error: 'e', diagnostics }).exec).toEqual([
      { step: 'x', error: 'e', diagnostics },
    ]);
    expect(() => parse({ step: 'x', stdout: '', diagnostics })).toThrow(
      'diagnostics requires error',
    );
    for (const bad of [{ durationMs: 1 }, { code: 1.5 }, { signal: 9 }, { stdoutTail: 'x' }])
      expect(() => parse({ step: 'x', error: 'e', diagnostics: bad })).toThrow();
    // Result rules are unchanged: stderr and code stay valid, and a result rule may not carry kind.
    expect(parse({ step: 'x', json: null, stderr: 'warn', code: 2 }).exec).toEqual([
      { step: 'x', json: null, stderr: 'warn', code: 2 },
    ]);
    expect(parse({ step: 'x', stdout: 'out' }).exec).toEqual([{ step: 'x', stdout: 'out' }]);
  });

  it('matches argv prefixes only on argv commands, and environment and stdin digests', () => {
    const prefixed = rules([
      { step: '*', argvPrefix: ['gh', 'pr'], stdout: 'prefixed' },
      { step: '*', stdout: 'any' },
    ]);
    expect(prefixed.match(request(['gh', 'pr', 'view']), at('a'))?.index).toBe(0);
    expect(prefixed.match(request(['gh']), at('a'))?.index).toBe(1);
    expect(prefixed.match(request(['gh', 'issue']), at('a'))?.index).toBe(1);
    expect(prefixed.match(request({ shell: 'gh pr view' }), at('a'))?.index).toBe(1);
    const digests = rules([
      { step: 'x', envSha256: digest({ A: '1' }), inputSha256: sha256('in'), stdout: 'both' },
      { step: 'x', envSha256: digest({ A: '1' }), stdout: 'env' },
    ]);
    expect(digests.match(request(['a'], { A: '1' }, 'in'), at('x'))?.index).toBe(0);
    expect(digests.match(request(['a'], { A: '1' }, 'other'), at('x'))?.index).toBe(1);
    expect(digests.match(request(['a'], { A: '2' }, 'in'), at('x'))).toBeUndefined();
    expect(digests.match(request(['a'], { A: '1' }, 'in'), at('y'))).toBeUndefined();
    expect(digests.stale()).toEqual([]);
  });

  it('matches attempts and counts occurrences per rule, independent of earlier rules and stable across retries', () => {
    const attempts = rules([
      { step: 'x', attempt: 1, stdout: 'first' },
      { step: 'x', stdout: 'later' },
    ]);
    expect(attempts.match(request(['a']), at('x', 1))?.index).toBe(0);
    expect(attempts.match(request(['a']), at('x', 2))?.index).toBe(1);

    const gate = [
      { step: 'gate-*', occurrence: 1, stdout: 'failure' },
      { step: 'gate-*', occurrence: 2, stdout: 'success' },
      { step: 'gate-*', stdout: 'fallback' },
    ];
    // An earlier rule that wins gate-a does not stop the gate rules from counting it.
    const shadowed = rules([{ step: 'gate-a', stdout: 'special' }, ...gate]);
    const plain = rules(gate);
    for (const [entries, offset] of [
      [shadowed, 1],
      [plain, 0],
    ] as const) {
      const first = entries.match(request(['ci']), at('gate-a'));
      expect(first?.index).toBe(0);
      expect(entries.match(request(['ci']), at('gate-b'))?.index).toBe(1 + offset);
      // A retry of gate-b keeps its occurrence; a third distinct step falls through.
      expect(entries.match(request(['ci']), at('gate-b', 2))?.index).toBe(1 + offset);
      expect(entries.match(request(['ci']), at('gate-c'))?.index).toBe(2 + offset);
      expect(entries.match(request(['ci']), at('gate-a', 2))?.index).toBe(0);
    }
    expect(shadowed.stale()).toEqual([1]);
    expect(plain.stale()).toEqual([]);
  });

  it('counts the nested commands of one parent as calls, per rule and independent of earlier rules', () => {
    const checks = [
      { step: 'parent', call: 1, stdout: 'a' },
      { step: 'parent', call: 2, stdout: 'b' },
      { step: 'parent', stdout: 'fallback' },
    ];
    const plain = rules(checks);
    const argv = ['gh', 'pr', 'checks'] as const;
    expect(plain.match(nestedRequest(argv), at('parent'))?.index).toBe(0);
    expect(plain.match(nestedRequest(argv), at('parent'))?.index).toBe(1);
    expect(plain.match(nestedRequest(argv), at('parent'))?.index).toBe(2);
    expect(plain.stale()).toEqual([]);
    // An earlier rule that wins a command does not stop the call rules from counting it.
    const shadowed = rules([{ step: 'parent', argvPrefix: ['gh'], stdout: 'special' }, ...checks]);
    expect(shadowed.match(nestedRequest(argv), at('parent'))?.index).toBe(0);
    expect(shadowed.stale()).toEqual([1, 2, 3]);
    const unshadowed = rules([
      { step: 'parent', argvPrefix: ['other'], stdout: 'special' },
      ...checks,
    ]);
    expect(unshadowed.match(nestedRequest(argv), at('parent'))?.index).toBe(1);
    expect(unshadowed.match(nestedRequest(argv), at('parent'))?.index).toBe(2);
  });

  it('counts only the commands an argv prefix admits, separately per attempt and per parent', () => {
    const entries = rules([
      { step: '*', argvPrefix: ['gh', 'pr', 'checks'], call: 2, stdout: 'second checks' },
      { step: '*', argvPrefix: ['gh', 'pr', 'checks'], call: 1, stdout: 'first checks' },
      { step: '*', stdout: 'other' },
    ]);
    const checks = nestedRequest(['gh', 'pr', 'checks']);
    const view = nestedRequest(['gh', 'pr', 'view']);
    expect(entries.match(checks, at('a'))?.index).toBe(1);
    // Other commands in between do not advance the count of the checks rules.
    expect(entries.match(view, at('a'))?.index).toBe(2);
    expect(entries.match(view, at('a'))?.index).toBe(2);
    expect(entries.match(checks, at('a'))?.index).toBe(0);
    expect(entries.match(checks, at('a'))?.index).toBe(2);
    // A retry reruns the callback, so its first command is call 1 again.
    expect(entries.match(checks, at('a', 2))?.index).toBe(1);
    expect(entries.match(checks, at('a', 2))?.index).toBe(0);
    // A different parent counts separately.
    expect(entries.match(checks, at('b'))?.index).toBe(1);
    expect(entries.match(checks, at('b'))?.index).toBe(0);
    expect(entries.stale()).toEqual([]);
  });

  it('combines call with attempt and occurrence, which still counts distinct parents', () => {
    const entries = rules([
      { step: 'p-*', occurrence: 2, call: 2, stdout: 'second parent, second command' },
      { step: 'p-*', attempt: 2, call: 1, stdout: 'retry, first command' },
      { step: 'p-*', stdout: 'fallback' },
    ]);
    const command = nestedRequest(['gh']);
    expect(entries.match(command, at('p-a'))?.index).toBe(2);
    expect(entries.match(command, at('p-a'))?.index).toBe(2);
    expect(entries.match(command, at('p-b'))?.index).toBe(2);
    expect(entries.match(command, at('p-b'))?.index).toBe(0);
    expect(entries.match(command, at('p-a', 2))?.index).toBe(1);
  });

  it('matches a command by its op label, beside the other filters (#675)', () => {
    const labelled = (op: JsonValue, command: Command = ['gh', 'api']): ProcessRunRequest => ({
      ...nestedRequest(command),
      meta: { integration: 'github', op },
    });
    const entries = rules([
      { step: 'review', op: 'pr.head', call: 2, stdout: 'second head' },
      { step: 'review', op: 'pr.head', stdout: 'head' },
      { step: 'review', op: 'repo.info', argvPrefix: ['other'], stdout: 'never' },
    ]);
    expect(entries.match(labelled('pr.head'), at('review'))?.index).toBe(1);
    // Neither another op, nor a label that is not text, nor a command without one counts as a call.
    expect(entries.match(labelled('repo.info'), at('review'))).toBeUndefined();
    expect(entries.match(labelled(['pr.head']), at('review'))).toBeUndefined();
    expect(entries.match(nestedRequest(['gh', 'api']), at('review'))).toBeUndefined();
    expect(entries.match(labelled('pr.head'), at('review'))?.index).toBe(0);
    expect(entries.match(labelled('pr.head'), at('other'))).toBeUndefined();
    expect(entries.stale()).toEqual([2]);
    // A top-level command matches by the meta of its options.
    expect(
      rules([{ step: 'x', op: 'pr.view', stdout: '' }]).match(
        { ...request(['gh']), meta: { op: 'pr.view' } },
        at('x'),
      )?.index,
    ).toBe(0);
    // The label tells the author which op to write.
    expect(entries.unmatched(labelled('repo.info'), at('review')).message).toBe(
      'No exec fixture matches step review: ["gh","api"] (op repo.info, attempt 1).',
    );
    const parse = (op: unknown) =>
      parseHarnessFixtures({ version: 1, calls: [], exec: [{ step: 'x', op, stdout: '' }] });
    for (const op of ['', 1, null]) expect(() => parse(op)).toThrow();
  });

  it('gives a ctx.exec effect call 1 always, so call 2 never matches it and is stale', () => {
    const entries = rules([
      { step: 'x', call: 2, stdout: 'second' },
      { step: 'x', call: 1, stdout: 'first' },
    ]);
    expect(entries.match(request(['a']), at('x', 1))?.index).toBe(1);
    expect(entries.match(request(['a']), at('x', 2))?.index).toBe(1);
    expect(entries.match(request(['a']), at('y'))).toBeUndefined();
    expect(entries.match(request(['a']), at('x', 3))?.index).toBe(1);
    expect(entries.stale()).toEqual([0]);
  });

  it('builds results, refuses unmatched commands with step, argv and attempt, and reports stale rules', () => {
    const entries = rules(
      [
        { step: 'json', json: null, code: 3 },
        { step: 'text', stdout: 'out', stderr: 'err' },
        { step: 'never', stdout: '' },
      ],
      'fixture',
    );
    const json = entries.match(request(['a']), at('json'));
    const text = entries.match(request(['a']), at('text'));
    if (!json || !text) throw new Error('expected matches');
    expect(entries.result(json.rule)).toEqual({
      code: 3,
      signal: null,
      stdout: 'null',
      stderr: '',
      truncated: false,
      durationMs: 0,
    });
    expect(entries.result(text.rule)).toMatchObject({ code: 0, stdout: 'out', stderr: 'err' });
    const refusal = entries.unmatched(request(['gh', 'pr', 'checks']), at('gate-2', 2));
    expect(refusal).toBeInstanceOf(ConfigurationError);
    expect(refusal.message).toBe(
      'No exec fixture matches step gate-2: ["gh","pr","checks"] (attempt 2).',
    );
    expect(entries.unmatched(request({ shell: 'make' }), at('build')).message).toContain(
      '{"shell":"make"}',
    );
    expect(entries.stale()).toEqual([2]);
  });
});

describe('exec error rules', () => {
  it('answers a result rule with its unchanged result and an error rule with an ExecError (AC1, AC3)', async () => {
    const entries = rules([
      { step: 'ok', stdout: 'out', stderr: 'err', code: 3 },
      { step: 'spawn', error: 'Cannot start gh. Is it installed?' },
      { step: 'slow', error: 'exceeded its 1000ms deadline.', kind: 'timeout' },
    ]);
    const ok = entries.match(request(['a']), at('ok'));
    const spawn = entries.match(request(['a']), at('spawn'));
    const slow = entries.match(request(['a']), at('slow'));
    if (!ok || !spawn || !slow) throw new Error('expected matches');
    await expect(entries.answer(ok.rule)).resolves.toEqual(entries.result(ok.rule));
    const failure = async (rule: typeof spawn.rule) => {
      const error: unknown = await entries.answer(rule).then(
        () => undefined,
        (caught: unknown) => caught,
      );
      if (!(error instanceof ExecError)) throw new Error('expected an ExecError');
      return error;
    };
    const spawnFailure = await failure(spawn.rule);
    expect(spawnFailure.kind).toBe('process');
    expect(spawnFailure.message).toBe('Cannot start gh. Is it installed?');
    expect(spawnFailure.diagnostics).toEqual({
      code: null,
      signal: null,
      stdoutTail: '',
      stderrTail: '',
      truncated: false,
      durationMs: 0,
    });
    const slowFailure = await failure(slow.rule);
    expect(slowFailure.kind).toBe('timeout');
    expect(slowFailure.message).toBe('exceeded its 1000ms deadline.');
    expect(slowFailure.diagnostics.code).toBeNull();
  });

  it('builds the diagnostics an error rule describes, as a real failure bounds them (#507)', async () => {
    const answered = async (diagnostics: FixtureExecCall['diagnostics']) => {
      const entries = rules([
        { step: 'x', error: 'e', kind: 'timeout', ...(diagnostics && { diagnostics }) },
      ]);
      const match = entries.match(request(['a']), at('x')) ?? expect.fail();
      const error: unknown = await entries.answer(match.rule).catch((caught: unknown) => caught);
      if (!(error instanceof ExecError)) throw new Error('expected an ExecError');
      return error;
    };
    const none = { code: null, signal: null, stdoutTail: '', stderrTail: '' };
    const idle = { truncated: false, durationMs: 0 };
    // Nothing says whether it started, even when there is output.
    expect((await answered(undefined)).diagnostics).toEqual({ ...none, ...idle });
    expect((await answered({ code: 1, stderr: 'no' })).diagnostics).toEqual({
      ...none,
      ...idle,
      code: 1,
      stderrTail: 'no',
    });
    const full = await answered({
      signal: 'SIGTERM',
      stdout: `S${'x'.repeat(3000)}`,
      truncated: true,
      started: true,
      parsed: [1],
    });
    expect(full.parsed).toEqual([1]);
    expect(full.diagnostics).toEqual({
      ...none,
      signal: 'SIGTERM',
      stdoutHead: `S${'x'.repeat(1023)}`,
      stdoutTail: 'x'.repeat(1024),
      stdoutOmittedBytes: 953,
      truncated: true,
      durationMs: 0,
      started: true,
    });
    // An excerpt gives the same ends, and is a cut capture unless the rule says otherwise.
    const stdout = ends(`S${'x'.repeat(3000)}`);
    const cut = await answered({ signal: 'SIGTERM', stdout, started: true });
    expect(cut.diagnostics).toEqual(full.diagnostics);
    expect((await answered({ stdout, truncated: false })).diagnostics.truncated).toBe(false);
  });

  it('keeps first-match order and occurrence counting for error rules', () => {
    const entries = rules([
      { step: 'poll', attempt: 1, error: 'down' },
      { step: 'poll', attempt: 2, stdout: 'up' },
    ]);
    expect(entries.match(request(['a']), at('poll', 1))?.index).toBe(0);
    expect(entries.match(request(['a']), at('poll', 2))?.index).toBe(1);
    expect(entries.stale()).toEqual([]);
  });
});

describe('dry-run command fixtures', () => {
  it('records the output source and matched rule index of each command (AC2a)', async () => {
    const { harness, run } = rehearsal({ exec: [{ step: 'known', stdout: 'from fixture' }] });
    const result = await runWorkflow(
      definition(z.string(), async (ctx) => {
        const complete = { overflow: 'fail' } as const;
        const known = await ctx.exec('known', ['qc-test-missing-binary', 'known'], complete);
        const other = await ctx.exec('other', ['qc-test-missing-binary', 'other'], complete);
        return `${known.stdout}|${other.stdout}`;
      }),
      { ...options(), ...run },
    );
    expect(result.output).toBe('from fixture|');
    const report = harness.report(result);
    expect(report.commands).toEqual([
      expect.objectContaining({
        stepId: 'known',
        outputSource: 'fixture',
        fixtureIndex: 0,
        error: null,
      }),
      expect.objectContaining({
        stepId: 'other',
        outputSource: 'synthesized',
        fixtureIndex: null,
        error: null,
      }),
    ]);
    expect(report.staleExecFixtures).toEqual([]);
    expect(report.warnings.some((warning) => warning.startsWith('Commands are synthesized'))).toBe(
      true,
    );
  });

  it('fails a missing rule under commands: fixture at its step with the argv, never retried or settled (AC2b)', async () => {
    const { harness, run } = rehearsal({ exec: [], commands: 'fixture' });
    await expect(
      runWorkflow(
        definition(z.string(), async (ctx) => {
          const result = await ctx.exec('missing', ['qc-test-gh', 'pr', 'checks'], {
            retry: { maxAttempts: 3, delayMs: 1 },
          });
          return result.stdout;
        }),
        { ...options(), ...run },
      ),
    ).rejects.toMatchObject({
      stepId: 'missing',
      message: expect.stringContaining(
        'No exec fixture matches step missing: ["qc-test-gh","pr","checks"] (attempt 1).',
      ) as unknown,
    });
    const step = (await readRun(options())).steps['missing'];
    expect(step?.status).toBe('failed');
    expect(step?.settledError).toBeUndefined();
    expect(step?.attempts).toBe(1);
    const report = harness.report(null);
    expect(report.commands).toEqual([
      expect.objectContaining({
        stepId: 'missing',
        outputSource: 'fixture',
        fixtureIndex: null,
        error: 'No exec fixture matches step missing: ["qc-test-gh","pr","checks"] (attempt 1).',
      }),
    ]);
    expect(report.warnings.some((warning) => warning.startsWith('Commands are synthesized'))).toBe(
      false,
    );
  });

  it('reports rules that matched nothing as stale, with a warning (AC2c)', async () => {
    const { harness, run } = rehearsal({
      exec: [
        { step: 'used', stdout: 'ok' },
        { step: 'used', argvPrefix: ['other-program'], stdout: 'never' },
      ],
      commands: 'fixture',
    });
    const result = await runWorkflow(
      definition(
        z.string(),
        async (ctx) => (await ctx.exec('used', ['qc-test-missing-binary'])).stdout,
      ),
      { ...options(), ...run },
    );
    expect(result.output).toBe('ok');
    const report = harness.report(result);
    expect(report.staleExecFixtures).toEqual([1]);
    expect(report.warnings).toContainEqual(
      expect.stringContaining('Exec fixture rules 1 matched no command'),
    );
    expect(report.warnings).toContainEqual(
      expect.stringContaining('check their step, argvPrefix, op, digests, occurrence and call.'),
    );
  });

  it('answers two identical inner commands of one step from different call rules (AC1)', async () => {
    const { harness, run } = rehearsal({
      exec: [
        { step: 'parent', call: 1, stdout: 'pending' },
        { step: 'parent', call: 2, stdout: 'success' },
        { step: 'parent', call: 3, stdout: 'never reached' },
      ],
    });
    const result = await runWorkflow(
      definition(z.array(z.string()), (ctx) =>
        ctx.step('parent', {
          input: null,
          schema: z.array(z.string()),
          run: async (context) => [
            (await context.exec(['gh', 'pr', 'checks'], { overflow: 'fail' })).stdout,
            (await context.exec(['gh', 'pr', 'checks'], { overflow: 'fail' })).stdout,
          ],
        }),
      ),
      { ...options(), ...run },
    );
    expect(result.output).toEqual(['pending', 'success']);
    const report = harness.report(result);
    expect(report.commands).toEqual([
      expect.objectContaining({ stepId: 'parent', outputSource: 'fixture', fixtureIndex: 0 }),
      expect.objectContaining({ stepId: 'parent', outputSource: 'fixture', fixtureIndex: 1 }),
    ]);
    expect(report.staleExecFixtures).toEqual([2]);
  });
});

describe('exec error rules end to end', () => {
  const Settled = z.json();
  const flaky = (retry: { maxAttempts: number; delayMs: number; on?: ['transient'] }) =>
    definition(z.string(), async (ctx) => {
      const result = await ctx.exec('probe', ['qc-test-missing-binary', 'probe'], { retry });
      return result.stdout;
    });
  const exec: NonNullable<HarnessFixtures['exec']> = [
    { step: 'probe', attempt: 1, error: 'exceeded its 1000ms deadline.', kind: 'timeout' },
    { step: 'probe', attempt: 2, stdout: 'recovered' },
  ];
  /** Both ways to run a fixture: --dry-run and --harness fixture, which never spawn here. */
  function runners(fixtures: HarnessFixtures) {
    const harness = new RehearsalHarness({ kind: 'fixture', config: {}, fixtures });
    const refuse = { run: () => Promise.reject(new Error('spawned a real command')) };
    return {
      harness,
      dry: { harness, rehearsal: harness.hooks, processRunner: harness.processRunner },
      fixture: {
        harness: new FixtureHarness(fixtures),
        processRunner: refuse,
        execRunner: new FixtureProcessRunner(fixtures, refuse),
      },
    };
  }

  it('fails ctx.exec with a process ExecError for a spawn failure and records it in the report (AC1)', async () => {
    const fixtures = parseHarnessFixtures({
      version: 1,
      calls: [],
      exec: [{ step: 'probe', error: 'Cannot start gh. Is it installed?' }],
    });
    const workflow = definition(Settled, async (ctx) => {
      try {
        await ctx.exec('probe', ['qc-test-missing-binary']);
        return null;
      } catch (error) {
        if (!(error instanceof ExecError)) throw error;
        return { kind: error.kind, message: error.message, ...error.diagnostics };
      }
    });
    const expected = {
      kind: 'process',
      message: 'Cannot start gh. Is it installed?',
      code: null,
      signal: null,
      stdoutTail: '',
      stderrTail: '',
      truncated: false,
      durationMs: 0,
    };
    const { harness, dry, fixture } = runners(fixtures);
    const dryResult = await runWorkflow(workflow, { ...options('dry'), ...dry });
    expect(dryResult.output).toEqual(expected);
    expect((await runWorkflow(workflow, { ...options('fixture'), ...fixture })).output).toEqual(
      expected,
    );
    const report = harness.report(dryResult);
    expect(report.commands).toEqual([
      expect.objectContaining({
        stepId: 'probe',
        outputSource: 'fixture',
        fixtureIndex: 0,
        error: 'Cannot start gh. Is it installed?',
      }),
    ]);
    expect(report.staleExecFixtures).toEqual([]);
    expect(report.warnings.some((warning) => warning.startsWith('Commands are synthesized'))).toBe(
      false,
    );
  });

  it('retries a simulated timeout under retry.on transient and takes the attempt-2 result rule (AC1)', async () => {
    const fixtures = parseHarnessFixtures({ version: 1, calls: [], exec });
    const workflow = flaky({ maxAttempts: 2, delayMs: 1, on: ['transient'] });
    const { harness, dry, fixture } = runners(fixtures);
    const dryResult = await runWorkflow(workflow, { ...options('dry'), ...dry });
    expect(dryResult.output).toBe('recovered');
    expect(dryResult.steps['probe']?.attempts).toBe(2);
    expect(dryResult.steps['probe']?.attemptHistory?.[0]?.execError).toMatchObject({ code: null });
    expect(harness.report(dryResult).commands.map((entry) => entry.fixtureIndex)).toEqual([0, 1]);
    expect(harness.report(dryResult).commands[0]?.error).toBe('exceeded its 1000ms deadline.');
    expect(harness.report(dryResult).commands[1]?.error).toBeNull();
    const fixtureResult = await runWorkflow(workflow, { ...options('fixture'), ...fixture });
    expect(fixtureResult.output).toBe('recovered');
    expect(fixtureResult.steps['probe']?.attempts).toBe(2);
  });

  it('does not retry a timeout when retry.on excludes it', async () => {
    const fixtures = parseHarnessFixtures({ version: 1, calls: [], exec });
    const { dry } = runners(fixtures);
    await expect(
      runWorkflow(
        definition(z.string(), async (ctx) => {
          const result = await ctx.exec('probe', ['qc-test-missing-binary'], {
            retry: { maxAttempts: 2, delayMs: 1, on: ['process'] },
          });
          return result.stdout;
        }),
        { ...options('dry'), ...dry },
      ),
    ).rejects.toMatchObject({
      stepId: 'probe',
      message: expect.stringContaining('exceeded its 1000ms deadline.') as unknown,
    });
    expect((await readRun(options('dry'))).steps['probe']?.attempts).toBe(1);
  });

  it('settles an error rule under onError: return with its kind and null process fields (AC1)', async () => {
    const fixtures = parseHarnessFixtures({
      version: 1,
      calls: [],
      exec: [{ step: 'probe', error: 'exceeded its 1000ms deadline.', kind: 'timeout' }],
    });
    const workflow = definition(Settled, async (ctx) => {
      const result = await ctx.exec('probe', ['qc-test-missing-binary'], { onError: 'return' });
      return result.ok ? null : jsonValue(result.error);
    });
    const { dry, fixture } = runners(fixtures);
    const dryResult = await runWorkflow(workflow, { ...options('dry'), ...dry });
    expect(dryResult.output).toMatchObject({
      kind: 'timeout',
      message: 'exceeded its 1000ms deadline.',
      code: null,
      signal: null,
    });
    expect(dryResult.steps['probe']?.status).toBe('settled-failed');
    const fixtureResult = await runWorkflow(workflow, { ...options('fixture'), ...fixture });
    expect(fixtureResult.output).toEqual(dryResult.output);
  });

  it('rejects a matched error rule without calling the fallback runner (AC1)', async () => {
    const fixtures = parseHarnessFixtures({
      version: 1,
      calls: [],
      exec: [{ step: 'probe', error: 'Cannot start gh.' }],
    });
    let fallbackCalls = 0;
    const fallback = {
      run: () => {
        fallbackCalls += 1;
        return Promise.reject(new Error('fallback used'));
      },
    };
    const runner = new FixtureProcessRunner(fixtures, fallback);
    const invocation = { ...at('probe'), signal: new AbortController().signal };
    await expect(
      runner.run(request(['gh']), invocation as unknown as Parameters<typeof runner.run>[1]),
    ).rejects.toMatchObject({ kind: 'process', message: 'Cannot start gh.' });
    expect(fallbackCalls).toBe(0);
  });
});

describe('fixture export of exec results', () => {
  it('exports exec results with digests only and replays the same branch under dry-run (AC3)', async () => {
    const workflow = definition(z.string(), async (ctx) => {
      // Prints branch-a only when it really receives stdin and the environment overlay.
      const marker = await ctx.exec(
        'scope/marker',
        node(
          "let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>console.log(d.length>0&&process.env.QC_SECRET?'branch-a':'branch-b'))",
        ),
        {
          env: { QC_SECRET: 'env-secret-value' },
          input: 'stdin-secret-text',
          overflow: 'fail',
        },
      );
      const branch = marker.stdout.trim() === 'branch-a' ? 'A' : 'B';
      const data = await ctx.exec.json('data', node('console.log(JSON.stringify({n:3}))'), {
        schema: z.object({ n: z.number() }),
      });
      const status = await ctx.exec(
        'status',
        node("process.stderr.write('warn');process.exit(3)"),
        { okExitCodes: 'any', overflow: 'fail' },
      );
      return `${branch}:${String(data.n)}:${String(status.code)}:${status.stderr}`;
    });
    const source = await runWorkflow(workflow, {
      ...options('source'),
      harness: new FixtureHarness({ version: 1, calls: [] }),
      processRunner: native,
    });
    expect(source.output).toBe('A:3:3:warn');
    const exported = await new WorkflowExecutor({
      typecheckCache,
      logger: new ThresholdLogger('silent', () => undefined),
    }).execute({ kind: 'workflow.fixtures', runId: 'source', stateDir });
    if (exported.kind !== 'workflow.fixtures.result') throw new Error(JSON.stringify(exported));
    const fixtures = exported.fixtures;
    const summary = (id: string) => source.steps[id]?.exec;
    expect(fixtures.calls).toEqual([]);
    expect(fixtures.commands).toBe('fixture');
    expect(fixtures.exec).toEqual([
      {
        step: 'scope/marker',
        argvPrefix: summary('scope/marker')?.command,
        envSha256: summary('scope/marker')?.envSha256,
        inputSha256: sha256('stdin-secret-text'),
        stdout: 'branch-a\n',
      },
      {
        step: 'data',
        argvPrefix: summary('data')?.command,
        envSha256: digest({}),
        inputSha256: sha256(''),
        json: { n: 3 },
      },
      expect.objectContaining({ step: 'status', stdout: '', stderr: 'warn', code: 3 }),
    ]);
    const text = JSON.stringify(fixtures);
    expect(text).not.toContain('env-secret-value');
    expect(text).not.toContain('stdin-secret-text');

    await writeFile(join(root, 'export.json'), text);
    const selection = await readHarnessSelection('fixture:export.json', undefined, root);
    const harness = new RehearsalHarness(selection);
    const replay = await runWorkflow(workflow, {
      ...options('replay'),
      harness,
      rehearsal: harness.hooks,
      processRunner: harness.processRunner,
    });
    expect(replay.output).toBe(source.output);
    const report = harness.report(replay);
    expect(report.commands.map((entry) => [entry.outputSource, entry.fixtureIndex])).toEqual([
      ['fixture', 0],
      ['fixture', 1],
      ['fixture', 2],
    ]);
    // Synthesis alone takes the other branch.
    const synthesized = new RehearsalHarness({ kind: 'cli', config: {} });
    const other = await runWorkflow(workflow, {
      ...options('synthesized'),
      harness: synthesized,
      rehearsal: synthesized.hooks,
      processRunner: synthesized.processRunner,
    });
    expect(other.output).toMatch(/^B:/u);
  });
});

describe('fixture export of settled and absorbed exec failures', () => {
  const executor = () =>
    new WorkflowExecutor({
      typecheckCache,
      logger: new ThresholdLogger('silent', () => undefined),
    });
  /** A source run with real processes, exported through the executor as the CLI does. */
  async function exportSource<T>(
    workflow: ReturnType<typeof definition<T>>,
    calls: HarnessFixtures['calls'] = [],
  ) {
    const source = await runWorkflow(workflow, {
      ...options('source'),
      harness: new FixtureHarness({ version: 1, calls }),
      processRunner: native,
    });
    const exported = await executor().execute({
      kind: 'workflow.fixtures',
      runId: 'source',
      stateDir,
    });
    if (exported.kind !== 'workflow.fixtures.result') throw new Error(JSON.stringify(exported));
    expect(fixturesFromRun(source)).toEqual(exported.fixtures);
    return { source, fixtures: exported.fixtures };
  }
  /** Replays under --dry-run (from the written file) and under --harness fixture, never spawning. */
  async function replays<T>(workflow: ReturnType<typeof definition<T>>, fixtures: HarnessFixtures) {
    await writeFile(join(root, 'export.json'), JSON.stringify(fixtures));
    const selection = await readHarnessSelection('fixture:export.json', undefined, root);
    const harness = new RehearsalHarness(selection);
    const dry = await runWorkflow(workflow, {
      ...options('dry'),
      harness,
      rehearsal: harness.hooks,
      processRunner: harness.processRunner,
    });
    const refuse = { run: () => Promise.reject(new Error('spawned a real command')) };
    const fixture = await runWorkflow(workflow, {
      ...options('fixture'),
      harness: new FixtureHarness(fixtures),
      processRunner: refuse,
      execRunner: new FixtureProcessRunner(fixtures, refuse),
    });
    return { dry, fixture, report: harness.report(dry) };
  }
  const key = (source: RunRecord, step: string) => ({
    step,
    argvPrefix: source.steps[step]?.exec?.command,
    envSha256: digest({}),
    inputSha256: sha256(''),
  });
  const Shape = z.object({ n: z.number() });
  type Failures = Record<'long' | 'plain', Record<string, unknown>>;

  it('exports settled exit and schema failures in seq order with completed commands, and replays the same errors (AC1, AC2, AC3, AC7)', async () => {
    const workflow = definition(z.json(), async (ctx) => {
      const before = await ctx.exec('before', node("process.stdout.write('first')"));
      const check = await ctx.exec(
        'check',
        node("process.stdout.write('out');process.stderr.write('err');process.exit(4)"),
        { onError: 'return', retry: { maxAttempts: 2, delayMs: 1 } },
      );
      const compact = await ctx.exec.json(
        'compact',
        node('process.stdout.write(JSON.stringify({n:"x"}))'),
        { schema: Shape, onError: 'return' },
      );
      const pretty = await ctx.exec.json(
        'pretty',
        node('console.log(JSON.stringify({n:"y"},null,2))'),
        { schema: Shape, onError: 'return' },
      );
      const exitJson = await ctx.exec.json(
        'exit-json',
        node('process.stdout.write(JSON.stringify({n:1}));process.exit(2)'),
        { schema: Shape, onError: 'return' },
      );
      const after = await ctx.exec('after', node("process.stderr.write('note');process.exit(3)"), {
        okExitCodes: [0, 3],
      });
      return {
        before: before.stdout,
        check: check.ok ? null : jsonValue(check.error),
        compact: compact.ok ? null : jsonValue(compact.error),
        pretty: pretty.ok ? null : jsonValue(pretty.error),
        exitJson: exitJson.ok ? null : jsonValue(exitJson.error),
        after: after.stderr,
      };
    });
    const { source, fixtures } = await exportSource(workflow);
    expect(source.output).toMatchObject({
      check: { kind: 'process', code: 4, attempts: 2, stdoutTail: 'out', stderrTail: 'err' },
      compact: { kind: 'schema', code: 0, parsed: { n: 'x' } },
      pretty: { kind: 'schema', parsed: { n: 'y' } },
      exitJson: { kind: 'process', code: 2, parsed: { n: 1 } },
    });
    expect(fixtures.commands).toBe('fixture');
    expect(fixtures.exec).toEqual([
      { ...key(source, 'before'), stdout: 'first' },
      { ...key(source, 'check'), stdout: 'out', stderr: 'err', code: 4 },
      // The tail is exactly the compact form of parsed.
      { ...key(source, 'compact'), json: { n: 'x' } },
      // Complete pretty-printed output keeps its bytes.
      { ...key(source, 'pretty'), stdout: '{\n  "n": "y"\n}\n' },
      { ...key(source, 'exit-json'), json: { n: 1 }, code: 2 },
      { ...key(source, 'after'), stdout: '', stderr: 'note', code: 3 },
    ]);

    const { dry, fixture, report } = await replays(workflow, fixtures);
    expect(dry.output).toEqual(unmeasured(source.output));
    expect(fixture.output).toEqual(unmeasured(source.output));
    expect(report.commands.map((entry) => [entry.stepId, entry.fixtureIndex])).toEqual([
      ['before', 0],
      ['check', 1],
      ['check', 1],
      ['compact', 2],
      ['pretty', 3],
      ['exit-json', 4],
      ['after', 5],
    ]);
    expect(report.staleExecFixtures).toEqual([]);
    expect(JSON.stringify(fixturesFromRun(dry))).toBe(JSON.stringify(fixtures));
    expect(JSON.stringify(fixturesFromRun(fixture))).toBe(JSON.stringify(fixtures));
  });

  it('exports long output as its recorded head and tail, and long pretty-printed JSON as json: parsed (AC2, AC7)', async () => {
    const big = { items: Array.from({ length: 80 }, (_, index) => ({ index, label: 'item' })) };
    const workflow = definition(z.json(), async (ctx) => {
      const plain = await ctx.exec(
        'plain',
        node(
          "process.stdout.write('START'+'x'.repeat(3000)+'END');process.stderr.write('Error: dep\\n'+'  at x\\n'.repeat(500));process.exitCode=1",
        ),
        { onError: 'return' },
      );
      const long = await ctx.exec.json(
        'long',
        node(`console.log(JSON.stringify(${JSON.stringify(big)},null,2))`),
        { schema: Shape, onError: 'return' },
      );
      return {
        plain: plain.ok ? null : jsonValue(plain.error),
        long: long.ok ? null : jsonValue(long.error),
      };
    });
    const { source, fixtures } = await exportSource(workflow);
    const stdoutHead = `START${'x'.repeat(1019)}`;
    const plainTail = `${'x'.repeat(1021)}END`;
    const stderr = `Error: dep\n${'  at x\n'.repeat(500)}`;
    expect(source.output).toMatchObject({
      plain: {
        // The replay below compares the message too: it quotes only what the rule carries.
        message: expect.stringMatching(
          /^Command exited with 1\. stderr: Error: dep at x at x .* … .* at x$/u,
        ) as unknown,
        stdoutHead,
        stdoutTail: plainTail,
      },
    });
    expect(JSON.stringify(big, null, 2).length).toBeGreaterThan(2048);
    expect(fixtures.exec).toEqual([
      {
        ...key(source, 'plain'),
        stdout: { head: stdoutHead, tail: plainTail, omittedBytes: 960 },
        stderr: ends(stderr),
        code: 1,
        // The capture was complete: only the record leaves the middle out.
        truncated: false,
      },
      { ...key(source, 'long'), json: big },
    ]);

    const { dry, fixture } = await replays(workflow, fixtures);
    // The long JSON replays from the compact form of parsed, so only its whitespace differs.
    const { long: sourceLong, plain: sourcePlain } = unmeasured(source.output) as Failures;
    for (const replay of [dry, fixture]) {
      const { long, plain } = replay.output as Failures;
      expect(plain).toEqual(sourcePlain);
      const { stdoutHead, stdoutTail, stdoutOmittedBytes, ...rest } = long;
      const {
        stdoutHead: sourceHead,
        stdoutTail: sourceTail,
        stdoutOmittedBytes: sourceOmitted,
        ...sourceRest
      } = sourceLong;
      expect(rest).toEqual(sourceRest);
      expect(stdoutHead).toBe(JSON.stringify(big).slice(0, 1024));
      expect(sourceHead).toBe(JSON.stringify(big, null, 2).slice(0, 1024));
      expect(stdoutTail).toBe(JSON.stringify(big).slice(-1024));
      expect(sourceTail).toBe(JSON.stringify(big, null, 2).concat('\n').slice(-1024));
      expect(stdoutOmittedBytes).toBe(JSON.stringify(big).length - 2048);
      expect(sourceOmitted).toBe(JSON.stringify(big, null, 2).length + 1 - 2048);
      expect(JSON.stringify(fixturesFromRun(replay))).toBe(JSON.stringify(fixtures));
    }
  });

  it('exports complete output past the tail bound as a result, and the same record without its head as an error (#762)', async () => {
    // Not JSON (no `parsed`), but its last 1024 characters are valid JSON that matches the schema.
    const complete = `x${' '.repeat(1100)}{"n":1}`;
    const workflow = definition(z.json(), async (ctx) => {
      const long = await ctx.exec.json(
        'long',
        node(
          `process.stdout.write(${JSON.stringify(complete)});process.stderr.write('e'.repeat(1500))`,
        ),
        { schema: Shape, onError: 'return' },
      );
      return long.ok ? 'ran' : jsonValue(long.error);
    });
    const { source, fixtures } = await exportSource(workflow);
    // A schema failure's message quotes no stderr.
    expect(source.output).toMatchObject({
      kind: 'schema',
      message: expect.not.stringContaining('stderr') as unknown,
      stdoutHead: complete.slice(0, -1024),
      stderrHead: 'e'.repeat(476),
      stderrTail: 'e'.repeat(1024),
    });
    expect(fixtures.exec).toEqual([
      { ...key(source, 'long'), stdout: complete, stderr: 'e'.repeat(1500) },
    ]);
    const { dry, fixture } = await replays(workflow, fixtures);
    for (const replay of [dry, fixture]) {
      expect(replay.output).toEqual(unmeasured(source.output));
      expect(fixturesFromRun(replay)).toEqual(fixtures);
    }
    // A record from before schema revision 23 has a full tail and does not say that it was cut.
    const old = structuredClone(source);
    delete (old.steps['long']?.settledError as { stdoutHead?: string }).stdoutHead;
    expect(fixturesFromRun(old).exec).toMatchObject([
      { step: 'long', kind: 'schema', diagnostics: { code: 0, stdout: complete.slice(-1024) } },
    ]);
  });

  it('exports an unparsed schema failure whose output may be cut as an error rule (AC2, #507)', async () => {
    // More than 1024 whitespace characters on both sides of an invalid one, then schema-valid JSON:
    // the stdout is not JSON (no `parsed`), but the recorded head and tail are together, so a
    // result rule would replay as a success.
    const hidden = `${' '.repeat(1100)}x${' '.repeat(1100)}{"n":1}`;
    const workflow = definition(z.json(), async (ctx) => {
      const long = await ctx.exec.json(
        'long',
        node(`process.stdout.write(${JSON.stringify(hidden)})`),
        { schema: Shape, onError: 'return' },
      );
      return long.ok ? 'ran' : long.error.kind;
    });
    const { source, fixtures } = await exportSource(workflow);
    expect(source.output).toBe('schema');
    expect(source.steps['long']?.status).toBe('settled-failed');
    const recorded = hidden.slice(0, 1024) + hidden.slice(-1024);
    expect(JSON.parse(recorded)).toEqual({ n: 1 });
    await expectErrorRule(workflow, source, fixtures, 'long', {
      error: source.steps['long']?.settledError?.message ?? '',
      kind: 'schema',
      diagnostics: { code: 0, stdout: ends(hidden), truncated: false, started: true },
    });
  });

  /** The export is one error rule for `stepId`, and its replays fail the same way and export it again. */
  async function expectErrorRule<T>(
    workflow: ReturnType<typeof definition<T>>,
    source: RunRecord,
    fixtures: HarnessFixtures,
    stepId: string,
    outcome: Pick<FixtureExecCall, 'error' | 'kind' | 'diagnostics'>,
  ) {
    expect(fixtures).toEqual({
      version: 1,
      unmatched: 'error',
      calls: [],
      exec: [{ ...key(source, stepId), ...outcome }],
      commands: 'fixture',
    });
    const { dry, fixture } = await replays(workflow, fixtures);
    for (const replay of [dry, fixture]) {
      expect(replay.output).toEqual(source.output);
      expect(replay.steps[stepId]?.status).toBe(source.steps[stepId]?.status);
      expect(replay.steps[stepId]?.error).toBe(source.steps[stepId]?.error);
      const settled = source.steps[stepId]?.settledError;
      expect(replay.steps[stepId]?.settledError).toEqual(settled && unmeasured(settled));
      expect(JSON.stringify(fixturesFromRun(replay))).toBe(JSON.stringify(fixtures));
    }
  }

  it('exports an absorbed exec.json exit failure whose cut output could replay as parsed as an error rule (AC2, AC5, #507)', async () => {
    // Valid JSON longer than the recorded head and tail: the record of a thrown ExecError keeps no
    // `parsed`, but the two are valid JSON, so replaying them could invent a `parsed` value.
    const padded = `${' '.repeat(2200)}{"n":1}`;
    const workflow = definition(z.string(), async (ctx) => {
      try {
        await ctx.exec.json(
          'probe',
          node(`process.stdout.write(${JSON.stringify(padded)});process.exit(1)`),
          {
            schema: Shape,
          },
        );
        return 'ran';
      } catch (error) {
        if (!(error instanceof ExecError)) throw error;
        return error.kind;
      }
    });
    const { source, fixtures } = await exportSource(workflow);
    expect(source.output).toBe('process');
    expect(source.steps['probe']?.status).toBe('failed');
    const recorded = padded.slice(0, 1024) + padded.slice(-1024);
    expect(JSON.parse(recorded)).toEqual({ n: 1 });
    await expectErrorRule(workflow, source, fixtures, 'probe', {
      error: 'Command exited with 1.',
      diagnostics: { code: 1, stdout: ends(padded), truncated: false, started: true },
    });
  });

  it('exports a settled exec.json exit failure with invalid stdout that is cut as an error rule (AC2, #507)', async () => {
    // Not JSON (so no `parsed`), but its recorded head and tail are together.
    const hidden = `${' '.repeat(1100)}x${' '.repeat(1100)}{"n":1}`;
    const workflow = definition(z.string(), async (ctx) => {
      const result = await ctx.exec.json(
        'probe',
        node(`process.stdout.write(${JSON.stringify(hidden)});process.exit(1)`),
        { schema: Shape, onError: 'return' },
      );
      return result.ok ? 'ran' : result.error.kind;
    });
    const { source, fixtures } = await exportSource(workflow);
    expect(source.output).toBe('process');
    expect(source.steps['probe']?.status).toBe('settled-failed');
    await expectErrorRule(workflow, source, fixtures, 'probe', {
      error: 'Command exited with 1.',
      diagnostics: {
        code: 1,
        stdout: ends(hidden),
        truncated: false,
        started: true,
      },
    });
  });

  it('exports a settled exec.json exit failure recorded as truncated as an error rule (AC2, #507)', async () => {
    // A custom runner can report a truncated capture whose short stdout is still complete JSON. The
    // runtime keeps no `parsed` for it, but replaying the tail would invent one.
    const workflow = definition(z.string(), async (ctx) => {
      const result = await ctx.exec.json(
        'probe',
        node('process.stdout.write(\'{"n":1}\');process.exit(1)'),
        { schema: Shape, onError: 'return' },
      );
      return result.ok ? 'ran' : result.error.kind;
    });
    const truncating = {
      run: async (...args: Parameters<typeof native.run>) => ({
        ...(await native.run(...args)),
        truncated: true,
      }),
    };
    const source = await runWorkflow(workflow, {
      ...options('source'),
      harness: new FixtureHarness({ version: 1, calls: [] }),
      processRunner: truncating,
    });
    expect(source.output).toBe('process');
    expect(source.steps['probe']?.status).toBe('settled-failed');
    expect(source.steps['probe']?.execError).toMatchObject({
      truncated: true,
      stdoutTail: '{"n":1}',
    });
    await expectErrorRule(workflow, source, fixturesFromRun(source), 'probe', {
      error: 'Command exited with 1.',
      diagnostics: { code: 1, stdout: '{"n":1}', truncated: true, started: true },
    });
  });

  it('exports an error rule when json: parsed would serialize past the parsed byte bound (AC2, #507)', async () => {
    // 15000 bytes as printed, which the runtime keeps as `parsed`, but 66000 bytes once each 1e20
    // is re-serialized as 100000000000000000000, so the replay would lose `parsed`.
    const printed = `[${'1e20,'.repeat(2999)}1e20]`;
    expect(Buffer.byteLength(printed)).toBeLessThan(16_384);
    const workflow = definition(z.string(), async (ctx) => {
      const result = await ctx.exec.json(
        'probe',
        node(`process.stdout.write(${JSON.stringify(printed)});process.exit(1)`),
        { schema: z.array(z.number()), onError: 'return' },
      );
      return result.ok
        ? 'ran'
        : `${result.error.kind}:${result.error.parsed === undefined ? 'none' : 'parsed'}`;
    });
    const { source, fixtures } = await exportSource(workflow);
    expect(source.output).toBe('process:parsed');
    expect(Buffer.byteLength(JSON.stringify(JSON.parse(printed)))).toBeGreaterThan(16_384);
    await expectErrorRule(workflow, source, fixtures, 'probe', {
      error: 'Command exited with 1.',
      diagnostics: {
        code: 1,
        stdout: ends(printed),
        truncated: false,
        started: true,
        parsed: JSON.parse(printed) as JsonValue,
      },
    });
  });

  it('still exports and replays an unparsed schema failure whose tail is under 1024 characters (AC2, AC7)', async () => {
    const workflow = definition(z.json(), async (ctx) => {
      const short = await ctx.exec.json('short', node("process.stdout.write('not json')"), {
        schema: Shape,
        onError: 'return',
      });
      return short.ok ? null : jsonValue(short.error);
    });
    const { source, fixtures } = await exportSource(workflow);
    expect(source.output).toMatchObject({ kind: 'schema', stdoutTail: 'not json' });
    expect(fixtures).toMatchObject({
      commands: 'fixture',
      exec: [{ ...key(source, 'short'), stdout: 'not json' }],
    });
    const { dry, fixture } = await replays(workflow, fixtures);
    expect(dry.output).toEqual(unmeasured(source.output));
    expect(fixture.output).toEqual(unmeasured(source.output));
  });

  it('exports an accepted nonzero exit without JSON as a stdout and code rule and replays kind process (#349)', async () => {
    const workflow = definition(z.json(), async (ctx) => {
      const failures: JsonValue[] = [];
      for (const [id, stdout] of [
        ['empty', ''],
        ['unclosed', '[{"n":1}'],
      ] as const) {
        const read = await ctx.exec.json(
          id,
          node(`process.stdout.write(${JSON.stringify(stdout)});process.exit(1)`),
          { schema: Shape, okExitCodes: [0, 1], onError: 'return' },
        );
        failures.push(read.ok ? null : jsonValue(read.error));
      }
      return failures;
    });
    const { source, fixtures } = await exportSource(workflow);
    const output = source.output as Record<string, unknown>[];
    expect(output).toHaveLength(2);
    for (const failure of output) {
      expect(failure).toMatchObject({ kind: 'process', code: 1 });
      expect(failure['message']).toMatch(/^Command exited with 1 without JSON on stdout: /u);
      expect(failure).not.toHaveProperty('parsed');
    }
    expect(fixtures).toMatchObject({
      commands: 'fixture',
      exec: [
        { ...key(source, 'empty'), stdout: '', code: 1 },
        { ...key(source, 'unclosed'), stdout: '[{"n":1}', code: 1 },
      ],
    });
    const { dry, fixture } = await replays(workflow, fixtures);
    expect(dry.output).toEqual(unmeasured(source.output));
    expect(fixture.output).toEqual(unmeasured(source.output));
  });

  it('exports a command with passEnv without its host values, and matches it on another host (#792)', async () => {
    const workflow = definition(z.string(), async (ctx) => {
      const passEnv = ['PATH', 'QC_FIXTURE_HOST'];
      const print = 'process.stdout.write(String(process.env.QC_FIXTURE_HOST.length))';
      return (await ctx.exec('env', node(print), { inheritEnv: false, passEnv })).stdout;
    });
    vi.stubEnv('QC_FIXTURE_HOST', 'host-one');
    try {
      const { source, fixtures } = await exportSource(workflow);
      expect(source.output).toBe('8');
      expect(fixtures.exec).toEqual([{ ...key(source, 'env'), stdout: '8' }]);
      expect(JSON.stringify([source, fixtures])).not.toContain('host-one');
      vi.stubEnv('QC_FIXTURE_HOST', 'another-host');
      const { dry, fixture } = await replays(workflow, fixtures);
      expect([dry.output, fixture.output]).toEqual(['8', '8']);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('exports a failure the workflow absorbed with try/catch, and the replay catch sees the same error (AC5)', async () => {
    const workflow = definition(z.json(), async (ctx) => {
      try {
        await ctx.exec('probe', node("process.stderr.write('nope');process.exit(2)"));
        return null;
      } catch (error) {
        if (!(error instanceof ExecError)) throw error;
        return {
          kind: error.kind,
          message: error.message,
          code: error.diagnostics.code,
          signal: error.diagnostics.signal,
          stdoutTail: error.diagnostics.stdoutTail,
          stderrTail: error.diagnostics.stderrTail,
        };
      }
    });
    const { source, fixtures } = await exportSource(workflow);
    expect(source.status).toBe('completed');
    expect(source.steps['probe']?.status).toBe('failed');
    expect(source.output).toEqual({
      kind: 'process',
      message: 'Command exited with 2. stderr: nope',
      code: 2,
      signal: null,
      stdoutTail: '',
      stderrTail: 'nope',
    });
    expect(fixtures).toMatchObject({
      commands: 'fixture',
      exec: [{ ...key(source, 'probe'), stdout: '', stderr: 'nope', code: 2 }],
    });
    const { dry, fixture } = await replays(workflow, fixtures);
    expect(dry.output).toEqual(source.output);
    expect(fixture.output).toEqual(source.output);
    expect(JSON.stringify(fixturesFromRun(dry))).toBe(JSON.stringify(fixtures));
  });

  /** A parent that declares `children` and settles each one under `onError: 'return'`. */
  const settledParent = (
    children: readonly WorkflowDeclaration[],
    frames: readonly (readonly [string, number])[],
  ) =>
    // Cast to the childless type the replay helpers take; declared children do not change how it runs.
    defineWorkflow({
      name: 'exec-fixtures',
      version: '1',
      input: z.null(),
      output: z.json(),
      children,
      async run(ctx) {
        const out: Record<string, unknown> = {};
        for (const [id, index] of frames) {
          const result = await ctx.workflow(id, children[index] as never, null, {
            onError: 'return',
          });
          out[id] = result.ok
            ? { ok: jsonValue(result.value) }
            : {
                kind: result.error.kind,
                message: result.error.message,
                stepId: result.error.stepId,
                attempts: result.error.attempts,
              };
        }
        return jsonValue(out);
      },
    }) as unknown as ReturnType<typeof definition<JsonValue>>;
  const kid = (name: string, run: (ctx: WorkflowContext) => Promise<unknown>) =>
    defineWorkflow({
      name,
      version: '1',
      input: z.null(),
      output: z.json(),
      run: async (ctx) => jsonValue(await run(ctx)),
    });
  const settledOutcomes = (run: RunRecord) =>
    Object.fromEntries(
      Object.entries(run.children ?? {})
        .filter(([, frame]) => frame.settled)
        .map(([id, frame]) => [id, frame.settled?.outcome]),
    );

  describe('inside settled child frames (#383)', () => {
    const innerKid = kid('inner-kid', (ctx) =>
      ctx.exec('probe', node("process.stderr.write('deep');process.exit(5)")),
    );
    const children = [
      kid('agent-kid', (ctx) => ctx.claude.text('ask', { prompt: 'x' })),
      kid('exec-kid', (ctx) =>
        ctx.exec('probe', node("process.stderr.write('nope');process.exit(2)")),
      ),
      kid('mixed-kid', async (ctx) => {
        const first = await ctx.claude.text('first', { prompt: 'x' });
        const broken = await ctx.codex.text('broken', { prompt: 'y' }).catch(() => 'caught');
        await ctx.exec('probe', node('process.exit(3)'));
        return [first, broken];
      }),
      defineWorkflow({
        name: 'outer-kid',
        version: '1',
        input: z.null(),
        output: z.json(),
        children: [innerKid],
        run: async (ctx) => jsonValue(await ctx.workflow('inner', innerKid, null)),
      }),
    ];
    const parent = settledParent(children, [
      ['a', 0],
      ['x', 1],
      ['m', 2],
      ['o', 3],
    ]);
    const sourceCalls: HarnessFixtures['calls'] = [
      { step: 'a/ask', error: 'boom', kind: 'rate-limit' },
      { step: 'm/first', text: 'one' },
      { step: 'm/broken', error: 'odd' },
    ];

    it('exports failed agent and exec steps inside settled child frames and replays the same settled errors (#383)', async () => {
      const { source, fixtures } = await exportSource(parent, sourceCalls);
      expect(source.status).toBe('completed');
      for (const id of ['a/ask', 'x/probe', 'm/broken', 'm/probe', 'o/inner/probe']) {
        expect(source.steps[id]?.status, id).toBe('failed');
      }
      expect(source.steps['m/first']?.status).toBe('completed');
      const expectedOutput = {
        a: { kind: 'rate-limit', message: 'Step a/ask: boom', stepId: 'a/ask', attempts: 1 },
        x: {
          kind: 'process',
          message: 'Command exited with 2. stderr: nope',
          stepId: 'x/probe',
          attempts: 1,
        },
        m: { kind: 'process', message: 'Command exited with 3.', stepId: 'm/probe', attempts: 1 },
        o: {
          kind: 'process',
          message: 'Command exited with 5. stderr: deep',
          stepId: 'o/inner/probe',
          attempts: 1,
        },
      };
      expect(source.output).toEqual(expectedOutput);
      const sourceOutcomes = settledOutcomes(source);
      expect(Object.keys(sourceOutcomes).sort()).toEqual(['a', 'm', 'o', 'x']);
      for (const outcome of Object.values(sourceOutcomes))
        expect(outcome).toMatchObject({ ok: false });

      expect(fixtures.commands).toBe('fixture');
      expect(fixtures.calls).toEqual([
        { step: 'a/ask', harness: 'claude', error: 'boom', kind: 'rate-limit' },
        {
          step: 'm/first',
          harness: 'claude',
          output: 'one',
          usage: { costUsd: null, inputTokens: null, outputTokens: null },
        },
        { step: 'm/broken', harness: 'codex', error: 'odd' },
      ]);
      expect(fixtures.exec).toEqual([
        { ...key(source, 'x/probe'), stdout: '', stderr: 'nope', code: 2 },
        { ...key(source, 'm/probe'), stdout: '', code: 3 },
        { ...key(source, 'o/inner/probe'), stdout: '', stderr: 'deep', code: 5 },
      ]);

      const { dry, fixture, report } = await replays(parent, fixtures);
      for (const replay of [dry, fixture]) {
        expect(replay.status).toBe('completed');
        expect(replay.output).toEqual(source.output);
        expect(settledOutcomes(replay)).toEqual(sourceOutcomes);
        expect(JSON.stringify(fixturesFromRun(replay))).toBe(JSON.stringify(fixtures));
      }
      expect(report.staleExecFixtures).toEqual([]);
      expect(report.staleCallFixtures).toEqual([]);
    });

    it('forks a run so that a settled frame reruns against the exported rules and settles the same errors (#383)', async () => {
      const { source, fixtures } = await exportSource(parent, sourceCalls);
      const refuse = { run: () => Promise.reject(new Error('spawned a real command')) };
      const fork = await runWorkflow(parent, {
        ...options('fork'),
        forkFrom: { runId: 'source', invalidate: ['a/*', 'x/*', 'm/*', 'o/**'] },
        harness: new FixtureHarness(fixtures),
        processRunner: refuse,
        execRunner: new FixtureProcessRunner(fixtures, refuse),
      });
      expect(fork.status).toBe('completed');
      expect(fork.output).toEqual(source.output);
      expect(settledOutcomes(fork)).toEqual(settledOutcomes(source));
    });
  });

  it('exports a spawn failure inside a settled frame, which settles the same error again (#383, #507)', async () => {
    const lonely = kid('lonely-kid', (ctx) => ctx.exec('missing', ['qc-test-missing-binary']));
    const workflow = settledParent([lonely], [['c', 0]]);
    const { source, fixtures } = await exportSource(workflow);
    expect(source.steps['c/missing']?.status).toBe('failed');
    expect(source.children?.['c']?.settled?.outcome).toMatchObject({
      ok: false,
      error: { stepId: 'c/missing' },
    });
    expect(fixtures.exec).toMatchObject([{ step: 'c/missing', diagnostics: { started: false } }]);
    const { dry, fixture } = await replays(workflow, fixtures);
    for (const replay of [dry, fixture]) {
      expect(settledOutcomes(replay)).toEqual(settledOutcomes(source));
      expect(fixturesFromRun(replay)).toEqual(fixtures);
    }
  });

  // measured: 4.8 s alone and 4.6 s in a coverage run of this file, both on a loaded 4-core machine
  // (dominated by process startup and four deadlines)
  it(
    'exports every other command failure as an error rule, and the replay fails the same way (#507)',
    { timeout: 20_000 },
    async () => {
      // A shell starts at once, so it has printed everything well before its deadline.
      const print = "printf S; head -c 3000 /dev/zero | tr '\\0' x";
      const failures: Record<string, readonly [Command, ExecOptions]> = {
        missing: [['qc-test-missing-binary'], {}],
        directory: [node(''), { cwd: 'absent' }],
        timeout: [['sh', '-c', `${print}; printf stuck >&2; exec sleep 30`], { timeoutMs: 700 }],
        killed: [node("process.stderr.write('bye',()=>process.kill(process.pid,'SIGKILL'))"), {}],
      };
      const workflow = definition(z.json(), async (ctx) => {
        const seen: Record<string, unknown> = {};
        for (const [id, [command, settings]] of Object.entries(failures)) {
          const settled = await ctx.exec(id, command, { ...settings, onError: 'return' });
          seen[id] = settled.ok ? 'ran' : settled.error;
          const json = { ...settings, schema: Shape, onError: 'return' } as const;
          const structured = await ctx.exec.json(`${id}/json`, command, json);
          seen[`${id}/json`] = structured.ok ? 'ran' : structured.error;
          seen[`${id}/thrown`] = await ctx.exec(`${id}/thrown`, command, settings).then(
            () => 'ran',
            (error: unknown) =>
              error instanceof ExecError
                ? { kind: error.kind, message: error.message, ...error.diagnostics }
                : 'other',
          );
        }
        // The runner stops exec.json on overflow, so its partial output is not a result.
        const flood = await ctx.exec.json('flood', ['sh', '-c', `${print}; exec sleep 30`], {
          schema: Shape,
          maxOutputBytes: 2500,
          onError: 'return',
        });
        seen['flood'] = flood.ok ? 'ran' : flood.error;
        return jsonValue(seen);
      });
      const { source, fixtures } = await exportSource(workflow);
      const cannotStart = (binary: string) =>
        `Cannot start ${binary}. Check the executable, PATH, and the working directory.`;
      const absent = { cwd: join(root, 'absent') };
      const notStarted = { diagnostics: { started: false } };
      const stopped = {
        error: 'sh exceeded its 700ms deadline.',
        kind: 'timeout',
        diagnostics: {
          signal: 'SIGTERM',
          stdout: ends(`S${'x'.repeat(3000)}`),
          stderr: 'stuck',
          truncated: false,
          started: true,
        },
      };
      const killed = {
        error: 'Command exited with SIGKILL. stderr: bye',
        diagnostics: { signal: 'SIGKILL', stderr: 'bye', started: true },
      };
      expect(source.steps['directory']?.exec).toMatchObject(absent);
      expect(fixtures.commands).toBe('fixture');
      expect(fixtures.exec).toEqual([
        ...['missing', 'missing/json', 'missing/thrown'].map((id) => ({
          ...key(source, id),
          error: cannotStart('qc-test-missing-binary'),
          ...notStarted,
        })),
        ...['directory', 'directory/json', 'directory/thrown'].map((id) => ({
          ...key(source, id),
          error: cannotStart(process.execPath),
          ...notStarted,
        })),
        ...['timeout', 'timeout/json', 'timeout/thrown'].map((id) => ({
          ...key(source, id),
          ...stopped,
        })),
        ...['killed', 'killed/json', 'killed/thrown'].map((id) => ({
          ...key(source, id),
          ...killed,
        })),
        {
          ...key(source, 'flood'),
          error: 'sh exceeded its 2500-byte output limit.',
          kind: 'output-limit',
          diagnostics: {
            signal: 'SIGTERM',
            // The command was stopped at the cap, so the count is what it had printed by then.
            stdout: {
              ...ends(`S${'x'.repeat(3000)}`),
              omittedBytes: expect.any(Number) as unknown,
            },
            truncated: true,
            started: true,
          },
        },
      ]);
      const { dry, fixture, report } = await replays(workflow, fixtures);
      for (const replay of [dry, fixture]) {
        expect(replay.output).toEqual(unmeasured(source.output));
        expect(JSON.stringify(fixturesFromRun(replay))).toBe(JSON.stringify(fixtures));
      }
      expect(report.staleExecFixtures).toEqual([]);
    },
  );

  it('keeps truncated on completed and rejected plain commands (#865)', async () => {
    const workflow = definition(z.json(), async (ctx) => {
      const list = await ctx.exec('list', ['tool']);
      const settled = await ctx.exec('settled', ['tool', 'fail'], { onError: 'return' });
      const thrown = await ctx.exec('thrown', ['tool', 'fail']).then(
        () => null,
        (error: unknown) => (error instanceof ExecError ? { ...error.diagnostics } : null),
      );
      const whole = await ctx.exec('whole', ['tool', 'whole']);
      return jsonValue([list, settled, thrown, whole]);
    });
    const source = await runWorkflow(workflow, {
      ...options('source'),
      harness: new FixtureHarness({ version: 1, calls: [] }),
      processRunner: {
        run: ({ command }) => {
          const name = (command as readonly string[])[1];
          return Promise.resolve({
            code: name === 'fail' ? 2 : 0,
            signal: null,
            stdout: 'head...tail',
            stderr: '',
            truncated: name !== 'whole',
            durationMs: 1,
          });
        },
      },
    });
    expect(source.output).toMatchObject([
      { truncated: true },
      { ok: false, error: { truncated: true } },
      { truncated: true },
      { truncated: false },
    ]);
    const fixtures = fixturesFromRun(source);
    const failed = { stdout: 'head...tail', code: 2, truncated: true };
    expect(fixtures.exec).toEqual([
      { ...key(source, 'list'), stdout: 'head...tail', truncated: true },
      { ...key(source, 'settled'), ...failed },
      { ...key(source, 'thrown'), ...failed },
      { ...key(source, 'whole'), stdout: 'head...tail' },
    ]);
    const { dry, fixture } = await replays(workflow, fixtures);
    for (const replay of [dry, fixture]) {
      expect(replay.output).toEqual(unmeasured(source.output));
      expect(JSON.stringify(fixturesFromRun(replay))).toBe(JSON.stringify(fixtures));
    }
  });

  it('exports the ends of a cut stream apart, and replays them (#764)', async () => {
    const cut = { head: 'HEAD', tail: 'TAIL', omittedBytes: 92 };
    const workflow = definition(z.json(), async (ctx) => {
      const list = await ctx.exec('list', ['tool']);
      const settled = await ctx.exec('settled', ['tool', 'fail'], { onError: 'return' });
      const inner = await ctx.step('inner', {
        identity: 'version',
        version: '1',
        input: null,
        schema: z.json(),
        run: async ({ exec }) => jsonValue(await exec(['tool', 'inner'])),
      });
      return jsonValue({ list, settled, inner });
    });
    const source = await runWorkflow(workflow, {
      ...options('source'),
      processRunner: {
        run: ({ command }) =>
          Promise.resolve({
            code: Array.isArray(command) && command[1] === 'fail' ? 2 : 0,
            signal: null,
            stdout: cut,
            stderr: '',
            truncated: true,
            durationMs: 1,
          }),
      },
    });
    expect(source.output).toMatchObject({
      list: { stdout: cut },
      settled: { error: { stdoutHead: 'HEAD', stdoutTail: 'TAIL', stdoutOmittedBytes: 92 } },
      inner: { stdout: cut },
    });
    const fixtures = fixturesFromRun(source);
    const inner = source.steps['inner']?.innerCommands?.commands[0];
    expect(fixtures.exec).toEqual([
      { ...key(source, 'list'), stdout: cut, truncated: true },
      { ...key(source, 'settled'), stdout: cut, code: 2, truncated: true },
      {
        step: 'inner',
        argvPrefix: ['tool', 'inner'],
        envSha256: inner?.envSha256,
        inputSha256: inner?.inputSha256,
        stdout: cut,
        truncated: true,
      },
    ]);
    const { dry, fixture } = await replays(workflow, fixtures);
    for (const replay of [dry, fixture]) {
      expect(replay.output).toEqual(unmeasured(source.output));
      expect(JSON.stringify(fixturesFromRun(replay))).toBe(JSON.stringify(fixtures));
    }
  });

  it('fails a structured command and overflow: fail on a truncated rule (#865)', async () => {
    const excerpt = { head: '{"n":', tail: '1}', omittedBytes: 1 };
    // An excerpt is a cut capture without saying so.
    for (const outcome of [{ json: { n: 1 }, truncated: true }, { stdout: excerpt }]) {
      const { run } = rehearsal({ exec: [{ step: '*', ...outcome }] });
      const result = await runWorkflow(
        definition(z.json(), async (ctx) => {
          const json = await ctx.exec.json('json', ['tool'], { schema: Shape, onError: 'return' });
          const plain = await ctx.exec('plain', ['tool'], { overflow: 'fail', onError: 'return' });
          return [json, plain].map((entry) => (entry.ok ? 'ok' : entry.error.kind));
        }),
        { ...options(), ...run },
      );
      expect(result.output).toEqual(['output-limit', 'output-limit']);
      await rm(join(stateDir, 'run'), { recursive: true });
    }
  });

  it('exports no rule for a missing process adapter, whose replay stays fatal (#507)', async () => {
    const workflow = definition(z.string(), (ctx) =>
      ctx.exec('probe', ['tool'], { onError: 'return' }).then(
        (result) => (result.ok ? 'ran' : 'settled'),
        (error: unknown) => (error instanceof ConfigurationError ? 'fatal' : 'other'),
      ),
    );
    const source = await runWorkflow(workflow, options('source'));
    expect(source.output).toBe('fatal');
    const fixtures = fixturesFromRun(source);
    expect(fixtures).toEqual({ version: 1, unmatched: 'error', calls: [], commands: 'fixture' });
    const { dry, fixture } = await replays(workflow, fixtures);
    expect(dry.output).toBe('fatal');
    expect(fixture.output).toBe('fatal');
    expect(fixturesFromRun(fixture)).toEqual(fixtures);
  });
});

describe('fixture export by the recorded failure origin (#831)', () => {
  type Outcome = Partial<ExecResult> | Error;
  /** Answers each step's attempts in order, the last one again for later ones, without a process. */
  const table = (answers: Record<string, readonly Outcome[]>): ProcessRunner => ({
    run: (_request, { stepId, attempt }) => {
      const outcomes = answers[stepId.replace(/^(?:settled|thrown)-/u, '')] ?? [];
      const outcome = outcomes[attempt - 1] ?? outcomes.at(-1);
      if (outcome === undefined) throw new Error(`no answer for ${stepId}`);
      return outcome instanceof Error
        ? Promise.reject(outcome)
        : Promise.resolve({ ...base, ...outcome });
    },
  });
  const base: ExecResult = {
    code: 0,
    signal: null,
    stdout: '',
    stderr: '',
    truncated: false,
    durationMs: 0,
  };
  const spawn = () =>
    Object.assign(new Error('spawn tool ENOENT'), { code: 'ENOENT', phase: 'spawn' });
  /** A process runner's own error with the text of a rejection `executeCommand` never made. */
  const lookalike = (message: string, kind: 'process' | 'schema', result: Partial<ExecResult>) =>
    new ExecError(message, kind, { ...base, ...result });
  interface Case {
    readonly answers: readonly Outcome[];
    readonly origin: FailureOrigin;
    /** The rule's fields beyond its key. */
    readonly rule: Partial<FixtureExecCall>;
    /** Them for the thrown failure, whose record has no `parsed` and no plain error's marker. */
    readonly thrown?: Partial<FixtureExecCall>;
    readonly plain?: true;
    /** Whether the text rules for older attempts would export a result rule instead. */
    readonly byText?: boolean;
  }
  const large = `[${'1e20,'.repeat(2999)}1e20]`;
  const notStarted = { error: 'spawn tool ENOENT', diagnostics: { started: false } };
  const cases: Record<string, Case> = {
    exit: {
      plain: true,
      answers: [{ code: 4, stdout: 'out', stderr: 'err' }],
      origin: 'command-exit',
      rule: { stdout: 'out', stderr: 'err', code: 4 },
    },
    'exit-json': {
      answers: [{ code: 2, stdout: '{"n":1}' }],
      origin: 'command-exit',
      rule: { json: { n: 1 }, code: 2 },
      thrown: { stdout: '{"n":1}', code: 2 },
    },
    'no-json': {
      answers: [{ code: 1, stderr: 'dropped' }],
      origin: 'command-no-json',
      rule: { stdout: '', stderr: 'dropped', code: 1 },
    },
    malformed: {
      answers: [{ stdout: 'not json' }],
      origin: 'command-schema',
      rule: { stdout: 'not json' },
    },
    mismatch: {
      answers: [{ stdout: '{"n":"x"}' }],
      origin: 'command-schema',
      rule: { json: { n: 'x' } },
      thrown: { stdout: '{"n":"x"}' },
    },
    // The guards on what a result rule can carry stay in force whatever the origin.
    signal: {
      plain: true,
      answers: [{ code: null, signal: 'SIGTERM' }],
      origin: 'command-exit',
      rule: {
        error: 'Command exited with SIGTERM.',
        diagnostics: { signal: 'SIGTERM', started: true },
      },
    },
    // A runner may report the shell's code beside the signal; only the signal guard refuses this one.
    'signal-code': {
      plain: true,
      answers: [{ code: 143, signal: 'SIGTERM' }],
      origin: 'command-exit',
      rule: {
        error: 'Command exited with SIGTERM.',
        diagnostics: { code: 143, signal: 'SIGTERM', started: true },
      },
    },
    'wide-code': {
      plain: true,
      answers: [{ code: 300 }],
      origin: 'command-exit',
      rule: { error: 'Command exited with 300.', diagnostics: { code: 300, started: true } },
    },
    'truncated-exit': {
      answers: [{ code: 2, stdout: '{"n":1}', truncated: true }],
      origin: 'command-exit',
      rule: {
        error: 'Command exited with 2.',
        diagnostics: { code: 2, stdout: '{"n":1}', truncated: true, started: true },
      },
    },
    'full-head': {
      answers: [{ code: 2, stdout: `${' '.repeat(1100)}x${' '.repeat(1100)}{"n":1}` }],
      origin: 'command-exit',
      rule: {
        error: 'Command exited with 2.',
        diagnostics: {
          code: 2,
          stdout: ends(`${' '.repeat(1100)}x${' '.repeat(1100)}{"n":1}`),
          truncated: false,
          started: true,
        },
      },
    },
    'large-parsed': {
      answers: [{ code: 2, stdout: large }],
      origin: 'command-exit',
      rule: {
        error: 'Command exited with 2.',
        diagnostics: {
          code: 2,
          stdout: ends(large),
          truncated: false,
          started: true,
          parsed: JSON.parse(large) as JsonValue,
        },
      },
      thrown: {
        error: 'Command exited with 2.',
        diagnostics: {
          code: 2,
          stdout: ends(large),
          truncated: false,
          started: true,
        },
      },
    },
    'output-limit': {
      answers: [{ stdout: '{"n":1}', truncated: true }],
      origin: 'other',
      rule: {
        error: 'Structured command output was truncated.',
        kind: 'output-limit',
        diagnostics: { code: 0, stdout: '{"n":1}', truncated: true, started: true },
      },
    },
    spawn: {
      answers: [spawn()],
      origin: 'other',
      rule: notStarted,
      thrown: { error: 'spawn tool ENOENT' },
    },
    'like-exit': {
      plain: true,
      answers: [lookalike('Command exited with 3.', 'process', { code: 3 })],
      origin: 'other',
      rule: { error: 'Command exited with 3.', diagnostics: { code: 3, started: true } },
      byText: true,
    },
    'like-no-json': {
      answers: [
        lookalike('Command exited with 1 without JSON on stdout: x', 'process', { code: 1 }),
      ],
      origin: 'other',
      rule: {
        error: 'Command exited with 1 without JSON on stdout: x',
        diagnostics: { code: 1, started: true },
      },
      byText: true,
    },
    'like-schema': {
      answers: [lookalike('Command stdout did not match its JSON schema: x', 'schema', {})],
      origin: 'other',
      rule: {
        error: 'Command stdout did not match its JSON schema: x',
        kind: 'schema',
        diagnostics: { code: 0, started: true },
      },
      byText: true,
    },
    // The text rules take the no-JSON and schema texts only from `exec.json`, and the no-JSON text
    // only with a nonzero code.
    'like-no-json-plain': {
      plain: true,
      answers: [
        lookalike('Command exited with 1 without JSON on stdout: x', 'process', { code: 1 }),
      ],
      origin: 'other',
      rule: {
        error: 'Command exited with 1 without JSON on stdout: x',
        diagnostics: { code: 1, started: true },
      },
    },
    'like-no-json-zero': {
      answers: [lookalike('Command exited with 0 without JSON on stdout: x', 'process', {})],
      origin: 'other',
      rule: {
        error: 'Command exited with 0 without JSON on stdout: x',
        diagnostics: { code: 0, started: true },
      },
    },
    'like-schema-plain': {
      plain: true,
      answers: [lookalike('Command stdout did not match its JSON schema: x', 'schema', {})],
      origin: 'other',
      rule: {
        error: 'Command stdout did not match its JSON schema: x',
        kind: 'schema',
        diagnostics: { code: 0, started: true },
      },
    },
    // The latest attempt decides, in either order.
    'spawn-then-exit': {
      plain: true,
      answers: [spawn(), { code: 5 }],
      origin: 'command-exit',
      rule: { stdout: '', code: 5 },
    },
    'exit-then-spawn': {
      plain: true,
      answers: [{ code: 5 }, spawn()],
      origin: 'other',
      rule: notStarted,
      thrown: { error: 'spawn tool ENOENT' },
    },
  };
  const names = Object.keys(cases);
  const modes = ['settled', 'thrown'] as const;
  const failing = definition(z.json(), async (ctx) => {
    const kinds: Record<string, string> = {};
    for (const mode of modes)
      for (const name of names) {
        const id = `${mode}-${name}`;
        const { plain, answers } = cases[name] ?? expect.fail();
        const retry = { retry: { maxAttempts: answers.length, delayMs: 0 } };
        const structured = { ...retry, schema: z.object({ n: z.number() }), okExitCodes: [0, 1] };
        if (mode === 'thrown') {
          const call = plain
            ? ctx.exec(id, ['tool', name], retry)
            : ctx.exec.json(id, ['tool', name], structured);
          kinds[id] = await call.then(
            () => 'ok',
            (error: unknown) => (error instanceof ExecError ? error.kind : 'plain'),
          );
          continue;
        }
        const result = plain
          ? await ctx.exec(id, ['tool', name], { ...retry, onError: 'return' })
          : await ctx.exec.json(id, ['tool', name], { ...structured, onError: 'return' });
        kinds[id] = result.ok ? 'ok' : result.error.kind;
      }
    return kinds;
  });
  const run = () =>
    runWorkflow(failing, {
      ...options('source'),
      harness: new FixtureHarness({ version: 1, calls: [] }),
      processRunner: table(
        Object.fromEntries(Object.entries(cases).map(([name, { answers }]) => [name, answers])),
      ),
    });
  /** The steps a result rule answers, as against an error rule. */
  const resultSteps = (record: RunRecord) =>
    fixturesFromRun(record)
      .exec?.filter((rule) => rule.error === undefined)
      .map((rule) => rule.step) ?? [];
  /** A copy of the record with each step's text, and then its attempts, edited. */
  function edited(
    record: RunRecord,
    edit: (step: RunRecord['steps'][string], id: string) => void,
  ): RunRecord {
    const copy = structuredClone(record);
    for (const [id, step] of Object.entries(copy.steps)) edit(step, id);
    return copy;
  }

  it('records the origin of settled and thrown failures, and exports only the rejected results as results', async () => {
    const source = await run();
    for (const mode of modes)
      for (const name of names) {
        const step = source.steps[`${mode}-${name}`];
        const { origin, answers } = cases[name] ?? expect.fail();
        expect(step?.status, `${mode}-${name}`).toBe(
          mode === 'settled' ? 'settled-failed' : 'failed',
        );
        expect(step?.attemptHistory).toHaveLength(answers.length);
        expect(step?.attemptHistory?.at(-1)?.failureOrigin, `${mode}-${name}`).toBe(origin);
      }
    const exported = fixturesFromRun(source);
    expect(exported.commands).toBe('fixture');
    expect(exported.exec).toEqual(
      modes.flatMap((mode) =>
        names.map((name) => {
          const { rule, thrown } = cases[name] ?? expect.fail();
          return {
            step: `${mode}-${name}`,
            argvPrefix: ['tool', name],
            envSha256: digest({}),
            inputSha256: sha256(''),
            ...(mode === 'thrown' ? (thrown ?? rule) : rule),
          };
        }),
      ),
    );
    // The file is the same after a replay, whose failures `executeCommand` raises again.
    const spawned: string[] = [];
    const replayed = exported.exec?.map((rule) => rule.step) ?? [];
    const replay = await runWorkflow(
      definition(z.json(), async (ctx) => {
        for (const id of replayed) {
          const name = id.replace(/^\w+-/u, '');
          const structured = { schema: z.object({ n: z.number() }), okExitCodes: [0, 1] };
          const settled = { onError: 'return' } as const;
          if (id.startsWith('settled-')) {
            if (cases[name]?.plain) await ctx.exec(id, ['tool', name], settled);
            else await ctx.exec.json(id, ['tool', name], { ...structured, ...settled });
          } else
            await (
              cases[name]?.plain
                ? ctx.exec(id, ['tool', name])
                : ctx.exec.json(id, ['tool', name], structured)
            ).catch(() => undefined);
        }
        return null;
      }),
      {
        ...options('replay'),
        harness: new FixtureHarness(exported),
        execRunner: new FixtureProcessRunner(exported, {
          run: (_request, { stepId }) => {
            spawned.push(stepId);
            return Promise.reject(new Error('spawned a real command'));
          },
        }),
      },
    );
    expect(spawned).toEqual([]);
    expect(fixturesFromRun(replay)).toEqual(exported);
  });

  it('ignores reworded and misleading text wherever the latest attempt has an origin', async () => {
    const source = await run();
    const reworded = edited(source, (step, id) => {
      // A rejection loses its text; every other failure gets the text of one with its own code.
      const other = cases[id.replace(/^\w+-/u, '')]?.origin === 'other';
      const text = other
        ? `Command exited with ${String(step.execError?.code ?? 3)}.`
        : 'The tool was unhappy.';
      step.error = text;
      step.errorStack = `ConfigurationError: ${text}`;
      if (step.settledError) step.settledError = { ...step.settledError, message: text };
      for (const attempt of step.attemptHistory ?? [])
        Object.assign(attempt, { error: text, errorStack: step.errorStack });
    });
    expect(resultSteps(reworded)).toEqual(resultSteps(source));
    expect(resultSteps(source)).not.toHaveLength(0);
    // An error rule carries the recorded text, whatever it says.
    for (const rule of fixturesFromRun(reworded).exec ?? [])
      if (rule.error !== undefined) expect(rule.error).toBe(reworded.steps[rule.step]?.error);
  });

  it('reads only the latest attempt of a history that mixes old and new attempts', async () => {
    const source = await run();
    const exported = fixturesFromRun(source);
    // A run resumed from an older record: its first attempt has no origin, its latest has one.
    const resumed = edited(source, (step) => {
      for (const attempt of step.attemptHistory?.slice(0, -1) ?? []) delete attempt.failureOrigin;
    });
    expect(fixturesFromRun(resumed)).toEqual(exported);
    // An untouched old step beside new ones falls back to its text, whatever came before it. The
    // text of its time quotes no stderr.
    const old = edited(source, (step, id) => {
      if (!id.startsWith('settled-')) return;
      delete step.attemptHistory?.at(-1)?.failureOrigin;
      const message = step.settledError?.message.replace(/;? stderr: .*$/u, '') ?? expect.fail(id);
      if (step.settledError) step.settledError = { ...step.settledError, message };
    });
    const result = (name: string) => cases[name]?.rule.error === undefined;
    expect(resultSteps(old)).toEqual([
      ...names
        .filter((name) => result(name) || cases[name]?.byText === true)
        .map((name) => `settled-${name}`),
      ...names.filter(result).map((name) => `thrown-${name}`),
    ]);
    expect(fixturesFromRun(old).exec).toHaveLength(exported.exec?.length ?? 0);
  });
});

describe('fixture export of inner context.exec commands (#317)', () => {
  const reply = (stdout: string, extra: Partial<ExecResult> = {}): ExecResult => ({
    code: 0,
    signal: null,
    stdout,
    stderr: '',
    truncated: false,
    durationMs: 1,
    ...extra,
  });
  /** A source runner that answers each argv (joined by spaces) from a queue, then its last entry. */
  function scripted(answers: Record<string, (ExecResult | Error)[]>): ProcessRunner {
    const served = new Map<string, number>();
    return {
      run: (request) => {
        const name = Array.isArray(request.command)
          ? (request.command as readonly string[]).join(' ')
          : (request.command as { shell: string }).shell;
        const queue = answers[name];
        if (!queue) return Promise.reject(new Error(`unexpected command ${name}`));
        const index = served.get(name) ?? 0;
        served.set(name, index + 1);
        const answer = queue[Math.min(index, queue.length - 1)];
        return answer instanceof Error || answer === undefined
          ? Promise.reject(answer ?? new Error('no answer'))
          : Promise.resolve(answer);
      },
    };
  }
  /** Run the source with fake processes and export it through the executor, as the CLI does. */
  async function exportSource<T>(
    workflow: ReturnType<typeof definition<T>>,
    runner: ProcessRunner,
    extra: { readonly waitMode?: 'block' } = {},
  ) {
    const source = await runWorkflow(workflow, {
      ...options('source'),
      harness: new FixtureHarness({ version: 1, calls: [] }),
      processRunner: runner,
      ...extra,
    });
    const exported = await new WorkflowExecutor({
      typecheckCache,
      logger: new ThresholdLogger('silent', () => undefined),
    }).execute({ kind: 'workflow.fixtures', runId: 'source', stateDir });
    if (exported.kind !== 'workflow.fixtures.result') throw new Error(JSON.stringify(exported));
    expect(fixturesFromRun(source)).toEqual(exported.fixtures);
    return { source, fixtures: exported.fixtures };
  }
  /**
   * Replay under --dry-run (from the written file) and under fixture execution in suspend mode,
   * with a fallback runner that fails if anything reaches it, then check the re-exports.
   */
  async function replays<T>(workflow: ReturnType<typeof definition<T>>, fixtures: HarnessFixtures) {
    await writeFile(join(root, 'export.json'), JSON.stringify(fixtures));
    const selection = await readHarnessSelection('fixture:export.json', undefined, root);
    const harness = new RehearsalHarness(selection);
    const dry = await runWorkflow(workflow, {
      ...options('dry'),
      harness,
      rehearsal: harness.hooks,
      processRunner: harness.processRunner,
    });
    const refuse = { run: () => Promise.reject(new Error('spawned a real command')) };
    const fixture = await runWorkflow(workflow, {
      ...options('fixture'),
      harness: new FixtureHarness(fixtures),
      processRunner: refuse,
      execRunner: new FixtureProcessRunner(fixtures, refuse),
    });
    const report = harness.report(dry);
    expect(report.staleExecFixtures).toEqual([]);
    expect(JSON.stringify(fixturesFromRun(dry))).toBe(JSON.stringify(fixtures));
    expect(JSON.stringify(fixturesFromRun(fixture))).toBe(JSON.stringify(fixtures));
    return { dry, fixture, report };
  }
  const key = (step: string, argv?: string[]) => ({
    step,
    ...(argv ? { argvPrefix: argv } : {}),
    envSha256: digest({}),
    inputSha256: sha256(''),
  });
  const State = z.object({ state: z.string() });

  it('exports a callback’s commands keyed by the parent, with call only on the repeated pair, and replays them (AC1, AC2)', async () => {
    const workflow = definition(z.json(), (ctx) =>
      ctx.step('gather', {
        input: null,
        schema: z.json(),
        run: async (context) => {
          const first = (await context.exec(['gh', 'pr', 'checks'])).stdout;
          const second = (await context.exec(['gh', 'pr', 'checks'])).stdout;
          const user = await context.exec(['gh', 'api', 'user'], {
            okExitCodes: 'any',
            overflow: 'fail',
          });
          const view = await context.exec.json(['gh', 'pr', 'view'], { schema: State });
          return { first, second, user: `${String(user.code)}:${user.stderr}`, view };
        },
      }),
    );
    const { source, fixtures } = await exportSource(
      workflow,
      scripted({
        'gh pr checks': [reply('pending'), reply('green')],
        'gh api user': [reply('', { code: 2, stderr: 'warn' })],
        'gh pr view': [reply('{"state":"OPEN"}')],
      }),
    );
    expect(source.output).toEqual({
      first: 'pending',
      second: 'green',
      user: '2:warn',
      view: { state: 'OPEN' },
    });
    expect(fixtures.calls).toEqual([]);
    expect(fixtures.commands).toBe('fixture');
    expect(fixtures.exec).toEqual([
      { ...key('gather', ['gh', 'pr', 'checks']), call: 1, stdout: 'pending' },
      { ...key('gather', ['gh', 'pr', 'checks']), call: 2, stdout: 'green' },
      { ...key('gather', ['gh', 'api', 'user']), stdout: '', stderr: 'warn', code: 2 },
      { ...key('gather', ['gh', 'pr', 'view']), stdout: '{"state":"OPEN"}' },
    ]);
    const { dry, fixture, report } = await replays(workflow, fixtures);
    expect(dry.output).toEqual(source.output);
    expect(fixture.output).toEqual(source.output);
    expect(report.commands.map((entry) => [entry.parentStepId, entry.fixtureIndex])).toEqual([
      ['gather', 0],
      ['gather', 1],
      ['gather', 2],
      ['gather', 3],
    ]);
  });

  it('exports only the terminal check of an observer poll and a command poll, and replays them on the first check (AC1, AC2)', async () => {
    const workflow = definition(z.json(), async (ctx) => {
      const observed = await ctx.poll('ci', {
        input: null,
        schema: z.literal('success'),
        every: 1,
        timeoutMs: 60_000,
        observe: async (context) => {
          const checks = await context.exec.json(['gh', 'pr', 'checks'], { schema: State });
          return checks.state === 'success'
            ? { done: true, value: 'success' as const }
            : { done: false };
        },
      });
      const command = await ctx.poll('merged', {
        input: null,
        schema: z.literal('MERGED'),
        every: 1,
        timeoutMs: 60_000,
        command: ['gh', 'pr', 'view', '--json', 'state'],
        output: State,
        done: (output) =>
          output.state === 'MERGED' ? { done: true, value: 'MERGED' as const } : { done: false },
      });
      // The check counts differ in a replay, which completes on its first check.
      return [
        observed.by === 'poll' ? observed.value : null,
        command.by === 'poll' ? command.value : null,
      ];
    });
    const { source, fixtures } = await exportSource(
      workflow,
      scripted({
        'gh pr checks': [
          reply('{"state":"pending"}'),
          reply('{"state":"pending"}'),
          reply('{"state":"success"}'),
        ],
        'gh pr view --json state': [reply('{"state":"OPEN"}'), reply('{"state":"MERGED"}')],
      }),
      { waitMode: 'block' },
    );
    expect(source.output).toEqual(['success', 'MERGED']);
    expect(source.steps['ci']?.output).toMatchObject({ by: 'poll', checks: 3 });
    expect(source.steps['merged']?.output).toMatchObject({ by: 'poll', checks: 2 });
    expect(fixtures.commands).toBe('fixture');
    expect(fixtures.exec).toEqual([
      { ...key('ci', ['gh', 'pr', 'checks']), stdout: '{"state":"success"}' },
      { ...key('merged', ['gh', 'pr', 'view', '--json', 'state']), stdout: '{"state":"MERGED"}' },
    ]);
    const { dry, fixture } = await replays(workflow, fixtures);
    expect(dry.output).toEqual(source.output);
    expect(fixture.output).toEqual(source.output);
    expect(fixture.steps['ci']?.output).toMatchObject({ by: 'poll', checks: 1 });
  });

  it('counts a shell rule’s calls over every command of the parent with its digests', async () => {
    const workflow = definition(z.json(), (ctx) =>
      ctx.step('shells', {
        input: null,
        schema: z.json(),
        run: async (context) => [
          (await context.exec({ shell: 'gh pr checks' })).stdout,
          (await context.exec(['gh', 'x'])).stdout,
          (await context.exec({ shell: 'gh pr checks' }, { env: { A: '1' } })).stdout,
          (await context.exec({ shell: 'gh pr checks' })).stdout,
        ],
      }),
    );
    const { source, fixtures } = await exportSource(
      workflow,
      scripted({
        'gh pr checks': [reply('one'), reply('env'), reply('two')],
        'gh x': [reply('argv')],
      }),
    );
    expect(source.output).toEqual(['one', 'argv', 'env', 'two']);
    expect(fixtures.exec).toEqual([
      // The argv command meets a shell rule's filters too, so the second shell command is call 3.
      { ...key('shells'), call: 1, stdout: 'one' },
      { ...key('shells', ['gh', 'x']), stdout: 'argv' },
      { ...key('shells'), envSha256: digest({ A: '1' }), stdout: 'env' },
      { ...key('shells'), call: 3, stdout: 'two' },
    ]);
    const { dry, fixture } = await replays(workflow, fixtures);
    expect(dry.output).toEqual(source.output);
    expect(fixture.output).toEqual(source.output);
  });

  it('exports a retried step’s final attempt without an attempt pin, and replays absorbed and returned inner failures (AC2)', async () => {
    let attempts = 0;
    const workflow = definition(z.json(), async (ctx) => {
      const merged = await ctx.step('merge', {
        input: null,
        schema: z.string(),
        retry: { maxAttempts: 2, delayMs: 1 },
        run: async (context) => {
          attempts++;
          return (await context.exec(['gh', 'pr', 'merge'], { overflow: 'fail' })).stdout;
        },
      });
      const absorbed = await ctx
        .step('rethrow', {
          input: null,
          schema: z.null(),
          run: async (context) => {
            await context.exec(['gh', 'fail']);
            return null;
          },
        })
        .then(
          () => null,
          (error: unknown) => {
            let cause: unknown = error;
            while (cause instanceof Error && !(cause instanceof ExecError)) cause = cause.cause;
            return cause instanceof ExecError
              ? { kind: cause.kind, message: cause.message, code: cause.diagnostics.code }
              : String(error);
          },
        );
      const returned = await ctx.step('settle', {
        input: null,
        schema: z.json(),
        run: async (context) => {
          const result = await context.exec.json(['gh', 'view'], {
            schema: State,
            onError: 'return',
          });
          return result.ok
            ? null
            : {
                kind: result.error.kind,
                message: result.error.message,
                code: result.error.code ?? null,
                parsed: result.error.parsed ?? null,
              };
        },
      });
      return { merged, absorbed, returned };
    });
    const { source, fixtures } = await exportSource(
      workflow,
      scripted({
        'gh pr merge': [reply('', { code: 1, stderr: 'not yet' }), reply('merged')],
        'gh fail': [reply('', { code: 3, stderr: 'boom' })],
        'gh view': [reply('{"state":1}')],
      }),
    );
    expect(attempts).toBe(2);
    expect(source.status).toBe('completed');
    expect(source.steps['merge']?.innerCommands?.attempt).toBe(2);
    expect(source.steps['rethrow']?.status).toBe('failed');
    expect(source.output).toMatchObject({
      merged: 'merged',
      absorbed: { kind: 'process', message: 'Command exited with 3. stderr: boom', code: 3 },
      returned: { kind: 'schema', code: 0, parsed: { state: 1 } },
    });
    expect(fixtures.exec).toEqual([
      { ...key('merge', ['gh', 'pr', 'merge']), stdout: 'merged' },
      { ...key('rethrow', ['gh', 'fail']), stdout: '', stderr: 'boom', code: 3 },
      { ...key('settle', ['gh', 'view']), stdout: '{"state":1}' },
    ]);
    attempts = 0;
    const { dry, fixture } = await replays(workflow, fixtures);
    expect(dry.output).toEqual(source.output);
    expect(fixture.output).toEqual(source.output);
    // Each replay's merge took one attempt: the final attempt's answer replays on attempt 1.
    expect(attempts).toBe(2);
    expect(fixture.steps['merge']?.attempts).toBe(1);
  });

  it('exports a spawn failure and a timeout as error rules, and no rule for what a rule cannot say (#507)', async () => {
    const workflow = definition(z.json(), async (ctx) => {
      const failed = await ctx.step('failed', {
        input: null,
        schema: z.json(),
        run: async ({ exec }) => {
          const seen: unknown[] = [];
          for (const name of ['missing', 'slow', 'fine']) {
            const result = await exec(['gh', name], { onError: 'return' });
            const { kind, message, started } = result.ok
              ? { kind: 'ok', message: result.value.stdout, started: undefined }
              : result.error;
            seen.push([kind, message, started ?? 'unknown']);
          }
          return seen as JsonValue;
        },
      });
      const odd = await ctx.step('odd', {
        input: null,
        schema: z.json(),
        run: async ({ exec }) => {
          const seen: unknown[] = [];
          for (const name of ['big', 'killed', 'lost', 'unmatched', 'fine'])
            seen.push(
              await exec(['gh', name]).then(
                (result) => result.truncated,
                (error: unknown) => (error instanceof Error ? error.message : 'other'),
              ),
            );
          return seen as JsonValue;
        },
      });
      return { failed, odd };
    });
    const { source, fixtures } = await exportSource(
      workflow,
      scripted({
        'gh missing': [
          new ExecError('Cannot start gh.', 'process', undefined, {
            cause: Object.assign(new Error('spawn gh ENOENT'), { phase: 'spawn' }),
          }),
        ],
        'gh slow': [new ExecError('gh timed out', 'timeout', reply('half', { code: null }))],
        'gh big': [reply('head...tail', { truncated: true })],
        'gh killed': [reply('', { code: null, signal: 'SIGKILL' })],
        'gh lost': [new Error('connection lost')],
        // Fatal: exporting it would make it ordinary.
        'gh unmatched': [new ConfigurationError('No exec fixture matches.')],
        'gh fine': [reply('ok'), reply('ok')],
      }),
    );
    expect(source.output).toEqual({
      failed: [
        ['process', 'Cannot start gh.', false],
        ['timeout', 'gh timed out', true],
        ['ok', 'ok', 'unknown'],
      ],
      odd: [
        true,
        'Command exited with SIGKILL.',
        'connection lost',
        'No exec fixture matches.',
        false,
      ],
    });
    expect(source.steps['odd']?.innerCommands?.commands.map((entry) => entry.error?.kind)).toEqual([
      undefined,
      undefined,
      'unknown',
      'configuration',
      undefined,
    ]);
    expect(fixtures.commands).toBe('fixture');
    expect(fixtures.exec).toEqual([
      {
        ...key('failed', ['gh', 'missing']),
        error: 'Cannot start gh.',
        diagnostics: { started: false },
      },
      // The record of an inner failure has no signal and no output.
      {
        ...key('failed', ['gh', 'slow']),
        error: 'gh timed out',
        kind: 'timeout',
        diagnostics: { started: true },
      },
      { ...key('failed', ['gh', 'fine']), stdout: 'ok' },
      { ...key('odd', ['gh', 'big']), stdout: 'head...tail', truncated: true },
      { ...key('odd', ['gh', 'fine']), stdout: 'ok' },
    ]);
    const refuse = { run: () => Promise.reject(new Error('spawned a real command')) };
    const replayed = await runWorkflow(workflow, {
      ...options('fixture'),
      harness: new FixtureHarness(fixtures),
      processRunner: refuse,
      execRunner: new FixtureProcessRunner(fixtures, refuse),
    });
    expect(replayed.output).toMatchObject({
      failed: (source.output as Record<string, JsonValue>)['failed'],
    });
    const failed = fixturesFromRun(replayed).exec?.filter((rule) => rule.step === 'failed');
    expect(failed).toEqual(fixtures.exec?.slice(0, 3));
    // The callback catches the unmatched command here; its text shows that it had no rule.
    expect(replayed.output).toMatchObject({
      odd: [
        true,
        'No exec fixture matches step odd: ["gh","killed"] (attempt 1).',
        'No exec fixture matches step odd: ["gh","lost"] (attempt 1).',
        'No exec fixture matches step odd: ["gh","unmatched"] (attempt 1).',
        false,
      ],
    });
  });

  it('exports only the recorded prefix past the command bound', async () => {
    const workflow = definition(z.null(), (ctx) =>
      ctx.step('loop', {
        input: null,
        schema: z.null(),
        run: async (context) => {
          for (let index = 0; index <= 256; index++) await context.exec(['gh', String(index)]);
          return null;
        },
      }),
    );
    const runner: ProcessRunner = { run: () => Promise.resolve(reply('x')) };
    const { source, fixtures } = await exportSource(workflow, runner);
    expect(source.steps['loop']?.innerCommands?.omitted).toBe(1);
    expect(fixtures.commands).toBe('fixture');
    expect(fixtures.exec).toHaveLength(256);
    // An incomplete record pins every rule with call, unique or not.
    expect(fixtures.exec?.at(-1)).toEqual({ ...key('loop', ['gh', '255']), call: 1, stdout: 'x' });
  });

  it('warns about a parent whose commands the run did not record, and the replay fails there (#524)', async () => {
    const workflow = definition(z.json(), async (ctx) => {
      for (const id of ['kept', 'cut'])
        await ctx.step(id, {
          input: null,
          schema: z.null(),
          run: async (context) => {
            await context.exec(['gh', id]);
            return null;
          },
        });
      return null;
    });
    const { source } = await exportSource(
      workflow,
      scripted({ 'gh kept': [reply('k')], 'gh cut': [reply('c')] }),
    );
    const logged: string[] = [];
    const exported = async () => {
      const result = await new WorkflowExecutor({
        logger: new ThresholdLogger('warn', (line) => logged.push(line)),
      }).execute({ kind: 'workflow.fixtures', runId: source.id, stateDir });
      if (result.kind !== 'workflow.fixtures.result') throw new Error(JSON.stringify(result));
      return result.fixtures;
    };
    await exported();
    expect(logged).toEqual([]);
    // What a parent records once other steps have used up the run's bound.
    const record = await readRun({ runId: source.id, stateDir });
    const cut = record.steps['cut'] ?? expect.fail();
    cut.innerCommands = { attempt: 1, commands: [], omitted: 1 };
    await writeRun(stateDir, record);
    const fixtures = await exported();
    expect(logged).toEqual([
      expect.stringContaining(
        'The run did not record every command that step cut ran through context.exec, so a replay fails there at the first command without a rule. A run keeps at most 256 commands and 1 MiB of output per attempt, and 16 MiB in all.',
      ),
    ]);
    expect(fixtures.commands).toBe('fixture');
    expect(fixtures.exec).toEqual([{ ...key('kept', ['gh', 'kept']), stdout: 'k' }]);
    const refuse = { run: () => Promise.reject(new Error('spawned a real command')) };
    await expect(
      runWorkflow(workflow, {
        ...options('fixture'),
        harness: new FixtureHarness(fixtures),
        processRunner: refuse,
        execRunner: new FixtureProcessRunner(fixtures, refuse),
      }),
    ).rejects.toThrow('No exec fixture matches step cut: ["gh","cut"]');
  });

  it('pins a retained command with call when the byte bound omitted an identical later one, so the replay fails at the parent', async () => {
    const workflow = definition(z.json(), (ctx) =>
      ctx.step('diff', {
        input: null,
        schema: z.json(),
        run: async (context) => [
          (await context.exec(['gh', 'pr', 'diff'], { overflow: 'fail' })).stdout.length,
          (await context.exec(['gh', 'pr', 'diff'], { overflow: 'fail' })).stdout.length,
        ],
      }),
    );
    const big = 'x'.repeat(1_048_577);
    const { source, fixtures } = await exportSource(
      workflow,
      scripted({ 'gh pr diff': [reply('small'), reply(big)] }),
    );
    expect(source.output).toEqual([5, big.length]);
    expect(source.steps['diff']?.innerCommands?.omitted).toBe(1);
    expect(fixtures.commands).toBe('fixture');
    expect(fixtures.exec).toEqual([
      { ...key('diff', ['gh', 'pr', 'diff']), call: 1, stdout: 'small' },
    ]);
    const refuse = { run: () => Promise.reject(new Error('spawned a real command')) };
    await expect(
      runWorkflow(workflow, {
        ...options('fixture'),
        harness: new FixtureHarness(fixtures),
        processRunner: refuse,
        execRunner: new FixtureProcessRunner(fixtures, refuse),
      }),
    ).rejects.toThrow('No exec fixture matches step diff: ["gh","pr","diff"]');
  });

  it(
    'keeps the commands of the observation that completed the wait, not those of a later-resolving abandoned one',
    // measured: about 2.1 s alone (the fixed 2 s observer grace before the first is abandoned)
    { timeout: 10_000 },
    async () => {
      let observations = 0;
      let release!: () => void;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      const workflow = definition(z.json(), async (ctx) => {
        const outcome = await ctx.wait('ci', {
          deadline: Date.now() + 60_000,
          // A signal source makes each check scan the inbox, so the abandoned observation settles
          // between the accepted one's result and the wait's completion save.
          signal: { prompt: 'Override?', schema: z.null() },
          poll: {
            input: null,
            schema: z.string(),
            every: 1,
            observeTimeoutMs: 50,
            onError: { tolerate: 1, retryAfterMs: () => 0 },
            observe: async (context) => {
              const own = ++observations;
              const { stdout } = await context.exec(['gh', 'pr', 'checks']);
              // The first ignores its aborted signal, so it is abandoned and the timeout tolerated;
              // it resolves done only after the second check has returned its own result.
              if (own === 1) await released;
              else setImmediate(release);
              return { done: true as const, value: stdout };
            },
          },
        });
        return outcome.by === 'poll' ? outcome.value : null;
      });
      const { source, fixtures } = await exportSource(
        workflow,
        scripted({ 'gh pr checks': [reply('stale'), reply('fresh')] }),
        { waitMode: 'block' },
      );
      expect(source.output).toBe('fresh');
      expect(source.steps['ci']?.output).toMatchObject({ by: 'poll', checks: 2 });
      expect(fixtures.exec).toEqual([{ ...key('ci', ['gh', 'pr', 'checks']), stdout: 'fresh' }]);
    },
  );

  it('exports nothing for a wait that ended by deadline, and no commands key without commands', async () => {
    const workflow = definition(z.json(), async (ctx) => {
      await ctx.step('quiet', { input: null, schema: z.null(), run: () => Promise.resolve(null) });
      const late = await ctx.poll('late', {
        input: null,
        schema: z.null(),
        every: 1,
        timeoutMs: 30,
        observe: async (context) => {
          await context.exec(['gh', 'never']);
          return { done: false };
        },
      });
      return late.by;
    });
    const { source, fixtures } = await exportSource(
      workflow,
      scripted({ 'gh never': [reply('no')] }),
      { waitMode: 'block' },
    );
    expect(source.output).toBe('deadline');
    expect(fixtures).toEqual({ version: 1, unmatched: 'error', calls: [] });
  });
});

describe('command fixtures under --harness fixture', () => {
  it('answers matched commands without spawning and runs unmatched ones for real (AC7)', async () => {
    const fixtures = parseHarnessFixtures({
      version: 1,
      calls: [],
      exec: [{ step: 'fixtured', argvPrefix: ['qc-test-missing-binary'], stdout: 'from fixture' }],
    });
    const workflow = definition(z.string(), async (ctx) => {
      const complete = { overflow: 'fail' } as const;
      const fixtured = await ctx.exec('fixtured', ['qc-test-missing-binary', 'arg'], complete);
      const real = await ctx.exec('real', node("console.log('real')"), complete);
      return `${fixtured.stdout}|${real.stdout.trim()}`;
    });
    const result = await runWorkflow(workflow, {
      ...options(),
      harness: new FixtureHarness(fixtures),
      processRunner: native,
      execRunner: new FixtureProcessRunner(fixtures, native),
    });
    expect(result.output).toBe('from fixture|real');

    const strict = { ...fixtures, commands: 'fixture' as const };
    await expect(
      runWorkflow(workflow, {
        ...options('strict'),
        harness: new FixtureHarness(strict),
        processRunner: native,
        execRunner: new FixtureProcessRunner(strict, native),
      }),
    ).rejects.toMatchObject({
      stepId: 'real',
      message: expect.stringContaining('No exec fixture matches step real:') as unknown,
    });
    const step = (await readRun(options('strict'))).steps['real'];
    expect(step?.status).toBe('failed');
    expect(step?.settledError).toBeUndefined();
  });
});

// Each case type-checks a workflow module that imports the engine source. measured: 1.3 s alone,
// 5.0 s in the full coverage run (dominated by the loader's TypeScript compile); CI's Node 22.13
// leg runs such compiles about 3.4x slower than local (replay-loader), so about 17 s there.
// Node 24 coverage CI shards, six runs (Oct 2026, #715): 17.0-24.4 s for the fix-round case.
describe('merge-down-shaped rehearsal through the executor', { timeout: 50_000 }, () => {
  const workflowSource =
    () => `import { defineWorkflow, z } from ${JSON.stringify(join(repository, 'src/index.js'))};
const Err = z.object({ error: z.string() });
const Prepared = z.object({ pr: z.number(), headRefOid: z.string() });
const Gate = z.object({ state: z.enum(['failure', 'success']), headRefOid: z.string() });
export default defineWorkflow({
  name: 'merge-down', version: '1', input: z.null(),
  output: z.object({ outcome: z.string(), rounds: z.number() }),
  async run(ctx) {
    const prepared = await ctx.exec.json('prepare', ['qc-test-gh', 'pr', 'view'], { schema: z.union([Err, Prepared]) });
    if ('error' in prepared) return { outcome: 'blocked', rounds: 0 };
    for (let round = 1; round <= 3; round++) {
      const gate = await ctx.exec.json('gate-' + String(round), ['qc-test-gh', 'pr', 'checks', String(prepared.pr)], { schema: Gate });
      if (gate.headRefOid !== prepared.headRefOid) return { outcome: 'head-moved', rounds: round };
      if (gate.state === 'success') {
        await ctx.exec('merge', ['qc-test-gh', 'pr', 'merge', String(prepared.pr)]);
        return { outcome: 'merged', rounds: round };
      }
      await ctx.claude.object('fix-' + String(round), { prompt: 'Fix the failing checks', schema: z.object({ fixed: z.boolean() }) });
    }
    return { outcome: 'exhausted', rounds: 3 };
  },
});
`;
  const fixtureFile = {
    version: 1,
    calls: [{ step: 'fix-*', output: { fixed: true } }],
    exec: [
      { step: 'prepare', json: { pr: 7, headRefOid: 'abc123' } },
      {
        step: 'gate-*',
        argvPrefix: ['qc-test-gh', 'pr', 'checks'],
        occurrence: 1,
        json: { state: 'failure', headRefOid: 'abc123' },
      },
      { step: 'gate-*', json: { state: 'success', headRefOid: 'abc123' } },
      { step: 'merge', argvPrefix: ['qc-test-gh', 'pr', 'merge'], stdout: 'merged\n' },
    ],
    commands: 'fixture',
  };
  async function execute(runId: string, extra: object) {
    const file = join(root, 'workflow.ts');
    await writeFile(join(root, 'package.json'), '{"type":"module"}');
    await symlink(join(repository, 'node_modules'), join(root, 'node_modules'));
    await writeFile(file, workflowSource());
    await writeFile(join(root, 'f.json'), JSON.stringify(fixtureFile));
    const analysis = analyzeTypecheckEntrypoint(file, root);
    if (!analysis.ok) throw new Error('invalid workflow fixture');
    return new WorkflowExecutor({
      typecheckCache,
      logger: new ThresholdLogger('silent', () => undefined),
    }).execute({
      kind: 'workflow.execute',
      typecheck: analysis.plan,
      runId,
      stateDir,
      cwd: root,
      input: null,
      resume: false,
      harness: await readHarnessSelection('fixture:f.json', undefined, root),
      ...extra,
    });
  }

  it('rehearses to merged through a fix round and a gate round with exec rules and no stub script (AC1)', async () => {
    const result = await execute('dry', { dryRun: true });
    if (result.kind !== 'workflow.run.result' || !result.rehearsal)
      throw new Error(JSON.stringify(result));
    expect(result.run.output).toEqual({ outcome: 'merged', rounds: 2 });
    expect(
      result.rehearsal.commands.map((entry) => [
        entry.stepId,
        entry.outputSource,
        entry.fixtureIndex,
      ]),
    ).toEqual([
      ['prepare', 'fixture', 0],
      ['gate-1', 'fixture', 1],
      ['gate-2', 'fixture', 2],
      ['merge', 'fixture', 3],
    ]);
    expect(result.rehearsal.calls).toEqual([
      expect.objectContaining({ stepId: 'fix-1', outputSource: 'fixture', fixtureIndex: 0 }),
    ]);
    expect(result.rehearsal.staleExecFixtures).toEqual([]);
  });

  it('answers ctx.exec from the same rules under --harness fixture without spawning (AC7)', async () => {
    const result = await execute('live', {});
    if (result.kind !== 'workflow.run.result') throw new Error(JSON.stringify(result));
    expect(result.run.output).toEqual({ outcome: 'merged', rounds: 2 });
    expect(result.run.harness?.kind).toBe('fixture');
    expect(result.run.steps['merge']?.output).toMatchObject({ code: 0, stdout: 'merged\n' });
  });
});

// Each executor case type-checks a workflow module that imports the engine source, like the suite
// above, and has its timeout. measured: alone on a 4-core machine at a load of 24, 39.7 s for the
// first case, which compiles without a warm cache, and 9.2-12.9 s for the others.
describe('unused fixture rules of a real run (#508)', { timeout: 50_000 }, () => {
  const workflowSource =
    () => `import { defineWorkflow, z } from ${JSON.stringify(join(repository, 'src/index.js'))};
export default defineWorkflow({
  name: 'unused-rules', version: '1', input: z.enum(['finish', 'fail', 'pause']), output: z.string(),
  async run(ctx, input) {
    const one = await ctx.claude.text('one', { prompt: 'a' });
    if (input === 'fail') throw new Error('stopped early');
    if (input === 'pause') await ctx.sleep('pause', 60_000);
    const two = await ctx.codex.text('two', { prompt: 'b' });
    const three = await ctx.exec('three', ['qc-test-missing-binary'], { overflow: 'fail' });
    return one.output + two.output + three.stdout;
  },
});
`;
  /** Every rule is used, by a run that completes in one process. */
  const used: HarnessFixtures = {
    version: 1,
    calls: [{ step: 'one', text: '1' }],
    exec: [{ step: 'three', stdout: '3' }],
  };
  const usedByCodex: HarnessFixtures = { version: 1, calls: [{ step: 'two', text: '2' }] };
  /** Logs of the executor, so a test sees that a warning is returned and not printed twice. */
  let logged: string[];
  beforeEach(async () => {
    logged = [];
    await writeFile(join(root, 'package.json'), '{"type":"module"}');
    await symlink(join(repository, 'node_modules'), join(root, 'node_modules'));
    await writeFile(join(root, 'workflow.ts'), workflowSource());
  });
  async function execute(
    input: string,
    global: HarnessFixtures,
    codex: HarnessFixtures = usedByCodex,
    extra: { readonly resume?: boolean; readonly dryRun?: boolean } = {},
  ) {
    await writeFile(join(root, 'global.json'), JSON.stringify(global));
    await writeFile(join(root, 'codex.json'), JSON.stringify(codex));
    const analysis = analyzeTypecheckEntrypoint(join(root, 'workflow.ts'), root);
    if (!analysis.ok) throw new Error('invalid workflow fixture');
    return new WorkflowExecutor({
      typecheckCache,
      logger: new ThresholdLogger('warn', (line) => logged.push(line)),
      ...(extra.resume ? { clock: { now: () => Date.now() + 120_000, sleep: vi.fn() } } : {}),
    }).execute({
      kind: 'workflow.execute',
      typecheck: analysis.plan,
      runId: 'run',
      stateDir,
      cwd: root,
      resume: false,
      waitMode: 'suspend',
      ...(extra.resume ? {} : { input }),
      harness: await readHarnessSelection(
        ['fixture:global.json', 'codex=fixture:codex.json'],
        undefined,
        root,
      ),
      ...extra,
    });
  }
  function runOf(result: Awaited<ReturnType<typeof execute>>) {
    if (result.kind !== 'workflow.run.result') throw new Error(JSON.stringify(result));
    return result.run;
  }
  const unusedRules = {
    ...used,
    calls: [{ step: 'one', harness: 'codex', attempt: 2, text: 'typo' }, ...used.calls],
    exec: [...(used.exec ?? []), { step: 'three', argvPrefix: ['other'], stdout: '' }],
    decisions: { 'typo/route': { error: 'busy' } },
  } as const satisfies HarnessFixtures;

  it('warns about each kind of unused rule by index, and names the filters of agent rules (AC1, AC2)', async () => {
    const run = runOf(
      await execute('finish', unusedRules, {
        version: 1,
        calls: [...usedByCodex.calls, { step: 'tow', text: 'typo' }],
      }),
    );
    expect(run).toMatchObject({ status: 'completed', output: '123' });
    expect(run.warnings).toEqual([
      'Exec fixture rules 1 matched no command; check their step, argvPrefix, op, digests, occurrence and call. Rules for steps replayed from a checkpoint are always stale.',
      'Decision fixture entries typo/route answered no decision; check their step IDs, which must be exact and fully qualified. Entries for steps replayed from a checkpoint are always stale.',
      'Agent fixture rules codex:1 (step tow), 0 (step one, harness codex, attempt 2) matched no call; check their step, harness and attempt. Rules for steps replayed from a checkpoint are always stale.',
    ]);
    expect(logged).toEqual([]);
    // The warnings belong to the invocation: the record does not keep them, and a resume of the
    // completed run, which executes nothing, does not repeat them.
    expect(JSON.stringify(await readRun({ runId: 'run', stateDir }))).not.toContain('matched no');
    const again = runOf(await execute('finish', unusedRules, usedByCodex, { resume: true }));
    expect(again.status).toBe('completed');
    expect(again.warnings).toBeUndefined();
  });

  it('names at most ten rules of a kind, and warns about none when there are none', () => {
    const global = new FixtureHarness({
      version: 1,
      calls: Array.from({ length: 12 }, (_, index) => ({ step: `s${String(index)}`, text: '' })),
    });
    expect(staleFixtureWarnings({ global, named: new Map() })).toEqual([
      expect.stringContaining('8 (step s8), 9 (step s9) and 2 more matched no call;'),
    ]);
    expect(staleFixtureWarnings({ named: new Map() })).toEqual([]);
  });

  it('reports nothing when every rule is used, and nothing for a failed run or a dry run (AC3)', async () => {
    expect(runOf(await execute('finish', used)).warnings).toBeUndefined();
    await rm(stateDir, { recursive: true, force: true });
    const failed = await execute('fail', unusedRules);
    expect(failed).toMatchObject({ ok: false, code: 'workflow.failed' });
    expect(JSON.stringify(failed)).not.toContain('matched no');
    // A dry run keeps its own report, beside the run instead of in it.
    const dry = await execute('finish', unusedRules, usedByCodex, { dryRun: true });
    expect(runOf(dry).warnings).toBeUndefined();
    expect(dry).toMatchObject({
      rehearsal: { staleExecFixtures: [1], staleCallFixtures: [{ harness: null, index: 0 }] },
    });
  });

  it('says nothing at a suspension, and counts only the last process of a resumed run', async () => {
    const suspended = runOf(await execute('pause', used));
    expect(suspended.status).toBe('suspended');
    expect(suspended.warnings).toBeUndefined();
    const run = runOf(await execute('pause', used, usedByCodex, { resume: true }));
    expect(run.status).toBe('completed');
    expect(run.warnings).toEqual([
      'Agent fixture rules 0 (step one) matched no call; check their step, harness and attempt. Rules for steps replayed from a checkpoint are always stale.',
    ]);
  });
});
