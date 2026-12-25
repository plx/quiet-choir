import type {
  InspectionStatus,
  LeftoverLaunchSummary,
  RunSummary,
} from '../workflow/loader/inspection.js';
import { runFailureKind } from '../workflow/loader/inspection.js';
import type { ExecDiagnostics, ExecSummary } from '../workflow/runtime/exec-model.js';
import {
  commandText,
  printable,
  projectCommand,
  sourceText,
  type ConfigurationEntry,
} from '../workflow/runtime/configuration-layers.js';
import {
  formatArgv,
  workflowArgv,
  unlockNext,
  unlockWorktreeAdminNext,
  type CommandLauncher,
} from '../workflow/runtime/commands.js';
import type { WorktreeAdminLockView } from '../workflow/runtime/worktree-admin-lock.js';
import { unlockAdvice } from '../workflow/runtime/recovery-decision.js';
import { eventMessage } from '../workflow/loader/event-line.js';
import { reachedDescription } from '../workflow/runtime/run-budget.js';
import { describeKeptSessions } from '../workflow/runtime/continue-session.js';
import { describeSavedReports } from '../workflow/runtime/saved-report.js';
import { formatNextCommands } from './presentation.js';
import { formatElapsed as duration, parseDuration } from './duration.js';
import {
  formatRateLimitDetail,
  formatRateLimitWindows,
  windowStopDescription,
} from '../workflow/runtime/rate-limit.js';

/** A snapshot's terminal state, distinct from non-watching inspect's successful read. @internal */
export const watchExitCodes = {
  completed: 0,
  suspended: 75,
  failed: 1,
  cancelled: 130,
  stale: 3,
  running: 0,
} as const satisfies Record<InspectionStatus, number>;

/** Keep polling syntax separate from runtime timing and oclif. @internal */
export function parseWatchInterval(value: string): number {
  const match = /^(\d+(?:\.\d+)?)(ms|s|m)$/u.exec(value);
  const ms = match
    ? Number(match[1]) * (match[2] === 'm' ? 60_000 : match[2] === 's' ? 1000 : 1)
    : NaN;
  if (!Number.isSafeInteger(ms) || ms < 1 || ms > 2_147_483_647)
    throw new Error(
      'Watch interval must be 1ms to 2147483647ms, with an ms, s, or m suffix (for example 2s).',
    );
  return ms;
}

/**
 * A watch or follow bound (`--timeout`, `--wait-created`) in milliseconds, with the duration syntax
 * and range of `tick --timeout`, or null when the value is not a positive duration of at most
 * 2147483647ms. @internal
 */
export function parseWatchBound(value: string): number | null {
  const ms = parseDuration(value);
  return Number.isSafeInteger(ms) && ms >= 1 && ms <= 2_147_483_647 ? ms : null;
}

type CostUsage = Pick<
  RunSummary['usage'],
  | 'attempts'
  | 'costUsd'
  | 'inputTokens'
  | 'outputTokens'
  | 'unknownTokenAttempts'
  | 'unknownCostAttempts'
>;

/** Totals plus an honest note: missing tokens are partial, a cost-only gap says tokens are complete. */
function cost(run: { readonly usage: CostUsage }): string {
  const u = run.usage;
  const attempts = String(u.attempts);
  const note =
    u.unknownTokenAttempts > 0
      ? ` (partial; ${String(u.unknownTokenAttempts)}/${attempts} attempts without token usage${u.unknownCostAttempts > 0 ? `; cost unreported for ${String(u.unknownCostAttempts)}/${attempts}` : ''})`
      : u.unknownCostAttempts > 0
        ? ` (tokens complete; cost unreported for ${String(u.unknownCostAttempts)}/${attempts} attempts)`
        : '';
  return `${u.costUsd === null ? 'unknown cost' : `$${u.costUsd.toFixed(4)}`}, ${u.inputTokens === null ? '?' : String(u.inputTokens)} in / ${u.outputTokens === null ? '?' : String(u.outputTokens)} out tokens${note}`;
}

const maxShellLabel = 60;
const maxSubcommandLabel = 40;

