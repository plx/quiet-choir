import { defineWorkflow, z } from '../../src/index.js';
import { github } from '../../src/integrations/github.js';
import { editorRoster } from './roster.js';

const verdict = z.enum(['success', 'failure', 'no-checks', 'head-moved', 'closed', 'timeout']);
const push =
  "((git diff --quiet || git commit -qam 'Fix CI') && git push) >&2 && git rev-parse HEAD";
export default defineWorkflow({
  name: 'ci-gate',
  version: '1',
  roster: editorRoster,
  input: z.object({ repo: z.string(), pr: z.int().positive(), rounds: z.int().min(0).max(5) }),
  output: z.object({ status: verdict.or(z.literal('stuck')), sha: z.string(), fixes: z.int() }),
  async run(ctx, { repo, pr, rounds }) {
    const gh = github(ctx, { repo });
    let sha = (await gh.pr.view('head', { number: pr })).headRefOid;
    for (let fixes = 0; ; fixes++) {
      // Keyed by head SHA: a resume replays this verdict, and a pushed fix waits under a new ID.
      const bound = { pr, sha, timeoutMs: 3_600_000, staleGraceMs: 120_000 };
      const ci = await gh.waitChecks(ctx.id('ci', sha), bound);
      if (ci.status !== 'failure' || fixes === rounds) return { status: ci.status, sha, fixes };
      const failed = ci.failed.map((check) => check.name).join(', ');
      const prompt = `CI failed on ${sha}: ${failed}. Fix the cause. Do not commit.`;
      await ctx.roster.Editor.text(ctx.id('fix', sha), { prompt });
      const pushed = await ctx.exec(ctx.id('push', sha), { shell: push }, { overflow: 'fail' });
      if (pushed.stdout.trim() === sha) return { status: 'stuck', sha, fixes: fixes + 1 };
      sha = pushed.stdout.trim();
    }
  },
});
