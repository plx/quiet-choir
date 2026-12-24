import { cp, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, expect, it } from 'vitest';

import {
  defineWorkflow,
  NodeProcessRunner,
  readRun,
  runWorkflow,
  writeAnswer,
  z,
  type WorkflowContext,
  type WorkflowEvent,
} from '../src/index.js';
import { legacyRunPath, runDirectory } from '../src/workflow/runtime/paths.js';

let root: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'choir-key-order-')));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const unsorted = { z: 1, a: 2 };
const numbers = z.record(z.string(), z.number());
const node = (script: string) => [process.execPath, '-e', script] as const;
const fail = (): never => {
  throw new Error('no');
};

const recordChild = defineWorkflow({
  name: 'record-child',
  version: '1',
  input: z.null(),
  output: numbers,
  run: () => Promise.resolve(unsorted),
});
const objectChild = defineWorkflow({
  name: 'object-child',
  version: '1',
  input: z.null(),
  output: z.object({ z: z.number(), a: z.number() }),
  run: () => Promise.resolve(unsorted),
});
const jsonChild = defineWorkflow({
  name: 'json-child',
  version: '1',
  input: z.null(),
  output: z.json(),
  run: () => Promise.resolve(unsorted),
});
const failingChild = defineWorkflow({
  name: 'failing-child',
  version: '1',
  input: z.null(),
  output: z.null(),
  run: fail,
});
const children = [recordChild, objectChild, jsonChild, failingChild];

const settled = { onError: 'return' } as const;
const poll = { input: null, every: 10, timeoutMs: 60_000 };
const sorted = '{"a":2,"z":1}';
const built = '{"z":1,"a":2}';

/** A call, and the text its result prints as: always the order that a resume has read so far. */
const cases: Record<
  string,
  { call: (ctx: WorkflowContext) => Promise<unknown>; text: string | RegExp }
