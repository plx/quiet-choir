// The checklist steps the merge-down and execute-epic-ticket packages share
// (packages/merge-down.quiet-choir/lib/epic.ts, #668), against the stateful fake gh.
import { describe, expect, it, vi } from 'vitest';
import { runWorkflow, type WorkflowContext } from '../src/index.js';
import { definition, REPO, useGithubFake, type FakeCall } from './github-fake.js';

// The package imports `quiet-choir`, which resolves to dist/; see
// test/execute-epic-ticket-package-steps.test.ts.
vi.mock('quiet-choir', () => import('../src/index.js'));
vi.mock('quiet-choir/github', () => import('../src/integrations/github.js'));

type ChecklistEdit = 'edited' | 'unchanged' | 'contended';
const { insertChecklist, tick } = (await import(
  new URL('../packages/merge-down.quiet-choir/lib/epic.ts', import.meta.url).href
)) as {
  tick: (
    ctx: WorkflowContext,
    id: string,
    input: { repo: string; epic: number; ticket: number },
  ) => Promise<ChecklistEdit>;
  insertChecklist: (
    ctx: WorkflowContext,
    id: string,
    input: {
      repo: string;
      epic: number;
      parent: number | null;
      entries: readonly { number: number; title: string }[];
    },
  ) => Promise<ChecklistEdit>;
};

interface FakeState {
  readonly issues: Record<string, { readonly body: string }>;
  readonly calls: readonly FakeCall[];
}
const { fake, setup } = useGithubFake('choir-epic-checklist-');
let runs = 0;

/** The fake with epic #7 whose body is `body`; `edit` runs one edit as its own run. */
async function epic(body: string, seed: object = {}) {
  const issue = { number: 7, node_id: 'I_7', title: 'Epic', state: 'open', creator: 'someone' };
  const { runner, state } = await fake<FakeState>({ issues: { 7: { ...issue, body } }, ...seed });
  return {
    edit: async (run: (ctx: WorkflowContext) => Promise<ChecklistEdit>) =>
      (
        await runWorkflow(definition(run), {
          ...setup(`run-${String(++runs)}`),
          processRunner: runner,
        })
      ).output,
    body: async () => (await state()).issues['7']?.body,
    patches: async () => (await state()).calls.filter((call) => call.argv.includes('PATCH')).length,
  };
}
const entries = [
  { number: 21, title: 'Registry' },
  { number: 22, title: 'Loader' },
];

describe('epic checklist steps', () => {
  it('tick edits the body once, and another run finds the line ticked', async () => {
    const gh = await epic('## Items\n\n- [ ] #9 Add a widget\n- [ ] #10 Docs\n');
    const run = () => gh.edit((ctx) => tick(ctx, 'tick', { repo: REPO, epic: 7, ticket: 9 }));
    expect(await run()).toBe('edited');
    expect(await run()).toBe('unchanged');
    expect(await gh.body()).toBe('## Items\n\n- [x] #9 Add a widget\n- [ ] #10 Docs\n');
    expect(await gh.patches()).toBe(1);
  });

  it('insertChecklist lists the slices once, also when the write is lost before its checkpoint', async () => {
    const gh = await epic('## Items\n\n- [ ] #9 Plugins\n- [ ] #10 Docs\n', {
      crashAfterCommit: 'PATCH issues/7',
    });
    const input = { repo: REPO, epic: 7, parent: 9, entries };
    expect(await gh.edit((ctx) => insertChecklist(ctx, 'checklist', input))).toBe('edited');
    expect(await gh.body()).toBe(
      '## Items\n\n- [ ] #9 Plugins\n- [ ] #21 Registry\n- [ ] #22 Loader\n- [ ] #10 Docs\n',
    );
    expect(await gh.patches()).toBe(1);
  });

  it('insertChecklist without a parent fills an empty checklist, then appends to it', async () => {
    const gh = await epic('Follow-ups.\n\n## Items\n\n_Created by the workflow._\n');
    const add = (at: number) =>
      gh.edit((ctx) =>
        insertChecklist(ctx, 'checklist', {
          repo: REPO,
          epic: 7,
          parent: null,
          entries: entries.slice(0, at),
        }),
      );
    expect([await add(1), await add(2), await add(2)]).toEqual(['edited', 'edited', 'unchanged']);
    expect(await gh.body()).toBe(
      'Follow-ups.\n\n## Items\n\n- [ ] #21 Registry\n- [ ] #22 Loader\n\n_Created by the workflow._\n',
    );
  });

  it('matches owner/name#N lines under a host-qualified repository', async () => {
    const repo = `ghe.example/${REPO}`;
    const gh = await epic(`## Items\n\n- [ ] ${REPO}#9 Plugins\n- [ ] #10 Docs\n`);
    expect(await gh.edit((ctx) => tick(ctx, 'tick', { repo, epic: 7, ticket: 9 }))).toBe('edited');
    expect(await gh.body()).toContain(`- [x] ${REPO}#9 Plugins\n`);
  });

  it("keeps someone else's edit: it reads the body again, and gives up on one that keeps changing", async () => {
    const run = (ctx: WorkflowContext) => tick(ctx, 'tick', { repo: REPO, epic: 7, ticket: 9 });
    const once = await epic('- [ ] #9 Add a widget', { editsAfterView: 1 });
    expect(await once.edit(run)).toBe('edited');
    expect(await once.body()).toBe("- [x] #9 Add a widget\n- [ ] #901 Someone else's");

    const always = await epic('- [ ] #9 Add a widget', { editsAfterView: 99 });
    expect(await always.edit(run)).toBe('contended');
    expect(await always.body()).toContain('- [ ] #9 Add a widget\n');
    expect(await always.patches()).toBe(0);
  });
});
