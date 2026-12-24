// One agent call whose program keeps its conversation, for `test/continued-sessions.test.ts` and the
// engine that it kills (`test/continued-session-child.mjs`).
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CliHarness,
  defineWorkflow,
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
  /** A call without a schema gives text. */
  readonly answer?: 'report' | 'native' | 'text';
  readonly prompt?: string;
  readonly retry?: AgentRetryPolicy;
  readonly onError?: 'return';
  /** The program finds its home in the environment of the run, and not in that of the call. */
  readonly inheritHome?: true;
}

export const runId = 'continued';
const binary = fileURLToPath(new URL('./bin/session-agent.mjs', import.meta.url));

/** Where the program keeps its conversations, and where it writes down how it was started. */
export const home = (root: string): string => join(root, 'home');
export const log = (root: string): string => join(root, 'log');

/** The rule is a refinement, so it is in no JSON Schema and no identity. */
export const Answer = z.object({ id: z.string().refine((id) => id === 'T1', 'not T1') });

export function continuedWorkflow(
  scenario: Scenario,
  schema: z.ZodType = Answer,
): WorkflowDefinition<null, JsonValue> {
  const { program, sessions, root, version, answer = 'report' } = scenario;
  const { retry, onError, inheritHome, prompt = 'Do the task.' } = scenario;
  return defineWorkflow({
    name: runId,
    version: '1',
    input: z.null(),
    output: z.json(),
    run: async (ctx) => {
      const options = {
        prompt,
        env: {
          ...(inheritHome ? {} : { CLAUDE_CONFIG_DIR: home(root), CODEX_HOME: home(root) }),
          QUIET_CHOIR_FAKE_SESSIONS: JSON.stringify({ program, sessions, log: log(root), version }),
        },
        ...(answer === 'text' ? {} : { schema, answerBy: answer }),
        ...(retry === undefined ? {} : { retry }),
        ...(onError === undefined ? {} : { onError }),
      };
      // Whether there is a schema depends on the scenario, so the type cannot tell the two calls apart.
      const typed = options as typeof options & { schema: z.ZodType };
      const result: unknown = await (program === 'claude'
        ? ctx.claude.value('call', typed)
        : ctx.codex.value('call', typed));
      return z.json().parse(result);
    },
  });
}

export function continuedOptions({ root }: Scenario): RunOptions {
  return {
    input: null,
    runId,
    stateDir: join(root, 'state'),
    cwd: root,
    harness: new CliHarness({ claudeBinary: binary, codexBinary: binary, killGraceMs: 50 }),
  };
}
