/**
 * What makes a new checkout ready before `worktrees.setup` runs (#773, ADR 0022): the repository's
 * ignored files, copied by waft or by a command of the operator's, and then the hook
 * `worktree.created`. `worktrees.ts` owns the order, what is saved, and what a snapshot leaves out.
 */
import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { CheckpointError } from './checkpoint.js';
import { ConfigurationError } from './configuration-error.js';
import {
  commandText,
  hookCommand,
  sourceText,
  type ConfigurationEntry,
} from './configuration-layers.js';
import { ExecError } from './exec-error.js';
import type { Command, ProcessRunner } from './exec-model.js';
import { hookTimeoutMs, type WorktreeFiles } from './hooks-model.js';
import type { HarnessInvocation } from './model.js';
import type { TargetCheckRuntime } from './worktree-merge.js';

/** How long the copying of ignored files may take. */
const filesTimeoutMs = 5 * 60_000;

/** What a failed command keeps of each output stream. The failure shows its last 1,024 characters. */
const keptOutputBytes = 64 * 1024;

/** The files that tell waft what to copy. It reads them in the main worktree. */
const waftFiles = ['.worktreeinclude', '.waft.toml'];

/** The effective settings, and the ways out of the runtime. @internal */
export interface PreparationSettings {
  /** How ignored files get into a new checkout. */
  readonly files: WorktreeFiles;
  /** The hook `worktree.created` that counts; its value can be null. */
  readonly hook?: ConfigurationEntry | undefined;
  /** See `RunOptions.configuration.checkApproval`. */
  readonly checkApproval?:
    ((entry: ConfigurationEntry, gitDirectory: string) => Promise<string>) | undefined;
  /** Shows the operator one line while the run works. */
  readonly notice?: ((message: string) => void) | undefined;
}

/** The checkout that a step prepares. @internal */
export interface NewCheckout {
  /** Its absolute root. */
  readonly path: string;
  /** The commit it was made from. */
  readonly base: string;
  /** Whether the call may change it. */
  readonly access: 'read' | 'write';
  /** The checkout in which the run was started. */
  readonly source: string;
  /** The repository's main worktree, or null when the repository is bare. */
  readonly main: string | null;
}

/** The refusal when waft has to copy files and is not installed. @internal */
export function missingWaftMessage(file: string): string {
  return `This repository has a ${file}. quiet-choir copies its files with waft (https://github.com/plx/waft), which is not on PATH. Install it, pass --worktree-files off, or pass another command.`;
}

/** The warning when waft has nothing to read, although the starting checkout lists files. @internal */
export function unusableMainWorktreeMessage(file: string, main: string | null): string {
  return `The checkout in which the run was started has a ${file}, but no ignored files are copied into new checkouts: waft copies only from the repository's main worktree, and ${main === null ? 'this repository is bare' : `${main} has no such file`}. To copy them anyway, pass a command with --worktree-files.`;
}

/** Whether `path` exists as a regular file, also through a symbolic link. */
async function isFile(path: string): Promise<boolean> {
  return stat(path).then(
    (found) => found.isFile(),
    () => false,
  );
}

/** The first of waft's files in `directory`, if there is one. */
async function waftFile(directory: string): Promise<string | undefined> {
  for (const name of waftFiles) if (await isFile(join(directory, name))) return name;
  return undefined;
}

/** Whether PATH has an executable called `name`. It starts no process. */
async function onPath(name: string): Promise<boolean> {
  const names =
    process.platform === 'win32'
      ? (process.env['PATHEXT'] ?? '.EXE;.CMD;.BAT').split(';').map((end) => `${name}${end}`)
      : [name];
  for (const directory of (process.env['PATH'] ?? '').split(delimiter))
    for (const candidate of names) {
      const path = join(directory, candidate);
      if (directory === '' || !(await isFile(path))) continue;
      const executable = await access(path, constants.X_OK).then(
        () => true,
        () => false,
      );
      if (executable) return true;
    }
  return false;
}

/**
 * The repository's main worktree, or null when the repository is bare. It is `repo` itself when no
 * linked worktree was used to start the run; that needs no process in the usual case. @internal
 */
