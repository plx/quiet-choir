import type { ClaudeOptions } from '../runtime/model.js';
import type { Command, ProcessRunRequest, ProcessRunner } from '../runtime/exec-model.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { z } from 'zod';
import { CliHarness, type CliHarnessPlan } from '../../harnesses/cli.js';
import { FixtureHarness } from '../../harnesses/fixture.js';
import { FixtureExecRules } from '../../harnesses/fixture-exec.js';
import { synthesizeOutput } from '../../harnesses/synthesize.js';
import type {
  HarnessInvocation,
  HarnessRequest,
  HarnessResponse,
  JsonValue,
} from '../runtime/model.js';
import { helperRefinementsKey } from '../runtime/helper-refinements.js';
import { matchesStepGlob, policyOverrideSchema, type ExecutionPolicy } from '../runtime/policy.js';
import type { RunOptions, SuspendedRun, WorkflowEvent, WorkflowRun } from '../runtime/runner.js';
import type { DecisionFixtureRequest, DecisionFixtureResponse } from '../runtime/decisions.js';
import { readRequiredRun } from '../runtime/read-required-run.js';
import { refuseRecordSchemaDrift, type RunRecord } from '../runtime/store.js';
import { disposableRunCopy } from '../runtime/accepted-replay-preflight.js';
import { resolveStateDir } from '../runtime/paths.js';
import { unapprovedCommand } from '../runtime/configuration-layers.js';
import type { HarnessSelection } from './harness-selection.js';
import { summarizeRun, type RunSummary } from './inspection.js';
import { nameList } from './name-list.js';
import {
  callRuleName,
  staleCallWarning,
  staleDecisionWarning,
  staleExecWarning,
  staleStepWarning,
} from './stale-fixtures.js';

/** One attempted live call in rehearsal order, including planner/fixture failures. @internal */
export interface RehearsalCall {
  readonly stepId: string;
  readonly harness: string;
  readonly attempt: number;
  readonly cwd: string;
  readonly prompt: string;
  readonly schema: JsonValue;
  readonly outputSource: 'fixture' | 'synthesized';
  readonly fixtureIndex: number | null;
  wouldPay: boolean;
  plan:
    | (Omit<CliHarnessPlan, 'artifacts'> & {
        readonly artifacts: readonly Omit<CliHarnessPlan['artifacts'][number], 'base64'>[];
      })
    | null;
  error: string | null;
  limits: ExecutionPolicy | null;
  /**
   * The synthesized checkout of a call with a `worktree`, fresh or a handle's, or null for an
   * ordinary call. Its `cwd` is a directory that the rehearsal never creates.
   */
  readonly worktree: {
    readonly synthesized: true;
    readonly base: string;
    readonly baseSource: 'resolved' | 'recorded' | 'placeholder';
  } | null;
}
/**
 * One synthesized `ctx.merge`: the no-op integration of unchanged changes, or a preview over
 * captured commits computed in a temporary object store that is removed after the rehearsal. A
 * merge that already recorded its preparation is previewed from that record. @internal
 */
export interface RehearsalMerge {
  readonly stepId: string;
  readonly synthesized: true;
  /**
   * The previewed integration commit (it exists only during the rehearsal, unless an earlier
   * execution recorded it), the target's current commit when nothing was merged, or forty zeros
   * outside a Git working tree.
   */
  readonly commit: string;
  /** Number of merged inputs. */
  readonly inputs: number;
  readonly target: 'ref' | 'checkout' | 'branch';
  /** `recorded` when the merge continues its own recorded preparation. */
  readonly baseSource: 'resolved' | 'recorded' | 'placeholder';
  /** Input commits the preview integrated, as a real merge's `merged`. */
  readonly merged: readonly string[];
  /** Conflicting inputs and paths, as a real merge's `conflicts`. */
  readonly conflicts: readonly { readonly commit: string; readonly files: readonly string[] }[];
}
/**
 * One command reaching the rehearsal process runner, answered by a rule or synthesized, or a
 * command declared `live: true` that ran for real. @internal
 */
