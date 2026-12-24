import { isDeepStrictEqual } from 'node:util';
import { stepHarness } from '../runtime/harness-registry.js';
import { z } from 'zod';
import { filtersMatch } from '../../harnesses/fixture-exec.js';
import {
  parseHarnessFixtures,
  type FixtureDecision,
  type FixtureExecCall,
  type HarnessFixtures,
} from '../../harnesses/fixture.js';
import type { ErrorKind, JsonValue } from '../runtime/model.js';
import { SETTLED_PARSED_MAX_BYTES } from '../runtime/exec.js';
import { EXEC_HEAD_LIMIT, EXEC_TAIL_LIMIT } from '../runtime/exec-output.js';
import type { CapturedOutput, ExecStepError, ExecSummary } from '../runtime/exec-model.js';
import { execResultSchema, execSummarySchema } from '../runtime/exec-schema.js';
import {
  MAX_INNER_COMMAND_BYTES,
  MAX_INNER_COMMANDS,
  MAX_RUN_INNER_COMMAND_BYTES,
} from '../runtime/inner-commands.js';
import { RunRefusedError } from '../runtime/run-errors.js';
import type { FailureOrigin, InnerCommand, RunRecord, StepRecord } from '../runtime/store.js';
import { stepErrorKind, stepFailureOrigin } from './failure-kind.js';
import { nameList } from './name-list.js';

/**
 * Export saved agent outputs, settled agent failures, absorbed agent failures (steps left `failed`
 * in a completed run by a body try/catch or a settled map item), completed command results and
 * settled or absorbed command failures without importing source, taking ownership, or rewriting a
 * run. Agent failure rules carry the recorded message and, when the failure had a real category,
 * its `kind`. A command failure becomes an ordinary exec rule with its exit code and recorded output
 * when the result path can reproduce it (an exit code outside `okExitCodes`, an `exec.json`
 * accepted nonzero exit without JSON on stdout, or an `exec.json` schema failure), and otherwise an
 * exec error rule with its message, kind and diagnostics: a spawn failure, timeout, signal kill or
 * output-limit failure. Commands a step callback or a poll observer ran through `context.exec`
 * become exec rules keyed by the parent's ID, from the raw results recorded on the parent (a
 * step's latest settled attempt, a poll-completed wait's terminal observation), with `call` only
 * where the parent ran more than one command that meets the same filters or its recording omitted
 * later commands. No rule pins an attempt. Failed steps inside an `onError: 'return'` child frame
 * export like any absorbed failure, under their frame-prefixed IDs. `ctx.decide` steps become
 * `decisions` entries keyed by full step ID (see `decisionFixtures`); a run without them has
 * no `decisions` key.
 * @internal
 */
export function fixturesFromRun(run: RunRecord): HarnessFixtures {
  if (run.status !== 'completed')
    throw new RunRefusedError(
      'run.incompatible',
      run.id,
      'Fixture export requires a completed run.',
    );
  const result = z.object({
    output: z.json(),
    usage: z.object({
      inputTokens: z.number().nullable(),
      outputTokens: z.number().nullable(),
      costUsd: z.number().nullable(),
    }),
  });
  const exec = execFixtures(run);
  const decisions = decisionFixtures(run);
  return parseHarnessFixtures({
    version: 1,
    unmatched: 'error',
    calls: Object.entries(run.steps)
      .filter(
        ([, step]) =>
          stepHarness(step) !== null &&
          (step.status === 'completed' ||
            step.status === 'settled-failed' ||
            step.status === 'failed'),
      )
      .sort((a, b) => (a[1].seq ?? 0) - (b[1].seq ?? 0))
      .map(([stepId, step]) => {
        if (step.status === 'settled-failed')
          return {
            step: stepId,
            harness: stepHarness(step),
            error: fixtureErrorText(
              stepId,
              step.settledError?.message,
              `Settled ${step.settledError?.kind ?? 'unknown'} failure`,
            ),
            ...exportedKind(step.settledError?.kind),
          };
        // A failure the workflow absorbed leaves the step `failed` in a completed run. It has no
        // settledError: the runner records the latest message in `error` and the kind in the last
        // attempt. The kind is exported like a settled failure's, so a replay takes the same
        // kind-based branch.
        if (step.status === 'failed')
          return {
            step: stepId,
            harness: stepHarness(step),
            error: fixtureErrorText(
              stepId,
              step.error,
              `Failed ${stepErrorKind(step) ?? 'unknown'} failure`,
            ),
            ...exportedKind(stepErrorKind(step)),
          };
        const data = result.parse(step.output);
        return { step: stepId, harness: stepHarness(step), output: data.output, usage: data.usage };
      }),
    // A recorded replay must never fall through to a real command when argv or digests drift.
    // A command with no rule still sets it, so its replay fails at that step.
    ...(exec.considered
      ? { ...(exec.rules.length ? { exec: exec.rules } : {}), commands: 'fixture' }
      : {}),
    ...(decisions === undefined ? {} : { decisions }),
  });
}

