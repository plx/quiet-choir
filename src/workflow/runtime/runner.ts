import {
  HarnessRegistry,
  answersWithoutProgram,
  reportsByDefault,
  harnessOptions,
  type HarnessAdapters,
  type HarnessConfigurations,
} from './harness-registry.js';
import type { HarnessDeclaration, WorkflowHarnesses } from './harness-model.js';
import type { WorkflowDeclaration } from './child-model.js';
import {
  budgetObservationSchema,
  observeBudget,
  RunBudget,
  RunBudgetExceededError,
  codexCostNotice,
  runBudgetFlag,
  runBudgetSchema,
  type RunBudgetPolicy,
} from './run-budget.js';
import { windowSuspensionMessage } from './rate-limit.js';
import { RunChildren } from './children.js';
import { checkedDefinition, describeWorkflow } from './definition.js';
import { DecisionError } from './decision-error.js';
import type { DecisionProviderConfiguration } from './decision-model.js';
import type { DecisionResult } from './decision-protocol.js';
import {
  DecisionProviders,
  checkedDecisionConfigurations,
  prepareDecision,
  type DecisionFixture,
  type PreparedDecision,
} from './decisions.js';
import { agentUsageSchema, normalizeUsage } from './usage.js';
import { legacyAttemptKind } from './usage-summary.js';
import {
  mergeOptionsSchema,
  mergeResultIdentitySchema,
  mergeResultSchema,
} from './worktree-schema.js';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { deriveAgentSessionId } from './agent-session.js';
import { agentDiagnosticsSchema } from './agent-stream-schema.js';
import { agentResultIdentitySchema, legacyAgentResultSchema } from './agent-result-schema.js';
import type {
  AgentDiagnostics,
  AgentProgress,
  AgentTranscriptWriter,
} from './agent-stream-model.js';
import { RunWorktrees, type WorktreeLease } from './worktrees.js';
import type { PreparationSettings } from './worktree-preparation.js';
import { effectiveWorktreePolicy } from './worktree-policy.js';
import {
  defaultFiles,
  effectiveConfiguration,
  effectiveEntry,
  type ConfigurationEntry,
  type ConfigurationLayer,
} from './configuration-layers.js';
import { checkHooks, type WorkflowHooks } from './hooks-model.js';
import {
  WorktreeRehearsal,
  unansweredCommandMessage,
  unstubbedStepMessage,
  type RehearsalWorktreeEvent,
} from './worktree-rehearsal.js';
import { isolationIdentity } from './worktree-identity.js';
import { resolveIsolation } from './agent-isolation.js';
import { environmentEdits } from './agent-environment.js';
import {
  commandWorktreeSchema,
  resolveWorktree,
  worktreeChangeSchema,
  worktreeHandleSchema,
  worktreeCreateSchema,
} from './worktree-schema.js';
import type {
  WorktreePolicy,
  MergeOptions,
  MergeResult,
  WorktreeChange,
  WorktreeHandle,
} from './worktree-model.js';
import type {
  ReadFileOptions,
  FileStepError,
  ReadFileResult,
  WriteFileResult,
  WriteFileOptions,
} from './file-model.js';
import { FileEffectError } from './file-error.js';
import {
  fileTarget,
  fileDigest,
  snapshotFile,
  contained,
  replaceFile,
  readFileOptionsSchema,
  writeFileOptionsSchema,
  readFileResultSchema,
  writeFileResultSchema,
} from './files.js';
import { executeCommand, liveIsolationMessage, prepareExec, processRequest } from './exec.js';
import { execIdentityKey, type InternalExecIdentity } from './exec-identity.js';
import { isCompleteResult } from './exec-output.js';
import { execResultIdentitySchema, execResultSchema } from './exec-schema.js';
import { recordInnerCommands } from './inner-commands.js';
import { createStepExec, type StepExecDependencies, type StepExecHandle } from './step-exec.js';
import { ExecError, failureAroundCommand } from './exec-error.js';
import type {
  Command,
  ExecOptions,
  ExecResult,
  ExecFunction,
  ExecStepError,
  ProcessRunner,
} from './exec-model.js';
import { prepareLegacyReplay } from './legacy.js';
import { RunActivity } from './activity.js';
import { FileRunStore, type RunStore } from './run-store.js';
import { RunQuestions } from './questions.js';
import { observePoll, type AnyPollSource } from './poll-command.js';
import { clockNow, systemClock } from './clock.js';
import type {
  WorkflowClock,
  PendingOperation,
  WaitSources,
  WaitOutcome,
  PollOptions,
  CommandPollOptions,
  PollCallOptions,
  PollReadonly,
  PollResult,
  PollOutcome,
  SignalOutcome,
  DeadlineOutcome,
} from './wait-model.js';
import { pendingOperations } from './inbox.js';
import { approvalSchema, mergeLaunch, workflowLaunchOptionsSchema } from './question-schema.js';
import type { AskOptions, WorkflowLaunchOptions } from './question-model.js';
import { RunObservations, errorStack, requestSummary } from './observability.js';
import type { PhaseOptions, RequestSummary, RunEvent } from './observability-model.js';
import {
  acceptedReplayDivergence,
  acceptedReplayRefusal,
  disposableRunCopy,
  isPreflightProbe,
  preflightProbe,
  preflightRunOptions,
  recordAcceptedReplayDivergence,
} from './accepted-replay-preflight.js';
import {
  isValidRunId,
  ReplayDivergenceError,
  ReplaySkippedError,
  runIdMessage,
  RunInterruptedError,
  RunRefusedError,
  StepIdentityChangedError,
  WorkflowRunError,
  type AcceptedReplayDivergence,
} from './run-errors.js';
import { missingRunError, unreadableRunError } from './read-required-run.js';
import type { ProcessSupervisor } from '../../processes/supervisor.js';
import { OrphanProcessesError } from './process-registry.js';
import type {
  AnswerBy,
  ErrorKind,
  HarnessInvocation,
  HarnessMetadata,
  HarnessResponse,
  InstructionSource,
} from './model.js';
import {
  resolveAgentLimiter,
  type AgentLimiter,
  type AgentPermit,
  type AgentLimits,
  type AgentLimiterSnapshot,
} from './agent-limiter.js';
import { snapshotImages } from './images.js';
import { idleTimeoutError, profileLimitError } from './profile-diagnostics.js';
import {
  resolveCapabilities,
  elevatedRoleNames,
  publicCapabilityManifest,
  grantsSchema,
  profileGrantDigest,
  requireGrant,
  resolveProfileCall,
  validateProfileOverrides,
} from './profiles.js';
import { isRunWideGrant } from './access-class.js';
import type { ProfileOverride, ResolvedRole, RoleRequest } from './profiles-model.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdir, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  canonicalCwd,
  compareResume,
  workflowSnapshot,
  type WorkflowCodeOptions,
} from './compatibility.js';
import { oldFormatMessage, recordedEngine } from './engine.js';
import { loadFork, pinnedFork, reuseCandidate, validateFork } from './fork.js';
import type { ForkOptions, ResumeCheck } from './replay-model.js';
import { assertSynchronous, schemaJson } from './schema.js';

import { z } from 'zod';

import { CheckpointError, checkpointError, errorCode, withCheckpointErrors } from './checkpoint.js';
import { resolveStateDir } from './paths.js';
import { launchPolicyFlags, workflowArgv, type CommandLauncher } from './commands.js';
import {
  agentIdentity,
  stepIdentity,
  validateStepId,
  duplicateStepId,
  stepId,
  type StepIdentity,
} from './identity.js';
import {
  agentLimitKeys,
  resolvePolicy,
  matchesStepGlob,
  validatePolicy,
  type AttemptPolicy,
  type PolicyOverride,
} from './policy.js';
import { OperationTracker } from './tracking.js';
import {
  answerBySchema,
  optionData,
  reviewOptionProblem,
  validateAgentOptions,
} from './options.js';
import { ReportGate } from './report-gate.js';
import {
  forgetConversations,
  keepConversation,
  recoverUsage,
  startConversation,
  type ConversationCall,
} from './agent-conversation.js';
import {
  captureFailed,
  goesOn,
  keptSessions,
  lastSession,
  whyNotKept,
} from './continue-session.js';
import { keepPrivate } from './conversation-files.js';
import { resolveReview, reviewCall, reviewUsage, type ReviewedCommits } from './review.js';
import type { Review, ReviewTarget, ReviewingAgentClient } from './review-model.js';
import { reviewAnswerSchema, reviewIdentityVersion, reviewSchema } from './review-schema.js';
import { WorktreeGit } from '../../worktrees/git.js';
import {
  reportObstacle,
  sameButForSchema,
  savedReport,
  savedReports,
  spendReport,
  takeUpReport,
  type SavedReport,
} from './saved-report.js';
import { promptRoots } from '../prompts/check.js';
import { promptOptionsAsText, promptTemplateOf } from '../prompts/prompt.js';
import { HarnessError, boundedResponse, harnessEvidence } from './harness-error.js';
import { CancelledError, FailureOrigins, errorMessage, rememberedError } from './fan-out.js';
import { createMap, settledMapChange } from './map.js';
import { failedByStop } from './settled-outcome.js';
import { settledTemplateWarnings } from './settled-templates.js';
import { attemptSignal, ExecutionScopes, type ScopeState } from './scopes.js';
import { callbackLimit } from './callback-limit.js';
import { NameScopes } from './names.js';
import { bindContext, type DecideCall } from './context.js';
import { bindAgent, bindRole, roleOf, type BindHooks } from './bound-agent.js';
import { rosterReader } from './roster.js';
import {
  execStepError,
  fileStepError,
  stepError,
  errorKind,
  failedBeforeSession,
  rootCauseKind,
  throwOnProblem,
  type AttemptEnd,
} from './step-error.js';
import {
  failedStepAdvice,
  stepAgentAttemptLimit,
  stepSessionRefusal,
  type SessionDefinition,
} from './step-sessions.js';
import { readRateLimit } from './rate-limit.js';
import { mergeRefusalFields } from './merge-refusal.js';
import { stepEventError } from './step-event-error.js';
import {
  ConfigurationError,
  GrantRequiredError,
  removedProfileSurface,
  setsOwnKey,
} from './configuration-error.js';
import type { RecoveryCause } from './recovery-hint.js';
import {
  cancelRecord,
  clearRecovery,
  recordHonoredAbort,
  saveRecovery,
} from './run-cancellation.js';
import { harnessConfigRefusal } from './harness-config-decision.js';
import { classifyAttemptFailure } from './attempt-failure.js';
import type { EarlierCheckout, EffectSpec } from './effect-spec.js';
import {
  decideReplay,
  forkReuseValid,
  healedDependents,
  legacyKind,
  replayRefusalMessage,
  type MapItemScope,
  type ReplayInput,
} from './replay-decision.js';
import { digest, jsonValue } from './json.js';
import { forkInputError, prepareInput } from './prepare-input.js';
import { recordWarnings } from './record-warnings.js';
import { summarizeDecisionStep, type DecisionStepSummary } from './decision-summary.js';
import type {
  AgentClient,
  ErrorMode,
  EffectResult,
  Settled,
  AgentOptions,
  AgentResult,
  AgentUsage,
  ClaudeOptions,
  CodexOptions,
  Harness,
  HarnessRequest,
  HarnessRequestInput,
  JsonValue,
  JsonInput,
  StepContext,
  StepDefinition,
  WorkflowContext,
  WorkflowDefinition,
} from './model.js';
import {
  hasRecordedWork,
  hasTerminalOutcomes,
  instructionSourceSchema,
  isTerminalStep,
  recordItems,
  recordTerminalFailure,
  refuseRecordSchemaDrift,
  SUPPORTED_SCHEMA_REVISION,
  type RunRecord,
  type StepMapItem,
  type StepRecord,
  type AttemptRecord,
  withProjectInstructions,
} from './store.js';

export { ConfigurationError } from './configuration-error.js';

/** Unawaited notifications: step transitions follow persistence; admission events are live. */
export type WorkflowEvent = {
  /** Inline child frame, or null/absent for the root workflow. */
  readonly frame?: string | null;
  /** Bounded native activity for live agent.progress events. */
  readonly progress?: AgentProgress;
  /** Native model, or null when unknown. */
  readonly model?: string | null;
  /** Native CLI version, or null when unknown. */
  readonly cliVersion?: string | null;
  /** Attempt outcome after local output validation. */
  readonly outcome?: 'completed' | 'failed' | 'cancelled';
  /**
   * Monotonic duration of the attempt on agent.finished, in milliseconds, including any admission
   * wait: the same value as the step's `attemptHistory[].durationMs`. It is not
   * `diagnostics.durationMs`, which is the duration the native CLI reported.
   */
  readonly durationMs?: number | null;
  /** Extensible bounded native evidence on agent.finished. */
  readonly diagnostics?: AgentDiagnostics;
  /**
   * The step's warnings (such as `no-tool-use`) on a completed agent.finished, when any, and on
   * run.started what the run's cost cap does not cover.
   */
  readonly warnings?: readonly string[];
  /**
   * The prompt name on agent.finished when the call's `prompt` was a rendered `Prompt`, as in the
   * attempt's request summary (ADR 0064 section 5); absent for a string prompt.
   */
  readonly promptTemplate?: string;
  /** Reported usage on step.completed and live agent.finished; do not sum across event types. */
  readonly usage?: AgentUsage;
  /**
   * The compact summary of a completed decision step on its step.completed event: provider,
   * requested and served model, each question's kind and headline answer, and usage. The same
   * value `workflow inspect` lists as `steps[].decision`; absent for every other step.
   */
  readonly decision?: DecisionStepSummary;
  /** Observed native session, or predicted Claude ID on early live notifications; absent on replay. */
  readonly sessionId?: string | null;
  /** On agent.started, the attempt whose session this one goes on with; absent for a new session. */
  readonly continues?: number;
  /** ISO notification time. */
  readonly at: string;
  /** Body execution number within the run. */
  readonly execution: number;
  /** Observational phase, when known. */
  readonly phase?: string | null;
  /** Expected phase step count. */
  readonly total?: number | null;
  /** User-supplied log data. */
  readonly data?: JsonValue;
  /** An earlier execution already persisted this occurrence. */
  readonly replayed?: boolean;
  /** Provider requesting or receiving admission, present on agent events. */
  readonly harness?: string;
  /** Reserved slots by harness, present on agent events. */
  readonly inFlight?: AgentLimiterSnapshot['inFlight'];
  /** Waiting requests at this notification; immediate admission can report zero. */
  readonly queued?: number;
  /** Zero at the request notification; monotonic queue duration on admission. */
  readonly waitedMs?: number;
  /** Replay divergence diagnosis, when relevant. */
  readonly message?: string;
  /**
   * The step's error text on `step.failed` and `step.settled`: one line, no stack, at most 500
   * code points (a cut message ends with `…`). Absent when the message is empty. The full text and
   * stack stay in the run record and `inspect`.
   */
  readonly error?: string;
  /**
   * The failure kind the runtime recorded, for the event line's `errorKind` and `retryable`. On
   * `step.failed` it is the failed attempt's kind, or null when none was recorded. On `run.failed`
   * that names a root effect it is the root cause's kind. Absent on every other event.
   */
  readonly errorKind?: ErrorKind | null;
  /** Terminal or later recorded steps not yet visited before a live effect. */
  readonly skippedStepIds?: readonly string[];
  /** Failed step whose recovery could change a previously observed branch. */
  readonly healedStepId?: string;
  /** Owning execution. */
  readonly runId: string;
  /** Total persisted attempts for this effect. */
  readonly attempt: number;
} & (
  | {
      /** Full durable effect ID. */
      readonly stepId: string;
      /** Step transition or live admission notification. */
      readonly type:
        | 'step.started'
        | 'step.waiting'
        | 'wait.opened'
        | 'step.completed'
        | 'step.replayed'
        | 'step.failed'
        | 'step.cancelled'
        | 'step.settled'
        | 'step.redefined'
        | 'step.superseded'
        | 'step.reused'
        | 'replay.divergence'
        | 'agent.queued'
        | 'agent.admitted'
        | 'agent.started'
        | 'agent.progress'
        | 'agent.finished';
    }
  | {
      /** Root effect for a failed run, or the wait ID for `wait.tolerated`; otherwise null. */
      readonly stepId: string | null;
      /**
       * Run lifecycle, phase, or log notification, or `wait.tolerated` after a poll error that
       * `onError` tolerated was saved.
       */
      readonly type: RunEvent['type'];
    }
  | {
      /** Child lifecycle notifications refer to their frame rather than a leaf effect. */
      readonly stepId: null;
      /**
       * Inline invocation lifecycle after its frame checkpoint. `child.settled` reports an
       * `onError: 'return'` frame whose failure was saved as its outcome (a settled success reports
       * `child.completed`). `child.superseded` follows `run.completed` for each unfinished frame the
       * completed run no longer invoked. `child.redefined` precedes `child.started` when an
       * unfinished frame was invoked under a changed name, version, input or schemas; its message
       * names the replaced and the new identity.
       */
      readonly type:
        | 'child.started'
        | 'child.redefined'
        | 'child.completed'
        | 'child.failed'
        | 'child.settled'
        | 'child.superseded';
    }
);

/** A completed run with its output type inferred from the workflow definition. */
export type WorkflowRun<TOutput> = RunRecord & {
  /** Successful, durably committed completion. */
  readonly status: 'completed';
  /** Final validated output, inferred from the workflow schema. */
  readonly output: TOutput;
  /**
   * The record's persisted policy, replay, harness, worktree and wait warnings plus
   * invocation-only cleanup warnings, returned after a persisted completion and when a completed
   * run is re-read.
   */
  readonly warnings?: readonly string[];
};

/** A run released its ownership while waiting for external answers. */
export type SuspendedRun = RunRecord & {
  /** Durable external wait, not a workflow failure. */
  readonly status: 'suspended';
  /** A suspended run has no workflow output. */
  readonly output: null;
  /** Self-describing question presentation and answer commands. */
  readonly pending: readonly PendingOperation[];
  /** Resume argument vector, or null for embedded runs without a stored entrypoint. */
  readonly resumeCommand: readonly string[] | null;
  /** Invocation and replay diagnostics. */
  readonly warnings?: readonly string[];
};

/** The runner either completes or releases ownership for an external wait. */
export type WorkflowResult<TOutput> = WorkflowRun<TOutput> | SuspendedRun;

/** Narrow a result where suspension is unexpected; never call this inside a workflow body. */
export function assertCompleted<T>(result: WorkflowResult<T>): asserts result is WorkflowRun<T> {
  if (result.status !== 'completed')
    throw new Error(
      `Run ${result.id} is suspended with ${String(result.pending.length)} pending waits.`,
    );
}

