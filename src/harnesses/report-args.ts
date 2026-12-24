import { createHash } from 'node:crypto';
import {
  ConfigurationError,
  reportServer,
  reportServerName,
  reportToolNames,
  tomlLiteral,
} from '../harness-kit.js';
import type { ClaudeOptions, CodexOptions, JsonValue, PromptText } from '../harness-kit.js';

/*
 * How each program is told about the report tool. Everything here was checked against the real
 * programs by `npm run test:contract:report`, in particular the parts that look odd: which mark lets
 * a tool run without a person, how the tool stays visible, and how Codex trusts a hook.
 */

/** Claude Code's names of the two tools. @internal */
export const claudeReportTools: readonly string[] = reportToolNames.map(
  (tool) => `mcp__${reportServerName}__${tool}`,
);
const nativeAdvice = "or use answerBy: 'native'";

/** Hooks on the server itself: the reminder before a turn ends, and the end after a report. */
const hook = (tool: 'may_stop' | 'after_report'): JsonValue => ({
  type: 'mcp_tool',
  server: reportServerName,
  tool,
  timeout: 60,
});

const object = (value: JsonValue | undefined): Readonly<Record<string, JsonValue>> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {};
const list = (value: JsonValue | undefined): readonly JsonValue[] =>
  value === undefined ? [] : Array.isArray(value) ? value : [value];

/** Whether a deny rule such as `mcp__*` takes the report tools away. */
function forbids(rule: JsonValue): boolean {
  if (typeof rule !== 'string') return false;
  const name = rule.replace(/\(.*$/su, '').trim();
  const pattern = new RegExp(
    `^${name.replace(/[.+?^${}()|[\]\\]/gu, '\\$&').replaceAll('*', '.*')}$`,
    'u',
  );
  return [`mcp__${reportServerName}`, ...claudeReportTools].some((tool) => pattern.test(tool));
}

/**
 * The options of a Claude Code call that hands in its answer through the report tool of the attempt
 * that owns `directory`. The caller's own servers, hooks, rules and agents stay. @internal
 */
export function claudeReportOptions(
  options: PromptText<ClaudeOptions>,
  allowed: readonly string[],
  directory: string,
): PromptText<ClaudeOptions> {
  const agent = options.agent === undefined ? undefined : options.agents?.[options.agent];
  const rule = [...(options.disallowedTools ?? []), ...list(agent?.['disallowedTools'])].find(
    forbids,
  );
  if (rule !== undefined)
    throw new ConfigurationError(
      `The rule ${JSON.stringify(rule)} forbids the report tool; narrow the rule, ${nativeAdvice}.`,
    );
  const { name, command, args, env } = reportServer(directory);
  if (Object.hasOwn(options.mcpServers ?? {}, name))
    throw new ConfigurationError(
      `mcpServers.${name} is the name of the report server; rename yours, ${nativeAdvice}.`,
    );
  // An agent with a tool list of its own sees only what is in it.
  const agentTools: unknown = agent?.['tools'];
  const hooks = object(options.settings?.['hooks']);
  return {
    ...options,
    allowedTools: [...allowed, ...claudeReportTools],
    mcpServers: {
      ...options.mcpServers,
      // Without alwaysLoad the tool can hide behind a tool search.
      [name]: { command, args: [...args], env: { ...env }, alwaysLoad: true },
    },
    settings: {
      ...options.settings,
      hooks: {
        ...hooks,
        Stop: [...list(hooks['Stop']), { hooks: [hook('may_stop')] }],
        PostToolUse: [
          ...list(hooks['PostToolUse']),
          { matcher: claudeReportTools.join('|'), hooks: [hook('after_report')] },
        ],
      },
    },
    ...(options.agent !== undefined && agent && Array.isArray(agentTools)
      ? {
          agents: {
            ...options.agents,
            [options.agent]: {
              ...agent,
              tools: [...(agentTools as string[]), ...claudeReportTools],
            },
          },
        }
      : {}),
  };
}

/** JSON with sorted keys, as Codex hashes a hook. */
function sorted(value: JsonValue): JsonValue {
  if (Array.isArray(value)) return value.map(sorted);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, sorted(value[key] ?? null)]),
  );
}

/**
 * The `--config` arguments of a Codex call that hands in its answer through the report tool. They
 * come after the call's own `config`, whose other MCP servers stay. @internal
 */
export function codexReportArgs(
  options: PromptText<CodexOptions>,
  directory: string,
): readonly string[] {
  const { name, command, args, env } = reportServer(directory);
  const server = `mcp_servers.${name}`;
  for (const [key, value] of Object.entries(options.config ?? {})) {
    if (/^hooks(?:\.|$)/u.test(key))
      throw new ConfigurationError(
        `Codex config ${key} would replace the hook that reminds the agent to report; remove it, ${nativeAdvice}.`,
      );
    if (
      key === server ||
      key.startsWith(`${server}.`) ||
      (key === 'mcp_servers' && Object.hasOwn(object(value), name))
    )
      throw new ConfigurationError(
        `Codex config ${server} is the name of the report server; rename yours, ${nativeAdvice}.`,
      );
  }
  const stop = { hooks: [hook('may_stop')] };
  // Codex skips a hook that it does not trust, silently. It trusts one whose checksum it knows, and
  // the checksum covers the hook as Codex reads it, with the input that ours leaves out.
  const trusted = createHash('sha256')
    .update(
      JSON.stringify(
        sorted({ event_name: 'stop', hooks: [{ ...object(hook('may_stop')), input: {} }] }),
      ),
    )
    .digest('hex');
  const config: Readonly<Record<string, JsonValue>> = {
    [`${server}.command`]: command,
    [`${server}.args`]: [...args],
    [`${server}.env`]: { ...env },
    // Without the server Codex ends with an error instead of working on without the tool.
    [`${server}.required`]: true,
    [`${server}.startup_timeout_sec`]: 60,
    // Codex's own limit for a tool call must be longer than the server's wait for a verdict.
    [`${server}.tool_timeout_sec`]: 120,
    // Without this the tool can hide behind a tool search.
    [`${server}.omit_tools_from`]: ['deferred'],
    [`${server}.tool_input_schema_max_bytes`]: 200_000,
    ...Object.fromEntries(
      reportToolNames.map((tool) => [`${server}.tools.${tool}.approval_mode`, 'approve']),
    ),
    'hooks.Stop': [stop],
    'hooks.state': {
      '/<session-flags>/config.toml:stop:0:0': { trusted_hash: `sha256:${trusted}` },
    },
  };
  return Object.entries(config).flatMap(([key, value]) => [
    '--config',
    `${key}=${tomlLiteral(value)}`,
  ]);
}
