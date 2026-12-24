import type { Command } from './exec-model.js';

// The settings that prepare a new checkout (#773), and their one validator for a definition,
// `RunOptions` and the CLI's flags. Pure, and part of the authoring model's Node-free closure.

/**
 * How ignored files, such as `.env`, get into a new checkout:
 *
 * - `'auto'` (the default) copies them with [waft](https://github.com/plx/waft) if the repository's
 *   main worktree has a `.worktreeinclude`, and does nothing otherwise.
 * - `'off'` copies nothing. It is the default with a fixture harness.
 * - A {@link Command} runs in the new checkout instead of waft, in every repository.
 */
export type WorktreeFiles = 'auto' | 'off' | Command;

/**
 * What runs at one moment: a command for the shell, a {@link Command} with an optional time limit,
 * or `null` for nothing, which also replaces the hook of an earlier layer.
 */
export type WorkflowHook =
  | string
  | null
  | {
      /** An argument list, or `{ shell }`. */
      readonly command: Command;
      /** Time limit in milliseconds, default 20 minutes. */
      readonly timeoutMs?: number;
    };

/**
 * Commands that the runtime runs at fixed moments. They run with your rights and your environment,
 * outside any agent sandbox, and their text is saved with the run, so keep secrets out of it. No
 * hook is part of a step's identity or of the workflow fingerprint.
 */
export interface WorkflowHooks {
  /**
   * Runs once in each new checkout that the runtime makes, after the ignored files were copied and
   * before `worktrees.setup` and the agent or command. This is the place for `npm ci`. It may add
   * only files that Git ignores or does not track. When it fails, the step does not start and the run
   * fails with a configuration error, which is never retried or settled. A resume then runs it again
   * in a new checkout, so what it does outside the checkout must be safe to repeat.
   */
  readonly 'worktree.created'?: WorkflowHook | undefined;
}

/** The moments a hook can name. @internal */
export const hookEvents = ['worktree.created'] as const satisfies readonly (keyof WorkflowHooks)[];

/** The default time limit of a hook, the one merge-down uses for `npm ci`. @internal */
export const hookTimeoutMs = 20 * 60_000;

const usable = (value: unknown): value is string =>
  typeof value === 'string' && value.trim() !== '' && !value.includes('\0');

function isCommand(value: unknown): value is Command {
  if (Array.isArray(value))
    return (
      usable(value[0]) &&
      value.every((word: unknown) => typeof word === 'string' && !word.includes('\0'))
    );
  return (
    typeof value === 'object' &&
    value !== null &&
    Object.keys(value).every((key) => key === 'shell') &&
    usable((value as { shell?: unknown }).shell)
  );
}

/** Throw unless `value` is a {@link WorktreeFiles}; `label` names the field. @internal */
export function checkWorktreeFiles(value: unknown, label: string): asserts value is WorktreeFiles {
  if (value !== 'auto' && value !== 'off' && !isCommand(value))
    throw new Error(
      `${label} must be 'auto', 'off', an argument list or { shell: '...' }, without NUL.`,
    );
}

/** Throw for a blank `--worktree-files`; any other text is `auto`, `off` or a command. @internal */
export function checkFilesFlag(value: string): void {
  if (!usable(value)) throw new Error('--worktree-files must be auto, off or a command.');
}

function checkHook(value: unknown, label: string): asserts value is WorkflowHook {
  if (value === null || usable(value)) return;
  if (typeof value === 'object' && !Array.isArray(value)) {
    const { command, timeoutMs, ...rest } = value as Record<string, unknown>;
    const unknown = Object.keys(rest)[0];
    if (unknown !== undefined)
      throw new Error(`${label} has the unknown field ${JSON.stringify(unknown)}.`);
    if (!isCommand(command))
      throw new Error(
        `${label}.command must be an argument list or { shell: '...' }, without NUL.`,
      );
    if (
      timeoutMs !== undefined &&
      (!Number.isSafeInteger(timeoutMs) ||
        (timeoutMs as number) < 1 ||
        (timeoutMs as number) > 2_147_483_647)
    )
      throw new Error(`${label}.timeoutMs must be an integer from 1 to 2147483647.`);
    return;
  }
  throw new Error(
    `${label} must be a shell command, { command, timeoutMs? }, or null for no command.`,
  );
}

/** Throw unless `event` names a moment; `label` names where it was given. @internal */
export function checkHookEvent(
  event: string,
  label: string,
): asserts event is (typeof hookEvents)[number] {
  if (!(hookEvents as readonly string[]).includes(event))
    throw new Error(
      `${label} names the unknown event ${JSON.stringify(event)}; the events are: ${hookEvents.join(', ')}.`,
    );
}

/** Validate hooks and return them typed; `label` starts every message. @internal */
export function checkHooks(value: unknown, label = 'hooks'): WorkflowHooks {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new Error(`${label} must be an object with an event as its key.`);
  for (const [event, hook] of Object.entries(value)) {
    checkHookEvent(event, label);
    if (hook !== undefined) checkHook(hook, `${label}[${JSON.stringify(event)}]`);
  }
  return value;
}
