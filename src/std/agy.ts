/**
 * Antigravity CLI (`agy`) capability fragments, `command(...)` allowlist helpers, and allowlisted
 * sandboxed shells: spread one into a `defineRoster` entry, as in
 * `Reviewer: { ...std.agy.ReadOnly, effort: 'high', description: 'Reviews the diff.' }`. Each
 * entry is frozen data with a short `description` that a spread entry overrides; `std.roles` has
 * complete Antigravity entries built from them.
 *
 * ```ts
 * import * as std from 'quiet-choir/std';
 *
 * export const roster = defineRoster({
 *   Researcher: { ...std.agy.Web, effort: 'medium' },
 *   Checker: std.agy.shell([...std.agy.command.gitRead, ...std.agy.command.nodeCheck]),
 *   Fixer: {
 *     ...std.agy.editShell([...std.agy.command.nodeCheck, ...std.agy.command.gitCommit]),
 *     effort: 'high',
 *   },
 * });
 * ```
 *
 * Access follows the permission policy: {@link Text} is `none`, {@link ReadOnly} and {@link Web}
 * are `read`, {@link Edit} is `write`, and both shells are `exec` (running allowlisted commands
 * inside Antigravity's OS sandbox), so a workflow with `requireGrants` needs a grant for
 * {@link Edit} and the shells. The entries carry no `maxTurns` or `maxBudgetUsd`: those are
 * Claude-only limits, and `std.tiers`, `std.limits` and `std.personas` (which are Claude-only) do
 * not spread onto Antigravity entries. Antigravity has no standing system prompt option: prepend a
 * persona's `appendSystemPrompt` text to the call's prompt instead.
 *
 * @module
 */

/** Frozen Antigravity permission rule lists carried by a capability fragment. */
export interface AgyCapabilityPermissions {
  /** Rules auto-approved without prompting. */
  readonly allow?: readonly string[];
  /** Rules unconditionally denied; deny overrides ask and allow. */
  readonly deny: readonly string[];
}

/** A text-only Antigravity agent: all seven action families denied and the text time limit. */
export const Text: {
  /** Pinned to Antigravity CLI. */
  readonly harness: 'agy';
  /** What the entry is for; a spreading entry usually replaces it. */
  readonly description: string;
  /** Default execution mode (explicitly overrides headless `auto`). */
  readonly mode: 'default';
  /** Strict baseline permission policy. */
  readonly toolPermission: 'strict';
  /** All file, command, URL and MCP actions explicitly denied. */
  readonly permissions: {
    /** All seven Antigravity action families denied. */
    readonly deny: readonly [
      'read_file(*)',
      'write_file(*)',
      'command(*)',
      'read_url(*)',
      'execute_url(*)',
      'download_url(*)',
      'mcp(*)',
    ];
  };
  /** Five minutes per call. */
  readonly timeoutMs: 300_000;
} = Object.freeze({
  harness: 'agy',
  description: 'Answers from the prompt alone; denies all tools.',
  mode: 'default',
  toolPermission: 'strict',
  permissions: Object.freeze({
    deny: Object.freeze([
      'read_file(*)',
      'write_file(*)',
      'command(*)',
      'read_url(*)',
      'execute_url(*)',
      'download_url(*)',
      'mcp(*)',
    ] as const),
  }),
  timeoutMs: 300_000,
});

/** A read-only Antigravity agent: allows file reads and denies writes, commands, URLs and MCP. */
export const ReadOnly: {
  /** Pinned to Antigravity CLI. */
  readonly harness: 'agy';
  /** What the entry is for; a spreading entry usually replaces it. */
  readonly description: string;
  /** Default execution mode. */
  readonly mode: 'default';
  /** Strict baseline permission policy. */
  readonly toolPermission: 'strict';
  /** Allows `read_file(*)` and denies writes, commands, URLs and MCP. */
  readonly permissions: {
    /** File reads are auto-approved. */
    readonly allow: readonly ['read_file(*)'];
    /** Writes, commands, URLs and MCP are denied. */
    readonly deny: readonly [
      'write_file(*)',
      'command(*)',
      'read_url(*)',
      'execute_url(*)',
      'download_url(*)',
      'mcp(*)',
    ];
  };
  /** Fifteen minutes per call. */
  readonly timeoutMs: 900_000;
} = Object.freeze({
  harness: 'agy',
  description: 'Reads files and answers; never edits.',
  mode: 'default',
  toolPermission: 'strict',
  permissions: Object.freeze({
    allow: Object.freeze(['read_file(*)'] as const),
    deny: Object.freeze([
      'write_file(*)',
      'command(*)',
      'read_url(*)',
      'execute_url(*)',
      'download_url(*)',
      'mcp(*)',
    ] as const),
  }),
  timeoutMs: 900_000,
});