/**
 * Decision entries for the run's completed, settled-failed and absorbed (`failed` in a completed
 * run) `ctx.decide` steps, selected by their `decision`/`decide` meta, so the legacy
 * `decision().choose` helper (op `choose`) is left out; undefined when there are none. A completed
 * step exports its answers, its served model when one was recorded, and the token counts of its
 * last attempt when any is known. A failure exports its message without the
 * `Decision provider <name>: ` prefix that the replayed `DecisionError` adds again, and its kind
 * (except `unknown`; unlike agent rules, `cancelled` is kept, because a replayed `DecisionError` of
 * that kind is fatal as the original was), so export, replay and export give the same file. Lossy edges: a failure that was not a `DecisionError`, such as a transport's bare `Error`,
 * replays with the prefix added; a replayed `schema` failure keeps its kind and message but not
 * the raw body or issues; a failed attempt's token counts and served model, the attempt count and a
 * live response's other `usage` fields (`reported`) are not exported.
 *
 * An absorbed failure that was a fatal configuration failure (see `configurationFailure`),
 * such as a transport factory that threw, is left out on purpose: an error entry would replay as an
 * ordinary `DecisionError` that `onError: 'return'` settles or `retry` repeats, while the exported
 * file's `unmatched: 'error'` makes the replay hit an unmatched decision, whose fatal
 * `ConfigurationError` takes the same branch as the original.
 */
function decisionFixtures(run: RunRecord): Record<string, FixtureDecision> | undefined {
  const entries = Object.entries(run.steps)
    .filter(
      ([, step]) =>
        step.kind === 'step' &&
        step.meta?.['integration'] === 'decision' &&
        step.meta['op'] === 'decide' &&
        (step.status === 'completed' ||
          step.status === 'settled-failed' ||
          (step.status === 'failed' && !configurationFailure(step))),
    )
    .sort((a, b) => (a[1].seq ?? 0) - (b[1].seq ?? 0));
  if (entries.length === 0) return undefined;
  const result: Record<string, FixtureDecision> = {};
  for (const [stepId, step] of entries) {
    const provider = step.meta?.['provider'];
    const prefix = typeof provider === 'string' ? `Decision provider ${provider}: ` : undefined;
    const text = (message: string | null | undefined, fallback: string): string => {
      const full = message ?? '';
      const stripped =
        prefix !== undefined && full.startsWith(prefix) ? full.slice(prefix.length) : full;
      return stripped.length > 0 ? stripped : fallback;
    };
    let entry: FixtureDecision;
    if (step.status === 'settled-failed')
      entry = {
        error: text(
          step.settledError?.message,
          `Settled ${step.settledError?.kind ?? 'unknown'} failure`,
        ),
        ...exportedDecisionKind(step.settledError?.kind),
      };
    else if (step.status === 'failed')
      entry = {
        error: text(step.error, `Failed ${stepErrorKind(step) ?? 'unknown'} failure`),
        ...exportedDecisionKind(stepErrorKind(step)),
      };
    else {
      const output = decisionOutput.parse(step.output);
      const usage = step.attemptHistory?.at(-1)?.usage;
      const tokens = {
        ...(typeof usage?.inputTokens === 'number' ? { inputTokens: usage.inputTokens } : {}),
        ...(typeof usage?.outputTokens === 'number' ? { outputTokens: usage.outputTokens } : {}),
      };
      entry = {
        answers: output.answers,
        ...(output.model === null ? {} : { model: output.model }),
        ...(Object.keys(tokens).length ? { usage: tokens } : {}),
      };
    }
    Object.defineProperty(result, stepId, { value: entry, enumerable: true });
  }
  return result;
}

