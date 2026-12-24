import type { AgentOptions, Effort, JsonValue, Prompt } from '../../workflow/runtime/model.js';

/** Claude-specific controls. CliHarness denies unapproved tools by default. */
export interface ClaudeOptions extends AgentOptions {
  /** Native effort level, mapped to --effort. */
  readonly effort?: Effort | undefined;
  /** Warn about denied tools, or fail the call; overrides the selected role's policy. */
  readonly onPermissionDenied?: 'warn' | 'fail';
  /** Explicit plugin directories; native code is trusted and paths enter semantic identity. */
  readonly plugins?: readonly string[];
  /** Explicit deny rules such as Bash(git push:*). */
  readonly disallowedTools?: readonly string[];
  /** Permission mode; bypass and interactive modes remain unsupported. */
  readonly permissionMode?: 'dontAsk' | 'acceptEdits' | 'plan';
  /**
   * Replace the system prompt via a private temporary file. A `Prompt` is replaced by its text
   * before step identity, as for `prompt`.
   */
  readonly systemPrompt?: string | Prompt;
  /**
   * Append stable role instructions via a private temporary file. A `Prompt` is replaced by its
   * text before step identity, as for `prompt`.
   */
  readonly appendSystemPrompt?: string | Prompt;
  /** Select a native agent definition. */
  readonly agent?: string;
  /** Native subagent definitions, passed through a private JSON file. */
  readonly agents?: Readonly<
    Record<
      string,
      {
        /** When the native agent should be used. */
        readonly description: string;
        /** Agent role instructions. */
        readonly prompt: string;
        /** Additional native subagent fields; bypass modes are rejected. */
        readonly [key: string]: JsonValue;
      }
    >
  >;
  /** Explicit MCP servers, written to a private configuration file. */
  readonly mcpServers?: Readonly<Record<string, JsonValue>>;
  /** Ignore other MCP configuration sources. */
  readonly strictMcpConfig?: boolean;
  /** Extra native settings; typed model/agent/permission controls cannot be duplicated here. */
  readonly settings?: Readonly<Record<string, JsonValue>>;
  /** Fallback model or ordered models; semantic identity, not a policy override. */
  readonly fallbackModel?: string | readonly string[];
  /**
   * Whole names of the built-in tools to expose; a rule such as `Read(src/**)` is refused here and
   * belongs in `allowedTools`. Declare it on a roster entry under strictProfiles. Default: none.
   */
  readonly tools?: readonly string[];
  /**
   * Narrower tool permissions: exposed tools, or rules on them such as `Read(src/**)`; omission
   * pre-approves the exposed tools.
   */
  readonly allowedTools?: readonly string[];
  /** Maximum agent turns; implicit text role: 10. */
  readonly maxTurns?: number;
  /** Per-call USD limit enforced by Claude; implicit text role: 0.50. */
  readonly maxBudgetUsd?: number;
}