/**
 * An Antigravity agent that reads files and web pages: allows `read_file(*)` and `read_url(*)`
 * while denying writes, commands, browser actuation, downloads and MCP. Its access is `read`, so
 * it needs no grant; it does need network access to the sites it reads.
 */
export const Web: {
  /** Pinned to Antigravity CLI. */
  readonly harness: 'agy';
  /** What the entry is for; a spreading entry usually replaces it. */
  readonly description: string;
  /** Default execution mode. */
  readonly mode: 'default';
  /** Strict baseline permission policy. */
  readonly toolPermission: 'strict';
  /** Allows file and URL reads; denies writes, commands, browser execution, downloads and MCP. */
  readonly permissions: {
    /** File reads and URL reads are auto-approved. */
    readonly allow: readonly ['read_file(*)', 'read_url(*)'];
    /** Writes, commands, browser execution, downloads and MCP are denied. */
    readonly deny: readonly [
      'write_file(*)',
      'command(*)',
      'execute_url(*)',
      'download_url(*)',
      'mcp(*)',
    ];
  };
  /** Fifteen minutes per call. */
  readonly timeoutMs: 900_000;
} = Object.freeze({
  harness: 'agy',
  description: 'Reads files and the web; never edits.',
  mode: 'default',
  toolPermission: 'strict',
  permissions: Object.freeze({
    allow: Object.freeze(['read_file(*)', 'read_url(*)'] as const),
    deny: Object.freeze([
      'write_file(*)',
      'command(*)',
      'execute_url(*)',
      'download_url(*)',
      'mcp(*)',
    ] as const),
  }),
  timeoutMs: 900_000,
});

/** An Antigravity agent that edits files: `accept-edits` mode with commands, URLs and MCP denied. */
export const Edit: {
  /** Pinned to Antigravity CLI. */
  readonly harness: 'agy';
  /** What the entry is for; a spreading entry usually replaces it. */
  readonly description: string;
  /** Auto-accepts file edits while keeping commands blocked. */
  readonly mode: 'accept-edits';
  /** Non-allowlisted actions require review (denied in headless mode). */
  readonly toolPermission: 'request-review';
  /** Allows file reads and writes; denies commands, URLs and MCP. */
  readonly permissions: {
    /** File reads and writes are auto-approved. */
    readonly allow: readonly ['read_file(*)', 'write_file(*)'];
    /** Commands, URLs and MCP are denied. */
    readonly deny: readonly [
      'command(*)',
      'read_url(*)',
      'execute_url(*)',
      'download_url(*)',
      'mcp(*)',
    ];
  };
  /** Thirty minutes per call. */
  readonly timeoutMs: 1_800_000;
} = Object.freeze({
  harness: 'agy',
  description: 'Edits files in the working tree.',
  mode: 'accept-edits',
  toolPermission: 'request-review',
  permissions: Object.freeze({
    allow: Object.freeze(['read_file(*)', 'write_file(*)'] as const),
    deny: Object.freeze([
      'command(*)',
      'read_url(*)',
      'execute_url(*)',
      'download_url(*)',
      'mcp(*)',
    ] as const),
  }),
  timeoutMs: 1_800_000,
});