/** Short command label: program basename plus a bare subcommand, or the first shell line. */
function commandLabel(command: ExecSummary['command']): string {
  if ('shell' in command) {
    const first = command.shell.split(/\r?\n/u)[0] ?? '';
    return `[SHELL] ${first.length > maxShellLabel ? `${first.slice(0, maxShellLabel - 1)}\u2026` : first}`;
  }
  const program = /[^\\/]+(?=[\\/]*$)/u.exec(command[0])?.[0] ?? command[0];
  const next = command[1];
  return next !== undefined &&
    !next.startsWith('-') &&
    !/[\s/]/u.test(next) &&
    next.length <= maxSubcommandLabel
    ? `${program} ${next}`
    : program;
}

/** Whether an `ExecError` came from a process, rather than from a step that raised one itself. */
function describesProcess(error: ExecDiagnostics): boolean {
  return (
    error.started !== undefined ||
    error.code !== null ||
    error.signal !== null ||
    error.stderrTail !== ''
  );
}

/** `integration.op` for a step labelled by an integration helper, such as `github.pr.view`. */
function integrationLabel(meta: RunSummary['steps'][number]['meta']): string | undefined {
  return typeof meta?.['integration'] === 'string'
    ? [meta['integration'], meta['op']].filter((part) => typeof part === 'string').join('.')
    : undefined;
}

/** A decision step's headline answer: a probability, an option, or a score with its level. */
function decisionHeadline(
  question: NonNullable<RunSummary['steps'][number]['decision']>['questions'][number],
): string {
  const answer =
    typeof question.answer === 'number' ? question.answer.toFixed(2) : (question.answer ?? '?');
  return question.level === undefined ? answer : `${answer} (${question.level})`;
}

/** The step line and one indented line per question of a completed decision step. */
function decisionLines(step: RunSummary['steps'][number]): string[] {
  const decision = step.decision;
  if (decision === null) return [];
  const { usage } = decision;
  const tokens = (count: number | null): string => (count === null ? '?' : String(count));
  const spent =
    decision.reusedFrom === undefined
      ? `${String(usage.attempts)} attempts, ${tokens(usage.inputTokens)} in / ${tokens(usage.outputTokens)} out tokens`
      : `reused from ${decision.reusedFrom}`;
  return [
    `${step.status} ${step.id}  decision ${decision.provider ?? '-'} ${decision.requestedModel ?? '(provider default)'} -> ${decision.servedModel ?? 'unknown'}  ${spent}${step.elapsedMs === null ? '' : `  ${duration(step.elapsedMs)}`}`,
    ...decision.questions.map(
      (question) =>
        `  ${question.name} ${question.kind} ${decisionHeadline(question)}${question.confidence === undefined ? '' : ` confidence ${question.confidence.toFixed(2)}`}`,
    ),
  ];
}

function agentLine(row: RunSummary['agents']['recent'][number]): string {
  return `${row.status === 'completed' ? '' : `${row.status} `}${row.id}  ${row.harness} ${row.model ?? '(native model)'} effort ${row.effort ?? '-'}${row.profile === null ? '' : ` profile ${row.profile}`}${row.promptTemplate === undefined ? '' : `  template ${row.promptTemplate}`}${row.elapsedMs === null ? '' : `  ${duration(row.elapsedMs)}`}  ${row.costUsd === null ? 'unknown cost' : `$${row.costUsd.toFixed(4)}`}${row.toolUses === undefined ? '' : `  tools ${String(row.toolUses)}`}${row.warnings?.length ? `  warnings: ${row.warnings.join(' ')}` : ''}`;
}

/** Statuses whose steps already print in full in the step list. */
const listedStatuses: readonly string[] = [
  'running',
  'failed',
  'cancelled',
  'settled-failed',
  'waiting',
];
const maxCompletedAgentLines = 20;

/** The status cell: a failed run with a known root cause kind gains a trailing `[<kind>]`. */
function statusCell(run: RunSummary): string {
  const { errorKind } = runFailureKind(run);
  return errorKind === null ? run.status : `${run.status} [${errorKind}]`;
}