/** Explicit dependencies and execution policy for a workflow run. */
export interface RunOptions extends WorkflowCodeOptions {
  /** Sticky inline nesting limit, default 8; root depth is zero and zero prohibits new children. */
  readonly maxChildDepth?: number;
  /** Sticky reported-cost threshold for new agent attempts; null clears it. In-flight calls can overshoot. */
  readonly maxRunCostUsd?: number | null;
  /** Sticky cap on locally admitted agent attempts across resumes; null clears it. */
  readonly maxRunAgentAttempts?: number | null;
  /**
   * Sticky subscription-window gate, 0 to 1; null clears it. A new agent attempt is refused while
   * its harness's latest recorded rate-limit window reports at least this utilization; the run then
   * suspends until the window resets, or fails when the reset is unknown (ADR 0053).
   */
  readonly maxWindowUtilization?: number | null;
  /**
   * Sticky limit on the sessions one agent step may start with an unchanged definition, over all
   * executions; default 3, null switches it off. A call's `retry.maxAttempts` above it wins. While
   * the limit is 3 or less, two equal failures in a row stop the step too. A step without a session
   * left fails the run before it spends anything. A changed prompt, schema, model or effort starts a
   * new count, and so does raising the limit that ended the last session. An accepted code change
   * starts a new count of equal failures only (ADR 0025).
   */
  readonly maxStepAgentAttempts?: number | null;
  /**
   * Runtime-owned checkout cache and dependency provisioning policy. Each field that is not
   * undefined replaces the same field of the root definition's `worktrees`.
   */
  readonly worktrees?: WorktreePolicy;
  /**
   * Commands that the runtime runs at fixed moments, such as `npm ci` in every new checkout. A hook
   * that is set here, also to `null`, replaces the same hook of the root definition's `hooks`.
   */
  readonly hooks?: WorkflowHooks;
  /**
   * What the CLI read and was told about new checkouts. The runtime adds the layers of the
   * definition and of these options; `runWorkflow` never looks for a file.
   *
   * @internal
   */
  readonly configuration?: {
    /** The project file and the flags. */
    readonly layers?: readonly ConfigurationLayer[];
    /**
     * Whether this run, or the run that a dry run stands for, uses a fixture harness for every
     * agent call that no named harness takes. Without it, `RunOptions.harness` says so.
     */
    readonly fixture?: boolean;
    /**
     * Resolves to the time of the approval of a project command, or rejects with a
     * {@link ConfigurationError} that has the whole message. Without it such a command is refused.
     */
    readonly checkApproval?: (entry: ConfigurationEntry, gitDirectory: string) => Promise<string>;
    /** Shows the operator one line while the run works. */
    readonly notice?: (message: string) => void;
  };
  /**
   * Process integration for worktree Git (provisioning, snapshots, merges), for what prepares new
   * checkouts (the copying of ignored files and the hooks) and for the Git that resolves a review's
   * target, always, and for commands when `execRunner` is unset; the core never spawns. Under
   * `rehearsal` it serves only read-only Git (the `git rev-parse` that resolves a synthesized base,
   * `git --version`, a `git status` of the source checkout, a merge target's `git check-ref-format`,
   * `git worktree list` and `git symbolic-ref -q`, a review target's `git merge-base`, and
   * configuration reads), a merge preview's `git merge-tree`,
   * `git commit-tree` and `git var` against a temporary object directory, plus a command declared
   * `live: true`; every other Git command of a worktree effect is refused before it reaches the
   * runner.
   */
  readonly processRunner?: ProcessRunner;
  /**
   * Process integration for every command: durable `ctx.exec` and `ctx.exec.json` (including
   * `guardFile`'s helper commands), a `ctx.step` callback's or poll observer's `context.exec`, and
   * each check of a command poll. Defaults to `processRunner`. Worktree Git never uses it. Under
   * `rehearsal`, a command declared `live: true` uses `processRunner` instead, and a command with a
   * `worktree` fails when this is unset. The CLI sets it to answer commands from fixture exec
   * rules, and under `--dry-run` to the rehearsal's synthesizing runner.
   */
  readonly execRunner?: ProcessRunner;
  /** Wall clock and cancellable timer used by now, waits, and legacy sleeps. */
  readonly clock?: WorkflowClock;
  /** Suspend when quiescent by default; block keeps waits in this process. Waits due within one second stay live. */
  readonly waitMode?: 'suspend' | 'block';
  /** Optional storage implementation; defaults to private local journal files. */
  readonly store?: RunStore;
  /**
   * Optional entrypoint metadata supplied by the CLI or embedder for resume by ID. It replaces the
   * recorded launch, except that an absent `policy` keeps the recorded policy (a `LaunchPolicy`
   * replaces it and `null` clears it), as an omitted `runBudget` cap does.
   */
  readonly launch?: WorkflowLaunchOptions;
  /**
   * Program words that start the emitted `resumeCommand`, each `answerCommand` and the
   * `workflow unlock` command in a `run.locked` refusal's message and `details.next`, such as
   * `[process.execPath, '/abs/bin/run.js']`. Defaults to `['quiet-choir']`. Emitted commands are
   * computed per call and never saved in the record.
   */
  readonly commandLauncher?: CommandLauncher;
  /** Stop identity-confirmed children of a dead/released owner before acquiring its lock. */
  readonly killOrphans?: boolean;
  /** Orphan recovery TERM grace, defaults to 3000ms; configure live calls on CliHarness separately. */
  readonly killGraceMs?: number;
  /** Optional live ownership controller for an embedder's second-signal handler. */
  readonly processSupervisor?: ProcessSupervisor;
  /** Run-wide live invocation cap, limits, or shared limiter. Omission uses defaultAgentLimits(). Not sticky or part of identity. */
  readonly agentLimit?: number | AgentLimits | AgentLimiter;
  /** Sticky named limit rules, appended on resume; policyReset clears them as well. */
  readonly profileOverrides?: readonly ProfileOverride[];
  /**
   * Authorize elevated roster entries by name, or the whole run and its children by access class
   * (write, network, exec) or with all; saved across resumes. Names are validated and saved, and named grants pin their capabilities, whether
   * or not the layer is on; they are checked only under `requireGrants`.
   */
  readonly grants?: readonly string[];
  /**
   * Turn on the launch-grant and delegation layer for this run, as the root definition's
   * `requireGrants` does (ADR 0063 §5). Sticky: once a run records it, every resume (and
   * `workflow tick`) keeps it on without repeating it, and it cannot be turned off. A fork is a new
   * run and does not inherit it from its source. `false` or omitted leaves the recorded setting.
   */
  readonly requireGrants?: boolean;
  /** Required stable identifier. Reuse it with resume to continue an execution. */
  readonly runId: string;
  /** Runs container; defaults to QUIET_CHOIR_STATE_DIR, legacy run discovery, or project-specific XDG state. */
  readonly stateDir?: string;
  /** Workflow working directory; defaults to process.cwd(). */
  readonly cwd?: string;
  /**
   * Untrusted input, parsed once by the workflow schema. When omitted, a resume restores its saved
   * input and a fork its source's; both are refused if the current schema rejects that value or
   * parses it to a different one, and the original input must then be supplied again.
   */
  readonly input?: unknown;
  /** Resume an existing run; new execution refuses to overwrite an existing run. */
  readonly resume?: boolean;
  /** Harness integration. Local-only workflows do not need this dependency. */
  readonly harness?: Harness;
  /** Named adapters take precedence over the legacy catch-all and declared factories. */
  readonly adapters?: HarnessAdapters;
  /** Per-harness operator configuration supplied only to declared adapter factories. */
  readonly harnessConfigurations?: HarnessConfigurations;
  /**
   * Per-provider operator configuration for declared decision providers (ADR 0066), as the CLI's
   * `--harness-config` `decisions.<name>` supplies it: `baseUrl`, `apiKeyEnv` and `defaultModel`,
   * each replacing the provider factory's own value. Validated strictly when the run starts. A
   * `defaultModel` here is the requested model of calls that name none, so it enters their
   * identity.
   */
  readonly decisionConfigurations?: Readonly<Record<string, DecisionProviderConfiguration>>;
  /**
   * Answer every `ctx.decide` attempt in place of the provider transport, as the CLI's fixture and
   * dry-run harnesses do (#652): when set, no provider transport factory is ever called, so no base
   * URL or token is needed. Answers go through the same validation as a live response. A throw,
   * such as an unmatched decision's {@link ConfigurationError}, is fatal configuration: the step is
   * never settled or retried.
   *
   * @internal
   */
  readonly decisionFixture?: DecisionFixture;
  /** Explicitly accept replaying outputs recorded under a different harness kind, including forks. */
  readonly allowHarnessChange?: boolean;
  /**
   * SHA-256 digest of the CLI harness configuration this execution uses, recorded as
   * `harness.configDigest`. When it is supplied on resume and the run last executed under the same
   * harness kind with a different recorded digest, the resume is refused with `run.incompatible`
   * unless {@link RunOptions.allowHarnessConfigChange} is set. Omit it when the configuration is
   * unknown, such as with an embedder's own {@link Harness}: nothing is checked and the field is
   * left out of the record.
   */
  readonly harnessConfigDigest?: string;
  /** Explicitly accept resuming under a `harnessConfigDigest` different from the recorded one. */
  readonly allowHarnessConfigChange?: boolean;
  /** Live rehearsal hooks. Requires a harness whose kind is dry-run; local callbacks otherwise run normally. */
  readonly rehearsal?: {
    /**
     * Replace a selected local callback, file effect or poll observer (by step or wait ID);
     * undefined means execute the original. A replaced poll completes with the output.
     */
    readonly localStep?: (
      stepId: string,
      schema: JsonValue,
    ) =>
      | {
          /** Replacement output, still parsed by the original local-step schema. */
          readonly output: JsonValue;
        }
      | undefined;
    /** Observe original schemas for diagnostics unavailable in JSON Schema. */
    readonly onSchema?: (stepId: string, schema: z.ZodType) => void;
    /**
     * Observe a synthesized worktree effect. An effect with a `worktree` is reported before it
     * starts; `ctx.worktree` and a merge are reported when they complete.
     */
    readonly onWorktree?: (
      event:
        | {
            /**
             * A checkout planned without being created: that of an agent call, a command or a local
             * step with a `worktree`, or the one that a `ctx.worktree` handle names.
             */
            readonly kind: 'isolation';
            /** Fully qualified step ID. */
            readonly stepId: string;
            /** Attempt number. */
            readonly attempt: number;
            /** The base commit a real run would pin, or forty zeros outside a Git working tree. */
            readonly base: string;
            /**
             * `resolved` by a read-only `git rev-parse`, `recorded` by the resumed run (an earlier
             * attempt, or the handle), or a `placeholder` outside a Git working tree.
             */
            readonly baseSource: 'resolved' | 'recorded' | 'placeholder';
            /**
             * Absolute directory the effect is planned in, which the rehearsal never creates: a
             * placeholder, or the recorded path of a handle from the resumed run.
             */
            readonly cwd: string;
            /**
             * What a real run would do first in this checkout, because it would be a new one; it is
             * absent for a checkout that an earlier effect prepared. Nothing of it runs here.
             */
            readonly preparation?: {
              /** What copies ignored files: `waft`, or the text of a command; null for nothing. */
              readonly files: string | null;
              /** The text of the hook `worktree.created`; null without one. */
              readonly hook: string | null;
            };
          }
        | {
            /**
             * A merge: unchanged changes get the no-op integration; captured commits and worktree
             * handles are previewed with the real integration in a temporary object store that
             * is removed when the run ends, so `commit` resolves only during the rehearsal. A merge
             * that recorded its preparation before it failed or was interrupted is previewed from
             * that record, as a real resume continues it; a recorded result's commit is real.
             */
            readonly kind: 'merge';
            /** Fully qualified step ID. */
            readonly stepId: string;
            /** Attempt number. */
            readonly attempt: number;
            /**
             * The previewed integration commit, the target's current commit when nothing was
             * merged, or forty zeros outside a Git working tree.
             */
            readonly commit: string;
            /** Number of merged inputs. */
            readonly inputs: number;
            /** The merge target kind. */
            readonly target: 'ref' | 'checkout' | 'branch';
            /**
             * `resolved` by a read-only `git rev-parse`, `recorded` by the merge's own earlier
             * preparation, or a `placeholder` outside a Git working tree.
             */
            readonly baseSource: 'resolved' | 'recorded' | 'placeholder';
            /** Input commits the preview integrated, in input order, as `MergeResult.merged`. */
            readonly merged: readonly string[];
            /** Inputs that conflicted and the conflicting paths, as `MergeResult.conflicts`. */
            readonly conflicts: readonly {
              readonly commit: string;
              readonly files: readonly string[];
            }[];
          },
    ) => void;
    /**
     * Observe a poll that the rehearsal stopped checking. A rehearsal checks each poll back to back
     * on a virtual clock, without sleeping its interval, up to five checks per wait in this process;
     * a poll still nonterminal after the fifth is reported here once, parks, and the rehearsal then
     * suspends at it, even under `waitMode: 'block'`.
     */
    readonly onPollLimit?: (event: {
      /** The wait's fully qualified step ID. */
      readonly waitId: string;
      /** Rehearsed checks made in this process: the limit, five. */
      readonly checks: number;
    }) => void;
  };
  /** Cancellation signal, forwarded to all active effects. */
  readonly signal?: AbortSignal;
  /**
   * Stop starting work without stopping what runs, as `workflow tick` does at its deadline. Once it
   * aborts, no effect, map or wait starts and no failed attempt is retried. Agent calls and commands
   * whose process has started finish within their own time limits and are saved as usual, and so does
   * a running `ctx.step` callback that has a `timeoutMs`. The signal of any other callback aborts, as
   * does `ctx.signal`. Questions and waits stay parked. When nothing of the run was left out, the run
   * ends as it would have. Otherwise, unless the body fails on a step, the reason decides how it is
   * saved, as for `signal`: abort with a {@link RunInterruptedError} for a `suspended` run that is due
   * at once. `signal` still stops everything, also during a drain.
   */
  readonly drainSignal?: AbortSignal;
  /** Create a new run, reusing completed effects from an immutable source snapshot. */
  readonly forkFrom?: ForkOptions;
  /**
   * Explicitly accept only source/schema changes on resume; local callback identity still applies.
   * The changed body first replays once on a disposable copy of the run, with every unfinished
   * effect synthesized. If it meets a changed completed or settled-failed step, the resume rejects
   * with a bare {@link StepIdentityChangedError}; if it meets a settled map whose items, keys,
   * version or cwd changed (or whose journal predates per-component fingerprints) after an item
   * completed, with a bare {@link SettledMapChangedError}; if it finishes without revisiting a
   * completed step, settled map or completed or settled child frame, with a bare
   * {@link ReplaySkippedError}; and if {@link RunOptions.strictReplay} would stop it, with a bare
   * {@link ReplayDivergenceError}. Either way the run is left unchanged. The refusal holds even when
   * the body catches the error, or a settled boundary (an `onError: 'return'` child or map item)
   * absorbs it, and falls back: the copy records each divergence where it is thrown. A mapper-only
   * map change is accepted. Finished settled-map items and settled child frames keep their outcomes,
   * and an edited prompt template that `source` lists and they may have rendered adds a warning.
   * Top-level code outside effects therefore runs one extra time.
   */
  readonly acceptCodeChange?: boolean;
  /**
   * Fail before a live effect when earlier terminal steps have not been visited, or after a step
   * that had failed now succeeds although later recorded steps may depend on its failure, with a
   * {@link ReplayDivergenceError}. Without it both are only `replay.divergence` warnings.
   */
  readonly strictReplay?: boolean;
  /** Sticky rules appended to saved overrides; later matching values win. */
  readonly policy?: readonly PolicyOverride[];
  /** Discard saved rules before applying this invocation's rules. */
  readonly policyReset?: boolean;
  /** Authorize new model/effort overrides; saved authorization stays with sticky rules. */
  readonly allowModelOverride?: boolean;
  /** Unawaited observer; synchronous throws and promise rejections cannot affect execution. */
  readonly onEvent?: (event: WorkflowEvent) => void | Promise<void>;
}

/**
 * The persisted `mapItems` of a step launched inside these named-map items, or undefined outside
 * every map item.
 */
function recordedMapItems(scopes: readonly MapItemScope[]): StepMapItem[] | undefined {
  return scopes.length === 0
    ? undefined
    : scopes.map(({ item, invocation }) => ({ item, invocation }));
}

function message(error: unknown): string {
  return errorMessage(error);
}

/**
 * How a call's answer comes back, refusing what its harness cannot do. `adapter` is absent for a step
 * that only replays, and when none is configured; no session starts then.
 */
function resolveAnswerBy(
  { name, capabilities }: HarnessDeclaration,
  structured: boolean,
  requested: unknown,
  adapter: Harness | undefined,
): AnswerBy {
  const answerBy = answerBySchema.optional().safeParse(requested);
  if (!answerBy.success) throw new Error("answerBy must be 'report' or 'native'.");
  // A call without a schema has no answer to report, whatever it asks for.
  if (!structured) return 'native';
  const builtIn = name === 'claude' || name === 'codex';
  const tool = capabilities.structuredOutput === 'tool';
  if (answerBy.data === 'report' && !tool && !builtIn)
    throw new Error(
      `Harness ${name} does not support answerBy: 'report'; its adapter must declare structuredOutput: 'tool'.`,
    );
  if (answerBy.data === 'native' && tool)
    throw new Error(`Harness ${name} returns answers only as reports; remove answerBy.`);
  if (answerBy.data !== undefined) return answerBy.data;
  return tool || (builtIn && adapter !== undefined && reportsByDefault(adapter))
    ? 'report'
    : 'native';
}

/** How many tools a program says it refused, when its attempt ended in an error; null is unknown. */
function reportedDenials(error: unknown): number | null {
  if (error instanceof HarnessError && error.permissionDenials !== null)
    return error.permissionDenials;
  const count = harnessEvidence(error)?.diagnostics['permissionDenials'];
  return typeof count === 'number' ? count : null;
}

/**
 * The response of a program that hung, failed or was stopped after a final verdict, or undefined
 * when its error is the outcome. The verdict counts, so the error becomes a warning. Its usage is
 * what the program still told. A cancelled run keeps an accepted answer only: it is finished work.
 */
function endedAfterReport(
  gate: ReportGate,
  error: unknown,
  signal: AbortSignal,
): HarnessResponse | undefined {
  if (!gate.final || error instanceof CheckpointError || signal.reason instanceof CheckpointError)
    return undefined;
  if (signal.aborted && !gate.accepted) return undefined;
  const evidence = harnessEvidence(error);
  const turns = error instanceof HarnessError ? error.turns : null;
  const permissionDenials = reportedDenials(error);
  const cause = message(gate.overdue.aborted ? gate.overdue.reason : error);
  return {
    text: evidence?.rawText ?? '',
    sessionId: evidence?.sessionId ?? null,
    usage: evidence?.usage ?? null,
    ...(evidence === undefined ? {} : { diagnostics: evidence.diagnostics }),
    ...(turns === null ? {} : { turns }),
    ...(permissionDenials === null ? {} : { permissionDenials }),
    warnings: [
      gate.accepted
        ? `The report was accepted, but the program did not end well: ${cause}`
        : `The session was over without an accepted report, and the program did not end well: ${cause}`,
    ],
  };
}

/**
 * Keep the agent's last message as evidence. An attempt whose last report was refused keeps that
 * report instead, because a later schema may accept it (`saved-report.ts`).
 */
function keepResponse(
  attempt: AttemptRecord,
  { rawText, responseTruncated }: ReturnType<typeof boundedResponse>,
): void {
  const { report } = attempt;
  if (report && report.rejected > 0 && !report.accepted && !report.declined) return;
  attempt.response = rawText;
  attempt.responseTruncated = responseTruncated;
}

/**
 * A saved answer as the schema parses it, or undefined when the schema refuses it or cannot check it.
 */
function acceptedAnswer<T>(schema: z.ZodType<T>, value: JsonValue): { output: T } | undefined {
  try {
    const parsed = schema.safeParse(value);
    return parsed.success ? { output: parsed.data } : undefined;
  } catch {
    return undefined;
  }
}

/** The refusal for a non-resume execution onto an ID that already has a run. */
function runExistsRefusal(runId: string, stateDir: string, cause?: unknown): RunRefusedError {
  return new RunRefusedError(
    'run.exists',
    runId,
    `Run ${runId} already exists; use resume or choose a new run ID.`,
    { stateDir },
    cause === undefined ? undefined : { cause },
  );
}

/** Whether a read refused a record this build cannot fully read (schema drift, #375). */
function isRecordSchemaRefusal(error: RunRefusedError): boolean {
  const { details } = error;
  return (
    error.code === 'run.incompatible' &&
    typeof details === 'object' &&
    details !== null &&
    !Array.isArray(details) &&
    details['reason'] === 'record_schema'
  );
}

async function waitUntil(
  timestamp: number,
  signal: AbortSignal,
  clock: WorkflowClock = systemClock,
): Promise<void> {
  signal.throwIfAborted();
  let remaining = timestamp - clockNow(clock);
  while (remaining > 0) {
    await clock.sleep(Math.min(remaining, 2_147_483_647), signal);
    remaining = timestamp - clockNow(clock);
  }
}

/** Await shared `work`, but stop waiting (without cancelling it) once `signal` aborts. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const abort = (): void => {
      reject(signal.reason as Error);
    };
    signal.addEventListener('abort', abort, { once: true });
    void work.then(resolve, reject).finally(() => {
      signal.removeEventListener('abort', abort);
    });
  });
}

/** Transcript close/discard deadline once the invocation settled; matches the process drain scale. */
const transcriptSettleMs = 2000;
/** Step version that identifies ctx.now; see the `now` implementation before changing it. */
const NOW_STEP_VERSION = 'now/1';
/** Step version that identifies ctx.budget, under the same rule as {@link NOW_STEP_VERSION}. */
const BUDGET_STEP_VERSION = 'budget/1';

/**
 * Bound a transcript close/discard so a writer stalled behind a never-settling write cannot hold
 * run ownership forever. On timeout, rejects with code `QUIET_CHOIR_TRANSCRIPT_STALLED`.
 */
function boundedTranscript(
  writer: AgentTranscriptWriter,
  action: 'close' | 'discard',
): Promise<void> {
  const pending = Promise.resolve().then(() => writer[action]());
  // A close that settles after the deadline must not surface later as an unhandled rejection.
  pending.catch(() => undefined);
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(
        Object.assign(
          new Error(
            `Transcript ${action} did not settle within ${String(transcriptSettleMs)}ms of the invocation ending.`,
          ),
          { code: 'QUIET_CHOIR_TRANSCRIPT_STALLED' },
        ),
      );
    }, transcriptSettleMs);
  });
  return Promise.race([pending, deadline]).finally(() => {
    clearTimeout(timer);
  });
}

/** Describe the boundary that aborted `signal`; callers must only pass an aborted signal. */
function cancellationError(signal: AbortSignal, cause: unknown): CancelledError {
  if (signal.reason instanceof CancelledError)
    return new CancelledError(signal.reason.cancelledBy, cause, signal.reason.scope);
  // Only the run controller aborts with another reason: a checkpoint failure or strict replay.
  return new CancelledError(null, cause, 'run');
}

/**
 * Resolve the first observed session ID and never let a later one overwrite it; returns a value
 * the caller assigns back, always a string or explicit null (never left undefined) once anything
 * is observed. A later, differing ID is not discarded: it is recorded as a diagnostic so the
 * evidence survives.
 */
function preserveFirstSessionId(
  record: { sessionId?: string | null; diagnostics?: AgentDiagnostics },
  observed: string | null | undefined,
): string | null {
  const current = record.sessionId;
  if (current === undefined) return observed ?? null;
  if (observed != null && current != null && observed !== current)
    record.diagnostics = { ...record.diagnostics, finalSessionId: observed };
  return current;
}

/**
 * Merge adapter diagnostics over earlier attempt diagnostics, keeping a known `cliVersion` or
 * `model` (for example from version discovery) when the adapter reports it as null (#109).
 */
function mergeDiagnostics(
  prior: AgentDiagnostics | undefined,
  next: AgentDiagnostics | undefined,
): Record<string, JsonValue> {
  const merged: Record<string, JsonValue> = { ...prior, ...next };
  for (const key of ['cliVersion', 'model'])
    if (merged[key] === null && prior?.[key] != null) merged[key] = prior[key];
  return merged;
}

/** The agent.finished `promptTemplate` field from an attempt's request summary, when it has one. */
function promptTemplateField(request: RequestSummary | null | undefined): {
  readonly promptTemplate?: string;
} {
  return request?.promptTemplate === undefined ? {} : { promptTemplate: request.promptTemplate };
}

/** Whether an agent call could use a tool: Claude with an explicitly empty tool list cannot. */
function exposesTools(harness: string, options: { readonly tools?: unknown }): boolean {
  return !(harness === 'claude' && Array.isArray(options.tools) && options.tools.length === 0);
}

/** Run or resume a workflow with local, at-least-once durable effects. Throws after saving failures. */
export async function runWorkflow<
  TInput,
  TOutput,
  H extends readonly HarnessDeclaration[],
  TStrict extends boolean,
  TChildren extends readonly WorkflowDeclaration[],
  TName extends string,
>(
  definition: WorkflowDefinition<TInput, TOutput, H, TStrict, TChildren, TName>,
  options: RunOptions,
): Promise<WorkflowResult<TOutput>>;
/**
 * Run or resume a workflow with explicit `<Input, Output, Harnesses>` type arguments. The
 * definition's strictness, children and name widen to the {@link WorkflowDefinition} defaults; the
 * runtime still applies them.
 */
export async function runWorkflow<TInput, TOutput, H extends readonly HarnessDeclaration[]>(
  definition: WorkflowDefinition<TInput, TOutput, H>,
  options: RunOptions,
): Promise<WorkflowResult<TOutput>>;
export async function runWorkflow<
  TInput,
  TOutput,
  H extends readonly HarnessDeclaration[],
  TStrict extends boolean,
  TChildren extends readonly WorkflowDeclaration[],
  TName extends string,