/**
 * Whether a failed step's latest error was a `ConfigurationError` (a `GrantRequiredError`
 * included), which is fatal: never settled or retried. The latest attempt's `failureOrigin` says
 * so. Only an attempt saved before schema revision 22 has none; the class name heading the recorded
 * stack (the step's, else its last attempt's) then identifies it.
 */
function configurationFailure(step: StepRecord): boolean {
  const origin = stepFailureOrigin(step);
  if (origin !== undefined) return origin === 'configuration';
  const stack = step.errorStack ?? step.attemptHistory?.at(-1)?.errorStack;
  return (
    typeof stack === 'string' && /^(?:ConfigurationError|GrantRequiredError)(?::|\n|$)/u.test(stack)
  );
}
const decisionOutput = z.object({
  model: z.string().nullable(),
  answers: z.record(z.string(), z.json()),
});

/**
 * The optional `kind` field of an exported error rule. `unknown` is what a kindless failure records
 * and a kindless rule replays as `unknown`, so it is left out and kindless exports stay unchanged.
 * `cancelled` is left out too: a replayed `cancelled` HarnessError is fatal, so it would turn an
 * absorbed failure into one that is never retried or settled. So is `configuration`, which an
 * absorbed missing adapter records: a replayed error that claims it is `unknown`.
 *
 * A replayed rule always rejects with a `HarnessError` of the exported kind. Failures the runtime
 * classified from other error classes, such as local output validation (`schema`, which originally
 * threw `ZodError` or `SyntaxError`) or plain process or idle-timeout errors, therefore keep their
 * kind but not their error class. Reconstructing the class would need a `FixtureCall` /
 * `FixtureHarness` change, which is left to #147 and #309.
 */
function exportedKind(kind: ErrorKind | null | undefined): { readonly kind?: ErrorKind } {
  return kind === undefined ||
    kind === null ||
    kind === 'unknown' ||
    kind === 'cancelled' ||
    kind === 'configuration'
    ? {}
    : { kind };
}

/**
 * The optional `kind` field of an exported decision error entry: every kind except `unknown`, which
 * a kindless entry replays as. Unlike {@link exportedKind}, `cancelled` is kept: a decision error
 * entry replays as a `DecisionError`, and a `cancelled` one is fatal like the original, never
 * retried or settled.
 */
function exportedDecisionKind(kind: ErrorKind | null | undefined): { readonly kind?: ErrorKind } {
  return kind === undefined || kind === null || kind === 'unknown' ? {} : { kind };
}

/**
 * Exec rules for completed commands, for command failures the run settled or absorbed, and for the
 * inner commands a step callback or poll observer ran through `context.exec`, in execution order
 * (a parent's inner rules sit at its position), keyed by full step ID (the parent's for an inner
 * command), full argv and the recorded environment and stdin digests. Environment values and stdin
 * are never read. `considered` is whether the run has any such step or parent, including a failure
 * or inner command that produced no rule: export then still sets `commands: 'fixture'`, so a
 * replay fails at that step instead of running the real command or synthesizing a success.
 */
function execFixtures(run: RunRecord): {
  readonly rules: FixtureExecCall[];
  readonly considered: boolean;
} {
  const steps = Object.entries(run.steps)
    .filter(
      ([, step]) =>
        step.kind === 'exec' &&
        step.exec !== undefined &&
        (step.status === 'completed' ||
          step.status === 'settled-failed' ||
          step.status === 'failed'),
    )
    .map(([stepId, step]) => ({ seq: step.seq ?? 0, rules: topLevelExecRules(stepId, step) }));
  const parents = Object.entries(run.steps)
    .filter(([, step]) => innerCommandsExported(step))
    .map(([stepId, step]) => ({
      seq: step.seq ?? 0,
      rules: innerExecRules(
        stepId,
        step.innerCommands?.commands ?? [],
        (step.innerCommands?.omitted ?? 0) > 0,
      ),
    }));
  const rules = [...steps, ...parents]
    .sort((a, b) => a.seq - b.seq)
    .flatMap((entry) => entry.rules);
  return { rules, considered: steps.length > 0 || parents.length > 0 };
}

/**
 * The exec rule of one recorded `ctx.exec` step. An absorbed `ConfigurationError`, such as a missing
 * process adapter or an unmatched fixture command, gets none: it is fatal, so a rule would replay as
 * an ordinary failure that can settle or be retried, while the unmatched command is fatal again.
 */
