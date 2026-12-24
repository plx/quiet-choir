import type { CommandLauncher } from '../runtime/commands.js';
import {
  commandText,
  effectiveConfiguration,
  hookCommand,
  printable,
  projectCommand,
  sourceText,
  type ConfigurationEntry,
  type ConfigurationLayer,
} from '../runtime/configuration-layers.js';
import { approvalNotice, type ApprovalState } from './approvals.js';
import type { ExecuteWorkflowPlan } from './model.js';
import type { ProjectNotice } from './project-file.js';

/** The layer of `--worktree-files` and `--hook`, given or inherited from the run's record. @internal */
export function flagLayer(
  plan: Pick<ExecuteWorkflowPlan, 'worktrees' | 'hooks'>,
): ConfigurationLayer {
  const files = plan.worktrees?.files;
  return {
    source: 'flag',
    worktrees: {
      files: files === undefined || files === 'auto' || files === 'off' ? files : { shell: files },
    },
    hooks: plan.hooks,
  };
}

/**
 * One line for each setting of new checkouts that would count but for the fixture harness, which
 * uses only what is given for this run. Nothing is said about a setting that asks for nothing.
 * @internal
 */
export function fixtureNotices(layers: readonly ConfigurationLayer[]): string[] {
  return effectiveConfiguration(layers, { fixture: false }).flatMap((entry) => {
    if (!entry.effective || entry.source !== 'workflow') return [];
    if (entry.setting === 'worktrees.files')
      return entry.value === 'off' || entry.value === null
        ? []
        : [
            `The workflow's worktrees.files (${entry.value === 'auto' ? 'auto' : commandText(entry.value)}) is not used with a fixture harness. Pass --worktree-files to use it.`,
          ];
    const command = hookCommand(entry);
    return command === null
      ? []
      : [
          `The workflow's hook worktree.created (${commandText(command)}) does not run with a fixture harness. Pass --hook to run it.`,
        ];
  });
}

/**
 * What a run says at its start about the project file's command: that nobody approved it, that a
 * later layer replaces it, or that `--hook` gives the same text without an approval. Empty in the
 * usual case. `workflow start` builds the same lines from the entries in the run's record. @internal
 */
export function projectNotices(
  entries: readonly ConfigurationEntry[],
  launcher: CommandLauncher | undefined,
  state: ApprovalState = {},
): ProjectNotice[] {
  const project = projectCommand(entries);
  if (project === undefined) return [];
  const { entry, text, path, used, sameText } = project;
  if (used === entry)
    return entry.approvedAt === undefined
      ? [{ level: 'warn', message: approvalNotice({ path, command: text, state }, launcher) }]
      : [];
  if (used === undefined) return [];
  const by = used.source === 'workflow' ? 'the workflow file' : sourceText(used);
  if (!sameText)
    return [
      {
        level: 'info',
        message: `${text} from ${printable(path)} does not run: ${by} replaces it.`,
      },
    ];
  return used.source === 'flag' && entry.approvedAt === undefined
    ? [
        {
          level: 'warn',
          message: `--hook has the same text as the command in ${printable(path)}, which nobody approved on this machine.`,
        },
      ]
    : [];
}

/**
 * The warning of a resume when the project file asks for something else than in the `before` entries
 * of the last execution, or null. A value that neither execution uses does not count. @internal
 */
export function projectChange(
  before: readonly ConfigurationEntry[],
  now: readonly ConfigurationEntry[],
): string | null {
  const of = (
    entries: readonly ConfigurationEntry[],
    setting: ConfigurationEntry['setting'],
  ): ConfigurationEntry | undefined =>
    entries.find((entry) => entry.source === 'project' && entry.setting === setting);
  const text = (entry: ConfigurationEntry | undefined): string => {
    if (entry === undefined) return 'none';
    const command = hookCommand(entry);
    // A project file has no other value than `off` that is not a command.
    return command === null ? 'off' : commandText(command);
  };
  let path: string | undefined;
  const changes = (['worktrees.files', 'hooks.worktree.created'] as const).flatMap((setting) => {
    const [was, is] = [of(before, setting), of(now, setting)];
    if ((!was?.effective && !is?.effective) || text(was) === text(is)) return [];
    path = is?.path ?? was?.path;
    return [`${setting} was ${text(was)}, and is now ${text(is)}`];
  });
  return path === undefined
    ? null
    : `${printable(path)} changed since the last execution of this run: ${changes.join('; ')}.`;
}
