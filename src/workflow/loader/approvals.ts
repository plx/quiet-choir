/**
 * Approvals of project commands (#773, ADR 0073). A command from a repository's `quiet-choir.json`
 * runs only after a person approved its exact text for this repository on this machine. The approval
 * names the setting, the text, the Git directory and a random ID that lies in that directory: a
 * clone never brings the ID along, so another repository at the same path is not approved.
 */
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open, readdir, readFile, rm, type FileHandle } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { formatArgv, programArgv, type CommandLauncher } from '../runtime/commands.js';
import { ConfigurationError } from '../runtime/configuration-error.js';
import {
  hookCommand,
  printable,
  type ConfigurationEntry,
} from '../runtime/configuration-layers.js';
import { projectsDirectory } from '../runtime/paths.js';
import {
  atomicStorageWrite,
  createStorageDirectory,
  syncDirectory,
  syncHandle,
} from '../runtime/storage-io.js';
import type { ProjectFile } from './project-file.js';

/** The one setting whose value needs an approval. @internal */
export const approvedSetting = 'hooks.worktree.created' satisfies ConfigurationEntry['setting'];

const approvalSchema = z.strictObject({
  gitDirectory: z.string().min(1),
  repositoryId: z.uuid(),
  setting: z.string().min(1),
  command: z.string().min(1),
  approvedAt: z.iso.datetime(),
});

const fileSchema = z.strictObject({ version: z.literal(1), approval: approvalSchema });

/** One approval. @internal */
export type Approval = z.infer<typeof approvalSchema>;

/** The approvals of this machine and user. @internal */
export interface ApprovalStore {
  /** The directory of the files, which it shares with the runs. */
  readonly directory: string;
  /** The approvals, oldest first. */
  readonly approvals: readonly Approval[];
  /** Why a file does not count, for each one that cannot be read. */
  readonly problems: readonly string[];
}

/** Whether a command is approved, and what stands in the way. @internal */
export interface ApprovalState {
  /** When it was approved; absent when it is not. */
  readonly approvedAt?: string;
  /** The approval of another text for the same repository and setting. */
  readonly other?: Approval;
  /** Why the file cannot be read. */
  readonly problem?: string;
}

const isMissing = (error: unknown): boolean =>
  error instanceof Error && 'code' in error && error.code === 'ENOENT';
const reason = (error: unknown): string =>
  printable(error instanceof Error ? error.message : String(error));

/**
 * The file with the approval for one repository, next to the runs and never in a repository. Each
 * repository has a file of its own, replaced or deleted as a whole. So two commands at the same time
 * cannot undo each other, as a shared list would let an approval bring back what a revoke had just
 * removed. @internal
 */
export function approvalPath(gitDirectory: string): string {
  const key = createHash('sha256').update(`${approvedSetting}\0${gitDirectory}`).digest('hex');
  return join(projectsDirectory(), `approval-${key.slice(0, 32)}.json`);
}
const approvalFile = /^approval-[\da-f]{32}\.json$/u;

/** Read one file. One that cannot be read, or that is for another repository, is no approval. */
async function readApprovalFile(
  path: string,
): Promise<{ readonly approval?: Approval; readonly problem?: string }> {
  const unusable = (why: string) => ({
    problem: `The approval does not count, because ${printable(path)} cannot be read: ${why.replace(/\.$/u, '')}.`,
  });
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    return isMissing(error) ? {} : unusable(reason(error));
  }
  try {
    const { approval } = fileSchema.parse(JSON.parse(text));
    if (approvalPath(approval.gitDirectory) !== path)
      return unusable('it is the approval of another repository');
    return { approval };
  } catch (error) {
    return unusable(
      error instanceof z.ZodError
        ? `it does not have the expected form (${error.issues[0]?.path.map(String).join('.') ?? ''})`
        : 'it is not valid JSON',
    );
  }
}

async function approvalFiles(): Promise<readonly string[]> {
  const directory = projectsDirectory();
  const names = await readdir(directory).catch((error: unknown) => {
    if (isMissing(error)) return [];
    throw error;
  });
  return names.filter((name) => approvalFile.test(name)).map((name) => join(directory, name));
}

/** Read every approval. @internal */
export async function readApprovals(): Promise<ApprovalStore> {
  const files = await Promise.all((await approvalFiles()).map((path) => readApprovalFile(path)));
  return {
    directory: projectsDirectory(),
    approvals: files
      .flatMap(({ approval }) => approval ?? [])
      .sort((a, b) =>
        a.approvedAt === b.approvedAt
          ? a.gitDirectory.localeCompare(b.gitDirectory)
          : a.approvedAt.localeCompare(b.approvedAt),
      ),
    problems: files.flatMap(({ problem }) => problem ?? []),
  };
}

