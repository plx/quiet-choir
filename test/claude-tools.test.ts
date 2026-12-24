// The Claude tool names quiet-choir knows (#780). The list only decides a warning and the wording of
// a grant refusal: toolAccess still classifies an unknown name as exec.
import { describe, expect, it } from 'vitest';
import {
  claudeBuiltinTools,
  closestClaudeTool,
  unrecognizedClaudeTools,
} from '../src/harnesses/builtins/claude-tools.js';
import { bash, claude } from '../src/std/index.js';

describe('Claude tool names', () => {
  it('accepts built-in tools, their rules and MCP names, and reports each other name once', () => {
    expect(
      unrecognizedClaudeTools([
        'Read',
        'Agent',
        'Task',
        'LSP',
        'Bash(git status)',
        'mcp__github',
        'mcp__github__get_issue',
        'mcp__github__*',
        'WebSerch',
        'WebSerch',
        'read',
        'Bsh(git status)',
      ]),
    ).toEqual(['WebSerch', 'read', 'Bsh(git status)']);
  });

  it('accepts the old names that Claude Code still maps to a tool', () => {
    // The whole alias table of Claude Code 2.1.283. A warning on one would say it is dropped.
    const aliases = {
      Task: 'Agent',
      KillShell: 'TaskStop',
      KillBash: 'TaskStop',
      ListPeers: 'ListAgents',
      Brief: 'SendUserMessage',
      ListMcpResources: 'ListMcpResourcesTool',
      ReadMcpResource: 'ReadMcpResourceTool',
      ReadMcpResourceDir: 'ReadMcpResourceDirTool',
    };
    expect(unrecognizedClaudeTools(Object.entries(aliases).flat())).toEqual([]);
  });

  it('knows every tool the std fragments expose', () => {
    for (const entry of [
      claude.Text,
      claude.ReadOnly,
      claude.Web,
      claude.Edit,
      claude.shell(bash.gitRead),
      claude.editShell(bash.gitRead),
    ])
      expect(unrecognizedClaudeTools(entry.tools)).toEqual([]);
  });

  it('suggests a close name only', () => {
    for (const [typo, meant] of [
      ['WebSerch', 'WebSearch'],
      ['webfetch', 'WebFetch'],
      ['Bsh(git status)', 'Bash'],
      ['NoteBookEdits', 'NotebookEdit'],
    ] as const)
      expect(closestClaudeTool(typo), typo).toBe(meant);
    expect(closestClaudeTool('DatabaseQuery')).toBeUndefined();
    expect(claudeBuiltinTools.has('DatabaseQuery')).toBe(false);
  });
});