function owner(run: RunSummary): string {
  const value = run.ownership.owner;
  return value
    ? `pid ${String(value.pid)} (${value.state}) on ${value.host}`
    : run.ownership.locked
      ? 'unknown (incomplete lock)'
      : 'no lock';
}

function lockLine(lock: RunSummary['ownership']['locks'][number]): string {
  const holder = (value: { pid: number; host: string; state: string }): string =>
    `pid ${String(value.pid)} (${value.state}) on ${value.host}`;
  return `Lock ${lock.kind} ${lock.path}: ${lock.owner ? `owner ${holder(lock.owner)}` : 'owner unreadable'}${lock.recovery ? `; recovery ${holder(lock.recovery)}` : ''}${lock.warning ? `; warning: ${lock.warning}` : ''}`;
}

/**
 * The one `Unlock:` line for a run whose locks `workflow unlock` could clear, or null. View-only:
 * nothing reaches JSON. Needs `stateDir`, since the command carries it. @internal
 */
function unlockHint(run: RunSummary, launcher: CommandLauncher | undefined): string | null {
  if (run.stateDir === undefined) return null;
  const advice = unlockAdvice(run.ownership);
  if (advice === null) return null;
  const forceRemote = advice.kind !== 'unlock';
  const command = formatArgv(
    unlockNext(launcher, run.stateDir, run.id, { forceRemote, why: 'Clear the abandoned lock.' })
      .argv,
  );
  return forceRemote
    ? `Unlock: ${command} (only if ${advice.host} is this machine under an old name or is permanently gone)`
    : `Unlock: ${command}`;
}

/**
 * The `Worktree admin lock` line for a held repository lock, then an `Unlock:` line only when
 * `workflow unlock --worktree-admin` would not refuse it: no owner or recoverer is alive or
 * unverifiable here. A foreign holder's hint carries `--force-remote` and its caveat. View-only.
 */
function worktreeAdminLines(
  lock: WorktreeAdminLockView,
  launcher: CommandLauncher | undefined,
  now: number,
): string[] {
  const owner = lock.owner;
  const age =
    owner?.acquiredAt == null
      ? ''
      : `, held ${duration(Math.max(0, now - Date.parse(owner.acquiredAt)))}`;
  const lines = [
    `Worktree admin lock ${lock.path}: ${owner ? `owner pid ${String(owner.pid)} (${owner.state}) on ${owner.host}${age}` : 'owner unreadable'}${lock.recovery ? `; recovery pid ${String(lock.recovery.pid)} (${lock.recovery.state}) on ${lock.recovery.host}` : ''}${lock.warning ? `; warning: ${lock.warning}` : ''}`,
  ];
  const holders = [...(owner ? [owner] : []), ...(lock.recovery ? [lock.recovery] : [])];
  if (holders.some((holder) => holder.state === 'alive' || holder.state === 'unknown'))
    return lines;
  const remote = holders.find((holder) => holder.state === 'remote');
  const command = formatArgv(
    unlockWorktreeAdminNext(launcher, lock.commonGitDir, {
      forceRemote: remote !== undefined,
      why: 'Clear the abandoned worktree administration lock.',
    }).argv,
  );
  lines.push(
    remote === undefined
      ? `Unlock: ${command}`
      : `Unlock: ${command} (only if ${remote.host} is this machine under an old name or is permanently gone)`,
  );
  return lines;
}

/** `<workflow>@<version>`, or `<package>/<workflow>@<version>` for a package run (ADR 0065). */
function workflowLabel(run: Pick<RunSummary, 'workflow' | 'package'>): string {
  return `${run.package === undefined ? '' : `${run.package.name}/`}${run.workflow.name}@${run.workflow.version}`;
}

/**
 * One line per setting of new checkouts that a layer sets: the value that counts, where it comes
 * from, whether a project command is approved, and the value it replaced. With a fixture harness the
 * workflow's values do not count. A last line says that the project file is left out. @internal
 */
