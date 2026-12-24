// An import-free leaf, so the runtime's grant refusal and the loader's warning read one list.

/**
 * Names Claude Code accepts in `--tools`: the tools reference of its documentation, the tools its
 * `--help` names, the old names it still maps to a tool (`Brief`, `KillBash`, `KillShell`,
 * `ListMcpResources`, `ListPeers`, `ReadMcpResource`, `ReadMcpResourceDir` and `Task`), and the
 * special value `default`. Checked on December 24, 2026 against 2.1.283 and 2.1.357 by requesting
 * names one at a time and reading the init event. The list also holds tools that depend on the
 * platform or session, so the tools of a default init event are not a replacement for it. Names are
 * case-sensitive. Refresh it when `testedHarnessVersions.claude` widens. A missing name only causes
 * a warning. @internal
 */
export const claudeBuiltinTools: ReadonlySet<string> = new Set([
  'Agent',
  'Artifact',
  'AskUserQuestion',
  'Bash',
  'Brief',
  'CodeHost',
  'CronCreate',
  'CronDelete',
  'CronList',
  'default',
  'Edit',
  'EndConversation',
  'EnterPlanMode',
  'EnterWorktree',
  'ExitPlanMode',
  'ExitWorktree',
  'Glob',
  'Grep',
  'KillBash',
  'KillShell',
  'ListAgents',
  'ListConnectors',
  'ListMcpResources',
  'ListMcpResourcesTool',
  'ListPeers',
  'ListPlugins',
  'ListSkills',
  'LSP',
  'McpEvents',
  'Monitor',
  'NotebookEdit',
  'PowerShell',
  'propose_skills',
  'PushNotification',
  'Read',
  'ReadMcpResource',
  'ReadMcpResourceDir',
  'ReadMcpResourceDirTool',
  'ReadMcpResourceTool',
  'ReadNotifications',
  'RemoteTrigger',
  'REPL',
  'ReportFindings',
  'ScheduleWakeup',
  'SearchMcpRegistry',
  'SearchPlugins',
  'SearchSkills',
  'SendMessage',
  'SendUserFile',
  'SendUserMessage',
  'ShareOnboardingGuide',
  'Skill',
  'SubagentHandback',
  'SuggestConnectors',
  'SuggestPluginInstall',
  'SuggestSkills',
  'Task',
  'TaskCreate',
  'TaskGet',
  'TaskList',
  'TaskStop',
  'TaskUpdate',
  'TodoWrite',
  'ToolSearch',
  'WaitForMcpServers',
  'WebFetch',
  'WebSearch',
  'Workflow',
  'Write',
]);

/**
 * The entries of a Claude tool list, once each, that name neither a known built-in tool nor an MCP
 * tool (`mcp__…`). A rule such as `Bash(git status)` is judged by its tool. @internal
 */
export function unrecognizedClaudeTools(tools: readonly string[]): string[] {
  return [...new Set(tools)].filter((tool) => {
    const name = tool.split('(')[0] ?? '';
    return !name.startsWith('mcp__') && !claudeBuiltinTools.has(name);
  });
}

/** The number of single-character insertions, deletions and replacements between two names. */
function editDistance(left: string, right: string): number {
  let row = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let i = 0; i < left.length; i++) {
    const next = [i + 1];
    for (let j = 0; j < right.length; j++)
      next.push(
        Math.min(
          (row[j] ?? 0) + (left[i] === right[j] ? 0 : 1),
          (row[j + 1] ?? 0) + 1,
          (next[j] ?? 0) + 1,
        ),
      );
    row = next;
  }
  return row.at(-1) ?? 0;
}

/** The known tool a misspelled name most likely means, ignoring case; undefined without one. @internal */
export function closestClaudeTool(tool: string): string | undefined {
  const name = (tool.split('(')[0] ?? '').toLowerCase();
  // One wrong character in a short name, two in a long one.
  let best = name.length < 6 ? 1 : 2;
  let closest: string | undefined;
  for (const known of claudeBuiltinTools) {
    const distance = editDistance(name, known.toLowerCase());
    if (distance < best || (distance === best && closest === undefined)) {
      best = distance;
      closest = known;
    }
  }
  return closest;
}
