import type { Command } from './exec-model.js';
import type { WorkflowHooks, WorktreeFiles } from './hooks-model.js';

// Where the settings of new checkouts come from, and which one counts (#773, ADR 0022). This is the
// only place that knows the order of the layers. Pure: the runtime, the CLI's messages and `inspect`
// share it.

/** One place where a setting can come from: a project file, the workflow, `RunOptions` or a flag. */
export type ConfigurationSource = 'project' | 'workflow' | 'options' | 'flag';

/** The layers from the weakest to the strongest: the last one that sets a setting wins. */
const order: readonly ConfigurationSource[] = ['project', 'workflow', 'options', 'flag'];

/** What the caller gives for this run. Nothing else counts with a fixture harness. */
const givenForRun: ReadonlySet<ConfigurationSource> = new Set(['options', 'flag']);

/** What one layer sets. An absent field sets nothing; `null` for a hook sets "run nothing". @internal */
export interface ConfigurationLayer {
  /** Which layer this is. */
  readonly source: ConfigurationSource;
  /** The file it was read from, for messages and `inspect`. */
  readonly path?: string | undefined;
  /** Its worktree settings. Only `files` is read. */
  readonly worktrees?: { readonly files?: WorktreeFiles | undefined } | undefined;
  /** Its hooks. */
  readonly hooks?: WorkflowHooks | undefined;
  /** When a person approved the project layer's command, as looked up when the run started. */
  readonly approvedAt?: string | undefined;
}

/** One setting of one layer, as saved with the run. */
export interface ConfigurationEntry {
  /** The setting's name. */
  readonly setting: 'worktrees.files' | 'hooks.worktree.created';
  /** The layer that sets it: the project file, the workflow, `RunOptions` or a flag. */
  readonly source: ConfigurationSource;
  /** The file it was read from; absent for the other layers. */
  readonly path?: string | undefined;
  /** The value, with a plain shell command as `{ shell }`. `null` is a hook that runs nothing. */
  readonly value: WorktreeFiles | null;
  /** The hook's own time limit. */
  readonly timeoutMs?: number | undefined;
  /** Whether this value counts. False when a later layer replaced it or a fixture harness skips it. */
  readonly effective: boolean;
  /** When a person approved a project command. */
  approvedAt?: string | undefined;
}

/** What one layer says about one setting, or undefined when it says nothing. */
function read(
  layer: ConfigurationLayer,
  setting: ConfigurationEntry['setting'],
): Pick<ConfigurationEntry, 'value' | 'timeoutMs'> | undefined {
  if (setting === 'worktrees.files') {
    const files = layer.worktrees?.files;
    return files === undefined ? undefined : { value: files };
  }
  const hook = layer.hooks?.['worktree.created'];
  if (hook === undefined) return undefined;
  if (hook === null) return { value: null };
  if (typeof hook === 'string') return { value: { shell: hook } };
  const { command, timeoutMs } = hook;
  return { value: command, ...(timeoutMs === undefined ? {} : { timeoutMs }) };
}

/**
 * Every setting that a layer sets, by setting and then in the order of the layers. Each setting has
 * at most one effective entry: the last. With `fixture`, the run uses a fixture harness, so only
 * `RunOptions` and flags count, and the other entries stay in the list as not effective. @internal
 */
export function effectiveConfiguration(
  layers: readonly ConfigurationLayer[],
  options: { readonly fixture: boolean },
): ConfigurationEntry[] {
  const settings: readonly ConfigurationEntry['setting'][] = [
    'worktrees.files',
    'hooks.worktree.created',
  ];
  return settings.flatMap((setting) => {
    const set = order.flatMap((source) =>
      layers.flatMap((layer) => {
        const found = layer.source === source ? read(layer, setting) : undefined;
        return found === undefined ? [] : [{ layer, found }];
      }),
    );
    const winner = set.findLast(({ layer }) => !options.fixture || givenForRun.has(layer.source));
    return set.map((entry): ConfigurationEntry => {
      const { source, path, approvedAt } = entry.layer;
      return {
        setting,
        source,
        ...(path === undefined ? {} : { path }),
        ...entry.found,
        effective: entry === winner,
        ...(approvedAt === undefined || setting !== 'hooks.worktree.created' ? {} : { approvedAt }),
      };
    });
  });
}