>(
  definition: WorkflowDefinition<TInput, TOutput, H, TStrict, TChildren, TName>,
  options: RunOptions,
): Promise<WorkflowResult<TOutput>> {
  if (!isValidRunId(options.runId)) throw new Error(runIdMessage);
  if (!definition.name.trim() || !definition.version.trim())
    throw new Error('Workflow name and version must be nonempty.');
  if (options.launch) workflowLaunchOptionsSchema.parse(options.launch);
  if (options.hooks !== undefined) checkHooks(options.hooks);
  const registry = new HarnessRegistry(options);
  const decisionProviders = new DecisionProviders(
    checkedDecisionConfigurations(options.decisionConfigurations),
    options.decisionFixture,
  );
  registry.definitions(definition);
  let harnessKind = registry.kind(checkedDefinition(definition));
  if (typeof harnessKind !== 'string' || !harnessKind.trim() || harnessKind.length > 100)
    throw new Error('Harness kind must be a nonempty string of at most 100 characters.');
  // 'none' marks a run with no agent outputs, which any harness may adopt without authorization.
  if (options.harness && harnessKind === 'none')
    throw new Error("Harness kind 'none' is reserved for runs without a harness adapter.");
  if (options.rehearsal !== undefined && harnessKind !== 'dry-run')
    throw new Error('Rehearsal hooks require a dry-run harness.');
  if (
    options.harnessConfigDigest !== undefined &&
    !/^[a-f0-9]{64}$/u.test(options.harnessConfigDigest)
  )
    throw new Error('harnessConfigDigest must be a lowercase hex SHA-256 digest.');
  const incomingBudget = runBudgetSchema.partial().parse({
    ...(options.maxRunCostUsd === undefined ? {} : { maxRunCostUsd: options.maxRunCostUsd }),
    ...(options.maxRunAgentAttempts === undefined
      ? {}
      : { maxRunAgentAttempts: options.maxRunAgentAttempts }),
    ...(options.maxWindowUtilization === undefined
      ? {}
      : { maxWindowUtilization: options.maxWindowUtilization }),
    ...(options.maxStepAgentAttempts === undefined
      ? {}
      : { maxStepAgentAttempts: options.maxStepAgentAttempts }),
  });
  const incomingChildDepth = z
    .number()
    .int()
    .nonnegative()
    .max(Number.MAX_SAFE_INTEGER)
    .optional()
    .parse(options.maxChildDepth);
  checkedDefinition(definition);
  // Children and prompt sets are checked before the body runs (ADR 0026, ADR 0064 section 3).
  const declaredPromptRoots = new Set(
    definition.children !== undefined || definition.prompts !== undefined
      ? promptRoots(describeWorkflow(definition))
      : [],
  );
  const limiter = resolveAgentLimiter(options.agentLimit);
  // requiredGrants is recomputed once the record shows whether a resumed run opted in.
  let capabilities = resolveCapabilities(definition);
  const incomingProfiles = validateProfileOverrides(options.profileOverrides ?? [], capabilities);
  const incomingGrants = grantsSchema.parse(jsonValue(options.grants ?? []));
  for (const grant of incomingGrants)
    if (!isRunWideGrant(grant) && !Object.hasOwn(capabilities.profiles, grant))
      throw new Error(`Unknown grant: ${grant}.`);
  const incomingPolicy = validatePolicy(options.policy ?? [], options.allowModelOverride ?? false);
  if (options.forkFrom !== undefined && options.resume)
    throw new Error('forkFrom creates a new run and cannot be combined with resume.');
  if (options.acceptCodeChange && !options.resume)
    throw new Error('acceptCodeChange requires resume.');
  const fork = options.forkFrom === undefined ? undefined : validateFork(options.forkFrom);
  const cwd = await canonicalCwd(options.cwd);
  const clock = options.clock ?? systemClock;
  if (typeof clock.now !== 'function' || typeof clock.sleep !== 'function')
    throw new Error('Workflow clock requires now and sleep methods.');
  clockNow(clock);
  if (options.waitMode !== undefined && !['suspend', 'block'].includes(options.waitMode))
    throw new Error('waitMode must be suspend or block.');
  const stateDir = options.store?.stateDir ?? resolveStateDir(options);
  if (
    options.store?.stateDir !== undefined &&
    options.stateDir !== undefined &&
    resolveStateDir(options) !== options.store.stateDir
  )
    throw new Error('RunOptions.stateDir must match the bound RunStore stateDir.');
  const snapshot = workflowSnapshot(definition, options);
  const { fingerprint } = snapshot;
  if (
    options.killGraceMs !== undefined &&
    (!Number.isSafeInteger(options.killGraceMs) ||
      options.killGraceMs < 1 ||
      options.killGraceMs > 2_147_483_647)
  )
    throw new Error('killGraceMs must be an integer from 1 to 2147483647.');
  const storage = await (options.store ?? new FileRunStore(stateDir))
    .open(options.runId, {
      ...options,
      cwd,
      probeOwner: options.rehearsal === undefined,
    })
    .catch(async (cause: unknown) => {
      if (cause instanceof RunRefusedError || options.signal?.aborted) throw cause;
      if (errorCode(cause) !== undefined)
        throw await checkpointError(
          'lock',
          stateDir,
          options.runId,
          cause,
          `Could not acquire run ${options.runId} lock`,
        );
      throw unreadableRunError({ stateDir, runId: options.runId }, cause);
    });
  const controller = new AbortController();
  const abort = (): void => {
    controller.abort(new CancelledError(null, options.signal?.reason));
  };
  options.signal?.addEventListener('abort', abort, { once: true });
  if (options.signal?.aborted) abort();
  // What a cancellation aborts. A drain aborts only `signal`, which stands for starting new work.
  const { signal: running } = controller;
  const draining = new AbortController();
  const drain = (): void => {
    draining.abort(new CancelledError(null, options.drainSignal?.reason));
  };
  options.drainSignal?.addEventListener('abort', drain, { once: true });
  if (options.drainSignal?.aborted) drain();
  const signal =
    options.drainSignal === undefined ? running : AbortSignal.any([running, draining.signal]);
  /** Why the caller stopped the run, if it did; `signal` can follow a drain and outranks it. */
  const callerStop = (): { readonly reason: unknown } | undefined =>
    [options.signal, options.drainSignal].find((candidate) => candidate?.aborted);
  const checkpointProblems: CheckpointError[] = [];
  let savedFailure: RunRecord | undefined;
  async function executeOwned(): Promise<WorkflowResult<TOutput>> {
    let existing: RunRecord | undefined;
    try {
      existing = await storage.read();
    } catch (error) {
      // FileRunStore refuses a record this build cannot fully read before any write. Resume keeps
      // that upgrade refusal; a non-resume execution reports the drifted run as existing, since
      // the refusal is only raised after the record's JSON was found and parsed.
      if (error instanceof RunRefusedError) {
        if (!options.resume && isRecordSchemaRefusal(error))
          throw runExistsRefusal(options.runId, stateDir, error);
        throw error;
      }
      throw unreadableRunError({ stateDir, runId: options.runId }, error);
    }
    if (existing && !options.resume) throw runExistsRefusal(options.runId, stateDir);
    if (!existing && options.resume)
      throw await missingRunError({ stateDir, runId: options.runId });
    if (existing && ![1, 6, 7].includes(existing.formatVersion))
      throw new RunRefusedError(
        'run.incompatible',
        options.runId,
        oldFormatMessage(existing.formatVersion),
        { formatVersion: existing.formatVersion },
      );
    // A custom RunStore's record gets the same schema-revision refusal as FileRunStore's.
    if (existing) refuseRecordSchemaDrift(existing);
    const forkStateDir =
      fork === undefined
        ? undefined
        : await canonicalCwd(fork.stateDir === undefined ? stateDir : resolve(cwd, fork.stateDir));
    if (fork?.runId === options.runId && forkStateDir === (await canonicalCwd(stateDir)))
      throw new RunRefusedError(
        'run.incompatible',
        options.runId,
        'A fork must use a different target checkpoint.',
      );
    let forkSource =
      fork && forkStateDir ? await loadFork(fork.runId, forkStateDir, definition.name) : undefined;
    if (!registry.configured(checkedDefinition(definition)))
      harnessKind = existing?.harness?.kind ?? forkSource?.harness?.kind ?? harnessKind;
    function requireHarnessChange(source: RunRecord | undefined): void {
      // Unlabelled legacy records remain resumable: their historical adapter cannot be inferred.
      // A source that never had an adapter holds no agent outputs, so any harness may adopt it.
      const harnessLess = source?.harness?.kind === 'none' && !source.harness.previousKinds.length;
      if (
        source?.harness &&
        !harnessLess &&
        source.harness.kind !== harnessKind &&
        !options.allowHarnessChange
      )
        throw new RunRefusedError(
          'run.incompatible',
          options.runId,
          `Run ${source.id} used harness ${source.harness.kind}; ${harnessKind} requires --allow-harness-change to reuse its outputs.`,
          { previousKind: source.harness.kind, requestedKind: harnessKind },
        );
    }
    requireHarnessChange(existing);
    requireHarnessChange(forkSource);
    // A kind change is governed by allowHarnessChange alone. Records without a digest (older ones,
    // or an execution with an unknown configuration) stay resumable and adopt the supplied one.
    // Forks are new runs and record their own digest. Tick applies the same rule before it counts
    // a stale recovery, so the rule lives in harness-config-decision.ts.
    const configRefusal = harnessConfigRefusal({
      runId: options.runId,
      previous: existing?.harness,
      requestedKind: harnessKind,
      requestedConfigDigest: options.harnessConfigDigest,
      allowHarnessConfigChange: options.allowHarnessConfigChange ?? false,
    });
    if (configRefusal)
      throw new RunRefusedError(
        'run.incompatible',
        options.runId,
        configRefusal.message,
        configRefusal.details,
      );
    // Parsed once, here: the run gates, the body, the saved record and a fork's differences all use
    // this result. A resume restores its own saved input when the caller omits it, a fork its
    // source's (ADR 0017).
    const input = prepareInput(definition.input, options.input, existing ?? forkSource);
    if (!input.ok && input.origin === 'supplied' && input.reason === 'invalid') throw input.error;
    let compatibility: ResumeCheck | undefined;
    if (existing) {
      compatibility = compareResume(definition, options, cwd, existing, input);
      if (!compatibility.compatible)
        throw new RunRefusedError(
          compatibility.changed.length === 1 && compatibility.changed[0] === 'input'
            ? 'run.input_changed'
            : 'run.incompatible',
          options.runId,
          compatibility.message,
          jsonValue(compatibility),
        );
    }
    // A compatible resume has its input, so only a fresh run or a fork can still be without one.
    if (!input.ok)
      throw input.origin === 'restored' && fork && forkStateDir
        ? forkInputError(options.runId, { runId: fork.runId, stateDir: forkStateDir }, input)
        : input.error;
    const allowModelOverride =
      options.allowModelOverride ??
      (options.policyReset ? false : (existing?.allowModelOverride ?? false));
    const policy = validatePolicy(
      [...(options.policyReset ? [] : (existing?.policy ?? [])), ...incomingPolicy],
      allowModelOverride,
    );
    const profileOverrides = validateProfileOverrides(
      [...(options.policyReset ? [] : (existing?.profileOverrides ?? [])), ...incomingProfiles],
      capabilities,
    );
    // The grant layer (ADR 0063 §5): the root definition's field, this invocation's option, or the
    // sticky run-level flag a resumed record saved. A fork is a new run and reads only the first two.
    const runRequiresGrants = options.requireGrants === true || existing?.requireGrants === true;
    const requireGrants = definition.requireGrants === true || runRequiresGrants;
    capabilities = {
      ...capabilities,
      requiredGrants: requireGrants ? elevatedRoleNames(capabilities, definition) : [],
    };
    const grants = [...new Set([...(existing?.grants ?? []), ...incomingGrants])];
    const grantedProfiles = { ...(existing?.grantedProfiles ?? {}) };
    for (const grant of incomingGrants) {
      const role = capabilities.profiles[grant];
      if (Object.hasOwn(capabilities.profiles, grant) && role)
        grantedProfiles[grant] = profileGrantDigest(role);
    }
    for (const name of capabilities.requiredGrants) {
      const role = capabilities.profiles[name];
      if (!role) continue;
      try {
        requireGrant(role, grants, grantedProfiles);
      } catch (error) {
        // The refusal ends this execution before either later save of the sticky flag. A run that
        // opts in here keeps it, so the printed retry (`--grant P`, without --require-grants) still
        // enforces. Only the flag (with the format stamps any save carries) is saved; grants,
        // policy and the rest of the record stay as they were. A rehearsal or an accepted-replay
        // probe owns a disposable copy, and a fork has no record yet.
        if (
          !(error instanceof GrantRequiredError) ||
          !existing ||
          !runRequiresGrants ||
          existing.requireGrants === true ||
          options.rehearsal !== undefined
        )
          throw error;
        // A legacy (format 1) record cannot be saved without the replay migration, and a failed
        // save keeps nothing, so the retry text then repeats --require-grants instead.
        let kept = false;
        if (existing.formatVersion !== 1) {
          const context = `Could not save run ${existing.id}`;
          existing.formatVersion = 7;
          existing.seq ??= 0;
          existing.engine = recordedEngine();
          existing.schemaRevision = SUPPORTED_SCHEMA_REVISION;
          existing.requireGrants = true;
          existing.updatedAt = new Date().toISOString();
          try {
            await storage.append(existing, { context });
            kept = true;
          } catch (cause) {
            checkpointProblems.push(
              cause instanceof CheckpointError
                ? cause
                : await checkpointError('save', stateDir, existing.id, cause, context),
            );
          }
        }
        if (kept) throw error;
        throw new GrantRequiredError(
          error.profile,
          error.access,
          error.classOnly,
          true,
          error.unrecognizedTools,
        );
      }
    }
    const matchedPolicy = new Set<number>();
    const legacyReplay = existing?.formatVersion === 1;
    const migrating = existing !== undefined && existing.formatVersion !== 7;
    const engine = recordedEngine();
    const engineChanged =
      existing !== undefined &&
      (existing.engine?.quietChoir !== engine.quietChoir ||
        existing.engine.node !== engine.node ||
        existing.engine.zod !== engine.zod ||
        existing.engine.tsx !== engine.tsx);
    // #215: every gate above has passed and nothing has touched `existing` yet. An accepted replay
    // that would meet a changed completed step, a settled map changed beyond its mapper (#303), skip
    // a completed step, settled map or child frame (#216), or be stopped by the strict replay this
    // resume asks for (#422), is found on a disposable copy of
    // the record read under this lock, and refused before the acceptance is recorded, even when the
    // copy's body catches it (#502). The probe's own nested run carries rehearsal hooks, as does a
    // dry run, which is already a disposable copy.
    if (options.acceptCodeChange && existing && options.rehearsal === undefined) {
      let copy: Awaited<ReturnType<typeof disposableRunCopy>> | undefined;
      let escaped: unknown;
      let preflight: ReturnType<typeof preflightProbe> | undefined;
      try {
        copy = await disposableRunCopy(existing, stateDir);
        preflight = preflightProbe(copy.stateDir);
        await runWorkflow(definition, { ...preflightRunOptions(options), ...preflight.options });
      } catch (error) {
        escaped = error;
      } finally {
        // A temporary directory left behind must not fail the real run.
        await copy?.dispose().catch(() => undefined);
      }
      const change = acceptedReplayDivergence(escaped, preflight?.divergence());
      if (options.signal?.aborted) {
        // The copy may hold an interrupted or cancelled record; the abort belongs to the real run.
        // It ends this execution as the body's catch would (suspended for a marked interruption,
        // otherwise cancelled), but the acceptance stays unrecorded: the fingerprint, codeChanges,
        // output and steps are as they were. A format-1 record cannot be saved without the
        // migration that adopts the changed workflow, so it stays untouched.
        const reason: unknown = options.signal.reason;
        if (existing.formatVersion !== 1) {
          let ended: RunEvent;
          let restore: () => void;
          if (reason instanceof RunInterruptedError) {
            existing.formatVersion = 7;
            existing.seq ??= 0;
            existing.engine = engine;
            existing.schemaRevision = SUPPORTED_SCHEMA_REVISION;
            recordHonoredAbort(existing, reason, clockNow(clock));
            clearRecovery(existing);
            // The lifecycle record the body's catch would add: an execution entry that ends with
            // the interruption and its run event.
            const prior = {
              executions: existing.executions?.slice(),
              events: existing.events?.slice(),
              eventCounts: existing.eventCounts,
              phase: existing.phase,
              errorStack: existing.errorStack,
            };
            ended = new RunObservations(
              existing,
              () => Promise.resolve(),
              () => undefined,
            ).lifecycle('run.suspended', null);
            existing.updatedAt = new Date().toISOString();
            restore = () => Object.assign(existing, prior);
          } else {
            // The same transition `workflow cancel` saves for a run no process owns (ADR 0057).
            // Neither the execution entry nor its event stays in memory, or reaches onEvent,
            // unless saved.
            ({ event: ended, restore } = cancelRecord(existing, reason, {
              cause: (cancelled) => classifyRecoveryCause([reason], cancelled),
              sourceChanged: (compatibility?.changed.length ?? 0) > 0,
            }));
          }
          const suspended = existing.status === 'suspended';
          const context = `Could not save run ${existing.id}`;
          try {
            await storage.append(existing, { context });
            savedFailure = structuredClone(existing);
            try {
              void Promise.resolve(
                options.onEvent?.({
                  ...ended,
                  message: suspended
                    ? `Run interrupted; resumable: ${message(reason)}`
                    : (existing.error ?? ''),
                  attempt: 0,
                  runId: existing.id,
                }),
              ).catch(() => {
                /* Observers do not own outcomes. */
              });
            } catch {
              /* Observers cannot invalidate persisted work. */
            }
          } catch (error) {
            restore();
            checkpointProblems.push(
              error instanceof CheckpointError
                ? error
                : await checkpointError('save', stateDir, existing.id, error, context),
            );
          }
        }
        throw reason;
      }
      // Before savedFailure is set: the caller gets this bare error and the record is untouched.
      if (change) throw acceptedReplayRefusal(change, options.runId);
    }
    if (existing && legacyReplay) prepareLegacyReplay(existing);
    if (existing) {
      existing.formatVersion = 7;
      existing.seq ??= 0;
      existing.engine = engine;
      // Stamped only in memory: the revision reaches disk with the next real save.
      existing.schemaRevision = SUPPORTED_SCHEMA_REVISION;
    }
    const mergedBudget = runBudgetSchema.parse({
      maxRunCostUsd: null,
      maxRunAgentAttempts: null,
      maxWindowUtilization: null,
      ...(options.policyReset ? {} : existing?.runBudget),
      ...incomingBudget,
    });
    // New and resumed records always carry every cap, as an explicit null when unlimited.
    const runBudget: RunBudgetPolicy = {
      ...mergedBudget,
      maxWindowUtilization: mergedBudget.maxWindowUtilization ?? null,
      maxStepAgentAttempts: stepAgentAttemptLimit(mergedBudget),
    };
    const maxChildDepth =
      incomingChildDepth ?? (options.policyReset ? undefined : existing?.maxChildDepth) ?? 8;
    registry.preflight(checkedDefinition(definition), existing ?? forkSource, null);
    {
      // Recorded child frames are preflighted against their own steps by RunChildren, which keeps
      // adapter-free replay of terminal calls. Every declared child the source never reached still
      // needs its adapters before any root effect, on resume and fork as on a fresh run. Recording
      // is tracked per declaration path: a child reached under one parent, or a dynamic child with
      // the same identity, says nothing about the same declaration elsewhere in the tree.
      const frames = (existing ?? forkSource)?.children ?? {};
      const recorded = new Set<string>();
      for (const frame of Object.values(frames)) {
        const path: [string, string][] = [];
        const seen = new Set<object>();
        let current: (typeof frames)[string] | undefined = frame;
        while (current?.declared && !seen.has(current)) {
          seen.add(current);
          path.unshift([current.workflow.name, current.workflow.version]);
          if (current.parent === null) {
            recorded.add(JSON.stringify(path));
            break;
          }
          current = Object.hasOwn(frames, current.parent) ? frames[current.parent] : undefined;
        }
      }
      // Walk declaration paths only while they stay recorded; the first unrecorded path makes its
      // whole declared subtree unrecorded, so that subtree is preflighted once per definition.
      const pending = (definition.children ?? []).map((child) => ({
        child,
        path: [[child.name, child.version]],
      }));
      const unrecorded: NonNullable<typeof definition.children>[number][] = [];
      while (pending.length) {
        const next = pending.pop();
        if (!next) break;
        if (!recorded.has(JSON.stringify(next.path))) {
          unrecorded.push(next.child);
          continue;
        }
        for (const child of next.child.children ?? [])
          pending.push({ child, path: [...next.path, [child.name, child.version]] });
      }
      const preflighted = new Set<object>();
      while (unrecorded.length) {
        const child = unrecorded.pop();
        if (!child || preflighted.has(child)) continue;
        preflighted.add(child);
        registry.preflight(child, undefined, null);
        unrecorded.push(...(child.children ?? []));
      }
    }
    if (
      existing?.status === 'completed' &&
      !options.acceptCodeChange &&
      !legacyReplay &&
      !Object.keys(existing.children ?? {}).length
    ) {
      const output = jsonValue(definition.output.parse(existing.output), 'Workflow output', {
        canonical: false,
      });
      // A grant refusal can save the flag without the manifest, so staleness is read off the
      // manifest itself rather than the flag's previous value.
      const manifestStale =
        runRequiresGrants &&
        !isDeepStrictEqual(
          existing.capabilities?.requiredGrants ?? [],
          capabilities.requiredGrants,
        );
      if (
        migrating ||
        engineChanged ||
        incomingChildDepth !== undefined ||
        Object.keys(incomingBudget).length ||
        incomingPolicy.length ||
        incomingProfiles.length ||
        incomingGrants.length ||
        (runRequiresGrants && existing.requireGrants !== true) ||
        manifestStale ||
        options.policyReset ||
        options.allowModelOverride !== undefined
      ) {
        existing.runBudget = runBudget;
        existing.maxChildDepth = maxChildDepth;
        existing.profileOverrides = profileOverrides;
        existing.grants = grants;
        existing.grantedProfiles = grantedProfiles;
        // The flag turning on changes the manifest's requiredGrants; refresh it whenever it is stale.
        if (manifestStale)
          existing.capabilities = publicCapabilityManifest(capabilities, definition.harnesses);
        if (runRequiresGrants) existing.requireGrants = true;
        existing.policy = policy;
        existing.allowModelOverride = allowModelOverride;
        existing.policyWarnings = [];
        existing.updatedAt = new Date().toISOString();
        await storage.append(existing, { context: 'Could not save completed run metadata' });
      }
      const warnings = recordWarnings(existing);
      return {
        ...existing,
        status: 'completed',
        output: output as TOutput & JsonValue,
        ...(warnings.length ? { warnings } : {}),
      };
    }
    const now = new Date().toISOString();
    const record: RunRecord = existing ?? {
      formatVersion: 7,
      schemaRevision: SUPPORTED_SCHEMA_REVISION,
      seq: 0,
      engine,
      rootCause: null,
      maps: {},
      id: options.runId,
      workflow: { name: definition.name, version: definition.version, ...snapshot },
      cwd,
      input: input.saved,
      output: null,
      status: 'running',
      error: null,
      steps: {},
      createdAt: now,
      // Only a new record gets a generation; an older record keeps createdAt as its own (#371).
      generation: randomUUID(),
      updatedAt: now,
    };
    record.runBudget = runBudget;
    record.maxChildDepth = maxChildDepth;
    delete record.budgetStop;
    const stepLimit = stepAgentAttemptLimit(runBudget);
    // The step whose failure ended the previous execution, if one did: a step that failed there
    // without ending it was handled by the workflow.
    const priorRootStep = existing?.rootCause?.stepId ?? null;
    for (const step of Object.values(record.steps))
      for (const attempt of step.attemptHistory ?? []) {
        // Legacy entries follow the kind they ran under; an ambiguous one is left untouched.
        const legacyKind =
          attempt.request === undefined ? legacyAttemptKind(step, attempt.attempt) : undefined;
        if (
          attempt.status === 'running' &&
          (attempt.integration ||
            attempt.request ||
            legacyKind === 'agent' ||
            legacyKind === 'claude' ||
            legacyKind === 'codex')
        ) {
          attempt.status = 'interrupted';
          attempt.error ??=
            'Agent attempt ended without a durable outcome; usage may be incomplete.';
        }
      }
    const budget = new RunBudget(record, runBudget, clock);
    const sessionSalt = (record.sessionSalt ??= randomUUID());
    if (options.launch) record.launch = mergeLaunch(record.launch, options.launch);
    // Saved with the first record of this execution, and never read back: the next one decides anew.
    // A named adapter beside a fixture harness changes `harnessKind`, but not this.
    const fixtureRun =
      options.configuration?.fixture ?? (options.harness?.kind ?? harnessKind) === 'fixture';
    const configuration = effectiveConfiguration(
      [
        ...(options.configuration?.layers ?? []),
        { source: 'workflow', worktrees: definition.worktrees, hooks: definition.hooks },
        { source: 'options', worktrees: options.worktrees, hooks: options.hooks },
      ],
      { fixture: fixtureRun },
    );
    if (configuration.length) record.configuration = configuration;
    else delete record.configuration;
    const priorHarness = record.harness ?? forkSource?.harness;
    record.harness = {
      kind: harnessKind,
      previousKinds: [
        ...new Set([
          ...(priorHarness?.previousKinds ?? []),
          ...(priorHarness && priorHarness.kind !== 'none' && priorHarness.kind !== harnessKind
            ? [priorHarness.kind]
            : []),
        ]),
      ],
      ...(options.harnessConfigDigest === undefined
        ? {}
        : { configDigest: options.harnessConfigDigest }),
    };
    let templateWarnings: string[] = [];
    if (options.acceptCodeChange && compatibility && compatibility.changed.length > 0) {
      if (options.source) templateWarnings = settledTemplateWarnings(record, options.source);
      (record.codeChanges ??= []).push({
        at: now,
        from: record.workflow.fingerprint,
        to: fingerprint,
        files: [...compatibility.files],
        components: [...compatibility.changed],
      });
      record.workflow = { name: definition.name, version: definition.version, ...snapshot };
    }
    if (legacyReplay)
      record.workflow = { name: definition.name, version: definition.version, ...snapshot };
    if (fork && forkSource && forkStateDir) {
      record.forkedFrom = {
        runId: fork.runId,
        stateDir: forkStateDir,
        sourceDigest: digest(forkSource),
        fingerprint: forkSource.workflow.fingerprint,
        reuse: fork.reuse ?? 'prefix',
        invalidate: [...(fork.invalidate ?? [])],
        differences: [...compareResume(definition, options, cwd, forkSource, input).changed],
        at: now,
        cursor: 0,
        reuseClosed: false,
      };
    } else if (record.forkedFrom) forkSource = await pinnedFork(record.forkedFrom);
    const replayWarnings = (record.replayWarnings = [
      ...(record.forkedFrom?.warning ? [record.forkedFrom.warning] : []),
      ...templateWarnings,
    ]);
    clearRecovery(record);
    const previousTerminal = Object.entries(record.steps)
      .filter(([, step]) => isTerminalStep(step) && step.legacyIdentity === undefined)
      .map(([id, step]) => ({ id, seq: step.seq ?? 0 }));
    // Committed settled maps join the pre-live skip check; their seq shares the step counter.
    const previousTerminalMaps = Object.entries(record.maps ?? {})
      .filter(
        ([, journal]) =>
          journal.status === 'completed' ||
          journal.items.some((item) => item.status === 'completed'),
      )
      .map(([id, journal]) => ({ id, seq: journal.seq ?? 0 }));
    let nextSeq =
      [...Object.values(record.steps), ...Object.values(record.maps ?? {})].reduce(
        (highest, entry) => Math.max(highest, entry.seq ?? 0),
        0,
      ) + 1;
    // The run's settlement counter: each terminal step settlement increments it, and each live
    // launch is stamped with its current value (ADR 0007). Derived like nextSeq, so the record
    // format is unchanged: it starts one past the highest persisted stamp (0 when none), so every
    // launch of this execution strictly exceeds every stamp an earlier execution saved, including
    // the launch of a wait that completed without a settlement. Ties span one execution only.
    let settlements =
      Object.values(record.steps).reduce(
        (highest, step) =>
          Math.max(
            highest,
            step.launchStamp ?? -1,
            step.settleStamp ?? -1,
            step.failureStamp ?? -1,
            ...(step.failureHistory ?? []).flatMap((entry) => [
              entry.launchStamp,
              entry.failureStamp,
            ]),
          ),
        -1,
      ) + 1;
    // Stamps taken when the body requests an effect, before any awaited preparation; read and
    // removed when the effect reaches its record.
    const launchStamps = new Map<string, number>();
    const takeLaunchStamp = (id: string): number => {
      const stamp = launchStamps.get(id) ?? settlements;
      launchStamps.delete(id);
      return stamp;
    };
    const settle = (step: StepRecord): number => {
      settlements += 1;
      step.settleStamp = settlements;
      return settlements;
    };
    // What earlier executions observed; the healed check must not see this run's relaunches.
    const priorSequence = Object.entries(record.steps).map(([id, step]) => ({
      id,
      seq: step.seq ?? 0,
      launchStamp: step.launchStamp,
      mapItems: step.mapItems,
    }));
    const healed = new Set<string>();
    let strictHealedDivergence: ReplayDivergenceError | undefined;
    let divergenceReported = false;
    record.profileOverrides = profileOverrides;
    record.grants = grants;
    record.grantedProfiles = grantedProfiles;
    // Sticky: written only when on, never cleared; the definition's own field is source, not saved.
    if (runRequiresGrants) record.requireGrants = true;
    // The record holds the root manifest, whose profiles name only root registrations.
    record.capabilities = publicCapabilityManifest(capabilities, definition.harnesses);
    record.policy = policy;
    record.allowModelOverride = allowModelOverride;
    record.policyWarnings = [];
    const warnUnmatched = (): void => {
      record.policyWarnings = policy.flatMap((rule, index) =>
        matchedPolicy.has(index)
          ? []
          : [
              `Policy override ${String(index)} (${rule.kind ?? 'any kind'} ${rule.match ?? '**'}) matched no visited step.`,
            ],
      );
    };
    const activity = new RunActivity();
    function save(context = `Could not save run ${record.id}`, durable = true): Promise<void> {
      const finish = activity.begin();
      record.updatedAt = new Date().toISOString();
      return storage
        .append(record, { context, durable })
        .catch(async (error: unknown) => {
          const failure =
            error instanceof CheckpointError
              ? error
              : await checkpointError('save', stateDir, record.id, error, context);
          if (!checkpointProblems.includes(failure)) checkpointProblems.push(failure);
          controller.abort(failure);
          throw failure;
        })
        .finally(finish);
    }
    async function trySave(): Promise<boolean> {
      try {
        await save();
        return true;
      } catch {
        return false;
      }
    }
    const used = new Set<string>();
    // The scope that launched a refused or stopped operation is marked at once. This marks any other
    // scope that awaits it, such as a second map item that shares the step.
    const operations = new OperationTracker((error) => {
      const cause = rememberedError(origins.find(error));
      if (refusals.has(cause)) scopes.markUnfinished(cause as Error);
      else if (signal.aborted && errorKind(cause) === 'cancelled') scopes.markUnfinished();
    });
    const scopes = new ExecutionScopes({ signal, running });
    const names = new NameScopes();
    const origins = new FailureOrigins((error) => errorKind(error) === 'cancelled');
    /** Errors of operations that came after the body had ended. */
    const refusals = new Set<unknown>();
    /** A failed checkpoint write stops the run too, and is never the caller's stop. */
    const stoppedByCaller = (error: unknown, scope: ScopeState): boolean =>
      checkpointProblems.length === 0 && failedByStop(error, scope, origins);
    // A bound agent's bind and call validation errors are authoring errors, as a raw call's are,
    // and a call's fails in an operation launched on its harness, so the tracker owns it.
    const bindHooks = (harness: string): BindHooks => ({
      markFatal: (error) => {
        origins.markFatal(error);
      },
      reject: (id, error) =>
        launch<never>(names.qualify(id), harness, () => {
          throw error;
        }),
    });
    const visitedMaps = new Set<string>();
    // Per body execution, like visitedMaps: numbers repeated invocations of one map prefix.
    const mapInvocations = new Map<string, number>();
    // Per body execution: makes map invocation digests unique to this execution, because ordinals
    // are not stable across executions (#302).
    const executionNonce = randomUUID();
    const maps = (record.maps ??= {});
    // `effect` is the call-site effect kind (the harness for an agent call), or null for a scope,
    // phase, map or child operation; a failure before the step has a record reports it.
    function launch<T>(
      id: string,
      effect: string | null,
      work: () => T | PromiseLike<T>,
      waiting = false,
    ): Promise<T> {
      const effectOperation = effect !== null;
      // Synchronous with the body's request, so a same-tick sibling's later failure stamps after it.
      if (effectOperation) launchStamps.set(id, settlements);
      const finish =
        effectOperation && !waiting
          ? activity.begin()
          : () => {
              activity.touch();
            };
      activity.touch();
      return operations.launch(
        id,
        async () => {
          try {
            assertOpen();
            if (effectOperation) validateStepId(id, names.describe(id));
            return await work();
          } catch (error) {
            if (signal.aborted && errorKind(error) === 'cancelled') scopes.markUnfinished();
            if (
              effectOperation &&
              origins.find(error).stepId === null &&
              !(error instanceof CancelledError) &&
              !(error instanceof CheckpointError)
            ) {
              origins.markFatal(error);
              // No attempt of this effect attributed the error: it was raised outside an attempt.
              origins.remember(error, id, effect, true);
            }
            throw error;
          } finally {
            finish();
          }
        },
        scopes.owners,
        waiting ? () => !questions.waiting(id) : undefined,
      );
    }
    const inEffect = new AsyncLocalStorage<true | 'poll'>();
    let closed = false;
    let observationsClosed = false;
    /**
     * Refuse an operation of a body that has ended. When its scope was stopped too, the refusal is a
     * cancellation: the stop, and not the author, is why the operation comes too late. Otherwise it
     * is fatal, so that no settled map item or child frame saves it as its failure.
     */
    function assertOpen(): void {
      if (!closed) return;
      scopes.markUnfinished();
      scopes.signal.throwIfAborted();
      const refusal = new Error('Workflow is closed; await all workflow operations.');
      refusals.add(refusal);
      origins.markFatal(refusal);
      scopes.markUnfinished(refusal);
      throw refusal;
    }
    const notify = (event: WorkflowEvent): void => {
      try {
        void Promise.resolve(options.onEvent?.(structuredClone(event))).catch(() => {
          /* Observers do not own outcomes. */
        });
      } catch {
        /* Observers cannot invalidate persisted work. */
      }
    };
    const observations: RunObservations = new RunObservations(
      record,
      save,
      (event, replayed) => {
        notify({ ...event, message: event.message ?? '', attempt: 0, runId: record.id, replayed });
      },
      () => children.frame,
    );
    // The accepted-replay probe synthesizes every Git effect.
    const probe = isPreflightProbe(options.rehearsal);
    // Every throw site records its divergence out of band, so the probe's preflight (#502) or a
    // CLI preview (#604) finds one the body catches. Any other run has no recorder.
    const divergence = <E extends AcceptedReplayDivergence>(error: E): E => {
      recordAcceptedReplayDivergence(options.rehearsal, error);
      return error;
    };
    const children: RunChildren = new RunChildren({
      definition: checkedDefinition(definition),
      promptRoots: declaredPromptRoots,
      capabilities,
      grants,
      pins: grantedProfiles,
      overrides: profileOverrides,
      requireGrants,
      maxDepth: maxChildDepth,
      preflight: (owner, frame) => {
        registry.preflight(owner, existing ?? forkSource, frame);
      },
      record,
      names,
      scopes,
      operations,
      origins,
      used,
      visitedMaps,
      isCheckpointFailure: (error) => checkpointProblems.includes(error as CheckpointError),
      failedByStop: stoppedByCaller,
      divergence,
      replayed: (id, step) => {
        replayedStep(id, step);
      },
      isInEffect: () => !!inEffect.getStore(),
      context: () => context,
      launch: (id, work, effect) => launch(id, effect, work),
      save,
      isolatePhase: (body) => observations.isolate(body),
      emit: (type, id, child) => {
        const replaced = type === 'child.redefined' ? child.redefinitions?.at(-1) : undefined;
        notify({
          type,
          frame: id,
          stepId: null,
          at: new Date().toISOString(),
          execution: observations.execution.n,
          runId: record.id,
          attempt: 0,
          message: `${replaced ? `${replaced.workflow.name}@${replaced.workflow.version} -> ` : ''}${child.workflow.name}@${child.workflow.version}: ${child.status}`,
        });
      },
    });
    const emit = (
      type: Exclude<WorkflowEvent['type'], RunEvent['type'] | `child.${string}`>,
      id: string,
      step: StepRecord,
      details: Partial<Omit<WorkflowEvent, 'type' | 'runId' | 'stepId' | 'attempt'>> = {},
    ): void => {
      notify({
        type,
        at: new Date().toISOString(),
        execution: observations.execution.n,
        runId: record.id,
        stepId: id,
        attempt: step.attemptHistory?.at(-1)?.attempt ?? step.attempts,
        phase: step.phase ?? null,
        frame: step.frame ?? children.frame,
        ...details,
      });
    };

    /** The bounded step error for a `step.failed` or `step.settled` event; empty when none. */
    const errorDetail = (step: StepRecord): { error?: string } => {
      const error = stepEventError(step.error);
      return error === undefined ? {} : { error };
    };

    const emitAdmission = (
      type: 'agent.queued' | 'agent.admitted',
      id: string,
      step: StepRecord,
      harness: string,
      waitedMs: number,
    ): void => {
      try {
        emit(type, id, step, { harness, waitedMs, ...limiter.snapshot() });
      } catch {
        /* Custom diagnostics must not leak or invalidate an invocation slot. */
      }
    };

    /** Say once per execution that the run's cost cap does not count Codex sessions. */
    function noteCodexCost(): void {
      if (runBudget.maxRunCostUsd === null || record.harnessWarnings?.includes(codexCostNotice))
        return;
      record.harnessWarnings = [...(record.harnessWarnings ?? []), codexCostNotice];
    }

    /** Reject with the latched run-budget stop once every admitted agent attempt has settled. */
    function refuseAgent(): Promise<never> {
      origins.markFatal(budget.error);
      return budget.refuse();
    }

    /** Why the attempt whose scope `signal` belongs to was stopped (`AttemptRecord.endedBy`). */
    function scopeEnd(signal: AbortSignal): AttemptEnd {
      const reason: unknown = signal.reason;
      if (
        options.signal?.aborted !== true ||
        !(reason instanceof CancelledError) ||
        !Object.is(reason.cause, options.signal.reason)
      )
        return 'other-failure';
      return options.signal.reason instanceof RunInterruptedError ? 'interruption' : 'cancellation';
    }

    /** Tell why a resume starts a session although an accepted report was saved. */
    function noteUnusedReport(id: string, { attempt, accepted }: SavedReport, why: string): void {
      if (accepted)
        replayWarnings.push(
          `Step ${id}: the accepted report of attempt ${String(attempt.attempt)} is not used, because ${why}.`,
        );
    }

    async function budgetAdmission(
      id: string,
      step: StepRecord,
      harness: string,
      signal: AbortSignal,
    ): Promise<{ permit: AgentPermit; finish: () => void }> {
      const refuse = refuseAgent;
      if (budget.check(id, harness)) return refuse();
      const admission = limiter.acquire(harness, AbortSignal.any([signal, budget.signal]));
      emitAdmission('agent.queued', id, step, harness, 0);
      let permit: AgentPermit;
      try {
        permit = await admission;
      } catch (error) {
        if (budget.error) return refuse();
        throw error;
      }
      if (budget.check(id, harness)) {
        permit.release();
        return refuse();
      }
      // Reserve the attempt synchronously before any journal await admits a competing caller.
      return { permit, finish: budget.enter(id) };
    }

    // Attribute a step record to the currently active child frame, so summarizeChildren() and
    // frame-scoped events agree with the frame code runs under today, even for a step whose
    // identity/output were recorded under a different frame (a root scope refactored into a
    // child, or the reverse). Returns whether the persisted frame changed.
    function attributeFrame(step: StepRecord): boolean {
      const frame = children.frame;
      if ((step.frame ?? null) === frame) return false;
      if (frame !== null) step.frame = frame;
      else delete step.frame;
      return true;
    }

    async function beforeLive(id: string, step: StepRecord): Promise<void> {
      attributeFrame(step);
      if (strictHealedDivergence) {
        controller.abort(strictHealedDivergence);
        throw divergence(strictHealedDivergence);
      }
      if (!divergenceReported) {
        const skipped = previousTerminal
          .filter((previous) => previous.seq < (step.seq ?? 0) && !used.has(previous.id))
          .map((previous) => previous.id);
        const skippedMaps = previousTerminalMaps
          .filter((previous) => previous.seq < (step.seq ?? 0) && !visitedMaps.has(previous.id))
          .map((previous) => previous.id);
        if (skipped.length || skippedMaps.length) {
          divergenceReported = true;
          const unvisited = [
            ...(skipped.length ? [`earlier terminal steps (${skipped.join(', ')})`] : []),
            ...(skippedMaps.length
              ? [`earlier committed settled maps (${skippedMaps.join(', ')})`]
              : []),
          ].join(' and ');
          const warning = `Replay divergence before live step ${id}: ${unvisited} have not been visited. Order is a concurrency heuristic; restore the replay path or fork a new run.`;
          replayWarnings.push(warning);
          const failure = options.strictReplay
            ? divergence(
                new ReplayDivergenceError(warning, {
                  reason: 'before-live',
                  stepId: id,
                  steps: skipped,
                  maps: skippedMaps,
                }),
              )
            : undefined;
          if (failure) controller.abort(failure);
          await save();
          emit('replay.divergence', id, step, { message: warning, skippedStepIds: skipped });
          if (failure) throw failure;
        }
      }
    }

    // The root definition's policy, overlaid field by field by RunOptions (the CLI's flags).
    const worktreePolicy = effectiveWorktreePolicy(definition.worktrees, options.worktrees);
    // What prepares new checkouts also has the flags' layer, and nothing of a workflow file under a
    // fixture harness, so it comes from the resolved configuration.
    const preparation: PreparationSettings = {
      files: effectiveEntry(configuration, 'worktrees.files')?.value ?? defaultFiles(fixtureRun),
      hook: effectiveEntry(configuration, 'hooks.worktree.created'),
      checkApproval: options.configuration?.checkApproval,
      notice: options.configuration?.notice,
    };
    const worktrees = new RunWorktrees(
      record,
      options.processRunner,
      worktreePolicy,
      save,
      processInvocation,
      running,
      options.rehearsal !== undefined,
      preparation,
    );
    // Dry-run synthesizes every worktree effect: it plans checkouts and handles with read-only Git
    // only, makes the real ledger and merge target checks (#312), and previews merges in a
    // quarantined temporary object store (#310). The accepted-replay probe gets no runner, so it runs
    // no Git.
    const rehearsalWorktrees =
      options.rehearsal === undefined
        ? undefined
        : new WorktreeRehearsal(
            record,
            probe ? undefined : options.processRunner,
            worktreePolicy,
            save,
            processInvocation,
            signal,
            probe,
            preparation,
          );
    const notifyWorktree = (event: RehearsalWorktreeEvent): void => {
      try {
        options.rehearsal?.onWorktree?.(event);
      } catch {
        /* An observer cannot change the rehearsal. */
      }
    };

    /**
     * Delete the conversations of an agent step that nothing continues any more, but for that of
     * `except`. A rehearsal works on a copy of the record, and the files are those of the real run.
     */
    async function leaveConversations(step: StepRecord, except?: AttemptRecord): Promise<boolean> {
      return options.rehearsal === undefined && (await forgetConversations(step, except));
    }

    /**
     * Remove the checkouts that the policy does not keep once an execution has ended, and the
     * conversations that nothing can go on with, because they were about these checkouts.
     */
    async function endCheckouts(): Promise<void> {
      await worktrees.cleanup(false);
      for (const [id, step] of Object.entries(record.steps))
        if (
          step.attemptHistory?.some(({ conversation, worktree }) => conversation && worktree) &&
          !goesOn(record, id) &&
          !unreleased.get(id)
        )
          await leaveConversations(step);
    }

    async function effect<T, TMode extends ErrorMode = 'throw'>(
      spec: EffectSpec<T, TMode>,
    ): Promise<EffectResult<T, TMode>> {
      // Rebind first, before any await, so the phase default reads observations.phase at entry.
      const {
        id,
        kind,
        schema,
        execution,
        action,
        local,
        onError,
        throwOn,
        legacyDependencies,
        isolation,
      } = spec;
      // The call-site label a failure reports: the harness for an agent step, otherwise its kind.
      const effectLabel = spec.request?.harness ?? kind;
      const launchStamp = takeLaunchStamp(id);
      // Captured with the ID's naming context: sibling named-map items are independent for fork reuse.
      const mapItems = names.items;
      // The persisted form a live launch or a reused copy records, so a later fork of this run can
      // recognize sibling items whose keys it dropped (#302).
      const stepMapItems = recordedMapItems(mapItems);
      const launchItems = scopes.items;
      const requestedIdentity = spec.identity;
      const observedExec = spec.exec;
      const wakeAt = spec.wakeAt ?? null;
      const observedRequest = spec.request ?? null;
      const observedPhase = spec.phase === undefined ? observations.phase : spec.phase;
      // Key presence, not undefined: a plain-JS step without input must still fail jsonValue().
      const dependencies = 'dependencies' in spec ? spec.dependencies : null;
      const { signal, running } = scopes;
      const labels = spec.meta ?? local?.meta;
      const meta =
        labels === undefined
          ? undefined
          : z.record(z.string(), z.json()).parse(jsonValue(labels, `Step ${id} metadata`));
      const value = (output: T): EffectResult<T, TMode> =>
        (onError === 'return' ? { ok: true, value: output } : output) as EffectResult<T, TMode>;
      const replay = (step: StepRecord): EffectResult<T, TMode> =>
        step.status === 'settled-failed'
          ? ({ ok: false, error: structuredClone(step.settledError) } as EffectResult<T, TMode>)
          : value(
              jsonValue(schema.parse(structuredClone(step.output)), `Step "${id}" output`, {
                canonical: false,
              }) as T,
            );
      assertOpen();
      if (inEffect.getStore())
        throw new Error(
          "Nested durable steps are unsupported; compose steps in the workflow body, or run a non-durable command with the callback's context.exec.",
        );
      signal.throwIfAborted();
      validateStepId(id, names.describe(id));
      if (used.has(id)) throw duplicateStepId(id, names.describe(id));
      if (record.children?.[id])
        throw new Error(`Step ${id} collides with a recorded child frame.`);
      used.add(id);
      scopes.step(id);
      const { maxAttempts, delayMs } = execution.policy.retry;
      let identity: StepIdentity;
      let stepFingerprint: string;
      try {
        const savedDependencies = jsonValue(dependencies, `Step "${id}" dependencies`);
        if (onError !== undefined && onError !== 'throw' && onError !== 'return')
          throw new Error('onError must be throw or return.');
        const throwOnError = throwOnProblem(throwOn, onError);
        if (throwOnError !== undefined) throw new Error(throwOnError);
        if (
          local &&
          (typeof local.run !== 'function' ||
            (local.version !== undefined &&
              (typeof local.version !== 'string' || !local.version.trim())))
        )
          throw new Error(
            'Local effects require a run callback and, when supplied, a nonempty string version.',
          );
        if (
          local?.identity !== undefined &&
          ((local.identity as unknown) !== 'version' ||
            typeof local.version !== 'string' ||
            !local.version.trim())
        )
          throw new Error(
            "Version-identified local effects require identity: 'version' and a nonempty string version.",
          );
        identity =
          requestedIdentity ??
          stepIdentity({
            kind,
            onError: onError ?? 'throw',
            input: savedDependencies,
            schema: schemaJson(spec.identitySchema ?? schema),
            ...(local
              ? {
                  // Built-in helpers are named by an explicit version; public steps keep
                  // callback-plus-version identity (durability.md, ADR 0005).
                  ...(local.identity === 'version'
                    ? {}
                    : { callback: Function.prototype.toString.call(local.run) }),
                  version: local.version ?? null,
                  cwd,
                  ...(local.worktree === undefined
                    ? {}
                    : { worktree: isolationIdentity(local.worktree) }),
                }
              : {}),
          });
        stepFingerprint = digest(identity);
      } catch (cause) {
        throw new Error(`Step ${id}: ${message(cause)}`, { cause });
      }
      const prior = Object.hasOwn(record.steps, id) ? record.steps[id] : undefined;
      const forkedFrom = record.forkedFrom;
      const replayInput: ReplayInput = {
        id,
        kind,
        prior,
        identity,
        fingerprint: stepFingerprint,
        onError,
        request: observedRequest,
        // Lazy: a terminal legacy agent step must be refused before anything computes it, and a
        // user schema may lack a JSON Schema form. An agent hashes its frozen format-one wrapper,
        // never the runtime result schema, whose usage normalization is a transform.
        legacyFingerprint: () =>
          digest({
            kind: legacyKind(kind, observedRequest),
            dependencies: legacyDependencies ?? jsonValue(dependencies),
            schema: schemaJson(spec.legacySchema ?? schema),
            retry: {
              maxAttempts: local?.retry?.maxAttempts ?? 1,
              delayMs: local?.retry?.delayMs ?? 100,
            },
          }),
        forkedFrom: forkedFrom !== undefined,
        // Called at most once, only when decideReplay reaches fork reuse. Prefix reuse reads the
        // copies already in record.steps, so a reused copy is inserted before the next await.
        forkCandidate: () =>
          forkedFrom &&
          reuseCandidate(
            forkedFrom,
            forkSource,
            id,
            kind,
            stepFingerprint,
            (sourceStep) =>
              forkReuseValid(
                kind,
                onError,
                sourceStep,
                (output) => schema.safeParse(structuredClone(output)).success,
              ),
            { launchStamp, mapItems, target: record.steps },
          ),
        unresolvedPath: spec.unresolvedPath,
        strictHealedDivergence: strictHealedDivergence !== undefined,
      };
      const decision = decideReplay(replayInput);
      let outcome = decision.outcome;
      if (decision.migrateLegacy && prior) {
        prior.kind = kind;
        if (observedRequest) {
          prior.harness = observedRequest.harness;
          prior.revision = observedRequest.revision ?? 1;
        }
        prior.fingerprint = stepFingerprint;
        prior.identity = identity;
        prior.seq = nextSeq++;
        delete prior.legacyIdentity;
        // The window gate's projection reads kind, harness and seq.
        budget.observe(id);
        await save();
        // A concurrent effect may have recorded a strict healed divergence during the save.
        outcome = decideReplay({
          ...replayInput,
          strictHealedDivergence: strictHealedDivergence !== undefined,
        }).outcome;
      }
      if (outcome.kind === 'refuse') {
        const { refusal } = outcome;
        if (refusal.reason === 'path-unresolved') throw refusal.error;
        if (refusal.reason !== 'strict-healed-divergence')
          throw refusal.reason === 'terminal-redefined'
            ? divergence(
                new StepIdentityChangedError(replayRefusalMessage(id, refusal), {
                  stepId: id,
                  components: refusal.changed,
                  status: refusal.status,
                }),
              )
            : new Error(replayRefusalMessage(id, refusal));
        // decideReplay refuses this way only while a divergence is recorded.
        if (strictHealedDivergence) {
          controller.abort(strictHealedDivergence);
          throw divergence(strictHealedDivergence);
        }
      }
      if (outcome.kind === 'replay' && prior) {
        const output = replay(prior);
        if (attributeFrame(prior)) await save();
        emit('step.replayed', id, prior);
        return output;
      }
      // failureStamp survives a later cancellation or interruption until the step completes, so it
      // marks a step whose terminal failure the body may have observed; status 'failed' alone
      // still covers legacy checkpoints and a failure saved between retries (no stamp).
      const failedBefore = prior?.failureStamp !== undefined || prior?.status === 'failed';
      // Captured before this execution can mutate the prior record: attempt 1 restamps the launch
      // and a terminal failure appends to the history.
      const priorFailureStamp = prior?.failureStamp;
      const priorFailures = prior?.failureHistory?.map((entry) => ({ ...entry }));
      const priorLaunchStamp = prior?.launchStamp;
      const priorMapItems = prior?.mapItems;
      if (outcome.kind === 'reuse-fork' && forkedFrom) {
        const { candidate } = outcome;
        const copied: StepRecord = {
          ...structuredClone(candidate),
          seq: nextSeq++,
          // The source run's stamps belong to its own clock; stamp the copy in this run.
          launchStamp,
          reusedFrom: {
            runId: forkedFrom.runId,
            stateDir: forkedFrom.stateDir,
            stepId: id,
            fingerprint: stepFingerprint,
            at: new Date().toISOString(),
          },
        };
        delete copied.failureStamp;
        delete copied.failureHistory;
        // The files, if any are left, belong to the source run.
        for (const attempt of copied.attemptHistory ?? []) delete attempt.conversation;
        // The copy counts toward this run's bound on recorded output, not the source's.
        recordInnerCommands(record.steps, copied, copied.innerCommands);
        // The source's scopes name its own invocations; the copy records where this run used it.
        recordItems(copied, stepMapItems, launchItems);
        settle(copied);
        attributeFrame(copied);
        Object.defineProperty(record.steps, id, {
          value: copied,
          enumerable: true,
          configurable: true,
          writable: true,
        });
        await save();
        emit('step.reused', id, copied);
        return replay(copied);
      }
      const redefined = outcome.kind === 'redefine';
      const step: StepRecord = prior ?? {
        kind,
        ...(meta === undefined ? {} : { meta }),
        ...(observedRequest
          ? { harness: observedRequest.harness, revision: observedRequest.revision ?? 1 }
          : {}),
        fingerprint: stepFingerprint,
        status: 'running',
        attempts: 0,
        output: null,
        error: null,
        wakeAt,
        identity,
        seq: nextSeq++,
        attemptHistory: [],
        phase: observedPhase?.title ?? null,
        startedAt: null,
        finishedAt: null,
        durationMs: null,
        request: observedRequest,
        errorStack: null,
      };
      await beforeLive(id, step);
      const agent = kind === 'agent';
      const session: SessionDefinition = { ...execution, fingerprint: stepFingerprint };
      // A report of the last session finishes the step in the first turn of the loop, without an
      // agent. A further turn starts a session.
      let reported = prior && spec.reported?.(prior);
      let reopened: WorktreeLease | undefined;
      if (reported && isolation && !rehearsalWorktrees) {
        const { attempt } = reported.report;
        // Before anything else waits: another step on the same handle would reset the checkout.
        const taken = await worktrees.reopen(id, isolation.value, isolation.cwd, attempt, signal);
        if (typeof taken === 'string') {
          noteUnusedReport(id, reported.report, taken);
          reported = undefined;
        } else reopened = taken;
      }
      // The attempt releases it too. This is for an end before that.
      using cleanup = new DisposableStack();
      cleanup.defer(() => reopened?.release());
      for (let attempt = 1; ; attempt++) {
        signal.throwIfAborted();
        const finishing = reported;
        reported = undefined;
        // Captured before budget admission: a saturated limiter's queue wait is part of the
        // attempt's and step's persisted timing, not just the work after admission clears.
        const attemptStartedAt = new Date().toISOString();
        const attemptStarted = performance.now();
        let admitted: Awaited<ReturnType<typeof budgetAdmission>> | undefined;
        // Ends this attempt's share of the active attempts that a run-budget refusal waits for.
        let finished: (() => void) | undefined;
        try {
          if (observedRequest && !finishing) {
            // Before admission: the step's own attempts decide this, and nothing can add to them.
            const spent = stepSessionRefusal(
              step.attemptHistory,
              session,
              stepLimit,
              record.codeChanges,
            );
            if (spent) budget.refuseStep(id, spent, failedBefore && priorRootStep !== id);
            if (budget.error) await refuseAgent();
            // A redefined step is admitted under the harness it is about to run, not the prior one.
            if (budget.enabled)
              admitted = await budgetAdmission(id, step, observedRequest.harness, signal);
            finished = admitted?.finish ?? budget.enter(id);
            if (observedRequest.harness === 'codex') noteCodexCost();
          }
        } catch (cause) {
          // A queued first attempt leaves no record; a queued retry must not stay 'failed'.
          if (
            attempt === 1 ||
            !signal.aborted ||
            cause instanceof RunBudgetExceededError ||
            running.reason instanceof CheckpointError
          )
            throw cause;
          const cancelled = cancellationError(signal, cause);
          origins.remember(cancelled, id, effectLabel);
          step.status = 'cancelled';
          step.cancelledBy = cancelled.cancelledBy;
          step.error = cancelled.message;
          step.errorStack = errorStack(cancelled);
          step.finishedAt = new Date().toISOString();
          settle(step);
          if (await trySave()) emit('step.cancelled', id, step);
          throw cancelled;
        }
        try {
          if (attempt === 1) {
            step.launchStamp = launchStamp;
            recordItems(step, stepMapItems, launchItems);
            if (redefined) {
              (step.redefinitions ??= []).push({
                fingerprint: step.fingerprint,
                identity: step.identity ?? {},
                redefinedAt: new Date().toISOString(),
                kind: step.kind,
                attempts: step.attempts,
              });
              step.kind = kind;
              // The new definition's labels, so summaries classify it, not the prior one.
              if (meta === undefined) delete step.meta;
              else step.meta = meta;
              if (observedRequest) {
                step.harness = observedRequest.harness;
                step.revision = observedRequest.revision ?? 1;
              }
              step.fingerprint = stepFingerprint;
              step.identity = identity;
              step.wakeAt = wakeAt;
              step.output = null;
              step.error = null;
              step.status = 'running';
              delete step.settledError;
              delete step.worktree;
              delete step.merge;
            }
            Object.defineProperty(record.steps, id, {
              value: step,
              enumerable: true,
              configurable: true,
              writable: true,
            });
            if (redefined) {
              // Before the save's await, so a concurrent admission never reads the prior
              // definition's reports in the window gate's projection.
              budget.observe(id);
              await save();
              emit('step.redefined', id, step);
            }
          }

          if (!finishing) step.attempts++;
          step.status = 'running';
          step.error = null;
          delete step.warnings;
          if (finishing) step.warnings = [takeUpReport(step, finishing.report)];
          step.errorStack = null;
          step.phase = observedPhase?.title ?? null;
          step.request = observedRequest;
          // Attempts saved without their own request take their harness from the step's.
          if (attempt === 1 && prior) budget.observe(id);
          if (observedExec) step.exec = structuredClone(observedExec);
          else delete step.exec;
          delete step.execError;
          step.startedAt = finishing?.report.attempt.startedAt ?? attemptStartedAt;
          step.finishedAt = null;
          step.durationMs = null;
          delete step.cancelledBy;
          const attemptRecord: AttemptRecord = finishing?.report.attempt ?? {
            ...structuredClone(execution),
            attempt: step.attempts,
            fingerprint: stepFingerprint,
            execution: observations.execution.n,
            durationMs: null,
            usage: null,
            errorStack: null,
            request: structuredClone(observedRequest),
            ...(observedExec ? { exec: structuredClone(observedExec) } : {}),
            startedAt: step.startedAt,
            finishedAt: null as string | null,
            status: 'running',
            error: null as string | null,
            // Until its harness is called. A crash before that leaves this reason in the record.
            ...(agent ? { endedBy: 'no-session' as const } : {}),
          };
          if (!finishing) {
            if (step.harness === 'claude')
              attemptRecord.requestedSessionId = deriveAgentSessionId(
                sessionSalt,
                id,
                step.attempts,
              );
            (step.attemptHistory ??= []).push(attemptRecord);
          }
          // An agent that ended in an earlier execution keeps the times it had.
          const end = (): void => {
            step.finishedAt = new Date().toISOString();
            attemptRecord.finishedAt ??= step.finishedAt;
            step.durationMs = attemptRecord.durationMs ??= finishing
              ? null
              : Math.max(0, Math.round(performance.now() - attemptStarted));
          };
          await save(undefined, kind === 'sleep' || agent);
          let lease: WorktreeLease | undefined;
          // Whether the command ran, for a failure around it: worktree Git and setup fail a
          // command's attempt too. Undefined while it runs, when its own error says so.
          const around: { ran: boolean | undefined } = { ran: kind === 'exec' ? false : undefined };
          // Whether the attempt's outcome is saved, so its checkout is no longer needed.
          let outcomeSaved = false;
          let capturing = false;
          let earlierCheckout: EarlierCheckout | undefined;
          // Whether the checkout is that of an earlier session, and whether the next attempt decides
          // what becomes of it.
          const checkout = { takenOver: false, leftForRetry: false };
          let transcript: AgentTranscriptWriter | undefined;
          // Close once: a stalled close already waited its full deadline on the success path.
          let transcriptClosed = false;
          const transcriptFailure = async (cause: unknown): Promise<never> => {
            const failure =
              cause instanceof CheckpointError
                ? cause
                : await checkpointError(
                    'save',
                    stateDir,
                    record.id,
                    cause,
                    `Could not write transcript for step ${id}`,
                  );
            if (!checkpointProblems.includes(failure)) checkpointProblems.push(failure);
            controller.abort(failure);
            throw failure;
          };
          const recordTranscript = (): void => {
            if (!transcript) return;
            attemptRecord.transcript = transcript.snapshot();
            attemptRecord.diagnostics = {
              ...attemptRecord.diagnostics,
              transcript: jsonValue(attemptRecord.transcript),
            };
          };
          const releases: (() => void)[] = [];
          const stop = attemptSignal({ signal, running });
          try {
            try {
              signal.throwIfAborted();
              if (!finishing) emit('step.started', id, step);
              const result = await inEffect.run(true, async () => {
                let reporting = true;
                const context: Omit<StepContext, 'exec'> = {
                  reportUsage: (usage) => {
                    if (!reporting || kind !== 'step' || attemptRecord.status !== 'running')
                      throw new Error(
                        `Step ${id}: usage must be reported inside its active local callback.`,
                      );
                    attemptRecord.usage = normalizeUsage(usage);
                    attemptRecord.integration =
                      typeof meta?.['integration'] === 'string'
                        ? meta['integration'].slice(0, 100) || 'local'
                        : 'local';
                  },
                  signal: stop.signal,
                  cwd,
                  idempotencyKey: `${record.id}/${id}`,
                  attempt: attemptRecord.attempt,
                };
                if (isolation && rehearsalWorktrees) {
                  const synthesized = await rehearsalWorktrees.isolate(
                    id,
                    isolation.value,
                    isolation.cwd,
                    context,
                    step,
                    attemptRecord,
                  );
                  lease = synthesized.lease;
                  if (!finishing) notifyWorktree(synthesized.event);
                } else if (isolation && !finishing) {
                  const { value: selection, cwd: from, resumable } = isolation;
                  const earlier = isolation.earlier?.(attemptRecord);
                  /** A checkout as the call asks for it. Nothing goes on in that of the last session. */
                  const prepare = async (): Promise<void> => {
                    lease?.failed();
                    lease?.release();
                    checkout.takenOver = false;
                    if (earlier) await worktrees.retire(earlier.last);
                    lease = await worktrees.prepare(
                      id,
                      selection,
                      from,
                      context,
                      step,
                      attemptRecord,
                      resumable,
                    );
                  };
                  let refused = earlier?.obstacle;
                  if (earlier && refused === undefined) {
                    const taken = await worktrees.reopen(
                      id,
                      selection,
                      from,
                      earlier.last,
                      signal,
                      attemptRecord,
                    );
                    if (typeof taken === 'string') refused = taken;
                    else {
                      lease = taken;
                      checkout.takenOver = true;
                      if (attemptRecord.worktree) step.worktree = attemptRecord.worktree;
                    }
                  }
                  if (!lease) await prepare();
                  if (earlier)
                    earlierCheckout = {
                      refused,
                      renew: async () => {
                        await prepare();
                        return lease?.cwd ?? cwd;
                      },
                    };
                } else if (attemptRecord.worktree) {
                  lease = reopened;
                  step.worktree = attemptRecord.worktree;
                }
                signal.throwIfAborted();
                if (agent && !finishing && execution.policy.transcripts !== 'off') {
                  try {
                    if (!storage.transcript)
                      throw new Error(
                        'RunStore must implement transcript storage or use policy transcripts: "off".',
                      );
                    transcript = await storage.transcript(
                      id,
                      step.attempts,
                      step.harness ?? kind,
                      execution.policy.maxTranscriptBytes ?? 64 * 1024 * 1024,
                    );
                    recordTranscript();
                    await save();
                  } catch (error) {
                    return transcriptFailure(error);
                  }
                }
                // Inner commands share the callback's signal and stop when it settles. A body that
                // ended meanwhile does not stop them: running work finishes.
                const actionCwd = lease ? lease.cwd : cwd;
                const timeoutMs = kind === 'step' ? execution.policy.timeoutMs : undefined;
                // Its limit bounds the callback, so a drain lets it finish.
                if (timeoutMs !== undefined) stop.keepRunning();
                const limit = callbackLimit(id, stop.signal, timeoutMs);
                const innerExec = stepExec({
                  owner: { kind: 'step', id },
                  cwd: actionCwd,
                  attempt: step.attempts,
                  signal: limit.signal,
                  isolated: lease !== undefined,
                  active: () => true,
                });
                try {
                  around.ran = undefined;
                  const value = finishing
                    ? await finishing.result(step)
                    : await limit.run(() =>
                        action(
                          {
                            ...context,
                            signal: limit.signal,
                            cwd: actionCwd,
                            exec: innerExec.exec,
                          },
                          step,
                          attemptRecord,
                          (release) => {
                            releases.push(release);
                          },
                          transcript,
                          admitted?.permit,
                          stop.keepRunning,
                          earlierCheckout,
                        ),
                      );
                  if (kind === 'exec') around.ran = true;
                  return value;
                } finally {
                  reporting = false;
                  await innerExec.close(
                    new Error(`Step ${id}: its callback settled; inner command terminated.`),
                  );
                  // Export-only: the attempt's completion or failure save persists it, and no
                  // identity, replay or reuse path reads it.
                  recordInnerCommands(record.steps, step, innerExec.records());
                }
              });
              if (transcript) {
                transcriptClosed = true;
                await boundedTranscript(transcript, 'close').catch(transcriptFailure);
                recordTranscript();
              }
              // A resolved, valid result is durable work even if cancellation arrived meanwhile.
              // The scope still rejects its next launch.
              const output = schema.parse(result);
              // Saved only once the capture accepts the checkout, so a failed attempt has no output.
              let completed = jsonValue(output, `Step "${id}" output`);
              if (lease) {
                const activeLease = lease;
                capturing = true;
                const { base, commit, ref, files } = await inEffect.run(true, () =>
                  activeLease.capture(),
                );
                capturing = false;
                const change = { base, commit, ref, files };
                if (agent)
                  completed = jsonValue(
                    schema.parse({ ...output, worktree: change }),
                    `Step "${id}" output`,
                  );
              }
              step.output = completed;
            } catch (caught) {
              let cause: unknown =
                around.ran === undefined ? caught : failureAroundCommand(caught, around.ran);
              if (transcript) {
                if (!transcriptClosed)
                  try {
                    await boundedTranscript(transcript, 'close').catch(transcriptFailure);
                  } catch (failure) {
                    // A storage failure cannot become a retry or a settled fallback.
                    cause = failure;
                  }
                recordTranscript();
              }
              lease?.failed();
              // What the attempt kept, before it is classified: whether an agent step may start
              // another session depends on it.
              const evidence = harnessEvidence(cause);
              if (agent && cause instanceof z.ZodError)
                attemptRecord.validationIssues = jsonValue(cause.issues) as JsonValue[];
              // A decision provider's rejected response (ADR 0066 section 4); local attempts take
              // only the body and issues, never harness evidence such as a session ID.
              if (!agent && cause instanceof DecisionError) {
                if (cause.rawText !== null) {
                  attemptRecord.response = cause.rawText;
                  attemptRecord.responseTruncated = cause.responseTruncated;
                }
                if (cause.issues !== undefined)
                  attemptRecord.validationIssues = jsonValue(cause.issues) as JsonValue[];
              }
              if (evidence) {
                if (evidence.usage !== null)
                  attemptRecord.usage = normalizeUsage(
                    evidence.usage,
                    observedRequest?.model ?? null,
                  );
                attemptRecord.diagnostics = mergeDiagnostics(
                  attemptRecord.diagnostics,
                  evidence.diagnostics,
                );
                attemptRecord.sessionId = preserveFirstSessionId(attemptRecord, evidence.sessionId);
                keepResponse(attemptRecord, evidence);
                recordTranscript();
              }
              const checkpointProblem = checkpointProblems.includes(cause as CheckpointError);
              // The run stopped while this attempt waited for an agent slot.
              const refusal = agent && cause === budget.error ? budget.error : undefined;
              if (agent && !finishing) {
                if (!capturing && failedBeforeSession(cause)) attemptRecord.endedBy = 'no-session';
                else if (stop.signal.aborted && !checkpointProblem)
                  attemptRecord.endedBy ??= scopeEnd(stop.signal);
              }
              const spentWindow = agent
                ? budget.spentWindow(readRateLimit(attemptRecord.diagnostics))
                : undefined;
              // ADR 0007 rules live in attempt-failure.ts; this runs after the transcript-close block,
              // which may have replaced cause with a storage failure.
              const classification = classifyAttemptFailure({
                cause,
                aborted: stop.signal.aborted || refusal !== undefined,
                checkpointProblem,
                retryOn: execution.policy.retry.on,
                attempt,
                maxAttempts,
                onError,
                throwOn,
                agent,
                sessionsSpent:
                  agent &&
                  stepSessionRefusal(
                    [
                      ...(step.attemptHistory ?? []).slice(0, -1),
                      {
                        ...attemptRecord,
                        status: 'failed',
                        errorKind: errorKind(cause),
                        error: message(cause),
                      },
                    ],
                    session,
                    stepLimit,
                    record.codeChanges,
                  ) !== undefined,
                windowSpent: spentWindow !== undefined,
              });
              const error = !classification.scoped
                ? cause
                : refusal && !stop.signal.aborted
                  ? new CancelledError(refusal.stop.stepId, cause)
                  : cancellationError(stop.signal, cause);
              origins.remember(error, id, effectLabel);
              const outcome = stepError(error, step.attempts);
              // A settled command also keeps its process fields and parsed JSON, a settled file
              // effect its reason, and a settled merge why it was refused. It is the saved copy, so
              // that this run and a resume return the same key order. A value that cannot be saved
              // throws here, before the step changes: no reader accepts a settled step without it.
              const settledError = classification.settle
                ? (jsonValue(
                    kind === 'exec'
                      ? execStepError(error, step.attempts, around.ran)
                      : kind === 'read-file' || kind === 'write-file'
                        ? fileStepError(error, step.attempts)
                        : kind === 'merge'
                          ? { ...outcome, ...mergeRefusalFields(error) }
                          : outcome,
                    `Step "${id}" settled error`,
                  ) as unknown as StepRecord['settledError'])
                : undefined;
              // The body does not see a failure that the run waits out, so the step counts as stopped,
              // not as failed: its later success heals nothing.
              step.status = classification.suspend ? 'cancelled' : classification.status;
              if (error instanceof CancelledError) step.cancelledBy = error.cancelledBy;
              step.error = outcome.message;
              step.errorStack = errorStack(error);
              attemptRecord.errorStack = step.errorStack;
              attemptRecord.errorKind = outcome.kind;
              attemptRecord.failureOrigin = classification.origin;
              attemptRecord.status = classification.status;
              end();
              attemptRecord.error = step.error;
              if (agent && capturing && !classification.scoped && !checkpointProblem)
                attemptRecord.diagnostics = {
                  ...attemptRecord.diagnostics,
                  [captureFailed]: true,
                };
              if (cause instanceof ExecError) {
                step.execError = structuredClone(cause.diagnostics);
                attemptRecord.execError = structuredClone(cause.diagnostics);
              }
              if (agent) {
                (step.failedAttempts ??= []).push({
                  attempt: attemptRecord.attempt,
                  sessionId: attemptRecord.sessionId ?? null,
                  usage: attemptRecord.usage ?? null,
                });
                emit('agent.finished', id, step, {
                  harness: step.harness ?? kind,
                  outcome: classification.status,
                  durationMs: attemptRecord.durationMs ?? null,
                  sessionId: attemptRecord.sessionId ?? attemptRecord.requestedSessionId ?? null,
                  ...(attemptRecord.usage ? { usage: attemptRecord.usage } : {}),
                  diagnostics: attemptRecord.diagnostics ?? {},
                  ...promptTemplateField(attemptRecord.request),
                });
              }
              // After a cancellation or a failed write, a resume can still finish the step with it.
              if (!classification.scoped && !checkpointProblem) spendReport(attemptRecord);
              if (classification.markFatal) origins.markFatal(error);
              if (settledError) {
                step.status = 'settled-failed';
                step.settledError = settledError;
                settle(step);
                if (!(await trySave())) throw error;
                outcomeSaved = true;
                if (agent && (await leaveConversations(step))) await trySave();
                emit('step.settled', id, step, errorDetail(step));
                return replay(step);
              }
              if (!classification.retry && !classification.suspend) {
                // Terminal: stamped before the save that persists the status. A failure saved
                // between retries carries no new stamp, so a crash in backoff stays conservative.
                const stamp = settle(step);
                if (step.status === 'failed') recordTerminalFailure(step, stamp);
              }
              if (await trySave()) {
                outcomeSaved = true;
                if (classification.scoped) emit('step.cancelled', id, step);
                else
                  emit('step.failed', id, step, {
                    ...errorDetail(step),
                    errorKind: attemptRecord.errorKind ?? null,
                  });
              }
              // The next turn of the loop delivers the stop, once this attempt is released.
              if (refusal && !stop.signal.aborted) continue;
              if (
                !(classification.retry || classification.suspend) ||
                running.reason instanceof CheckpointError
              )
                throw error;
              // The admission release follows the backoff; the gate counts the report now.
              if (admitted) budget.observe(id);
              if (classification.suspend && spentWindow && observedRequest) {
                // Delivered by the next turn of the loop, as above.
                budget.closeWindow(id, observedRequest.harness, spentWindow);
                continue;
              }
              const retryAt = clockNow(clock) + Math.min(30_000, delayMs * 2 ** (attempt - 1));
              // The next attempt may go on here with this session, or with the one before it. Otherwise
              // it gets its own checkout, and this one need not outlast the delay.
              checkout.leftForRetry =
                checkout.takenOver ||
                (attemptRecord.conversation !== undefined &&
                  attemptRecord.endedBy !== 'no-session');
              if (lease && outcomeSaved && !checkout.leftForRetry) await lease.retire();
              try {
                await waitUntil(retryAt, signal, clock);
              } catch (cause) {
                if (running.reason instanceof CheckpointError) throw error;
                if (errorKind(cause) !== 'cancelled') throw cause;
                const cancelled = cancellationError(signal, cause);
                origins.remember(cancelled, id, effectLabel);
                step.status = 'cancelled';
                step.cancelledBy = cancelled.cancelledBy;
                step.error = cancelled.message;
                step.errorStack = errorStack(cancelled);
                step.finishedAt = new Date().toISOString();
                step.durationMs = Math.max(0, Math.round(performance.now() - attemptStarted));
                settle(step);
                // The completed failed attempt remains history; cancellation interrupted its backoff.
                if (await trySave()) emit('step.cancelled', id, step);
                throw cancelled;
              }
              continue;
            }
            step.status = 'completed';
            attemptRecord.status = 'completed';
            settle(step);
            delete step.failureStamp;
            delete step.failureHistory;
            if (agent) {
              delete attemptRecord.response;
              delete attemptRecord.responseTruncated;
              // The step's output holds the answer now.
              for (const { report } of step.attemptHistory ?? []) delete report?.accepted?.value;
            }
            lease?.completed();
            end();
            await save(
              `Step ${id} completed but its checkpoint write failed; resume may repeat it unless a later save recovers the result`,
            );
            outcomeSaved = true;
            // The release follows the transcript discard; the gate counts the saved report now.
            if (admitted) budget.observe(id);
            if (transcript && execution.policy.transcripts === 'on-failure') {
              try {
                await boundedTranscript(transcript, 'discard');
                recordTranscript();
                if (
                  step.output !== null &&
                  typeof step.output === 'object' &&
                  !Array.isArray(step.output)
                )
                  step.output['diagnostics'] = jsonValue(attemptRecord.diagnostics);
              } catch (error) {
                step.warnings = [
                  ...(step.warnings ?? []),
                  `Could not remove successful transcript: ${message(error)}`,
                ];
              }
              await save();
            }
            if (agent && (await leaveConversations(step))) await save(undefined, false);
            const metadata = agent ? (step.output as unknown as AgentResult<unknown>) : undefined;
            if (metadata)
              emit('agent.finished', id, step, {
                harness: step.harness ?? kind,
                outcome: 'completed',
                durationMs: attemptRecord.durationMs ?? null,
                sessionId: metadata.sessionId,
                usage: metadata.usage,
                diagnostics: metadata.diagnostics ?? {},
                ...(step.warnings?.length ? { warnings: [...step.warnings] } : {}),
                ...promptTemplateField(attemptRecord.request),
              });
            const decision = summarizeDecisionStep(step);
            emit(
              'step.completed',
              id,
              step,
              metadata === undefined
                ? decision === null
                  ? {}
                  : { decision }
                : {
                    usage: metadata.usage,
                    sessionId: metadata.sessionId,
                  },
            );
            if (failedBefore && !healed.has(id)) {
              const later = healedDependents(
                {
                  id,
                  seq: step.seq ?? 0,
                  failureStamp: priorFailureStamp,
                  failures: priorFailures,
                  launchStamp: priorLaunchStamp,
                  mapItems: priorMapItems,
                  // A map prefix is the map's journal ID with a slash.
                  settledItems: mapItems.filter(({ map }) => visitedMaps.has(map.slice(0, -1))),
                },
                priorSequence,
              );
              if (later.length) {
                healed.add(id);
                const warning = `Healed step ${id} now succeeded; later recorded steps (${later.join(', ')}) may depend on its earlier failure. If one was a fallback for it, save such a failure with onError: 'return' and leave its kind out of throwOn; otherwise nothing is wrong.`;
                replayWarnings.push(warning);
                // Not recorded as a divergence yet: a body that starts no later live effect goes on.
                if (options.strictReplay)
                  strictHealedDivergence = new ReplayDivergenceError(warning, {
                    reason: 'healed',
                    stepId: id,
                    steps: later,
                  });
                await save();
                emit('replay.divergence', id, step, {
                  message: warning,
                  healedStepId: id,
                  skippedStepIds: later,
                });
              }
            }
            return value(
              jsonValue(schema.parse(structuredClone(step.output)), `Step "${id}" output`, {
                canonical: false,
              }) as T,
            );
          } finally {
            stop.dispose();
            lease?.release();
            for (const release of releases.reverse()) release();
            if (lease && outcomeSaved && !checkout.leftForRetry) await lease.retire();
          }
        } finally {
          admitted?.permit.release();
          finished?.();
        }
      }
    }

    /**
     * The runner of a command: `execRunner ?? processRunner`, so fixture rules apply. The one
     * exception is a `live: true` command under a rehearsal, which goes to `processRunner`, where
     * the CLI supplies the real runner.
     */
    const commandRunner = (live: boolean): ProcessRunner | undefined =>
      live && options.rehearsal !== undefined
        ? options.processRunner
        : (options.execRunner ?? options.processRunner);

    /** Bind a callback's or observer's non-durable `context.exec` to this run's runners. */
    function stepExec(
      binding: Omit<StepExecDependencies, 'invocation' | 'runner' | 'onSchema'>,
    ): StepExecHandle {
      return createStepExec({
        ...binding,
        invocation: (signal) =>
          processInvocation(binding.owner.id, { signal, attempt: binding.attempt }),
        runner: commandRunner,
        onSchema: (schema) => options.rehearsal?.onSchema?.(binding.owner.id, schema),
      });
    }

    /** By step: programs of this execution that nobody has seen end, or not yet. */
    const unreleased = new Map<string, number>();

    function processInvocation(
      id: string,
      context: Pick<StepContext, 'signal' | 'attempt'>,
    ): HarnessInvocation {
      return {
        signal: context.signal,
        runId: options.runId,
        stepId: id,
        attempt: context.attempt,
        trackProcess: async (child) => {
          try {
            unreleased.set(id, (unreleased.get(id) ?? 0) + 1);
            const lease = await storage.trackProcess(
              { runId: options.runId, stepId: id, attempt: context.attempt },
              child,
            );
            return {
              release: async () => {
                await lease.release();
                unreleased.set(id, (unreleased.get(id) ?? 1) - 1);
              },
            };
          } catch (cause) {
            const error = await checkpointError(
              'process',
              stateDir,
              options.runId,
              cause,
              `Could not record process for ${id}`,
            );
            checkpointProblems.push(error);
            controller.abort(error);
            throw error;
          }
        },
      };
    }

    function exec<T, TMode extends ErrorMode>(
      leaf: string,
      command: Command,
      settings: ExecOptions,
      schema: z.ZodType<T> | null,
    ): Promise<EffectResult<T, TMode, ExecStepError>> {
      const id = names.qualify(leaf);
      const phase = observations.phase;
      return launch(id, 'exec', async () => {
        if (schema !== null && !(schema instanceof z.ZodType))
          throw new Error('exec.json requires a Zod schema.');
        // Strip the built-in helper's identity before the strict option schema sees the settings.
        const { [execIdentityKey]: helperIdentity, ...publicSettings } = settings as ExecOptions &
          InternalExecIdentity;
        const helper =
          helperIdentity === undefined
            ? undefined
            : jsonValue(helperIdentity, `Step "${id}" exec identity`);
        const prepared = await prepareExec(command, publicSettings, cwd, schema !== null);
        // The error mode is neither policy nor part of the summary; it enters identity only as 'return'.
        // Labels are neither: they are recorded on the step for inspection, and the process request
        // carries them for exec fixture rules. `live` only chooses the runner of a rehearsal.
        const {
          onError: checkedOnError,
          meta,
          live = false,
          ...policySettings
        } = prepared.settings;
        const onError = checkedOnError as TMode | undefined;
        const execution = resolvePolicy(
          id,
          'exec',
          policySettings,
          { timeoutMs: 300_000, maxOutputBytes: 1_048_576 },
          policy,
          matchedPolicy,
        );
        // Plain exec is called with T = ExecResult and no schema.
        const outputSchema = (schema ?? execResultSchema) as z.ZodType<T>;
        const jsonSchema = schemaJson(outputSchema);
        options.rehearsal?.onSchema?.(id, outputSchema);
        const summary = jsonValue(prepared.summary) as Record<string, JsonValue>;
        const isolation =
          prepared.settings.worktree === undefined
            ? undefined
            : resolveWorktree(prepared.settings.worktree);
        if (live && isolation !== undefined) throw new Error(liveIsolationMessage);
        const identity = stepIdentity({
          kind: 'exec',
          ...(isolation === undefined ? {} : { worktree: isolationIdentity(isolation) }),
          // A helper's stable value stands in for the argv, which can embed paths and program text.
          ...(helper === undefined
            ? summary
            : {
                ...Object.fromEntries(Object.entries(summary).filter(([key]) => key !== 'command')),
                helper,
              }),
          schema: schema === null ? schemaJson(execResultIdentitySchema) : jsonSchema,
          ...(onError === 'return' ? { onError } : {}),
        });
        // The settled error of a command carries ExecStepError's process fields.
        const outcome = await effect<T, TMode>({
          id,
          kind: 'exec',
          schema: outputSchema,
          execution,
          action: (context, _step, _attempt, _release, _transcript, _permit, keepRunning) => {
            if (isolation !== undefined && options.rehearsal !== undefined && !options.execRunner)
              throw new ConfigurationError(unansweredCommandMessage(id));
            keepRunning();
            return executeCommand<T>(
              commandRunner(live),
              processRequest(
                prepared,
                {
                  cwd: isolation === undefined ? prepared.summary.cwd : context.cwd,
                  timeoutMs: execution.policy.timeoutMs ?? 300_000,
                  maxOutputBytes: execution.policy.maxOutputBytes ?? 1_048_576,
                },
                schema ? jsonSchema : null,
                { live },
              ),
              processInvocation(id, context),
              prepared.summary.okExitCodes,
              schema,
            ) as Promise<T>;
          },
          identity,
          phase,
          ...(onError === undefined ? {} : { onError }),
          exec: prepared.summary,
          ...(meta === undefined ? {} : { meta }),
          ...(isolation === undefined
            ? {}
            : { isolation: { value: isolation, cwd: prepared.summary.cwd } }),
        });
        // `fail` promises complete text, which a step that completed under another mode may lack.
        if (schema === null && prepared.settings.overflow === 'fail') {
          const settled = (
            onError === 'return' ? outcome : { ok: true, value: outcome }
          ) as Settled<ExecResult>;
          if (settled.ok && !isCompleteResult(settled.value))
            throw new Error(
              `Step ${id} is saved with incomplete output, which overflow: 'fail' never returns. Use a new step ID, or fork the run and invalidate the step.`,
            );
        }
        return outcome;
      });
    }

    /**
     * The commits of one review attempt. A dry run makes no checkout and may see a repository that
     * the real run would not, so its commits come from the rehearsal.
     */
    async function resolveCommits(
      id: string,
      target: ReviewTarget,
      directory: string,
      context: Pick<StepContext, 'signal' | 'attempt'>,
      step: StepRecord,
    ): Promise<ReviewedCommits> {
      const invocation = processInvocation(id, context);
      if (rehearsalWorktrees) return rehearsalWorktrees.review(target, directory, step, invocation);
      if (!options.processRunner)
        throw new ConfigurationError(
          'A review requires RunOptions.processRunner (for example, NodeProcessRunner).',
        );
      return resolveReview(target, {
        git: new WorktreeGit(options.processRunner),
        cwd: directory,
        invocation,
      });
    }

    // Keyed by registration; a Map (not WeakMap) so draining can release abandoned discovery.
    const metadataRequests = new Map<object, Promise<HarnessMetadata | undefined>>();
    // Project instruction detection, keyed by registration and then by isolation mode, env edits,
    // addDirs and cwd.
    const projectRequests = new Map<object, Map<string, Promise<void>>>();
    // Harness and cwd pairs this invocation already recorded: the first detection replaces a
    // (possibly stale, resumed) entry, and later ones merge into it.
    const projectRecorded = new Set<string>();
    // Discovery is run-owned; an aborted scope may abandon its wait, so draining releases the rest.
    const discoveryController = new AbortController();
    const discoverySignal = AbortSignal.any([signal, discoveryController.signal]);
    async function drainDiscovery(): Promise<void> {
      // Every effect that awaited discovery has settled, so any unsettled request is abandoned.
      discoveryController.abort(new CancelledError(null, undefined));
      await Promise.allSettled([
        ...metadataRequests.values(),
        ...[...projectRequests.values()].flatMap((byCwd) => [...byCwd.values()]),
      ]);
    }
    /** The private directory through which one attempt's reports pass. */
    async function reportDirectory(id: string, attempt: number): Promise<string> {
      try {
        const directory = join(await storage.artifacts(id, attempt), 'report');
        await mkdir(directory, { recursive: true, mode: 0o700 });
        return directory;
      } catch (cause) {
        const failure = await checkpointError(
          'save',
          stateDir,
          record.id,
          cause,
          `Could not create the report directory of step ${id}`,
        );
        checkpointProblems.push(failure);
        controller.abort(failure);
        throw failure;
      }
    }
    // Every client has `review`; a harness without one refuses the call, and its type omits the
    // method.
    function client<TOptions extends AgentOptions>(
      harness: string,
    ): ReviewingAgentClient<TOptions> {
      function invoke<T, TMode extends ErrorMode, TResult>(
        leaf: string,
        agentOptions: Omit<TOptions, 'prompt'> & { readonly onError?: TMode | undefined },
        outputSchema: () => z.ZodType<T>,
        structured: boolean,
        select: (result: EffectResult<AgentResult<T>, TMode>) => TResult,
        reviewing = false,
      ): Promise<TResult> {
        const id = names.qualify(leaf);
        const phase = observations.phase;
        return launch(id, harness, async () => {
          let request: HarnessRequestInput<ClaudeOptions & CodexOptions>;
          let schema: z.ZodType<T>;
          let execution: AttemptPolicy;
          let profile: ResolvedRole;
          let legacyRequest: JsonValue;
          let harnessInput: Readonly<Record<string, unknown>> | undefined;
          let answerBy: AnswerBy;
          const registration = registry.definitions(children.definition).get(harness);
          if (!registration)
            throw new Error(
              `Workflow ${children.definition.name} has no declared harness ${harness}.`,
            );
          if (structured && registration.capabilities.structuredOutput === 'none')
            throw new Error(`Harness ${harness} does not support structured output.`);
          if (reviewing && registration.capabilities.review !== 'native')
            throw new ConfigurationError(
              `Step ${id}: harness ${harness} has no code review of its own. Ask an agent with a prompt instead, for example with the role std.roles.Reviewer.`,
            );
          const native = harness === 'claude' || harness === 'codex';
          // Top-level option keys of a registered harness; request options are filtered to them.
          const shape =
            registration.options instanceof z.ZodObject
              ? (registration.options.shape as Record<string, unknown>)
              : {};
          const saved = record.steps[id];
          const replayOnly = saved !== undefined && isTerminalStep(saved);
          let adapter: Harness | undefined;
          // The removed `profile` call option (#726) is refused on the authored options, before
          // the role channel adds its own `profile` below.
          if (setsOwnKey(agentOptions, 'profile')) throw removedProfileSurface('call', id);
          // A roster call names its entry through the internal role channel, and the request
          // spells it as `profile`, so its identity, fingerprints and records are those of a
          // `profile: 'Name'` call before #726.
          const role = roleOf(agentOptions);
          const { options: callOptions, target: reviewTarget } = reviewing
            ? reviewCall(id, agentOptions as TOptions)
            : { options: agentOptions as TOptions, target: undefined };
          const authored: RoleRequest<TOptions> =
            role === undefined ? callOptions : { profile: role, ...callOptions };
          // The template name is observational (ADR 0064 section 5): it goes to the request
          // summary only, never into identity.
          const promptTemplate = promptTemplateOf(authored);
          try {
            // A Prompt becomes its text here, before identity, so it fingerprints, records and
            // replays exactly like the same string (ADR 0064 section 2).
            const data = jsonValue(
              { options: optionData(promptOptionsAsText(authored), structured) },
              `Step "${id}" agent request`,
            ) as {
              options: RoleRequest<TOptions> & JsonValue;
            };
            const requestedAnswer = data.options.answerBy;
            // The runtime's own policy: it never reaches the request, its identity or an adapter.
            Reflect.deleteProperty(data.options, 'answerBy');
            if (native) validateAgentOptions(harness, data.options, false);
            // A roster call is only part of the request: resolveProfileCall parses the entry's
            // options merged with it, so here only the prompt is checked.
            if (data.options.profile === undefined) harnessOptions(registration, data.options);
            else if (typeof data.options.prompt !== 'string')
              throw new Error(`Harness ${harness} prompt must be a string.`);
            const resolvedProfile = resolveProfileCall(
              children.authority?.manifest ?? capabilities,
              harness,
              data.options,
              children.authority?.grants ?? grants,
              children.authority?.pins ?? grantedProfiles,
              requireGrants,
              registration,
            );
            profile = resolvedProfile.profile;
            harnessInput = resolvedProfile.authored;
            const problem =
              native && reviewing
                ? reviewOptionProblem(harness, {
                    onPermissionDenied: profile.onPermissionDenied,
                    ...resolvedProfile.options,
                  })
                : undefined;
            if (problem !== undefined) throw new ConfigurationError(problem);
            children.authority?.check(profile.name, harness, resolvedProfile.options, registration);
            schema = outputSchema();
            legacyRequest = jsonValue({
              provider: harness,
              options: data.options,
              cwd: resolve(cwd, data.options.cwd ?? '.'),
              outputSchema: structured ? schemaJson(schema) : null,
            });
            options.rehearsal?.onSchema?.(id, schema);
            // A missing adapter or failed factory is reported by the live attempt as a
            // ConfigurationError, so the step records the failure and it is never settled,
            // retried, or journaled as map data.
            try {
              adapter =
                replayOnly || !registry.available(registration)
                  ? undefined
                  : registry.adapter(registration);
            } catch (cause) {
              if (!(cause instanceof ConfigurationError)) throw cause;
              adapter = undefined;
            }
            answerBy = resolveAnswerBy(registration, structured, requestedAnswer, adapter);
            // Record and pass on only the limits the harness declares, keyed on its registration
            // so records do not depend on adapter availability (replay, rehearsal).
            const limitKeys = agentLimitKeys(harness, Object.keys(shape));
            execution = resolvePolicy(
              id,
              harness,
              // The parsed model, so a registered schema's transform applies as for a roster entry.
              data.options.model === undefined
                ? data.options
                : { ...(data.options as RoleRequest), model: resolvedProfile.options.model },
              adapter?.policyDefaults?.(harness) ?? {},
              policy,
              matchedPolicy,
              profile,
              children.authority?.overrides ?? profileOverrides,
              limitKeys,
            );
            if (children.authority) {
              const bounded = { ...children.authority.limits(profile.name, execution.policy) };
              // A delegated ceiling fills absent limits; drop the ones this harness never declares.
              for (const field of ['maxTurns', 'maxBudgetUsd'] as const)
                if (!limitKeys.includes(field)) Reflect.deleteProperty(bounded, field);
              const sources = { ...execution.sources };
              for (const field of [
                'timeoutMs',
                'idleTimeoutMs',
                'maxTurns',
                'maxBudgetUsd',
              ] as const)
                if (bounded[field] !== execution.policy[field])
                  sources[field] = `child-delegation:${profile.name}`;
              execution = {
                ...execution,
                policy: bounded,
                sources,
              };
            }
            // Provider semantics supply model/effort defaults, while per-call and launch policy win.
            if (execution.requestedModel === null && resolvedProfile.options.model !== undefined)
              execution = {
                ...execution,
                requestedModel: resolvedProfile.options.model,
                sources: { ...execution.sources, model: `profile:${profile.name}` },
              };
            // Codex effort is a policy control (call site, then override); the profile fills a gap.
            const profileEffort = (resolvedProfile.options as CodexOptions).effort;
            if (harness === 'codex' && execution.effort === null && profileEffort !== undefined)
              execution = {
                ...execution,
                effort: profileEffort,
                sources: { ...execution.sources, effort: `profile:${profile.name}` },
              };
            // Claude effort is semantic only; record where it came from.
            if (harness === 'claude' && resolvedProfile.options.effort !== undefined)
              execution = {
                ...execution,
                sources: {
                  ...execution.sources,
                  effort:
                    (data.options as { readonly effort?: unknown }).effort === undefined
                      ? `profile:${profile.name}`
                      : 'call-site',
                },
              };
            request = jsonValue(
              {
                harness,
                revision: registration.revision,
                options: resolvedProfile.options,
                cwd: resolve(cwd, data.options.cwd ?? '.'),
                outputSchema: structured
                  ? schemaJson(schema)
                  : reviewing
                    ? schemaJson(reviewAnswerSchema)
                    : null,
              },
              `Step "${id}" agent request`,
            ) as unknown as HarnessRequestInput<ClaudeOptions & CodexOptions>;
            if (structured && !replayOnly) assertSynchronous(schema, request.outputSchema, id);
          } catch (cause) {
            throw new Error(`Step ${id}: ${message(cause)}`, { cause });
          }
          if (request.harness === 'codex' && request.options.images !== undefined) {
            // The same scope signal the effect captures below; interruption must release a stalled read.
            const signal = scopes.signal;
            try {
              request = {
                ...request,
                imageAttachments: await snapshotImages(request.options.images, request.cwd, signal),
              };
            } catch (cause) {
              // Surface cancellation exactly as the effect's own launch check would.
              signal.throwIfAborted();
              throw new Error(`Step ${id}: image snapshot failed: ${message(cause)}`, { cause });
            }
          }
          execution = {
            ...execution,
            requested: {
              model: execution.requestedModel ?? 'inherited',
              effort: execution.effort ?? request.options.effort ?? 'inherited',
            },
          };
          // Registered harness options skip isolationParts, so normalize legacy spellings here too.
          const isolation =
            request.options.worktree === undefined
              ? undefined
              : resolveWorktree(request.options.worktree);
          const identitySchema = agentResultIdentitySchema(schema, isolation !== undefined);
          const identity = agentIdentity(request, schemaJson(identitySchema), registration);
          const resultSchema = identitySchema.extend({ usage: agentUsageSchema });
          const onPermissionDenied =
            harness === 'claude'
              ? ((request.options as ClaudeOptions).onPermissionDenied ??
                profile.onPermissionDenied)
              : profile.onPermissionDenied;
          if (onPermissionDenied === 'fail')
            Object.assign(identity, { onPermissionDenied: digest('fail') });
          // As written: a resume runs the body again, and HEAD has often moved by then (ADR 0072).
          if (reviewTarget)
            Object.assign(identity, {
              review: digest({ version: reviewIdentityVersion, target: reviewTarget }),
            });
          const applied = { ...request.options };
          delete applied.retry;
          delete applied.onError;
          delete applied.throwOn;
          delete applied.worktree;
          const { timeoutMs, idleTimeoutMs, maxTurns, maxBudgetUsd } = execution.policy;
          const policyOptions = {
            ...(timeoutMs === undefined ? {} : { timeoutMs }),
            ...(idleTimeoutMs === undefined ? {} : { idleTimeoutMs }),
            ...(maxTurns === undefined ? {} : { maxTurns }),
            ...(maxBudgetUsd === undefined ? {} : { maxBudgetUsd }),
            ...(execution.requestedModel === null ? {} : { model: execution.requestedModel }),
            ...(execution.effort === null ? {} : { effort: execution.effort }),
          };
          const imposed = Object.fromEntries(
            Object.entries(policyOptions).filter(
              ([key, value]) =>
                (native || Object.hasOwn(shape, key)) &&
                (applied as Readonly<Record<string, unknown>>)[key] !== value,
            ),
          );
          /** What the step warns about the tools that its program refused, if it said a number. */
          const denialWarning = (
            count: unknown,
            diagnostics: AgentDiagnostics | undefined,
          ): string | undefined => {
            if (typeof count !== 'number' || count <= 0) return undefined;
            const tools = diagnostics?.['deniedTools'];
            const names = Array.isArray(tools)
              ? tools.filter((tool) => typeof tool === 'string').join(', ')
              : '';
            return `Role ${profile.name}: ${String(count)} permission denials reported${names ? ` (${names})` : ''}.`;
          };
          /** The result of a step whose answer has just been accepted, or was in a saved report. */
          const answered = async (step: StepRecord, attempt: AttemptRecord, output: T) => {
            const diagnostics = (attempt.diagnostics ??= {});
            // The answer is in the record; only a failed attempt keeps what the agent handed in.
            // Files that cannot be removed go with the run, and are no reason to fail finished work.
            if (attempt.report)
              await storage
                .artifacts(id, attempt.attempt)
                .then((path) => rm(join(path, 'report'), { recursive: true, force: true }))
                .catch(() => undefined);
            // Only a completed attempt with a known count warns; adapters that report no
            // count (registered, rehearsal, fixture) never do.
            if (
              profile.expectsToolUse === true &&
              diagnostics['toolUses'] === 0 &&
              exposesTools(harness, request.options)
            )
              step.warnings = [
                ...(step.warnings ?? []),
                `no-tool-use: Role ${profile.name} expects tool use, but the ${harness} attempt completed without a tool call.`,
              ];
            return {
              output,
              diagnostics,
              sessionId: attempt.sessionId ?? null,
              usage: (attempt.usage ??= normalizeUsage(null, request.options.model ?? null)),
              ...(step.worktree
                ? { worktree: { base: step.worktree.base, commit: null, ref: null, files: [] } }
                : {}),
            };
          };
          request = { ...request, options: { ...applied, ...imposed } };
          // A registered schema has parsed these options already, and parsing its output would apply
          // its transforms again: check the authored input with the values policy changes instead.
          if (native) validateAgentOptions(harness, request.options);
          else harnessOptions(registration, { ...harnessInput, ...imposed });
          const resumable = registration.capabilities.sessionResume === true && !reviewing;
          const stillRunning = (): boolean => (unreleased.get(id) ?? 0) > 0;
          const result = await effect({
            id,
            kind: 'agent',
            dependencies: jsonValue(request, `Step "${id}" agent request`),
            schema: resultSchema,
            execution,
            action: async (
              context,
              step,
              attempt,
              _release,
              transcript,
              reservedPermit,
              keepRunning,
              earlierCheckout,
            ) => {
              // A missing adapter rejects as ConfigurationError: never settled or retried.
              const liveAdapter = adapter ?? registry.adapter(registration);
              const reviewCwd = isolation === undefined ? request.cwd : context.cwd;
              const reviewed =
                reviewTarget && (await resolveCommits(id, reviewTarget, reviewCwd, context, step));
              if (reviewed)
                attempt.diagnostics = {
                  ...attempt.diagnostics,
                  review: jsonValue({ ...reviewTarget, from: reviewed.from, to: reviewed.to }),
                };
              let liveRequest: HarnessRequest = {
                ...request,
                ...(isolation === undefined ? {} : { cwd: context.cwd }),
                ...(reviewed
                  ? {
                      review: {
                        target: reviewed.target,
                        from: reviewed.from,
                        to: reviewed.to,
                        focus: request.options.prompt || null,
                        root: reviewed.root,
                      },
                    }
                  : {}),
                revision: request.revision ?? 1,
                runId: options.runId,
                stepId: id,
                attempt: context.attempt,
                idempotencyKey: context.idempotencyKey,
                call: {
                  runId: options.runId,
                  stepId: id,
                  attempt: context.attempt,
                  idempotencyKey: context.idempotencyKey,
                },
              };
              const processContext = processInvocation(id, context);
              let cliVersion: string | null = null;
              // Project files follow the cwd, some files load only in one isolation mode (Claude's
              // CLAUDE.md files in inherit), env edits can move them (CLAUDE_CONFIG_DIR, HOME,
              // CODEX_HOME), and added directories can hold more, so detection runs once per distinct
              // cwd, mode, env edits and addDirs. It starts before metadata is awaited, so a first
              // call waits for the slower of the two.
              const detectProject = (live: HarnessRequest): Promise<void> | undefined => {
                if (!liveAdapter.projectInstructions) return undefined;
                const cwd = resolve(live.cwd);
                const env = digest(environmentEdits(live.options.env));
                const added = digest(live.options.addDirs ?? []);
                const key = `${resolveIsolation(live.options).isolation}\0${env}\0${added}\0${cwd}`;
                let byCwd = projectRequests.get(registration);
                if (!byCwd)
                  projectRequests.set(registration, (byCwd = new Map<string, Promise<void>>()));
                let detection = byCwd.get(key);
                if (!detection) {
                  detection = (async () => {
                    const warnings: string[] = [];
                    let sources: InstructionSource[] | undefined;
                    try {
                      // Shared by the run like installation discovery, and diagnostic only.
                      const detected = await liveAdapter.projectInstructions?.(live, {
                        ...processContext,
                        signal: discoverySignal,
                      });
                      if (detected) {
                        sources = z.array(instructionSourceSchema).parse(detected.sources);
                        warnings.push(...z.array(z.string()).parse(detected.warnings ?? []));
                      }
                    } catch (error) {
                      if (discoverySignal.aborted) throw error;
                      warnings.push(
                        `${harness} project instruction detection failed for ${cwd}: ${(error instanceof Error ? error.message : String(error)).slice(0, 300)}`,
                      );
                    }
                    if (sources === undefined && !warnings.length) return;
                    // A re-detection (on resume) replaces its entry and moves it to the end; another
                    // mode or env at the same cwd in this invocation adds its files to that entry.
                    if (sources !== undefined) {
                      const recorded = `${harness}\0${cwd}`;
                      record.projectInstructions = withProjectInstructions(
                        record.projectInstructions,
                        { harness, cwd, sources },
                        projectRecorded.has(recorded),
                      );
                      projectRecorded.add(recorded);
                    }
                    record.harnessWarnings = [
                      ...new Set([...(record.harnessWarnings ?? []), ...warnings]),
                    ];
                    await save();
                  })();
                  // Abandoned waits must not leave an unobserved rejection behind.
                  detection.catch(() => undefined);
                  byCwd.set(key, detection);
                }
                return detection;
              };
              const projectDetection = detectProject(liveRequest);
              if (liveAdapter.metadata) {
                let discovery = metadataRequests.get(registration);
                if (!discovery) {
                  discovery = (async () => {
                    // Installation discovery is shared by the run, not owned by the first map subtree.
                    const metadata = await liveAdapter.metadata?.(liveRequest, {
                      ...processContext,
                      signal: discoverySignal,
                    });
                    if (!metadata) return;
                    const old = record.harnesses?.[harness];
                    const warnings = [...(metadata.warnings ?? [])];
                    if (old && (old.version !== metadata.version || old.binary !== metadata.binary))
                      warnings.push(
                        `${harness} harness changed from ${old.binary}@${old.version ?? 'unknown'} to ${metadata.binary}@${metadata.version ?? 'unknown'}; completed effects remain reusable.`,
                      );
                    if (
                      old?.environment &&
                      metadata.environment &&
                      digest(old.environment) !== digest(metadata.environment)
                    )
                      warnings.push(
                        `${harness} inherited environment or scrubbed variable names changed; values are not recorded or fingerprinted.`,
                      );
                    // Project files follow the call's cwd, so only user-level edits are a change.
                    const userSources = (sources: typeof metadata.instructionSources) =>
                      sources?.filter((source) => source.scope === 'user');
                    if (
                      old?.instructionSources &&
                      metadata.instructionSources &&
                      digest(userSources(old.instructionSources)) !==
                        digest(userSources(metadata.instructionSources))
                    )
                      warnings.push(
                        `${harness} instruction sources changed since this run last used it; completed effects remain reusable.`,
                      );
                    (record.harnesses ??= {})[harness] = metadata;
                    record.harnessWarnings = [
                      ...new Set([...(record.harnessWarnings ?? []), ...warnings]),
                    ];
                    await save();
                    return metadata;
                  })();
                  // Abandoned waits must not leave an unobserved rejection behind.
                  discovery.catch(() => undefined);
                  metadataRequests.set(registration, discovery);
                }
                const metadata = await untilAborted(discovery, context.signal);
                if (metadata) {
                  cliVersion = metadata.version;
                  attempt.diagnostics = {
                    ...attempt.diagnostics,
                    binary: metadata.binary,
                    cliVersion: metadata.version,
                  };
                }
                context.signal.throwIfAborted();
              }
              if (projectDetection) {
                await untilAborted(projectDetection, context.signal);
                context.signal.throwIfAborted();
              }
              const conversation = (): ConversationCall => ({
                run: record,
                stepId: id,
                harness: liveAdapter,
                request: liveRequest,
                resumable,
                answer: structured ? answerBy : 'text',
                schema,
                stillRunning: stillRunning(),
                checkoutRefused: earlierCheckout?.refused,
                ...execution,
                identity,
              });
              const continueFrom = await startConversation(attempt, conversation());
              context.signal.throwIfAborted();
              // The last session does not go on after all, so its files are no start for a new one.
              if (!continueFrom && earlierCheckout && earlierCheckout.refused === undefined) {
                liveRequest = { ...liveRequest, cwd: await earlierCheckout.renew() };
                if (attempt.conversation) keepConversation(attempt, conversation());
                await untilAborted(Promise.resolve(detectProject(liveRequest)), context.signal);
                context.signal.throwIfAborted();
              }
              // A report is judged, and its verdict saved, while the agent waits for the answer.
              const gate =
                answerBy === 'report'
                  ? new ReportGate({
                      directory: await reportDirectory(id, context.attempt),
                      schema,
                      record: (attempt.report = { rejected: 0 }),
                      save: () => save(`Could not save a report of step ${id}`),
                      onRefused: ({ rawText, responseTruncated }) => {
                        attempt.response = rawText;
                        attempt.responseTruncated = responseTruncated;
                      },
                      onVerdict: (summary) => {
                        invocation.onProgress?.({ kind: 'status', summary });
                      },
                    })
                  : undefined;
              const invocation: HarnessInvocation = {
                ...processContext,
                ...(gate === undefined
                  ? {}
                  : { report: gate, signal: AbortSignal.any([context.signal, gate.overdue]) }),
                ...(attempt.conversation === undefined ? {} : { keepSession: true as const }),
                ...(continueFrom === undefined ? {} : { continueFrom }),
                policy: execution.policy,
                cliVersion,
                sessionId: attempt.requestedSessionId ?? null,
                transcriptPath: attempt.transcript?.path ?? null,
                onSession: async (sessionId) => {
                  if (attempt.sessionId != null) return;
                  attempt.sessionId = sessionId;
                  await save();
                },
                onProgress: (progress) => {
                  if (progress.model || progress.cliVersion)
                    attempt.diagnostics = {
                      ...attempt.diagnostics,
                      ...(progress.model ? { model: progress.model } : {}),
                      ...(progress.cliVersion ? { cliVersion: progress.cliVersion } : {}),
                    };
                  emit('agent.progress', id, step, {
                    harness,
                    progress,
                    sessionId: attempt.sessionId ?? attempt.requestedSessionId ?? null,
                  });
                },
                onOutput: async (stream, chunk) => {
                  if (!transcript) return;
                  try {
                    await transcript.write(stream, chunk);
                    attempt.transcript = transcript.snapshot();
                  } catch (cause) {
                    const failure = await checkpointError(
                      'save',
                      stateDir,
                      record.id,
                      cause,
                      `Could not write transcript for step ${id}`,
                    );
                    if (!checkpointProblems.includes(failure)) checkpointProblems.push(failure);
                    controller.abort(failure);
                    throw failure;
                  }
                },
              };
              let response;
              const ended = new AbortController();
              let watching: Promise<string | undefined> | undefined;
              /**
               * What is left to do for the conversation once the program has ended. Only after the
               * attempt has its usage, which a call that waits for the slot reads at once.
               */
              const settleConversation = async (): Promise<void> => {
                await recoverUsage(attempt, { harness: liveAdapter, request: liveRequest });
                const problem = await watching;
                if (problem !== undefined)
                  record.harnessWarnings = [
                    ...new Set([...(record.harnessWarnings ?? []), problem]),
                  ];
              };
              try {
                let permit = reservedPermit;
                if (!permit) {
                  // A step refused for its spent sessions stops the run, so a call that still waits
                  // for its turn must not start.
                  const admission = limiter.acquire(
                    harness,
                    AbortSignal.any([context.signal, budget.signal]),
                  );
                  emitAdmission('agent.queued', id, step, harness, 0);
                  permit = await admission.catch((error: unknown) => {
                    context.signal.throwIfAborted();
                    throw budget.error ?? error;
                  });
                }
                try {
                  context.signal.throwIfAborted();
                  emitAdmission('agent.admitted', id, step, harness, permit.waitedMs);
                  // Nothing goes on with the sessions before a new one.
                  if (!continueFrom && !stillRunning()) await leaveConversations(step, attempt);
                  // Saved before the harness is called: a crash from here on leaves a session.
                  delete attempt.endedBy;
                  if (answersWithoutProgram(liveAdapter)) attempt.simulated = true;
                  try {
                    await save();
                    if (!reservedPermit && budget.error) throw budget.error;
                    // Last, with nothing to wait for before the program starts.
                    keepRunning();
                  } catch (error) {
                    attempt.endedBy = 'no-session';
                    throw error;
                  }
                  emit('agent.started', id, step, {
                    harness,
                    sessionId: attempt.requestedSessionId ?? null,
                    model: request.options.model ?? null,
                    cliVersion,
                    ...(attempt.continues === undefined
                      ? {}
                      : { continues: attempt.continues.attempt }),
                  });
                  if (attempt.conversation) watching = keepPrivate(attempt, ended.signal);
                  response = await liveAdapter
                    .invoke(liveRequest, invocation)
                    .catch((error: unknown) => {
                      const ended = gate && endedAfterReport(gate, error, context.signal);
                      if (!ended) throw error;
                      // A program that was killed or crashed has not said whether it refused a
                      // tool, and unknown is not none. Its error then stays the outcome.
                      if (
                        gate.accepted &&
                        onPermissionDenied === 'fail' &&
                        ended.permissionDenials === undefined
                      ) {
                        step.warnings = [
                          `The accepted report does not count: onPermissionDenied is 'fail', and ${harness} ended before it said whether it had refused a tool.`,
                        ];
                        throw error;
                      }
                      return ended;
                    });
                  if (reviewed?.warnings.length)
                    response = {
                      ...response,
                      warnings: [...reviewed.warnings, ...(response.warnings ?? [])],
                    };
                } finally {
                  gate?.close();
                  permit.release();
                  ended.abort();
                }
              } catch (error) {
                const evidence = harnessEvidence(error);
                if (evidence) {
                  attempt.usage =
                    evidence.usage === null
                      ? null
                      : normalizeUsage(evidence.usage, request.options.model ?? null);
                  attempt.diagnostics = mergeDiagnostics(attempt.diagnostics, evidence.diagnostics);
                  attempt.sessionId = preserveFirstSessionId(attempt, evidence.sessionId);
                  keepResponse(attempt, evidence);
                }
                const { onError, throwOn } = agentOptions;
                const saves = (kind: ErrorKind): boolean =>
                  scopes.saves(kind, { settled: onError === 'return', throwOn });
                await settleConversation();
                if (error instanceof HarnessError) {
                  const denials = error.permissionDenials ?? 0;
                  if (denials > 0)
                    step.warnings = [
                      `Role ${profile.name}: ${String(denials)} permission denials reported.`,
                    ];
                  throw idleTimeoutError(
                    profileLimitError(error, id, profile.name, execution, saves),
                    id,
                    profile.name,
                    execution,
                    saves,
                  );
                }
                throw idleTimeoutError(error, id, profile.name, execution, saves);
              }
              attempt.usage = normalizeUsage(response.usage, request.options.model ?? null);
              if (reviewing) attempt.usage = reviewUsage(attempt.usage);
              attempt.sessionId = preserveFirstSessionId(attempt, response.sessionId);
              keepResponse(attempt, boundedResponse(response.text));
              await settleConversation();
              attempt.diagnostics = agentDiagnosticsSchema.parse({
                ...mergeDiagnostics(attempt.diagnostics, {
                  ...(response.turns === undefined ? {} : { turns: response.turns }),
                  ...(response.permissionDenials === undefined
                    ? {}
                    : { permissionDenials: response.permissionDenials }),
                  ...(response.warnings === undefined ? {} : { warnings: [...response.warnings] }),
                  ...response.diagnostics,
                }),
                ...(transcript ? { transcript: transcript.snapshot() } : {}),
              });
              if (response.warnings !== undefined) step.warnings = [...response.warnings];
              const warning = denialWarning(response.permissionDenials, attempt.diagnostics);
              if (warning !== undefined) {
                step.warnings = [...(step.warnings ?? []), warning];
                if (onPermissionDenied === 'fail')
                  throw new HarnessError({
                    harness,
                    kind: 'permission',
                    exit: { code: 0, signal: null },
                    failure: null,
                    reason: warning,
                    stderr: '',
                    stdout: '',
                    usage: attempt.usage,
                    sessionId: response.sessionId,
                    diagnostics: attempt.diagnostics,
                    rawText: response.text,
                  });
              }
              let output: T;
              try {
                const raw: unknown = gate
                  ? gate.answer(harness, response)
                  : structured || reviewing
                    ? JSON.parse(response.text)
                    : response.text;
                output = schema.parse(
                  reviewed
                    ? {
                        ...reviewAnswerSchema.parse(raw),
                        reviewed: { from: reviewed.from, to: reviewed.to },
                      }
                    : raw,
                );
              } catch (error) {
                if (error instanceof z.ZodError)
                  attempt.validationIssues = jsonValue(error.issues) as JsonValue[];
                throw error;
              }
              return answered(step, attempt, output);
            },
            reported: (prior) => {
              const report = savedReport(prior);
              if (!structured || !report) return undefined;
              const { attempt, value } = report;
              const answer = acceptedAnswer(schema, value);
              const obstacle = !sameButForSchema(prior, attempt, { ...execution, identity })
                ? 'its definition has changed'
                : (reportObstacle(record, id, report) ??
                  (answer ? undefined : 'the current schema refuses it'));
              if (obstacle !== undefined) noteUnusedReport(id, report, obstacle);
              if (obstacle !== undefined || !answer) return undefined;
              return {
                report,
                result: (step) => {
                  const warning = denialWarning(
                    attempt.diagnostics?.['permissionDenials'],
                    attempt.diagnostics,
                  );
                  if (warning !== undefined) step.warnings = [...(step.warnings ?? []), warning];
                  return answered(step, attempt, answer.output);
                },
              };
            },
            identity,
            ...(agentOptions.onError === undefined ? {} : { onError: agentOptions.onError }),
            ...(agentOptions.throwOn === undefined ? {} : { throwOn: agentOptions.throwOn }),
            request: requestSummary(request, execution, promptTemplate),
            phase,
            legacyDependencies: legacyRequest,
            legacySchema: legacyAgentResultSchema(schema),
            ...(isolation === undefined
              ? {}
              : {
                  isolation: {
                    value: isolation,
                    cwd: request.cwd,
                    resumable:
                      answerBy === 'report' ||
                      whyNotKept({ policy: execution.policy, able: resumable }) === undefined,
                    earlier: (attempt: AttemptRecord) =>
                      lastSession(record, id, attempt, {
                        ...execution,
                        identity,
                        able: resumable,
                        stillRunning: stillRunning(),
                      }),
                  },
                }),
          });
          return select(result);
        });
      }
      function object<T>(
        id: string,
        agentOptions: TOptions & { readonly schema: z.ZodType<T>; readonly onError: 'return' },
      ): Promise<Settled<AgentResult<T>>>;
      function object<T, TMode extends ErrorMode = 'throw'>(
        id: string,
        agentOptions: TOptions & {
          readonly schema: z.ZodType<T>;
          readonly onError?: TMode | undefined;
        },
      ): Promise<EffectResult<AgentResult<T>, TMode>>;
      function object<T>(
        id: string,
        agentOptions: TOptions & { readonly schema: z.ZodType<T> },
      ): Promise<AgentResult<T> | Settled<AgentResult<T>>> {
        return invoke(
          id,
          agentOptions,
          () => agentOptions.schema,
          true,
          (result) => result,
        );
      }
      function value<T>(
        id: string,
        agentOptions: TOptions & { readonly schema: z.ZodType<T>; readonly onError: 'return' },
      ): Promise<Settled<T>>;
      function value<T, TMode extends ErrorMode = 'throw'>(
        id: string,
        agentOptions: TOptions & {
          readonly schema: z.ZodType<T>;
          readonly onError?: TMode | undefined;
        },
      ): Promise<EffectResult<T, TMode>>;
      function value<TMode extends ErrorMode = 'throw'>(
        id: string,
        agentOptions: TOptions & { readonly schema?: never; readonly onError?: TMode | undefined },
      ): Promise<EffectResult<string, TMode>>;
      function value<T>(
        id: string,
        agentOptions: TOptions & { readonly schema?: z.ZodType<T> },
      ): Promise<T | string | Settled<T | string>> {
        const onError = agentOptions.onError;
        return invoke<T | string, ErrorMode, T | string | Settled<T | string>>(
          id,
          agentOptions,
          // eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing -- Explicit null is an invalid schema, not text mode.
          () => (agentOptions.schema === undefined ? z.string() : agentOptions.schema),
          agentOptions.schema !== undefined,
          (result) => {
            if (onError === 'return') {
              const settled = result as Settled<AgentResult<T | string>>;
              return settled.ok ? { ok: true, value: settled.value.output } : settled;
            }
            return (result as AgentResult<T | string>).output;
          },
        );
      }
      function text<TMode extends ErrorMode = 'throw'>(
        id: string,
        agentOptions: TOptions & { readonly onError?: TMode | undefined },
      ): Promise<EffectResult<AgentResult<string>, TMode>> {
        return invoke(
          id,
          agentOptions,
          () => z.string(),
          false,
          (result) => result,
        );
      }
      function review<TMode extends ErrorMode = 'throw'>(
        id: string,
        agentOptions: Omit<TOptions, 'prompt'> & { readonly onError?: TMode | undefined },
      ): Promise<EffectResult<AgentResult<Review>, TMode>> {
        return invoke(
          id,
          agentOptions,
          () => reviewSchema,
          false,
          (result) => result,
          true,
        );
      }
      const agentClient: ReviewingAgentClient<TOptions> = {
        // Cast: the public signatures type the result's worktree from the call's options.
        // agentResultIdentitySchema requires it for every call that passes one, also on replay.
        text: text as AgentClient<TOptions>['text'],
        object: object as AgentClient<TOptions>['object'],
        review: review as unknown as ReviewingAgentClient<TOptions>['review'],
        value,
        bind: (bound) => bindAgent(agentClient, bound, bindHooks(harness)),
      };
      return agentClient;
    }

    /**
     * Claim a step owned by a committed settled map item or settled child frame without visiting
     * its call site: mark matching policy rules and emit step.replayed.
     */
    function replayedStep(id: string, step: StepRecord): void {
      if (step.kind !== 'sleep')
        policy.forEach((rule, index) => {
          if (
            (rule.kind === undefined || rule.kind === step.kind) &&
            matchesStepGlob(rule.match ?? '**', id)
          )
            matchedPolicy.add(index);
        });
      emit('step.replayed', id, step);
    }

    const map = createMap({
      isClosed: () => closed,
      isInEffect: () => inEffect.getStore() !== undefined,
      launch: (id, work, effect) => launch(id, effect, work),
      scopes,
      names,
      operations,
      origins,
      cwd,
      record,
      maps,
      used,
      visitedMaps,
      mapInvocations,
      executionNonce,
      save,
      acceptCodeChange: Boolean(options.acceptCodeChange),
      nextSeq: () => nextSeq++,
      frame: () => children.frame,
      isCheckpointFailure: (error) => checkpointProblems.includes(error as CheckpointError),
      divergence,
      replayChild: (id) => {
        children.replay(id);
      },
      replayed: replayedStep,
    });

    function scopeEntry<T>(action: () => T): T {
      try {
        assertOpen();
        if (inEffect.getStore())
          throw new Error('Do not nest workflow operations inside a local effect callback.');
        return action();
      } catch (error) {
        if (!(error instanceof CancelledError)) origins.markFatal(error);
        throw error;
      }
    }
    // Observation guards are authoring errors: settled maps must never journal them as item data.
    function observe<T>(action: () => T): T {
      try {
        if (inEffect.getStore() === 'poll')
          throw new Error('Poll observers cannot call context operations.');
        if (observationsClosed)
          throw new Error('Workflow is closed; await all workflow operations.');
        return action();
      } catch (error) {
        if (!(error instanceof CancelledError)) origins.markFatal(error);
        throw error;
      }
    }
    function phase(title: string, options?: PhaseOptions): void;
    function phase<T>(title: string, body: () => Promise<T>, options?: PhaseOptions): Promise<T>;
    function phase<T>(
      title: string,
      bodyOrOptions?: PhaseOptions | (() => Promise<T>),
      options?: PhaseOptions,
    ): void | Promise<T> {
      if (typeof bodyOrOptions === 'function') {
        // Validate before launch; errors from the body itself stay ordinary item failures.
        const info = observe(() => {
          assertOpen();
          return observations.checkPhase(title, options);
        });
        return launch(`phase: ${title}`, null, () => observations.scoped(info, bodyOrOptions));
      }
      observe(() => {
        observations.setPhase(title, bodyOrOptions);
      });
    }
    const questions = new RunQuestions({
      record,
      stateDir,
      activity,
      clock,
      waitMode: options.waitMode ?? 'suspend',
      skipTimers: options.rehearsal !== undefined,
      observe: (id, source, context) => {
        // Rehearsal stubs cover poll observers too: a matched wait completes with a synthesized
        // terminal value, still parsed by the poll schema, and its observer never runs.
        options.rehearsal?.onSchema?.(id, source.schema);
        const stub = options.rehearsal?.localStep?.(id, schemaJson(source.schema));
        if (stub !== undefined)
          return Promise.resolve({ result: { done: true, value: stub.output } });
        // Inner commands stop with the observation's own signal (deadline, observeTimeoutMs,
        // cancellation) and when the observation settles.
        const innerExec = stepExec({
          owner: { kind: 'wait', id },
          cwd: context.cwd,
          attempt: context.attempt,
          signal: context.signal,
          isolated: false,
          active: () => !closed,
        });
        return inEffect.run('poll', async () => {
          let result: Awaited<ReturnType<typeof observePoll>>;
          try {
            // A command poll runs its command through this same exec, then calls done.
            result = await observePoll(source, { ...context, exec: innerExec.exec });
          } finally {
            await innerExec.close(
              new Error(`Wait ${id}: its observation settled; inner command terminated.`),
            );
          }
          // Export-only, like a step's: RunQuestions commits it only for the observation whose
          // `done: true` completes the wait, right before the completion save that persists it, so
          // a discarded, abandoned, timed-out, drained or closed observation never writes. No
          // identity, replay or reuse path reads it.
          return {
            result,
            commit: () => {
              const step = record.steps[id];
              if (step) recordInnerCommands(record.steps, step, innerExec.records());
            },
          };
        });
      },
      isFatal: (error) => origins.isFatal(error),
      guard: (action) => inEffect.run('poll', action),
      save,
      emit: (type, id, step) => {
        emit(
          type,
          id,
          step,
          type === 'wait.opened'
            ? {
                data: jsonValue({ question: step.question?.request ?? null }),
                at: new Date(clockNow(clock)).toISOString(),
              }
            : {},
        );
      },
      rehearsalLimit: (id, checks) => {
        try {
          options.rehearsal?.onPollLimit?.({ waitId: id, checks });
        } catch {
          /* An observer cannot change the rehearsal. */
        }
      },
      tolerated: (id, step, { consecutive, tolerate, message, at, code }) => {
        // Committed by the caller's save with lastError; outside eventCounts, so it never replays.
        const event = observations.appendRuntime({
          at: new Date(at).toISOString(),
          type: 'wait.tolerated',
          phase: step.phase ?? null,
          total: null,
          message: message.slice(0, 1024),
          data: jsonValue({
            consecutive,
            tolerate,
            ...(code === undefined ? {} : { code: code.slice(0, 128) }),
          }),
          stepId: id,
          ...(step.frame == null ? {} : { frame: step.frame }),
        });
        return () => {
          notify({
            ...event,
            message: event.message ?? '',
            attempt: step.attempts,
            runId: record.id,
            replayed: false,
          });
        };
      },
      beforeLive,
      nextSeq: () => nextSeq++,
      launchStamp: takeLaunchStamp,
      mapItems: () => recordedMapItems(names.items),
      launchItems: () => scopes.items,
      warn: (message) => {
        // Persisted by the next completion, failure or suspension save; bounded like worktrees.
        record.waitWarnings = [...new Set([...(record.waitWarnings ?? []), message])].slice(-20);
      },
      fail: (error) => {
        origins.markFatal(error);
        controller.abort(error);
      },
    });
    // A drain rejects no wait: it stops the checks, and the run suspends once nothing else runs.
    if (draining.signal.aborted) questions.drain();
    else
      draining.signal.addEventListener(
        'abort',
        () => {
          questions.drain();
        },
        { once: true },
      );
    const supportsInbox = options.store === undefined || options.store.stateDir !== undefined;
    const ask = <T>(leaf: string, options: AskOptions<T>): Promise<T> => {
      const id = names.qualify(leaf);
      return launch(
        id,
        'ask',
        async () => {
          if (inEffect.getStore())
            throw new Error(
              'Nested durable steps are unsupported; compose questions in the workflow body.',
            );
          if (!supportsInbox)
            throw new Error(
              'This RunStore has no filesystem inbox. Durable questions require FileRunStore or a store implementing the same stateDir protocol.',
            );
          scopes.signal.throwIfAborted();
          if (used.has(id)) throw duplicateStepId(id, names.describe(id));
          if (record.children?.[id])
            throw new Error(`Question ${id} collides with a recorded child frame.`);
          used.add(id);
          scopes.step(id);
          const registered = await questions.register(
            id,
            options,
            observations.phase?.title ?? null,
            scopes.running,
          );
          operations.changed();
          return registered.answer;
        },
        true,
      );
    };
    function waitOperation<T>(
      leaf: string,
      sources: WaitSources,
      project: (outcome: SignalOutcome<JsonValue> | PollOutcome<JsonValue> | DeadlineOutcome) => T,
      validate?: () => void,
    ): Promise<T> {
      const id = names.qualify(leaf);
      return launch(
        id,
        'wait',
        async () => {
          if (inEffect.getStore())
            throw new Error(
              'Nested durable operations are unsupported inside a local effect or poll observer.',
            );
          validate?.();
          if (sources.signal && !supportsInbox)
            throw new Error('Signal waits require a RunStore with the filesystem inbox protocol.');
          scopes.signal.throwIfAborted();
          if (used.has(id)) throw duplicateStepId(id, names.describe(id));
          if (record.children?.[id])
            throw new Error(`Wait ${id} collides with a recorded child frame.`);
          used.add(id);
          scopes.step(id);
          const registered = await questions.wait(
            id,
            sources,
            observations.phase?.title ?? null,
            scopes.running,
          );
          operations.changed();
          return project(await registered.answer);
        },
        true,
      );
    }
    // A local step's effect, called synchronously inside its tracked operation.
    function localStep<T, TMode extends ErrorMode = 'throw'>(
      id: string,
      step: StepDefinition<T> & { readonly onError?: TMode | undefined },
    ): Promise<EffectResult<T, TMode>> {
      const isolation =
        step.worktree === undefined
          ? undefined
          : resolveWorktree(commandWorktreeSchema.parse(step.worktree));
      const { retry, timeoutMs } = step;
      return effect<T, TMode>({
        id,
        kind: 'step',
        dependencies: step.input,
        schema: step.schema,
        execution: resolvePolicy(id, 'step', { retry, timeoutMs }, {}, policy, matchedPolicy),
        action:
          options.rehearsal === undefined
            ? step.run
            : (context) => {
                options.rehearsal?.onSchema?.(id, step.schema);
                const stub = options.rehearsal?.localStep?.(id, schemaJson(step.schema));
                if (stub !== undefined) return step.schema.parse(stub.output);
                if (isolation !== undefined) throw new ConfigurationError(unstubbedStepMessage(id));
                return step.run(context);
              },
        local: step,
        ...(step.onError === undefined ? {} : { onError: step.onError }),
        ...(step.throwOn === undefined ? {} : { throwOn: step.throwOn }),
        ...(isolation === undefined ? {} : { isolation: { value: isolation, cwd } }),
      });
    }
    // One version-identified step per call (ADR 0066 section 3). Validation, provider resolution
    // and the capability check fail before any record, attributed to the call's step ID. A decider
    // roster entry calls it with its binding, which presets the provider and model (section 2).
    const decideCall: DecideCall = (leaf, settings, binding) => {
      const id = names.qualify(leaf);
      let prepared: PreparedDecision;
      try {
        prepared = prepareDecision(decisionProviders, children.definition, id, settings, binding);
      } catch (error) {
        return launch<never>(id, 'step', () => {
          throw error;
        });
      }
      // The answers are projected inside the tracked operation, so the promise the body gets is
      // the one an unawaited failure check and a settled map's failure drain watch.
      return launch(id, 'step', async () => {
        const outcome = await localStep<DecisionResult, ErrorMode>(id, prepared.step);
        if (!prepared.settled) return (outcome as DecisionResult).answers;
        const settled = outcome as Settled<DecisionResult>;
        return settled.ok ? { ok: true, value: settled.value.answers } : settled;
      });
    };
    // Roster agents are bound over the context's own clients, with the bind hooks those use.
    const readRoster = rosterReader(
      (harness, entry) =>
        bindRole(
          harness === 'claude'
            ? context.claude
            : harness === 'codex'
              ? context.codex
              : (context.agent as (name: string) => AgentClient<AgentOptions>)(harness),
          { name: entry, harness },
          bindHooks(harness),
        ),
      (binding) => (leaf, settings) => decideCall(leaf, settings, binding),
    );
    const context: WorkflowContext = {
      agent: (name: string) => client(name),
      workflow: children.invoke,
      cwd,
      // Cast: TypeScript cannot match one generic implementation against the overload pair.
      readFile: (<TMode extends ErrorMode = 'throw'>(
        leaf: string,
        path: string,
        settings?: ReadFileOptions & { readonly onError?: TMode | undefined },
      ): Promise<EffectResult<ReadFileResult, TMode, FileStepError>> => {
        const id = names.qualify(leaf);
        const phase = observations.phase;
        return launch(id, 'read-file', async () => {
          const checked = readFileOptionsSchema.parse(settings ?? {});
          const target = await fileTarget('read', cwd, path, checked.allowOutsideCwd);
          const onError = checked.onError as TMode | undefined;
          return effect<ReadFileResult, TMode>({
            id,
            kind: 'read-file',
            schema: readFileResultSchema,
            execution: resolvePolicy(id, 'step', {}, {}, policy, matchedPolicy),
            action: async (context) => {
              const stub = options.rehearsal?.localStep?.(id, schemaJson(readFileResultSchema));
              return stub
                ? readFileResultSchema.parse(stub.output)
                : target.attempt(context.signal, (resolved) =>
                    snapshotFile(resolved, checked.maxBytes ?? 1_048_576, context.signal, path),
                  );
            },
            identity: stepIdentity({
              kind: 'read-file',
              path: target.path,
              schema: schemaJson(readFileResultSchema),
              // Only 'return' enters identity, so existing reads keep their fingerprints.
              ...(onError === 'return' ? { onError } : {}),
            }),
            phase,
            ...(onError === undefined ? {} : { onError }),
            ...(target.unresolved === undefined ? {} : { unresolvedPath: target.unresolved }),
          });
        });
      }) as WorkflowContext['readFile'],
      writeFile: (<TMode extends ErrorMode = 'throw'>(
        leaf: string,
        path: string,
        content: string,
        settings?: WriteFileOptions & { readonly onError?: TMode | undefined },
      ): Promise<EffectResult<WriteFileResult, TMode, FileStepError>> => {
        const id = names.qualify(leaf);
        const phase = observations.phase;
        return launch(id, 'write-file', async () => {
          const { onError: checkedOnError, ...checked } = writeFileOptionsSchema.parse(
            settings ?? {},
          );
          if (typeof content !== 'string') throw new Error('File content must be a string.');
          const target = await fileTarget('write', cwd, path, checked.allowOutsideCwd);
          const onError = checkedOnError as TMode | undefined;
          return effect<WriteFileResult, TMode>({
            id,
            kind: 'write-file',
            schema: writeFileResultSchema,
            execution: resolvePolicy(id, 'step', {}, {}, policy, matchedPolicy),
            action: async (context) => {
              const stub = options.rehearsal?.localStep?.(id, schemaJson(writeFileResultSchema));
              return stub
                ? writeFileResultSchema.parse(stub.output)
                : target.attempt(context.signal, (resolved) =>
                    replaceFile(
                      resolved,
                      content,
                      checked as WriteFileOptions,
                      context.signal,
                      path,
                      // By where the file really is, not by `allowOutsideCwd`.
                      contained(cwd, resolved) ? 'umask' : 'private',
                    ),
                  );
            },
            identity: stepIdentity({
              kind: 'write-file',
              path: target.path,
              sha256: fileDigest(content),
              ifMatch: checked.ifMatch ?? null,
              createOnly: checked.ifMatch === null,
              schema: schemaJson(writeFileResultSchema),
              // Only 'return' enters identity, so existing writes keep their fingerprints.
              ...(onError === 'return' ? { onError } : {}),
            }),
            phase,
            ...(onError === undefined ? {} : { onError }),
            ...(target.unresolved === undefined ? {} : { unresolvedPath: target.unresolved }),
          });
        });
      }) as WorkflowContext['writeFile'],
      // Cast: TypeScript cannot match one generic implementation against the overload pair.
      merge: (<TMode extends ErrorMode = 'throw'>(
        leaf: string,
        changes: readonly (WorktreeChange | WorktreeHandle)[],
        settings: MergeOptions & { readonly onError?: TMode | undefined } = {},
      ): Promise<EffectResult<MergeResult, TMode>> => {
        const id = names.qualify(leaf);
        return launch(id, 'merge', () => {
          // onError is the effect's failure mode: it enters identity through effect(), never the
          // dependencies, and Git never sees it.
          const { onError: checkedOnError, ...checked } = mergeOptionsSchema.parse(
            settings,
          ) as MergeOptions;
          const onError = checkedOnError as TMode | undefined;
          const inputs = z
            .array(z.union([worktreeChangeSchema, worktreeHandleSchema]))
            .parse(changes);
          if (checked.from && inputs.length)
            throw new Error('A merge with from publishes that result as it is; pass no changes.');
          const dependencies = jsonValue({
            changes: inputs.map((change) =>
              'id' in change
                ? isolationIdentity(change)
                : { base: change.base, commit: change.commit },
            ),
            strategy: checked.strategy ?? 'rebase',
            onConflict: checked.onConflict ?? 'report',
            target: checked.target ?? 'ref',
            // Present only when requested, so merges without them keep their identity. The author
            // stays as requested ('git-config' is resolved when the merge is prepared).
            ...(checked.commit
              ? {
                  commit: {
                    message: checked.commit.message,
                    author: checked.commit.author ?? 'quiet-choir',
                  },
                }
              : {}),
            ...(checked.onto ? { onto: checked.onto } : {}),
            ...(checked.from
              ? { from: { base: checked.from.base ?? null, commit: checked.from.commit } }
              : {}),
          });
          return effect<MergeResult, TMode>({
            id,
            kind: 'merge',
            dependencies,
            schema: mergeResultSchema,
            identitySchema: mergeResultIdentitySchema,
            ...(onError === undefined ? {} : { onError }),
            execution: resolvePolicy(id, 'step', {}, {}, [], matchedPolicy),
            // Under rehearsal every merge is synthesized: unchanged inputs integrate nothing, and
            // captured commits and handles are previewed in a discarded object store (#310).
            ...(rehearsalWorktrees
              ? {
                  action: async (
                    context: StepContext,
                    step: StepRecord,
                    attempt: AttemptRecord,
                  ) => {
                    const synthesized = await rehearsalWorktrees.merge(
                      id,
                      inputs,
                      checked,
                      context,
                      step,
                      attempt.startedAt,
                    );
                    notifyWorktree(synthesized.event);
                    return synthesized.result;
                  },
                }
              : {
                  action: (
                    context: StepContext,
                    step: StepRecord,
                    attempt: AttemptRecord,
                    releaseAfterSave: (release: () => void) => void,
                  ) =>
                    worktrees.merge(id, inputs, checked, context, step, attempt, releaseAfterSave),
                }),
          });
        });
      }) as WorkflowContext['merge'],
      worktree: (leaf, settings = {}) => {
        const id = names.qualify(leaf);
        return launch(id, 'worktree', () => {
          const parsed = worktreeCreateSchema.parse(settings);
          return effect({
            id,
            kind: 'worktree',
            dependencies: parsed,
            schema: worktreeHandleSchema,
            execution: resolvePolicy(id, 'step', {}, {}, [], matchedPolicy),
            action: async (context: StepContext, step: StepRecord, attempt: AttemptRecord) => {
              if (!rehearsalWorktrees)
                return worktrees.create(id, parsed.base, context, step, attempt);
              const { handle, event } = await rehearsalWorktrees.handle(
                id,
                parsed.base,
                context,
                step,
                attempt,
              );
              notifyWorktree(event);
              return handle;
            },
          });
        });
      },
      exec: Object.assign(
        <TMode extends ErrorMode = 'throw'>(
          id: string,
          command: Command,
          settings: ExecOptions & { readonly onError?: TMode | undefined } = {},
        ) => exec<ExecResult, TMode>(id, command, settings, null),
        {
          json: <T, TMode extends ErrorMode = 'throw'>(
            id: string,
            command: Command,
            settings: ExecOptions & {
              readonly schema: z.ZodType<T>;
              readonly onError?: TMode | undefined;
            },
          ): Promise<EffectResult<T, TMode, ExecStepError>> => {
            const { schema, ...rest } = settings;
            return exec<T, TMode>(id, command, rest, schema);
          },
        },
      ) as ExecFunction,
      now: (id) =>
        context.step(id, {
          // Identified by NOW_STEP_VERSION, not callback text. Bump it only if ctx.now's recorded
          // behavior or result contract changes, never for refactors: a bump strands completed
          // now steps. test/builtin-identity.test.ts pins it.
          version: NOW_STEP_VERSION,
          identity: 'version',
          input: null,
          schema: z.number().int().nonnegative(),
          run: () => clockNow(clock),
        }),
      budget: (id) => {
        // Captured at invocation, like the prefix of the step's own ID.
        const scope = names.path;
        return context.step(id, {
          // Identified by BUDGET_STEP_VERSION, not callback text; test/builtin-identity.test.ts pins it.
          version: BUDGET_STEP_VERSION,
          identity: 'version',
          input: null,
          schema: budgetObservationSchema,
          run: () => observeBudget(record, runBudget, (step) => names.contains(scope, step)),
        });
      },
      decide: ((leaf: string, settings: unknown) =>
        decideCall(leaf, settings)) as WorkflowContext['decide'],
      // Cast: WaitSources<N> types previous.note for the author from noteSchema; the runtime passes
      // stored JSON, validated with noteSchema when the poll has one.
      wait: <const S extends WaitSources<N>, N extends JsonInput = JsonValue>(
        id: string,
        sources: S & WaitSources<N>,
      ) =>
        waitOperation(
          id,
          sources as unknown as WaitSources,
          (outcome) => outcome as WaitOutcome<S>,
        ),
      sleepUntil: (id, deadline) => waitOperation(id, { deadline }, () => null),
      // Cast: one implementation serves the inferred overload and the observer and command ones.
      poll: <T, N extends JsonInput = JsonValue>(
        id: string,
        settings:
          | PollOptions<T, N>
          | CommandPollOptions<T, unknown, N>
          | PollCallOptions<T, unknown, N, PollResult<PollReadonly<T>, PollReadonly<N>>>,
      ) =>
        waitOperation(
          id,
          {
            // PollContext<N> types previous.note for the author from noteSchema; the runtime passes stored
            // JSON, validated with noteSchema when the poll has one.
            poll: settings as AnyPollSource,
            ...(settings.timeoutMs === undefined ? {} : { timeoutMs: settings.timeoutMs }),
            ...(settings.deadline === undefined ? {} : { deadline: settings.deadline }),
          },
          (outcome) => outcome as PollOutcome<T> | DeadlineOutcome,
          () => {
            if (
              settings.timeoutMs === undefined &&
              (settings as { deadline?: number }).deadline === undefined
            )
              throw new Error('Poll requires timeoutMs or deadline.');
          },
        ),
      ask,
      approve: (id, options) => ask(id, { ...options, schema: approvalSchema }),
      phase,
      log(message, data) {
        observe(() => {
          observations.log(message, data);
        });
      },
      runId: record.id,
      get signal() {
        // The body can act on it once a drain aborts it, and nothing would show that afterwards.
        scopes.markUnfinished();
        return scopes.signal;
      },
      id: stepId,
      scope: (prefix, action) =>
        launch('scope', null, () => {
          const path = scopeEntry(() => {
            if (typeof action !== 'function') throw new Error('Scope requires a callback.');
            return names.prefix(prefix);
          });
          return names.run(path, action);
        }),
      within: (prefix) =>
        bindContext(
          context,
          names,
          scopeEntry(() => names.bind(prefix)),
          bindHooks,
          () => children.definition.roster,
          decideCall,
        ),
      claude: client<ClaudeOptions>('claude'),
      codex: client<CodexOptions>('codex'),
      // The running definition's roster, so an inline child sees its own entries (#579).
      get roster() {
        return readRoster(children.definition.roster) as WorkflowContext['roster'];
      },
      step: <T, TMode extends ErrorMode = 'throw'>(
        leaf: string,
        step: StepDefinition<T> & { readonly onError?: TMode | undefined },
      ): Promise<EffectResult<T, TMode>> => {
        const id = names.qualify(leaf);
        return launch(id, 'step', () => localStep(id, step));
      },
      sleep: (leaf, milliseconds) => {
        const id = names.qualify(leaf);
        if (record.steps[id]?.kind !== 'sleep')
          return waitOperation(
            leaf,
            { timeoutMs: milliseconds },
            () => null,
            () => {
              if (!Number.isFinite(milliseconds) || milliseconds < 0)
                throw new Error(`Step ${id}: Sleep duration must be finite and nonnegative.`);
            },
          );
        return launch(id, 'sleep', () => {
          if (
            !Number.isFinite(milliseconds) ||
            milliseconds < 0 ||
            milliseconds > Number.MAX_SAFE_INTEGER - clockNow(clock)
          )
            throw new Error(
              `Step ${id}: Sleep duration must be a finite nonnegative safe duration (got ${String(milliseconds)}).`,
            );
          return effect({
            id,
            kind: 'sleep',
            dependencies: milliseconds,
            schema: z.null(),
            execution: resolvePolicy(id, 'sleep', {}, {}, [], matchedPolicy),
            action: async (context, step) => {
              context.signal.throwIfAborted();
              if (options.rehearsal === undefined)
                await waitUntil(step.wakeAt ?? clockNow(clock), context.signal, clock);
              return null;
            },
            wakeAt: clockNow(clock) + milliseconds,
          });
        });
      },
      map,
    };
    record.status = 'running';
    record.error = null;
    record.output = null;
    record.rootCause = null;
    delete record.interruptedBy;
    const started = observations.lifecycle('run.started');
    // Said again on every execution, because the cap can come and go. A raw Codex call says it later.
    if (record.harnessWarnings?.includes(codexCostNotice))
      record.harnessWarnings = record.harnessWarnings.filter((text) => text !== codexCostNotice);
    const usesCodex =
      Object.values(capabilities.profiles).some((role) => role.harness === 'codex') ||
      Object.values(record.steps).some((step) => step.harness === 'codex');
    if (usesCodex) noteCodexCost();
    await save();
    notify({
      ...started,
      message: 'Run started.',
      attempt: 0,
      runId: record.id,
      ...(record.harnessWarnings?.includes(codexCostNotice) ? { warnings: [codexCostNotice] } : {}),
    });
    const quiet = activity.quiet(
      () => questions.shouldSuspend,
      () => questions.scan(),
    );
    /** The result of a saved suspension, for the quiescent path and the window gate alike. */
    const suspendedResult = async (): Promise<WorkflowResult<TOutput>> => ({
      ...structuredClone(record),
      status: 'suspended',
      output: null,
      pending: await pendingOperations(record, stateDir, options.commandLauncher),
      resumeCommand: record.launch
        ? workflowArgv(
            options.commandLauncher,
            'resume',
            record.id,
            '--state-dir',
            stateDir,
            ...launchPolicyFlags(record.launch),
          )
        : null,
    });
    try {
      signal.throwIfAborted();
      let bodyOutput: { value: TOutput } | undefined;
      const bodyContext = context as unknown as WorkflowContext<
        WorkflowHarnesses<H>,
        TStrict,
        TChildren
      >;
      // This promise always has a rejection handler, even when suspension abandons the body.
      const body = Promise.resolve().then(() =>
        observations.run(() => definition.run(bodyContext, input.body)),
      );
      const completedBody = body.then(async (value) => {
        bodyOutput = { value };
        await operations.drain();
        return { kind: 'completed' as const, value };
      });
      const result = await Promise.race([
        completedBody,
        quiet.then(() => ({ kind: 'quiet' as const })),
      ]);
      if (budget.error) throw budget.error;
      if (result.kind === 'quiet') {
        closed = true;
        operations.assertObserved();
        if (bodyOutput === undefined) {
          observationsClosed = true;
          await questions.close();
          await observations.flush();
          // No effect remains to await discovery, so any unsettled request is abandoned.
          await drainDiscovery();
          scopes.throwIfStopped();
          if (!options.rehearsal) await endCheckouts();
          record.status = 'suspended';
          children.finish('suspended');
          record.output = null;
          warnUnmatched();
          const priorEvents = [...(record.events ?? [])];
          // A clean suspension ends a crash loop; tick's counter restarts on the next stale recovery.
          const priorStaleRecovery = record.staleRecovery;
          delete record.staleRecovery;
          const suspended = observations.lifecycle('run.suspended');
          try {
            await save();
          } catch (error) {
            record.events = priorEvents;
            if (priorStaleRecovery) record.staleRecovery = priorStaleRecovery;
            throw error;
          }
          notify({
            ...suspended,
            message: 'Run suspended for external conditions.',
            attempt: 0,
            runId: record.id,
          });
          return await suspendedResult();
        }
      }
      const output = result.kind === 'completed' ? result.value : bodyOutput?.value;
      closed = true;
      observationsClosed = true;
      questions.withdraw();
      await questions.close();
      await activity.quiet(
        () => true,
        () => Promise.resolve(),
      );
      await observations.flush();
      operations.assertObserved();
      closed = true;
      await drainDiscovery();
      scopes.throwIfStopped();
      children.assertVisited();
      children.cancelUnawaited('Root workflow completed without awaiting this child frame.');
      const missingMaps = Object.keys(maps).filter(
        (id) =>
          !visitedMaps.has(id) &&
          (maps[id]?.status === 'completed' ||
            maps[id]?.items.some((item) => item.status === 'completed')),
      );
      if (missingMaps.length)
        throw divergence(
          new ReplaySkippedError(
            `Replay skipped settled maps (${missingMaps.join(', ')}); workflow control flow changed.`,
            { kind: 'maps', skipped: missingMaps },
          ),
        );
      const missing = Object.entries(record.steps)
        .filter(([id, step]) => !used.has(id) && isTerminalStep(step))
        .map(([id]) => id);
      if (missing.length)
        throw divergence(
          new ReplaySkippedError(
            `Replay skipped recorded steps (${missing.join(', ')}); workflow control flow changed.${healed.size ? ` Healed steps: ${[...healed].join(', ')}.` : ''}`,
            { kind: 'steps', skipped: missing, healed: [...healed] },
          ),
        );
      warnUnmatched();
      record.output = jsonValue(definition.output.parse(output), 'Workflow output');
      if (!options.rehearsal) await worktrees.cleanup(true);
      // Last, after every check that can still fail the run: a failure must not claim retirements.
      // Unvisited steps are retired here too, and a failed completion save puts them back.
      const supersededSteps = Object.entries(record.steps)
        .filter(
          ([id, step]) =>
            !used.has(id) && step.status !== 'superseded' && step.status !== 'withdrawn',
        )
        .map(([id, step]) => ({ id, step, status: step.status }));
      for (const { step } of supersededSteps) step.status = 'superseded';
      const retired = children.supersede();
      record.status = 'completed';
      const priorEvents = [...(record.events ?? [])];
      const priorStaleRecovery = record.staleRecovery;
      delete record.staleRecovery;
      const completed = observations.lifecycle('run.completed');
      try {
        await save();
      } catch (error) {
        // A later failure snapshot must not claim that an uncommitted completion happened.
        record.events = priorEvents;
        if (priorStaleRecovery) record.staleRecovery = priorStaleRecovery;
        for (const { step, status } of supersededSteps) step.status = status;
        retired.restore();
        throw error;
      }
      // Those of steps that were left unfinished, or that a crash kept from being deleted.
      let left = false;
      for (const step of Object.values(record.steps))
        left = (await leaveConversations(step)) || left;
      if (left) await trySave();
      notify({ ...completed, message: 'Run completed.', attempt: 0, runId: record.id });
      for (const { id, step } of supersededSteps) emit('step.superseded', id, step);
      retired.announce();
      const warnings = recordWarnings(record);
      return {
        ...structuredClone(record),
        status: 'completed',
        ...(warnings.length ? { warnings } : {}),
        output: jsonValue(
          definition.output.parse(structuredClone(record.output)),
          'Workflow output',
          { canonical: false },
        ) as TOutput & JsonValue,
      };
    } catch (caught) {
      closed = true;
      const cancelled =
        errorKind(caught) === 'cancelled' || errorKind(origins.find(caught).error) === 'cancelled';
      // The body can also have replaced a refusal by an error of its own.
      let interruption =
        cancelled || stoppedByCaller(caught, scopes.root) ? callerStop() : undefined;
      record.rootCause = interruption
        ? { stepId: null, error: message(interruption.reason), errorKind: null, effect: null }
        : origins.root(caught, rootCauseKind);
      // Body failures stop new launches but preserve in-flight work. Only explicit cancellation
      // or checkpoint failure aborts a scope; draining here sends operations no signal. The one
      // exception is a read-only poll observation: questions.drain() aborts it, and it reruns on
      // resume.
      questions.drain();
      await Promise.race([operations.drain(), quiet.catch(() => operations.drain())]);
      await drainDiscovery();
      await questions.close();
      observationsClosed = true;
      await observations.flush().catch(() => undefined);
      if (!options.rehearsal) await endCheckouts().catch(() => undefined);
      // A drain can wait long for a running session, and a signal or a cancel may stop it meanwhile.
      if (interruption) {
        interruption = callerStop() ?? interruption;
        record.rootCause = {
          stepId: null,
          error: message(interruption.reason),
          errorKind: null,
          effect: null,
        };
      }
      const interrupted = interruption !== undefined;
      const error: unknown = interruption ? interruption.reason : caught;
      // A marked external interruption (a CLI signal or tick's deadline) is not a failure: save a
      // resumable suspension that is due now. It keeps staleRecovery, since it shows no progress.
      if (interrupted && error instanceof RunInterruptedError) {
        // After questions.close(): the question pump would otherwise rewrite the wake time.
        recordHonoredAbort(record, error, clockNow(clock));
        children.finish('suspended');
        record.output = null;
        warnUnmatched();
        const suspended = observations.lifecycle('run.suspended');
        if (await trySave()) {
          savedFailure = structuredClone(record);
          notify({
            ...suspended,
            message: `Run interrupted; resumable: ${message(error)}`,
            attempt: 0,
            runId: record.id,
          });
        }
        throw error;
      }
      // ADR 0053: the window gate latched with a known reset, and that stop is the only thing that
      // ended the run: every non-cancellation failure derives from it, with no concurrent failure,
      // interruption or checkpoint error. Save a clean suspension that tick resumes at the reset.
      const budgetError = budget.error;
      const wakeAt = budget.wakeAt;
      if (
        budgetError &&
        wakeAt !== null &&
        !interrupted &&
        !running.aborted &&
        checkpointProblems.length === 0 &&
        origins.onlyFrom(caught, budgetError)
      ) {
        record.status = 'suspended';
        children.finish('suspended');
        record.error = null;
        record.rootCause = null;
        clearRecovery(record);
        record.output = null;
        // After questions.close(), whose last wake update covers only the waits: a wait still
        // parked keeps its own earlier deadline or check, so its timeout is not delayed.
        record.nextWakeAt = Math.min(wakeAt, record.nextWakeAt ?? wakeAt);
        warnUnmatched();
        const priorEvents = [...(record.events ?? [])];
        // A clean suspension ends a crash loop, as on the quiescent path.
        const priorStaleRecovery = record.staleRecovery;
        delete record.staleRecovery;
        const suspended = observations.lifecycle('run.suspended');
        try {
          await save();
        } catch (failure) {
          record.events = priorEvents;
          if (priorStaleRecovery) record.staleRecovery = priorStaleRecovery;
          throw failure;
        }
        notify({
          ...suspended,
          message: windowSuspensionMessage(budgetError.stop, record.nextWakeAt),
          attempt: 0,
          runId: record.id,
        });
        return await suspendedResult();
      }
      // A callback's own AbortError is a failure; only scope cancellation cancels the run.
      record.status = interrupted || error instanceof CancelledError ? 'cancelled' : 'failed';
      children.finish(record.status, message(error));
      record.error = message(error);
      // ADR 0006: the hint and the saved cause that selects `next` follow the typed cause, never
      // the message text. The latched budget stop counts even when a sibling failure rejected
      // first and the refusal came while draining.
      const origin = origins.find(error);
      const cause = classifyRecoveryCause(
        [origin.error, error, budget.error],
        record,
        rememberedError(origin),
      );
      const advice = failedStepAdvice(record, cause);
      saveRecovery(record, {
        cause,
        reports: savedReports(record),
        sessions: keptSessions(record),
        ...(advice === undefined ? {} : { step: advice }),
        rehearsal: options.rehearsal !== undefined,
        recordedWork: hasRecordedWork(record),
        allTerminal: hasTerminalOutcomes(record),
        sourceChanged: (compatibility?.changed.length ?? 0) > 0,
        runId: record.id,
        launchable: record.launch !== undefined,
      });
      warnUnmatched();
      const failed = observations.lifecycle(
        record.status === 'cancelled' ? 'run.cancelled' : 'run.failed',
        error,
      );
      if (await trySave()) {
        savedFailure = structuredClone(record);
        notify({
          ...failed,
          message: record.error,
          attempt: 0,
          runId: record.id,
        });
      }
      throw error;
    } finally {
      activity.close();
      await questions.close();
      // Every exit path has drained its operations, so no merge preview still writes into it.
      await rehearsalWorktrees?.dispose();
    }
  }
  let outcome: { ok: true; run: WorkflowResult<TOutput> } | { ok: false; error: unknown };
  try {
    outcome = { ok: true, run: await executeOwned() };
  } catch (error) {
    outcome = { ok: false, error };
  }
  options.signal?.removeEventListener('abort', abort);
  options.drainSignal?.removeEventListener('abort', drain);
  try {
    await storage.release();
  } catch (cause) {
    const error = await checkpointError(
      'release',
      stateDir,
      options.runId,
      cause,
      `Could not release run ${options.runId} lock`,
    );
    // lockRun keeps an errno only for a vanished lock or removal after ownership was verified.
    if (
      outcome.ok &&
      (cause instanceof OrphanProcessesError ||
        errorCode(cause) === 'EACCES' ||
        errorCode(cause) === 'ENOENT')
    ) {
      return { ...outcome.run, warnings: [...(outcome.run.warnings ?? []), error.message] };
    }
    // Unknown ownership and ownership changes remain fatal even after a successful save.
    checkpointProblems.push(error);
    if (outcome.ok) outcome = { ok: false, error };
  }
  if (!outcome.ok) {
    const cause = withCheckpointErrors(outcome.error, checkpointProblems);
    if (savedFailure) throw new WorkflowRunError(savedFailure, cause);
    throw cause;
  }
  return outcome.run;
}

