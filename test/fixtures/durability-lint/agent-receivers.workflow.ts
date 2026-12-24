import { defineRoster, defineWorkflow, z } from '../../../src/index.js';
import { jevCompatible, noul } from '../../../src/integrations/decision.js';

const roster = defineRoster({
  Reviewer: { harness: 'claude', model: 'opus' },
  Mechanic: { harness: 'codex' },
  Judge: { decider: 'jev' },
});
const name = 'Mechanic';
const ask = { prompt: 'x' };
const verdict = { state: 1, questions: { ok: noul({ instructions: 'ok?' }) } };

// QC005 through roster and bound agents, which use the namespace of the context they come from.
export default defineWorkflow({
  name: 'durability-agent-receivers',
  version: '1',
  input: z.object({ items: z.array(z.string()) }),
  output: z.null(),
  roster,
  decisions: [jevCompatible({ name: 'jev', apiKeyEnv: 'JEV_KEY', defaultModel: 'jev-1' })],
  async run(ctx, input) {
    // (a) A roster agent, a decider and a raw client share the root namespace.
    await ctx.roster.Reviewer.text('one', ask);
    await ctx.roster[name].text('one', ask);
    await ctx.roster.Judge.decide('one', verdict);
    await ctx.claude.text('one', ask);
    // (b) A literal ID in a loop, twice under one literal within prefix, and under one in a loop.
    for (const item of input.items) await ctx.roster.Reviewer.text('each', { prompt: item });
    await ctx.within('p').roster.Reviewer.text('same', ask);
    await ctx.within('p').step('same', { input: {}, schema: z.null(), run: () => null });
    for (const item of input.items)
      await ctx.within('q').roster.Reviewer.text('each', { prompt: item });
    // (c) An agent held in a const, bound again, and read from a const roster.
    const reviewer = ctx.claude.bind({ model: 'opus' });
    const strict = reviewer.bind({ timeoutMs: 1_000 });
    const team = ctx.roster;
    await reviewer.text('held', ask);
    await strict.text('held', ask);
    await team.Mechanic.text('held', ask);
    // (d) An agent read from a view, and one read from an inline within, used in a loop.
    const view = ctx.within('view');
    const viewed = view.roster.Reviewer;
    await view.sleep('nap', 1);
    await viewed.text('nap', ask);
    const inline = ctx.within('inline').claude;
    for (const item of input.items) await inline.text('looped', { prompt: item });
    // (e) A decision that is not awaited.
    void ctx.roster.Judge.decide('dropped', verdict);

    // Clean: one agent under different prefixes, and in the items of a named map.
    await ctx.scope('s1', async () => reviewer.text('scoped', ask));
    await ctx.scope('s2', async () => reviewer.text('scoped', ask));
    await ctx.within('w1').roster.Mechanic.text('scoped', ask);
    await ctx.within('w2').roster.Mechanic.text('scoped', ask);
    await reviewer.text('scoped', ask);
    await ctx.map('votes', input.items, { concurrency: 2, key: (item) => item }, async () =>
      reviewer.text('scoped', ask),
    );
    // Clean: an agent read from a view follows it into the view's own scope.
    await viewed.text('verdict', ask);
    await view.scope('inner', async () => viewed.text('verdict', ask));
    // Clean: an agent under a per-item prefix, in a loop.
    for (const item of input.items) {
      const each = ctx.within(ctx.id('item', item)).roster.Reviewer;
      await each.text('fixed', ask);
    }
    // Clean, because unresolved: a destructured agent and one passed to a helper.
    const { Mechanic } = ctx.roster;
    await Mechanic.text('unknown', ask);
    await Mechanic.text('unknown', ask);
    const twice = async (agent: typeof Mechanic) => {
      await agent.text('passed', ask);
      await agent.text('passed', ask);
    };
    await twice(Mechanic);
    return null;
  },
});
