import type { AgentOptions, Effort, JsonValue } from '../../workflow/runtime/model.js';

/** Antigravity CLI permission modes accepted by quiet-choir. */
export type AgyMode = 'default' | 'accept-edits' | 'auto' | 'plan';

/**
 * Antigravity CLI `toolPermission` baselines accepted by quiet-choir; `'always-proceed'` is a
 * bypass policy and is rejected.
 */
export type AgyToolPermission = 'strict' | 'request-review' | 'proceed-in-sandbox';

/**
 * Ephemeral Antigravity CLI permission rules passed through `--settings` (`deny > ask > allow`).
 * Rule syntax uses action patterns such as `read_file(*)`, `write_file(*)`, `command(git status)`,
 * `command(regex:^npm test$)`, `read_url(*)`, `execute_url(*)`, `download_url(*)` and `mcp(*)`.
 */
export interface AgyPermissions {
  /** Rules auto-approved without prompting. */
  readonly allow?: readonly string[];
  /** Rules requiring approval (soft-denied in headless mode). */
  readonly ask?: readonly string[];
  /** Rules unconditionally denied; deny overrides ask and allow. */
  readonly deny?: readonly string[];
}

/**
 * Antigravity CLI (`agy`) controls. CliHarness pins `--mode` explicitly (overriding `agy`'s
 * headless `auto` default) and denies all file, command, URL and MCP actions in the text baseline.
 */
export interface AgyOptions extends AgentOptions {
  /** Native effort level, mapped to `--effort`. */
  readonly effort?: Effort | undefined;
  /** Warn about denied actions, or fail the call; overrides the selected role's policy. */
  readonly onPermissionDenied?: 'warn' | 'fail';
  /** Permission mode, mapped to `--mode=<value>`; text baseline defaults to `'default'`. */
  readonly mode?: AgyMode;
  /**
   * Ephemeral `toolPermission` setting written into `--settings`; text baseline defaults to
   * `'strict'`. `'always-proceed'` is unsupported.
   */
  readonly toolPermission?: AgyToolPermission;
  /** Enable OS-level terminal command sandboxing (`--sandbox`). */
  readonly sandbox?: boolean;
  /**
   * Ephemeral permission rules written into `--settings` (`deny > ask > allow`). The text baseline
   * denies all seven action families (`read_file(*)`, `write_file(*)`, `command(*)`, `read_url(*)`,
   * `execute_url(*)`, `download_url(*)`, `mcp(*)`).
   */
  readonly permissions?: AgyPermissions;
  /** Select a native agent definition via `--agent`. */
  readonly agent?: string;
  /**
   * Extra native `settings.json` keys merged into the ephemeral `--settings` file; typed model,
   * effort, mode, sandbox, agent, permission and environment controls cannot be duplicated here.
   */
  readonly settings?: Readonly<Record<string, JsonValue>>;
}
