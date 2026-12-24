import { defineWorkflow, z } from '../../src/index.js';
import * as std from '../../src/std/index.js';
import { reviewRoster } from './roster.js';

const Plan = z.object({ draft: z.array(z.string()) });

export default defineWorkflow({
  name: 'typed-revise',
  version: '1',
  roster: reviewRoster,
  input: Plan.extend({ rounds: z.int().min(1).max(10) }),
  output: Plan.extend({ approved: z.boolean(), status: z.enum(['complete', 'degraded']) }),
  run(ctx, input) {
    const { Reviewer, Writer } = ctx.roster;
    return std.flow.untilApproved(ctx, {
      ...input,
      id: 'plan',
      review(draft) {
        const prompt = `Which work do these tasks miss?\n${JSON.stringify(draft)}`;
        return Reviewer.value('review', { prompt, schema: std.types.Critique, onError: 'return' });
      },
      approved: ({ issues }) => issues.length === 0,
      async revise(draft, { issues }) {
        const prompt = `Write only the missing tasks:\n${JSON.stringify(issues)}`;
        const added = await Writer.value('revise', { prompt, schema: Plan, onError: 'return' });
        return added.ok ? { ok: true, value: [...draft, ...added.value.draft] } : added;
      },
    });
  },
});
