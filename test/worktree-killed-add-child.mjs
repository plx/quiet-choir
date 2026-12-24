// A run in a process of its own for test/worktree-killed-add.test.ts, which holds its
// `git worktree add` and can kill this process meanwhile.
import { defineWorkflow, NodeProcessRunner, runWorkflow, z } from '../src/index.ts';

const [stateDir, cwd, root] = process.argv.slice(2);
await runWorkflow(
  defineWorkflow({
    name: 'live',
    version: '1',
    input: z.null(),
    output: z.string(),
    async run(ctx) {
      const tree = await ctx.worktree('tree');
      return (await ctx.exec('read', ['cat', 'file.txt'], { worktree: tree })).stdout;
    },
  }),
  {
    runId: 'live',
    stateDir,
    cwd,
    input: null,
    processRunner: new NodeProcessRunner(),
    worktrees: { root, keep: 'all' },
  },
);
