import { defineWorkflow, z } from '../../src/index.js';

/** Runs at most `size` tasks at once; the others wait in order. */
function permits(size: number) {
  const waiting: (() => void)[] = [];
  let free = size;
  return async <T>(task: () => Promise<T>): Promise<T> => {
    if (free-- <= 0) await new Promise<void>((admit) => waiting.push(admit));
    try {
      return await task();
    } finally {
      free++;
      waiting.shift()?.();
    }
  };
}
export default defineWorkflow({
  name: 'stage-limits',
  version: '1',
  input: z.object({ files: z.array(z.string()).max(12) }),
  output: z.array(z.string()),
  async run(ctx, { files }) {
    const verifying = permits(2);
    return ctx.map('file', files, { concurrency: 8 }, async (file) => {
      const defects = await ctx.claude.value('find', { prompt: `Find the defects in ${file}` });
      return verifying(() => ctx.codex.value('verify', { prompt: `Verify: ${defects}` }));
    });
  },
});
