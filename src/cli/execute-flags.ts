import { Flags, type Interfaces } from '@oclif/core';
import { resolve } from 'node:path';
import { runBudgetFlags } from './run-budget.js';
import { checkFilesFlag, checkHookEvent } from '../workflow/runtime/hooks-model.js';
import { checkWorktreeRoot } from '../workflow/runtime/worktree-policy.js';

/** The `--events FILE|-` flag shared by execute, start, resume, tick and answer. @internal */
export function eventsFlag(
  options: { readonly dependsOn?: string[] } = {},
): Interfaces.OptionFlag<string | undefined> {
  return Flags.string({
    description:
      'Append one compact JSON line per step, phase, log, wait and run event to FILE (owner-only), or - for stdout; not saved across resumes',
    helpValue: 'FILE|-',
    ...(options.dependsOn === undefined ? {} : { dependsOn: options.dependsOn }),
  });
}

/**
 * The `--workflow <name>` flag of execute (and so start) and validate: the declared workflow of a
 * `*.quiet-choir` package to run instead of its entry (ADR 0065 section 2). @internal
 */
export const workflowFlag: Interfaces.OptionFlag<string | undefined> = Flags.string({
  description: 'Workflow to run from a .quiet-choir package; defaults to its entry',
});

/** The parsed values of {@link worktreeFlags}. @internal */
export interface WorktreeFlagValues {
  readonly 'worktree-keep': 'all' | 'failed' | 'none' | undefined;
  readonly 'worktree-root': string | undefined;
  readonly 'worktree-files': string | undefined;
  readonly hook: string[] | undefined;
  readonly 'skip-config': 'project' | 'none' | undefined;
}

/** The sticky worktree flags shared by execute (and so start) and resume. @internal */
export const worktreeFlags: Interfaces.FlagInput<WorktreeFlagValues> = {
  'worktree-keep': Flags.option({ options: ['all', 'failed', 'none'] as const })({
    description:
      'Worktree cache retention: all, failed (default) or none; overrides the definition, saved, and reused by a resume without it',
  }),
  'worktree-root': Flags.string({
    description:
      'Worktree cache container outside the checkout, resolved against cwd; overrides the definition, saved, and reused by a resume without it',
  }),
  'worktree-files': Flags.string({
    helpValue: 'auto|off|CMD',
    description:
      'How ignored files get into new checkouts: auto (default: waft, if the repository has a .worktreeinclude), off, or a sh -c command run in each; saved, and reused by a resume without it',
  }),
  hook: Flags.string({
    helpValue: 'EVENT=CMD',
    description:
      "sh -c command for an event; the only one is worktree.created, once in each new checkout, e.g. 'worktree.created=npm ci'. An empty command runs nothing. Saved, so no secrets, and reused by a resume without it",
    multiple: true,
    // Otherwise the workflow file after it would be read as a second value.
    multipleNonGreedy: true,
  }),
  'skip-config': Flags.option({ options: ['project', 'none'] as const })({
    description:
      "Leave out a configuration layer: project is the repository's quiet-choir.json, which is then not opened; none reads every layer again. This also drops the project's files: off, so ignored files are copied again; to go on without only its command, use --hook worktree.created=. Saved, and reused by a resume without it",
  }),
};

/**
 * The `--kill-grace-ms` value as milliseconds: digits only, 1 to 2147483647, default 3000. Throws a
 * plain error for the caller to report as `usage.flag`. @internal
 */
export function parseKillGraceMs(value: string | undefined): number {
  const milliseconds = value === undefined ? 3000 : Number(value);
  if (
    !/^[1-9][0-9]*$/u.test(value ?? '3000') ||
    !Number.isSafeInteger(milliseconds) ||
    milliseconds > 2_147_483_647
  )
    throw new Error('--kill-grace-ms must be an integer from 1 to 2147483647.');
  return milliseconds;
}

/** The commands of repeated `--hook EVENT=COMMAND` flags; an empty command is null. */
function hookFlags(values: readonly string[]): { 'worktree.created'?: string | null } {
  const hooks: { 'worktree.created'?: string | null } = {};
  for (const value of values) {
    const at = value.indexOf('=');
    if (at === -1)
      throw new Error('--hook must be EVENT=COMMAND, such as worktree.created=npm ci.');
    const event = value.slice(0, at);
    const command = value.slice(at + 1);
    checkHookEvent(event, '--hook');
    if (Object.hasOwn(hooks, event)) throw new Error(`--hook ${event} was given twice.`);
    if (command !== '' && !command.trim())
      throw new Error(`--hook ${event}= has a blank command; leave it empty to run nothing.`);
    hooks[event] = command === '' ? null : command;
  }
  return hooks;
}

/**
 * The plan fragment for the worktree flags: the root validated like `RunOptions.worktrees.root` and
 * resolved against `cwd`, the commands as they were given, and the skipped layers as a list, which
 * is empty for `none`. Throws a plain error for the caller to report as `usage.flag`. @internal
 */