export function configurationLines({
  configuration = [],
  skipConfig = [],
}: Pick<RunSummary, 'configuration' | 'skipConfig'>): string[] {
  const text = ({ value }: ConfigurationEntry): string =>
    value === null
      ? 'none'
      : value === 'auto'
        ? 'auto (waft, if the repository has a .worktreeinclude)'
        : value === 'off'
          ? 'off'
          : commandText(value);
  const project = projectCommand(configuration);
  const lines = (['worktrees.files', 'hooks.worktree.created'] as const).flatMap((setting) => {
    const entries = configuration.filter((entry) => entry.setting === setting);
    const label = setting === 'worktrees.files' ? 'Worktree files' : 'Hook worktree.created';
    const at = entries.findIndex(({ effective }) => effective);
    const used = entries[at];
    if (used === undefined)
      return entries
        .slice(-1)
        .map(
          (entry) =>
            `${label}: not used with a fixture harness (${text(entry)}, ${sourceText(entry)})`,
        );
    const replaced = entries[at - 1];
    const approval =
      used.source !== 'project' || setting === 'worktrees.files'
        ? ''
        : used.approvedAt === undefined
          ? ', not approved'
          : `, approved ${used.approvedAt.slice(0, 10)}`;
    const other =
      setting === 'hooks.worktree.created' && project?.sameText
        ? `; same text as in ${sourceText(project.entry)}${project.entry.approvedAt === undefined ? ', which nobody approved' : ''}`
        : replaced === undefined
          ? ''
          : `; replaces ${text(replaced)} from ${sourceText(replaced)}`;
    return [`${label}: ${text(used)} (${sourceText(used)}${approval}${other})`];
  });
  return skipConfig.includes('project')
    ? [...lines, 'Project file: skipped (--skip-config project)']
    : lines;
}

/**
 * Render only known values: a running workflow never ends in a bare null. `worktreeAdminLock`, the
 * held administration lock of the run's repository, adds its line and any unlock hint. @internal
 */