function topLevelExecRules(stepId: string, step: StepRecord): FixtureExecCall[] {
  const summary = execSummarySchema.parse(step.exec);
  const key = {
    step: stepId,
    ...(Array.isArray(summary.command)
      ? { argvPrefix: summary.command as readonly [string, ...string[]] }
      : {}),
    envSha256: summary.envSha256,
    inputSha256: summary.inputSha256,
  };
  const origin = stepFailureOrigin(step);
  if (step.status === 'settled-failed') {
    const error: ExecStepError | undefined = step.settledError;
    if (!error) return [];
    // A settled failure from before schema revision 23 says only in `execError` whether it was cut.
    const truncated = error.truncated ?? step.execError?.truncated;
    return [execFailureRule(key, summary, { ...error, origin, truncated })];
  }
  // A failure the workflow absorbed (try/catch, or a settled map item) leaves the step `failed`
  // in a completed run. The runner records its message in `error`, its kind in the last attempt
  // and the process fields of an ExecError in `execError`, which has no `parsed`.
  if (step.status === 'failed') {
    const kind = stepErrorKind(step);
    if (kind === null || step.error === null || configurationFailure(step)) return [];
    return [
      execFailureRule(key, summary, { ...step.execError, origin, kind, message: step.error }),
    ];
  }
  if (summary.structured) return [{ ...key, json: z.json().parse(step.output) }];
  const result = execResultSchema.parse(step.output);
  return [
    {
      ...key,
      stdout: result.stdout,
      ...(result.stderr === '' ? {} : { stderr: result.stderr }),
      ...(result.code === null || result.code === 0 ? {} : { code: result.code }),
      ...(result.truncated ? { truncated: true } : {}),
    },
  ];
}

/**
 * Whether a step's recorded inner commands are exported: a step that completed, settled a failure
 * or failed (a failure the workflow absorbed, in a completed run), or a wait a poll completed.
 * The record of a wait holds only its terminal observation's commands, so a wait that ended by
 * deadline or signal, a failed wait and an ask export nothing.
 */
function innerCommandsExported(step: StepRecord): boolean {
  const inner = step.innerCommands;
  if (!inner || (inner.commands.length === 0 && (inner.omitted ?? 0) === 0)) return false;
  if (step.kind === 'wait')
    return step.status === 'completed' && pollCompletion.safeParse(step.output).success;
  return (
    step.status === 'completed' || step.status === 'settled-failed' || step.status === 'failed'
  );
}
const pollCompletion = z.object({ by: z.literal('poll') });

/**
 * The warning for an export that cannot answer every command of a step callback or poll observer,
 * because the run recorded only a prefix of them; undefined when it can. @internal
 */
export function incompleteExportWarning(run: RunRecord): string | undefined {
  const parents = Object.entries(run.steps)
    .filter(([, step]) => innerCommandsExported(step) && (step.innerCommands?.omitted ?? 0) > 0)
    .sort((a, b) => (a[1].seq ?? 0) - (b[1].seq ?? 0))
    .map(([stepId]) => stepId);
  return parents.length === 0
    ? undefined
    : `The run did not record every command that ${parents.length === 1 ? 'step' : 'steps'} ${nameList(parents)} ran through context.exec, so a replay fails there at the first command without a rule. A run keeps at most ${String(MAX_INNER_COMMANDS)} commands and ${mebibytes(MAX_INNER_COMMAND_BYTES)} of output per attempt, and ${mebibytes(MAX_RUN_INNER_COMMAND_BYTES)} in all. Write exec rules for the missing commands by hand.`;
}

const mebibytes = (bytes: number): string => `${String(bytes / 1_048_576)} MiB`;

/**
 * One exec rule per recorded inner command of `parentId` that a replay can reproduce, in recorded
 * order. A rule carries the raw result, so the replayed command goes through the same `okExitCodes`
 * and `exec.json` schema checks and succeeds or fails as it did. A command whose runner gave no
 * result (spawn failure, timeout) gets an error rule with the recorded kind, message and `started`,
 * which is all the record holds: a timeout's signal and partial output do not replay. Three kinds
 * get none. `cancelled` comes from the parent's own end. `configuration` is a `ConfigurationError`,
 * which must stay fatal. `unknown` can be one in a record from before that kind (#514). A result
 * with a signal or no exit code gets no rule either, because a result rule can carry neither.
 *
 * A rule gets `call` only when another recorded command of the parent also meets its filters (the
 * same argv prefix, or any command for a `{ shell }` rule, with equal digests): it is then 1 plus
 * the number of earlier recorded commands that meet them, which is the call number exec fixture
 * rules count for it. A unique rule stays free of `call`, so it is robust to call counters that
 * restart in a new process. When the recording is incomplete (`incomplete`: the parent's later
 * commands were omitted by a bound), every rule carries `call`, since an omitted command may meet
 * the same filters: pinned, it then fails as unmatched instead of reusing a retained answer.
 */