/** The entry of `setting` that counts, or undefined when no layer that counts sets it. @internal */
export function effectiveEntry(
  entries: readonly ConfigurationEntry[],
  setting: ConfigurationEntry['setting'],
): ConfigurationEntry | undefined {
  return entries.find((entry) => entry.setting === setting && entry.effective);
}

/** The command of a hook's entry, or null when there is none to run. @internal */
export function hookCommand(entry: ConfigurationEntry | undefined): Command | null {
  const value = entry?.value ?? null;
  // Only `worktrees.files` has these two.
  return value === 'auto' || value === 'off' ? null : value;
}

/** How ignored files are copied when no layer that counts says so. @internal */
export function defaultFiles(fixture: boolean): WorktreeFiles {
  return fixture ? 'off' : 'auto';
}

/**
 * The layer that the saved `entries` of `source` describe. `workflow tick` takes the workflow's own
 * values this way, because it does not load the workflow. @internal
 */
export function savedLayer(
  entries: readonly ConfigurationEntry[],
  source: ConfigurationSource,
): ConfigurationLayer {
  const saved = (setting: ConfigurationEntry['setting']): ConfigurationEntry | undefined =>
    entries.find((entry) => entry.source === source && entry.setting === setting);
  const files = saved('worktrees.files')?.value ?? undefined;
  const hook = saved('hooks.worktree.created');
  const command = hookCommand(hook);
  return {
    source,
    worktrees: { files },
    ...(hook === undefined
      ? {}
      : {
          hooks: {
            'worktree.created':
              command === null
                ? null
                : {
                    command,
                    ...(hook.timeoutMs === undefined ? {} : { timeoutMs: hook.timeoutMs }),
                  },
          },
        }),
  };
}

/** The project file's command for new checkouts, and what became of it. @internal */
export interface ProjectCommand {
  /** Its entry, effective or not. */
  readonly entry: ConfigurationEntry;
  /** Its text. */
  readonly text: string;
  /** The project file. */
  readonly path: string;
  /** The entry that counts; undefined when none does. */
  readonly used: ConfigurationEntry | undefined;
  /** Whether a later layer gives exactly the same shell command. */
  readonly sameText: boolean;
}

/** What `entries` say about the project file's command, or undefined when it has none. @internal */
export function projectCommand(entries: readonly ConfigurationEntry[]): ProjectCommand | undefined {
  const setting = 'hooks.worktree.created';
  const entry = entries.find((found) => found.source === 'project' && found.setting === setting);
  const command = hookCommand(entry);
  if (entry?.path === undefined || command === null || !('shell' in command)) return undefined;
  const used = effectiveEntry(entries, setting);
  const other = used === entry ? null : hookCommand(used);
  return {
    entry,
    text: command.shell,
    path: entry.path,
    used,
    sameText: other !== null && 'shell' in other && other.shell === command.shell,
  };
}

/** The project file's command when it counts and `entries` have no approval of it. @internal */
export function unapprovedCommand(
  entries: readonly ConfigurationEntry[],
): ProjectCommand | undefined {
  const project = projectCommand(entries);
  return project !== undefined &&
    project.used === project.entry &&
    project.entry.approvedAt === undefined
    ? project
    : undefined;
}

/** JSON text with everything outside printable ASCII escaped. @internal */
export function asciiJson(value: unknown): string {
  return JSON.stringify(value).replace(/[^\x20-\x7e]/gu, (character) =>
    character
      .split('')
      .map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`)
      .join(''),
  );
}

/**
 * Text that came from a file or a flag, safe to print: as it is when it holds only printable ASCII,
 * and otherwise as a JSON string with everything else escaped. @internal
 */
export function printable(text: string): string {
  return /^[\x20-\x7e]*$/u.test(text) ? text : asciiJson(text);
}

/** A command as messages show it: its shell text, or its argument list as JSON. @internal */
export function commandText(command: Command): string {
  return 'shell' in command ? printable(command.shell) : asciiJson(command);
}

/** Where an entry comes from, as messages name it. @internal */
export function sourceText(entry: Pick<ConfigurationEntry, 'setting' | 'source' | 'path'>): string {
  switch (entry.source) {
    case 'project':
      return printable(entry.path ?? 'project file');
    case 'workflow':
      return 'workflow file';
    case 'options':
      return 'RunOptions';
    case 'flag':
      return entry.setting === 'worktrees.files' ? '--worktree-files' : '--hook';
  }
}
