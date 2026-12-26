import type { AgentOptions, Effort, JsonValue } from '../../workflow/runtime/model.js';

/** Codex-specific controls. CliHarness defaults to read-only sandbox and never approving. */
export interface CodexOptions extends AgentOptions {
  /** Reasoning effort, sent as model_reasoning_effort; Codex also accepts none and minimal. */
  readonly effort?: 'none' | 'minimal' | Effort | undefined;
  /**
   * Network access inside the `workspace-write` sandbox, which must be set explicitly. The role's
   * access is then `write+network`.
   */
  readonly networkAccess?: boolean;
  /**
   * Codex's hosted web search, sent as `web_search`: `'disabled'` offers no search tool, `'cached'`
   * searches without live web access, and `'live'` lets the search reach the web, which adds
   * `+network` to the role's access. Unset sends nothing and enters no step identity. Codex then uses its own default, which
   * is cached under restricted isolation in the tested versions; with `isolation: 'inherit'` the
   * user's `config.toml` decides.
   */
  readonly webSearch?: 'disabled' | 'cached' | 'live';
  /** Native Codex configuration profile (Codex `--profile`), unrelated to quiet-choir roles. */
  readonly harnessProfile?: string;
  /** Dotted native config keys with JSON-to-TOML values; owned settings and null are rejected. */
  readonly config?: Readonly<Record<string, JsonValue>>;
  /** Local images; the runtime fingerprints and snapshots file contents, not paths. */
  readonly images?: readonly string[];
  /**
   * Encoding of the schema for a call with `answerBy: 'native'`; without effect on one that reports.
   * compat translates common Zod shapes, strict requires a native Codex schema. CliHarness default:
   * compat; the core supplies no default.
   */
  readonly structuredOutput?: 'strict' | 'compat';
  /** Filesystem sandbox; declare it on a roster entry under strictProfiles. Default: read-only. */
  readonly sandbox?: 'read-only' | 'workspace-write';
  /**
   * Native instruction loading. `'native'` (the default) lets Codex read the user's
   * `CODEX_HOME/AGENTS.md`, project `AGENTS.md` files and the descriptions of user and project
   * skills. `'none'` runs Codex against a private temporary `CODEX_HOME` holding only a copy of
   * `auth.json` (refreshed credentials are written back; a conversation that a later attempt may go
   * on with is kept in the user's own `sessions` folder) and sets `project_doc_max_bytes=0` and
   * `skills.include_instructions=false`. A prompt that names a skill as `$skill-name` still loads
   * that skill. `'none'` requires restricted isolation and enters step identity; `'native'` and
   * unset fingerprint identically.
   */
  readonly instructions?: 'native' | 'none';
  /** Allow use outside a Git repository. */
  readonly skipGitRepoCheck?: boolean;
}
