import { createHash } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  defineWorkflow,
  readRun,
  runWorkflow,
  StepIdentityChangedError,
  z,
  type ErrorMode,
  type MergeCommitOptions,
  type ProcessRunner,
  type RunOptions,
  type StepContext,
  type WorkflowContext,
} from '../src/index.js';
import {
  choice,
  decision,
  defineDecisionProvider,
  noul,
  score,
  type DecideOptions,
  type DecisionProviderDeclaration,
} from '../src/integrations/decision.js';
import {
  codeqlReviewer,
  codexReviewer,
  github,
  parseGithubRepo,
  pullRequestViewResponseSchema,
  type GithubClient,
  type GithubWritePolicy,
} from '../src/integrations/github.js';
import { epicSnapshotRead } from '../src/integrations/github-epic-model.js';
import { digest } from '../src/workflow/runtime/json.js';
import { agentIdentity, type StepIdentity } from '../src/workflow/runtime/identity.js';
import type { HarnessDeclaration } from '../src/workflow/runtime/harness-model.js';
import { legacyAgentIdentity } from '../src/workflow/runtime/legacy-agent.js';
import { claudeDefinition } from '../src/harnesses/builtins/definitions.js';
import { assertClean, type AssertCleanOptions } from '../src/std/exec.js';

// The golden fingerprints include the cwd digest, so the cwd is fixed and never a temp directory.
const cwd = '/golden-cwd';
let stateDir: string;
beforeEach(async () => {
  stateDir = await mkdtemp(join(tmpdir(), 'choir-builtin-identity-'));
});
afterEach(async () => {
  await rm(stateDir, { recursive: true, force: true });
});

/**
 * One message for every golden, so the guidance is identical wherever a pin fails.
 * The pinned values are literal, never a snapshot that `vitest -u` could rewrite.
 */
function message(name: string): string {
  return [
    `Pinned built-in step identity changed: ${name}.`,
    `Changing it makes completed steps of existing suspended runs refuse on resume with "changed on a completed step".`,
    `Do not just update the golden: see docs/decisions/0005-step-identity-and-policy.md and the durability reference, plugins/*/quiet-choir/skills/quiet-choir/references/durability.md.`,
    `Bump a built-in's version constant (now/1, decision/1, decision/2) only for a deliberate behavior change, and record the one-time break in CHANGELOG.md.`,
  ].join('\n');
}

/** Compare against a literal value; the only assertion path for goldens in this file. */
function pinned(name: string, actual: unknown, expected: unknown): void {
  expect(actual, message(name)).toEqual(expected);
}

const workflow = (run: (ctx: WorkflowContext) => Promise<unknown>) =>
  defineWorkflow({
    name: 'builtin-identity',
    version: '1',
    input: z.null(),
    output: z.null(),
    run: async (ctx) => {
      await run(ctx);
      return null;
    },
  });
const options = (overrides: Partial<RunOptions> = {}): RunOptions => ({
  runId: 'golden',
  stateDir,
  input: null,
  fingerprint: 'golden',
  cwd,
  ...overrides,
});
function identityOf(step: { readonly identity?: StepIdentity }): StepIdentity {
  if (!step.identity) throw new Error('Step has no recorded identity.');
  return step.identity;
}
async function recorded(runId = 'golden'): Promise<Record<string, StepRecordIdentity>> {
  const run = await readRun({ stateDir, runId });
  return Object.fromEntries(
    Object.entries(run.steps).map(([id, step]) => [
      id,
      { identity: identityOf(step), fingerprint: step.fingerprint },
    ]),
  );
}
interface StepRecordIdentity {
  readonly identity: StepIdentity;
  readonly fingerprint: string;
}

const sharedComponents = {
  cwd: '57b3000557c37127e98bf8b89621d12ab3ae2669d37a5fd4b07b36486b88667e',
  kind: '0d9f50d8178cb7c5b044c4dce43f1a35c44697ac03e70407e2dda2324fa92f56',
  onError: 'a8ae35eaddff8b9970e3075d77d711798ddfa511a5391581aef83e1a8ebbf64f',
};

describe('built-in step identity', () => {
  it('pins ctx.now and decision.choose without a callback component', async () => {
    const definition = workflow(async (ctx) => {
      await ctx.now('started-at');
      await decision(ctx, () =>
        Promise.resolve({ output: { answer: 'yes', probabilities: { yes: 1, no: 0 } } }),
      ).choose('pick', { state: null, question: 'golden?', answers: ['yes', 'no'] });
    });
    await runWorkflow(definition, options());
    const steps = await recorded();
    expect(steps['started-at']?.identity).not.toHaveProperty('callback');
    expect(steps['pick']?.identity).not.toHaveProperty('callback');
    pinned('ctx.now version', steps['started-at']?.identity['version'], digest('now/1'));
    pinned('decision.choose version', steps['pick']?.identity['version'], digest('decision/1'));
    pinned(
      'decision.choose version digest',
      digest('decision/1'),
      '9877238849fe9f70252af45aaa4dc864cd4d1e18f0a6425749c9dc79c263a00c',
    );
    pinned('ctx.now', steps['started-at'], {
      identity: {
        ...sharedComponents,
        input: '74234e98afe7498fb5daf1f36ac2d78acc339464f950703b8c019892f982b90b',
        schema: '63cd27a58e68ba86d947651d017132f4047c5f4f75d0984e107921b3293f20c4',
        version: 'ef6a278dd5d8158fa3434604272b65ef77886edc6efaf60cee77ea6e6f0d8e27',
      },
      fingerprint: '9c0e758ae1e316f1da267fa93b21487ab1dda884abba2e41b30abffc3df512c7',
    });
    pinned('decision.choose', steps['pick'], {
      identity: {
        ...sharedComponents,
        input: '96b2d77790b9809ed66856eab86eb88be932e77eb6b4b66e6bf88f6ef6577f27',
        schema: '65af6e34af3412c5c937973da894109888b658664721c7adbba872792e06324a',
        version: '9877238849fe9f70252af45aaa4dc864cd4d1e18f0a6425749c9dc79c263a00c',
      },
      fingerprint: '1454bdc9114a8108a88661d30b4b66a264c445e0440b378e4981caffd11eb175',
    });
  });

  it('pins std.exec.assertClean without a callback component (#759)', async () => {
    const processRunner: ProcessRunner = {
      run: () =>
        Promise.resolve({
          code: 0,
          signal: null,
          stdout: '',
          stderr: '',
          truncated: false,
          durationMs: 1,
        }),
    };
    // Limits, retries, labels and options that change nothing.
    const same: Readonly<Record<string, AssertCleanOptions>> = {
      policy: { timeoutMs: 1_000, retry: { maxAttempts: 2 }, meta: { op: 'preflight' } },
      defaults: { allowUntracked: false, env: {}, inheritEnv: true, scrubEnv: false },
    };
    // Each of these can check another tree, or see it another way.
    const other: Readonly<Record<string, AssertCleanOptions>> = {
      tracked: { allowUntracked: true },
      nested: { cwd: 'pkg' },
      env: { env: { GIT_DIR: '/one/.git' } },
      'other-env': { env: { GIT_DIR: '/two/.git' } },
      isolated: { inheritEnv: false },
      passed: { inheritEnv: false, passEnv: ['PATH', 'GIT_DIR'] },
      scrubbed: { scrubEnv: true },
      'scrubbed-more': { scrubEnv: ['GIT_DIR'] },
    };
    const definition = workflow(async (ctx) => {
      await assertClean(ctx, 'clean');
      for (const [id, given] of Object.entries({ ...same, ...other }))
        await assertClean(ctx, id, given);
      await assertClean(ctx, 'reordered', {
        inheritEnv: false,
        passEnv: ['GIT_DIR', 'PATH', 'PATH'],
      });
    });
    await runWorkflow(definition, options({ processRunner }));
    const steps = await recorded();
    pinned('std.exec.assertClean', steps['clean'], {
      identity: {
        ...sharedComponents,
        input: '1f09ec7d32b1989a153fe8c2c54cc65eca1b52279cb71361f1bb9c32d39f2218',
        schema: '199490fad0bd9dd1925ebbce2ed02f949ef0396fcbabcd41baa5ffa3b1ea49b2',
        version: digest('assert-clean/1'),
      },
      fingerprint: '33829aaf07fb22c120af38c420caa260e17d79bdd470754ae63f852636b3d932',
    });
    for (const id of Object.keys(same)) expect(steps[id], id).toEqual(steps['clean']);
    expect(steps['reordered']).toEqual(steps['passed']);
    const distinct = ['clean', ...Object.keys(other)];
    expect(new Set(distinct.map((id) => steps[id]?.fingerprint)).size).toBe(distinct.length);
  });

  it('keeps the identity of a plain user step, captured before the change', async () => {
    const definition = workflow((ctx) =>
      ctx.step('user', { input: null, schema: z.string(), run: () => 'one' }),
    );
    await runWorkflow(definition, options());
    pinned('plain user ctx.step', (await recorded())['user'], {
      identity: {
        ...sharedComponents,
        callback: 'ca46dc0e120517c354203afe5e9d785ddc0f8d00ce9488c68e4eac0df4f09033',
        input: '74234e98afe7498fb5daf1f36ac2d78acc339464f950703b8c019892f982b90b',
        schema: '42c50030e717f64ef6435e786fcb4b3dc38968555e23764a7902b7e5032bc966',
        version: '74234e98afe7498fb5daf1f36ac2d78acc339464f950703b8c019892f982b90b',
      },
      fingerprint: '4cf8b45f2059dd887e31d9b30a0acf2749c551650d47f96c5025a42196afcc7a',
    });
  });
});