export function worktreePlan(
  flags: WorktreeFlagValues,
  cwd: string,
): {
  readonly worktrees?: {
    readonly keep?: 'all' | 'failed' | 'none';
    readonly root?: string;
    readonly files?: string;
  };
  readonly hooks?: { readonly 'worktree.created'?: string | null };
  readonly skipConfig?: readonly 'project'[];
} {
  const { 'worktree-keep': keep, 'worktree-root': root, 'worktree-files': files, hook } = flags;
  const skip = flags['skip-config'];
  if (root !== undefined) checkWorktreeRoot(root, '--worktree-root');
  if (files !== undefined) checkFilesFlag(files);
  return {
    ...(keep === undefined && root === undefined && files === undefined
      ? {}
      : {
          worktrees: {
            ...(keep === undefined ? {} : { keep }),
            ...(root === undefined ? {} : { root: resolve(cwd, root) }),
            ...(files === undefined ? {} : { files }),
          },
        }),
    ...(hook === undefined ? {} : { hooks: hookFlags(hook) }),
    ...(skip === undefined ? {} : { skipConfig: skip === 'project' ? ['project'] : [] }),
  };
}

/** Parsed flags of `workflow execute`, shared with `workflow start`. @internal */
export interface WorkflowExecuteFlags extends WorktreeFlagValues {
  readonly workflow: string | undefined;
  readonly 'max-child-depth': number | undefined;
  readonly 'registry-dir': string[] | undefined;
  readonly 'max-run-cost-usd': string | undefined;
  readonly 'max-run-agent-attempts': string | undefined;
  readonly 'max-window-utilization': string | undefined;
  readonly 'max-step-agent-attempts': string | undefined;
  readonly progress: boolean | undefined;
  readonly transcripts: 'on' | 'on-failure' | 'off' | undefined;
  readonly 'max-retained-bytes': string | undefined;
  readonly 'max-stream-bytes': string | undefined;
  readonly 'max-transcript-bytes': string | undefined;
  readonly 'notify-command': string | undefined;
  readonly events: string | undefined;
  readonly 'wait-mode': 'suspend' | 'block' | undefined;
  readonly harness: string[] | undefined;
  readonly 'harness-config': string | undefined;
  readonly 'dry-run': boolean | undefined;
  readonly 'stub-steps': string[] | undefined;
  readonly 'allow-harness-change': boolean | undefined;
  readonly 'allow-harness-config-change': boolean | undefined;
  readonly 'kill-orphans': boolean | undefined;
  readonly 'kill-grace-ms': string | undefined;
  readonly 'max-agents': string | undefined;
  readonly 'harness-limit': string[] | undefined;
  profile: string[] | undefined;
  grant: string[] | undefined;
  readonly 'require-grants': boolean | undefined;
  readonly input: string | undefined;
  readonly 'run-id': string | undefined;
  readonly resume: boolean | undefined;
  readonly 'state-dir': string | undefined;
  readonly json: boolean | undefined;
  readonly full: boolean | undefined;
  readonly policy: string[] | undefined;
  readonly 'policy-reset': boolean | undefined;
  readonly 'allow-model-override': boolean | undefined;
  readonly 'fork-from': string | undefined;
  readonly 'fork-state-dir': string | undefined;
  readonly reuse: 'prefix' | 'matching' | undefined;
  readonly invalidate: string[] | undefined;
  readonly 'accept-code-change': boolean | undefined;
  readonly 'strict-replay': boolean | undefined;
}

/**
 * The flag table of `workflow execute`. `workflow start` reuses it (without the flags that do not
 * create a new persisted run), and its child-argv builder reads it to tell value-taking flags from
 * booleans, so a new execute flag reaches both commands. @internal
 */
