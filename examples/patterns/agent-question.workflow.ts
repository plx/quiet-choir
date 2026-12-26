import { defineWorkflow, z } from '../../src/index.js';
import * as std from '../../src/std/index.js';
import { readerRoster } from './roster.js';

const line = z.string().regex(/^(?=.*\S).{1,1024}$/u, 'must be one line, at most 1024 long');
const Plan = z.object({ kind: z.literal('plan'), steps: z.array(z.string()) });
const Question = z.object({ kind: z.literal('question'), question: line, findings: z.string() });
const Reply = z.discriminatedUnion('kind', [Plan, Question]);

export default defineWorkflow({
  name: 'agent-question',
  version: '1',
  roster: readerRoster,
  input: z.object({ task: z.string(), questions: z.int().min(0).max(10) }),
  output: Plan,
  async run(ctx, { task, questions }) {
    let prompt = `Plan this change: ${task}\nIf only the owner can decide something, ask.`;
    for (let asked = 0; ; asked++) {
      const reply = await ctx.roster.Reader.value(ctx.id('plan', asked), { prompt, schema: Reply });
      if (reply.kind === 'plan') return reply;
      const { question, findings } = reply;
      if (asked === questions) throw new Error(`Still open: ${question}`);
      const details = std.text.clip(findings, 16_000);
      const ask = { prompt: question, details, schema: z.string().min(1) };
      const answer = await ctx.ask(ctx.id('question', asked), ask);
      prompt += `\n\n${findings}\nQuestion: ${question}\nAnswer: ${answer}`;
    }
  },
});