export interface RehearsalCommand {
  /** The owning effect: the `ctx.exec` step, or the step or wait whose callback issued it. */
  readonly stepId: string;
  /**
   * For a command a step callback or poll observer issued through `context.exec`, the ID of that
   * step or wait (equal to `stepId`); null for a `ctx.exec` effect.
   */
  readonly parentStepId: string | null;
  readonly command: Command;
  readonly cwd: string;
  readonly structured: boolean;
  readonly outputSource: 'fixture' | 'synthesized' | 'live';
  /** Matched index in the fixture file's `exec` array, or null. */
  readonly fixtureIndex: number | null;
  /**
   * The refusal of an unmatched command under `commands: 'fixture'`, the message of a matched exec
   * error rule, or null.
   */
  readonly error: string | null;
}
/**
 * One `ctx.decide` attempt the rehearsal answered without calling its provider: from the global
 * fixture file's `decisions` entry for the step, or synthesized from the step schema's one-hot
 * defaults. A step that `--stub-steps` or a `steps` entry replaces never reaches the provider path
 * and is listed in `stubbedSteps` instead. @internal
 */
export interface RehearsalDecision {
  /** Fully qualified step ID. */
  readonly stepId: string;
  /** Cumulative one-based attempt. */
  readonly attempt: number;
  /** Provider name. */
  readonly provider: string;
  /** The requested model, or null. */
  readonly model: string | null;
  readonly outputSource: 'fixture' | 'synthesized';
  /** The message of a matched error entry, or of a synthesis failure; null otherwise. */
  readonly error: string | null;
}
/** Plain-data report; its checkpoint has already been removed from temporary storage. @internal */
export interface RehearsalReport {
  readonly kind: 'workflow.rehearsal';
  /**
   * The rehearsed run as `workflow inspect --summary` describes a run, without `stateDir` and
   * `next`, since the temporary state is gone. Null when nothing was rehearsed: no record, or a
   * resume refused before the body ran.
   */
  readonly summary: RunSummary | null;
  readonly calls: readonly RehearsalCall[];
  readonly commands: readonly RehearsalCommand[];
  /** Decision attempts, in attempt order. */
  readonly decisions: readonly RehearsalDecision[];
  /**
   * What the real run would do in each new checkout before its agent or command starts: `files` is
   * what copies ignored files (`waft` or a command), and `hook` is the command of
   * `worktree.created`. Null when the rehearsal planned no new checkout. `summary.configuration`
   * says which layer set each.
   */
  readonly checkoutPreparation: {
    readonly files: string | null;
    readonly hook: string | null;
  } | null;
  /** Synthesized merges, in completion order. */
  readonly merges: readonly RehearsalMerge[];
  readonly replays: readonly { stepId: string; kind: string }[];
  readonly harnessCounts: Readonly<Record<string, number>>;
  /** Compatibility counts for the two original native clients. */
  readonly providerCounts: { claude: number; codex: number };
  readonly nominalClaudeCeilingUsd: number;
  /** Local steps, file effects and polls that `--stub-steps` or a fixture entry replaced. */
  readonly stubbedSteps: readonly string[];
  readonly skippedSleeps: readonly string[];
  /** Indices into the fixture file's `exec` array of rules that matched no command. */
  readonly staleExecFixtures: readonly number[];
  /**
   * Agent rules that matched no call, as indices into the `calls` array of their own fixture file:
   * `harness` is the name of a `--harness NAME=fixture:FILE` file, or null for the global
   * `--harness fixture:FILE` file. Unlike `calls[].fixtureIndex`, which indexes the rules of all
   * files combined, these indices are the ones a file's author can find.
   */
  readonly staleCallFixtures: readonly {
    readonly harness: string | null;
    readonly index: number;
  }[];
  /** Step IDs of the global fixture file's `decisions` entries that answered no attempt. */
  readonly staleDecisionFixtures: readonly string[];
  /** IDs of the global fixture file's `steps` entries that stubbed no step. */
  readonly staleStepFixtures: readonly string[];
  readonly warnings: readonly string[];
}