export async function mainWorktree(
  runtime: TargetCheckRuntime,
  invocation: HarnessInvocation,
): Promise<string | null> {
  const { git, repo } = runtime;
  const own = await stat(join(repo, '.git')).catch(() => undefined);
  if (own?.isDirectory()) return repo;
  const [directory, common] = (
    await git.text(
      repo,
      ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir'],
      invocation,
    )
  ).split('\n');
  // A submodule, or a repository whose Git directory is somewhere else.
  if (directory === common) return repo;
  const listed = await runtime.administer(() =>
    git.run(repo, ['worktree', 'list', '--porcelain', '-z'], invocation),
  );
  // Git lists the main worktree first, also when it is bare.
  const fields = (listed.stdout.split('\0\0')[0] ?? '').split('\0');
  const path = fields[0]?.startsWith('worktree ') ? fields[0].slice('worktree '.length) : '';
  return path === '' || fields.includes('bare') ? null : path;
}

/**
 * What copies the ignored files into a new checkout, or null when nothing does. It only looks:
 * for waft's files, and for waft on PATH. So a dry run and the check before `git worktree add` can
 * use it too. @internal
 */
export async function filesCommand(
  files: WorktreeFiles,
  repo: string,
  main: string | null,
  warn: (message: string) => void | Promise<void>,
): Promise<{ readonly name: string; readonly command: (path: string) => Command } | null> {
  if (files === 'off') return null;
  if (files !== 'auto') return { name: commandText(files), command: () => files };
  const file = main === null ? undefined : await waftFile(main);
  if (main === null || file === undefined) {
    const own = main === repo ? undefined : await waftFile(repo);
    if (own !== undefined) await warn(unusableMainWorktreeMessage(own, main));
    return null;
  }
  if (!(await onPath('waft'))) throw new ConfigurationError(missingWaftMessage(file));
  return {
    name: 'waft',
    // --isolated leaves out the user's own waft settings, so that a run does not depend on them.
    command: (path) => ['waft', 'copy', '--quiet', '--isolated', '--source', main, '--dest', path],
  };
}

/** Git's variables in the host environment. They would point Git at another repository. */
function gitVariables(): string[] {
  return Object.keys(process.env)
    .filter((name) => /^GIT_[A-Z0-9_]*$/iu.test(name))
    .sort();
}

/** Why a command failed, as one or more sentences, with the end of what it printed. */
function failureText(error: unknown): string {
  const diagnostics = error instanceof ExecError ? error.diagnostics : undefined;
  const text = error instanceof Error ? error.message.trim() : String(error);
  const reason =
    text === '' && diagnostics
      ? diagnostics.signal === null
        ? `it exited with ${String(diagnostics.code)}`
        : `it was stopped by ${diagnostics.signal}`
      : text.replace(/\.$/u, '');
  const output = [
    ['stderr', diagnostics?.stderrTail],
    ['stdout', diagnostics?.stdoutTail],
  ].flatMap(([name = '', tail = '']) => {
    const line = tail.replace(/\s+/gu, ' ').trim();
    return line === '' ? [] : [` The end of its ${name}: ${line}`];
  });
  return `${reason}.${output.join('')}`;
}

/** Runs what prepares the new checkouts of one run. @internal */
export class CheckoutPreparation {
  public constructor(
    private readonly runner: ProcessRunner,
    private readonly settings: PreparationSettings,
  ) {}

  /** Copy the ignored files with `command`, whose `name` messages show. */
  public async copyFiles(
    name: string,
    command: Command,
    checkout: NewCheckout,
    invocation: HarnessInvocation,
  ): Promise<void> {
    await this.run(command, filesTimeoutMs, checkout, {}, invocation, (failure) =>
      name === 'waft'
        ? `waft could not copy the ignored files into the new checkout ${checkout.path}, so the step did not start: ${failure} Fix the cause and resume. --worktree-files off copies nothing.`
        : `The command that copies ignored files (${name}) failed in the new checkout ${checkout.path}, so the step did not start: ${failure} Fix the cause and resume. --worktree-files off copies nothing.`,
    );
  }

