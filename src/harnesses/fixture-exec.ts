import { createHash } from 'node:crypto';
import type {
  CapturedOutput,
  Command,
  ExecResult,
  ProcessRunRequest,
  ProcessRunner,
} from '../workflow/runtime/exec-model.js';
import { ExecError } from '../workflow/runtime/exec-error.js';
import { digest } from '../workflow/runtime/json.js';
import type { HarnessInvocation, JsonValue } from '../harness-kit.js';
import { ConfigurationError, matchesStepGlob } from '../harness-kit.js';
import { parseHarnessFixtures, type FixtureExecCall, type HarnessFixtures } from './fixture.js';

/** Whether a stream of a rule is an excerpt, so that its capture was cut unless the rule denies it. */
function cut(...streams: readonly CapturedOutput[]): boolean {
  return streams.some((stream) => typeof stream !== 'string');
}

/** A matched command rule and its index in the fixture file's `exec` array. @internal */
export interface FixtureExecMatch {
  readonly rule: FixtureExecCall;
  readonly index: number;
}

/**
 * First-match command rules with per-rule occurrence and call counting and stale-rule tracking. The
 * state is per process: completed steps replay without reaching a process runner, so they are never counted.
 * @internal
 */
export class FixtureExecRules {
  readonly #rules: readonly FixtureExecCall[];
  /** Per rule, the distinct step IDs that met its filters, in arrival order. */
  readonly #seen: string[][];
  /**
   * Per rule, the commands of each parent and attempt (keyed by step ID and attempt) that met its
   * filters, for nested commands only; a top-level command is always call 1 and is not counted.
   */
  readonly #calls: Map<string, number>[];
  readonly #used = new Set<number>();

  /** Rules in first-match order; `commands: 'fixture'` makes an unmatched command fatal. */
  public constructor(
    rules: readonly FixtureExecCall[] = [],
    public readonly commands?: 'fixture',
  ) {
    this.#rules = rules;
    this.#seen = rules.map(() => []);
    this.#calls = rules.map(() => new Map<string, number>());
  }

  /** Whether any rule or the fixture-only mode can affect a command. */
  public get active(): boolean {
    return this.#rules.length > 0 || this.commands === 'fixture';
  }

  /**
   * Record this command against every rule's occurrence list and call counter, then return the
   * first rule that matches it. Every rule is updated, so a rule's occurrence and call never depend
   * on the rules before it. A command issued through `context.exec` (`request.nested`) is counted
   * per parent ID and attempt; a `ctx.exec` effect is always call 1.
   */
  public match(
    request: ProcessRunRequest,
    invocation: Pick<HarnessInvocation, 'stepId' | 'attempt'>,
  ): FixtureExecMatch | undefined {
    if (!this.#rules.length) return undefined;
    const envSha256 = digest(request.env);
    const inputSha256 = createHash('sha256').update(request.input).digest('hex');
    let found: FixtureExecMatch | undefined;
    this.#rules.forEach((rule, index) => {
      const op = request.meta?.['op'];
      if (!filtersMatch(rule, request.command, invocation.stepId, envSha256, inputSha256, op))
        return;
      const seen = this.#seen[index] ?? [];
      if (!seen.includes(invocation.stepId)) seen.push(invocation.stepId);
      const occurrence = seen.indexOf(invocation.stepId) + 1;
      let call = 1;
      if (request.nested === true) {
        const calls = this.#calls[index] ?? new Map<string, number>();
        const key = `${invocation.stepId}\u0000${String(invocation.attempt)}`;
        call = (calls.get(key) ?? 0) + 1;
        calls.set(key, call);
      }
      if (
        found === undefined &&
        (rule.attempt === undefined || rule.attempt === invocation.attempt) &&
        (rule.occurrence === undefined || rule.occurrence === occurrence) &&
        (rule.call === undefined || rule.call === call)
      )
        found = { rule, index };
    });
    if (found) this.#used.add(found.index);
    return found;
  }

  /**
   * The command result a result rule describes; okExitCodes and schemas still apply downstream. An
   * error rule has no result: use {@link FixtureExecRules.answer}, which rejects for it.
   */
  public result(rule: FixtureExecCall): ExecResult {
    const stdout = Object.hasOwn(rule, 'json') ? JSON.stringify(rule.json) : (rule.stdout ?? '');
    const { code = 0, stderr = '', truncated = cut(stdout, stderr) } = rule;
    return { code, signal: null, stdout, stderr, truncated, durationMs: 0 };
  }

  /**
   * Answer a command with a matched rule: resolve the rule's result, or reject at once with the
   * `ExecError` an error rule simulates (kind `process` unless the rule sets one), so retries,
   * settlement and try/catch see what a real failure gives. Without `diagnostics` it is what a
   * failure with no process result gives, and `started` stays unknown unless the rule says it.
   */
  public answer(rule: FixtureExecCall): Promise<ExecResult> {
    if (rule.error === undefined) return Promise.resolve(this.result(rule));
    const {
      code = null,
      signal = null,
      stdout = '',
      stderr = '',
      truncated = cut(stdout, stderr),
      started = null,
      parsed,
    } = rule.diagnostics ?? {};
    const result = { code, signal, stdout, stderr, truncated, durationMs: 0 };
    return Promise.reject(
      new ExecError(rule.error, rule.kind ?? 'process', result, { started, parsed }),
    );
  }

  /** The fatal error for a command no rule matches under `commands: 'fixture'`. */
  public unmatched(
    request: ProcessRunRequest,
    invocation: Pick<HarnessInvocation, 'stepId' | 'attempt'>,
  ): ConfigurationError {
    const op = request.meta?.['op'];
    return new ConfigurationError(
      `No exec fixture matches step ${invocation.stepId}: ${JSON.stringify(request.command)} (${typeof op === 'string' ? `op ${op}, ` : ''}attempt ${String(invocation.attempt)}).`,
    );
  }

  /** Indices of rules that have matched no command so far. */
  public stale(): number[] {
    return this.#rules.map((_, index) => index).filter((index) => !this.#used.has(index));
  }
}

