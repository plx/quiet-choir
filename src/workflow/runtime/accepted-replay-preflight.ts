/**
 * The accepted-replay preflight's parts (#215). `runWorkflow({ resume: true, acceptCodeChange:
 * true })` replays the changed body against a disposable copy of the run before it touches the
 * real record, so a changed completed or settled-failed step, or a body that would skip a completed
 * step, settled map or child frame (#216), or a settled map whose items, keys, version or cwd
 * changed after an item completed (#303), or a stop of strict replay when the resume asks for it
 * (#422), is refused without recording the acceptance, clearing the saved output or failing the run.
 * The CLI's `--accept-code-change`
 * relies on the same preflight and maps its refusal to `run.incompatible`.
 *
 * The probe needs no fixtures and no live integration: its harness, process runner and rehearsal
 * hooks synthesize every unfinished agent call, command, local step, file effect and poll observer
 * from its schema. The runtime recognizes each preflight's own hooks ({@link isPreflightProbe}) and
 * synthesizes every Git worktree effect with placeholders and no Git command (#217): `ctx.worktree`,
 * isolation on a fresh checkout or a handle, and any merge. A `--dry-run` synthesizes them too, but
 * it resolves real bases and previews merges.
 * The copy ({@link disposableRunCopy}, which a `--dry-run --resume` also uses) holds the pending
 * answer deliveries of the run's waiting questions too, so it consumes a delivered but unconsumed
 * answer as the real run would. Only a completed-step identity change
 * ({@link StepIdentityChangedError}) or a skipped completed step, settled map or child frame
 * ({@link ReplaySkippedError}) or a non-mapper settled-map change ({@link SettledMapChangedError};
 * a mapper-only change is accepted) or a strict-replay stop ({@link ReplayDivergenceError}) counts
 * as a finding: one that escapes the copy's body, or,
 * failing that, the first one its throw site recorded for the preflight
 * ({@link recordAcceptedReplayDivergence}), so a body that catches the refusal, or a settled
 * boundary that absorbs it, cannot fail the preflight open (#502). A CLI `--dry-run --resume
 * --accept-code-change` registers a recorder for its own rehearsal hooks
 * ({@link observeAcceptedReplay}) and chooses with the same rule, so it previews that refusal (#604).
 *
 * Completion, suspension, another refusal, a synthesis gap, a rehearsal limitation or any other
 * failure with nothing recorded finds nothing, so the real run proceeds and reproduces any genuine
 * problem itself; only an abort propagates. What can still stop the probe before a changed step: a
 * synthesized value that fails validation (such as a refinement), a question with no delivery, an
 * unresolved external wait, or a failure to copy the run. Synthesized values can also
 * steer the copy onto a different branch from a real run, so a finding is as good as the
 * rehearsal's path parity (ADR 0006). @internal
 */
import { constants } from 'node:fs';
import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import type { ProcessRunner } from './exec-model.js';
import { answerCandidates } from './inbox.js';
import type { Harness, HarnessResponse } from './model.js';
import { runDirectory } from './paths.js';
import type { RunRecord } from './record.js';
import {
  findAcceptedReplayDivergence,
  isMapperOnlyChange,
  ReplayDivergenceError,
  ReplaySkippedError,
  SettledMapChangedError,
  StepIdentityChangedError,
  type AcceptedReplayDivergence,
} from './run-errors.js';
import type { RunOptions } from './runner.js';
import { writeRun } from './store.js';
import { synthesizeOutput } from './synthesize.js';

/**
 * Options the real run passes on to its preflight are everything except these. Each could reach the
 * real record or a live integration (a bound store, named or declared adapters and their
 * configuration, a decision fixture answerer, process supervision and orphan recovery, blocking waits, event observers, a shared
 * agent limiter, launch metadata, Git checkout policy and what prepares checkouts) or is replaced
 * by the probe's own. A drain is for the real run, which starts nothing after it: the probe is over
 * within moments.
 */