export function formatRunSummary(
  run: RunSummary,
  verbose = false,
  launcher?: CommandLauncher,
  worktreeAdminLock?: WorktreeAdminLockView,
  now = Date.now(),
): string {
  const lines = [
    `Run ${run.id}: ${run.status}  ${workflowLabel(run)}`,
    ...(run.package === undefined
      ? []
      : [`Package: ${run.package.name}@${run.package.version} at ${run.package.root}`]),
    `Owner: ${owner(run)}  started ${run.startedAt} (${duration(run.elapsedMs)})  last activity ${duration(run.lastActivityAgeMs)} ago`,
    ...(run.phase
      ? [
          `Phase: ${run.phase.title} ${String(run.phase.completed)}${run.phase.total === null ? '' : `/${String(run.phase.total)}`} (${String(run.phase.running)} running)`,
        ]
      : []),
    `Steps: ${String(run.counts.total)}: ${
      Object.entries(run.counts)
        .filter(([key, count]) => key !== 'total' && count > 0)
        .map(([key, count]) => `${String(count)} ${key}`)
        .join(', ') || 'none'
    }`,
  ];
  lines.push(...configurationLines(run));
  for (const [harness, value] of Object.entries(run.harnesses)) {
    lines.push(`Harness ${harness}: ${value.binary}@${value.version ?? 'unknown'}`);
    if (value.environment)
      lines.push(
        `  Host variables: ${value.environment.variables.join(', ') || 'none'}; scrubbed: ${value.environment.scrubbed.join(', ') || 'none'}`,
      );
  }
  for (const step of run.steps) {
    const request = step.request;
    if (step.worktree) {
      const w = step.worktree;
      // A command or a local step on a fresh checkout is not captured, whatever it changed. A failed
      // attempt's checkout can still be there, with its changes.
      const uncaptured = (step.kind === 'exec' || step.kind === 'step') && w.handleId === null;
      lines.push(
        `Worktree ${step.id}: base ${w.base}, ${uncaptured ? 'changes not captured' : `commit ${w.commit ?? 'unchanged'}`}; ${w.directoryState} ${w.path}`,
      );
      if (w.copied)
        lines.push(
          `  ignored files copied into it: ${w.copied.names.map(printable).join(', ')}${w.copied.omitted === undefined ? '' : `, and ${String(w.copied.omitted)} more`}`,
        );
      for (const file of w.files) lines.push(`  ${file.status} ${JSON.stringify(file.path)}`);
    }
    if (step.merge)
      lines.push(
        `Integration ${step.id}: base ${step.merge.base}, target ${step.merge.ref}, commit ${step.merge.result?.commit ?? 'pending'}${step.merge.result?.conflicts.length ? `; ${String(step.merge.result.conflicts.length)} conflicts` : ''}`,
      );
    if (step.decision) {
      lines.push(...decisionLines(step));
      continue;
    }
    if (step.exec && !verbose && !step.worktree && !step.merge && step.status === 'completed') {
      lines.push(
        `${step.status} ${step.id}  ${integrationLabel(step.meta) ?? commandLabel(step.exec.command)}${step.elapsedMs === null ? '' : `  ${duration(step.elapsedMs)}`}${step.rootCause ? ' [root cause]' : ''}`,
      );
      continue;
    }
    if (step.exec) {
      const command = step.exec.command;
      lines.push(
        `Command ${step.id}${'shell' in command ? ' [SHELL]' : ' [argv]'}: ${JSON.stringify(command)} (cwd ${step.exec.cwd})`,
      );
    }
    if (step.execError && describesProcess(step.execError))
      lines.push(
        step.execError.started === false
          ? 'Command did not start'
          : `Command exit: ${step.execError.signal ?? String(step.execError.code ?? 'unknown')}${step.execError.stderrHead === undefined ? '' : `; stderr head: ${JSON.stringify(step.execError.stderrHead)}`}; stderr tail: ${JSON.stringify(step.execError.stderrTail)}`,
      );
    const limits = request
      ? [
          request.limits.timeoutMs === null
            ? null
            : `per-call timeout ${duration(request.limits.timeoutMs)}`,
          request.limits.idleTimeoutMs == null
            ? null
            : `idle timeout ${duration(request.limits.idleTimeoutMs)}`,
          request.limits.maxTurns === null ? null : `${String(request.limits.maxTurns)} turns`,
          request.limits.maxBudgetUsd === null
            ? null
            : `$${String(request.limits.maxBudgetUsd)} budget`,
          request.limits.sandbox,
          request.isolation ? `${request.isolation} configuration` : null,
          request.instructions === 'none' ? 'no native instructions' : null,
        ]
          .filter((value) => value !== null)
          .join(', ')
      : '';
    const label = integrationLabel(step.meta) ?? step.kind;
    lines.push(
      `${step.status} ${step.id}  ${request ? `${request.harness} ${request.model ?? '(native model)'}${request.promptTemplate === undefined ? '' : ` template ${request.promptTemplate}`}` : label}${step.elapsedMs === null ? '' : `  ${duration(step.elapsedMs)} elapsed`}${limits ? `; ${limits}` : ''}${step.errorKind ? ` [${step.errorKind}]` : ''}${step.rootCause ? ' [root cause]' : ''}${step.error ? `  ${step.error}` : ''}`,
    );
  }
  if (run.agents.total > 0) {
    lines.push(`Agents: ${String(run.agents.total)} steps`);
    for (const group of run.agents.byRequest)
      lines.push(
        `  ${group.harness} ${group.model ?? '(native model)'} effort ${group.effort ?? '-'} profile ${group.profile ?? '-'}: ${String(group.steps)} steps, ${group.costUsd === null ? 'unknown cost' : `$${group.costUsd.toFixed(4)}`}`,
      );
    const settled = run.agents.recent.filter((row) => !listedStatuses.includes(row.status));
    for (const row of verbose ? settled : settled.slice(-maxCompletedAgentLines))
      lines.push(agentLine(row));
  }
  for (const change of run.codeChanges)
    lines.push(
      `Code change accepted at ${change.at}: ${change.components.join(', ') || 'no components'}${change.map === undefined ? ` (${String(change.files.length)} files)` : ` in map ${change.map}`}`,
    );
  if (run.interruptedBy)
    lines.push(`Interrupted at ${run.interruptedBy.at}: ${run.interruptedBy.reason} (resumable)`);
  if (run.rootCause)
    lines.push(
      `Root cause (${run.rootCause.stepId ?? 'workflow'}${run.rootCause.errorKind ? `, ${run.rootCause.errorKind}` : ''}): ${run.rootCause.error}`,
    );
  else if (run.error) lines.push(`Error: ${run.error}`);
  if (run.savedReports) lines.push(`Reports:${describeSavedReports(run.savedReports)}`);
  if (run.keptSessions) lines.push(`Sessions:${describeKeptSessions(run.keptSessions)}`);
  lines.push(...formatNextCommands(run.next));
  lines.push(`Usage: ${cost(run)}`);
  if (run.children.length) {
    lines.push('Workflow tree (steps and usage include descendants):');
    lines.push(`  ${run.workflow.name}@${run.workflow.version}: ${run.status}`);
    for (const child of run.children)
      lines.push(
        `${'  '.repeat(Math.min(child.depth + 1, 32))}${child.label}: ${child.workflow.name}@${child.workflow.version} ${child.status}${child.settled ? ' (settled)' : ''}; ${String(child.steps)} steps; ${child.usage.costUsd === null ? 'unknown cost' : `$${child.usage.costUsd.toFixed(4)} reported`}; ${String(child.usage.unknownCostAttempts)} unknown cost${child.phases.length ? `; phases: ${child.phases.join(', ')}` : ''}${child.redefinitions?.length ? `; redefined from ${child.redefinitions.map((prior) => `${prior.workflow.name}@${prior.workflow.version} at ${prior.redefinedAt}`).join(', ')}` : ''} [${child.id}]`,
      );
  }
  const usage = run.usage;
  const metric = (value: number | null): string => (value === null ? '?' : String(value));
  lines.push(
    `  Attempts: ${String(usage.attempts)}; ${String(usage.unknownUsageAttempts)} unknown usage; ${String(usage.unknownCostAttempts)} unknown cost; ${
      Object.entries(usage.outcomes)
        .filter(([, count]) => count > 0)
        .map(([outcome, count]) => `${String(count)} ${outcome}`)
        .join(', ') || 'none'
    }`,
  );
  lines.push(
    `  Token categories: ${metric(usage.tokens.uncachedInput)} uncached, ${metric(usage.tokens.cacheRead)} cache read, ${metric(usage.tokens.cacheWrite)} cache write, ${metric(usage.tokens.output)} output (${metric(usage.tokens.reasoning)} reasoning already included)`,
  );
  for (const [name, group] of Object.entries(usage.byHarness))
    lines.push(
      `  Harness ${name}: ${String(group.attempts)} attempts, ${group.costUsd === null ? 'unknown cost' : `$${group.costUsd.toFixed(4)} reported`}, ${String(group.unknownCostAttempts)} unknown cost`,
    );
  for (const [name, group] of Object.entries(usage.byIntegration))
    lines.push(
      `  Integration ${name}: ${String(group.attempts)} attempts, ${metric(group.costUsd)} reported USD`,
    );
  for (const [name, provider] of Object.entries(usage.byProvider))
    for (const [model, group] of Object.entries(provider.byModel))
      lines.push(
        `  Provider ${name} model ${model}: ${String(group.attempts)} attempts, ${metric(group.inputTokens)} in / ${metric(group.outputTokens)} out, ${metric(group.costUsd)} reported USD`,
      );
  for (const [name, group] of Object.entries(usage.byModel))
    lines.push(
      `  Model ${name}: ${metric(group.inputTokens)} in / ${metric(group.outputTokens)} out, ${group.costUsd === null ? 'unknown cost' : `$${group.costUsd.toFixed(4)} reported`}`,
    );
  for (const warning of usage.warnings) lines.push(`  ${warning}`);
  for (const [name, report] of Object.entries(run.rateLimits ?? {})) {
    const windows = formatRateLimitWindows(report);
    if (windows === null) continue;
    const detail = formatRateLimitDetail(report);
    lines.push(`  Rate windows ${name}: ${windows}${detail === '' ? '' : ` ${detail}`}`);
  }
  const stop = run.budgetStop;
  if (stop)
    lines.push(
      `  Budget stop: ${
        stop.metric === 'maxWindowUtilization'
          ? windowStopDescription(
              stop,
              stop.resetsAt == null ? null : Math.ceil(stop.resetsAt * 1000),
            )
          : reachedDescription(stop)
      }; refused step ${stop.stepId}`,
    );
  for (const event of run.recent)
    lines.push(
      event.type === 'wait.tolerated'
        ? `Recent: ${event.at}${event.phase ? ` [${event.phase}]` : ''} ${event.stepId ?? ''} ${eventMessage(event) ?? ''}`
        : `Recent: ${event.at}${event.phase ? ` [${event.phase}]` : ''} ${event.message ?? event.type}${event.data === null ? '' : ` ${JSON.stringify(event.data)}`}`,
    );
  for (const lock of run.ownership.locks) lines.push(lockLine(lock));
  for (const lock of run.ownership.displaced ?? [])
    lines.push(
      `Lock moved aside ${lock.path}: owner pid ${String(lock.pid)} (${lock.state}) on ${lock.host}`,
    );
  const hint = unlockHint(run, launcher);
  if (hint !== null) lines.push(hint);
  if (worktreeAdminLock) lines.push(...worktreeAdminLines(worktreeAdminLock, launcher, now));
  for (const process of run.ownership.processes)
    lines.push(
      process.process
        ? `Process: ${process.process.binary} pid ${String(process.process.pid)} group ${String(process.process.pgid)} step ${process.process.stepId} attempt ${String(process.process.attempt)} ${process.state}`
        : `Process: ${process.file} ${process.state}: ${process.detail ?? ''}`,
    );
  for (const warning of run.warnings) lines.push(`Warning: ${warning}`);
  if (verbose && run.errorStack) lines.push(run.errorStack);
  return lines.join('\n');
}

