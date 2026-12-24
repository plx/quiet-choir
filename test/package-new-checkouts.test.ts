// The three packages make their own checkouts, or only read one that the runtime makes. So they ask
// for neither the copying of ignored files nor a hook (#773): without these lines, a repository's
// own hook, or a waft that is not installed, could stop them after paid steps. Only the root
// workflow's settings count, so each of the three needs them.
import { expect, it, vi } from 'vitest';
import {
  effectiveConfiguration,
  unapprovedCommand,
} from '../src/workflow/runtime/configuration-layers.js';
import type { WorkflowHooks, WorktreePolicy } from '../src/index.js';

// See test/package-toolchain.test.ts for the mapping and the computed specifier.
vi.mock('quiet-choir', () => import('../src/index.js'));
vi.mock('quiet-choir/github', () => import('../src/integrations/github.js'));
vi.mock('quiet-choir/std', () => import('../src/std/index.js'));

interface Definition {
  worktrees?: WorktreePolicy;
  hooks?: WorkflowHooks;
}
const load = async (path: string): Promise<Definition> => {
  const url = new URL(`../packages/${path}.ts`, import.meta.url);
  return ((await import(url.href)) as { default: Definition }).default;
};
const definitions = [
  ['merge-down', await load('merge-down.quiet-choir/workflows/merge-down-pr')],
  [
    'execute-epic-ticket',
    await load('execute-epic-ticket.quiet-choir/workflows/execute-epic-ticket'),
  ],
  ['epic-burndown', await load('epic-burndown.quiet-choir/workflows/epic-burndown')],
] as const;

it.each(definitions)(
  '%s asks for nothing in new checkouts, but a flag counts',
  (_name, definition) => {
    const project = {
      source: 'project' as const,
      path: '/r/quiet-choir.json',
      hooks: { 'worktree.created': 'npm ci' },
    };
    const own = { source: 'workflow' as const, ...definition };
    const flag = { source: 'flag' as const, hooks: { 'worktree.created': 'npm ci' } };
    const used = (...layers: Parameters<typeof effectiveConfiguration>[0]) =>
      effectiveConfiguration(layers, { fixture: false })
        .filter(({ effective }) => effective)
        .map(({ setting, source, value }) => [setting, source, value]);
    expect(used(project, own)).toEqual([
      ['worktrees.files', 'workflow', 'off'],
      ['hooks.worktree.created', 'workflow', null],
    ]);
    // So a run of the package never waits for an approval of the repository's command.
    const needed = (...layers: Parameters<typeof effectiveConfiguration>[0]) =>
      unapprovedCommand(effectiveConfiguration(layers, { fixture: false }))?.text;
    expect([needed(project), needed(project, own)]).toEqual(['npm ci', undefined]);
    expect(used(project, own, flag)).toContainEqual([
      'hooks.worktree.created',
      'flag',
      { shell: 'npm ci' },
    ]);
  },
);