const liveOnly = [
  'stateDir',
  'store',
  'harness',
  'adapters',
  'harnessConfigurations',
  'decisionFixture',
  'harnessConfigDigest',
  'allowHarnessConfigChange',
  'allowHarnessChange',
  'rehearsal',
  'processRunner',
  'execRunner',
  'processSupervisor',
  'killOrphans',
  'waitMode',
  'forkFrom',
  'onEvent',
  'commandLauncher',
  'agentLimit',
  'launch',
  'worktrees',
  'hooks',
  'configuration',
  'drainSignal',
] as const satisfies readonly (keyof RunOptions)[];

/** The real run's options that an accepted-replay preflight shares. @internal */
export type PreflightRunOptions = Omit<RunOptions, (typeof liveOnly)[number]>;

/** Drop every live-only option, keeping identity, input, policy, budget, clock and signal. @internal */
export function preflightRunOptions(options: RunOptions): PreflightRunOptions {
  const excluded = new Set<string>(liveOnly);
  return Object.fromEntries(
    Object.entries(options).filter(([key]) => !excluded.has(key)),
  ) as PreflightRunOptions;
}

/** A synthesized response for one agent call, like the fixture harness's synthesize branch. */
function synthesizedResponse(
  harness: string,
  stepId: string,
  outputSchema: Parameters<typeof synthesizeOutput>[0] | null,
): HarnessResponse {
  return {
    text:
      outputSchema === null
        ? `[dry-run ${harness} ${stepId}]`
        : JSON.stringify(synthesizeOutput(outputSchema, stepId)),
    sessionId: null,
    usage: { inputTokens: null, outputTokens: null, costUsd: null },
  };
}

/**
 * The preflight's catch-all harness. It is a dry-run kind, so the runtime accepts the probe's
 * rehearsal hooks, and it reports no policy defaults: limits are policy, not identity.
 */
const probeHarness: Harness = {
  kind: 'dry-run',
  invoke: async (request, invocation) => {
    invocation.signal.throwIfAborted();
    const response = synthesizedResponse(
      request.harness,
      request.call.stepId,
      request.outputSchema,
    );
    await invocation.report?.submit(JSON.parse(response.text));
    return response;
  },
};

/**
 * Answers every command without spawning: exit 0 with empty plain stdout, or a synthesized value
 * for a structured command. Worktree Git never reaches it: the runtime synthesizes every worktree
 * effect under the probe without a process runner.
 */
const probeProcessRunner: ProcessRunner = {
  run: (request, invocation) =>
    new Promise((resolve) => {
      invocation.signal.throwIfAborted();
      resolve({
        code: 0,
        signal: null,
        stdout:
          request.schema === null
            ? ''
            : JSON.stringify(synthesizeOutput(request.schema, invocation.stepId)),
        stderr: '',
        truncated: false,
        durationMs: 0,
      });
    }),
};

type RehearsalHooks = NonNullable<RunOptions['rehearsal']>;

/**
 * The first divergence recorded under each observed set of rehearsal hooks: a preflight's own, or
 * those of a CLI accepted-resume preview. Keyed by the hooks object, so two of them in one process
 * never see each other's records, and an entry goes away with its hooks. The outer run, its nested
 * probe run, `map.ts` and `children.ts` share this module instance, unlike a CLI workflow's own
 * import of the error classes.
 */
const recorders = new WeakMap<RehearsalHooks, { first?: AcceptedReplayDivergence }>();

/** The hooks that belong to a preflight, a subset of the observed ones. */
const probes = new WeakSet<RehearsalHooks>();

/**
 * Whether `hooks` are a preflight's own rehearsal hooks, so the runner may synthesize every Git
 * worktree effect (#217). Detected by identity: no public option can ask for it. @internal
 */
export function isPreflightProbe(hooks: RunOptions['rehearsal']): boolean {
  return hooks !== undefined && probes.has(hooks);
}

/**
 * Record the first divergence thrown while a run uses `hooks`, and return a reader for it. It
 * changes nothing else about the run: a preview's worktree effects stay as `--dry-run` rehearses
 * them. @internal
 */
