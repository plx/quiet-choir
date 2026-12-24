// One agent call that reports, for `test/saved-report.test.ts` and the engine that it kills
// (`test/saved-report-child.mjs`). Only effects whose identity does not hash a callback, because the
// two processes compile this file differently.
import { join } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import {
  CliHarness,
  defineWorkflow,
  NodeProcessRunner,
  z,
  type JsonValue,
  type RunOptions,
  type WorkflowDefinition,
} from '../src/index.js';

/** What both processes need to know, as JSON. */
export interface Scenario {
  readonly program: 'claude' | 'codex';
  /** The turns of the fake agent in `test/bin/report-agent.mjs`. */
  readonly turns: readonly JsonValue[];
  /** Where the fake agent writes a line when it starts, and one per report. */
  readonly log: string;
  readonly stateDir: string;
  readonly cwd: string;
  /** Omitted for a call in the run's own directory. */
  readonly checkout?: 'fresh' | 'read' | 'handle';
  /** The turns of a second call that wants the same handle at the same time. */
  readonly rival?: readonly JsonValue[];
}

const binary = fileURLToPath(new URL('./bin/report-agent.mjs', import.meta.url));

export const runId = 'saved';
/** The rule that `strict` adds is a refinement, so it is in no JSON Schema and no identity. */
export const answer = (strict: boolean): z.ZodType<{ id: string }> =>
  z.object({ id: strict ? z.string().refine((id) => id === 'T1', 'not T1') : z.string() });

export function savedReportWorkflow(
  { program, turns, log, checkout, rival }: Scenario,
  strict = true,
): WorkflowDefinition<null, JsonValue> {
  return defineWorkflow({
    name: runId,
    version: '1',
    input: z.null(),
    output: z.json(),
    worktrees: {
      // What a run prepares must stay out of the snapshot, also when only a later one captures it.
      setup: async ({ path }) => {
        await writeFile(join(path, 'prepared.secret'), 'x');
        await writeFile(join(path, 'tracked.txt'), 'changed by setup');
      },
    },
    run: async (ctx) => {
      const handle = checkout === 'handle' ? await ctx.worktree('shared') : undefined;
      const agent = (turns: readonly JsonValue[]) => ({
        QUIET_CHOIR_FAKE_AGENT: JSON.stringify({ program, turns, log, stuck: true }),
      });
      const call = {
        prompt: 'Work.',
        schema: answer(strict),
        answerBy: 'report' as const,
        env: agent(turns),
        // Any selection gives a result with a change, which the type `true` stands for here.
        worktree: (handle ?? (checkout === 'read' ? { access: 'read' } : true)) as true,
      };
      const { worktree, ...inPlace } = call;
      if (checkout === undefined) {
        const { output } = await (program === 'claude'
          ? ctx.claude.object('call', inPlace)
          : ctx.codex.object('call', inPlace));
        return { output, files: null };
      }
      const work = (id: string, env = call.env) =>
        program === 'claude'
          ? ctx.claude.object(id, { ...inPlace, env, worktree })
          : ctx.codex.object(id, { ...inPlace, env, worktree, sandbox: 'workspace-write' });
      const [result, second] = await Promise.all([
        work('call'),
        ...(rival ? [work('rival', agent(rival))] : []),
      ]);
      return z.json().parse({
        output: result.output,
        files: result.worktree.files,
        ...(second ? { rival: second.worktree.files } : {}),
      });
    },
  });
}

export function savedReportOptions({ stateDir, cwd }: Scenario): RunOptions {
  return {
    input: null,
    runId,
    stateDir,
    cwd,
    harness: new CliHarness({ claudeBinary: binary, codexBinary: binary, killGraceMs: 50 }),
    processRunner: new NodeProcessRunner(),
    worktrees: { root: join(stateDir, '..', 'worktrees') },
  };
}