function innerExecRules(
  parentId: string,
  commands: readonly InnerCommand[],
  incomplete: boolean,
): FixtureExecCall[] {
  return commands.flatMap((entry, index): FixtureExecCall[] => {
    const outcome = innerOutcome(entry);
    if (outcome === undefined) return [];
    const key = {
      step: parentId,
      ...(Array.isArray(entry.command)
        ? { argvPrefix: entry.command as readonly [string, ...string[]] }
        : {}),
      envSha256: entry.envSha256,
      inputSha256: entry.inputSha256,
    };
    const meets = (other: InnerCommand): boolean =>
      filtersMatch(key, other.command, parentId, other.envSha256, other.inputSha256);
    const earlier = commands.slice(0, index).filter(meets).length;
    const shared =
      incomplete || commands.some((other, position) => position !== index && meets(other));
    return [
      {
        ...key,
        ...(shared ? { call: earlier + 1 } : {}),
        ...outcome,
      },
    ];
  });
}

/** What an exec rule answers for a recorded inner command, or undefined when none can. */
function innerOutcome({ result, error }: InnerCommand): ExecOutcome | undefined {
  if (error !== undefined)
    return ['cancelled', 'configuration', 'unknown'].includes(error.kind)
      ? undefined
      : errorOutcome(error);
  if (result?.signal !== null || result.code === null || result.code < 0 || result.code > 255)
    return undefined;
  return {
    stdout: result.stdout,
    ...(result.stderr === '' ? {} : { stderr: result.stderr }),
    ...(result.code === 0 ? {} : { code: result.code }),
    ...(result.truncated ? { truncated: true } : {}),
  };
}

/** The part of an exec rule that answers the command. */
type ExecOutcome = Pick<
  FixtureExecCall,
  'json' | 'stdout' | 'stderr' | 'code' | 'truncated' | 'error' | 'kind' | 'diagnostics'
>;

/** The recorded fields of a command failure that an exec rule can reproduce. */
interface ExecFailure {
  /** Where the latest failure came from; undefined on an attempt saved before revision 22. */
  readonly origin?: FailureOrigin | undefined;
  readonly message: string;
  readonly kind: ErrorKind;
  readonly code?: number | null | undefined;
  readonly signal?: string | null | undefined;
  readonly stdoutHead?: string | undefined;
  readonly stdoutTail?: string | undefined;
  readonly stdoutOmittedBytes?: number | undefined;
  readonly stderrHead?: string | undefined;
  readonly stderrTail?: string | undefined;
  readonly stderrOmittedBytes?: number | undefined;
  readonly parsed?: JsonValue | undefined;
  /** Whether the runner cut the captured output. */
  readonly truncated?: boolean | undefined;
  /** Whether the process started; absent when the record does not say. */
  readonly started?: boolean | undefined;
}

/**
 * The recorded output of one stream: its whole text, or its ends when bytes are missing between
 * them. A record from before schema revision 31 does not say so, and gives its ends as one text.
 */
function recordedOutput(
  head: string | undefined,
  tail: string | undefined,
  omittedBytes: number | undefined,
): CapturedOutput {
  return omittedBytes === undefined
    ? `${head ?? ''}${tail ?? ''}`
    : { head: head ?? '', tail: tail ?? '', omittedBytes };
}

/** The recorded streams of a failed command. */
function recordedStreams(failure: ExecFailure): Record<'stdout' | 'stderr', CapturedOutput> {
  const { stdoutHead, stdoutTail, stdoutOmittedBytes } = failure;
  const { stderrHead, stderrTail, stderrOmittedBytes } = failure;
  return {
    stdout: recordedOutput(stdoutHead, stdoutTail, stdoutOmittedBytes),
    stderr: recordedOutput(stderrHead, stderrTail, stderrOmittedBytes),
  };
}