/**
 * Classify a failure for recovery advice from error classes and the saved record, never from
 * message text. It searches the given errors' cause chains and aggregate members, and the first
 * matching rule wins: grant, divergence, settled map change, other configuration, run-budget stop,
 * cancelled run, effect failure (recorded, or a completed file effect whose path no longer
 * resolves), then authoring. A run-budget stop outranks the last three because a plain resume or a
 * fix to the workflow would hit the same cap again. The failure path also passes the current
 * execution's latched budget stop, so it counts even when it is not in the thrown error's chain (a
 * sibling failure rejected first and the cap refused a draining call). `rootError` is the error the
 * root cause's effect raised: only that one says whether the root cause is a file effect's failure,
 * because the chains also hold the failures of siblings.
 */
function classifyRecoveryCause(
  errors: readonly unknown[],
  record: RunRecord,
  rootError?: unknown,
): RecoveryCause {
  const seen = new Set<unknown>();
  const found: Error[] = [];
  const visit = (error: unknown): void => {
    if (!(error instanceof Error) || seen.has(error)) return;
    seen.add(error);
    found.push(error);
    visit(error.cause);
    if (error instanceof AggregateError && Array.isArray(error.errors))
      for (const member of error.errors as unknown[]) visit(member);
  };
  for (const error of errors) visit(error);
  const grant = found.find((error) => error instanceof GrantRequiredError);
  if (grant)
    return {
      kind: 'grant',
      profile: grant.profile,
      access: grant.access,
      ...(grant.classOnly ? { classOnly: true as const } : {}),
      ...(grant.unrecognizedTools.length > 0
        ? { unrecognizedTools: [...grant.unrecognizedTools] }
        : {}),
    };
  if (
    found.some(
      (error) =>
        error instanceof ReplayDivergenceError ||
        error instanceof StepIdentityChangedError ||
        error instanceof ReplaySkippedError,
    )
  )
    return { kind: 'divergence' };
  const mapChange = found.map(settledMapChange).find((change) => change !== undefined);
  if (mapChange) return { kind: 'map-changed', mapperOnly: mapChange.mapperOnly };
  if (found.some((error) => error instanceof ConfigurationError)) return { kind: 'configuration' };
  const budget = found.find((error) => error instanceof RunBudgetExceededError);
  if (budget) return { kind: 'budget', flag: runBudgetFlag(budget.stop.metric) };
  if (record.status === 'cancelled') return { kind: 'cancelled' };
  const stepId = record.rootCause?.stepId;
  if (
    stepId != null &&
    (record.steps[stepId]?.status === 'failed' || rootError instanceof FileEffectError)
  )
    return { kind: 'effect' };
  return { kind: 'authoring' };
}
