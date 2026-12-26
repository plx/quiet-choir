// One agent call whose program keeps its conversation, for `test/continued-sessions.test.ts`,
// `test/continued-worktrees.test.ts` and the engine that they kill (`test/continued-session-child.mjs`).
import { appendFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CliHarness,
  defineWorkflow,
  NodeProcessRunner,
  z,
  type AgentRetryPolicy,
  type JsonValue,
  type RunOptions,
  type WorkflowDefinition,
} from '../src/index.js';

/** What both processes need to know, as JSON. */
export interface Scenario {
  readonly program: 'claude' | 'codex';
  /** The turns of each attempt of the fake agent in `test/bin/session-agent.mjs`. */
  readonly sessions: readonly (readonly JsonValue[])[];
  /** The test's own directory; the program's home and the log are in it. */
  readonly root: string;
  readonly version?: string;
  /** By default a call with a schema reports. A call without one gives text. */
  readonly answer?: 'report' | 'native' | 'text';
  readonly prompt?: string;
  readonly retry?: AgentRetryPolicy;
  readonly onError?: 'return';
  /** The program finds its home in the environment of the run, and not in that of the call. */
  readonly inheritHome?: true;
  /** Codex works in a home of its own. */
  readonly instructions?: 'none';
  /** The call's checkout, of the repository in `root`; the output then says what it changed. */
  readonly worktree?: 'fresh' | 'read' | 'handle';
  /** The directory of the call, from that of the run. */
  readonly cwd?: string;
  /** Whether a hook prepares new checkouts, beside `setup`. */
  readonly hook?: true;
  readonly keep?: 'all' | 'failed' | 'none';
}

export const runId = 'continued';
const binary = fileURLToPath(new URL('./bin/session-agent.mjs', import.meta.url));

/** Where the program keeps its conversations, and where it writes down how it was started. */
export const home = (root: string): string => join(root, 'home');
export const log = (root: string): string => join(root, 'log');
export const repository = (root: string): string => join(root, 'repository');
/** One letter for each time that something prepared a checkout: `h` for the hook, `s` for `setup`. */
export const preparations = (root: string): string => join(root, 'preparations');

/** The rule is a refinement, so it is in no JSON Schema and no identity. */
export const Answer = z.object({ id: z.string().refine((id) => id === 'T1', 'not T1') });

const changed = z.object({
  output: z.json(),
  worktree: z.object({ files: z.array(z.object({ status: z.string(), path: z.string() })) }),
});

export function continuedWorkflow(
  scenario: Scenario,
  schema: z.ZodType = Answer,
): WorkflowDefinition<null, JsonValue> {
  const { program, sessions, root, version, answer } = scenario;
  const { retry, onError, inheritHome, instructions, worktree, prompt = 'Do the task.' } = scenario;
  const { cwd } = scenario;
  return defineWorkflow({
    name: runId,
    version: '1',
    input: z.null(),
    output: z.json(),
    worktrees: {
      // Git does not ignore this file, and must not take it for the agent's.
      setup: async ({ path }) => {
        await appendFile(join(path, 'prepared.txt'), 'x');
        await appendFile(preparations(root), 's');
      },
    },
    run: async (ctx) => {
      const options = {
        prompt,
        env: {
          ...(inheritHome ? {} : { CLAUDE_CONFIG_DIR: home(root), CODEX_HOME: home(root) }),
          QUIET_CHOIR_FAKE_SESSIONS: JSON.stringify({ program, sessions, log: log(root), version }),
        },
        ...(answer === 'text' ? {} : { schema, ...(answer && { answerBy: answer }) }),
        ...(retry === undefined ? {} : { retry }),
        ...(onError === undefined ? {} : { onError }),
        ...(cwd === undefined ? {} : { cwd }),
      };
      // Whether there is a schema depends on the scenario, so the type cannot tell the two calls apart.
      const typed = options as typeof options & { schema: z.ZodType };
      const codex = { ...typed, ...(instructions === undefined ? {} : { instructions }) };
      if (worktree !== undefined) {
        const checkout =
          worktree === 'handle'
            ? await ctx.worktree('tree')
            : worktree === 'read'
              ? ({ access: 'read' } as const)
              : true;
        const isolated: unknown = await (program === 'claude'
          ? ctx.claude.object('call', { ...typed, worktree: checkout })
          : ctx.codex.object('call', { ...codex, worktree: checkout }));
        const { output, worktree: change } = changed.parse(isolated);
        return { output, files: change.files.map((file) => `${file.status} ${file.path}`) };
      }
      const result: unknown = await (program === 'claude'
        ? ctx.claude.value('call', typed)
        : ctx.codex.value('call', codex));
      return z.json().parse(result);
    },
  });
}

export function continuedOptions({ root, worktree, hook, keep }: Scenario): RunOptions {
  return {
    input: null,
    runId,
    stateDir: join(root, 'state'),
    cwd: worktree === undefined ? root : repository(root),
    processRunner: new NodeProcessRunner(),
    worktrees: { root: join(root, 'worktrees'), ...(keep === undefined ? {} : { keep }) },
    ...(hook === undefined
      ? {}
      : {
          hooks: {
            'worktree.created': `printf h >> '${preparations(root)}'; mkdir deps; touch deps/x`,
          },
        }),
    harness: new CliHarness({ claudeBinary: binary, codexBinary: binary, killGraceMs: 50 }),
  };
}
