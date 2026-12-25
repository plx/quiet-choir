/**
 * Typed external agent workflows with local durable checkpoints.
 *
 * @packageDocumentation
 */
export { defineHarness } from './harnesses/definition.js';
export { claudeCapabilityKeys, codexCapabilityKeys } from './harnesses/builtins/capability-keys.js';
export type {
  AgentRequest,
  HarnessAdapter,
  HarnessCapabilities,
  NativeHarnessCapabilities,
  ReviewCapability,
  ReviewMethodOf,
  ReviewingHarnessCapabilities,
  HarnessProbe,
  HarnessDefinition,
  HarnessDeclaration,
  HarnessMap,
  BuiltInHarnesses,
  WorkflowHarnesses,
  OptionsOf,
  CapabilitiesOf,
  CapabilityKeysOf,
  CallOptions,
  RegisteredAgentClient,
} from './workflow/runtime/harness-model.js';
export { RunBudgetExceededError } from './workflow/runtime/run-budget.js';
export type { RunBudgetPolicy, RunBudgetStop } from './workflow/runtime/run-budget.js';
export { summarizeUsage } from './workflow/runtime/usage-summary.js';
export type {
  UsageTotals,
  AgentAttemptOutcome,
  ProviderUsageTotals,
} from './workflow/runtime/usage-model.js';
export type {
  BudgetObservation,
  BudgetSpend,
  TokenCounts,
  ModelUsage,
} from './workflow/runtime/usage-model.js';
export { z } from 'zod';
export type {
  ChildOptions,
  ChildRecord,
  ChildRedefinition,
  ChildSettledRecord,
  WorkflowDecider,
  WorkflowDeclaration,
  WorkflowDescription,
  WorkflowPhase,
  WorkflowPromptSet,
} from './workflow/runtime/child-model.js';
export type {
  AgentDiagnostics,
  AgentProgress,
  AgentTranscript,
  AgentTranscriptWriter,
  TranscriptMode,
} from './workflow/runtime/agent-stream-model.js';
export { defineWorkflow } from './workflow/runtime/model.js';
export { deriveAgentSessionId } from './workflow/runtime/agent-session.js';
export { HarnessError } from './workflow/runtime/harness-error.js';
export type {
  HarnessExit,
  HarnessErrorDetails,
  ProtocolFailure,
} from './workflow/runtime/harness-error.js';
export type {
  JsonValue,
  JsonInput,
  ErrorKind,
  ErrorKindFilter,
  ErrorMode,
  StepError,
  Settled,
  MapOptions,
  EffectResult,
  Effort,
  HarnessMetadata,
  InstructionSource,
  ProjectInstructions,
  ImageAttachment,
  AgentOptions,
  AnswerBy,
  ClaudeOptions,
  CodexOptions,
  HarnessRequest,
  HarnessRequestInput,
  BuiltinHarnessRequestInput,
  HarnessCall,
  HarnessInvocation,
  SessionFiles,
  ContinuedSession,
  ReportPort,
  ReportVerdict,
  HarnessProcess,
  AgentUsage,
  HarnessResponse,
  Harness,
  AgentResult,
  AgentResultOf,
  IsolatedAgentResult,
  WorktreeSelection,
  AgentCallOptions,
  CallExcess,
  AgentClient,
  Agent,
  BoundCallOptions,
  BindExcess,
  BindOptions,
  BoundDefaultKey,
  BoundOptionsOf,
  PerCallOnlyKey,
  AgentReviewer,
  Review,
  ReviewAnswer,
  ReviewFinding,
  ReviewOptionsOf,
  ReviewRequest,
  ReviewTarget,
  ReviewingAgentClient,
  SelectBranch,
  RetryPolicy,
  AgentRetryPolicy,
  StepContext,
  StepDefinition,
  WorkflowContext,
  WorkflowDefinition,
  ChildNamesOf,
  ChildInputOf,
  ChildOutputOf,
  ChildRoleNamesOf,
} from './workflow/runtime/model.js';
export { CheckpointError } from './workflow/runtime/checkpoint.js';
export { ConfigurationError } from './workflow/runtime/configuration-error.js';
export { runWorkflow, assertCompleted } from './workflow/runtime/runner.js';
export type {
  WorkflowEvent,
  WorkflowRun,
  WorkflowResult,
  SuspendedRun,
  RunOptions,
} from './workflow/runtime/runner.js';
export { readRun, inspectRunOwnership } from './workflow/runtime/store.js';
export type {
  RunRecord,
  ProjectInstructionsRecord,
  RunOwnership,
  RunLockView,
  DisplacedLockView,
  MapRecord,
  MapComponents,
  MapItemRecord,
  StepRecord,
  FailureEntry,
  StepMapItem,
  InnerCommand,
  InnerCommandError,
  InnerCommandResult,
  InnerCommands,
  FailedAttempt,
  AttemptRecord,
  AttemptReport,
  AttemptEnd,
  FailureOrigin,
  StepRedefinition,
  ReadRunOptions,
} from './workflow/runtime/store.js';
export { CliHarness } from './harnesses/cli.js';
export { checkCodexSchema } from './harnesses/codex-schema.js';
export type { SchemaIssue } from './harnesses/codex-schema.js';
export type { CliPlanArtifact, CliArgumentPlan } from './harnesses/invocation.js';
export type { CliHarnessOptions, CliHarnessPlan, CliPlanContext } from './harnesses/cli.js';

