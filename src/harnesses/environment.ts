import { environmentEdits } from '../workflow/runtime/agent-environment.js';
import type {
  AgentEnvironment,
  HostEnvironmentSummary,
} from '../workflow/runtime/agent-environment-model.js';
import type { ClaudeOptions } from './builtins/claude-options.js';

/**
 * Additional exact host names to scrub on top of the built-in host-session patterns, or false to
 * retain host-session context entirely. An explicit `env.set` still applies after scrubbing.
 */
export type ScrubEnvironment = false | readonly string[];

/**
 * Names that only an agent session sets in the commands it starts. The scrub removes them, and
 * `configuration approve` refuses to ask where one is set. The other scrubbed names can be in a
 * person's own shell. @internal
 */
export const agentSessionNames: readonly string[] = [
  'CLAUDECODE',
  'CLAUDE_PID',
  'AI_AGENT',
  'CODEX_THREAD_ID',
  'CODEX_SESSION_ID',
  'CODEX_TURN_ID',
];

/** Host-session names: identifiers, sockets and markers of the agent session that launched us. */
const sessionNames = new Set([...agentSessionNames, 'CLAUDE_EFFORT', 'TRACEPARENT']);
const sessionPrefixes = ['CLAUDE_CODE_', 'CLAUDE_PLUGIN_', 'CODEX_INTERNAL_', 'CODEX_COMPANION_'];
/** `CLAUDE_CODE_*` names that select authentication or behavior rather than describe a session. */
const keptClaudeCode = /^CLAUDE_CODE_(?:USE_.*|OAUTH_TOKEN|EFFORT_LEVEL|SUBAGENT_MODEL)$/u;

/** Whether the built-in scrub removes a host name; authentication and behavior names stay. */
function hostSession(name: string): boolean {
  if (sessionNames.has(name)) return true;
  if (!sessionPrefixes.some((prefix) => name.startsWith(prefix))) return false;
  return !keptClaudeCode.test(name);
}

/**
 * Variables of the person's own environment that would win over what a Claude call names. Claude Code
 * takes `CLAUDE_CODE_EFFORT_LEVEL` before `--effort` and before the `effort` of a subagent. It takes
 * `CLAUDE_CODE_SUBAGENT_MODEL` only for a subagent that names no model, so that one stays. @internal
 */
export function claudeCallScrub({
  effort,
  agents = {},
}: Pick<ClaudeOptions, 'effort' | 'agents'>): readonly string[] {
  const named =
    effort !== undefined || Object.values(agents).some((agent) => agent['effort'] !== undefined);
  return named ? ['CLAUDE_CODE_EFFORT_LEVEL'] : [];
}
const behavior =
  /^(?:ANTHROPIC_|CLAUDE_CODE_USE_|OPENAI_|CODEX_API_KEY$|CODEX_HOME$|CLAUDE_CODE_EFFORT_LEVEL$|CLAUDE_CODE_SUBAGENT_MODEL$|CLAUDE_CODE_OAUTH_TOKEN$|MAX_THINKING_TOKENS$|CLAUDE_CONFIG_DIR$)/u;

/** Validate adapter configuration without reading the host environment. @internal */
export function validateScrubEnvironment(scrub: ScrubEnvironment | undefined): void {
  if (scrub === undefined || scrub === false) return;
  if (
    !Array.isArray(scrub) ||
    scrub.some((name) => typeof name !== 'string' || !/^[a-zA-Z_][a-zA-Z0-9_]*$/u.test(name))
  )
    throw new Error('scrubEnv must be false or an array of environment variable names.');
}

/**
 * Build one child process environment from `parent` (by default `process.env`) without mutating
 * it: remove host-session variables, then apply explicit `edits`. Pass the result's `env` to
 * {@link runProcess} with `inheritEnv: false`, since `runProcess` otherwise overlays the host
 * environment.
 *
 * The scrub removes `CLAUDECODE`, `CLAUDE_PID`, `CLAUDE_EFFORT`, `AI_AGENT`, `TRACEPARENT`,
 * `CODEX_THREAD_ID`, `CODEX_SESSION_ID`, `CODEX_TURN_ID`, and every `CLAUDE_PLUGIN_*`,
 * `CODEX_INTERNAL_*`, `CODEX_COMPANION_*` and `CLAUDE_CODE_*` name except `CLAUDE_CODE_USE_*`,
 * `CLAUDE_CODE_OAUTH_TOKEN`, `CLAUDE_CODE_EFFORT_LEVEL` and `CLAUDE_CODE_SUBAGENT_MODEL`.
 * Credentials and configuration such as `ANTHROPIC_*`, `OPENAI_*`, `CODEX_HOME`, `CODEX_API_KEY`
 * and `CLAUDE_CONFIG_DIR` are kept. `scrub` adds exact names, or `false` disables scrubbing.
 *
 * The summary lists names only, never values: `variables` are inherited authentication and
 * behavior names, and `scrubbed` every name removed.
 */
export function childEnvironment(
  edits?: AgentEnvironment,
  scrub?: ScrubEnvironment,
  parent: NodeJS.ProcessEnv = process.env,
): {
  /** Complete child environment: the scrubbed parent plus explicit edits. */
  env: Record<string, string>;
  /** Inherited and scrubbed host names, never values. */
  summary: HostEnvironmentSummary;
} {
  validateScrubEnvironment(scrub);
  const extra = new Set(scrub === false ? [] : (scrub ?? []));
  const removed = (name: string): boolean =>
    scrub !== false && (hostSession(name) || extra.has(name));
  const entries = Object.entries(parent).filter(
    (entry): entry is [string, string] => entry[1] !== undefined,
  );
  const summary = {
    variables: entries
      .map(([name]) => name)
      .filter((name) => behavior.test(name))
      .sort(),
    scrubbed: entries
      .map(([name]) => name)
      .filter(removed)
      .sort(),
  };
  const changes = environmentEdits(edits);
  const env = Object.fromEntries([
    ...entries.filter(([name]) => !removed(name)),
    ...Object.entries(changes.set),
  ]);
  for (const name of changes.unset) Reflect.deleteProperty(env, name);
  return { env, summary };
}