/** The keys that only the result of `runWorkflow` has, beside those of the record. */
const resultOnlyKeys: Readonly<
  Record<Exclude<keyof SuspendedRun | keyof WorkflowRun<unknown>, keyof RunRecord>, true>
> = { pending: true, resumeCommand: true, warnings: true };

/**
 * The record in the result of a run. A key that only the result has would otherwise count as a field
 * of a newer build (#949).
 */
function resultRecord(run: RunRecord): RunRecord {
  return Object.fromEntries(
    Object.entries(run).filter(([key]) => !Object.hasOwn(resultOnlyKeys, key)),
  ) as unknown as RunRecord;
}

/** Process-free harness and observation collector; never delegates metadata or invoke to CliHarness. @internal */
export class RehearsalHarness extends FixtureHarness {
  public override readonly kind = 'dry-run';
  private readonly cli: CliHarness;
  private readonly calls: RehearsalCall[] = [];
  private readonly commands: RehearsalCommand[] = [];
  private readonly decisions: RehearsalDecision[] = [];
  private readonly execRules: FixtureExecRules;
  /** Per combined agent rule, the fixture file it came from and its index in that file. */
  private readonly callSources: readonly { harness: string | null; index: number }[];
  public readonly processRunner: ProcessRunner = {
    run: (request, invocation) => {
      invocation.signal.throwIfAborted();
      const match = this.execRules.match(request, invocation);
      const entry = commandEntry(request, invocation);
      if (match) {
        this.commands.push({
          ...entry,
          outputSource: 'fixture',
          fixtureIndex: match.index,
          error: match.rule.error ?? null,
        });
        return this.execRules.answer(match.rule);
      }
      // Unlike `unmatched`, the commands mode is honored here: its purpose is to forbid synthesis.
      if (this.execRules.commands === 'fixture') {
        const error = this.execRules.unmatched(request, invocation);
        this.commands.push({
          ...entry,
          outputSource: 'fixture',
          fixtureIndex: null,
          error: error.message,
        });
        return Promise.reject(error);
      }
      this.commands.push({
        ...entry,
        outputSource: 'synthesized',
        fixtureIndex: null,
        error: null,
      });
      this.warnings.add(
        'Commands are synthesized without spawning. Empty plain stdout and synthesized JSON can select a different branch from real execution.',
      );
      return Promise.resolve({
        code: 0,
        signal: null,
        stdout:
          request.schema === null
            ? ''
            : JSON.stringify(synthesizeOutput(request.schema, invocation.stepId, 'exec')),
        stderr: '',
        truncated: false,
        durationMs: 0,
      });
    },
  };
  /**
   * Wrap the real runner the CLI gives a dry run: a command declared `live: true` is listed in
   * `commands` and then run. Everything else that reaches it, such as read-only worktree Git, passes
   * through unrecorded.
   */
  public recordLive(real: ProcessRunner): ProcessRunner {
    return {
      run: (request, invocation) => {
        if (request.live === true)
          this.commands.push({
            ...commandEntry(request, invocation),
            outputSource: 'live',
            fixtureIndex: null,
            error: null,
          });
        return real.run(request, invocation);
      },
    };
  }
  private readonly merges: RehearsalMerge[] = [];
  /** Synthesized isolation by `stepId` and attempt, recorded before the call is invoked. */
  private readonly isolations = new Map<string, NonNullable<RehearsalCall['worktree']>>();
  private checkoutPreparation: RehearsalReport['checkoutPreparation'] = null;
  private readonly replays: string[] = [];
  /** Whether the workflow body ran: `run.started` is emitted only just before it does. */
  private bodyStarted = false;
  private readonly stubbedSteps = new Set<string>();
  private readonly skippedSleeps = new Set<string>();
  /** Steps whose schema carries an authored refinement, in first-seen order. */
  private readonly refinedSteps = new Set<string>();
  private readonly warnings = new Set<string>([
    'Local callbacks, file effects, poll observers, and workflow top-level code run for real. Temporary checkpoints do not roll back filesystem or external effects; use --stub-steps, or steps entries in the fixture file, for selected local effects and poll observers (a stubbed poll completes with a synthesized or given value). Commands are synthesized, also those that callbacks and observers issue through context.exec, except a command declared live: true, which runs for real.',
    'The nominal Claude ceiling covers only attempted calls on the rehearsed path. One-item synthesized arrays can understate fan-out; Codex calls are counted, not priced. CLI budget limits can overshoot on a final turn.',
  ]);
  public constructor(
    selection: HarnessSelection,
    private readonly stubPatterns: readonly string[] = [],
  ) {
    // Named files first, then the global file: the combined order is first-match order.
    const named = Object.entries(selection.named ?? {});
    super({
      version: 1,
      calls: [
        ...named.flatMap(([harness, fixtures]) =>
          fixtures.calls.map((call) => ({ ...call, harness })),
        ),
        ...(selection.fixtures?.calls ?? []),
      ],
      unmatched: 'synthesize',
      // Named files cannot carry decisions or steps; they are keyed by step, not by harness.
      ...(selection.fixtures?.decisions === undefined
        ? {}
        : { decisions: selection.fixtures.decisions }),
      ...(selection.fixtures?.steps === undefined ? {} : { steps: selection.fixtures.steps }),
    });
    this.callSources = [
      ...named.flatMap(([harness, fixtures]) =>
        fixtures.calls.map((_, index) => ({ harness: harness, index })),
      ),
      ...(selection.fixtures?.calls ?? []).map((_, index) => ({
        harness: null as string | null,
        index,
      })),
    ];
    this.cli = new CliHarness(selection.config);
    // Named fixture files cannot carry exec rules; commands come only from the global file.
    this.execRules = new FixtureExecRules(selection.fixtures?.exec, selection.fixtures?.commands);
    for (const match of stubPatterns) policyOverrideSchema.parse({ match });
  }
  public policyDefaults(harness: HarnessRequest['harness']): ExecutionPolicy {
    return harness === 'claude' || harness === 'codex' ? this.cli.policyDefaults(harness) : {};
  }
  public override async invoke(
    request: HarnessRequest,
    invocation: HarnessInvocation,
  ): Promise<HarnessResponse> {
    invocation.signal.throwIfAborted();
    const match = this.match(request);
    const call: RehearsalCall = {
      stepId: request.call.stepId,
      harness: request.harness,
      attempt: request.call.attempt,
      cwd: request.cwd,
      prompt: request.options.prompt,
      schema: request.outputSchema,
      outputSource: match ? 'fixture' : 'synthesized',
      fixtureIndex: match?.index ?? null,
      wouldPay: false,
      plan: null,
      limits: null,
      error: null,
      worktree:
        this.isolations.get(JSON.stringify([request.call.stepId, request.call.attempt])) ?? null,
    };
    this.calls.push(call);
    try {
      if (request.harness !== 'claude' && request.harness !== 'codex') {
        call.wouldPay = true;
        call.limits = invocation.policy ?? {};
        this.warnings.add(`Harness ${request.harness} is synthesized without a native argv plan.`);
        return await super.invoke(request, invocation);
      }
      const planned = this.cli.plan(request, invocation);
      call.plan = {
        ...planned,
        artifacts: planned.artifacts.map((artifact) => ({
          name: artifact.name,
          placeholder: artifact.placeholder,
          argument: artifact.argument,
        })),
      };
      call.wouldPay = true;
      call.limits = {
        ...this.cli.policyDefaults(request.harness),
        timeoutMs: call.plan.timeoutMs,
        ...(call.plan.idleTimeoutMs === null ? {} : { idleTimeoutMs: call.plan.idleTimeoutMs }),
        ...(request.harness === 'claude'
          ? {
              maxTurns: (request.options as ClaudeOptions).maxTurns ?? 10,
              maxBudgetUsd: (request.options as ClaudeOptions).maxBudgetUsd ?? 0.5,
            }
          : {}),
      };
      return await super.invoke(request, invocation);
    } catch (error) {
      call.error = error instanceof Error ? error.message : String(error);
      throw error;
    }
  }
  /** Answer a decision attempt from the global file or by synthesis, and record it. @internal */
  public override decide(request: DecisionFixtureRequest): DecisionFixtureResponse {
    const matched = this.matchDecision(request.stepId) !== undefined;
    if (!matched)
      this.warnings.add(
        'Decisions without a fixture entry are synthesized: every choice and score answer is one-hot on its first option or level and noul answers are 0, so a branch on the answers can differ from a real run.',
      );
    const entry = {
      stepId: request.stepId,
      attempt: request.attempt,
      provider: request.provider,
      model: request.model,
      outputSource: matched ? ('fixture' as const) : ('synthesized' as const),
    };
    try {
      const response = super.decide(request);
      this.decisions.push({ ...entry, error: 'error' in response ? response.error : null });
      return response;
    } catch (error) {
      this.decisions.push({
        ...entry,
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }
  public readonly hooks: NonNullable<RunOptions['rehearsal']> = {
    localStep: (id, schema) => {
      const entry = this.matchStep(id);
      if (!entry && !this.stubPatterns.some((pattern) => matchesStepGlob(pattern, id)))
        return undefined;
      this.stubbedSteps.add(id);
      return entry ?? { output: synthesizeOutput(schema, id, 'steps') };
    },
    onSchema: (id, schema) => {
      if (hasRefinement(schema)) this.refinedSteps.add(id);
    },
    onWorktree: (event) => {
      this.warnings.add(
        'Worktree effects are synthesized: checkouts, ctx.worktree handles included, are placeholder directories that are never created, their trees never change, no ignored files are copied, neither the hook worktree.created nor worktrees.setup runs, and merges of unchanged changes integrate nothing. Merges of captured commits are computed in a temporary object store that is discarded after the rehearsal, so their commit exists only during the preview. A merge that already recorded its preparation is previewed from that record. A branch on a captured change can differ from a real run.',
      );
      if (event.baseSource === 'placeholder')
        this.warnings.add(
          `Step ${event.stepId}: the workflow cwd is not in a Git working tree, so a placeholder commit stands in for the base; a real run fails with a configuration error.`,
        );
      if (event.kind === 'isolation') {
        this.checkoutPreparation ??= event.preparation ?? null;
        this.isolations.set(JSON.stringify([event.stepId, event.attempt]), {
          synthesized: true,
          base: event.base,
          baseSource: event.baseSource,
        });
      } else
        this.merges.push({
          stepId: event.stepId,
          synthesized: true,
          commit: event.commit,
          inputs: event.inputs,
          target: event.target,
          baseSource: event.baseSource,
          merged: event.merged,
          conflicts: event.conflicts,
        });
    },
    onPollLimit: ({ waitId, checks }) => {
      this.warnings.add(
        `Wait ${waitId}: its poll was still nonterminal after ${String(checks)} rehearsed checks, the dry-run limit, so the rehearsal stopped there. Answer later checks with exec fixture rules (call), stub the wait with --stub-steps, or start a real run.`,
      );
    },
  };
  /** Take in one runtime event; the executor passes every event of the rehearsed run. */
  public observe(event: WorkflowEvent): void {
    if (event.type === 'run.started') this.bodyStarted = true;
    if (event.type === 'step.replayed' || event.type === 'step.reused')
      this.replays.push(event.stepId);
    if (event.type === 'step.completed') this.skippedSleeps.add(event.stepId);
  }
  /** One grouped line for every authored refinement; a large fan-out lists only the first ids. */
  private refinementWarnings(): string[] {
    if (this.refinedSteps.size === 0) return [];
    const ids = [...this.refinedSteps];
    return [
      `${ids.length === 1 ? 'Step' : 'Steps'} ${nameList(ids)}: custom Zod refinements cannot be expressed in JSON Schema; fixture/synthesized values still undergo the original validation.`,
    ];
  }

  /**
   * The report for the rehearsed `record`, or null when there is none. `outcome` is `failed` when
   * the rehearsal threw: a refused resume then still has the source run's record, although nothing
   * was rehearsed.
   */
  public report(
    record: RunRecord | null,
    outcome: 'returned' | 'failed' = 'returned',
  ): RehearsalReport {
    for (const call of this.calls) {
      const policy = record?.steps[call.stepId]?.attemptHistory?.find(
        (attempt) => attempt.attempt === call.attempt,
      );
      if (policy) {
        call.limits = policy.policy;
        const defaults = Object.entries(policy.sources)
          .filter(
            ([key, source]) =>
              ['timeoutMs', 'idleTimeoutMs', 'maxTurns', 'maxBudgetUsd'].includes(key) &&
              (source === 'harness' || source.startsWith('profile:')),
          )
          .map(([key]) => key);
        if (defaults.length)
          this.warnings.add(
            `Step ${call.stepId}: default/role limits remain in use for ${defaults.join(', ')}.`,
          );
        // Such as an empty review range, at which a real run would stop.
        const { warnings } = policy.diagnostics ?? {};
        if (Array.isArray(warnings))
          for (const warning of warnings)
            if (typeof warning === 'string') this.warnings.add(`Step ${call.stepId}: ${warning}`);
      }
    }
    if (record?.status === 'suspended')
      this.warnings.add(
        Object.values(record.steps).some((step) => step.status === 'waiting' && step.question)
          ? 'Rehearsal stopped at an unanswered question. Temporary state is removed; answer/resume commands are unavailable. Start a real run to request and persist the decision.'
          : 'Rehearsal stopped at an unresolved external wait. Temporary state is removed; start a real run to keep polling or resume later.',
      );
    const unapproved = unapprovedCommand(record?.configuration ?? []);
    if (this.checkoutPreparation !== null && unapproved !== undefined)
      this.warnings.add(
        `The real run will stop at its first new checkout, until a person approves this command: ${unapproved.text} (worktree.created).`,
      );
    const staleExecFixtures = this.execRules.stale();
    const staleDecisionFixtures = this.staleDecisions();
    const staleStepFixtures = this.staleSteps();
    const staleCalls = new Set(this.staleCalls().map(({ index }) => index));
    const staleCallFixtures = this.callSources.filter((_, index) => staleCalls.has(index));
    for (const warning of [
      ...staleExecWarning(staleExecFixtures.join(', ')),
      ...staleDecisionWarning(staleDecisionFixtures.join(', '), ' or stubbed as a step'),
      ...staleStepWarning(staleStepFixtures.join(', ')),
      ...staleCallWarning(staleCallFixtures.map(callRuleName).join(', ')),
    ])
      this.warnings.add(warning);
    // A resume of a completed run returns its output without running the body or emitting an event,
    // so all its saved effects replay as a unit.
    const replayed =
      outcome === 'returned' && !this.bodyStarted && record?.status === 'completed'
        ? Object.entries(record.steps)
            .filter(([, step]) => step.status === 'completed' || step.status === 'settled-failed')
            .sort((a, b) => (a[1].seq ?? 0) - (b[1].seq ?? 0))
            .map(([stepId, step]) => ({ stepId, kind: step.kind }))
        : this.replays.map((stepId) => ({
            stepId,
            kind: record?.steps[stepId]?.kind ?? 'unknown',
          }));
    return structuredClone({
      kind: 'workflow.rehearsal',
      summary:
        record === null || (outcome === 'failed' && !this.bodyStarted)
          ? null
          : // The rehearsal owned its temporary run and has released it.
            summarizeRun(resultRecord(record), {
              locked: false,
              owner: null,
              processes: [],
              locks: [],
            }),
      calls: this.calls,
      commands: this.commands,
      decisions: this.decisions,
      checkoutPreparation: this.checkoutPreparation,
      merges: this.merges,
      replays: replayed,
      harnessCounts: Object.fromEntries(
        [...new Set(this.calls.map((call) => call.harness))].map((name) => [
          name,
          this.calls.filter((call) => call.harness === name).length,
        ]),
      ),
      providerCounts: {
        claude: this.calls.filter((call) => call.harness === 'claude').length,
        codex: this.calls.filter((call) => call.harness === 'codex').length,
      },
      nominalClaudeCeilingUsd: this.calls.reduce(
        (sum, call) =>
          sum + (call.harness === 'claude' && call.wouldPay ? (call.limits?.maxBudgetUsd ?? 0) : 0),
        0,
      ),
      stubbedSteps: [...this.stubbedSteps],
      staleExecFixtures,
      staleCallFixtures,
      staleDecisionFixtures,
      staleStepFixtures,
      skippedSleeps: [...this.skippedSleeps].filter((id) => {
        const step = record?.steps[id];
        return (
          step?.kind === 'sleep' ||
          (step?.kind === 'wait' && !step.question && !step.wait?.request.poll)
        );
      }),
      warnings: [...this.warnings, ...this.refinementWarnings()],
    });
  }
}

/** The report fields every command entry shares. */
function commandEntry(
  request: ProcessRunRequest,
  invocation: HarnessInvocation,
): Pick<RehearsalCommand, 'stepId' | 'parentStepId' | 'command' | 'cwd' | 'structured'> {
  return {
    stepId: invocation.stepId,
    parentStepId: request.nested === true ? invocation.stepId : null,
    command: request.command,
    cwd: request.cwd,
    structured: request.schema !== null,
  };
}

function hasRefinement(schema: z.ZodType): boolean {
  const seen = new Set<object>();
  function visit(value: unknown): boolean {
    if (value === null || typeof value !== 'object' || seen.has(value)) return false;
    // A built-in helper's integrity checks, which synthesized values satisfy, do not warn.
    if (Object.getOwnPropertyDescriptor(value, helperRefinementsKey)?.value === true) return false;
    seen.add(value);
    const node = value as Record<string, unknown>;
    if (node['check'] === 'custom') return true;
    if ('_zod' in node) return visit(node['_zod']);
    return Object.values(node).some(visit);
  }
  return visit(schema);
}

/**
 * The temporary state directory a dry run writes to. A resume starts from a copy of the source
 * run's record and of the pending answer deliveries of its waiting questions
 * ({@link disposableRunCopy}), never of source locks, rejected deliveries, cancel requests or child
 * process registries. Without `resume` the directory is empty. @internal
 */
export async function rehearsalState(
  runId: string,
  sourceStateDir: string,
  resume: boolean,
): Promise<{ readonly stateDir: string; readonly dispose: () => Promise<void> }> {
  const prefix = 'quiet-choir-rehearsal-';
  if (resume) {
    const source = await readRequiredRun({ runId, stateDir: sourceStateDir });
    // The copy would drop what this build does not know and rehearse a different run.
    refuseRecordSchemaDrift(source);
    return disposableRunCopy(source, resolveStateDir({ stateDir: sourceStateDir }), prefix);
  }
  const stateDir = await mkdtemp(join(tmpdir(), prefix));
  return { stateDir, dispose: () => rm(stateDir, { recursive: true, force: true }) };
}