describe('ctx.decide identity (decision/2)', () => {
  const provider = (name = 'golden', revision = 1): DecisionProviderDeclaration =>
    defineDecisionProvider({
      name,
      revision,
      capabilities: {
        kinds: ['noul', 'choice', 'score'],
        maxOptions: 255,
        levels: [2, 10],
        idempotencyKey: false,
      },
      defaultModel: 'golden-latest',
      transport: () => (request) =>
        Promise.resolve({
          body: {
            model: 'golden-1',
            answers: Object.fromEntries(
              Object.entries(request.questions).map(([key, question]) => [
                key,
                question.type === 'noul'
                  ? { type: 'noul', noul: 0.5 }
                  : question.type === 'choice'
                    ? {
                        type: 'choice',
                        choice: 'a',
                        confidence: 1,
                        probabilities: Object.fromEntries(
                          Object.keys(question.options).map((option) => [
                            option,
                            option === 'a' ? 1 : 0,
                          ]),
                        ),
                      }
                    : {
                        type: 'score',
                        score: 0,
                        confidence: 1,
                        legend: question.levels,
                        probabilities: question.levels.map((_, index) => (index === 0 ? 1 : 0)),
                      },
              ]),
            ),
          },
        }),
    });
  const call: DecideOptions = {
    state: { ticket: 'golden' },
    questions: {
      team: choice({ instructions: 'Which team?', options: { a: null, b: 'B' } }),
      urgency: score({ instructions: 'How urgent?', levels: ['low', 'high'] }),
      refund: noul({ instructions: 'Refund?' }),
    },
  };
  const decided = async (
    runId: string,
    declaration: DecisionProviderDeclaration,
    change: Partial<DecideOptions> = {},
  ): Promise<StepRecordIdentity | undefined> => {
    const definition = defineWorkflow({
      name: 'builtin-identity',
      version: '1',
      input: z.null(),
      output: z.null(),
      decisions: [declaration],
      run: async (ctx) => {
        await ctx.decide('triage', { ...call, ...change });
        return null;
      },
    });
    await runWorkflow(definition, options({ runId }));
    return (await recorded(runId))['triage'];
  };

  it('pins a fixed call without a callback component', async () => {
    const step = await decided('golden', provider());
    expect(step?.identity).not.toHaveProperty('callback');
    pinned('ctx.decide version', step?.identity['version'], digest('decision/2'));
    pinned(
      'ctx.decide version digest',
      digest('decision/2'),
      '8c5619a3cbd5cdde9c8a035e6955e8f9a7ccb5ea8685ae1d7156cb7286a44fb9',
    );
    pinned('ctx.decide', step, {
      identity: {
        ...sharedComponents,
        input: '282c33ca0b75b7f0babddeec1e2a66b54906cd2f7d2deddfec0ec412f3d7f99b',
        schema: '2f55fb0354589e341ef3a708e8e69570e5cf6ae2b92919649ea0faebdad39bbd',
        version: '8c5619a3cbd5cdde9c8a035e6955e8f9a7ccb5ea8685ae1d7156cb7286a44fb9',
      },
      fingerprint: '4d0ec19631d3aff4e18faab6c0964abc734ddde852a85d980f6ed66befec84e0',
    });
  });

  it('changes with provider, revision, model, state and questions, not timeoutMs or retry', async () => {
    const base = (await decided('base', provider()))?.fingerprint;
    const variants: [string, DecisionProviderDeclaration, Partial<DecideOptions>][] = [
      ['provider', provider('other'), {}],
      ['revision', provider('golden', 2), {}],
      ['model', provider(), { model: 'golden-2' }],
      ['state', provider(), { state: { ticket: 'other' } }],
      [
        'questions',
        provider(),
        { questions: { ...call.questions, refund: noul({ instructions: 'Refund now?' }) } },
      ],
    ];
    for (const [name, declaration, change] of variants)
      expect((await decided(`changed-${name}`, declaration, change))?.fingerprint, name).not.toBe(
        base,
      );
    for (const [name, change] of [
      ['timeout', { timeoutMs: 1_000 }],
      ['retry', { retry: { maxAttempts: 3, on: ['transient'] } }],
    ] as const)
      expect((await decided(`policy-${name}`, provider(), change))?.fingerprint, name).toBe(base);
  });
});

describe('steps whose callback runs context.exec', () => {
  it('keep the plain step identity components; the command enters no identity', async () => {
    const processRunner: ProcessRunner = {
      run: () =>
        Promise.resolve({
          code: 0,
          signal: null,
          stdout: 'one',
          stderr: '',
          truncated: false,
          durationMs: 1,
        }),
    };
    const run = async (context: StepContext): Promise<string> =>
      (await context.exec(['golden', 'arg'], { overflow: 'fail' })).stdout;
    const definition = workflow((ctx) =>
      ctx.step('user', { input: null, schema: z.string(), run }),
    );
    await runWorkflow(definition, options({ processRunner }));
    const steps = await recorded();
    // The same components and values as the plain user step pinned above, except the callback
    // text; no exec summary or command component is added.
    pinned('ctx.step with context.exec', steps['user'], {
      identity: {
        ...sharedComponents,
        callback: digest(Function.prototype.toString.call(run)),
        input: '74234e98afe7498fb5daf1f36ac2d78acc339464f950703b8c019892f982b90b',
        schema: '42c50030e717f64ef6435e786fcb4b3dc38968555e23764a7902b7e5032bc966',
        version: '74234e98afe7498fb5daf1f36ac2d78acc339464f950703b8c019892f982b90b',
      },
      fingerprint: steps['user']?.fingerprint,
    });
    expect(steps['user']?.fingerprint).toBe(digest(steps['user']?.identity));
    expect(Object.keys(steps)).toEqual(['user']);
  });
});