  /** Say, once in a run, which ignored files the agents of new checkouts can read. */
  public copied(name: string, files: string): void {
    this.settings.notice?.(
      `Copied ignored files into new checkouts with ${name}: ${files}. Agents there can read them.`,
    );
  }

  /**
   * Refuse a command from a project file unless a person approved exactly this text for the
   * repository, and return the time of the approval. A command from any other layer needs none. The
   * entry is the run record's own, so `workflow inspect` shows an approval that came, or went, while
   * the run worked.
   */
  public async checkApproval(
    hook: ConfigurationEntry,
    gitDirectory: string,
  ): Promise<string | undefined> {
    if (hook.source !== 'project') return undefined;
    const command = hookCommand(hook);
    try {
      if (this.settings.checkApproval === undefined)
        throw new ConfigurationError(
          `Hook worktree.created (${command === null ? 'none' : commandText(command)}, ${sourceText(hook)}) comes from a project file, and nothing here can check its approval, so it did not run.`,
        );
      return (hook.approvedAt = await this.settings.checkApproval(hook, gitDirectory));
    } catch (error) {
      delete hook.approvedAt;
      throw error;
    }
  }

  /**
   * Run the command of the hook `worktree.created`. This is the only place that starts one, so the
   * approval of a project command is checked here, every time and whatever state the checkout is in.
   */
  public async runHook(
    hook: ConfigurationEntry,
    command: Command,
    checkout: NewCheckout,
    gitDirectory: string,
    invocation: HarnessInvocation,
  ): Promise<void> {
    const approvedAt = await this.checkApproval(hook, gitDirectory);
    const text = `worktree.created: ${commandText(command)} (${sourceText(hook)}${approvedAt === undefined ? '' : `, approved ${approvedAt.slice(0, 10)}`})`;
    this.settings.notice?.(`${invocation.stepId}: started ${text}`);
    const started = performance.now();
    await this.run(
      command,
      hook.timeoutMs ?? hookTimeoutMs,
      checkout,
      { QUIET_CHOIR_HOOK: 'worktree.created' },
      invocation,
      (failure) =>
        `Hook ${text} failed in the new checkout ${checkout.path}, so the step did not start: ${failure} Fix the cause and resume. --hook 'worktree.created=COMMAND' replaces the hook, and --hook worktree.created= goes on without one.`,
    );
    const seconds = ((performance.now() - started) / 1000).toFixed(1);
    this.settings.notice?.(`${invocation.stepId}: finished worktree.created in ${seconds}s`);
  }

  /** Run one command in the checkout. Any failure but a cancellation or a lost checkpoint is final. */
  private async run(
    command: Command,
    timeoutMs: number,
    checkout: NewCheckout,
    env: Readonly<Record<string, string>>,
    invocation: HarnessInvocation,
    describe: (failure: string) => string,
  ): Promise<void> {
    invocation.signal.throwIfAborted();
    let failure: unknown;
    try {
      const result = await this.runner.run(
        {
          command,
          cwd: checkout.path,
          env: {
            QUIET_CHOIR_WORKTREE: checkout.path,
            QUIET_CHOIR_WORKTREE_BASE: checkout.base,
            QUIET_CHOIR_WORKTREE_ACCESS: checkout.access,
            QUIET_CHOIR_SOURCE_CHECKOUT: checkout.source,
            ...(checkout.main === null ? {} : { QUIET_CHOIR_MAIN_WORKTREE: checkout.main }),
            ...env,
          },
          inheritEnv: true,
          scrubEnv: gitVariables(),
          input: '',
          timeoutMs,
          maxOutputBytes: keptOutputBytes,
          capture: 'tail',
          schema: null,
        },
        invocation,
      );
      if (result.code === 0 && result.signal === null) return;
      failure = new ExecError('', 'process', result);
    } catch (error) {
      if (error instanceof CheckpointError || invocation.signal.aborted) throw error;
      failure = error;
    }
    throw new ConfigurationError(describe(failureText(failure)), { cause: failure });
  }
}