> = {
  'a settled z.record child': {
    call: (ctx) => ctx.workflow('call', recordChild, null, settled),
    text: `{"ok":true,"value":${sorted}}`,
  },
  'a settled z.object child': {
    call: (ctx) => ctx.workflow('call', objectChild, null, settled),
    text: `{"ok":true,"value":${sorted}}`,
  },
  'a settled z.json child': {
    call: (ctx) => ctx.workflow('call', jsonChild, null, settled),
    text: `{"ok":true,"value":${sorted}}`,
  },
  'a settled child failure': {
    call: (ctx) => ctx.workflow('call', failingChild, null, settled),
    text: '{"ok":false,"error":{"message":"no","kind":"unknown","attempts":1,"stepId":null}}',
  },
  'a child': {
    call: (ctx) => ctx.workflow('call', recordChild, null),
    text: built,
  },
  'a z.record poll value': {
    call: (ctx) =>
      ctx.poll('call', {
        ...poll,
        schema: numbers,
        observe: () => Promise.resolve({ done: true, value: unsorted }),
      }),
    text: /^\{"by":"poll","value":\{"a":2,"z":1\},"at":\d+,"checks":1\}$/u,
  },
  'a z.object poll value': {
    call: (ctx) =>
      ctx.poll('call', {
        ...poll,
        schema: z.object({ z: z.number(), a: z.number() }),
        observe: () => Promise.resolve({ done: true, value: unsorted }),
      }),
    text: /^\{"by":"poll","value":\{"z":1,"a":2\},"at":\d+,"checks":1\}$/u,
  },
  'the note of a poll that reached its deadline': {
    call: (ctx) =>
      ctx.poll('call', {
        ...poll,
        timeoutMs: 50,
        schema: z.null(),
        observe: () => Promise.resolve({ done: false, note: unsorted }),
      }),
    text: /^\{"by":"deadline","at":\d+,"note":(?:null|\{"a":2,"z":1\})\}$/u,
  },
  'an answer whose schema fills in a default': {
    call: (ctx) =>
      ctx.ask('call', {
        prompt: 'Which?',
        subject: null,
        schema: z.object({ limits: numbers.default(unsorted) }),
      }),
    text: `{"limits":${sorted}}`,
  },
  'a step': {
    call: (ctx) => ctx.step('call', { input: null, schema: numbers, run: () => unsorted }),
    text: sorted,
  },
  'a settled step failure': {
    call: (ctx) => ctx.step('call', { input: null, schema: z.null(), ...settled, run: fail }),
    text: '{"ok":false,"error":{"attempts":1,"kind":"unknown","message":"no"}}',
  },
  'a settled command failure': {
    call: (ctx) => ctx.exec('call', node('process.exit(3)'), settled),
    text: /^\{"ok":false,"error":\{"attempts":1,"code":3,"durationMs":/u,
  },
  'a settled exec.json failure': {
    call: (ctx) =>
      ctx.exec.json('call', node(`console.log('${built}');process.exitCode=3`), {
        schema: z.json(),
        ...settled,
      }),
    text: /"parsed":\{"a":2,"z":1\}/u,
  },
  'a settled file failure': {
    call: (ctx) => ctx.readFile('call', 'missing.txt', settled),
    text: /^\{"ok":false,"error":\{"attempts":1,"kind":"unknown","message":/u,
  },
  'a settled map': {
    call: (ctx) =>
      ctx.map('call', [1], { concurrency: 1, ...settled }, () => Promise.resolve(unsorted)),
    text: `[{"ok":true,"value":${sorted}}]`,
  },
  'a settled map failure': {
    call: (ctx) =>
      ctx.map('call', [1], { concurrency: 1, ...settled }, () => Promise.reject(new Error('no'))),
    text: '[{"ok":false,"error":{"message":"no","kind":"unknown","attempts":1,"stepId":null}}]',
  },
};

it.each(Object.entries(cases))(
  'prints %s in the same key order on a first run, a resume, and a resume after a kill',
  async (_name, { call, text }) => {
    const stateDir = join(root, 'state');
    const killed = join(root, 'killed');
    const printed: string[] = [];
    let first = true;
    const definition = defineWorkflow({
      name: 'order',
      version: '1',
      input: z.null(),
      output: z.null(),
      children,
      run: async (ctx) => {
        printed.push(JSON.stringify(await call(ctx)));
        await ctx.step('tail', {
          input: null,
          schema: z.null(),
          run: async () => {
            if (!first) return null;
            // What a process that is killed here leaves: results that only the journal holds.
            await cp(stateDir, killed, { recursive: true });
            throw new Error('tail');
          },
        });
        return null;
      },
    });
    const answers: Promise<unknown>[] = [];
    const options = {
      runId: 'order',
      input: null,
      cwd: root,
      processRunner: new NodeProcessRunner(),
      waitMode: 'block' as const,
      onEvent: (event: WorkflowEvent) => {
        if (event.type === 'wait.opened')
          answers.push(writeAnswer({ stateDir, runId: 'order', stepId: 'call', value: {} }));
      },
    };
    await expect(runWorkflow(definition, { ...options, stateDir })).rejects.toThrow('tail');
    await Promise.all(answers);
    first = false;
    await runWorkflow(definition, { ...options, stateDir, resume: true });
    for (const lock of [
      join(runDirectory(killed, 'order'), 'lock'),
      `${legacyRunPath(killed, 'order')}.lock`,
    ])
      await rm(lock, { recursive: true });
    await runWorkflow(definition, { ...options, stateDir: killed, resume: true });

    expect(printed).toHaveLength(3);
    expect(new Set(printed).size, printed.join('\n')).toBe(1);
    expect(printed[0]).toMatch(text);
  },
);

it('does not complete a wait with a value that its schema would refuse on a resume', async () => {
  const stateDir = join(root, 'state');
  const definition = defineWorkflow({
    name: 'unreadable',
    version: '1',
    input: z.null(),
    output: z.unknown(),
    run: (ctx) =>
      ctx.poll('call', {
        ...poll,
        schema: z
          .string()
          .overwrite((text) => `${text}!`)
          .max(3),
        observe: () => Promise.resolve({ done: true, value: 'ok' }),
      }),
  });
  await expect(runWorkflow(definition, { stateDir, runId: 'order', input: null })).rejects.toThrow(
    '<=3 characters',
  );
  expect((await readRun({ stateDir, runId: 'order' })).steps['call']).toMatchObject({
    status: 'waiting',
    output: null,
  });
});