/** What {@link shell} returns: read-only file access plus sandboxed allowlisted commands. */
export interface ShellEntry {
  /** Pinned to Antigravity CLI. */
  readonly harness: 'agy';
  /** What the entry is for; a spreading entry usually replaces it. */
  readonly description: string;
  /** Default execution mode. */
  readonly mode: 'default';
  /** Non-allowlisted commands require review (denied in headless mode). */
  readonly toolPermission: 'request-review';
  /** Enables Antigravity's OS terminal sandbox (`--sandbox`). */
  readonly sandbox: true;
  /** Allows file reads plus the `command(...)` allowlist; denies writes, URLs, MCP and `deny`. */
  readonly permissions: {
    /** `read_file(*)` followed by the de-duplicated allowlisted `command(...)` rules. */
    readonly allow: readonly string[];
    /** File writes, URLs, MCP and the caller's command deny rules. */
    readonly deny: readonly string[];
  };
  /** Fifteen minutes per call. */
  readonly timeoutMs: 900_000;
}

/** What {@link editShell} returns: file editing plus sandboxed allowlisted commands. */
export interface EditShellEntry {
  /** Pinned to Antigravity CLI. */
  readonly harness: 'agy';
  /** What the entry is for; a spreading entry usually replaces it. */
  readonly description: string;
  /** Auto-accepts file edits. */
  readonly mode: 'accept-edits';
  /** Non-allowlisted commands require review (denied in headless mode). */
  readonly toolPermission: 'request-review';
  /** Enables Antigravity's OS terminal sandbox (`--sandbox`). */
  readonly sandbox: true;
  /** Allows file reads/writes plus the `command(...)` allowlist; denies URLs, MCP and `deny`. */
  readonly permissions: {
    /** `read_file(*)`, `write_file(*)` and the de-duplicated allowlisted `command(...)` rules. */
    readonly allow: readonly string[];
    /** URLs, MCP and the caller's command deny rules. */
    readonly deny: readonly string[];
  };
  /** Thirty minutes per call. */
  readonly timeoutMs: 1_800_000;
}

// ---------------------------------------------------------------------------------------------
// Command allowlist helpers (`command(...)` syntax)
// ---------------------------------------------------------------------------------------------

/** Forbidden characters inside a literal command word: parens, wildcards and control characters. */
const forbiddenWord = /[()*\p{Cc}]/u;

/** Check one literal command word of an Antigravity `command(...)` rule. */
function checkWord(where: string, word: unknown): string {
  if (
    typeof word !== 'string' ||
    word.trim() === '' ||
    word !== word.trim() ||
    forbiddenWord.test(word)
  )
    throw new TypeError(
      `${where}: ${JSON.stringify(word)} must be a nonempty command word without surrounding whitespace, parentheses, asterisks or control characters.`,
    );
  return word;
}

/** Freeze a list of Antigravity literal `command(...)` prefix rules. */
function commandRules(...commands: readonly string[]): readonly string[] {
  return Object.freeze(commands.map((item) => `command(${item})`));
}

/**
 * Check that `text` has balanced parentheses and never closes the outer `(` before the final `)`.
 */
function hasBalancedOuterParens(rule: string, openIndex: number): boolean {
  let depth = 0;
  for (let index = openIndex; index < rule.length; index++) {
    const ch = rule[index];
    if (ch === '\\' && index + 1 < rule.length) {
      index++;
      continue;
    }
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth < 0) return false;
      if (depth === 0 && index !== rule.length - 1) return false;
    }
  }
  return depth === 0;
}

/**
 * Antigravity `command(...)` allowlist builders and rule sets for {@link shell} and
 * {@link editShell}. Unlike Claude Code's `Bash(cmd:*)`, Antigravity matches literal `command(...)`
 * targets by exact word/token prefix on POSIX shells (for example `command(git log)` approves
 * `git log --oneline`), and supports anchored per-token regular expressions with `regex:`.
 */