/**
 * The `truncated` field of a failed command whose rule writes `streams`. An excerpt says that the
 * capture was cut, but a failure's record keeps only the ends of long output, also of a complete
 * capture: then the rule says so.
 */
function recordedTruncation(
  { truncated }: ExecFailure,
  ...streams: readonly (CapturedOutput | undefined)[]
): Pick<FixtureExecCall, 'truncated'> {
  if (truncated === true) return { truncated };
  return streams.some((stream) => typeof stream === 'object') ? { truncated: false } : {};
}

/**
 * The exec rule of a recorded command failure: a result rule when the result path reproduces it
 * (`rejectedOutcome`), and otherwise an error rule (`errorOutcome`).
 */
function execFailureRule(
  key: Pick<FixtureExecCall, 'step' | 'argvPrefix' | 'envSha256' | 'inputSha256'>,
  summary: ExecSummary,
  failure: ExecFailure,
): FixtureExecCall {
  return { ...key, ...(rejectedOutcome(summary, failure) ?? errorOutcome(failure)) };
}

/**
 * An error rule's outcome: the recorded message, kind and diagnostics, with which the replayed
 * command rejects at once. `process` is the default kind. A diagnostics field that says what a rule
 * without it replays is left out, so export, replay and export again give the same rule. The rule
 * has no duration, so the replay reports `durationMs: 0`, and an absorbed failure has no `parsed`,
 * which its record lacks. The fixture schema needs a message, so an empty one is replaced.
 */
function errorOutcome(failure: ExecFailure): ExecOutcome {
  const { message, kind, code, signal, started, parsed } = failure;
  const { stdout, stderr } = recordedStreams(failure);
  const diagnostics = {
    ...(code === undefined || code === null ? {} : { code }),
    ...(signal === undefined || signal === null ? {} : { signal }),
    ...(stdout === '' ? {} : { stdout }),
    ...(stderr === '' ? {} : { stderr }),
    ...recordedTruncation(failure, stdout, stderr),
    ...(started === undefined ? {} : { started }),
    ...(parsed === undefined ? {} : { parsed }),
  };
  return {
    error: message === '' ? `Failed ${kind} failure` : message,
    ...(kind === 'process' ? {} : { kind }),
    ...(Object.keys(diagnostics).length === 0 ? {} : { diagnostics }),
  };
}

/**
 * A result that makes `executeCommand` fail the same way again, or undefined when the result
 * path cannot reproduce the failure. Only a result `executeCommand` rejected (see `rejectedResult`)
 * qualifies: an exit code outside `okExitCodes` (kind `process`), an `exec.json` accepted nonzero
 * exit whose stdout is not JSON (kind `process`, #349) or an `exec.json` stdout that did not parse
 * or match its schema (kind `schema`), all with a real exit code and no signal. Spawn failures,
 * timeouts, signal kills, `output-limit` and a custom process runner's own errors are not such
 * results.
 *
 * The rule carries the code and the recorded output, each stream's whole text or its two ends, which
 * is all the workflow saw and which a replay bounds to the same ends. When the failure kept
 * `parsed`, the rule uses `json: parsed` unless that text is complete JSON that parses to it in
 * another layout (pretty-printed output under 2048 characters keeps its bytes), so cut output still
 * reproduces `parsed`, and export, replay and export again give the same rule.
 *
 * A failure recorded before #349 as kind `schema` for an accepted nonzero exit with non-JSON stdout
 * still exports its `{ stdout, code }` rule, but the current runtime replays it as kind `process`
 * with the new message, so a body that branches on the kind can diverge in that rehearsal.
 *
 * An `exec.json` failure (kind `process` or `schema`) without `parsed` may have lost part of its
 * stdout: its middle when the head is full (`EXEC_HEAD_LIMIT`), or its start when the tail is full
 * (`EXEC_TAIL_LIMIT`) and there is no head, as in a record from before schema revision 23. For a
 * `schema` failure what is left can be valid JSON that matches the schema (an unparsable middle
 * among whitespace), and for an exit failure it can be valid JSON that the replay would record as an
 * invented `parsed`. Either way the replay would differ from the source, so there is no result. A
 * plain `exec` exit failure has no `parsed` and is unaffected.
 *
 * `json: parsed` is replayed as compact JSON, and the runtime keeps `parsed` only when stdout is at
 * most `SETTLED_PARSED_MAX_BYTES` bytes. When the compact form of `parsed` is larger (such as `1e20`
 * values that print longer than they were written), the replay would lose `parsed`, so there is no
 * result.
 *
 * A plain `exec` exit failure whose capture was truncated says so in the rule's `truncated`. An
 * `exec.json` one keeps the error rule that it had before a result rule could say it. A schema
 * failure cannot be truncated.
 *
 * Two more edges are lossy. Output reconstructed from `parsed` uses the checkpoint's sorted key
 * order, so a schema failure's message can list its issues in a different order than the original.
 * A replayed `ExecError` reports `durationMs: 0`.
 */
