import { defineWorkflow, z } from '../../../src/index.js';

const text = { input: {}, schema: z.string(), run: () => 'value' };

// QC005 on views and agents in let and var, which count only while they keep their first value.
/* eslint-disable no-var, prefer-const */
export default defineWorkflow({
  name: 'durability-qc005-let-views',
  version: '1',
  input: z.object({ items: z.array(z.string()) }),
  output: z.null(),
  async run(ctx, input) {
    // A let view, a var view and a let agent that nothing writes again.
    let a = ctx.within('a');
    await a.step('same', text);
    await a.step('same', text);
    var b = ctx.within('b');
    for (const item of input.items) await b.step('each', { ...text, input: item });
    let agent = ctx.claude.bind({ model: 'opus' });
    await agent.text('agent', { prompt: 'x' });
    await agent.text('agent', { prompt: 'x' });

    // Clean: unrelated let views with the same ID.
    let c = ctx.within('c');
    let d = ctx.within('d');
    await c.step('same', text);
    await d.step('same', text);
    {
      // Clean: another variable with the name of a view that is written does not count, and this
      // one is written.
      let a = ctx.within('a2');
      await a.step('same', text);
      a = ctx.within('a3');
      await a.step('same', text);
    }
    // Clean, because the variable can hold another view: a plain, a logical and three
    // destructuring assignments, a for-of target, a second var declaration and a variable without
    // an initializer.
    let e = ctx.within('e');
    await e.step('same', text);
    e = ctx.within('e2');
    await e.step('same', text);
    let f = ctx.within('f') as typeof ctx | undefined;
    await f?.step('same', text);
    f &&= ctx.within('f2');
    await f?.step('same', text);
    let h = ctx.within('h');
    let i = ctx.within('i');
    let j = ctx.within('j');
    await Promise.all([h.step('same', text), i.step('same', text), j.step('same', text)]);
    [h] = [ctx.within('h2')];
    ({ i } = { i: ctx.within('i2') });
    ({ k: [j = ctx] = [] } = { k: [ctx.within('j2')] });
    await Promise.all([h.step('same', text), i.step('same', text), j.step('same', text)]);
    let l = ctx.within('l');
    await l.step('same', text);
    for (l of [ctx.within('l2')]) await l.step('other', text);
    await l.step('same', text);
    var m = ctx.within('m');
    await m.step('same', text);
    var m = ctx.within('m2');
    await m.step('same', text);
    let n;
    n = ctx.within('n');
    await n.step('same', text);
    n = ctx.within('n2');
    await n.step('same', text);
    return null;
  },
});