export interface AgyCommandHelpers {
  /**
   * Build one literal `command(...)` token-prefix rule from command words:
   * `command.rule('git', 'log')` is `'command(git log)'`.
   *
   * @param words - The command and leading tokens the rule fixes.
   * @returns The rule, `command(<words joined by spaces>)`.
   * @throws TypeError - A word is empty, has surrounding whitespace, or contains a parenthesis,
   *   an asterisk or a control character.
   */
  readonly rule: (...words: [string, ...string[]]) => string;
  /**
   * Build one regular-expression `command(regex:...)` rule:
   * `command.regex('npm run (build|lint)')` is `'command(regex:npm run (build|lint))'`.
   *
   * @param pattern - The regular expression body after `regex:`.
   * @returns The rule, `command(regex:<pattern>)`.
   * @throws TypeError - `pattern` is empty, has surrounding whitespace, contains control
   *   characters, has unbalanced parentheses, or is not a valid regular expression.
   */
  readonly regex: (pattern: string) => string;
  /**
   * Rules for named npm scripts: `command.npmRun('build', 'lint')` is
   * `['command(npm run build)', 'command(npm run lint)']`.
   *
   * @param scripts - Script names as `package.json` lists them.
   * @returns A frozen list with one rule per script, in order.
   * @throws TypeError - A script name is empty, has surrounding whitespace, or contains a
   *   parenthesis, an asterisk or a control character.
   */
  readonly npmRun: (...scripts: [string, ...string[]]) => readonly string[];
  /** Read-only Git inspection: `git log`, `diff`, `show`, `status`, `rev-parse`, `blame`, `ls-files` and `grep`. */
  readonly gitRead: readonly string[];
  /** Read-only GitHub CLI calls: `gh issue view`, `gh issue list`, `gh pr view`, `gh pr list`, `gh pr checks`, `gh pr diff` and `gh run view`. */
  readonly ghRead: readonly string[];
  /** Directory listings and counts: `ls` and `wc`. */
  readonly files: readonly string[];
  /** Node.js checks through local binaries: `npx tsc`, `npx eslint`, `npx prettier`, `npx vitest` and `node --test`. */
  readonly nodeCheck: readonly string[];
  /** Python checks: `pytest`, `python -m pytest`, `python3 -m pytest`, `ruff` and `mypy`. */
  readonly pythonCheck: readonly string[];
  /** Rust checks: `cargo check`, `cargo test`, `cargo clippy` and `cargo fmt`. */
  readonly cargoCheck: readonly string[];
  /** Go checks: `go build`, `go test`, `go vet` and `gofmt`. */
  readonly goCheck: readonly string[];
  /** Local commits: `git add`, `git commit`, `git rm` and `git mv`; nothing that publishes. */
  readonly gitCommit: readonly string[];
  /** Conflict resolution during a rebase: `git checkout --ours`, `git checkout --theirs` and `git -c core.editor=true rebase --continue`. */
  readonly gitRebase: readonly string[];
  /** Dependency installation: `npm ci` and `npm install`, which run package install scripts. */
  readonly npmInstall: readonly string[];
  /** A deny list that forbids `git push`: the default command deny list of the std Antigravity shells. */
  readonly noPush: readonly string[];
  /** A deny list that forbids publishing and rewriting or discarding history and work. */
  readonly noRewrite: readonly string[];
}