export const executeFlags: Interfaces.FlagInput<WorkflowExecuteFlags> = {
  workflow: workflowFlag,
  'max-child-depth': Flags.integer({
    min: 0,
    max: Number.MAX_SAFE_INTEGER,
    description: 'Sticky inline child depth limit; default 8, root depth 0',
  }),
  'registry-dir': Flags.string({
    multiple: true,
    description:
      'Trusted directory to search; when given, the workflow argument is always resolved as a registered name, not a file path',
  }),
  ...runBudgetFlags,
  progress: Flags.boolean({ description: 'Print bounded live agent activity to stderr' }),
  transcripts: Flags.option({ options: ['on', 'on-failure', 'off'] as const })({
    description: 'Agent transcript retention; default on, saved across resumes',
  }),
  'max-retained-bytes': Flags.string({
    description: 'Agent parser state and single-line cap; default 8 MiB, saved across resumes',
  }),
  'max-stream-bytes': Flags.string({
    description: 'Agent raw stdout/stderr safety cap; default 1 GiB, saved across resumes',
  }),
  'max-transcript-bytes': Flags.string({
    description:
      'Agent transcript file cap; default 64 MiB, minimum 128 bytes, saved across resumes',
  }),
  'notify-command': Flags.string({
    description: 'Best-effort sh -c hook receiving event JSON on stdin',
    env: 'QUIET_CHOIR_NOTIFY_COMMAND',
  }),
  events: eventsFlag(),

  'wait-mode': Flags.option({ options: ['suspend', 'block'] as const })({
    description:
      'Suspend long waits (default) or keep waiting in this process; saved, and reused by a resume without it',
  }),
  ...worktreeFlags,
  harness: Flags.string({
    description:
      "cli (default), fixture:<file>, or name=fixture:<file>; repeatable. Saved; --resume without it reuses the run's selection",
    multiple: true,
  }),
  'harness-config': Flags.string({
    env: 'QUIET_CHOIR_HARNESS_CONFIG',
    description:
      'Adapter configuration JSON or @file (harnesses.<name> for packages, decisions.<name> for decision providers); paths resolve against cwd',
  }),
  'dry-run': Flags.boolean({
    description:
      'Rehearse with synthesized/fixture agent outputs and temporary checkpoints; local callbacks run for real',
  }),
  'stub-steps': Flags.string({
    description:
      'Synthesize selected local steps, file effects and poll waits by ID glob; repeatable',
    multiple: true,
    dependsOn: ['dry-run'],
  }),
  'allow-harness-change': Flags.boolean({
    description: 'Accept replaying outputs from a different recorded harness kind',
  }),
  'allow-harness-config-change': Flags.boolean({
    description: 'Accept a --harness-config different from the one the run last executed with',
  }),
  'kill-orphans': Flags.boolean({
    description: 'Before resume, stop identity-confirmed processes left by a dead owner',
    dependsOn: ['resume'],
  }),
  'kill-grace-ms': Flags.string({
    description:
      'SIGTERM grace before SIGKILL for calls and orphan recovery, in milliseconds (default 3000)',
  }),
  'max-agents': Flags.string({
    description: 'Max concurrent live agents across the run; default min(8, max(1, CPUs - 2))',
  }),
  'harness-limit': Flags.string({
    aliases: ['provider-limit'],
    description: 'Additional harness ceiling, e.g. codex=1; repeatable, later rules win',
    multiple: true,
  }),
  'fork-from': Flags.string({
    description: 'Source run for a new run with completed-effect reuse',
    exclusive: ['resume', 'accept-code-change'],
  }),
  'fork-state-dir': Flags.directory({
    description: 'Source checkpoint directory; defaults to --state-dir',
    dependsOn: ['fork-from'],
  }),
  reuse: Flags.option({ options: ['prefix', 'matching'] as const })({
    description: 'Fork reuse mode; default prefix',
    dependsOn: ['fork-from'],
  }),
  invalidate: Flags.string({
    description: 'Fork step-ID glob forced live; repeat for more globs',
    multiple: true,
    dependsOn: ['fork-from'],
  }),
  'accept-code-change': Flags.boolean({
    description:
      'Accept and record source/schema changes; keep step checks. Refuses without changes when a completed step changed; preview with --dry-run',
    dependsOn: ['resume'],
  }),
  'strict-replay': Flags.boolean({
    description:
      'Fail before live work after a replay divergence (skipped earlier completed steps or a healed failure)',
  }),
  input: Flags.string({
    description:
      'JSON input, @file, or - for stdin; defaults to {} for new runs, saved input on resume',
  }),
  'run-id': Flags.string({ description: 'Run identifier; generated for new runs' }),
  resume: Flags.boolean({
    description: 'Replay an existing run using its completed checkpoints',
    default: false,
  }),
  'state-dir': Flags.directory({
    description:
      'Runs container; defaults to environment, legacy run discovery, then project XDG state',
  }),
  json: Flags.boolean({
    description: 'Print the run result or structured error as JSON; --full for the whole record',
    default: false,
  }),
  full: Flags.boolean({
    description: 'With --json, print the full run record instead of the compact result',
  }),
  profile: Flags.string({
    description:
      'Limit override for a roster entry, or * for every role, e.g. Reviewer.maxTurns=60 or *.idleTimeoutMs=120000; repeatable and sticky on resume',
    multiple: true,
  }),
  grant: Flags.string({
    description:
      'Authorize an elevated roster entry, the write, network or exec class, or all; saved across resumes and checked under --require-grants',
    multiple: true,
  }),
  'require-grants': Flags.boolean({
    description:
      'Require --grant for roles that can write, contact any host or run commands, and enforce child delegation ceilings; saved across resumes',
  }),
  policy: Flags.string({
    description: 'JSON policy override; repeat for ordered rules, saved across resumes',
    multiple: true,
  }),
  'policy-reset': Flags.boolean({
    description: 'Clear saved policy overrides before applying new rules',
  }),
  'allow-model-override': Flags.boolean({
    description: 'Authorize model/effort overrides for unfinished calls',
  }),
};
