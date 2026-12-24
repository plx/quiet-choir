import {
  commandText,
  effectiveConfiguration,
  hookCommand,
  type ConfigurationLayer,
} from '../runtime/configuration-layers.js';
import type { ExecuteWorkflowPlan } from './model.js';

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