describe('version-identified steps', () => {
  it('survives a rewritten callback, but not a version change', async () => {
    let calls = 0;
    let callback = (): string => {
      calls++;
      return 'one';
    };
    const definition = (version: string) =>
      workflow(async (ctx) => {
        await ctx.step('flagged', {
          identity: 'version',
          version,
          input: null,
          schema: z.string(),
          run: callback,
        });
        throw new Error('tail');
      });
    await expect(runWorkflow(definition('r9/1'), options())).rejects.toThrow('tail');
    const before = (await recorded())['flagged'];
    callback = () => {
      calls++;
      return 'one';
    };
    await expect(
      runWorkflow(definition('r9/1'), options({ resume: true, fingerprint: 'code-2' })),
    ).rejects.toThrow('tail');
    expect(calls).toBe(1);
    expect((await recorded())['flagged']?.fingerprint).toBe(before?.fingerprint);
    const rejected = await runWorkflow(
      definition('r9/2'),
      options({ resume: true, fingerprint: 'code-3', acceptCodeChange: true }),
    ).catch((error: unknown) => error);
    // The accepted resume's preflight refuses before the run changes (#215).
    expect(rejected).toBeInstanceOf(StepIdentityChangedError);
    expect((rejected as Error).message).toContain('version changed on a completed step');
    expect(calls).toBe(1);
  });

  it('keeps the old result of an edited callback whose version was not changed (#672)', async () => {
    const ran: string[] = [];
    const definition = (result: string) =>
      workflow(async (ctx) => {
        const seen = await ctx.step('flagged', {
          identity: 'version',
          version: 'r9/1',
          input: null,
          schema: z.string(),
          run: () => {
            ran.push(result);
            return result;
          },
        });
        throw new Error(`body saw ${seen}`);
      });
    await expect(runWorkflow(definition('old'), options())).rejects.toThrow('body saw old');
    // The documented cost: neither an accepted resume nor a fork notices the edit.
    const edited = { fingerprint: 'code-2' };
    await expect(
      runWorkflow(definition('new'), options({ ...edited, resume: true, acceptCodeChange: true })),
    ).rejects.toThrow('body saw old');
    await expect(
      runWorkflow(
        definition('new'),
        options({ ...edited, runId: 'fork', forkFrom: { runId: 'golden', reuse: 'matching' } }),
      ),
    ).rejects.toThrow('body saw old');
    // A strict resume still refuses the changed source.
    const strict = options({ fingerprint: 'code-3', resume: true });
    await expect(runWorkflow(definition('new'), strict)).rejects.not.toThrow('body saw');
    expect(ran).toEqual(['old']);
  });

  it('still hashes callback text without the flag', async () => {
    let callback = (): string => 'one';
    const definition = workflow(async (ctx) => {
      await ctx.step('plain', { version: 'r9/1', input: null, schema: z.string(), run: callback });
      throw new Error('tail');
    });
    await expect(runWorkflow(definition, options())).rejects.toThrow('tail');
    const first = (await recorded())['plain'];
    callback = () => {
      return 'one';
    };
    const rejected = await runWorkflow(
      definition,
      options({ resume: true, fingerprint: 'code-2', acceptCodeChange: true }),
    ).catch((error: unknown) => error);
    expect((rejected as Error).message).toContain('callback changed on a completed step');
    await runWorkflow(definition, options({ runId: 'other' })).catch(() => undefined);
    expect((await recorded('other'))['plain']?.fingerprint).not.toBe(first?.fingerprint);
  });

  it('rejects a missing or blank version and an unknown identity', async () => {
    const attempt = (definition: Record<string, unknown>) =>
      runWorkflow(
        workflow((ctx) =>
          ctx.step('bad', {
            input: null,
            schema: z.string(),
            run: () => 'one',
            ...definition,
          } as Parameters<WorkflowContext['step']>[1]),
        ),
        options({ runId: `bad-${Math.random().toString(36).slice(2)}` }),
      );
    for (const definition of [
      { identity: 'version' },
      { identity: 'version', version: '  ' },
      { identity: 'bogus', version: 'x/1' },
    ])
      await expect(attempt(definition)).rejects.toThrow(/Step bad: .*nonempty string version/s);
  });

  it('refuses once when a record holds the pre-change ctx.now identity', async () => {
    const definition = workflow(async (ctx) => {
      await ctx.now('started-at');
      throw new Error('tail');
    });
    await expect(runWorkflow(definition, options())).rejects.toThrow('tail');
    const run = await readRun({ stateDir, runId: 'golden' });
    const step = run.steps['started-at'];
    if (!step) throw new Error('missing step');
    const identity = {
      ...identityOf(step),
      callback: '0deb0c1a83ed22c3d02611f3770e9a8d645ca134c329bbe547889eca63d75983',
      version: digest(null),
    };
    step.identity = identity;
    step.fingerprint = digest(identity);
    const directory = join(stateDir, 'golden');
    await writeFile(join(directory, 'run.json'), `${JSON.stringify(run)}\n`);
    await writeFile(join(directory, 'journal.jsonl'), '');
    const rejected = await runWorkflow(
      definition,
      options({ resume: true, fingerprint: 'code-2', acceptCodeChange: true }),
    ).catch((error: unknown) => error);
    expect(rejected).toBeInstanceOf(StepIdentityChangedError);
    expect((rejected as Error).message).toContain('callback, version changed on a completed step');
    expect(await readFile(join(directory, 'run.json'), 'utf8')).toContain('started-at');
  });
});

