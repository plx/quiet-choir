// Step fixtures (#917): `steps` entries of a fixture file, by exact step or wait ID, stub local steps,
// file effects and polls in a dry run and give outputs that synthesis cannot make.
import { readdir } from 'node:fs/promises';
import { describe, expect, vi } from 'vitest';
import {
  defineWorkflow,
  parseHarnessFixtures,
  readRun,
  z,
  type FixtureStep,
  type WorkflowContext,
} from '../src/index.js';
import { RehearsalHarness } from '../src/workflow/loader/rehearsal.js';
import { it, type RunScope } from './setup/state-dir.js';

const Sha256 = z.string().regex(/^[0-9a-f]{64}$/u);
const sha = 'a'.repeat(64);

/** A dry run of `body`, as the CLI makes it, and its report. */
async function rehearse(
  body: (ctx: WorkflowContext) => Promise<unknown>,
  { cwd, stateDir, runs }: { cwd: string; stateDir: string; runs: RunScope },
  steps: Readonly<Record<string, FixtureStep>> = {},
  stubs: string[] = [],
) {
  const harness = new RehearsalHarness(
    { kind: 'fixture', config: {}, fixtures: { version: 1, calls: [], steps } },
    stubs,
  );
  const run = await runs.run(
    defineWorkflow({
      name: 'step-fixtures',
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
    },
  );
  return { run, report: harness.report(run) };
}

describe('steps entries in a dry run', () => {
  it('stub a local step, a file effect and a poll with their outputs', async ({
    cwd,
    stateDir,
    runs,
  }) => {
    const ran = vi.fn();
    const receipt = {
      path: 'a.md',
      sha256: sha,
      bytes: 3,
      previousSha256: null,
      changed: true,
    };
    const { run, report } = await rehearse(
      async (ctx) => {
        const hash = await ctx.scope('publish', () =>
          ctx.step('write', {
            input: null,
            schema: Sha256.nullable(),
            run: () => {
              ran();
              return null;
            },
          }),
        );
        const file = await ctx.writeFile('file', 'a.md', 'new');
        const poll = await ctx.poll('ci', {
          input: null,
          schema: Sha256,
          every: 1,
          timeoutMs: 1000,
          observe: () => {
            ran();
            return Promise.resolve({ done: false });
          },
        });
        return { hash, file: file.sha256, poll: poll.by === 'poll' ? poll.value : poll };
      },
      { cwd, stateDir, runs },
      {
        'publish/write': { output: sha },
        file: { output: receipt },
        ci: { output: sha },
        write: { output: null },
      },
      // The entry wins over the pattern, whose synthesis would fail.
      ['publish/*'],
    );
    expect(run.output).toEqual({ hash: sha, file: sha, poll: sha });
    expect(ran).not.toHaveBeenCalled();
    expect(await readdir(cwd)).not.toContain('a.md');
    expect(report.stubbedSteps).toEqual(['publish/write', 'file', 'ci']);
    expect(report.staleStepFixtures).toEqual(['write']);
    expect(report.warnings).toContainEqual(
      expect.stringMatching(/^Step fixture entries write stubbed no local step/u),
    );
  });

  it('fail the step when the output does not match its schema', async ({ cwd, stateDir, runs }) => {
    await expect(
      rehearse(
        (ctx) => ctx.step('write', { input: null, schema: Sha256, run: () => sha }),
        { cwd, stateDir, runs },
        {
          write: { output: 'short' },
        },
      ),
    ).rejects.toThrow('must match pattern');
    const step = (await readRun({ stateDir: stateDir, runId: 'dry' })).steps['write'];
    expect(step).toMatchObject({ status: 'failed', attemptHistory: [{ errorKind: 'schema' }] });
  });
});

it.for<[string, (ctx: WorkflowContext) => Promise<unknown>]>([
  ['calls', (ctx) => ctx.claude.value('gap', { prompt: 'x', schema: z.object({ hash: Sha256 }) })],
  ['exec', (ctx) => ctx.exec.json('gap', ['tool'], { schema: z.object({ hash: Sha256 }) })],
  [
    'steps',
    (ctx) =>
      ctx.step('gap', {
        input: null,
        schema: z.object({ hash: Sha256 }),
        run: () => ({ hash: sha }),
      }),
  ],
])(
  'a synthesis gap names the section %s that can fill it',
  async ([section, body], { cwd, stateDir, runs }) => {
    await expect(rehearse(body, { cwd, stateDir, runs }, {}, ['gap'])).rejects.toThrow(
      `Step gap at JSON pointer "/hash": Invalid string: must match pattern /^[0-9a-f]{64}$/. Supply its output under "${section}" in a fixture file.`,
    );
  },
);

describe('parseHarnessFixtures steps', () => {
  const parse = (steps: string) =>
    parseHarnessFixtures(JSON.parse(`{"version":1,"calls":[],"steps":${steps}}`));

  it('takes any JSON output by exact step ID', () => {
    const steps = { 'a/b/0': { output: null }, c: { output: { d: [1] } } };
    expect(parse(JSON.stringify(steps)).steps).toEqual(steps);
  });

  it.for([
    ['a glob', '{"write/*":{"output":null}}'],
    ['the key __proto__', '{"__proto__":{"output":null}}'],
    ['an entry without an output', '{"write":{}}'],
    ['another field', '{"write":{"output":null,"error":"no"}}'],
  ] as const)('refuses %s', ([, steps]) => {
    expect(() => parse(steps)).toThrow();
  });
});