export { claudeOptionsSchema, codexOptionsSchema } from './workflow/runtime/options.js';

export { resolveStateDir } from './workflow/runtime/paths.js';
export type { StateDirectoryOptions } from './workflow/runtime/paths.js';
export type { ExecutionPolicy, PolicyOverride, AttemptPolicy } from './workflow/runtime/policy.js';
export type { StepIdentity } from './workflow/runtime/identity.js';

export { checkResume } from './workflow/runtime/compatibility.js';
export type { CheckResumeOptions, WorkflowCodeOptions } from './workflow/runtime/compatibility.js';
export type {
  EngineInfo,
  SourceFingerprint,
  WorkflowIdentity,
  ForkOptions,
  ForkProvenance,
  ReusedStep,
  CodeChange,
  ResumeCheck,
} from './workflow/runtime/replay-model.js';

export { CancelledError, FanOutError } from './workflow/runtime/fan-out.js';
export type { FanOutFailure, MapStepError, RootCause } from './workflow/runtime/fan-out.js';
export type { RecoveryCause } from './workflow/runtime/recovery-hint.js';

export { stepId } from './workflow/runtime/identity.js';

export { defineRoster } from './workflow/runtime/roster.js';
export type {
  AnyRoster,
  CheckedRoster,
  CheckedRosterEntries,
  EmptyRoster,
  NamedHarness,
  Roster,
  RosterAgentOf,
  RosterAgents,
  RosterClaudeAgent,
  RosterClaudeBindOptions,
  RosterDecideOptions,
  RosterDecider,
  RosterDeciderEntry,
  RosterEntries,
  RosterEntry,
  RosterEntryBindOptions,
  RosterEntryCommon,
  RosterEntryOptions,
  RosterOptions,
  RosterRoleNames,
  StoredRosterEntry,
  DeepReadonlyOption,
} from './workflow/runtime/roster-model.js';
export { defineTeam } from './workflow/team.js';
export type { Team, TeamOf } from './workflow/team.js';
export { definePrompts, PromptError } from './workflow/prompts/index.js';
export type { CheckedPromptEntries, PromptErrorDetails } from './workflow/prompts/index.js';
export { definePackage } from './workflow/package/index.js';
export type { PackageOptions, WorkflowPackage } from './workflow/package/model.js';
export type {
  AnyPromptSet,
  Prompt,
  PromptEntries,
  PromptEntry,
  PromptFunction,
  PromptSet,
  PromptText,
} from './workflow/runtime/model.js';
export type {
  AccessClass,
  ProfileLimits,
  AgentDefaults,
  NoExtraKeys,
  ProfileOverride,
  ResolvedRole,
  RedactedControl,
  CapabilityManifest,
} from './workflow/runtime/profiles-model.js';

export { probeHarnessContracts, testedHarnessVersions } from './harnesses/doctor.js';
export type { DoctorOptions, DoctorReport, DoctorCheck } from './harnesses/doctor.js';
export { readInheritedCodexConfig } from './harnesses/doctor-config.js';
export type { InheritedCodexConfig } from './harnesses/doctor-config.js';

export { createAgentLimiter, defaultAgentLimits } from './workflow/runtime/agent-limiter.js';
export type {
  AgentLimits,
  AgentPermit,
  AgentLimiter,
  AgentLimiterSnapshot,
} from './workflow/runtime/agent-limiter.js';

export { ProcessSupervisor } from './processes/supervisor.js';
export { OrphanProcessesError } from './workflow/runtime/process-registry.js';
export type {
  HarnessProcessRecord,
  HarnessProcessInspection,
} from './workflow/runtime/process-registry.js';

export {
  WorkflowRunError,
  RunInterruptedError,
  WorkflowInputError,
  RunRefusedError,
  StepIdentityChangedError,
  ReplaySkippedError,
  SettledMapChangedError,
  ReplayDivergenceError,
  isValidRunId,
} from './workflow/runtime/run-errors.js';
export type { CliErrorCode } from './workflow/runtime/run-errors.js';