describe('exec and file effect identity', () => {
  // Captured on the code before #149 added onError to these effects. Path-dependent components
  // (cwd, path) are compared against the digest of the canonical temporary path instead.
  it.each<'throw' | undefined>([undefined, 'throw'])(
    'keeps exec, exec.json, readFile and writeFile identities with onError %j',
    async (mode) => {
      const dir = await realpath(await mkdtemp(join(tmpdir(), 'choir-effect-identity-')));
      try {
        await writeFile(join(dir, 'in.txt'), 'golden');
        const processRunner: ProcessRunner = {
          run: () =>
            Promise.resolve({
              code: 0,
              signal: null,
              stdout: '{"ok":true}',
              stderr: '',
              truncated: false,
              durationMs: 1,
            }),
        };
        const onError = mode === undefined ? {} : { onError: mode };
        const effects = workflow(async (ctx) => {
          await ctx.exec('plain', ['golden', 'arg'], onError);
          await ctx.exec.json('json', ['golden', 'json'], {
            schema: z.object({ ok: z.boolean() }),
            ...onError,
          });
          await ctx.readFile('read', 'in.txt', onError);
          await ctx.writeFile('write', 'out.txt', 'golden', onError);
        });
        await runWorkflow(effects, options({ cwd: dir, processRunner }));
        const steps = await recorded();
        for (const step of Object.values(steps))
          expect(step.fingerprint).toBe(digest(step.identity));
        const exec = {
          cwd: digest(dir),
          envSha256: 'ba4b4c01512909e214270a4f23ef856ea7857d763cbab32fe7381b0dc204523d',
          inheritEnv: 'b5bea41b6c623f7c09f1bf24dcae58ebab3c0cdd90ad966bc43a45b44867e12b',
          inputSha256: 'b4b16dad390bac4c7ce42014c594fa668910b49ec1b7771a17891c187d71e0ab',
          kind: '37c9a5bba64484ff1971b80862a96916501e4624e59e717e16e7686f6f41be73',
          okExitCodes: 'd0bca111f8628137adc4c16f123496dcdd1d590d06cb5d9acd68b39fe656fb97',
        };
        pinned('ctx.exec', steps['plain']?.identity, {
          ...exec,
          command: '2b653fe7df7f2e8cff409dea7f2a72520752b094d249ba67f458e328eba208fa',
          schema: 'ff62d310ae73387abafa02c2437810c9303d006a5af94c037f5f9c0754828d1a',
          structured: 'fcbcf165908dd18a9e49f7ff27810176db8e9f63b4352213741664245224f8aa',
        });
        pinned('ctx.exec.json', steps['json']?.identity, {
          ...exec,
          command: '9ee6ad123c2ad9a7453f0366928c854f376fcf8ca9f7f3325b94fe5416b5a416',
          schema: '3100ed3d183ac9ab1eeb5b77a47021a4ca2b831f69185104c5faa7e461cb02ef',
          structured: 'b5bea41b6c623f7c09f1bf24dcae58ebab3c0cdd90ad966bc43a45b44867e12b',
        });
        pinned('ctx.readFile', steps['read']?.identity, {
          kind: '990a232f429cdef5d4722cb255c20b8a3495191448b72fc4ff9e997f7853afe9',
          path: digest(join(dir, 'in.txt')),
          schema: 'efb42a696b43c0c91707a3e3749aeb13ad7f263d66ed61f7588dc5dec74615de',
        });
        pinned('ctx.writeFile', steps['write']?.identity, {
          createOnly: 'fcbcf165908dd18a9e49f7ff27810176db8e9f63b4352213741664245224f8aa',
          ifMatch: '74234e98afe7498fb5daf1f36ac2d78acc339464f950703b8c019892f982b90b',
          kind: '090ae1ddad0ad99982b216f113b6d027089f1ffce713684d129645e78d218241',
          path: digest(join(dir, 'out.txt')),
          schema: '061958b1f65c8220a5d098d97e1da1a86cea8de07e1fea3841fa3bcfa7bcbc99',
          sha256: '41d98affbe759a061d6c1386cca894e9760e563f055732e987681fababde3b47',
        });
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );
});

describe('exec passEnv identity (#792)', () => {
  // Naming no variable leaves the identity byte-identical; names add one component, the digest of
  // the sorted list. Their values never enter it.
  it('adds a passEnv component only when names are passed, whatever their values', async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), 'choir-pass-identity-')));
    try {
      const processRunner: ProcessRunner = {
        run: () =>
          Promise.resolve({
            code: 0,
            signal: null,
            stdout: '',
            stderr: '',
            truncated: false,
            durationMs: 1,
          }),
      };
      const effects = workflow(async (ctx) => {
        const minimal = { inheritEnv: false } as const;
        await ctx.exec('plain', ['golden', 'arg'], minimal);
        await ctx.exec('none', ['golden', 'arg'], { ...minimal, passEnv: [] });
        await ctx.exec('names', ['golden', 'arg'], {
          ...minimal,
          passEnv: ['PATH', 'HOME', 'PATH'],
        });
        vi.stubEnv('PATH', '/elsewhere');
        await ctx.exec('moved', ['golden', 'arg'], { ...minimal, passEnv: ['HOME', 'PATH'] });
      });
      await runWorkflow(effects, options({ cwd: dir, processRunner }));
      const steps = await recorded();
      const plain = {
        cwd: digest(dir),
        envSha256: 'ba4b4c01512909e214270a4f23ef856ea7857d763cbab32fe7381b0dc204523d',
        inheritEnv: 'fcbcf165908dd18a9e49f7ff27810176db8e9f63b4352213741664245224f8aa',
        inputSha256: 'b4b16dad390bac4c7ce42014c594fa668910b49ec1b7771a17891c187d71e0ab',
        kind: '37c9a5bba64484ff1971b80862a96916501e4624e59e717e16e7686f6f41be73',
        okExitCodes: 'd0bca111f8628137adc4c16f123496dcdd1d590d06cb5d9acd68b39fe656fb97',
        command: '2b653fe7df7f2e8cff409dea7f2a72520752b094d249ba67f458e328eba208fa',
        schema: 'ff62d310ae73387abafa02c2437810c9303d006a5af94c037f5f9c0754828d1a',
        structured: 'fcbcf165908dd18a9e49f7ff27810176db8e9f63b4352213741664245224f8aa',
      };
      pinned('ctx.exec inheritEnv: false', steps['plain']?.identity, plain);
      pinned('ctx.exec passEnv: []', steps['none']?.identity, plain);
      const passed = {
        ...plain,
        passEnv: 'c722e93949e144d3d3f717c276ade642b857575c8358fbcd964a050f8848e159',
      };
      pinned('ctx.exec passEnv', steps['names']?.identity, passed);
      pinned('ctx.exec passEnv, another value', steps['moved']?.identity, passed);
    } finally {
      vi.unstubAllEnvs();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('exec scrubEnv identity (#337)', () => {
  // A disabled scrub leaves the pinned exec identity byte-identical; an enabled one adds one
  // component, the digest of the sorted extra names, so true and [] are the same identity.
  it('adds a scrubEnv component only when the scrub is enabled', async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), 'choir-scrub-identity-')));
    try {
      const processRunner: ProcessRunner = {
        run: () =>
          Promise.resolve({
            code: 0,
            signal: null,
            stdout: '',
            stderr: '',
            truncated: false,
            durationMs: 1,
          }),
      };
      const effects = workflow(async (ctx) => {
        await ctx.exec('plain', ['golden', 'arg']);
        await ctx.exec('off', ['golden', 'arg'], { scrubEnv: false });
        await ctx.exec('on', ['golden', 'arg'], { scrubEnv: true });
        await ctx.exec('empty', ['golden', 'arg'], { scrubEnv: [] });
        await ctx.exec('extra', ['golden', 'arg'], { scrubEnv: ['B_NAME', 'A_NAME', 'B_NAME'] });
      });
      await runWorkflow(effects, options({ cwd: dir, processRunner }));
      const steps = await recorded();
      const plain = {
        cwd: digest(dir),
        envSha256: 'ba4b4c01512909e214270a4f23ef856ea7857d763cbab32fe7381b0dc204523d',
        inheritEnv: 'b5bea41b6c623f7c09f1bf24dcae58ebab3c0cdd90ad966bc43a45b44867e12b',
        inputSha256: 'b4b16dad390bac4c7ce42014c594fa668910b49ec1b7771a17891c187d71e0ab',
        kind: '37c9a5bba64484ff1971b80862a96916501e4624e59e717e16e7686f6f41be73',
        okExitCodes: 'd0bca111f8628137adc4c16f123496dcdd1d590d06cb5d9acd68b39fe656fb97',
        command: '2b653fe7df7f2e8cff409dea7f2a72520752b094d249ba67f458e328eba208fa',
        schema: 'ff62d310ae73387abafa02c2437810c9303d006a5af94c037f5f9c0754828d1a',
        structured: 'fcbcf165908dd18a9e49f7ff27810176db8e9f63b4352213741664245224f8aa',
      };
      pinned('ctx.exec', steps['plain']?.identity, plain);
      pinned('ctx.exec scrubEnv: false', steps['off']?.identity, plain);
      const enabled = {
        ...plain,
        scrubEnv: '4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945',
      };
      pinned('ctx.exec scrubEnv: true', steps['on']?.identity, enabled);
      pinned('ctx.exec scrubEnv: []', steps['empty']?.identity, enabled);
      pinned('ctx.exec scrubEnv extras', steps['extra']?.identity, {
        ...plain,
        scrubEnv: '7b431bc8f13f6a05a8cb52ab116b54a32ca7d7bc5101fec8cb171e325d15818a',
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('quiet-choir/github read identity', () => {
  // Every gh call fails, so each read fails after recording its identity.
  const processRunner: ProcessRunner = {
    run: () =>
      Promise.resolve({
        code: 2,
        signal: null,
        stdout: '',
        stderr: 'gh: golden',
        truncated: false,
        durationMs: 1,
      }),
  };
  const reads: Readonly<Record<string, (gh: GithubClient) => Promise<unknown>>> = {
    'repo.info': (gh) => gh.repo.info('read'),
    'pr.view': (gh) => gh.pr.view('read', { number: 7 }),
    'pr.list': (gh) => gh.pr.list('read', { base: 'main' }),
    'pr.reviewThreads': (gh) => gh.pr.reviewThreads('read', { number: 7 }),
    'issue.view': (gh) => gh.issue.view('read', { number: 7 }),
    'issue.view comments': (gh) => gh.issue.view('read', { number: 7, comments: true }),
    'issue.kind': (gh) => gh.issue.kind('read', { number: 7 }),
    // The event filter applies in the mapper, so it is not identity.
    'issue.timeline': (gh) => gh.issue.timeline('read', { number: 7, events: ['closed'] }),
    'codeScanning.alerts': (gh) => gh.codeScanning.alerts('read', { ref: 'refs/pull/7/merge' }),
    'epic.snapshot': (gh) => gh.epic.snapshot('read', { number: 7 }),
    'epic.snapshot headRefPrefix': (gh) =>
      gh.epic.snapshot('read', { number: 7, headRefPrefix: 'epic-7/' }),
    'epic.items': (gh) => gh.epic.items('read', { numbers: [7, 9] }),
    'epic.items headRefPrefix': (gh) =>
      gh.epic.items('read', { numbers: [7, 9], headRefPrefix: 'epic-7/' }),
  };
  async function identityOfRead(
    name: string,
    read: (gh: GithubClient) => Promise<unknown>,
  ): Promise<StepRecordIdentity & { argv: readonly string[] }> {
    const runId = name.replace(/[^A-Za-z0-9]/gu, '-');
    let argv: readonly string[] = [];
    await runWorkflow(
      workflow((ctx) => read(github(ctx, { repo: 'octo-org/quiet-choir' }))),
      options({
        runId,
        processRunner: {
          run: (request, invocation) => {
            argv = request.command as readonly string[];
            return processRunner.run(request, invocation);
          },
        },
      }),
    ).catch(() => undefined);
    const step = (await recorded(runId))['read'];
    if (!step) throw new Error(`${name} recorded no step`);
    return { ...step, argv };
  }
  // The plain-exec literals pinned in 'exec and file effect identity' above: no environment
  // overlay, empty stdin, inherited environment, structured output.
  const plainExec = {
    cwd: sharedComponents.cwd,
    envSha256: 'ba4b4c01512909e214270a4f23ef856ea7857d763cbab32fe7381b0dc204523d',
    inheritEnv: 'b5bea41b6c623f7c09f1bf24dcae58ebab3c0cdd90ad966bc43a45b44867e12b',
    inputSha256: 'b4b16dad390bac4c7ce42014c594fa668910b49ec1b7771a17891c187d71e0ab',
    kind: '37c9a5bba64484ff1971b80862a96916501e4624e59e717e16e7686f6f41be73',
    okExitCodes: 'd0bca111f8628137adc4c16f123496dcdd1d590d06cb5d9acd68b39fe656fb97',
    structured: 'b5bea41b6c623f7c09f1bf24dcae58ebab3c0cdd90ad966bc43a45b44867e12b',
  };
  // Captured on this change. A deliberate change to a query, argv shape or response schema moves
  // these digests and strands in-flight runs of that read; see the message above.
  const golden: Readonly<
    Record<string, { command: string; schema: string; okExitCodes?: string }>
  > = {
    'repo.info': {
      command: 'f089e5f7152ff90d96e442c823363e3e2ddccce9ae9b9c113dfec19075ed82ae',
      schema: '18ca13faafb7ec255bab4395f149706f85c69ec97f9473af7833193f54ab88a6',
    },
    // Recaptured on #665 (each check's start time, event and workflow) and #667 (the author).
    'pr.view': {
      command: 'ffc52a8ab0860fd3aef3b0ed6848f31e1a9dc4ee5227cc10052a420e02d7b626',
      schema: '1d20056925d8b08f686d3f73fa84e67a106f5adf8aab537cb12aae5beb880a04',
    },
    'pr.list': {
      command: 'efa8d91dfbf2b5273171758c0ad3de1f107a852459f57c26ffc696a33b4346a1',
      schema: '735f04183548dfee20770e853d870211fd8228c3478a9603edd8319a27062bf3',
    },
    'pr.reviewThreads': {
      command: '8fb9a414cb2d9359c98e4020c171bb3e32dc1d303a03261db0bba213f8109158',
      schema: 'e838e29d87512f35075052373b85d0bee5dfdb4a00880c7022a7bbbc8dddb51c',
    },
    'issue.view': {
      command: '5d8f7d277f3a5cebe6f895bdffdcbbae61efc00d65d117c6901dddc26ca6cfc2',
      schema: 'a8da9fef5dbc0897a6dae88cc29be948d6f0b75fc17d4ce188cda9f50c1026b4',
    },
    'issue.view comments': {
      command: 'ebd330228a548f04dd4894014882004eaef47c39f38a0374ab316ccdcf3c3282',
      schema: 'fd040ea0ecc40bfa0a91eda4ab65297630fbb7c5e05335397edefb836d30183b',
    },
    // Captured on #669.
    'issue.kind': {
      command: 'e51ff9170aedb428708311ce09f81a8c1c2b7004152a764bfe9008be031502fd',
      schema: 'd8e20e5fddfd1c83f54273b32f8c0a3e47f5c9d5be77b1ad1d53f02abf9e6c9e',
      okExitCodes: '463f2998327eb3a694145e6014444480b2235be84aa6cfd57871cc64f1cd816c',
    },
    'issue.timeline': {
      command: 'b8ad7fd72d3062dc058683d07d8858fd1aa2f495eac56a8118543b1128d61555',
      schema: '2c1ba965d254c7c352beb2cfeaaf8b8885287dfd9a52821d411e4195992bdde0',
    },
    'codeScanning.alerts': {
      command: 'f0f1260181280e10bb60c775e3905cac94a6fc851b1444c1f94c162be558a245',
      schema: 'ec1cd0b6a90d9e2a4123a195e60d3306a4967237eac7c245c0ba6c877471a8c5',
      // [0, 1]: gh's exit 1 for an HTTP error is accepted, and the schema decides.
      okExitCodes: '463f2998327eb3a694145e6014444480b2235be84aa6cfd57871cc64f1cd816c',
    },
    // The 8 MiB default output cap is policy, so it is not here.
    'epic.snapshot': {
      command: '374b42cec2fe578c037a27637d2c27b2db0251c471bc6639e56262228334973b',
      schema: '2128b1db6d8e326cf5ea65c32cb88fce3921d0276e0ee4cd99e33a0c0024b621',
    },
    // The prefix filters in the mapper, so it is not here: only the variant query and schema are.
    'epic.snapshot headRefPrefix': {
      command: '7a14f501783f701183d652c79b9188d49c05633b7c6b6473ae9637861af57fa5',
      schema: 'e20c6ea8d47bbf724b8587a28db2696b64138e30a25c49d8f56fb7555cbc70fd',
    },
    // Captured on #688. [0, 1]: gh exits 1 when a number names nothing, and the schema decides.
    'epic.items': {
      command: '704a46dc543fe6374d2d2b3e8aa0956ce1825a6b8fcf74006dc271e29297a55f',
      schema: '3ebaa4d4d32a5b0f09b4670d8043cf559478c5a285c9765f29332cf8732b1d76',
      okExitCodes: '463f2998327eb3a694145e6014444480b2235be84aa6cfd57871cc64f1cd816c',
    },
    'epic.items headRefPrefix': {
      command: '918773a62cf4d477027c715749487735954ac0b0a52e9dbab50ffbad2abab992',
      schema: '294662152ba7588ae047a15326c463b497b4c36eca3fdfd1e314b723ba684ded',
      okExitCodes: '463f2998327eb3a694145e6014444480b2235be84aa6cfd57871cc64f1cd816c',
    },
  };

  it.each(Object.keys(reads))(
    'pins %s to argv, schema and the fixed exec defaults',
    async (name) => {
      const read = reads[name];
      const expected = golden[name];
      if (!read || !expected) throw new Error(`unknown read ${name}`);
      const step = await identityOfRead(name, read);
      pinned(`quiet-choir/github ${name}`, step.identity, { ...plainExec, ...expected });
      expect(step.fingerprint).toBe(digest(step.identity));
      // Argv-only identity: no helper component, interpreter, program source, overlay or stdin.
      expect(step.identity).not.toHaveProperty('helper');
      expect(step.identity['envSha256']).toBe(digest(digest({})));
      expect(step.identity['inputSha256']).toBe(
        digest(createHash('sha256').update('').digest('hex')),
      );
      expect(step.argv[0]).toBe('gh');
      for (const argument of step.argv) {
        expect(argument).not.toContain(process.execPath);
        expect(argument).not.toMatch(/(?:^|[\\/])node(?:\.exe)?$/u);
      }
    },
  );

  it('keeps the epic snapshot argv to the fixed query, the repository and the epic number', async () => {
    const step = await identityOfRead(
      'epic-argv',
      reads['epic.snapshot'] ?? (() => Promise.resolve()),
    );
    expect(step.argv).toEqual(epicSnapshotRead(parseGithubRepo('octo-org/quiet-choir'), 7).argv);
    expect(step.argv.filter((argument) => !argument.startsWith('query='))).toEqual([
      'gh',
      'api',
      'graphql',
      '-f',
      '-f',
      'owner=octo-org',
      '-f',
      'name=quiet-choir',
      '-F',
      'number=7',
    ]);
    // No run ID, timestamp or cwd: a second run under another ID records the same identity.
    const again = await identityOfRead(
      'epic-argv-again',
      reads['epic.snapshot'] ?? (() => Promise.resolve()),
    );
    expect(again.identity).toEqual(step.identity);
    for (const argument of step.argv) {
      expect(argument).not.toContain('epic-argv');
      expect(argument).not.toContain(cwd);
      expect(argument).not.toMatch(/\d{4}-\d{2}-\d{2}T/u);
    }
  });

  it('keeps a read identical to a plain exec.json of the same argv and schema, so meta is not identity', async () => {
    const step = await identityOfRead('labelled', reads['pr.view'] ?? (() => Promise.resolve()));
    await runWorkflow(
      workflow((ctx) =>
        ctx.exec.json('read', step.argv as [string, ...string[]], {
          schema: pullRequestViewResponseSchema,
        }),
      ),
      options({ runId: 'unlabelled', processRunner }),
    ).catch(() => undefined);
    const plain = (await recorded('unlabelled'))['read'];
    expect(plain?.identity).toEqual(step.identity);
    expect(plain?.fingerprint).toBe(step.fingerprint);
    const run = await readRun({ stateDir, runId: 'labelled' });
    expect(run.steps['read']?.meta).toEqual({ integration: 'github', op: 'pr.view' });
    expect((await readRun({ stateDir, runId: 'unlabelled' })).steps['read']).not.toHaveProperty(
      'meta',
    );
  });
});

describe('quiet-choir/github wait identity', () => {
  // Every gh call fails; the waits tolerate it and suspend after recording their identity.
  const processRunner: ProcessRunner = {
    run: () =>
      Promise.resolve({
        code: 2,
        signal: null,
        stdout: '',
        stderr: 'gh: golden',
        truncated: false,
        durationMs: 1,
      }),
  };
  const sha = 'c5c2233fa0c0b9e89b688f2c40ca9364275efd87';
  const waits: Readonly<Record<string, (gh: GithubClient) => Promise<unknown>>> = {
    waitChecks: (gh) => gh.waitChecks('wait', { pr: 7, sha, timeoutMs: 3_600_000 }),
    // Captured with #351: requiredChecks enters the input, without a version of its own.
    'waitChecks requiredChecks': (gh) =>
      gh.waitChecks('wait', {
        pr: 7,
        sha,
        timeoutMs: 3_600_000,
        requiredChecks: ['Tests', 'Quality'],
      }),
    // Captured on #666: like requiredChecks, previousHead enters the input only when given.
    'waitChecks previousHead': (gh) =>
      gh.waitChecks('wait', {
        pr: 7,
        sha,
        timeoutMs: 3_600_000,
        staleGraceMs: 90_000,
        previousHead: 'b'.repeat(40),
      }),
    waitPr: (gh) => gh.waitPr('wait', { pr: 7, sha, until: 'merged', timeoutMs: 3_600_000 }),
    waitReview: (gh) =>
      gh.waitReview('wait', {
        pr: 7,
        sha,
        since: 1_800_000_000_000,
        reviewers: [codexReviewer(), codeqlReviewer()],
        timeoutMs: 3_600_000,
      }),
    'waitReview previousHead': (gh) =>
      gh.waitReview('wait', {
        pr: 7,
        sha,
        since: 1_800_000_000_000,
        reviewers: [codexReviewer(), codeqlReviewer()],
        timeoutMs: 3_600_000,
        staleGraceMs: 90_000,
        previousHead: 'b'.repeat(40),
      }),
  };
  // #665 (judge the latest run of each check) moved the two waits that read the check rollup.
  const versions: Readonly<Record<string, number>> = { waitChecks: 2, waitPr: 1, waitReview: 2 };
  // Captured on this change. The input, result schema, spacing and the helper's versioned identity
  // ({ helper: 'github.waitPr', version: 1 } and so on) are pinned; the observer's source text is
  // not part of it. A deliberate change bumps that helper's version and moves its values.
  const golden: Readonly<Record<string, string>> = {
    waitChecks: 'ea070d58bfd3aa0af78d19c44643b12a2158a5f7bd927ad868ccc56330b07eae',
    'waitChecks requiredChecks': '72d2e0a9e34fe1c8391765a88cc969cb4bb3f27b79408682ee02d9cf4d04015d',
    'waitChecks previousHead': '503c7c9e327dd10789da81441ee1172cb09915eb5a50da7f15e54c9b853cbf05',
    'waitReview previousHead': '59df5a2a15e26fae0c3c4a7786ae55a28056cd2764aaa2bfa957478b29578665',
    waitPr: '47a4d9226695eb1181357d0474c22bc92b3f3f63cec4a9b93a394600b0965676',
    waitReview: 'ea091bbbd0de864ed916a59276c047d34fd588d4f818e7527dd4ff863e2449f3',
  };

  it.each(Object.keys(waits))(
    'pins %s to its input, schema and versioned helper identity',
    async (name) => {
      const wait = waits[name];
      if (!wait) throw new Error(`unknown wait ${name}`);
      const step = await recordedWait(name, wait);
      expect(step?.kind).toBe('wait');
      // The case key names the wait method first, then any option it adds.
      const method = name.split(' ')[0] ?? name;
      const helper = { helper: `github.${method}`, version: versions[method] };
      expect(step?.wait?.request.poll?.observe).toBe(digest({ helper }));
      pinned(`quiet-choir/github ${name}`, step?.fingerprint, golden[name]);
    },
  );

  it('keys requiredChecks by its sorted unique names, and an empty list as none', async () => {
    const fingerprint = async (runId: string, requiredChecks: readonly string[]) =>
      (
        await recordedWait(runId, (gh) =>
          gh.waitChecks('wait', { pr: 7, sha, timeoutMs: 3_600_000, requiredChecks }),
        )
      )?.fingerprint;
    pinned(
      'quiet-choir/github waitChecks requiredChecks, reordered with a duplicate',
      await fingerprint('reordered', ['Quality', 'Tests', 'Tests']),
      golden['waitChecks requiredChecks'],
    );
    pinned(
      'quiet-choir/github waitChecks with requiredChecks []',
      await fingerprint('empty', []),
      golden['waitChecks'],
    );
    expect(golden['waitChecks requiredChecks']).not.toBe(golden['waitChecks']);
  });

  it('keys a previousHead equal to sha as none', async () => {
    const fingerprint = async (runId: string, previousHead: { previousHead?: string }) =>
      (
        await recordedWait(runId, (gh) =>
          gh.waitChecks('wait', {
            pr: 7,
            sha,
            timeoutMs: 3_600_000,
            staleGraceMs: 90_000,
            ...previousHead,
          }),
        )
      )?.fingerprint;
    const without = await fingerprint('no-previous-head', {});
    expect(await fingerprint('same-head', { previousHead: sha })).toBe(without);
    expect(without).not.toBe(golden['waitChecks previousHead']);
  });

  async function recordedWait(runId: string, wait: (gh: GithubClient) => Promise<unknown>) {
    const result = await runWorkflow(
      workflow((ctx) => wait(github(ctx, { repo: 'octo-org/quiet-choir' }))),
      options({ runId: runId.replace(/\W/gu, '-'), processRunner }),
    );
    expect(result.status).toBe('suspended');
    return (await readRun({ stateDir, runId: runId.replace(/\W/gu, '-') })).steps['wait'];
  }
});

describe('quiet-choir/github write identity', () => {
  // Every gh call fails, so each write's step fails after recording its identity.
  const processRunner: ProcessRunner = {
    run: () =>
      Promise.resolve({
        code: 2,
        signal: null,
        stdout: '',
        stderr: 'gh: golden',
        truncated: false,
        durationMs: 1,
      }),
  };
  const writes: Readonly<
    Record<string, (gh: GithubClient, policy?: GithubWritePolicy) => Promise<unknown>>
  > = {
    comment: (gh, policy) => gh.comment('write', { number: 7, body: 'golden' }, policy),
    'thread.reply': (gh, policy) =>
      gh.thread.reply('write', { threadId: 'PRRT_golden', body: 'golden' }, policy),
    'issue.create': (gh, policy) =>
      gh.issue.create(
        'write',
        { title: 'golden', body: 'golden', labels: ['bug'], parent: 5 },
        policy,
      ),
    // The key enters the input, and the result schema has parentConflict; the version stays /1,
    // because the create without a key above keeps its digest.
    'issue.create keyed': (gh, policy) =>
      gh.issue.create('write', { title: 'golden', body: 'golden', key: 'golden/1' }, policy),
    'issue.close': (gh, policy) =>
      gh.issue.close('write', { number: 7, comment: 'golden', reason: 'not_planned' }, policy),
    'issue.reopen': (gh, policy) => gh.issue.reopen('write', { number: 7 }, policy),
    'issue.edit': (gh, policy) =>
      gh.issue.edit('write', { number: 7, body: 'golden', expectBody: 'old' }, policy),
    'issue.addLabels': (gh, policy) =>
      gh.issue.addLabels('write', { number: 7, labels: ['golden'] }, policy),
    'issue.removeLabels': (gh, policy) =>
      gh.issue.removeLabels('write', { number: 7, labels: ['golden'] }, policy),
    'label.ensure': (gh, policy) =>
      gh.label.ensure('write', { name: 'golden', color: 'BFD4F2' }, policy),
    'alert.dismiss': (gh, policy) =>
      gh.alert.dismiss('write', { number: 3, comment: 'golden' }, policy),
    'pr.create': (gh, policy) =>
      gh.pr.create(
        'write',
        { head: 'golden', base: 'main', title: 'golden', body: 'golden', draft: true },
        policy,
      ),
    'pr.edit': (gh, policy) =>
      gh.pr.edit('write', { number: 9, expectHead: 'a'.repeat(40), title: 'golden' }, policy),
    'pr.close': (gh, policy) => gh.pr.close('write', { number: 9, comment: 'golden' }, policy),
    'pr.merge': (gh, policy) =>
      gh.pr.merge('write', { number: 9, sha: 'a'.repeat(40), method: 'rebase' }, policy),
    // The guards enter the input, and the result schema has their refusals; the version stays /2,
    // because the merge without guards above keeps its digest.
    'pr.merge guarded': (gh, policy) =>
      gh.pr.merge(
        'write',
        {
          number: 9,
          sha: 'a'.repeat(40),
          guards: { checks: { required: ['test'] }, threads: true },
        },
        policy,
      ),
    'checks.rerunFailed': (gh, policy) =>
      gh.checks.rerunFailed(
        'write',
        { sha: 'a'.repeat(40), attempt: 2, attempts: { 101: 1, 102: 2 } },
        policy,
      ),
  };
  // Captured on this change. The input (repository and normalized arguments), the result schema and
  // the op's version constant (github.comment/1 and so on) are pinned; the callback's source text
  // and the policy are not. A deliberate change of an op's behaviour bumps its version.
  const golden: Readonly<Record<string, string>> = {
    comment: '81fc3378aa8a4c0a7b78a1dbb0152b6ee1013409fab04c35664336a22ffac020',
    'thread.reply': '7b8b7cf2c3f41aeaa7d6f7bb77a30e4fbadd9bb968912eb7aed5fba85681dc3b',
    'issue.create': 'b45fe9184afc5950c5496dc60f9bba0b6edc87f68b9a606384cef228a5adf803',
    'issue.close': 'bb198f1ffd295871305ad5d9a5caf57bf26d1fd77059bfec8201a7f980cfd76e',
    'issue.reopen': '9aeb88dcedb20255b7d06a01257f043fb0f1433bb60a2a0d57f1d5d32fdeda36',
    'alert.dismiss': '3cb90155c05d9ab1ac6b96ec7e5579fddd5482b33432ca42804d7941fd16c706',
    // Captured on #162 (ADR 0047).
    'pr.create': '61f095f57bb63648a36a8c6cc90a5a75e34efa360786cc7d418e1e190c58a193',
    'pr.edit': 'de1056d379fe5c7a7a41809716c30b17e3bd5568179eed0859d9ed99a02e2602',
    // Captured on #668.
    'issue.edit': 'c6567528cbdfeccf5c41f87782d7cf8359929d3eb8a41886325ffd4f588ac109',
    'pr.close': 'cdf151491789db197cea61fd2ad90a2813b297efcefecb16718a0eeb979f34ec',
    // Captured on #682.
    'issue.addLabels': '87edd3b240c4acbaa602b36f52c7a56c44ca6d9796e9681144dfd9397deb8f42',
    'issue.removeLabels': 'cdffd461b2081684561d03e3f2fc27381ab5535eb1b72dff90699b6170f1e0fb',
    'label.ensure': 'cc2d58738d15a0f796149dda1e9622ccc228ed8cb75ad503a637d86c80451ac7',
    // Captured on #683.
    'issue.create keyed': '0d98f9c352f5c2841e42b3bac968645ff486ae82fb1ebe9f61d713243a8c1dd2',
    // Recaptured on #589 (github.pr.merge/2: the base-changed refusal).
    'pr.merge': '8fb130b7dba3f9b79f64e78e4d7cf6b0e1489f341d1f0460ffcefa0c47417075',
    // Captured on #679.
    'pr.merge guarded': 'caae7b5efe52d6332531e3eda7022157cdefee14dff6e8cc385d1c558a829b98',
    // Recaptured on #356 (github.checks.rerunFailed/2).
    'checks.rerunFailed': 'dd4d4c5fa9ff65da339c3165d55c730a090b7cff22b5d0fb48d375efd08458f3',
  };
  // The case key names the op first, then any option it adds.
  const opOf = (name: string): string => name.split(' ')[0] ?? name;
  // Every op is at /1 except those a later change bumped.
  const versionOf = (name: string): string =>
    `github.${opOf(name)}/${['checks.rerunFailed', 'pr.merge'].includes(opOf(name)) ? '2' : '1'}`;

  async function identityOfWrite(
    runId: string,
    write: (gh: GithubClient) => Promise<unknown>,
  ): Promise<StepRecordIdentity> {
    await runWorkflow(
      workflow((ctx) => write(github(ctx, { repo: 'octo-org/quiet-choir' }))),
      options({ runId, processRunner }),
    ).catch(() => undefined);
    const step = (await recorded(runId))['write'];
    if (!step) throw new Error(`${runId} recorded no step`);
    return step;
  }

  it.each(Object.keys(writes))(
    'pins %s to its input, result schema and version, without callback text or policy',
    async (name) => {
      const write = writes[name];
      if (!write) throw new Error(`unknown write ${name}`);
      const runId = name.replace(/[^A-Za-z0-9]/gu, '-');
      const step = await identityOfWrite(runId, (gh) => write(gh));
      expect(step.identity).not.toHaveProperty('callback');
      pinned(
        `quiet-choir/github ${name} version`,
        step.identity['version'],
        digest(versionOf(name)),
      );
      pinned(`quiet-choir/github ${name}`, step.fingerprint, golden[name]);
      expect(step.fingerprint).toBe(digest(step.identity));
      // Policy is not identity: retry, timeoutMs and maxOutputBytes leave the fingerprint alone.
      const withPolicy = await identityOfWrite(`${runId}-policy`, (gh) =>
        write(gh, {
          retry: { maxAttempts: 2, delayMs: 1 },
          timeoutMs: 1_000,
          maxOutputBytes: 4_096,
        }),
      );
      expect(withPolicy).toEqual(step);
      const run = await readRun({ stateDir, runId });
      expect(run.steps['write']?.meta).toEqual({ integration: 'github', op: opOf(name) });
    },
  );
});

describe('merge effect identity', () => {
  // Every git call fails, so the merge step fails after recording its identity.
  const processRunner: ProcessRunner = {
    run: () =>
      Promise.resolve({
        code: 128,
        signal: null,
        stdout: '',
        stderr: 'fatal: golden',
        truncated: false,
        durationMs: 1,
      }),
  };
  const change = { base: 'a'.repeat(40), commit: 'b'.repeat(40), ref: null, files: [] };
  const merge = (runId: string, commit?: MergeCommitOptions, onError?: ErrorMode) =>
    runWorkflow(
      workflow((ctx) =>
        ctx.merge('integrate', [change], {
          strategy: 'squash',
          target: { branch: 'agent/100' },
          ...(commit === undefined ? {} : { commit }),
          ...(onError === undefined ? {} : { onError }),
        }),
      ),
      options({ runId, processRunner }),
    ).catch(() => undefined);

  it('keeps the identity of a merge without commit, captured before #153', async () => {
    await merge('golden');
    // Computed from e68aba0's sources (before #153 added MergeOptions.commit) and confirmed on
    // this change's base through runWorkflow.
    pinned('ctx.merge without commit', (await recorded())['integrate'], {
      identity: {
        input: '341d33042639ce58200dbfe19d927c17b9289f826d401eff2f138ceed1ee3cd7',
        kind: '532f53631c5865a58c44aeb6665e3c39eff9fcb1369e4ff3066568c964adf93f',
        onError: 'a8ae35eaddff8b9970e3075d77d711798ddfa511a5391581aef83e1a8ebbf64f',
        schema: '44ebdf54404a4ee69016a24a6db2aded96b661997d655dc55e0e544111d66fed',
      },
      fingerprint: 'f00522fa18cac8f477f604e56c372b16d691199879b7d1ae2787fb1bf860429a',
    });
  });

  it('keeps the default identity for onError throw and changes it for return (#170)', async () => {
    await merge('golden');
    await merge('throw', undefined, 'throw');
    await merge('return', undefined, 'return');
    const plain = (await recorded('golden'))['integrate'];
    expect((await recorded('throw'))['integrate']).toEqual(plain);
    const settled = (await recorded('return'))['integrate'];
    // onError stays out of the dependencies: only the error-mode component changes.
    expect(settled?.identity['input']).toBe(plain?.identity['input']);
    expect(settled?.identity['onError']).toBe(digest('return'));
    expect(settled?.identity['onError']).not.toBe(plain?.identity['onError']);
    expect(settled?.fingerprint).not.toBe(plain?.fingerprint);
  });

  it('adds the requested commit form, with git-config unresolved and the default spelled out', async () => {
    await merge('golden');
    await merge('git-config', { message: 'Fix #42', author: 'git-config' });
    await merge('bare', { message: 'Fix #42' });
    await merge('explicit-default', { message: 'Fix #42', author: 'quiet-choir' });
    const plain = (await recorded('golden'))['integrate'];
    const configured = (await recorded('git-config'))['integrate'];
    expect(configured?.identity['kind']).toBe(plain?.identity['kind']);
    expect(configured?.identity['onError']).toBe(plain?.identity['onError']);
    expect(configured?.identity['schema']).toBe(plain?.identity['schema']);
    expect(Object.keys(configured?.identity ?? {}).sort()).toEqual(
      Object.keys(plain?.identity ?? {}).sort(),
    );
    expect(configured?.identity['input']).not.toBe(plain?.identity['input']);
    expect(configured?.fingerprint).not.toBe(plain?.fingerprint);
    // The author stays as requested: git config is read only when the merge is prepared.
    expect(configured?.identity['input']).toBe(
      digest({
        changes: [{ base: change.base, commit: change.commit }],
        strategy: 'squash',
        onConflict: 'report',
        target: { branch: 'agent/100' },
        commit: { message: 'Fix #42', author: 'git-config' },
      }),
    );
    const bare = (await recorded('bare'))['integrate'];
    expect(bare).toEqual((await recorded('explicit-default'))['integrate']);
    expect(bare?.fingerprint).not.toBe(configured?.fingerprint);
    expect(bare?.fingerprint).not.toBe(plain?.fingerprint);
  });
});

describe('agent call identity components', () => {
  // Captured on main before stepIdentity moved out of identity.ts (#826). Built-in calls at
  // revision one keep the legacy components; a later revision and every registered harness hash the
  // current ones. Both implementations share the component digest.
  const noValue = '74234e98afe7498fb5daf1f36ac2d78acc339464f950703b8c019892f982b90b';
  const names = {
    claude: '389432cbf83f3d1b64029a75864ec96f8fd06451b4c99d7b28385d395d480bfa',
    codex: '08f6b585592467d20717e8abd8dd02b9fb430ba65eb4b745c373ce3001ef5dae',
  };
  const request = { cwd, outputSchema: null, options: { prompt: 'x' } };

  it.each(['claude', 'codex'] as const)(
    'pins the legacy and the current components of a default %s call',
    (harness) => {
      const legacy = legacyAgentIdentity({ harness, ...request }, null);
      pinned(`${harness} defaults, legacy`, legacy, {
        kind: names[harness],
        'option.isolation': 'cd28dab5321c1d3031e52e50cf1d8a3f5db1f8b1088046c8025efb84bd02ba03',
        prompt: 'ba2df4903a2c14e86dc3bcca58911b44ac1d2514b7227bf6eb08cfb978f55a1b',
        model: noValue,
        reasoningEffort: noValue,
        onError: sharedComponents.onError,
        cwd: sharedComponents.cwd,
        schema: noValue,
      });
      expect(agentIdentity({ harness, ...request }, null)).toEqual(legacy);
      expect(agentIdentity({ harness, revision: 1, ...request }, null)).toEqual(legacy);

      const current = agentIdentity({ harness, revision: 2, ...request }, null);
      pinned(`${harness} defaults, revision 2`, current, {
        kind: '7649b444a37e5ea51af536af65bdde29d549803a064bdd0707db6a00c9285673',
        harness: names[harness],
        revision: 'd4735e3a265e16eee03f59718b9b5d03019c07d8b6c51f90da3a666eec13ab35',
        options: 'b2c6fa432c7431184bb3a2e6a832348f92d09418f9dafb8f08bca2d429282ce2',
        cwd: legacy['cwd'],
        schema: legacy['schema'],
      });
    },
  );
});

describe('idle deadline identity', () => {
  // idleTimeoutMs is execution policy like timeoutMs: it never enters a call's identity.
  it.each(['claude', 'codex'] as const)(
    'keeps %s identity unchanged by idleTimeoutMs',
    (harness) => {
      const identity = (extra: object) =>
        agentIdentity(
          { harness, cwd, outputSchema: null, options: { prompt: 'x', ...extra } },
          null,
        );
      expect(identity({ idleTimeoutMs: 1000 })).toEqual(identity({}));
      expect(identity({ idleTimeoutMs: 1000 })).toEqual(identity({ idleTimeoutMs: 9000 }));
    },
  );

  it('keeps a registered harness identity unchanged by idleTimeoutMs', () => {
    const identity = (extra: object, definition?: HarnessDeclaration) =>
      agentIdentity(
        {
          harness: 'tool',
          revision: 1,
          cwd,
          outputSchema: null,
          options: { prompt: 'x', ...extra },
        },
        null,
        definition,
      );
    expect(identity({ idleTimeoutMs: 1000 })).toEqual(identity({}));
    // A revised built-in contract takes the registered path, where its policy list applies.
    const revised = (extra: object) =>
      agentIdentity(
        {
          harness: 'claude',
          revision: 2,
          cwd,
          outputSchema: null,
          options: { prompt: 'x', ...extra },
        },
        null,
        claudeDefinition,
      );
    expect(revised({ idleTimeoutMs: 1000 })).toEqual(revised({}));
  });
});