export function observeAcceptedReplay(
  hooks: RehearsalHooks,
): () => AcceptedReplayDivergence | undefined {
  const state: { first?: AcceptedReplayDivergence } = {};
  recorders.set(hooks, state);
  return () => state.first;
}

/**
 * Record `error` for the preflight or preview that observes `hooks`, at the site that throws it, so
 * it is still found when the body catches it or a settled boundary absorbs it (#502, #604). A no-op
 * for a run nobody observes; a mapper-only settled-map change, which the accepted resume admits, is
 * ignored, and only the first divergence is kept. @internal
 */
export function recordAcceptedReplayDivergence(
  hooks: RunOptions['rehearsal'],
  error: AcceptedReplayDivergence,
): void {
  const state = hooks === undefined ? undefined : recorders.get(hooks);
  if (!state || state.first) return;
  if (error instanceof SettledMapChangedError && isMapperOnlyChange(error)) return;
  state.first = error;
}

/**
 * The divergence an accepted replay is refused for: the one that `escaped` the body, so an uncaught
 * case reports what it always did, or else the first `recorded` one, which the body caught or a
 * settled boundary absorbed, whether the replay then completed, suspended or failed for another
 * reason. A skip is raised only after the body returned, so a divergence recorded before it was
 * caught on the way, and is the one the uncaught body would report, such as a refused settled map
 * whose unclaimed leaves the skip then names. A strict-replay stop before the fallback's live step
 * names the same leaves, so it gives way in the same manner. @internal
 */
export function acceptedReplayDivergence(
  escaped: unknown,
  recorded: AcceptedReplayDivergence | undefined,
): AcceptedReplayDivergence | undefined {
  const found = findAcceptedReplayDivergence(escaped);
  return found instanceof ReplaySkippedError || found instanceof ReplayDivergenceError
    ? (recorded ?? found)
    : (found ?? recorded);
}

/**
 * A fresh probe for one preflight: the options that point its nested run at the disposable copy in
 * `stateDir` (the probe harness, its own rehearsal hooks and process runner, a suspending wait,
 * and an accepted resume), and `divergence`, which reads the first divergence its throw sites
 * recorded. @internal
 */
export function preflightProbe(stateDir: string): {
  readonly options: Required<
    Pick<
      RunOptions,
      | 'stateDir'
      | 'harness'
      | 'rehearsal'
      | 'processRunner'
      | 'execRunner'
      | 'allowHarnessChange'
      | 'waitMode'
      | 'resume'
      | 'acceptCodeChange'
    >
  >;
  readonly divergence: () => AcceptedReplayDivergence | undefined;
} {
  // Stub every unfinished local step, file effect and poll observer, as `--stub-steps '**'` does.
  const hooks: RehearsalHooks = {
    localStep: (stepId, schema) => ({ output: synthesizeOutput(schema, stepId) }),
    onWorktree: () => undefined,
  };
  probes.add(hooks);
  return {
    options: {
      stateDir,
      harness: probeHarness,
      rehearsal: hooks,
      processRunner: probeProcessRunner,
      execRunner: probeProcessRunner,
      // The copy's adapter kind is the probe's; the real run keeps its own harness checks.
      allowHarnessChange: true,
      // A blocking wait would never end: rehearsal skips timers and nobody answers the copy.
      waitMode: 'suspend',
      resume: true,
      acceptCodeChange: true,
    },
    divergence: observeAcceptedReplay(hooks),
  };
}

/**
 * Copy each waiting question's pending delivery from `sourceStateDir` to the same relative path
 * under `stateDir`: the first existing answer candidate, which is the one the real run's question
 * reads first. A copy, never a rename or link, so the copy's consumption or rejection leaves the
 * source delivery for the real run. Rejected deliveries and cancel requests are not copied.
 */
