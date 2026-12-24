// What a dry run reports about the result that the run returned: the result has keys beside those of
// the record, and they are not fields of a newer build (#949).
import { describe, expect } from 'vitest';
import { defineWorkflow, z, type RunOptions, type WorkflowContext } from '../src/index.js';
import { RehearsalHarness } from '../src/workflow/loader/rehearsal.js';
import { it, type RunScope } from './setup/state-dir.js';

/** A dry run of `body`, as the CLI makes it, and its report. */
async function rehearse(
  body: (ctx: WorkflowContext) => Promise<unknown>,
  { cwd, stateDir, runs }: { cwd: string; stateDir: string; runs: RunScope },
  options: Partial<RunOptions> = {},
) {
  const harness = new RehearsalHarness({ kind: 'cli', config: {} });
  const run = await runs.run(
    defineWorkflow({
      name: 'report',
      version: '1',
      input: z.null(),
      output: z.unknown(),
      run: body,
    }),
    {
      runId: 'dry',
      cwd,
      stateDir,
      input: null,
      harness,
      rehearsal: harness.hooks,
      execRunner: harness.processRunner,
      ...options,
    },
  );
  return { run, summary: harness.report(run).summary };
}

describe('the summary of a dry run', () => {
  it('has no warning about its own record when the run stops at a question', async ({
    cwd,
    stateDir,
    runs,
  }) => {
    const { run, summary } = await rehearse(
      (ctx) => ctx.ask('gate', { prompt: 'Go?', schema: z.boolean() }),
      { cwd, stateDir, runs },
    );
    expect(run).toHaveProperty('pending');
    expect(run).toHaveProperty('resumeCommand');
    expect(summary).toMatchObject({
      status: 'suspended',
      steps: [{ id: 'gate', status: 'waiting' }],
      warnings: [],
    });
  });

  it('has only the warnings of the run when a completed one has some', async ({
    cwd,
    stateDir,
    runs,
  }) => {
    const { run, summary } = await rehearse(
      async (ctx) => (await ctx.codex.text('call', { prompt: 'x' })).output,
      { cwd, stateDir, runs },
      { maxRunCostUsd: 1 },
    );
    expect(run.warnings).toHaveLength(1);
    expect(summary).toMatchObject({ status: 'completed', warnings: run.warnings });
  });
});
