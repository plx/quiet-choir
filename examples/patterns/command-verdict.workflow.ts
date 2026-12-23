import { defineWorkflow, z } from '../../src/index.js';

export default defineWorkflow({
  name: 'command-verdict',
  version: '1',
  input: z.object({ argv: z.tuple([z.string().min(1)], z.string()) }),
  output: z.object({
    verdict: z.enum(['green', 'red', 'not-run']),
    code: z.number().nullable(),
  }),
  async run(ctx, input) {
    const result = await ctx.exec('prove', input.argv, { onError: 'return' });
    if (result.ok) return { verdict: 'green', code: result.value.code };
    if (result.error.started === false) return { verdict: 'not-run', code: null };
    return { verdict: 'red', code: result.error.code ?? null };
  },
});
