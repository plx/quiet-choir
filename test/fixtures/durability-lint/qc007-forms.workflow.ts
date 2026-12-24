/* eslint-disable @typescript-eslint/no-base-to-string, @typescript-eslint/restrict-plus-operands, @typescript-eslint/restrict-template-expressions --
   These rules see the same hazard, but workflow authors do not run them. */
import { defineWorkflow, type CapturedOutput, z } from '../../../src/index.js';
import * as std from '../../../src/std/index.js';

// A helper is judged by the type of its own parameter.
function shown(label: string, stream: CapturedOutput): string {
  return label + stream;
}

// A tag function gets the stream itself.
function lengths(parts: TemplateStringsArray, ...streams: CapturedOutput[]): string {
  return streams.map((stream) => std.text.excerpt(stream)).join(parts[0]);
}

export default defineWorkflow({
  name: 'durability-stream-text-forms',
  version: '1',
  input: z.object({}),
  output: z.string(),
  async run(ctx) {
    const big = await ctx.exec('big', ['git', 'log', '-p'], { maxOutputBytes: 60 });
    const prompt = `Diff:\n${big.stdout}`;
    const { stdout, stderr } = await ctx.exec('head', ['git', 'diff'], { overflow: 'head' });
    let report = 'Diff:\n' + stdout + '\n';
    report += stderr;
    const settled = await ctx.exec('settled', ['git', 'status'], { onError: 'return' });
    report += `Status: ${settled.ok ? settled.value.stdout : settled.error.message}`;
    const probe = await ctx.step('probe', {
      input: {},
      schema: z.string(),
      async run(context) {
        const status = await context.exec(['git', 'status']);
        if (typeof status.stdout !== 'string') return `Cut: ${status.stdout}`;
        return `Status: ${status.stdout}`;
      },
    });

    // Clean: a call that fails instead of cutting, and streams that were rendered or checked.
    const whole = await ctx.exec('whole', ['git', 'diff'], { overflow: 'fail' });
    report += `Diff:\n${whole.stdout}` + whole.stderr;
    report += `Diff:\n${std.text.excerpt(big.stdout)}` + std.text.excerpt(stderr);
    if (typeof stdout === 'string') report += `Diff:\n${stdout}`;
    report += lengths`${stdout}${stderr}`;
    report += `Omitted: ${String(typeof big.stdout === 'string' ? 0 : big.stdout.omittedBytes)}`;
    // Clean: a type of the workflow's own.
    const own = { omittedBytes: 1, toString: () => 'own' };
    return `${prompt}${report}${probe}${shown('Log: ', stderr)}${own}`;
  },
});
