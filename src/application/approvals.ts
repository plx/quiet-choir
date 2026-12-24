import { dirname, join } from 'node:path';
import { stat } from 'node:fs/promises';
import { agentSessionNames } from '../harnesses/environment.js';
import type { ProcessRunner } from '../workflow/runtime/exec-model.js';
import { printable } from '../workflow/runtime/configuration-layers.js';
import { projectCwd } from '../workflow/runtime/paths.js';
import {
  formatArgv,
  programArgv,
  workflowArgv,
  type CommandLauncher,
} from '../workflow/runtime/commands.js';
import { resolveCommonGitDir } from '../workflow/runtime/worktree-admin-lock.js';
import {
  approvalCounts,
  approvalQuestion,
  approvalRefusal,
  approvalState,
  readApprovals,
  removeApprovals,
  saveApproval,
  type Approval,
} from '../workflow/loader/approvals.js';
import {
  projectFileName,
  ProjectFileError,
  runProjectFile,
} from '../workflow/loader/project-file.js';
import type { ExecutionPlan, ExecutionResult, Executor } from './execution.js';

/** Ask a person to approve the command of a repository's project file. */
export interface ApprovePlan extends ExecutionPlan {
  readonly kind: 'configuration.approve';
  /** Absolute path of a directory in the repository. */
  readonly directory: string;
  /** Whether there is a terminal that shows the question and reads the answer. */
  readonly terminal: boolean;
  /** A variable that an agent session sets, if the caller's environment has one. */
  readonly sessionVariable: string | null;
}

/** List every approval on this machine. */
export interface ListApprovalsPlan extends ExecutionPlan {
  readonly kind: 'configuration.approvals';
}

/** Remove the approval of one repository, or of all. */
export interface RevokePlan extends ExecutionPlan {
  readonly kind: 'configuration.revoke';
  /** Absolute path of a directory in the repository, which may be gone; null removes all. */
  readonly directory: string | null;
}

/** What a command says, and whether the caller got what it asked for. */
export interface ApprovalCommandResult extends ExecutionResult {
  readonly kind: 'configuration.approve.result' | 'configuration.revoke.result';
  /** For `approve`: whether the command is approved now, or there is none. */
  readonly ok: boolean;
  readonly message: string;
}

/** One row of `configuration approvals`. */
export interface ListedApproval extends Approval {
  /** Whether it still belongs to the repository at that path; a new clone there is not approved. */
  readonly counts: boolean;
}

/** Every approval, with the file that holds them. */
export interface ListApprovalsResult extends ExecutionResult {
  readonly kind: 'configuration.approvals.result';
  /** False when the file cannot be read; then no approval counts. */
  readonly ok: boolean;
  readonly path: string;
  readonly problem: string | null;
  readonly approvals: readonly ListedApproval[];
}

/** Every plan of the approval commands. */
export type ApprovalPlan = ApprovePlan | ListApprovalsPlan | RevokePlan;

/** The live parts of the approval commands, outside their plain-data plans. */
export interface ApprovalExecutorOptions {
  readonly runner: ProcessRunner;
  /** Shows the question and resolves to what the person typed. */
  readonly ask: (question: string) => Promise<string>;
  /** Program words that start every printed command. */
  readonly commandLauncher?: CommandLauncher | undefined;
}

/**
 * The first variable of `env` that tells an agent's shell from a person's, or null. quiet-choir sets
 * `QUIET_CHOIR_RUN_ID` for everything that a run starts. An empty value counts too. @internal
 */
export function agentSessionVariable(env: NodeJS.ProcessEnv): string | null {
  return (
    [...agentSessionNames, 'QUIET_CHOIR_RUN_ID'].find((name) => env[name] !== undefined) ?? null
  );
}

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** The repository of a Git directory, as a person names it. @internal */
export function repositoryName(gitDirectory: string): string {
  return gitDirectory.endsWith('/.git') || gitDirectory.endsWith('\\.git')
    ? dirname(gitDirectory)
    : gitDirectory;
}

/** Approve, list and revoke project commands (ADR 0073). */
export class ApprovalExecutor implements Executor<
  ApprovalPlan,
  ApprovalCommandResult | ListApprovalsResult
