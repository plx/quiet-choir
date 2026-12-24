import { defineRoster, defineWorkflow, z } from '../../../src/index.js';
import type { WorkflowContext } from '../../../src/index.js';
import { inScope, timed } from './support/package.js';

const text = { input: {}, schema: z.string(), run: () => 'value' };
const ask = { prompt: 'x' };
const roster = defineRoster({
  Reviewer: { harness: 'claude', model: 'opus' },
  Mechanic: { harness: 'codex' },
});

// QC005 in functions inside a workflow body: which of them share the namespace of that body.
export default defineWorkflow({
  name: 'durability-qc005-helpers',
  version: '1',
  input: z.object({ items: z.array(z.string()), fast: z.boolean() }),
  output: z.null(),
  roster,
  async run(ctx, input) {
    const { fast, items } = input;
    const reviewer = ctx.claude.bind({ model: 'opus' });
    // (a) A helper called in the body that declares it shares its IDs, also from a callback that
    // the standard library runs, and also when a scope runs it as well.
    const called = async () => ctx.roster.Reviewer.text('called', ask);
    await called();
    await ctx.roster.Mechanic.text('called', ask);
    const mapped = async () => ctx.step('mapped', text);
    await Promise.all(items.slice(0, 1).map(async () => mapped()));
    await ctx.step('mapped', text);
    const both = async () => reviewer.text('both', ask);
    await both();
    await ctx.scope('both', both);
    await reviewer.text('both', ask);
    // (b) A function called at once, and one passed to a package.
    await (async () => ctx.step('now', text))();
    await timed(async () => ctx.step('now', text));
    await ctx.step('now', text);
    // (c) One ID twice in a function that has a namespace of its own, and once in its loop.
    const own = async () => {
      const view = ctx.within('view');
      await reviewer.text('own', ask);
      await view.step('own', text);
      await view.step('own', text);
      for (const item of items) await ctx.roster.Reviewer.text('own', { prompt: item });
    };
    await ctx.scope('own', own);
    // (d) A helper with one context parameter of its own.
    const single = async (c: WorkflowContext) => {
      await c.step('single', text);
      await c.claude.text('single', ask);
    };
    await single(ctx.within('single'));

    // Clean: helpers passed by name to scopes, phases and named maps, or called inside them.
    const plan = async () => ctx.roster.Reviewer.text('ask', ask);
    const critique = async () => ctx.roster.Reviewer.text('ask', ask);
    async function raw() {
      return ctx.claude.text('ask', ask);
    }
    const phased = async () => ctx.step('ask', text);
    const wrapped = async () => reviewer.text('ask', ask);
    await ctx.scope('plan', plan);
    await ctx.scope('critique', critique);
    await ctx.scope('raw', raw);
    await ctx.within('phased').phase('Phased', phased);
    await ctx.scope('wrapped', async () => wrapped());
    await ctx.map('asked', items, { concurrency: 2, key: (item) => item }, plan);
    await ctx.step('ask', text);
    for (const item of items) {
      const each = async () => ctx.roster.Reviewer.text('each', ask);
      await ctx.scope(ctx.id('each', item), each);
    }
    // Clean: functions that run their callback in a scope, and helpers held in an object.
    const under = async (prefix: string, body: () => Promise<unknown>) => ctx.scope(prefix, body);
    await under('u1', async () => ctx.roster.Reviewer.text('body', ask));
    await under('u2', async () => ctx.roster.Reviewer.text('body', ask));
    await inScope(ctx, 'p1', async () => ctx.roster.Reviewer.text('body', ask));
    await inScope(ctx, 'p2', async () => ctx.roster.Reviewer.text('body', ask));
    const stages = {
      first: async () => ctx.roster.Reviewer.text('stage', ask),
      second: async () => ctx.roster.Reviewer.text('stage', ask),
    };
    await ctx.scope('first', stages.first);
    await ctx.scope('second', stages.second);
    // Clean: a function that sees two contexts, both parameters or one from the body around it.
    const compare = async (left: typeof ctx, right: typeof ctx) => {
      await left.roster.Reviewer.text('review', ask);
      await right.roster.Reviewer.text('review', ask);
      await left.claude.text('raw', ask);
      await right.claude.text('raw', ask);
    };
    await compare(ctx.within('old'), ctx.within('new'));
    const mixed = async (c: WorkflowContext) => {
      await c.step('check', text);
      await reviewer.text('check', ask);
      await ctx.step('other', text);
      await c.step('other', text);
    };
    await mixed(ctx.within('mixed'));
    // Clean: a helper called in a branch that excludes the other use of the ID.
    const fallback = async () => ctx.roster.Reviewer.text('pick', ask);
    const nested = async () => {
      const inner = async () => ctx.roster.Reviewer.text('deep', ask);
      return fast ? inner() : undefined;
    };
    if (fast) await nested();
    else await ctx.step('deep', text);
    if (items.length === 0) {
      await ctx.step('pick', text);
      return null;
    }
    await fallback();
    return null;
  },
});