/** Binary human units for an on-disk size: B, KiB, MiB or GiB, one decimal above bytes. @internal */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} B`;
  const units = ['KiB', 'MiB', 'GiB'] as const;
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value.toFixed(1)} ${units[unit] ?? 'GiB'}`;
}

/** One row per run; no source loading or result payload expansion. @internal */
export function formatRunList(
  runs: readonly RunSummary[],
  showProject = false,
  extra: {
    /** Removable leftover launch directories, printed one per line after the table. */
    readonly leftoverLaunches?: readonly LeftoverLaunchSummary[];
    /** Program words of the `workflow rm` command each leftover line names. */
    readonly launcher?: CommandLauncher | undefined;
  } = {},
): string {
  const leftovers = (extra.leftoverLaunches ?? []).map(
    (leftover) =>
      `Leftover launch ${leftover.runId} (${formatBytes(leftover.bytes)}, no record): ${leftover.log ?? leftover.path}; remove with ${formatArgv(workflowArgv(extra.launcher, 'rm', leftover.runId, '--state-dir', leftover.stateDir))}`,
  );
  if (!runs.length) return ['No runs found.', ...leftovers].join('\n');
  return [
    `ID  WORKFLOW  STATUS  STEPS  USAGE  SIZE  UPDATED  OWNER${showProject ? '  PROJECT  STATE' : ''}`,
    ...runs.map(
      (run) =>
        `${run.id}  ${workflowLabel(run)}  ${statusCell(run)}  ${String(run.counts.completed)}/${String(run.counts.total)} completed, ${String(run.counts.running)} running, ${String(run.counts.failed)} failed, ${String(run.counts.cancelled)} cancelled, ${String(run.counts['settled-failed'])} settled-failed, ${String(run.counts.superseded)} superseded, ${String(run.counts.waiting)} waiting, ${String(run.counts.withdrawn)} withdrawn  ${cost(run)}  ${typeof run.bytes === 'number' ? formatBytes(run.bytes) : 'unknown'}  ${run.updatedAt}  ${owner(run)}${showProject ? `  ${run.cwd}  ${run.stateDir ?? 'unknown'}` : ''}`,
    ),
    ...leftovers,
  ].join('\n');
}
