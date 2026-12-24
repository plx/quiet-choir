import { defineHarness, defineRoster, defineWorkflow, z } from '../../../src/index.js';

const lens = defineHarness({
  name: 'lens',
  revision: 1,
  options: z.object({ prompt: z.string() }),
  capabilities: { structuredOutput: 'native', review: 'native' },
  access: () => 'read',
});
const roster = defineRoster({
  Native: { harness: 'codex', effort: 'high' },
  Claude: { harness: 'claude', effort: 'high' },
});
const main = { target: { base: 'origin/main' } };

// A harness's own review (ADR 0072) is an effect on every client that has one.
export default defineWorkflow({
  name: 'durability-review-calls',
  version: '1',
  input: z.object({ items: z.array(z.string()) }),
  output: z.null(),
  roster,
  harnesses: [lens],
  async run(ctx, input) {
    const bound = ctx.codex.bind({ effort: 'low' });
    // Discarded promises: a raw client, a bound agent, a roster entry and a registered harness.
    void ctx.codex.review('raw', main);
    void bound.review('bound', main);
    void ctx.roster.Native.review('entry', main);
    void ctx.agent('lens').review('lens', main);
    void ctx.claude.review('claude', main);
    void ctx.roster.Claude.review('claude-entry', main);
    // Inside a step's callback.
    await ctx.step('outer', {
      input: {},
      schema: z.null(),
      run: async () => {
        await ctx.codex.review('nested', main);
        await bound.review('nested-bound', main);
        await ctx.roster.Native.review('nested-entry', main);
        return null;
      },
    });
    // A literal ID in a loop, and one reused by another agent.
    for (const commit of input.items) await ctx.codex.review('each', { target: { commit } });
    for (const commit of input.items) await bound.review('each-bound', { target: { commit } });
    for (const commit of input.items)
      await ctx.roster.Native.review('each-entry', { target: { commit } });
    await ctx.codex.text('one', { prompt: 'x' });
    await ctx.roster.Native.review('one', main);
    // Clean: awaited, with an ID for each commit.
    for (const commit of input.items)
      await ctx.roster.Native.review(ctx.id('review', commit), { target: { commit } });
    return null;
  },
});