export type {
  PhaseOptions,
  PhaseInfo,
  RequestSummary,
  ExecutionRecord,
  RunEvent,
  UsageSummary,
} from './workflow/runtime/observability-model.js';
export type {
  DecisionQuestionSummary,
  DecisionStepSummary,
} from './workflow/runtime/decision-summary.js';

export { FixtureHarness, parseHarnessFixtures } from './harnesses/fixture.js';
export type {
  FixtureCall,
  FixtureDecision,
  FixtureExecCall,
  FixtureExecDiagnostics,
  FixtureStep,
  HarnessFixtures,
} from './harnesses/fixture.js';
export { synthesizeOutput } from './harnesses/synthesize.js';

export type {
  AskOptions,
  ApproveOptions,
  Approval,
  QuestionChoice,
  QuestionRequest,
  QuestionRecord,
  QuestionResolution,
  QuestionRejection,
  PendingQuestion,
  WorkflowLaunch,
  WorkflowLaunchOptions,
  WorkflowLaunchPackage,
  LaunchPolicy,
} from './workflow/runtime/question-model.js';
export { writeAnswer, listPending, AnswerError } from './workflow/runtime/inbox.js';
export type {
  AnswerIssue,
  WriteAnswerOptions,
  AnswerDelivery,
  ListPendingOptions,
} from './workflow/runtime/inbox.js';
export type { CommandLauncher } from './workflow/runtime/commands.js';

export { FileRunStore } from './workflow/runtime/run-store.js';
export type { RunStore, OwnedRunStore, RunStoreOpenOptions } from './workflow/runtime/run-store.js';

export type {
  WorkflowClock,
  SignalSource,
  PollInterval,
  PollSource,
  PollContext,
  PollErrorPolicy,
  WaitError,
  WaitSources,
  WaitOutcome,
  SignalOutcome,
  PollOutcome,
  DeadlineOutcome,
  PollOptions,
  PollResult,
  PollReadonly,
  PollReadonlyArray,
  PollCallOptions,
  PollCapturedResult,
  PollTimeBound,
  CommandPollSource,
  CommandPollOptions,
  PollCommandExecOptions,
  PollRequest,
  WaitRequest,
  WaitRecord,
  PendingWait,
  PendingOperation,
  PendingDelivery,
  PendingRunState,
  PendingListing,
} from './workflow/runtime/wait-model.js';

export { NodeProcessRunner } from './processes/runner.js';
export { ExecError } from './workflow/runtime/exec-error.js';
export type {
  CapturedOutput,
  Command,
  ExecOptions,
  ExecResult,
  OutputExcerpt,
  ExecFunction,
  StepExecFunction,
  StepExecOptions,
  ProcessRunRequest,
  ProcessRunner,
  ExecSummary,
  ExecDiagnostics,
  ExecStepError,
} from './workflow/runtime/exec-model.js';

export type {
  FileFailureReason,
  FileStepError,
  ReadFileOptions,
  ReadFileResult,
  WriteFileOptions,
  WriteFileResult,
} from './workflow/runtime/file-model.js';

export { guardFile } from './workflow/helpers/guard-file.js';
export type { GuardFileOptions } from './workflow/helpers/guard-file.js';

export type {
  WorktreeBase,
  WorktreeHandle,
  WorktreeChange,
  WorktreeCreateOptions,
  CommandWorktree,
  AgentWorktreeOptions,
  WorktreeSetupContext,
  WorktreePolicy,
  MergeOptions,
  MergeCommitOptions,
  MergeRefusal,
  MergeResult,
  MergeStepError,
} from './workflow/runtime/worktree-model.js';

export type { WorkflowHook, WorkflowHooks, WorktreeFiles } from './workflow/runtime/hooks-model.js';
export type {
  ConfigurationEntry,
  ConfigurationSource,
} from './workflow/runtime/configuration-layers.js';

export type { HarnessIsolation, AgentWorktree } from './workflow/runtime/agent-isolation.js';
export type {
  AgentEnvironment,
  EnvironmentEdits,
  EnvironmentSummary,
  HostEnvironmentSummary,
} from './workflow/runtime/agent-environment-model.js';
export type { ScrubEnvironment } from './harnesses/environment.js';

export type {
  WorktreeStep,
  WorktreeLedger,
  MergePreparation,
  MergeIdentity,
} from './workflow/runtime/worktree-schema.js';

export type {
  HarnessAdapters,
  HarnessConfigurations,
} from './workflow/runtime/harness-registry.js';
export { ClaudeAdapter, CodexAdapter } from './harnesses/builtins/adapters.js';
export type { BuiltinAdapter, BuiltinAdapterOptions } from './harnesses/builtins/adapters.js';