async function copyPendingDeliveries(
  record: RunRecord,
  sourceStateDir: string,
  stateDir: string,
): Promise<void> {
  const source = resolve(sourceStateDir);
  for (const [stepId, step] of Object.entries(record.steps)) {
    if (step.status !== 'waiting' || !step.question) continue;
    for (const candidate of answerCandidates(source, record.id, stepId)) {
      const target = join(stateDir, relative(source, candidate));
      try {
        await mkdir(dirname(target), { recursive: true, mode: 0o700 });
        await copyFile(candidate, target, constants.COPYFILE_EXCL);
        break;
      } catch (error) {
        // A missing candidate, or a delivery withdrawn or consumed mid-copy: try the next one.
        if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
      }
    }
  }
}

/**
 * Write `record` (the one the real run read under its lock, so a custom store works too) into a
 * fresh temporary state directory, with the pending answer deliveries of its waiting questions
 * from `sourceStateDir` (the real run's resolved state directory, which its questions read).
 * The preflight and a `--dry-run --resume` rehearsal both replay in such a copy; `prefix` names the
 * temporary directory after its user. `dispose` removes the directory. @internal
 */
export async function disposableRunCopy(
  record: RunRecord,
  sourceStateDir: string,
  prefix = 'quiet-choir-preflight-',
): Promise<{ readonly stateDir: string; readonly dispose: () => Promise<void> }> {
  const stateDir = await mkdtemp(join(tmpdir(), prefix));
  const dispose = async (): Promise<void> => {
    await rm(stateDir, { recursive: true, force: true });
  };
  try {
    await mkdir(runDirectory(stateDir, record.id), { recursive: true, mode: 0o700 });
    // A clone, so the copy's journal writer never touches the real run's in-memory record.
    await writeRun(stateDir, structuredClone(record));
    await copyPendingDeliveries(record, sourceStateDir, stateDir);
    return { stateDir, dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
}

const refusals = new WeakSet<Error>();

/**
 * The rejection for an accepted resume whose preflight met a changed completed or settled-failed
 * step, a non-mapper settled-map change, skipped recorded work, or a strict-replay stop: an error of
 * the same class and fields, the probe's error as its cause, and a message saying the run was left
 * unchanged. The message also names the fork that replaces the resume, as a changed step's message
 * already does, and for a strict-replay stop the resume without strict replay. @internal
 */
export function acceptedReplayRefusal(
  change: AcceptedReplayDivergence,
  runId: string,
): AcceptedReplayDivergence {
  const refused = `${change.message} The accepted replay was refused before run ${runId} was changed.`;
  const forkFlags = (id: string | undefined): string =>
    `--fork-from RUN --reuse matching --invalidate ${id ?? '<STEP_ID>'}`;
  const error =
    change instanceof ReplaySkippedError
      ? new ReplaySkippedError(
          `${refused} Fork a new run with ${forkFlags(change.skipped[0])}.`,
          { kind: change.kind, skipped: change.skipped, healed: change.healed },
          { cause: change },
        )
      : change instanceof SettledMapChangedError
        ? new SettledMapChangedError(
            `${refused} Fork a new run with ${forkFlags(change.mapId)}.`,
            { mapId: change.mapId, components: change.components, legacy: change.legacy },
            { cause: change },
          )
        : change instanceof ReplayDivergenceError
          ? new ReplayDivergenceError(
              `${refused} It assumes that every unfinished step succeeds at once. Resume without strict replay to continue with a warning, or fork a new run with ${change.reason === 'healed' ? forkFlags(change.steps[0]) : '--fork-from RUN --reuse matching'}.`,
              {
                reason: change.reason,
                stepId: change.stepId,
                steps: change.steps,
                maps: change.maps,
              },
              { cause: change },
            )
          : new StepIdentityChangedError(
              refused,
              { stepId: change.stepId, components: change.components, status: change.status },
              { cause: change },
            );
  refusals.add(error);
  return error;
}

/**
 * Whether `error` is the runner's own preflight refusal, thrown before the run was changed. An
 * {@link AcceptedReplayDivergence} reached any other way, such as the cause of a saved failure after
 * the preflight failed open, is not. @internal
 */
export function isAcceptedReplayRefusal(error: unknown): error is AcceptedReplayDivergence {
  return error instanceof Error && refusals.has(error);
}
