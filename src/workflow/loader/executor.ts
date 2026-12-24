import type { WorkflowDeclaration } from '../runtime/child-model.js';
import {
  importPackage,
  importWorkflow,
  PackageSelectionError,
  WorkflowDefinitionError,
} from './import.js';
import { analyzePackagePath, PACKAGE_MANIFEST } from '../package/plan.js';
import type { WorkflowPackage } from '../package/model.js';
import { promptSetDescriptor } from '../prompts/prompt.js';
import { cleanWorktrees } from '../runtime/worktree-clean.js';
import { removeRun } from '../runtime/run-removal.js';
import { pruneRuns } from './prune.js';
import { defaultPruneStatuses } from './prune-selection.js';
import type {
  CancelWorkflowPlan,
  CleanWorkflowPlan,
  RemoveWorkflowPlan,
  PruneWorkflowPlan,
  ListDefinitionsPlan,
  ExecuteNamedWorkflowPlan,
  UnlockWorkflowPlan,
  UnlockWorktreeAdminPlan,
  PackageSelection,
} from './model.js';
import { NodeProcessRunner } from '../../processes/runner.js';
import type { ProcessRunner } from '../runtime/exec-model.js';
import { lstat, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { WorkflowNotifications } from './notifications.js';
import { eventMessage } from './event-line.js';
import { WorkflowEventLog, type EventLogTarget } from './events.js';
import { recordEventLines, type EventFollowCursor } from './event-follow.js';
import { fixturesFromRun, incompleteExportWarning } from './fixtures.js';
import { decodeStepTranscript } from './transcript.js';
import {
  harnessConfigDigest,
  inheritHarnessSelection,
  launchPolicyOf,
  namedFixtureHarnesses,
  selectedAdapters,
} from './harness-selection.js';
import { checkWorktreeKeep, checkWorktreeRoot } from '../runtime/worktree-policy.js';
import { checkFilesFlag, checkHooks } from '../runtime/hooks-model.js';
import {
  fixtureNotices,
  flagLayer,
  projectChange,
  projectNotices,
} from './configuration-notices.js';
import { approvalCheck, approvalState, type ApprovalState } from './approvals.js';
import {
  locateProjectFile,
  ProjectFileError,
  projectLayer,
  runProjectFile,
  type ProjectFile,
} from './project-file.js';
import { effectiveConfiguration, printable } from '../runtime/configuration-layers.js';
import {
  closestClaudeTool,
  unrecognizedClaudeTools,
} from '../../harnesses/builtins/claude-tools.js';
import { FixtureHarness } from '../../harnesses/fixture.js';
import { FixtureProcessRunner } from '../../harnesses/fixture-exec.js';
import { RehearsalHarness, rehearsalState } from './rehearsal.js';
import { nameList } from './name-list.js';
import { staleFixtureWarnings } from './stale-fixtures.js';
import { divergenceRefusal } from './code-change-preflight.js';
import {
  acceptedReplayDivergence,
  isAcceptedReplayRefusal,
  observeAcceptedReplay,
} from '../runtime/accepted-replay-preflight.js';
import { jsonValue } from '../runtime/json.js';
import {
  inspectRun,
  listRuns,
  WatchBoundError,
  watchRun,
  type RunInspection,
} from './inspection.js';
import { workflowFailure } from './failure.js';
import { cancellableRunSignal, type CancellableRunSignal } from './cancel-signal.js';
import { cancelRun } from './cancel.js';
import { budgetStopDetails, failureKind, rootCauseErrorKind } from './failure-kind.js';
import { failureNextCommands } from './next-commands.js';
import type { CommandLauncher } from '../runtime/commands.js';
import type { WorkflowLaunchOptions } from '../runtime/question-model.js';
import { missingRunError, readRequiredRun } from '../runtime/read-required-run.js';
import { unlockRun } from '../runtime/lock.js';
import {
  inspectWorktreeAdminLock,
  resolveCommonGitDir,
  unlockWorktreeAdminLock,
  type WorktreeAdminLockView,
} from '../runtime/worktree-admin-lock.js';
import {
  isValidRunId,
  runIdMessage,
  RunRefusedError,
  WorkflowInputError,
  WorkflowRunError,
  WorktreeAdminLockRefusedError,
  type CliErrorCode,
} from '../runtime/run-errors.js';
import { defaultAgentLimits, validateAgentLimits } from '../runtime/agent-limiter.js';
import type { ProcessSupervisor } from '../../processes/supervisor.js';
import { describeWorkflow } from '../runtime/definition.js';
import type { WorkflowDescription } from '../runtime/child-model.js';
import { listDefinitions, selectDefinition } from './registry.js';
import { analyzeTypecheckEntrypoint } from '../typecheck/plan.js';

import type { ExecutionLogger, Executor, LogLevel } from '../../application/execution.js';
import type { Harness, WorkflowDefinition } from '../runtime/model.js';
import { runWorkflow } from '../runtime/runner.js';
import { legacyRunPath, resolveStateDir, runDirectory } from '../runtime/paths.js';
import { CheckpointError, errorCode } from '../runtime/checkpoint.js';
import { readRun, refuseRecordSchemaDrift, type RunRecord } from '../runtime/store.js';
import type { RunStore } from '../runtime/run-store.js';
import type { WorkflowClock } from '../runtime/wait-model.js';
import { TypeScriptExecutor } from '../typecheck/typescript-executor.js';
import { TypecheckProgramCache } from '../typecheck/program-cache.js';
import { formatDurabilityDiagnostic, type TypecheckPlan } from '../typecheck/model.js';
import {
  fingerprintSources,
  withPackageSources,
  withPromptSources,
  workflowLaunch,
} from './source.js';
import type { SourceFingerprint } from '../runtime/replay-model.js';
import { hashPackageFiles, packageFiles, packageSizeWarning } from '../package/files.js';
import { packageListing, packageManifestSection } from '../package/manifest.js';
import { checkPromptSets, declaredPromptSets, type PromptChecks } from '../prompts/check.js';
import { formatRateLimitWindows, readRateLimit } from '../runtime/rate-limit.js';
import type { WorkflowEvent } from '../runtime/runner.js';
import type { DecisionFixtureRequest } from '../runtime/decisions.js';
import {
  AnswerError,
  listPendingRuns,
  listPendingRunsById,
  writeAnswer,
} from '../runtime/inbox.js';
import { selectPendingRows } from './pending-listing.js';
import { canonicalCwd, compareResume, workflowSnapshot } from '../runtime/compatibility.js';
import { prepareInput, savedInputUnrestorable } from '../runtime/prepare-input.js';
import type {
  ExecuteWorkflowPlan,
  ExportFixturesPlan,
  CheckResumePlan,
  InspectWorkflowPlan,
  WatchWorkflowPlan,
  EventsWorkflowPlan,
  TranscriptWorkflowPlan,
  ListWorkflowsPlan,
  ValidateWorkflowPlan,
  WorkflowCommandResult,
  ValidatedWorkflow,
  ResumeWorkflowPlan,
  AnswerWorkflowPlan,
  PendingWorkflowsPlan,
} from './model.js';

/**
 * The progress-log line of a run event: its message, or the step, attempt, harness and agent
 * progress or wait fields. A finished agent attempt shows ` durationMs=<n>` after its outcome, and
 * one that recorded subscription rate-limit windows appends ` rate-limit: 5h window 22%, 7d 67%`;
 * every other line is unchanged. @internal
 */
export function formatAgentEventDetail(event: WorkflowEvent): string {
  const agentProgress =
    event.type === 'agent.started' ||
    event.type === 'agent.progress' ||
    event.type === 'agent.finished';
  const limit = event.type === 'agent.finished' ? readRateLimit(event.diagnostics) : undefined;
  const windows = limit === undefined ? null : formatRateLimitWindows(limit);
  return (
    event.message ??
    `${event.stepId ?? ''} (attempt ${String(event.attempt)})${event.harness === undefined ? '' : ` harness=${event.harness}`}${agentProgress ? ` ${event.progress?.summary ?? event.outcome ?? 'started'}${event.type === 'agent.finished' && typeof event.durationMs === 'number' ? ` durationMs=${String(event.durationMs)}` : ''}${event.sessionId ? ` session=${event.sessionId}` : ''}${windows === null ? '' : ` rate-limit: ${windows}`}` : event.waitedMs === undefined ? '' : ` waitedMs=${String(event.waitedMs)} inFlight=${JSON.stringify(event.inFlight)} queued=${String(event.queued)}`}`
  );
}

/**
 * The stderr log level and line for one `WorkflowEvent`: phases, logs and tolerated poll errors
 * (`wait.tolerated`, which names its wait and reads like its event line) are info, as are agent
 * progress events with `progress`; a replay divergence warns; everything else is debug. @internal
 */
export function eventLogEntry(
  event: WorkflowEvent,
  progress: boolean,
): { readonly level: LogLevel; readonly message: string } {
  const tolerated = event.type === 'wait.tolerated';
  const observational = event.type === 'phase' || event.type === 'log' || tolerated;
  const agentProgress =
    event.type === 'agent.started' ||
    event.type === 'agent.progress' ||
    event.type === 'agent.finished';
  const detail = tolerated
    ? `${event.stepId ?? ''} ${eventMessage(event) ?? ''}`
    : formatAgentEventDetail(event);
  return {
    level:
      observational || (progress && agentProgress)
        ? 'info'
        : event.type === 'replay.divergence'
          ? 'warn'
          : 'debug',
    message: `${event.at} ${event.runId} ${event.type} ${detail}${event.data == null || tolerated ? '' : ` ${JSON.stringify(event.data)}`}${event.replayed ? ' (replay)' : ''}`,
  };
}

/** Explicit live dependencies, kept outside serializable command plans. */
export interface WorkflowExecutorOptions {
  readonly logger: ExecutionLogger;
  readonly harness?: Harness;
  readonly processRunner?: ProcessRunner;
  readonly signal?: AbortSignal;
  /** `RunOptions.drainSignal` of a live execution, which tick aborts at its deadline. */
  readonly drainSignal?: AbortSignal;
  readonly processSupervisor?: ProcessSupervisor;
  readonly onInspection?: (value: RunInspection) => void;
  /** Live storage ownership injection, used by tick to claim before importing source. */
  readonly store?: RunStore;
  readonly clock?: WorkflowClock;
  /**
   * Program words that start every emitted command (`resumeCommand`, `answerCommand`, `next`).
   * The CLI detects them from its own invocation; omitted means `['quiet-choir']`.
   */
  readonly commandLauncher?: CommandLauncher | undefined;
  /**
   * The writer for a plan's `events: '-'`. The CLI passes its reserved stdout here, so the executor
   * never writes to `process.stdout` itself; a `-` plan without it is a usage error.
   */
  readonly eventsStdout?: Extract<EventLogTarget, { readonly write: unknown }>['write'];
  /** Receives each line of a `workflow.events` plan, without its newline, as soon as it is derived. */
  readonly onEventLine?: (line: string) => void;
  /**
   * Receives the decoded bytes of a `workflow.transcript` plan in order and is awaited, so it can
   * apply backpressure. The CLI writes them to its saved stdout; the executor never writes to
   * `process.stdout` itself. Without it the bytes are decoded and dropped.
   */
  readonly onTranscriptChunk?: (chunk: Uint8Array) => void | Promise<void>;
  /**
   * Deliver a signal to one process ID (never a group) for a `workflow.cancel` plan; defaults to
   * `process.kill`. Tests stub it.
   */
  readonly sendSignal?: (pid: number, signal: NodeJS.Signals) => void;
  /**
   * Internal: a program cache shared by every workflow type check this executor runs. A tick passes
   * one for the runs it resumes, and tests pass one per suite. Without it, the definitions that one
   * `workflow.list-defs` or `workflow.execute-name` plan validates share a cache of their own, and
   * every other check starts from scratch. @internal
   */
  readonly typecheckCache?: TypecheckProgramCache;
}

/** Every plain-data plan the workflow executor accepts. */
export type WorkflowExecutorPlan =
  | ExportFixturesPlan
  | ValidateWorkflowPlan
  | ExecuteWorkflowPlan
  | InspectWorkflowPlan
  | CheckResumePlan
  | WatchWorkflowPlan
  | EventsWorkflowPlan
  | TranscriptWorkflowPlan
  | ListWorkflowsPlan
  | ResumeWorkflowPlan
  | AnswerWorkflowPlan
  | PendingWorkflowsPlan
  | CleanWorkflowPlan
  | RemoveWorkflowPlan
  | PruneWorkflowPlan
  | UnlockWorkflowPlan
  | UnlockWorktreeAdminPlan
  | CancelWorkflowPlan
  | ListDefinitionsPlan
  | ExecuteNamedWorkflowPlan;

/** Each prompt warning of a description tree once, in tree order (ADR 0064 section 3). */
function promptWarnings(description: WorkflowDescription): string[] {
  const warnings = new Set<string>();
  const visit = (node: WorkflowDescription): void => {
    for (const set of node.prompts)
      for (const entry of set.entries) for (const warning of entry.warnings) warnings.add(warning);
    node.children.forEach(visit);
  };
  visit(description);
  return [...warnings];
}

/**
 * One warning per workflow and Claude tool name that no known tool has (#780). Claude Code drops
 * such a name without an error, so nothing later says that the role runs without the tool.
 */
function toolWarnings(description: WorkflowDescription): string[] {
  const warnings = new Set<string>();
  const visit = (node: WorkflowDescription): void => {
    const roles = new Map<string, string[]>();
    for (const [name, role] of Object.entries(node.capabilities.profiles))
      for (const tool of unrecognizedClaudeTools(role.claude.tools))
        roles.set(tool, [...(roles.get(tool) ?? []), name]);
    for (const [tool, names] of roles) {
      const closest = closestClaudeTool(tool);
      warnings.add(
        `Workflow ${node.name}: ${names.length === 1 ? 'role' : 'roles'} ${names.join(', ')} ${names.length === 1 ? 'lists' : 'list'} the tool ${tool}, which is not a Claude Code tool this build knows${closest === undefined ? '' : ` (did you mean ${closest}?)`}. Claude Code drops an unknown tool without an error, and an unknown name counts as exec access.`,
      );
    }
    node.children.forEach(visit);
  };
  visit(description);
  return [...warnings];
}

/**
 * The load-time checks of a package's own prompt sets (ADR 0064 section 3); an error fails
 * `load.definition`. A single module has none.
 */
function checkedPackagePrompts(pkg: WorkflowPackage | undefined): PromptChecks {
  const checks = checkPromptSets(
    (pkg?.prompts ?? []).flatMap((set) => promptSetDescriptor(set) ?? []),
  );
  if (pkg !== undefined && checks.errors.length > 0)
    throw new Error(
      `Package ${pkg.name} prompt templates failed their load-time checks:\n${checks.errors.map((error) => `- ${error}`).join('\n')}`,
    );
  return checks;
}

/**
 * The description of a declared package workflow at its resolved module. A workflow whose own
 * checks fail fails as `load.definition`, naming the package and the workflow.
 */
function describePackageWorkflow(
  pkg: WorkflowPackage,
  workflow: WorkflowDeclaration,
  modules: ReadonlyMap<string, string>,
): WorkflowDescription {
  const modulePath = modules.get(workflow.name);
  if (modulePath === undefined)
    throw new Error(`Unreachable: package ${pkg.name} resolved no module for ${workflow.name}.`);
  try {
    return describeWorkflow(workflow, modulePath);
  } catch (cause) {
    throw new WorkflowDefinitionError(
      new Error(
        `Package ${pkg.name} workflow ${workflow.name} (${modulePath}) failed validation: ${cause instanceof Error ? cause.message : String(cause)}`,
        { cause },
      ),
    );
  }
}

/** Type-check, import, and optionally run trusted workflow code behind a plain-data boundary. */
export class WorkflowExecutor implements Executor<WorkflowExecutorPlan, WorkflowCommandResult> {
  readonly #options: WorkflowExecutorOptions;

  public constructor(options: WorkflowExecutorOptions) {
    this.#options = options;
  }

  public async execute(plan: WorkflowExecutorPlan): Promise<WorkflowCommandResult> {
    const result = await this.#execute(plan);
    if (result.ok) return result;
    const { next: early, ...failure } = result;
    // An rm or prune dry run previews a removal, not a workflow: its refusals keep their follow-ups.
    const rehearsal =
      result.rehearsal !== undefined ||
      (plan.kind !== 'workflow.rm' &&
        plan.kind !== 'workflow.prune' &&
        'dryRun' in plan &&
        plan.dryRun);
    // A divergence refusal and a nested execution (resume, answer --resume, execution by name) may
    // already carry their entries. A rehearsal drops them: failureNextCommands gives it none.
    const next =
      early !== undefined && !rehearsal
        ? early
        : failureNextCommands({
            code: result.code,
            details: result.details,
            run: result.run,
            runId: result.runId,
            stateDir: result.stateDir,
            launcher: this.#options.commandLauncher,
            rehearsal,
          });
    // Absent means none; the CLI document always renders an array.
    return next.length ? { ...failure, next } : failure;
  }

  async #execute(plan: WorkflowExecutorPlan): Promise<WorkflowCommandResult> {
    let unregister: (() => void) | undefined;
    let rehearsal: RehearsalHarness | undefined;
    let notifications: WorkflowNotifications | undefined;
    let events: WorkflowEventLog | undefined;
    let previewState: Awaited<ReturnType<typeof rehearsalState>> | undefined;
    let harness = this.#options.harness;
    // Answers ctx.exec from fixture exec rules under a non-dry-run fixture harness.
    let execRunner: FixtureProcessRunner | undefined;
    // Answers ctx.decide in place of every provider transport under a fixture or dry-run harness.
    let decisionHarness: FixtureHarness | undefined;
    let stage: CliErrorCode = 'load.typecheck';
    // The package to load (ADR 0065 section 2); on a resume, its workflow defaults to the run's.
    let packageSelection: PackageSelection | undefined =
      'package' in plan ? plan.package : undefined;
    // A live execution's run signal: the caller's, wrapped so a matching `workflow cancel` request
    // turns its interruption into a cancellation (ADR 0039).
    let cancellable: CancellableRunSignal | undefined;
    let runSignal = this.#options.signal;
    const { drainSignal } = this.#options;
    // The first divergence a previewed accepted resume threw, even one its body caught (#604).
    let recordedDivergence: ReturnType<typeof observeAcceptedReplay> | undefined;
    // Whether the commands of a refused accepted resume must carry --input (ADR 0017).
    let inputRequired = false;
    // The launch the resumed run recorded, before this execution could replace it.
    let recordedLaunch: RunRecord['launch'];
    /**
     * Stop before the runtime on an abort. A honoured cancel request continues instead: the runtime
     * then saves `cancelled` before the workflow body starts, which covers tick's claim window.
     */
    const stopIfAborted = (): void => {
      if (cancellable?.cancelled) return;
      runSignal?.throwIfAborted();
      drainSignal?.throwIfAborted();
    };
    const context =
      'runId' in plan
        ? { runId: plan.runId, stateDir: resolveStateDir({ stateDir: plan.stateDir }) }
        : {
            runId: null,
            stateDir: 'stateDir' in plan ? resolveStateDir({ stateDir: plan.stateDir }) : null,
          };
    try {
      if ('runId' in plan && !isValidRunId(plan.runId))
        return workflowFailure('usage.run_id', runIdMessage, context);
      if (plan.kind === 'workflow.list-defs' || plan.kind === 'workflow.execute-name') {
        stage = 'load.definition';
        const registry = await this.#definitions(plan);
        if (plan.kind === 'workflow.list-defs' || !registry.ok) return registry;
        if (registry.kind !== 'workflow.list-defs.result')
          throw new Error('Unexpected definition registry result.');
        const selected = selectDefinition(registry.definitions, plan.name);
        if (selected.package !== undefined) {
          // A package workflow runs through its manifest, selected by its own name, and the
          // registry name check below still guards it (ADR 0065 section 3).
          const analyzed = analyzePackagePath(selected.package.root, plan.cwd);
          if (!analyzed.ok) throw new Error(analyzed.error.message);
          return await this.execute({
            ...plan,
            kind: 'workflow.execute',
            registryName: selected.workflow.name,
            registryPackage: selected.package.name,
            typecheck: analyzed.typecheck,
            package: { ...analyzed.package, workflow: selected.workflow.name },
          });
        }
        const analyzed = analyzeTypecheckEntrypoint(selected.entrypoint, plan.cwd);
        if (!analyzed.ok) throw new Error(analyzed.error.message);
        return await this.execute({
          ...plan,
          kind: 'workflow.execute',
          registryName: plan.name,
          typecheck: analyzed.plan,
        });
      }
      if (plan.kind === 'workflow.execute' && plan.forkFrom && !isValidRunId(plan.forkFrom.runId))
        return workflowFailure('usage.run_id', runIdMessage, context);
      if (plan.kind === 'workflow.resume') {
        const run = await readRequiredRun({ runId: plan.runId, stateDir: plan.stateDir });
        refuseRecordSchemaDrift(run);
        if (!run.launch)
          throw new RunRefusedError(
            'run.incompatible',
            run.id,
            'This run has no stored entrypoint. Resume with workflow execute FILE --resume --run-id RUN, or the original embedding application.',
          );
        await storedEntrypointExists(run.id, run.launch.entrypoint);
        // A package run re-enters through its manifest, so it typechecks and fingerprints the same
        // files as its launch, and selects its own workflow by name (ADR 0065 section 2).
        const stored = run.launch.package;
        const manifest = stored === undefined ? undefined : join(stored.root, PACKAGE_MANIFEST);
        if (manifest !== undefined) await storedEntrypointExists(run.id, manifest);
        return await this.execute({
          ...plan,
          kind: 'workflow.execute',
          cwd: run.cwd,
          resume: true,
          ...(stored === undefined || manifest === undefined
            ? {}
            : {
                package: {
                  kind: 'workflow.package',
                  root: stored.root,
                  manifest,
                  workflow: run.workflow.name,
                },
              }),
          typecheck: {
            kind: 'workflow.typecheck',
            entrypoint: manifest ?? run.launch.entrypoint,
            configuration:
              run.launch.tsconfig === null
                ? { kind: 'defaults', profile: 'node22-es2023-strict' }
                : { kind: 'tsconfig', path: run.launch.tsconfig },
          },
        });
      }
      if (plan.kind === 'workflow.clean') {
        stage = 'workflow.storage';
        return {
          kind: 'workflow.clean.result',
          ok: true,
          ...(await cleanWorktrees(
            { ...plan, commandLauncher: this.#options.commandLauncher },
            this.#options.processRunner ?? new NodeProcessRunner(),
            this.#options.signal,
            this.#options.processSupervisor,
          )),
        };
      }
      if (plan.kind === 'workflow.rm') {
        stage = 'workflow.storage';
        const outcome = await removeRun(
          plan,
          this.#options.processRunner ?? new NodeProcessRunner(),
          {
            signal: this.#options.signal,
            processSupervisor: this.#options.processSupervisor,
            commandLauncher: this.#options.commandLauncher,
          },
        );
        if (outcome.kind === 'blocked')
          return workflowFailure('workflow.storage', outcome.message, {
            ...context,
            run: await readRun({ runId: plan.runId, stateDir: outcome.stateDir }).catch(() => null),
            details: {
              caches: [...outcome.caches],
              removedCaches: [...outcome.removed],
              warnings: [...outcome.warnings],
            },
          });
        return { kind: 'workflow.rm.result', ok: true, ...outcome.result };
      }
      if (plan.kind === 'workflow.prune') {
        if (
          (!plan.statuses.length && !plan.leftoverLaunches) ||
          plan.statuses.some((status) => !defaultPruneStatuses.includes(status))
        )
          return workflowFailure(
            'usage.flag',
            `Prune selects only finished runs: --status takes ${defaultPruneStatuses.join(', ')}.`,
            context,
          );
        if (
          plan.olderThanMs !== null &&
          (!Number.isFinite(plan.olderThanMs) || plan.olderThanMs < 0)
        )
          return workflowFailure(
            'usage.flag',
            '--older-than must be a duration of at least 0, such as 7d or 12h.',
            context,
          );
        stage = 'workflow.storage';
        const outcome = await pruneRuns(
          plan,
          this.#options.processRunner ?? new NodeProcessRunner(),
          {
            signal: this.#options.signal,
            processSupervisor: this.#options.processSupervisor,
            commandLauncher: this.#options.commandLauncher,
          },
        );
        if (outcome.kind === 'interrupted') {
          const removed = outcome.removed.map((run) => ({
            runId: run.runId,
            stateDir: run.stateDir,
          }));
          const roots = [...outcome.roots];
          const unfinishedRemovals = [...outcome.unfinishedRemovals];
          const leftoverLaunches = outcome.leftoverLaunches.map(({ runId, stateDir }) => ({
            runId,
            stateDir,
          }));
          return workflowFailure(
            'workflow.interrupted',
            `Prune was interrupted after removing ${String(removed.length)} runs${leftoverLaunches.length ? ` and ${String(leftoverLaunches.length)} leftover launches` : ''}${roots.length ? ` and ${String(roots.length)} project roots` : ''}${unfinishedRemovals.length ? ` and finishing ${String(unfinishedRemovals.length)} interrupted removals` : ''}; they stay removed, and prune can run again to continue.`,
            { ...context, details: { removed, leftoverLaunches, roots, unfinishedRemovals } },
          );
        }
        return { kind: 'workflow.prune.result', ok: true, ...outcome.result };
      }
      if (plan.kind === 'workflow.unlock') {
        stage = 'workflow.storage';
        const stateDir = resolveStateDir({ stateDir: plan.stateDir });
        const locks = await unlockRun({ ...plan, commandLauncher: this.#options.commandLauncher });
        // Nothing locked and nothing saved is most likely a mistyped run ID, not a no-op. Checked
        // here, not in the lock module, so an unreadable record never blocks an unlock.
        if (!locks.length && !(await hasCheckpoint(stateDir, plan.runId)))
          throw await missingRunError({ runId: plan.runId, stateDir });
        return {
          kind: 'workflow.unlock.result',
          ok: true,
          runId: plan.runId,
          stateDir,
          forceRemote: plan.forceRemote,
          locks,
        };
      }
      if (plan.kind === 'workflow.unlock.worktree-admin') {
        let commonGitDir: string;
        try {
          commonGitDir = await resolveCommonGitDir(
            plan.path,
            this.#options.processRunner ?? new NodeProcessRunner(),
            this.#options.signal ?? new AbortController().signal,
            this.#options.processSupervisor,
          );
        } catch (error) {
          this.#options.signal?.throwIfAborted();
          return workflowFailure(
            'usage.flag',
            `--worktree-admin ${plan.path} is not inside a Git repository: ${error instanceof Error ? error.message : String(error)}`,
            { ...context, details: { path: plan.path } },
          );
        }
        stage = 'workflow.storage';
        try {
          return {
            kind: 'workflow.unlock.worktree-admin.result',
            ok: true,
            forceRemote: plan.forceRemote,
            ...(await unlockWorktreeAdminLock({
              commonGitDir,
              forceRemote: plan.forceRemote,
              commandLauncher: this.#options.commandLauncher,
            })),
          };
        } catch (error) {
          if (!(error instanceof WorktreeAdminLockRefusedError)) throw error;
          return workflowFailure(error.code, error.message, {
            ...context,
            details: error.details,
          });
        }
      }
      if (plan.kind === 'workflow.cancel') {
        if (
          !Number.isSafeInteger(plan.timeoutMs) ||
          plan.timeoutMs < 1 ||
          plan.timeoutMs > 2_147_483_647
        )
          return workflowFailure(
            'usage.flag',
            'The cancel timeout must be an integer from 1 to 2147483647 milliseconds.',
            context,
          );
        stage = 'workflow.storage';
        return await cancelRun(plan, {
          sendSignal:
            this.#options.sendSignal ??
            ((pid, signal) => {
              process.kill(pid, signal);
            }),
          signal: this.#options.signal,
          commandLauncher: this.#options.commandLauncher,
        });
      }
      if (plan.kind === 'workflow.pending') {
        const runIds = plan.runIds === undefined ? undefined : [...new Set(plan.runIds)];
        if (runIds?.some((runId) => !isValidRunId(runId)))
          return workflowFailure('usage.run_id', runIdMessage, context);
        stage = 'run.unreadable';
        const launcher = this.#options.commandLauncher;
        const found = new Set<string>();
        const selections = await Promise.all(
          [...new Set([plan.stateDir, ...(plan.additionalStateDirs ?? [])])].map(
            async (stateDir) => {
              let groups;
              if (runIds === undefined)
                groups = await listPendingRuns({
                  stateDir,
                  ...(launcher === undefined ? {} : { commandLauncher: launcher }),
                });
              else {
                const listed = await listPendingRunsById({
                  stateDir,
                  runIds,
                  ...(launcher === undefined ? {} : { commandLauncher: launcher }),
                });
                for (const runId of listed.found) found.add(runId);
                groups = listed.groups;
              }
              return selectPendingRows(groups, { all: plan.all ?? false, stateDir, launcher });
            },
          ),
        );
        const missing = runIds?.find((runId) => !found.has(runId));
        if (missing !== undefined)
          throw await missingRunError({ stateDir: plan.stateDir, runId: missing });
        return {
          kind: 'workflow.pending.result',
          ok: true,
          pending: selections.flatMap((selection) => selection.pending),
          hidden: selections.reduce((total, selection) => total + selection.hidden, 0),
        };
      }
      if (plan.kind === 'workflow.answer') {
        stage = 'workflow.storage';
        await readRequiredRun({ runId: plan.runId, stateDir: plan.stateDir });
        const delivery = await writeAnswer(plan);
        if (plan.resume)
          return await this.execute({
            kind: 'workflow.resume',
            runId: plan.runId,
            stateDir: plan.stateDir,
            ...(plan.harness === undefined ? {} : { harness: plan.harness }),
            ...(plan.inheritHarness === undefined ? {} : { inheritHarness: plan.inheritHarness }),
            ...(plan.waitMode === undefined ? {} : { waitMode: plan.waitMode }),
            ...(plan.allowHarnessConfigChange === undefined
              ? {}
              : { allowHarnessConfigChange: plan.allowHarnessConfigChange }),
            ...(plan.events === undefined ? {} : { events: plan.events }),
          });
        return { kind: 'workflow.answer.result', ok: true, delivery };
      }
      if (plan.kind === 'workflow.fixtures') {
        stage = 'run.unreadable';
        const run = await readRequiredRun({ runId: plan.runId, stateDir: plan.stateDir });
        const fixtures = fixturesFromRun(run);
        const incomplete = incompleteExportWarning(run);
        if (incomplete !== undefined) this.#options.logger.log('warn', incomplete);
        return { kind: 'workflow.fixtures.result', ok: true, fixtures };
      }
      if (plan.kind === 'workflow.transcript') {
        stage = 'run.unreadable';
        const run = await readRequiredRun({ runId: plan.runId, stateDir: plan.stateDir });
        return await decodeStepTranscript(
          plan,
          run,
          resolveStateDir({ stateDir: plan.stateDir }),
          (chunk) => this.#options.onTranscriptChunk?.(chunk),
          this.#options.signal,
        );
      }
      if (plan.kind === 'workflow.list') {
        stage = 'run.unreadable';
        return {
          kind: 'workflow.list.result',
          ok: true,
          ...(await listRuns({ ...plan, commandLauncher: this.#options.commandLauncher })),
        };
      }
      if (plan.kind === 'workflow.events') {
        stage = 'run.unreadable';
        const { start } = plan;
        if (!plan.follow && start === 'end')
          return workflowFailure(
            'usage.flag',
            'Printing events without following starts from the record start or an execution.',
            context,
          );
        const after = typeof start === 'object' ? start.afterExecution : undefined;
        let cursor: EventFollowCursor | null = null;
        const emit = (value: RunInspection): void => {
          const derived = recordEventLines(value.run, cursor, start, {
            stale: value.summary.status === 'stale',
          });
          cursor = derived.cursor;
          this.#options.logger.log(
            'debug',
            `Events: read run ${value.run.id} (${value.summary.status}, execution ${String(value.summary.execution)}); ${String(derived.lines.length)} new lines.`,
          );
          for (const line of derived.lines) this.#options.onEventLine?.(line);
        };
        const options = {
          runId: plan.runId,
          stateDir: plan.stateDir,
          commandLauncher: this.#options.commandLauncher,
        };
        const inspection = plan.follow
          ? await watchRun(
              {
                ...options,
                intervalMs: plan.intervalMs,
                timeoutMs: plan.timeoutMs,
                waitCreatedMs: plan.waitCreatedMs,
                done: (value) =>
                  value.summary.status !== 'running' &&
                  (after === undefined || (value.summary.execution ?? 0) > after),
              },
              emit,
              this.#options.signal,
            )
          : await inspectRun(options);
        if (!plan.follow) emit(inspection);
        return { kind: 'workflow.run.result', ok: true, ...inspection };
      }
      if (plan.kind === 'workflow.inspect' || plan.kind === 'workflow.watch') {
        stage = 'run.unreadable';
        const inspection =
          plan.kind === 'workflow.watch'
            ? await watchRun(
                { ...plan, commandLauncher: this.#options.commandLauncher },
                this.#options.onInspection ?? (() => undefined),
                this.#options.signal,
              )
            : await inspectRun({ ...plan, commandLauncher: this.#options.commandLauncher });
        const worktreeAdminLock =
          plan.kind === 'workflow.inspect' && plan.worktreeAdminLock !== false
            ? await this.#worktreeAdminLock(inspection.run)
            : undefined;
        return {
          kind: 'workflow.run.result',
          ok: true,
          ...inspection,
          ...(worktreeAdminLock === undefined ? {} : { worktreeAdminLock }),
        };
      }
      if (plan.kind === 'workflow.execute' && !plan.dryRun && runSignal !== undefined) {
        cancellable = cancellableRunSignal(
          runSignal,
          { stateDir: resolveStateDir({ stateDir: plan.stateDir }), runId: plan.runId },
          (message) => {
            this.#options.logger.log('info', message);
          },
        );
        runSignal = cancellable.signal;
      }
      stage = 'usage.flag';
      // The effective selection and wait mode. On resume, the run's recorded launch policy fills in
      // what the invocation left out, before anything below builds a harness from the selection.
      let selection = plan.kind === 'workflow.execute' ? plan.harness : undefined;
      let waitMode = plan.kind === 'workflow.execute' ? plan.waitMode : undefined;
      let worktreeFlags = plan.kind === 'workflow.execute' ? plan.worktrees : undefined;
      let hookFlags = plan.kind === 'workflow.execute' ? plan.hooks : undefined;
      let skipConfig = plan.kind === 'workflow.execute' ? plan.skipConfig : undefined;
      if (hookFlags !== undefined) checkHooks(hookFlags, '--hook');
      if (worktreeFlags?.keep !== undefined)
        checkWorktreeKeep(worktreeFlags.keep, '--worktree-keep');
      if (worktreeFlags?.root !== undefined) {
        checkWorktreeRoot(worktreeFlags.root, '--worktree-root');
        if (!isAbsolute(worktreeFlags.root))
          throw new Error('--worktree-root must be resolved to an absolute path.');
      }
      if (worktreeFlags?.files !== undefined) checkFilesFlag(worktreeFlags.files);
      let saved: RunRecord | undefined;
      if (plan.kind === 'workflow.execute' && plan.resume) {
        saved = await readRequiredRun({ runId: plan.runId, stateDir: plan.stateDir });
        // Before the type check, a dry-run copy or an accepted-change preflight copy.
        refuseRecordSchemaDrift(saved);
        recordedLaunch = saved.launch;
        const recorded = saved.launch?.policy;
        if (recorded && plan.inheritHarness)
          selection = await inheritHarnessSelection(selection, recorded.harness, (message) => {
            this.#options.logger.log('warn', message);
          });
        waitMode ??= recorded?.waitMode;
        // Each worktree flag the invocation left out keeps the run's recorded value, field by field.
        const keep = worktreeFlags?.keep ?? recorded?.worktrees?.keep;
        const root = worktreeFlags?.root ?? recorded?.worktrees?.root;
        const files = worktreeFlags?.files ?? recorded?.worktrees?.files;
        worktreeFlags = {
          ...(keep === undefined ? {} : { keep }),
          ...(root === undefined ? {} : { root }),
          ...(files === undefined ? {} : { files }),
        };
        hookFlags = { ...recorded?.hooks, ...hookFlags };
        skipConfig ??= recorded?.skipConfig;
      }
      if (plan.kind === 'workflow.execute') {
        if ((plan.stubSteps?.length ?? 0) > 0 && !plan.dryRun)
          throw new Error('--stub-steps requires --dry-run.');
        if (plan.dryRun) {
          rehearsal = new RehearsalHarness(
            selection ?? { kind: 'cli', config: {} },
            plan.stubSteps,
          );
          harness = rehearsal;
          decisionHarness = rehearsal;
          previewState = await rehearsalState(plan.runId, plan.stateDir, plan.resume);
          context.stateDir = previewState.stateDir;
        } else if (selection) {
          if (selection.kind === 'fixture') {
            if (!selection.fixtures) throw new Error('Fixture selection requires fixture data.');
            // Like --stub-steps: a real run would save the canned output and skip the effect.
            const stubbed = Object.keys(selection.fixtures.steps ?? {});
            if (stubbed.length)
              throw new Error(
                `The fixture file has steps entries (${nameList(stubbed)}), which stub local steps and so require --dry-run.`,
              );
            const fixtureHarness = new FixtureHarness(selection.fixtures);
            harness = fixtureHarness;
            decisionHarness = fixtureHarness;
            // Only ctx.exec goes through the rules; worktree Git keeps the real process runner.
            if (
              (selection.fixtures.exec?.length ?? 0) > 0 ||
              selection.fixtures.commands === 'fixture'
            )
              execRunner = new FixtureProcessRunner(
                selection.fixtures,
                this.#options.processRunner ?? new NodeProcessRunner(),
              );
          }
        }
      }
      stage = 'usage.flag';
      const agentLimits =
        plan.kind === 'workflow.execute'
          ? validateAgentLimits(plan.agentLimits ?? defaultAgentLimits())
          : undefined;
      if (agentLimits)
        this.#options.logger.log(
          'info',
          `Agent limits: total=${String(agentLimits.total)}; per-harness=${JSON.stringify(agentLimits.perProvider ?? {})}`,
        );
      if (plan.kind === 'workflow.check-resume')
        saved = await readRequiredRun({ runId: plan.runId, stateDir: plan.stateDir });
      if (saved && (plan.kind === 'workflow.execute' || plan.kind === 'workflow.check-resume')) {
        if (saved.launch) {
          // A missing stored file is the entrypoint_missing refusal, whatever FILE was requested.
          await storedEntrypointExists(saved.id, saved.launch.entrypoint);
          const storedPackage = saved.launch.package;
          if (packageSelection) {
            // The launch modes and package roots must match; the selected module is compared with
            // the stored entrypoint after the import resolves it.
            const requestedRoot = await realpath(packageSelection.root);
            const workflow = packageSelection.workflow ?? saved.workflow.name;
            if (storedPackage?.root !== requestedRoot)
              throw new RunRefusedError(
                'run.incompatible',
                saved.id,
                storedPackage === undefined
                  ? `Run ${saved.id} was launched from ${saved.launch.entrypoint}, not from a package; requested package ${requestedRoot}. Use its stored entrypoint or fork a new run.`
                  : `Run ${saved.id} was launched from package ${storedPackage.root}; requested package ${requestedRoot}. Use its stored package or fork a new run.`,
                {
                  storedEntrypoint: saved.launch.entrypoint,
                  requestedEntrypoint: requestedRoot,
                  requestedPackage: requestedRoot,
                  requestedWorkflow: workflow,
                },
              );
          } else {
            const requested = await realpath(plan.typecheck.entrypoint);
            if (storedPackage !== undefined)
              throw new RunRefusedError(
                'run.incompatible',
                saved.id,
                `Run ${saved.id} was launched from package ${storedPackage.root} (workflow ${saved.workflow.name}); requested module ${requested}. Resume it by its run ID or with its package directory, or fork a new run.`,
                { storedEntrypoint: saved.launch.entrypoint, requestedEntrypoint: requested },
              );
            if (requested !== saved.launch.entrypoint)
              throw new RunRefusedError(
                'run.incompatible',
                saved.id,
                `Run ${saved.id} was launched from ${saved.launch.entrypoint}; requested ${requested}. Use its stored entrypoint or fork a new run.`,
                { storedEntrypoint: saved.launch.entrypoint, requestedEntrypoint: requested },
              );
          }
        }
      }
      // A resume or check-resume given only the package resumes the run's own workflow.
      if (
        packageSelection?.workflow === null &&
        (plan.kind === 'workflow.check-resume' || (plan.kind === 'workflow.execute' && plan.resume))
      ) {
        const run =
          saved ?? (await readRequiredRun({ runId: plan.runId, stateDir: plan.stateDir }));
        packageSelection = { ...packageSelection, workflow: run.workflow.name };
      }
      // Asked once, for the notices and for the run, so that a run does what they say. A named
      // adapter beside the global fixture, or the harness of a dry run, does not change the answer.
      const fixtureRun = selection?.kind === 'fixture' || this.#options.harness?.kind === 'fixture';
      // Read once, before anything of the run changes, so an agent's edit of the file reaches only
      // the next execution. A resume reads the file of the run's own directory.
      const project =
        plan.kind === 'workflow.execute' && !skipConfig?.includes('project')
          ? await this.#projectFile(saved?.cwd ?? plan.cwd, fixtureRun, runSignal, saved)
          : undefined;
      stopIfAborted();
      stage = 'load.typecheck';
      const checked = await new TypeScriptExecutor(this.#options.logger, {
        durabilityLint: true,
        cache: this.#options.typecheckCache,
      }).execute(plan.typecheck);
      if (!checked.ok)
        return workflowFailure('load.typecheck', 'Workflow type check failed.', {
          ...context,
          run:
            context.runId && context.stateDir
              ? await readRun({ runId: context.runId, stateDir: context.stateDir }).catch(
                  () => null,
                )
              : null,
          diagnostics: checked.diagnostics,
        });
      const findings = checked.durability ?? [];
      if (
        findings.length > 0 &&
        plan.kind === 'workflow.validate' &&
        plan.durabilityLint !== 'warn'
      )
        return workflowFailure('load.typecheck', durabilityLintMessage(findings.length), {
          ...context,
          diagnostics: findings.map((finding) => ({ ...finding, category: 'error' as const })),
        });
      for (const finding of findings)
        this.#options.logger.log(
          'warn',
          formatDurabilityDiagnostic({ ...finding, category: 'warning' }, process.cwd()),
        );
      stopIfAborted();
      stage = 'load.import';
      const typescriptSource = await fingerprintSources(plan.typecheck, checked.sourceFiles);
      this.#options.logger.log(
        'debug',
        `Importing trusted workflow module ${plan.typecheck.entrypoint}`,
      );
      let loadedPackage: WorkflowPackage | undefined;
      let packageModules: ReadonlyMap<string, string> = new Map();
      let modulePath = plan.typecheck.entrypoint;
      let definition: WorkflowDefinition<unknown, unknown>;
      if (packageSelection) {
        const everyWorkflow = plan.kind === 'workflow.validate' && plan.everyWorkflow === true;
        const imported = await importPackage(plan.typecheck, checked.sourceFiles, {
          workflow: packageSelection.workflow,
          select: !everyWorkflow,
          // Validate describes every declared workflow; execute resolves only its own module.
          every: plan.kind === 'workflow.validate',
        });
        unregister = imported.dispose;
        loadedPackage = imported.package;
        packageModules = imported.modules;
        if (everyWorkflow) {
          stopIfAborted();
          stage = 'load.definition';
          return await this.#packageListing(
            plan.typecheck,
            packageSelection.root,
            imported.package,
            imported.modules,
            typescriptSource,
          );
        }
        if (imported.selected === null) throw new Error('Unreachable: a package selection.');
        modulePath = imported.selected.modulePath;
        definition = imported.selected.definition;
        const storedEntrypoint = saved?.launch?.entrypoint;
        if (saved && storedEntrypoint !== undefined && storedEntrypoint !== modulePath)
          throw new RunRefusedError(
            'run.incompatible',
            saved.id,
            `Run ${saved.id} was launched from ${storedEntrypoint}; package ${loadedPackage.name} now resolves workflow ${definition.name} to ${modulePath}. Fork a new run.`,
            {
              storedEntrypoint,
              requestedEntrypoint: modulePath,
              requestedPackage: await realpath(packageSelection.root),
              requestedWorkflow: definition.name,
            },
          );
      } else {
        const imported = await importWorkflow(plan.typecheck, checked.sourceFiles);
        unregister = imported.dispose;
        definition = imported.definition;
      }
      stopIfAborted();
      stage = 'load.definition';
      if (plan.kind === 'workflow.execute' && plan.registryName !== undefined) {
        // A package workflow is listed as `package/workflow`, so the manifest must also keep its name.
        const expected =
          plan.registryPackage === undefined
            ? plan.registryName
            : `${plan.registryPackage}/${plan.registryName}`;
        const actual =
          plan.registryPackage === undefined || loadedPackage === undefined
            ? definition.name
            : `${loadedPackage.name}/${definition.name}`;
        if (actual !== expected)
          throw new Error(
            `Registry name ${expected} now resolves to workflow ${actual}; refresh workflow list-defs before executing by name.`,
          );
      }
      const description = describeWorkflow(definition, modulePath);
      // A package's own prompt sets get the load-time checks of a workflow's (ADR 0064 section 3).
      const packagePrompts = checkedPackagePrompts(loadedPackage);
      // A package run fingerprints every regular file under its root (ADR 0065 section 4).
      const walked =
        packageSelection === undefined
          ? undefined
          : await hashPackageFiles(await packageFiles(packageSelection.root));
      // Prompt roots are known only after import. Every file under them joins the launch sources
      // (ADR 0064 section 4), then a package's walked files do, and validate, check-resume and
      // execute all use this one fingerprint.
      const promptSource = await withPromptSources(plan.typecheck, typescriptSource, [
        ...declaredPromptSets(description),
        ...packagePrompts.sets,
      ]);
      const source =
        walked === undefined
          ? promptSource
          : await withPackageSources(plan.typecheck, promptSource, walked);
      if (plan.kind === 'workflow.validate' || plan.kind === 'workflow.execute') {
        for (const warning of new Set([
          ...promptWarnings(description),
          ...packagePrompts.sets.flatMap((set) => set.entries.flatMap((entry) => entry.warnings)),
        ]))
          this.#options.logger.log('warn', warning);
        for (const warning of toolWarnings(description)) this.#options.logger.log('warn', warning);
        const large =
          loadedPackage === undefined || walked === undefined
            ? null
            : packageSizeWarning(loadedPackage.name, walked);
        if (large !== null) this.#options.logger.log('warn', large);
      }
      const packageLaunch =
        loadedPackage === undefined
          ? undefined
          : {
              root: loadedPackage.root,
              name: loadedPackage.name,
              version: loadedPackage.version,
            };
      if (plan.kind === 'workflow.validate') {
        // Every declared workflow is described, so one whose own checks fail (a broken template)
        // fails validate even when another one is selected (ADR 0065 section 5).
        const pkg = loadedPackage;
        const section =
          pkg === undefined || walked === undefined
            ? undefined
            : packageManifestSection(
                pkg,
                pkg.workflows.map((workflow) => ({
                  definition: workflow,
                  description:
                    (workflow as unknown) === definition
                      ? description
                      : describePackageWorkflow(pkg, workflow, packageModules),
                })),
                packagePrompts.sets,
                walked,
              );
        return {
          kind: 'workflow.validate.result',
          ok: true,
          entrypoint: modulePath,
          ...(section === undefined ? {} : { package: section }),
          diagnostics: [],
          workflow: {
            ...description,
            ...workflowSnapshot(definition, { source }),
          },
        };
      }
      if (plan.kind === 'workflow.check-resume') {
        const run =
          saved ?? (await readRequiredRun({ runId: plan.runId, stateDir: plan.stateDir }));
        const check = compareResume(
          definition,
          {
            source,
            ...(plan.acceptCodeChange === undefined
              ? {}
              : { acceptCodeChange: plan.acceptCodeChange }),
          },
          await canonicalCwd(plan.cwd),
          run,
          // The command takes no --input, so it checks a resume that omits it.
          prepareInput(definition.input, undefined, run),
        );
        if (!check.compatible)
          return workflowFailure('run.incompatible', check.message, {
            ...context,
            run,
            details: jsonValue(check),
          });
        return { kind: 'workflow.check-resume.result', ok: true, check };
      }
      stage = 'usage.flag';
      if (!plan.dryRun && plan.notifyCommand?.trim())
        notifications = new WorkflowNotifications({
          command: plan.notifyCommand,
          cwd: plan.cwd,
          stateDir: plan.stateDir,
          logger: this.#options.logger,
          ...(this.#options.signal === undefined ? {} : { signal: this.#options.signal }),
          ...(this.#options.processSupervisor === undefined
            ? {}
            : { processSupervisor: this.#options.processSupervisor }),
        });
      if (plan.events !== undefined) {
        const stdout = this.#options.eventsStdout;
        if (plan.events === '-' && stdout === undefined)
          throw new Error('--events - needs a stdout writer; give --events a file path.');
        events = new WorkflowEventLog({
          target: plan.events === '-' && stdout ? { write: stdout } : { path: plan.events },
          logger: this.#options.logger,
        });
        events.open();
      }
      const namedFixtures = namedFixtureHarnesses(selection);
      const adapters = plan.dryRun ? {} : selectedAdapters(selection, harness, namedFixtures);
      const declaredNames = new Set<string>(['claude', 'codex']);
      const declaredDecisions = new Set<string>();
      const pendingDeclarations = [definition as unknown as WorkflowDeclaration];
      const visitedDeclarations = new Set<object>();
      while (pendingDeclarations.length) {
        const declared = pendingDeclarations.pop();
        if (!declared || visitedDeclarations.has(declared)) continue;
        visitedDeclarations.add(declared);
        for (const item of declared.harnesses ?? []) declaredNames.add(item.name);
        for (const item of declared.decisions ?? []) declaredDecisions.add(item.name);
        pendingDeclarations.push(...(declared.children ?? []));
      }
      for (const name of [
        ...Object.keys(selection?.named ?? {}),
        ...Object.keys(selection?.configurations ?? {}),
      ])
        if (!declaredNames.has(name))
          this.#options.logger.log(
            'warn',
            `Harness ${name} is not declared in the static workflow tree; this setting only applies if a child invoked dynamically (via ctx.workflow) declares it.`,
          );
      for (const name of Object.keys(selection?.decisions ?? {}))
        if (!declaredDecisions.has(name))
          this.#options.logger.log(
            'warn',
            `Decision provider ${name} is not declared in the static workflow tree; this setting only applies if a child invoked dynamically (via ctx.workflow) declares it.`,
          );
      const policy = launchPolicyOf(
        selection,
        waitMode ?? 'suspend',
        worktreeFlags,
        hookFlags,
        skipConfig,
      );
      const layers = [
        ...(project === undefined ? [] : [projectLayer(project.file, project.approval.approvedAt)]),
        flagLayer({
          ...(worktreeFlags && { worktrees: worktreeFlags }),
          ...(hookFlags && { hooks: hookFlags }),
        }),
      ];
      // The runtime adds the same layer and comes to the same entries.
      const allLayers = [
        ...layers,
        { source: 'workflow' as const, worktrees: definition.worktrees, hooks: definition.hooks },
      ];
      if (fixtureRun)
        for (const line of fixtureNotices(allLayers)) this.#options.logger.log('info', line);
      else {
        const entries = effectiveConfiguration(allLayers, { fixture: false });
        // An execution that does not read the file says nothing about what it asks for.
        const unread =
          skipConfig?.includes('project') === true ||
          recordedLaunch?.policy?.skipConfig?.includes('project') === true ||
          recordedLaunch?.policy?.harness.kind === 'fixture';
        const change =
          saved === undefined || unread ? null : projectChange(saved.configuration ?? [], entries);
        if (change !== null) this.#options.logger.log('warn', change);
        // A dry run runs nothing, so it does not stop either; its report says what the run needs. A
        // completed run only returns its output again.
        if (!plan.dryRun && (saved?.status !== 'completed' || plan.acceptCodeChange))
          for (const { level, message } of projectNotices(
            entries,
            this.#options.commandLauncher,
            project?.approval,
          ))
            this.#options.logger.log(level, message);
      }
      // A selection built from data (a fixture with no source file, a named selection without
      // sources) has no policy a later resume could reproduce. State that explicitly: a launch
      // without a policy keeps the recorded one, which that resume would then silently inherit.
      const launch: WorkflowLaunchOptions = {
        ...(await workflowLaunch(
          plan.typecheck,
          source,
          packageLaunch === undefined
            ? undefined
            : { entrypoint: modulePath, package: packageLaunch },
        )),
        policy: policy ?? null,
      };
      if (saved && plan.acceptCodeChange && plan.input !== undefined)
        inputRequired = savedInputUnrestorable(definition.input, saved);
      if (plan.resume && plan.acceptCodeChange && !plan.dryRun)
        // runWorkflow replays an accepted change on a disposable copy before it changes the run.
        this.#options.logger.log(
          'info',
          'Preflighting the accepted code change against a disposable copy.',
        );
      // A one-execution mode (tick's suspend) applies now; the recorded policy keeps waitMode.
      const effectiveWaitMode = plan.waitModeOnce ?? waitMode;
      const answerer = decisionHarness;
      if (rehearsal && plan.resume && plan.acceptCodeChange)
        recordedDivergence = observeAcceptedReplay(rehearsal.hooks);
      const run = await runWorkflow(definition, {
        runId: plan.runId,
        launch,
        cwd: plan.cwd,
        ...(plan.maxRunCostUsd === undefined ? {} : { maxRunCostUsd: plan.maxRunCostUsd }),
        ...(plan.maxChildDepth === undefined ? {} : { maxChildDepth: plan.maxChildDepth }),
        ...(plan.maxRunAgentAttempts === undefined
          ? {}
          : { maxRunAgentAttempts: plan.maxRunAgentAttempts }),
        ...(plan.maxWindowUtilization === undefined
          ? {}
          : { maxWindowUtilization: plan.maxWindowUtilization }),
        ...(plan.maxStepAgentAttempts === undefined
          ? {}
          : { maxStepAgentAttempts: plan.maxStepAgentAttempts }),
        ...(this.#options.clock === undefined ? {} : { clock: this.#options.clock }),
        resume: plan.resume,
        ...(plan.killGraceMs === undefined ? {} : { killGraceMs: plan.killGraceMs }),
        ...(agentLimits === undefined ? {} : { agentLimit: agentLimits }),
        ...(plan.policy === undefined ? {} : { policy: plan.policy }),
        ...(plan.profileOverrides === undefined ? {} : { profileOverrides: plan.profileOverrides }),
        ...(plan.grants === undefined ? {} : { grants: plan.grants }),
        ...(plan.requireGrants === undefined ? {} : { requireGrants: plan.requireGrants }),
        ...(plan.policyReset === undefined ? {} : { policyReset: plan.policyReset }),
        ...(plan.allowModelOverride === undefined
          ? {}
          : { allowModelOverride: plan.allowModelOverride }),
        ...(plan.input === undefined ? {} : { input: plan.input }),
        ...(runSignal === undefined ? {} : { signal: runSignal }),
        ...(drainSignal === undefined ? {} : { drainSignal }),
        source,
        ...(plan.acceptCodeChange === undefined ? {} : { acceptCodeChange: plan.acceptCodeChange }),
        ...(plan.strictReplay === undefined ? {} : { strictReplay: plan.strictReplay }),
        ...(Object.keys(adapters).length ? { adapters } : {}),
        ...(selection?.configurations === undefined
          ? {}
          : { harnessConfigurations: selection.configurations }),
        ...(selection?.decisions === undefined
          ? {}
          : { decisionConfigurations: selection.decisions }),
        // A fixture or dry-run harness answers every decision, so no provider transport is built
        // and no credentials are needed; an unmatched decision under a fixture is a configuration
        // error, never a live call.
        ...(answerer === undefined
          ? {}
          : { decisionFixture: (request: DecisionFixtureRequest) => answerer.decide(request) }),
        stateDir: previewState?.stateDir ?? plan.stateDir,
        // Under --dry-run, commands go to the rehearsal's synthesizing execRunner, as fixture exec
        // rules do under --harness fixture, while the real runner serves worktree Git (#148, #308).
        // Rehearsal Git is read-only: the runtime refuses every command except rev-parse. The real
        // runner also serves a command declared live: true, which the rehearsal lists.
        processRunner:
          rehearsal === undefined
            ? (this.#options.processRunner ?? new NodeProcessRunner())
            : rehearsal.recordLive(this.#options.processRunner ?? new NodeProcessRunner()),
        ...(rehearsal === undefined
          ? execRunner === undefined
            ? {}
            : { execRunner }
          : { execRunner: rehearsal.processRunner }),
        ...(effectiveWaitMode === undefined ? {} : { waitMode: effectiveWaitMode }),
        // The CLI's worktree flags replace the definition's fields. What prepares new checkouts goes
        // in as a layer of its own, so that the record can say that a flag set it.
        worktrees: {
          ...(worktreeFlags?.keep === undefined ? {} : { keep: worktreeFlags.keep }),
          ...(worktreeFlags?.root === undefined ? {} : { root: worktreeFlags.root }),
        },
        configuration: {
          layers,
          fixture: fixtureRun,
          ...(project === undefined
            ? {}
            : { checkApproval: approvalCheck(project.file, this.#options.commandLauncher) }),
          notice: (message) => {
            this.#options.logger.log('info', message);
          },
        },
        ...(this.#options.store === undefined ? {} : { store: this.#options.store }),
        ...(this.#options.commandLauncher === undefined
          ? {}
          : { commandLauncher: this.#options.commandLauncher }),
        ...(rehearsal === undefined ? {} : { rehearsal: rehearsal.hooks }),
        allowHarnessChange: rehearsal !== undefined || (plan.allowHarnessChange ?? false),
        // Only a live CLI execution knows its configuration: a rehearsal ignores it, and an injected
        // fallback harness carries its own. runWorkflow checks it before its accepted-replay
        // preflight, which never sees it.
        ...(plan.dryRun || this.#options.harness !== undefined
          ? {}
          : {
              harnessConfigDigest: harnessConfigDigest(selection),
              allowHarnessConfigChange: plan.allowHarnessConfigChange ?? false,
            }),
        ...(plan.killOrphans === undefined ? {} : { killOrphans: plan.killOrphans }),
        ...(this.#options.processSupervisor === undefined
          ? {}
          : { processSupervisor: this.#options.processSupervisor }),
        ...(harness === undefined ? {} : { harness }),
        ...(plan.forkFrom === undefined
          ? {}
          : { forkFrom: { ...plan.forkFrom, stateDir: plan.forkFrom.stateDir ?? plan.stateDir } }),
        onEvent: (event) => {
          rehearsal?.observe(event);
          notifications?.observe(event);
          events?.observe(event);
          const denials = event.diagnostics?.['permissionDenials'];
          if (event.type === 'agent.finished' && typeof denials === 'number' && denials > 0)
            this.#options.logger.log(
              'warn',
              `${event.stepId}: ${String(denials)} permission denials${Array.isArray(event.diagnostics?.['deniedTools']) ? ` (${event.diagnostics['deniedTools'].filter((tool) => typeof tool === 'string').join(', ')})` : ''}.`,
            );
          if (event.type === 'run.started')
            for (const warning of event.warnings ?? []) this.#options.logger.log('warn', warning);
          // Denials are logged from diagnostics above, so only the tool-use warning is added here.
          if (event.type === 'agent.finished')
            for (const warning of event.warnings ?? [])
              if (warning.startsWith('no-tool-use:'))
                this.#options.logger.log('warn', `${event.stepId}: ${warning}`);
          const entry = eventLogEntry(event, plan.progress === true);
          this.#options.logger.log(entry.level, entry.message);
        },
      });
      // The real accepted resume refuses this divergence although the body caught it.
      const caught = recordedDivergence?.();
      if (caught) throw caught;
      // Only a completed run shows which rules were never needed. A run that was already completed
      // executed nothing, and a dry run has its own report. Like a lock-release warning, these belong
      // to this invocation and are not saved.
      const staleFixtures =
        rehearsal === undefined && run.status === 'completed' && saved?.status !== 'completed'
          ? staleFixtureWarnings({
              global: decisionHarness,
              named: namedFixtures,
              exec: execRunner,
            })
          : [];
      return {
        kind: 'workflow.run.result',
        ok: true,
        run:
          rehearsal && run.status === 'suspended'
            ? {
                ...run,
                resumeCommand: null,
                pending: run.pending.map((question) => ({ ...question, answerCommand: null })),
              }
            : staleFixtures.length > 0
              ? { ...run, warnings: [...(run.warnings ?? []), ...staleFixtures] }
              : run,
        ...(rehearsal === undefined ? {} : { rehearsal: rehearsal.report(run) }),
      };
    } catch (thrown: unknown) {
      // An accepted resume reports a changed completed step, a settled map changed beyond its
      // mapper (#303), a skipped completed step, settled map or child frame, or a stop of the strict
      // replay it asked for (#422) as run.incompatible, with the real state directory and
      // entrypoint: from a dry run, whether the divergence escaped its body or was caught (#604), or
      // from runWorkflow's own preflight refusal. Only that marked refusal left the run unchanged; a
      // real run that failed on the divergence after its preflight found nothing stays
      // workflow.failed.
      const divergence =
        plan.kind === 'workflow.execute' && plan.resume && plan.acceptCodeChange
          ? plan.dryRun
            ? acceptedReplayDivergence(thrown, recordedDivergence?.())
            : isAcceptedReplayRefusal(thrown)
              ? thrown
              : undefined
          : undefined;
      const refusal =
        divergence && plan.kind === 'workflow.execute'
          ? divergenceRefusal(
              divergence,
              packageSelection?.workflow === undefined || packageSelection.workflow === null
                ? {
                    runId: plan.runId,
                    stateDir: resolveStateDir({ stateDir: plan.stateDir }),
                    entrypoint: await realpath(plan.typecheck.entrypoint).catch(
                      () => plan.typecheck.entrypoint,
                    ),
                    inputRequired,
                    launch: recordedLaunch,
                  }
                : {
                    runId: plan.runId,
                    stateDir: resolveStateDir({ stateDir: plan.stateDir }),
                    entrypoint: packageSelection.root,
                    workflow: packageSelection.workflow,
                    inputRequired,
                    launch: recordedLaunch,
                  },
              this.#options.commandLauncher,
            )
          : undefined;
      const error = refusal?.error ?? thrown;
      // A bounded watch reports what it observed: re-reading could attach a record created after
      // the deadline, or a newer status than the one the watch timed out on.
      const run =
        thrown instanceof WorkflowRunError || thrown instanceof WatchBoundError
          ? thrown.run
          : context.runId && context.stateDir && isValidRunId(context.runId)
            ? await readRun({ runId: context.runId, stateDir: context.stateDir }).catch(() => null)
            : null;
      const message = error instanceof Error ? error.message : String(error);
      // A failed save outranks an interrupt: the cancellation state may not be on disk. A saved
      // checkpoint outranks the ambient signal: the runner saves `cancelled`, or a resumable
      // `suspended` with `interruptedBy` for a marked interruption, only when the abort caused the
      // failure, so a `failed` run stays a failure even if a signal also arrived. An answer
      // rejection is a definitive refusal, not an interrupted execution.
      const code = hasCheckpointError(error)
        ? 'workflow.storage'
        : error instanceof AnswerError
          ? error.reason === 'invalid'
            ? 'answer.invalid'
            : 'answer.conflict'
          : error instanceof WorkflowRunError
            ? error.run.status === 'cancelled' ||
              (error.run.status === 'suspended' && error.run.interruptedBy !== undefined)
              ? 'workflow.interrupted'
              : 'workflow.failed'
            : (runSignal?.aborted ?? false) || (drainSignal?.aborted ?? false)
              ? 'workflow.interrupted'
              : error instanceof RunRefusedError ||
                  error instanceof WorkflowInputError ||
                  error instanceof WatchBoundError
                ? error.code
                : error instanceof ProjectFileError
                  ? 'usage.project_config'
                  : error instanceof PackageSelectionError
                    ? 'usage.entrypoint'
                    : error instanceof WorkflowDefinitionError
                      ? 'load.definition'
                      : stage;
      return workflowFailure(
        code,
        // Only this invocation's saved failure carries its hint, never a dry-run. A divergence
        // refusal is not one, so it never advertises the path it refused.
        error instanceof WorkflowRunError &&
          error.run.recoveryHint &&
          !('dryRun' in plan && plan.dryRun)
          ? // On a line of its own: a schema message ends without a full stop.
            `${message}\n${error.run.recoveryHint}`
          : message,
        {
          ...context,
          run,
          ...(rehearsal === undefined
            ? {}
            : {
                rehearsal: rehearsal.report(run, 'failed'),
                stack: thrown instanceof Error ? (thrown.stack ?? thrown.message) : String(thrown),
              }),
          stepId: error instanceof WorkflowRunError ? error.stepId : null,
          // The typed divergence is known only here. An interrupt outranks the refusal's code, and
          // then the saved run decides the entries.
          ...(refusal?.error.code === code ? { next: refusal.next } : {}),
          details:
            code === 'workflow.failed' && error instanceof WorkflowRunError
              ? { ...failureKind(rootCauseErrorKind(error.run)), ...budgetStopDetails(error.run) }
              : error instanceof RunRefusedError ||
                  error instanceof WorkflowInputError ||
                  error instanceof WatchBoundError
                ? error.details
                : error instanceof AnswerError && error.reason === 'invalid'
                  ? { issues: jsonValue(error.issues) }
                  : error instanceof PackageSelectionError
                    ? { reason: error.reason, workflows: [...error.workflows] }
                    : error instanceof ProjectFileError
                      ? { path: error.path }
                      : null,
        },
      );
    } finally {
      cancellable?.dispose();
      events?.close();
      await notifications?.flush();
      unregister?.();
      await previewState?.dispose();
    }
  }

  /**
   * The project file that a run in `directory` uses, and whether its command is approved (ADR 0073).
   * With a fixture harness the file is only named and never read, so nothing about it can fail the
   * run. A file that cannot be used rejects with a {@link ProjectFileError}.
   */
  async #projectFile(
    directory: string,
    fixture: boolean,
    signal: AbortSignal | undefined,
    saved: RunRecord | undefined,
  ): Promise<{ readonly file: ProjectFile; readonly approval: ApprovalState } | undefined> {
    const {
      logger,
      processSupervisor,
      processRunner: runner = new NodeProcessRunner(),
    } = this.#options;
    const lookup = { runner, signal, processSupervisor };
    if (fixture) {
      const location = await locateProjectFile(directory, lookup).catch(() => undefined);
      if (location !== undefined && 'path' in location && location.present)
        logger.log('info', `${printable(location.path)} is not used with a fixture harness.`);
      return undefined;
    }
    const { file, notices } = await runProjectFile(directory, lookup, saved);
    for (const { level, message } of notices) logger.log(level, message);
    if (file === undefined) return undefined;
    const approval =
      file.command === undefined ? {} : await approvalState(file.gitDirectory, file.command);
    return { file, approval };
  }

  /**
   * Validate the definitions under the plan's directories. The checks share one program cache, which
   * goes away when this returns, so the run that execute-name then starts holds no compiler program.
   */
  #definitions(
    plan: ListDefinitionsPlan | ExecuteNamedWorkflowPlan,
  ): Promise<WorkflowCommandResult> {
    const validator =
      this.#options.typecheckCache === undefined
        ? new WorkflowExecutor({ ...this.#options, typecheckCache: new TypecheckProgramCache() })
        : this;
    return listDefinitions(
      plan.directories,
      (typecheck, pkg) =>
        validator.execute({
          kind: 'workflow.validate',
          typecheck,
          ...(pkg === undefined ? {} : { package: pkg, everyWorkflow: true }),
          durabilityLint: 'warn',
        }),
      { refresh: plan.kind === 'workflow.list-defs' && plan.refresh === true },
    );
  }

  /**
   * The registry's validation of a whole package (`everyWorkflow`): one {@link ValidatedWorkflow}
   * per declared workflow, in declaration order, each with the package's listing summary and its
   * own fingerprint (the TypeScript closure, its prompt roots and the package's, and every walked
   * file). Prompt and size warnings are logged once for the package. The result also carries the
   * package's own prompt roots for the registry cache.
   */
  async #packageListing(
    typecheck: TypecheckPlan,
    root: string,
    pkg: WorkflowPackage,
    modules: ReadonlyMap<string, string>,
    typescriptSource: SourceFingerprint,
  ): Promise<WorkflowCommandResult> {
    const packagePrompts = checkedPackagePrompts(pkg);
    const walked = await hashPackageFiles(await packageFiles(root));
    const warnings = new Set(
      packagePrompts.sets.flatMap((set) => set.entries.flatMap((entry) => entry.warnings)),
    );
    const definitions: ValidatedWorkflow[] = [];
    for (const workflow of pkg.workflows) {
      const description = describePackageWorkflow(pkg, workflow, modules);
      for (const warning of promptWarnings(description)) warnings.add(warning);
      const source = await withPackageSources(
        typecheck,
        await withPromptSources(typecheck, typescriptSource, [
          ...declaredPromptSets(description),
          ...packagePrompts.sets,
        ]),
        walked,
      );
      definitions.push({
        kind: 'workflow.validate.result',
        ok: true,
        entrypoint: description.entrypoint ?? root,
        package: packageListing(pkg),
        workflow: {
          ...description,
          ...workflowSnapshot(workflow, {
            source,
          }),
        },
      });
    }
    for (const warning of warnings) this.#options.logger.log('warn', warning);
    const large = packageSizeWarning(pkg.name, walked);
    if (large !== null) this.#options.logger.log('warn', large);
    return {
      kind: 'workflow.list-defs.result',
      ok: true,
      definitions,
      packagePromptRoots: [...new Set(packagePrompts.sets.map((set) => set.root))],
    };
  }

  /**
   * The held worktree administration lock of a run's repository, for plain inspect only. A run
   * without a worktree ledger runs no Git; a missing repository or a failed read is logged at debug
   * and reported as nothing, so it never fails the inspection.
   */
  async #worktreeAdminLock(run: RunRecord): Promise<WorktreeAdminLockView | undefined> {
    const repo = run.worktrees?.repo;
    if (repo === undefined) return undefined;
    try {
      return await inspectWorktreeAdminLock(
        await resolveCommonGitDir(
          repo,
          this.#options.processRunner ?? new NodeProcessRunner(),
          this.#options.signal ?? new AbortController().signal,
          this.#options.processSupervisor,
        ),
      );
    } catch (error) {
      this.#options.logger.log(
        'debug',
        `Inspect: could not read the worktree administration lock of ${repo}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return undefined;
    }
  }
}

/**
 * Refuse a resume whose stored entrypoint is gone, such as after a checkout moved: the run is
 * intact but cannot load its code from there, so this is `run.incompatible`, not a usage error.
 */
async function storedEntrypointExists(runId: string, entrypoint: string): Promise<void> {
  try {
    await stat(entrypoint);
  } catch (error) {
    const code = errorCode(error);
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
    throw new RunRefusedError(
      'run.incompatible',
      runId,
      `Run ${runId} was launched from ${entrypoint}, which no longer exists: the checkout moved or the file was deleted. Fork a new run from the new location with workflow execute FILE --fork-from ${runId}.`,
      { storedEntrypoint: entrypoint, reason: 'entrypoint_missing' },
      { cause: error },
    );
  }
}

/** Whether a directory checkpoint or a legacy flat checkpoint exists for the run. */
async function hasCheckpoint(stateDir: string, runId: string): Promise<boolean> {
  for (const path of [
    join(runDirectory(stateDir, runId), 'run.json'),
    legacyRunPath(stateDir, runId),
  ])
    try {
      await lstat(path);
      return true;
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) return true;
    }
  return false;
}

/** The `load.typecheck` message of a `workflow validate` that the durability lint failed. */
function durabilityLintMessage(count: number): string {
  return `Workflow durability lint failed: ${String(count)} finding(s); fix them or add \`// quiet-choir-ignore QCnnn <reason>\` on the line before.`;
}

function hasCheckpointError(error: unknown, seen = new Set<unknown>()): boolean {
  if (!(error instanceof Error) || seen.has(error)) return false;
  seen.add(error);
  return (
    error instanceof CheckpointError ||
    hasCheckpointError(error.cause, seen) ||
    (error instanceof AggregateError &&
      error.errors.some((entry: unknown) => hasCheckpointError(entry, seen)))
  );
}