function rejectedOutcome(summary: ExecSummary, failure: ExecFailure): ExecOutcome | undefined {
  const { code, signal } = failure;
  if (
    signal !== null ||
    typeof code !== 'number' ||
    !Number.isInteger(code) ||
    code < 0 ||
    code > 255
  )
    return undefined;
  if (!rejectedResult(summary, failure, code)) return undefined;
  if (summary.structured && failure.truncated === true) return undefined;
  const { parsed, stdoutHead, stdoutTail = '' } = failure;
  const { stdout, stderr } = recordedStreams(failure);
  const cut =
    stdoutHead === undefined
      ? stdoutTail.length >= EXEC_TAIL_LIMIT
      : stdoutHead.length >= EXEC_HEAD_LIMIT;
  if (summary.structured && parsed === undefined && cut) return undefined;
  let output: { json: JsonValue } | { stdout: CapturedOutput } = { stdout };
  if (
    parsed !== undefined &&
    (typeof stdout !== 'string' || stdout === JSON.stringify(parsed) || !parsesTo(stdout, parsed))
  ) {
    if (Buffer.byteLength(JSON.stringify(parsed), 'utf8') > SETTLED_PARSED_MAX_BYTES)
      return undefined;
    output = { json: parsed };
  }
  return {
    ...output,
    ...(stderr === '' ? {} : { stderr }),
    ...(code === 0 ? {} : { code }),
    ...recordedTruncation(failure, 'stdout' in output ? output.stdout : undefined, stderr),
  };
}

/**
 * Whether `executeCommand` itself rejected the command's result, so the same result is rejected
 * again. The attempt's `failureOrigin` says so and its message is then never read: a custom process
 * runner's own `ExecError` can have the same text.
 */
function rejectedResult(summary: ExecSummary, failure: ExecFailure, code: number): boolean {
  switch (failure.origin) {
    case 'command-exit':
    case 'command-no-json':
    case 'command-schema':
      return true;
    case 'configuration':
    case 'other':
      return false;
    case undefined:
      return rejectedResultByMessage(summary, failure, code);
  }
}

/**
 * {@link rejectedResult} for an attempt saved before schema revision 22, which has no origin: its
 * kind and its message identify it. The text is what those records hold, not what `executeCommand`
 * says now, so it never follows a reworded message.
 */
function rejectedResultByMessage(
  summary: ExecSummary,
  { kind, message }: ExecFailure,
  code: number,
): boolean {
  const exited = `Command exited with ${String(code)}`;
  if (kind === 'process')
    return (
      message === `${exited}.` ||
      (summary.structured && code !== 0 && message.startsWith(`${exited} without JSON on stdout: `))
    );
  return (
    kind === 'schema' &&
    summary.structured &&
    message.startsWith('Command stdout did not match its JSON schema: ')
  );
}

/** Whether text is JSON that parses to a value deep-equal to `value`; never throws. */
function parsesTo(text: string, value: JsonValue): boolean {
  try {
    return isDeepStrictEqual(JSON.parse(text), value);
  } catch {
    return false;
  }
}

/**
 * The fixture error text for a settled or absorbed failure. FixtureHarness prefixes its rejections
 * with `Step <id>: `, so a message that already carries that prefix is exported without it, which
 * keeps export, replay and export stable. The text is never empty, as the fixture schema requires:
 * a missing, empty or prefix-only message uses `fallback`.
 */
function fixtureErrorText(
  stepId: string,
  message: string | null | undefined,
  fallback: string,
): string {
  const prefix = `Step ${stepId}: `;
  const full = message ?? '';
  const text = full.startsWith(prefix) ? full.slice(prefix.length) : full;
  return text.length > 0 ? text : fallback;
}