/** Antigravity `command(...)` permission rule helpers and frozen rule sets. */
export const command: AgyCommandHelpers = Object.freeze({
  rule(...words: [string, ...string[]]): string {
    if (words.length === 0)
      throw new TypeError('std.agy.command.rule needs at least one command word.');
    return `command(${words.map((word) => checkWord('std.agy.command.rule', word)).join(' ')})`;
  },
  regex(pattern: string): string {
    if (
      typeof pattern !== 'string' ||
      pattern.trim() === '' ||
      pattern !== pattern.trim() ||
      /\p{Cc}/u.test(pattern) ||
      !hasBalancedOuterParens(`(${pattern})`, 0)
    )
      throw new TypeError(
        `std.agy.command.regex: ${JSON.stringify(pattern)} must be a nonempty regular expression without surrounding whitespace, control characters or unbalanced parentheses.`,
      );
    try {
      new RegExp(pattern, 'u');
    } catch (error) {
      throw new TypeError(
        `std.agy.command.regex: invalid regular expression ${JSON.stringify(pattern)}: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
    return `command(regex:${pattern})`;
  },
  npmRun(...scripts: [string, ...string[]]): readonly string[] {
    if (scripts.length === 0)
      throw new TypeError('std.agy.command.npmRun needs at least one script name.');
    return commandRules(
      ...scripts.map((script) => `npm run ${checkWord('std.agy.command.npmRun', script)}`),
    );
  },
  gitRead: commandRules(
    'git log',
    'git diff',
    'git show',
    'git status',
    'git rev-parse',
    'git blame',
    'git ls-files',
    'git grep',
  ),
  ghRead: commandRules(
    'gh issue view',
    'gh issue list',
    'gh pr view',
    'gh pr list',
    'gh pr checks',
    'gh pr diff',
    'gh run view',
  ),
  files: commandRules('ls', 'wc'),
  nodeCheck: commandRules('npx tsc', 'npx eslint', 'npx prettier', 'npx vitest', 'node --test'),
  pythonCheck: commandRules('pytest', 'python -m pytest', 'python3 -m pytest', 'ruff', 'mypy'),
  cargoCheck: commandRules('cargo check', 'cargo test', 'cargo clippy', 'cargo fmt'),
  goCheck: commandRules('go build', 'go test', 'go vet', 'gofmt'),
  gitCommit: commandRules('git add', 'git commit', 'git rm', 'git mv'),
  gitRebase: commandRules(
    'git checkout --ours',
    'git checkout --theirs',
    'git -c core.editor=true rebase --continue',
  ),
  npmInstall: commandRules('npm ci', 'npm install'),
  noPush: commandRules('git push'),
  noRewrite: commandRules(
    'git push',
    'git reset',
    'git rebase',
    'git clean',
    'git restore',
    'git stash',
    'git commit --amend',
    'git branch -D',
    'git branch -f',
    'git filter-branch',
    'git update-ref',
  ),
});

/** Valid Antigravity action(target) permission rule shape without control characters. */
const permissionRule = /^[a-z_]+\([^\p{Cc}]+\)$/u;

/** Extract the target of a `command(...)` rule, or undefined if not a well-formed command rule. */
function commandTarget(rule: string): string | undefined {
  if (!rule.startsWith('command(') || !rule.endsWith(')') || /\p{Cc}/u.test(rule)) return undefined;
  const open = 'command('.length - 1;
  if (!hasBalancedOuterParens(rule, open)) return undefined;
  const body = rule.slice('command('.length, -')'.length);
  return body.trim() === '' || body !== body.trim() ? undefined : body;
}

/** Whether a deny rule covers every command an allow rule approves. */
function shadows(denied: string, allowed: string): boolean {
  if (denied === allowed || denied === 'command(*)') return true;
  const deny = commandTarget(denied);
  const allow = commandTarget(allowed);
  if (deny === undefined || allow === undefined) return false;
  if (deny.startsWith('regex:') || allow.startsWith('regex:')) return false;
  return allow === deny || allow.startsWith(`${deny} `);
}

/** Validate and de-duplicate allow and deny lists for Antigravity shells, keeping first positions. */
function shellRules(
  where: string,
  rules: readonly string[],
  deny: readonly string[],
): { allow: readonly string[]; deny: readonly string[] } {
  const allowValue: unknown = rules;
  const denyValue: unknown = deny;
  if (!Array.isArray(allowValue) || allowValue.length === 0)
    throw new TypeError(
      `${where} needs at least one command(...) rule, such as those in std.agy.command; without one, commands run nothing.`,
    );
  for (const rule of allowValue as readonly unknown[]) {
    if (typeof rule !== 'string')
      throw new TypeError(
        `${where} rule ${JSON.stringify(rule)} must be a command(...) rule, such as std.agy.command.rule('git', 'log').`,
      );
    const target = commandTarget(rule);
    if (target === undefined || target === '*')
      throw new TypeError(
        `${where} rule ${JSON.stringify(rule)} must be a narrowed command(...) rule, such as std.agy.command.rule('git', 'log').`,
      );
  }
  if (!Array.isArray(denyValue))
    throw new TypeError(`${where} deny must be an array of permission rules.`);
  for (const rule of denyValue as readonly unknown[]) {
    if (
      typeof rule !== 'string' ||
      rule.trim() === '' ||
      rule !== rule.trim() ||
      !permissionRule.test(rule) ||
      !hasBalancedOuterParens(rule, rule.indexOf('('))
    )
      throw new TypeError(
        `${where} deny rule ${JSON.stringify(rule)} must be a nonempty action(pattern) permission rule without surrounding whitespace.`,
      );
  }
  const denied = new Set(deny);
  for (const rule of rules)
    for (const denial of denied)
      if (shadows(denial, rule))
        throw new TypeError(
          `${where} rule ${rule} is both allowed and denied (by ${denial}); pass a deny list without it.`,
        );
  return { allow: [...new Set(rules)], deny: [...denied] };
}

/**
 * An Antigravity agent that reads files and runs allowlisted commands inside Antigravity's OS
 * terminal sandbox (`--sandbox`): allows `read_file(*)` and `rules`, denies file writes, URLs,
 * MCP and `deny`, with {@link ReadOnly}'s time limit. A shell is `exec` access whatever its
 * allowlist, so a workflow with `requireGrants` needs a grant for it.
 *
 * ```ts
 * Checker: std.agy.shell([...std.agy.command.gitRead, ...std.agy.command.nodeCheck]),
 * ```
 *
 * @param rules - The `command(...)` rules the agent may run, such as `std.agy.command.gitRead`.
 * @param deny - Rules denied even when an allowed rule matches. Default: `std.agy.command.noPush`.
 * @returns A frozen entry; spread it into a roster entry with `effort` or `model` as needed.
 * @throws TypeError - `rules` is empty, a rule is not a narrowed `command(...)` rule, a deny rule
 *   is not a valid `action(pattern)` rule, or a deny rule covers an allowed rule.
 */
export function shell(
  rules: readonly string[],
  deny: readonly string[] = command.noPush,
): ShellEntry {
  const checked = shellRules('std.agy.shell', rules, deny);
  const baseDeny = [
    'write_file(*)',
    'read_url(*)',
    'execute_url(*)',
    'download_url(*)',
    'mcp(*)',
  ] as const;
  return Object.freeze({
    harness: 'agy',
    description: 'Reads files and runs allowlisted sandboxed commands.',
    mode: 'default',
    toolPermission: 'request-review',
    sandbox: true,
    permissions: Object.freeze({
      allow: Object.freeze(['read_file(*)', ...checked.allow]),
      deny: Object.freeze([...new Set([...baseDeny, ...checked.deny])]),
    }),
    timeoutMs: 900_000,
  });
}

/**
 * An Antigravity agent that edits files and runs allowlisted commands inside Antigravity's OS
 * terminal sandbox (`--sandbox`): `accept-edits` mode allowing `read_file(*)`, `write_file(*)` and
 * `rules`, denying URLs, MCP and `deny`, with {@link Edit}'s time limit. Its access is `exec`.
 *
 * ```ts
 * Fixer: {
 *   ...std.agy.editShell(
 *     [...std.agy.command.nodeCheck, ...std.agy.command.gitCommit],
 *     std.agy.command.noRewrite,
 *   ),
 *   effort: 'high',
 * },
 * ```
 *
 * @param rules - The `command(...)` rules the agent may run, such as `std.agy.command.gitCommit`.
 * @param deny - Rules denied even when an allowed rule matches. Default: `std.agy.command.noPush`.
 * @returns A frozen entry; spread it into a roster entry with `effort` or `model` as needed.
 * @throws TypeError - `rules` is empty, a rule is not a narrowed `command(...)` rule, a deny rule
 *   is not a valid `action(pattern)` rule, or a deny rule covers an allowed rule.
 */
export function editShell(
  rules: readonly string[],
  deny: readonly string[] = command.noPush,
): EditShellEntry {
  const checked = shellRules('std.agy.editShell', rules, deny);
  const baseDeny = ['read_url(*)', 'execute_url(*)', 'download_url(*)', 'mcp(*)'] as const;
  return Object.freeze({
    harness: 'agy',
    description: 'Edits files and runs allowlisted sandboxed commands.',
    mode: 'accept-edits',
    toolPermission: 'request-review',
    sandbox: true,
    permissions: Object.freeze({
      allow: Object.freeze(['read_file(*)', 'write_file(*)', ...checked.allow]),
      deny: Object.freeze([...new Set([...baseDeny, ...checked.deny])]),
    }),
    timeoutMs: 1_800_000,
  });
}
