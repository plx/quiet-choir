import { z } from 'zod';
import type { JsonValue } from './model.js';
import { agentEnvironmentSchema } from './agent-environment.js';
import { agentIsolationSchema, agentWorktreeSchema } from './agent-isolation.js';

/** Effort levels accepted by every built-in harness. */
export const effortValues = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
/** Codex reasoning-effort levels: the shared levels plus Codex's `none` and `minimal`. */
export const codexEffortValues: readonly [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] = ['none', 'minimal', ...effortValues] as const;
/** Claude permission modes quiet-choir accepts; interactive and bypass modes are excluded. */
export const permissionModeValues = ['dontAsk', 'acceptEdits', 'plan'] as const;
const strings = z.array(z.string().min(1));
const data = z.record(z.string(), z.json());
/** Shared optional controls, reused by call and profile validators. @internal */
export const commonControlFields = {
  isolation: agentIsolationSchema.optional(),
  worktree: agentWorktreeSchema.optional(),
  effort: z.enum(effortValues).optional(),
  addDirs: strings.optional(),
  extraArgs: strings.optional(),
  env: agentEnvironmentSchema.optional(),
};
/** Claude-only semantic fields. @internal */
export const claudeControlFields = {
  onPermissionDenied: z.enum(['warn', 'fail']).optional(),
  plugins: strings.optional(),
  disallowedTools: strings.optional(),
  permissionMode: z.enum(permissionModeValues).optional(),
  systemPrompt: z.string().optional(),
  appendSystemPrompt: z.string().optional(),
  agent: z.string().min(1).optional(),
  agents: z
    .record(
      z.string().min(1),
      z.object({ description: z.string(), prompt: z.string() }).catchall(z.json()),
    )
    .optional(),
  mcpServers: data.optional(),
  strictMcpConfig: z.boolean().optional(),
  settings: data.optional(),
  fallbackModel: z.union([z.string().min(1), strings.min(1)]).optional(),
};
/**
 * One name in a Claude `tools` list, for raw calls, `defaults` and roster entries alike. Claude Code
 * drops a rule such as `Read(src/**)` from its `--tools` without an error, so the call would run
 * without the tool (#888). @internal
 */
export const exposedToolSchema = z.string().superRefine((tool, context) => {
  const open = tool.indexOf('(');
  if (open === -1) return;
  const name = tool.slice(0, open);
  context.addIssue({
    code: 'custom',
    continue: false,
    message: `takes whole tool names, not rules; write tools: ['${name}'], allowedTools: ['${tool}']`,
  });
});
/** Codex-only semantic fields. @internal */
export const codexControlFields = {
  // Spread after commonControlFields, so Codex's wider effort replaces the shared enum.
  effort: z.enum(codexEffortValues).optional(),
  networkAccess: z.boolean().optional(),
  webSearch: z.enum(['disabled', 'cached', 'live']).optional(),
  harnessProfile: z
    .string()
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/u)
    .optional(),
  config: data.optional(),
  images: strings.optional(),
  instructions: z.enum(['native', 'none']).optional(),
};

const commonOwners: Record<string, string> = {
  model: 'model',
  effort: 'effort',
  'add-dir': 'addDirs',
};
const owners: Record<'claude' | 'codex', Record<string, string>> = {
  claude: {
    ...commonOwners,
    tools: 'tools',
    allowedTools: 'allowedTools',
    disallowedTools: 'disallowedTools',
    'permission-mode': 'permissionMode',
    'system-prompt': 'systemPrompt',
    'system-prompt-file': 'systemPrompt',
    'append-system-prompt': 'appendSystemPrompt',
    'append-system-prompt-file': 'appendSystemPrompt',
    agent: 'agent',
    agents: 'agents',
    'mcp-config': 'mcpServers',
    'strict-mcp-config': 'strictMcpConfig',
    restricted: 'isolation',
    bare: 'isolation',
    'safe-mode': 'isolation',
    'setting-sources': 'isolation',
    'plugin-dir': 'plugins',
    settings: 'settings',
    'fallback-model': 'fallbackModel',
    'max-turns': 'maxTurns',
    'max-budget-usd': 'maxBudgetUsd',
    print: 'adapter output',
    'output-format': 'adapter output',
    'input-format': 'adapter input',
    'json-schema': 'schema',
    'no-session-persistence': 'adapter session',
    verbose: 'adapter output',
    'session-id': 'adapter session',
    resume: 'adapter session',
    continue: 'adapter session',
    'fork-session': 'adapter session',
    worktree: 'adapter cwd',
    'dangerously-skip-permissions': 'permissionMode (bypass is unsupported)',
    'allow-dangerously-skip-permissions': 'permissionMode (bypass is unsupported)',
    help: 'adapter execution',
    version: 'adapter execution',
    background: 'adapter session',
    bg: 'adapter session',
    cloud: 'adapter session',
    'remote-control': 'adapter session',
    'from-pr': 'adapter session',
    teleport: 'adapter session',
    'permission-prompts': 'adapter permissions',
    'permission-prompt-tool': 'adapter permissions',
  },
  codex: {
    ...commonOwners,
    profile: 'harnessProfile',
    'ignore-user-config': 'isolation',
    'ignore-rules': 'isolation',
    config: 'config',
    image: 'images',
    sandbox: 'sandbox',
    search: 'webSearch',
    'skip-git-repo-check': 'skipGitRepoCheck',
    json: 'adapter output',
    'output-schema': 'schema',
    ephemeral: 'adapter session',
    color: 'adapter output',
    cd: 'cwd',
    worktree: 'adapter cwd',
    'output-last-message': 'adapter output',
    'approve-for-me': 'sandbox/approval policy',
    'dangerously-bypass-approvals-and-sandbox': 'sandbox (bypass is unsupported)',
    'dangerously-bypass-hook-trust': 'hook trust (bypass is unsupported)',
    'ask-for-approval': 'adapter approval policy',
    'full-auto': 'adapter approval policy',
    help: 'adapter execution',
    version: 'adapter execution',
  },
};
const aliases: Record<'claude' | 'codex', Record<string, string>> = {
  claude: { p: 'print', r: 'resume', c: 'continue', w: 'worktree', h: 'help', v: 'version' },
  codex: {
    c: 'config',
    p: 'profile',
    i: 'image',
    s: 'sandbox',
    C: 'cd',
    m: 'model',
    o: 'output-last-message',
    a: 'ask-for-approval',
    h: 'help',
    V: 'version',
  },
};
const normalize = (value: string): string => value.replace(/[-_]/gu, '').toLowerCase();
/** Reject protocol/typed-flag shadowing, including aliases, equals forms, and short clusters. @internal */
export function validateExtraArgs(harness: 'claude' | 'codex', args: readonly string[]): void {
  for (const arg of args) {
    const flag = arg.split('=')[0] ?? '';
    let owner: string | undefined;
    if (flag.startsWith('--')) {
      owner = Object.entries(owners[harness]).find(
        ([name]) => normalize(name) === normalize(flag.slice(2)),
      )?.[1];
      if (normalize(flag).includes('dangerously'))
        owner = 'permission controls (bypass is unsupported)';
    } else if (flag.startsWith('-')) {
      for (const char of flag.slice(1)) {
        const name = aliases[harness][char];
        if (name !== undefined) {
          owner = owners[harness][name];
          break;
        }
      }
    }
    if (owner)
      throw new Error(
        `extraArgs ${JSON.stringify(arg)} is owned by ${owner}; use its typed option.`,
      );
    // Requiring attached values makes positional prompts/subcommands and variadic consumption impossible.
    if (!/^--[a-zA-Z][a-zA-Z0-9-]*(?:=[^\0]*)?$/u.test(arg))
      throw new Error(
        `Invalid extraArgs ${JSON.stringify(arg)}: use --flag or --flag=value; positional arguments, subcommands and short flags are unsupported.`,
      );
  }
}