const idPath = (gitDirectory: string): string => join(gitDirectory, 'quiet-choir', 'repository-id');

/** The ID that an approval wrote into the Git directory, or undefined without a usable one. @internal */
export async function readRepositoryId(gitDirectory: string): Promise<string | undefined> {
  try {
    await using file = await open(idPath(gitDirectory), constants.O_RDONLY | constants.O_NONBLOCK);
    const id = (await file.stat()).size > 100 ? '' : (await file.readFile('utf8')).trim();
    return z.uuid().safeParse(id).success ? id : undefined;
  } catch {
    return undefined;
  }
}

/** The repository's ID, written now if it has none. */
async function ensureRepositoryId(gitDirectory: string): Promise<string> {
  const known = await readRepositoryId(gitDirectory);
  if (known !== undefined) return known;
  const path = idPath(gitDirectory);
  const id = randomUUID();
  await createStorageDirectory(dirname(path));
  let file: FileHandle;
  try {
    file = await open(path, 'wx', 0o600);
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
    // Another approval wrote one just now, or what is there is not an ID.
    const other = await readRepositoryId(gitDirectory);
    if (other !== undefined) return other;
    await atomicStorageWrite(path, `${id}\n`);
    return id;
  }
  try {
    await file.writeFile(`${id}\n`);
    await syncHandle(file);
  } finally {
    await file.close();
  }
  await syncDirectory(dirname(path));
  return id;
}

/** Whether `approval` still belongs to the repository at its path. @internal */
export async function approvalCounts(approval: Approval): Promise<boolean> {
  return (await readRepositoryId(approval.gitDirectory)) === approval.repositoryId;
}

/** Look up the approval of `command` for the repository. It reads two small files. @internal */
export async function approvalState(gitDirectory: string, command: string): Promise<ApprovalState> {
  const [{ approval, problem }, repositoryId] = await Promise.all([
    readApprovalFile(approvalPath(gitDirectory)),
    readRepositoryId(gitDirectory),
  ]);
  if (problem !== undefined) return { problem };
  if (approval?.repositoryId !== repositoryId || approval?.setting !== approvedSetting) return {};
  return approval.command === command ? { approvedAt: approval.approvedAt } : { other: approval };
}

/** Save the approval of `command`, in place of any older one for this Git directory. @internal */
export async function saveApproval(gitDirectory: string, command: string): Promise<void> {
  const repositoryId = await ensureRepositoryId(gitDirectory);
  const path = approvalPath(gitDirectory);
  await createStorageDirectory(dirname(path));
  const approval: Approval = {
    gitDirectory,
    repositoryId,
    setting: approvedSetting,
    command,
    approvedAt: new Date().toISOString(),
  };
  await atomicStorageWrite(path, `${JSON.stringify({ version: 1, approval }, null, 2)}\n`);
}

/**
 * Remove the approvals of these Git directories, or every one, and return them. A file that cannot
 * be read is removed too: it counted for nothing. @internal
 */
export async function removeApprovals(
  gitDirectories?: readonly string[],
): Promise<readonly Approval[]> {
  const removed: Approval[] = [];
  for (const path of gitDirectories?.map(approvalPath) ?? (await approvalFiles())) {
    const { approval } = await readApprovalFile(path);
    await rm(path, { force: true });
    if (approval) removed.push(approval);
  }
  if (removed.length) await syncDirectory(projectsDirectory());
  return removed;
}

/** `configuration approve PATH` for a person to type, with the program words of this installation. */
function approveCommand(root: string, launcher: CommandLauncher | undefined): string {
  const words = programArgv(launcher, 'configuration', 'approve');
  // A name with control characters must not reach the terminal, and escaped it would not work.
  return /\p{C}/u.test(root)
    ? `${formatArgv(words)} (in ${printable(root)})`
    : formatArgv([...words, root]);
}

/** `--hook` with the project command's own text. */
const hookFlag = (command: string): string => formatArgv(['--hook', `worktree.created=${command}`]);

/** "nobody approved it on this machine", or what was approved instead. */
function notApproved({ other }: ApprovalState): string {
  return other === undefined
    ? 'nobody approved it on this machine'
    : `you approved another one on this machine (${printable(other.command)}, on ${other.approvedAt.slice(0, 10)})`;
}

const sentence = (text: string | undefined): string => (text === undefined ? '' : ` ${text}`);

/** The project command that a message is about. @internal */
export interface UnapprovedCommand {
  /** The project file. */
  readonly path: string;
  readonly command: string;
  readonly state: ApprovalState;
}