> {
  public constructor(private readonly options: ApprovalExecutorOptions) {}

  public async execute(plan: ApprovalPlan): Promise<ApprovalCommandResult | ListApprovalsResult> {
    if (plan.kind === 'configuration.approve') return this.approve(plan);
    if (plan.kind === 'configuration.revoke') return this.revoke(plan);
    const { path, approvals, problem } = await readApprovals();
    return {
      kind: 'configuration.approvals.result',
      ok: problem === undefined,
      path,
      problem: problem ?? null,
      approvals: await Promise.all(
        approvals.map(async (approval) => ({
          ...approval,
          counts: await approvalCounts(approval),
        })),
      ),
    };
  }

  private async approve(plan: ApprovePlan): Promise<ApprovalCommandResult> {
    const done = (ok: boolean, message: string): ApprovalCommandResult => ({
      kind: 'configuration.approve.result',
      ok,
      message,
    });
    const directory = printable(plan.directory);
    if (!(await stat(plan.directory).catch(() => undefined))?.isDirectory())
      return done(false, `${directory} is not a directory. Name a directory in the repository.`);
    try {
      // Read once: what is shown is what is saved, also when the file changes during the question.
      const { file, notices } = await runProjectFile(plan.directory, this.options);
      const [notice] = notices;
      if (file === undefined)
        return notice === undefined
          ? done(true, `There is no ${projectFileName} for ${directory}, so nothing to approve.`)
          : done(false, `Nothing was approved. ${notice.message}`);
      const { path, gitDirectory, command } = file;
      // As `configuration approvals` lists it, because all linked worktrees share the approval.
      const repository = printable(repositoryName(gitDirectory));
      if (command === undefined)
        return done(
          true,
          `${printable(path)} asks for no command, so there is nothing to approve.`,
        );
      const state = await approvalState(gitDirectory, command);
      if (state.approvedAt !== undefined)
        return done(
          true,
          `Already approved on ${state.approvedAt.slice(0, 10)} for ${repository}: ${command}`,
        );
      const unapproved = { path, command, state };
      const refused = (cause: string): ApprovalCommandResult =>
        done(false, approvalRefusal(cause, unapproved, this.options.commandLauncher));
      if (!plan.terminal) return refused('there is no terminal to ask in.');
      if (plan.sessionVariable !== null)
        return refused(
          `${plan.sessionVariable} is set, so this terminal was opened from an agent session.`,
        );
      if (state.problem !== undefined)
        return done(false, `Nothing was approved. ${state.problem} Correct or delete the file.`);
      const answer = await this.options.ask(approvalQuestion(unapproved, repository));
      if (answer.trim() !== 'yes') return done(false, 'Nothing was approved.');
      await saveApproval(gitDirectory, command);
      const saved = await approvalState(gitDirectory, command);
      return saved.approvedAt === undefined
        ? done(
            false,
            `The approval was written, but the check that a run makes does not find it.${saved.problem === undefined ? '' : ` ${saved.problem}`}`,
          )
        : done(true, `Approved for ${repository} on this machine: ${command}`);
    } catch (error) {
      return done(
        false,
        error instanceof ProjectFileError
          ? error.message
          : `Nothing was approved: ${printable(messageOf(error))}`,
      );
    }
  }

  private async revoke({ directory }: RevokePlan): Promise<ApprovalCommandResult> {
    const done = (ok: boolean, message: string): ApprovalCommandResult => ({
      kind: 'configuration.revoke.result',
      ok,
      message,
    });
    let gitDirectories: readonly string[] | undefined;
    if (directory !== null)
      try {
        gitDirectories = await this.approvedDirectories(directory);
      } catch (error) {
        const exists = (await stat(directory).catch(() => undefined)) !== undefined;
        const list = programArgv(this.options.commandLauncher, 'configuration', 'approvals');
        return done(
          false,
          [
            `Nothing was removed, because Git cannot say to which repository ${printable(directory)} belongs: ${exists ? printable(messageOf(error).trim()) : 'this path does not exist.'}`,
            `An approval is for a whole repository, with all its linked worktrees. Name the repository as ${formatArgv(list)} lists it, or use --all.`,
          ].join('\n'),
        );
      }
    try {
      const removed = await removeApprovals(
        ({ gitDirectory }) => gitDirectories?.includes(gitDirectory) ?? true,
      );
      if (!removed.length)
        return done(
          true,
          gitDirectories?.[0] === undefined
            ? 'There is no approval on this machine.'
            : `There is no approval for ${printable(repositoryName(gitDirectories[0]))}.`,
        );
      return done(
        true,
        [
          ...removed.map(
            ({ gitDirectory, command }) =>
              `Removed the approval for ${printable(repositoryName(gitDirectory))}: ${printable(command)}`,
          ),
          `Runs that are working stop at their next new checkout. A command that is already running goes on; stop it with ${formatArgv(workflowArgv(this.options.commandLauncher, 'cancel', '<RUN_ID>'))}.`,
        ].join('\n'),
      );
    } catch (error) {
      return done(false, `Nothing was removed: ${printable(messageOf(error))}`);
    }
  }

  /**
   * The Git directory whose approval `directory` means; none when there is no approval at all. An
   * approval with this path comes first, because its repository can be gone, and its place can be
   * inside another one. Rejects when Git cannot name the repository: its approval may still count,
   * so "there is none" would be wrong.
   */
  private async approvedDirectories(directory: string): Promise<readonly string[]> {
    const { approvals } = await readApprovals();
    if (!approvals.length) return [];
    const path = canonical(directory);
    const named = approvals
      .map(({ gitDirectory }) => gitDirectory)
      .filter((gitDirectory) => gitDirectory === path || gitDirectory === join(path, '.git'));
    return named.length
      ? named
      : [await resolveCommonGitDir(directory, this.options.runner, new AbortController().signal)];
  }
}

/** `path` with its existing part canonical, so that a path which is gone still matches. */
function canonical(path: string): string {
  const real = projectCwd(path);
  const parent = dirname(path);
  // `projectCwd` returns a missing path as it is; canonicalize the part that still exists.
  return real !== path || parent === path
    ? real
    : join(canonical(parent), path.slice(parent.length));
}