const reservedConfig: Record<string, string> = {
  approval_policy: 'adapter approval policy',
  sandbox_mode: 'sandbox',
  model: 'model',
  model_reasoning_effort: 'effort',
  'sandbox_workspace_write.network_access': 'networkAccess',
  'sandbox_workspace_write.writable_roots': 'addDirs',
  web_search: 'webSearch',
  profile: 'harnessProfile',
  profiles: 'harnessProfile',
};
/**
 * Render a JSON value as an inline TOML literal, for `-c key=value` style CLI overrides. Throws for
 * null, which has no TOML representation.
 */
export function tomlLiteral(value: JsonValue): string {
  if (value === null) throw new Error('Codex config cannot contain null.');
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return `[${value.map(tomlLiteral).join(', ')}]`;
  return `{ ${Object.entries(value)
    .map(([key, child]) => `${JSON.stringify(key)} = ${tomlLiteral(child)}`)
    .join(', ')} }`;
}
/** Config keys a Codex `instructions: 'none'` call sets itself. @internal */
export const instructionConfig: Readonly<Record<string, string>> = {
  project_doc_max_bytes: "instructions 'none'",
  'skills.include_instructions': "instructions 'none'",
};
/** Restrict config aliases of owned settings, including parent tables and nested keys. @internal */
export function validateConfig(
  config: Readonly<Record<string, JsonValue>>,
  owned: Readonly<Record<string, string>> = {},
): void {
  const reserved = { ...reservedConfig, ...owned };
  for (const [key, value] of Object.entries(config)) {
    if (!/^[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*$/u.test(key))
      throw new Error(`Invalid Codex config key: ${key}. Use unquoted dotted keys.`);
    const match = Object.entries(reserved).find(
      ([reserved]) =>
        key === reserved || key.startsWith(`${reserved}.`) || reserved.startsWith(`${key}.`),
    );
    if (match)
      throw new Error(`Codex config ${key} is owned by ${match[1]}; use its typed option.`);
    tomlLiteral(value);
  }
}

/** Reject alternate settings routes to typed controls and bypass permission modes. @internal */
export function validateClaudeSettings(settings: Readonly<Record<string, JsonValue>>): void {
  for (const key of [
    'model',
    'effortLevel',
    'modelSettings',
    'agent',
    'agents',
    'mcpServers',
    'permissions',
    'env',
  ])
    if (Object.hasOwn(settings, key))
      throw new Error(`Claude settings ${key} is owned by typed agent/permission/model options.`);
}
/** Validate nested subagent data while leaving native, non-bypass subagent controls available. @internal */
export function rejectBypass(value: JsonValue): void {
  if (typeof value === 'string' && ['bypassPermissions', 'danger-full-access'].includes(value))
    throw new Error('Bypass permission modes are unsupported.');
  if (Array.isArray(value)) value.forEach(rejectBypass);
  else if (value !== null && typeof value === 'object')
    for (const [key, child] of Object.entries(value)) {
      if (normalize(key).includes('dangerously'))
        throw new Error('Bypass permission controls are unsupported.');
      rejectBypass(child);
    }
}