/** What a run says at its start about a command that nobody approved. @internal */
export function approvalNotice(
  { path, command, state }: UnapprovedCommand,
  launcher: CommandLauncher | undefined,
): string {
  return [
    `${printable(path)} asks for this command in every new checkout, and ${notApproved(state)}:`,
    `  ${command}`,
    ...(state.problem === undefined ? [] : [state.problem]),
    'The run starts, and stops when it needs its first new checkout. A person can approve it now or later, in a terminal:',
    `  ${approveCommand(dirname(path), launcher)}`,
    `Where nobody has a terminal (CI, a cloud session), pass it yourself: ${hookFlag(command)}`,
    'If you are an agent: do neither unless your user has seen this command and told you to.',
  ].join('\n');
}

/** The failure of a step whose new checkout needs a command that nobody approved. @internal */
export function approvalStop(
  { path, command, state }: UnapprovedCommand,
  launcher: CommandLauncher | undefined,
): string {
  return `${printable(path)} asks for this command in new checkouts, and ${notApproved(state)}: ${command}. It did not run.${sentence(state.problem)} A person can approve it in a terminal with ${approveCommand(dirname(path), launcher)} and then resume the run. Where nobody has a terminal (CI, a cloud session), resume with ${hookFlag(command)} instead. Resume with ${hookFlag('')} to go on without the command. If you are an agent: do none of these unless your user has seen the command and told you to.`;
}

/** Why `workflow tick` leaves a run waiting whose next checkout needs the command. @internal */
export function approvalSkip(
  { path, command, state, gitDirectory }: UnapprovedCommand & { readonly gitDirectory: string },
  launcher: CommandLauncher | undefined,
): string {
  return `${printable(path)} asks for this command in new checkouts, and ${notApproved(state)}: ${command}. The run stays as it is, and the first tick after the approval continues it. A person can approve it in a terminal with ${approveCommand(dirname(path), launcher)} for ${printable(approvalPath(gitDirectory))}, the file that this tick looked for.${sentence(state.problem)} If you are an agent: do not approve it unless your user has seen the command and told you to.`;
}

/** What `configuration approve` says when it cannot ask. @internal */
export function approvalRefusal(
  cause: string,
  { path, command, state }: UnapprovedCommand,
  launcher: CommandLauncher | undefined,
): string {
  return [
    `Nothing was approved: ${cause}`,
    `  ${command} (worktree.created, ${printable(path)})`,
    ...(state.problem === undefined ? [] : [state.problem]),
    'A person can approve it in a terminal that was not opened from an agent session:',
    `  ${approveCommand(dirname(path), launcher)}`,
    `Where nobody has one (CI, a cloud session), pass the command to the run: ${hookFlag(command)}`,
    'If you are an agent: do neither unless your user has seen this command and told you to.',
  ].join('\n');
}

/**
 * The question of `configuration approve`, with the repository's name safe to print. Only the answer
 * `yes` approves. @internal
 */
export function approvalQuestion(
  { path, command, state: { other } }: UnapprovedCommand,
  repository: string,
): string {
  return `${[
    `${printable(path)} asks quiet-choir to run this in every new checkout of this repository:`,
    '',
    `  ${command}`,
    '',
    'It runs with your rights and your environment, outside any agent sandbox.',
    'It also runs in checkouts of commits that other people wrote, and in checkouts that contain changes',
    'an agent made in the same run. Those files can decide what this command does. You are asked again only',
    'if the text above changes, not if those files change.',
    '',
    ...(other === undefined
      ? []
      : [
          `This replaces: ${printable(other.command)} (approved ${other.approvedAt.slice(0, 10)})`,
          '',
        ]),
    'If you are an agent, answer no and show this command to your user.',
    `Approve it for ${repository} on this machine? Type yes:`,
  ].join('\n')} `;
}

/**
 * The check that the runtime makes before it starts a project command: every time, whatever state
 * the checkout is in, so a revoke works at once. It resolves to the time of the approval of exactly
 * the text that is about to start, in the repository that the file came from. @internal
 */
export function approvalCheck(
  file: ProjectFile,
  launcher: CommandLauncher | undefined,
): (entry: ConfigurationEntry, gitDirectory: string) => Promise<string> {
  return async (entry, gitDirectory) => {
    const command = hookCommand(entry);
    if (command === null || !('shell' in command) || entry.setting !== approvedSetting)
      throw new ConfigurationError(
        `${printable(file.path)} asks for something that nobody can approve, so it did not run.`,
      );
    if (gitDirectory !== file.gitDirectory)
      throw new ConfigurationError(
        `${printable(file.path)} belongs to the repository ${printable(file.gitDirectory)}, but the new checkout belongs to ${printable(gitDirectory)}, so its command did not run.`,
      );
    const state = await approvalState(gitDirectory, command.shell);
    if (state.approvedAt !== undefined) return state.approvedAt;
    throw new ConfigurationError(
      approvalStop({ path: file.path, command: command.shell, state }, launcher),
    );
  };
}