/**
 * Whether a command meets a rule's step, argv-prefix, op and digest filters, before its `attempt`,
 * `occurrence` and `call` selectors: the test {@link FixtureExecRules} counts calls with. A rule
 * without `argvPrefix` (such as a `{ shell }` command's) meets every command with its digests.
 * Fixture export uses it to tell when an inner command's rule needs a `call`; the rules it writes
 * have no `op`, which the record does not hold. @internal
 */
export function filtersMatch(
  rule: Pick<FixtureExecCall, 'step' | 'argvPrefix' | 'op' | 'envSha256' | 'inputSha256'>,
  command: Command,
  stepId: string,
  envSha256: string,
  inputSha256: string,
  op?: JsonValue,
): boolean {
  if (!matchesStepGlob(rule.step, stepId)) return false;
  if (rule.op !== undefined && rule.op !== op) return false;
  if (rule.argvPrefix !== undefined) {
    if (!Array.isArray(command)) return false;
    const argv = command as readonly string[];
    if (argv.length < rule.argvPrefix.length) return false;
    if (rule.argvPrefix.some((value, index) => argv[index] !== value)) return false;
  }
  if (rule.envSha256 !== undefined && rule.envSha256 !== envSha256) return false;
  if (rule.inputSha256 !== undefined && rule.inputSha256 !== inputSha256) return false;
  return true;
}

/**
 * Process runner for `ctx.exec` under a fixture harness: matched commands are answered from exec
 * rules without spawning (an error rule rejects like a failed spawn), unmatched ones fail under `commands: 'fixture'` and otherwise run through
 * the fallback. Worktree Git never goes through it. @internal
 */
export class FixtureProcessRunner implements ProcessRunner {
  readonly #rules: FixtureExecRules;
  readonly #fallback: ProcessRunner;

  /** Copy and validate the fixtures so later caller mutation cannot change routing. */
  public constructor(fixtures: HarnessFixtures, fallback: ProcessRunner) {
    const parsed = parseHarnessFixtures(fixtures);
    this.#rules = new FixtureExecRules(parsed.exec, parsed.commands);
    this.#fallback = fallback;
  }

  /** Answer from a rule, refuse in fixture-only mode, or delegate to the real runner. */
  public run(request: ProcessRunRequest, invocation: HarnessInvocation): Promise<ExecResult> {
    invocation.signal.throwIfAborted();
    const match = this.#rules.match(request, invocation);
    if (match) return this.#rules.answer(match.rule);
    if (this.#rules.commands === 'fixture')
      return Promise.reject(this.#rules.unmatched(request, invocation));
    return this.#fallback.run(request, invocation);
  }

  /** Indices of rules that have matched no command so far. */
  public stale(): number[] {
    return this.#rules.stale();
  }
}
