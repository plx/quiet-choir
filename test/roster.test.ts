// Rosters (ADR 0063 sections 3-4, #579): defineRoster entries compile to declared roles pinned to
// one harness, and ctx.roster.Name is that harness's client bound to the entry through the internal
// role channel, so its calls resolve, fingerprint and record as a `profile: 'Name'` call did before
// the public profile option was removed (#726).
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, vi } from 'vitest';
import {
  ConfigurationError,
  defineHarness,
  defineRoster,
  defineWorkflow,
  HarnessError,
  readRun,
  z,
  type AgentRequest,
  type HarnessAdapter,
  type HarnessInvocation,
  type StepRecord,
  type WorkflowContext,
} from '../src/index.js';
import {
  capabilityManifestSchema,
  profileGrantDigest,
  requireGrant,
  resolveCapabilities,
  capabilityManifest,
} from '../src/workflow/runtime/profiles.js';
import { bindRole } from '../src/workflow/runtime/bound-agent.js';
import { describeWorkflow } from '../src/workflow/runtime/definition.js';
import { compileRoster } from '../src/workflow/runtime/roster.js';
import { reply } from './setup/reply.js';
import { it } from './setup/state-dir.js';

const prompt = 'review the diff';
const Review = z.object({ verdict: z.string() });
const base = { version: '1', input: z.null(), output: z.unknown() } as const;
const third = defineHarness({
  name: 'third',
  revision: 1,
  options: z.object({
    prompt: z.string(),
    thinking: z.string().optional(),
    addDirs: z.array(z.string()).optional(),
    timeoutMs: z.number().positive().optional(),
  }),
  capabilities: { structuredOutput: 'native' },
  access: (options) => (options.thinking === 'tools' ? 'write' : 'read'),
  policy: ['timeoutMs'],
});

const roster = defineRoster(
  {
    Reviewer: {
      harness: 'claude',
      model: 'opus',
      effort: 'high',
      tools: ['Read', 'Grep'],
      maxTurns: 40,
      appendSystemPrompt: 'Review carefully.',
      description: 'Reads and reviews.',
    },
    Mechanic: {
      harness: 'codex',
      model: 'gpt-5-codex',
      effort: 'high',
      sandbox: 'workspace-write',
      timeoutMs: 1_800_000,
    },
    Clerk: { harness: 'claude', model: 'haiku', effort: 'low' },
    Scout: { harness: 'third', thinking: 'deep' },
  },
  { harnesses: [third] },
);

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((p) => rm(p, { recursive: true, force: true })));
});
async function tempDir(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'choir-roster-'));
  directories.push(directory);
  return directory;
}

/** A capturing adapter shared by the built-in fallback and the registered harness. */
function capture(text = '{"verdict":"ok"}') {
  const requests: AgentRequest[] = [];
  const adapter: HarnessAdapter = {
    // eslint-disable-next-line @typescript-eslint/require-await -- an immediate fake adapter
    invoke: async (request) => {
      requests.push(request);
      return { text, sessionId: null };
    },
  };
  return {
    requests,
    adapter,
    // Stands in for the built-in adapters, so a typed call reports, as it does by default.
    harness: {
      kind: 'cli',
      invoke: async (request: AgentRequest, invocation: HarnessInvocation) => {
        const { text } = await adapter.invoke(request, new AbortController().signal);
        return reply(text, invocation);
      },
    },
  };
}

function attempt(step: StepRecord | undefined) {
  const history = step?.attemptHistory ?? [];
  return history[history.length - 1];
}

describe('defineRoster', () => {
  it('rejects names that are not identifiers of at most 64 characters', () => {
    for (const name of ['review-er', '1st', '_x', 'a b', `A${'b'.repeat(64)}`])
      expect(() => defineRoster({ [name]: { harness: 'claude' } } as never)).toThrow(
        'must be an identifier',
      );
    expect(() =>
      defineRoster({ [`A${'b'.repeat(63)}`]: { harness: 'claude' } } as never),
    ).not.toThrow();
  });

  it('rejects built-in preset names and reserved words', () => {
    for (const name of [
      'text',
      'readonly',
      'edit',
      'all',
      'none',
      'read',
      'write',
      'network',
      'exec',
    ])
      expect(() => defineRoster({ [name]: { harness: 'claude' } } as never)).toThrow(
        `Roster entry name ${name} is reserved`,
      );
    expect(() => defineRoster({ constructor: { harness: 'claude' } } as never)).toThrow(
      'is reserved',
    );
  });

  it('requires a known harness: claude, codex or one passed in options.harnesses', () => {
    expect(() => defineRoster({ Scout: { harness: 'third' } } as never)).toThrow(
      'Roster entry Scout uses unknown harness third; pass its definition in defineRoster options.harnesses.',
    );
    expect(() => defineRoster({ Scout: {} } as never)).toThrow('must name its harness');
    expect(() =>
      defineRoster({ Scout: { harness: 'third' } }, { harnesses: [third] }),
    ).not.toThrow();
  });

  const perCall = 'it is a per-call option';
  const crossHarness =
    'entries have no cross-harness blocks; the harness field selects the options';
  const refusals = [
    // The per-call-only keys, spelled out here so that a change to the runtime's list fails.
    ['prompt', perCall],
    ['schema', perCall],
    ['cwd', perCall],
    ['worktree', perCall],
    ['onError', perCall],
    ['throwOn', perCall],
    ['retry', perCall],
    ['images', perCall],
    // The restrictions only a roster entry has.
    ['profile', 'an entry is itself the role'],
    ['extends', 'entries have no inheritance; spread a shared entry instead'],
    ['access', 'access is derived from the entry'],
    ['claude', crossHarness],
    ['codex', crossHarness],
    ['harnesses', crossHarness],
    ['addDirRoots', 'rooted call-site directories were removed; list addDirs on the entry'],
  ] as const;

  it.for(refusals)('refuses the %s key: %s', ([key, reason]) => {
    const refusal = new Error(`Roster entry Entry cannot set ${key}: ${reason}.`);
    expect(() => defineRoster({ Entry: { harness: 'claude', [key]: 'x' } } as never)).toThrow(
      refusal,
    );
    // With every forbidden key present, the entry's own order picks the one named.
    const rest = refusals.filter(([other]) => other !== key).map(([other]) => [other, 'x']);
    const entry = { harness: 'claude', [key]: 'x', ...(Object.fromEntries(rest) as object) };
    expect(() => defineRoster({ Entry: entry } as never)).toThrow(refusal);
  });

  it('accepts the both-sides keys as entry defaults', () => {
    const limits = { addDirs: ['docs'], timeoutMs: 1, idleTimeoutMs: 2 };
    const defined = defineRoster({ Entry: { harness: 'claude', ...limits } });
    expect(defined.Entry).toEqual({ harness: 'claude', ...limits });
    expect(compileRoster({ roster: defined }).profiles).toEqual({
      Entry: { timeoutMs: 1, idleTimeoutMs: 2, claude: { addDirs: ['docs'] } },
    });
  });

  it('refuses addDirRoots as removed, pointing at addDirs on the entry', () => {
    expect(() =>
      defineRoster({ Entry: { harness: 'claude', addDirRoots: ['runs'] } } as never),
    ).toThrow(
      'Roster entry Entry cannot set addDirRoots: rooted call-site directories were removed; list addDirs on the entry',
    );
  });

  it('returns a deep-frozen copy', () => {
    const tools = ['Read'];
    const frozen = defineRoster({ Reader: { harness: 'claude', tools } });
    tools.push('Bash');
    expect(frozen.Reader.tools).toEqual(['Read']);
    expect(Object.isFrozen(frozen)).toBe(true);
    expect(Object.isFrozen(frozen.Reader)).toBe(true);
    expect(Object.isFrozen(frozen.Reader.tools)).toBe(true);
    expect({ ...frozen }).toEqual({ Reader: { harness: 'claude', tools: ['Read'] } });
  });

  it('compiles entries to profiles in the pinned harness block, limits top-level', () => {
    expect(compileRoster({ roster, harnesses: [third] })).toEqual({
      profiles: {
        Reviewer: {
          description: 'Reads and reviews.',
          maxTurns: 40,
          claude: {
            model: 'opus',
            effort: 'high',
            tools: ['Read', 'Grep'],
            appendSystemPrompt: 'Review carefully.',
          },
        },
        Mechanic: {
          timeoutMs: 1_800_000,
          codex: { model: 'gpt-5-codex', effort: 'high', sandbox: 'workspace-write' },
        },
        Clerk: { claude: { model: 'haiku', effort: 'low' } },
        Scout: { harnesses: { third: { thinking: 'deep' } } },
      },
      pins: { Reviewer: 'claude', Mechanic: 'codex', Clerk: 'claude', Scout: 'third' },
      deciders: {},
    });
  });
});

describe('definition errors', () => {
  const workflow = (extra: object) =>
    defineWorkflow({
      ...base,
      name: 'roster-errors',
      harnesses: [third],
      run: () => Promise.resolve(null),
      ...extra,
    } as never);

  it('refuses profiles and defaults.profile next to a roster, at manifest and at run (#726)', async ({
    stateDir,
    runs,
  }) => {
    for (const [extra, message] of [
      [{ profiles: { Reviewer: { claude: { tools: ['Read'] } } } }, 'declares profiles'],
      [{ defaults: { profile: 'Reviewer' } }, 'sets defaults.profile'],
    ] as const) {
      const definition = workflow({ roster, ...extra });
      expect(() => capabilityManifest(definition)).toThrow(ConfigurationError);
      expect(() => capabilityManifest(definition)).toThrow(`Workflow roster-errors ${message}`);
      await expect(
        runs.run(definition, { stateDir, runId: 'collide', input: null }),
      ).rejects.toThrow(`Workflow roster-errors ${message}`);
    }
  });

  it('rejects a preset or reserved name even without defineRoster', () => {
    for (const name of ['text', 'readonly', 'edit', 'write'])
      expect(() =>
        capabilityManifest(workflow({ roster: { [name]: { harness: 'claude' } } })),
      ).toThrow(`Roster entry name ${name} is reserved`);
  });

  it('rejects a registered harness the workflow does not declare', () => {
    expect(() =>
      capabilityManifest(
        defineWorkflow({ ...base, name: 'no-third', roster, run: () => Promise.resolve(null) }),
      ),
    ).toThrow(
      "Roster entry Scout uses harness third, which workflow no-third does not declare; add its definition to the workflow's harnesses.",
    );
  });

  it('rejects an option the pinned harness does not accept', () => {
    expect(() =>
      capabilityManifest(
        workflow({ roster: { Odd: { harness: 'claude', sandbox: 'workspace-write' } } }),
      ),
    ).toThrow(/sandbox/u);
    expect(() =>
      capabilityManifest(workflow({ roster: { Odd: { harness: 'third', tools: ['Read'] } } })),
    ).toThrow(/tools/u);
  });

  it('rejects a roster that is not an object', () => {
    expect(() => capabilityManifest(workflow({ roster: [] }))).toThrow(
      'A roster must be an object of named entries.',
    );
  });
});

describe('capability manifest', () => {
  const definition = defineWorkflow({
    ...base,
    name: 'roster-manifest',
    harnesses: [third],
    roster,
    defaults: { maxTurns: 12, claude: { model: 'sonnet' } },
    run: () => Promise.resolve(null),
  });

  it('lists entries with their harness, pinned access, limits and the applied baseline', () => {
    const manifest = capabilityManifest(definition);
    expect(capabilityManifestSchema.parse(manifest)).toEqual(manifest);
    const { Reviewer, Mechanic, Clerk, Scout } = manifest.profiles;
    expect(Reviewer).toMatchObject({
      name: 'Reviewer',
      harness: 'claude',
      access: 'read',
      description: 'Reads and reviews.',
      maxTurns: 40,
      maxBudgetUsd: 0.5,
      timeoutMs: 300_000,
      expectsToolUse: true,
      claude: { model: 'opus', effort: 'high', tools: ['Read', 'Grep'] },
      codex: { sandbox: 'read-only' },
    });
    expect(Mechanic).toMatchObject({
      harness: 'codex',
      access: 'write',
      timeoutMs: 1_800_000,
      maxTurns: 12,
      expectsToolUse: true,
      codex: { model: 'gpt-5-codex', effort: 'high', sandbox: 'workspace-write' },
      // The unpinned block stays at the text baseline: defaults.claude does not reach it.
      claude: { tools: [], allowedTools: [] },
    });
    expect(Mechanic?.claude).not.toHaveProperty('model');
    expect(Reviewer?.claude).toMatchObject({ model: 'opus' });
    expect(Clerk?.harnesses).toEqual({ third: {} });
    // A tool-less Claude entry is labelled by Claude alone, not raised to Codex's read baseline.
    expect(Clerk).toMatchObject({
      harness: 'claude',
      access: 'none',
      claudeAccess: 'none',
      codexAccess: 'read',
      expectsToolUse: false,
      maxTurns: 12,
      claude: { model: 'haiku', effort: 'low', tools: [] },
    });
    expect(Scout).toMatchObject({
      harness: 'third',
      access: 'read',
      harnessAccess: { third: 'read' },
      harnesses: { third: { thinking: 'deep' } },
    });
    // Profiles and built-ins carry no pin.
    expect(manifest.profiles['text']).not.toHaveProperty('harness');
    expect(manifest.defaults).not.toHaveProperty('harness');
  });

  it('redacts free-form controls of an entry as for any profile', () => {
    const reviewer = capabilityManifest(definition).profiles['Reviewer'];
    expect(reviewer?.claude).not.toHaveProperty('appendSystemPrompt');
    expect(reviewer?.redacted?.claude?.appendSystemPrompt?.sha256).toMatch(/^[a-f0-9]{64}$/u);
  });

  it('lists elevated entries in requiredGrants only under requireGrants', () => {
    expect(capabilityManifest(definition).requiredGrants).toEqual([]);
    expect(capabilityManifest(definition, { requireGrants: true }).requiredGrants).toEqual([
      'Mechanic',
    ]);
  });
});

describe('ctx.roster calls', () => {
  it('sends the request and fingerprint of a raw call that spells the entry', async ({ runs }) => {
    const sides = [];
    for (const raw of [true, false]) {
      const stateDir = await tempDir();
      const fake = capture();
      const definition = defineWorkflow({
        ...base,
        name: 'roster-parity',
        harnesses: [third],
        roster,
        async run(ctx) {
          if (raw)
            return [
              await ctx.claude.value('review', {
                prompt,
                schema: Review,
                model: 'opus',
                effort: 'high',
                tools: ['Read', 'Grep'],
                maxTurns: 40,
                appendSystemPrompt: 'Review carefully.',
              }),
              await ctx.codex.text('fix', {
                prompt,
                model: 'gpt-5-codex',
                effort: 'high',
                sandbox: 'workspace-write',
                timeoutMs: 1_800_000,
              }),
              await ctx.agent('third').text('scout', { prompt, thinking: 'deep' }),
            ].map((value) =>
              typeof value === 'object' && 'output' in value ? value.output : value,
            );
          return [
            await ctx.roster.Reviewer.value('review', { prompt, schema: Review }),
            (await ctx.roster.Mechanic.text('fix', { prompt })).output,
            (await ctx.roster.Scout.text('scout', { prompt })).output,
          ];
        },
      });
      const result = await runs.run(definition, {
        stateDir,
        runId: 'parity',
        input: null,
        harness: fake.harness,
        adapters: { third: fake.adapter },
      });
      sides.push({ result, fake, record: await readRun({ stateDir, runId: 'parity' }) });
    }
    const [left, right] = sides as [(typeof sides)[0], (typeof sides)[0]];
    expect(right.fake.requests).toEqual(left.fake.requests);
    expect(right.result.output).toEqual(left.result.output);
    for (const id of ['review', 'fix', 'scout'])
      expect(right.record.steps[id]?.fingerprint).toBe(left.record.steps[id]?.fingerprint);
    // The roster call records its entry as the role and its limits as profile values.
    expect(attempt(right.record.steps['review'])).toMatchObject({
      profile: 'Reviewer',
      sources: { maxTurns: 'profile:Reviewer' },
    });
    expect(attempt(left.record.steps['review'])).toMatchObject({
      profile: 'text',
      sources: { maxTurns: 'call-site' },
    });
    expect(right.fake.requests.map((request) => request.harness)).toEqual([
      'claude',
      'codex',
      'third',
    ]);
  });

  // Request and fingerprint parity with a raw call is the case above.
  it('records a roster call as its entry, also within a prefix and re-bound', async ({
    stateDir,
    runs,
  }) => {
    const fake = capture();
    const definition = defineWorkflow({
      ...base,
      name: 'roster-entry-record',
      harnesses: [third],
      roster,
      async run(ctx) {
        return [
          await ctx.roster.Reviewer.value('review', { prompt, schema: Review }),
          (await ctx.roster.Scout.text('scout', { prompt })).output,
          (await ctx.within('p').roster.Reviewer.text('t', { prompt })).output,
          (
            await ctx.roster.Reviewer.bind({ addDirs: ['x'] }).text('dirs', {
              prompt,
              addDirs: ['y'],
            })
          ).output,
        ];
      },
    });
    await runs.run(definition, {
      stateDir,
      runId: 'entry-record',
      input: null,
      harness: fake.harness,
      adapters: { third: fake.adapter },
    });
    const record = await readRun({ stateDir, runId: 'entry-record' });
    const ids = ['review', 'scout', 'p/t', 'dirs'];
    expect(Object.keys(record.steps).sort()).toEqual([...ids].sort());
    expect(ids.map((id) => attempt(record.steps[id])?.profile)).toEqual([
      'Reviewer',
      'Scout',
      'Reviewer',
      'Reviewer',
    ]);
    // The entry's options reach each request, though the roster call names no profile.
    const sent = Object.fromEntries(fake.requests.map((request) => [request.stepId, request]));
    for (const id of ['review', 'p/t', 'dirs'])
      expect(sent[id]).toMatchObject({
        harness: 'claude',
        options: { model: 'opus', effort: 'high', tools: ['Read', 'Grep'], maxTurns: 40 },
      });
    expect(sent['scout']).toMatchObject({ harness: 'third', options: { thinking: 'deep' } });
    expect(sent['dirs']?.options.addDirs).toEqual(['x', 'y']);
    expect(attempt(record.steps['review'])?.sources).toMatchObject({
      maxTurns: 'profile:Reviewer',
    });
  });

  it('runs a copy that leaves entries out with only the kept entries (#794)', async ({
    stateDir,
    runs,
  }) => {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars -- naming them leaves them out.
    const { Mechanic, Scout, ...readers } = roster;
    const fake = capture();
    const names: string[][] = [];
    const definition = defineWorkflow({
      ...base,
      name: 'roster-rest-copy',
      requireGrants: true,
      roster: readers,
      async run(ctx) {
        names.push(Object.keys(ctx.roster));
        return ctx.roster.Reviewer.value('review', { prompt, schema: Review });
      },
    });
    // The write-capable Mechanic is gone, so the run needs no grant.
    await expect(
      runs.run(definition, {
        stateDir,
        runId: 'rest-copy',
        input: null,
        harness: fake.harness,
      }),
    ).resolves.toMatchObject({ status: 'completed', output: { verdict: 'ok' } });
    expect(names).toEqual([['Reviewer', 'Clerk']]);
    expect(Object.keys(capabilityManifest(definition).profiles).sort()).toEqual([
      'Clerk',
      'Reviewer',
      'text',
    ]);
  });

  it('fills a required registered option from the entry', async ({ stateDir, runs }) => {
    const fake = capture('ok');
    const moded = defineHarness({
      name: 'moded',
      revision: 1,
      options: z.object({ prompt: z.string(), mode: z.string() }),
      capabilities: { structuredOutput: 'native' },
      access: () => 'read',
    });
    const definition = defineWorkflow({
      ...base,
      name: 'roster-required',
      harnesses: [moded],
      roster: defineRoster({ Deep: { harness: 'moded', mode: 'deep' } }, { harnesses: [moded] }),
      async run(ctx) {
        return (await ctx.roster.Deep.text('think', { prompt })).output;
      },
    });
    const result = await runs.run(definition, {
      stateDir,
      runId: 'required',
      input: null,
      adapters: { moded: fake.adapter },
    });
    expect(result.output).toBe('ok');
    expect(fake.requests[0]).toMatchObject({ harness: 'moded', options: { prompt, mode: 'deep' } });
    const record = await readRun({ stateDir, runId: 'required' });
    expect(attempt(record.steps['think'])?.profile).toBe('Deep');
  });

  it('validates a registered call with the entry limits, outside its identity', async ({
    runs,
  }) => {
    // The schema requires timeoutMs; maxTurns is a declared option but not harness policy, so it
    // would enter the identity if the entry's value stayed in the resolved options.
    const timed = defineHarness({
      name: 'timed',
      revision: 1,
      options: z.object({
        prompt: z.string(),
        timeoutMs: z.number().positive(),
        maxTurns: z.number().int().positive().optional(),
      }),
      capabilities: { structuredOutput: 'native' },
      access: () => 'read',
    });
    const limited = defineWorkflow({
      ...base,
      name: 'roster-limits',
      harnesses: [timed],
      roster: defineRoster(
        { Timed: { harness: 'timed', timeoutMs: 1_000, maxTurns: 5 } },
        { harnesses: [timed] },
      ),
      async run(ctx) {
        return (await ctx.roster.Timed.text('think', { prompt })).output;
      },
    });
    const open = defineWorkflow({
      ...base,
      name: 'roster-limits',
      harnesses: [timed],
      roster: defineRoster({ Timed: { harness: 'timed' } }, { harnesses: [timed] }),
      async run(ctx) {
        return (await ctx.roster.Timed.text('think', { prompt, timeoutMs: 1_000 })).output;
      },
    });
    const sides = [];
    for (const definition of [limited, open]) {
      const stateDir = await tempDir();
      const fake = capture('ok');
      const result = await runs.run(definition, {
        stateDir,
        runId: 'limits',
        input: null,
        adapters: { timed: fake.adapter },
      });
      expect(result.output).toBe('ok');
      sides.push({ fake, record: await readRun({ stateDir, runId: 'limits' }) });
    }
    const [left, right] = sides as [(typeof sides)[0], (typeof sides)[0]];
    expect(attempt(left.record.steps['think'])).toMatchObject({
      policy: { timeoutMs: 1_000, maxTurns: 5 },
      sources: { timeoutMs: 'profile:Timed', maxTurns: 'profile:Timed' },
    });
    expect(left.fake.requests[0]?.options).toMatchObject({ timeoutMs: 1_000, maxTurns: 5 });
    expect(left.record.steps['think']?.fingerprint).toBe(right.record.steps['think']?.fingerprint);
  });

  it('refuses a pinned entry on another harness', async ({ stateDir, runs }) => {
    const definition = defineWorkflow({
      ...base,
      name: 'roster-pin',
      roster: defineRoster({ Reviewer: { harness: 'claude', tools: ['Read'] } }),
      async run(ctx) {
        // The role channel reaches the pin guard as ctx.roster would, but through the codex client.
        const wrong = bindRole(ctx.codex, {
          name: 'Reviewer',
          harness: 'claude',
        }) as typeof ctx.codex;
        return (await wrong.text('wrong', { prompt })).output;
      },
    });
    await expect(
      runs.run(definition, { stateDir, runId: 'pin', input: null, harness: capture().harness }),
    ).rejects.toThrow('Roster entry Reviewer is pinned to harness claude; it cannot run on codex.');
  });

  it('appends call addDirs to the entry, lets the call deadline win, and keeps ctx.within', async ({
    stateDir,
    runs,
  }) => {
    const fake = capture('ok');
    const definition = defineWorkflow({
      ...base,
      name: 'roster-placement',
      harnesses: [third],
      roster: defineRoster(
        {
          Reader: { harness: 'claude', tools: ['Read'], addDirs: ['docs'], timeoutMs: 1_000 },
          Fixer: { harness: 'codex', addDirs: ['out'] },
          Probe: { harness: 'third', addDirs: ['a'] },
        },
        { harnesses: [third] },
      ),
      async run(ctx) {
        await ctx.roster.Reader.text('read', { prompt, addDirs: ['extra'], timeoutMs: 2_000 });
        await ctx.roster.Reader.text('plain', { prompt });
        await ctx.roster.Fixer.text('fix', { prompt, addDirs: ['more'] });
        await ctx.roster.Probe.text('probe', { prompt, addDirs: ['b'] });
        await ctx.within('outer').roster.Reader.text('inner', { prompt });
        return null;
      },
    });
    await runs.run(definition, {
      stateDir,
      runId: 'placement',
      input: null,
      harness: fake.harness,
      adapters: { third: fake.adapter },
    });
    const sent = Object.fromEntries(fake.requests.map((request) => [request.stepId, request]));
    expect(sent['read']?.options).toMatchObject({ addDirs: ['docs', 'extra'], timeoutMs: 2_000 });
    expect(sent['plain']?.options).toMatchObject({ addDirs: ['docs'], timeoutMs: 1_000 });
    expect(sent['fix']?.options).toMatchObject({ addDirs: ['out', 'more'] });
    expect(sent['probe']?.options).toMatchObject({ addDirs: ['a', 'b'] });
    expect(Object.keys(sent)).toContain('outer/inner');
    const record = await readRun({ stateDir, runId: 'placement' });
    expect(attempt(record.steps['read'])?.sources).toMatchObject({ timeoutMs: 'call-site' });
    expect(attempt(record.steps['plain'])?.sources).toMatchObject({
      timeoutMs: 'profile:Reader',
    });
    expect(attempt(record.steps['outer/inner'])?.profile).toBe('Reader');
  });

  it('refuses call-site addDirs on a strict roster call; the entry keeps its own (#707)', async ({
    stateDir,
    runs,
  }) => {
    const fake = capture('ok');
    const definition = (extra: boolean) =>
      defineWorkflow({
        ...base,
        name: 'roster-strict-dirs',
        strictProfiles: true,
        roster: defineRoster({ Reader: { harness: 'claude', tools: ['Read'], addDirs: ['docs'] } }),
        async run(ctx) {
          await ctx.roster.Reader.text('plain', { prompt });
          if (extra) await ctx.roster.Reader.text('extra', { prompt, addDirs: ['runs/a'] });
          return null;
        },
      });
    await expect(
      runs.run(definition(true), { stateDir, runId: 'strict', input: null, harness: fake.harness }),
    ).rejects.toThrow('strictProfiles forbids call-site addDirs');
    expect(fake.requests.map((request) => request.stepId)).toEqual(['plain']);
    expect(fake.requests[0]?.options).toMatchObject({ addDirs: ['docs'] });
    await runs.run(definition(false), {
      stateDir,
      runId: 'plain',
      input: null,
      harness: fake.harness,
    });
    expect(fake.requests[1]?.options).toMatchObject({ addDirs: ['docs'] });
  });

  it('appends the rules that bind adds to a Claude entry, and keeps its name, limits and denials (#745)', async ({
    stateDir,
    runs,
  }) => {
    const fake = capture('ok');
    const entry = {
      harness: 'claude',
      model: 'opus',
      tools: ['Read', 'Bash'],
      allowedTools: ['Read', 'Bash(git log:*)'],
      disallowedTools: ['Bash(git push:*)'],
      maxTurns: 40,
    } as const;
    const rules = ['Bash(swift build:*)', 'Bash(swift test:*)'];
    const definition = defineWorkflow({
      ...base,
      name: 'roster-rules',
      roster: defineRoster({ Tester: entry }),
      async run(ctx) {
        const tester = ctx.roster.Tester.bind({ allowedTools: [rules[0] ?? ''], addDirs: ['a'] });
        await tester
          .bind({ allowedTools: [rules[1] ?? ''], timeoutMs: 2_000 })
          .text('added', { prompt, addDirs: ['b'] });
        await ctx
          .within('w')
          .roster.Tester.bind({ allowedTools: rules })
          .text('within', { prompt });
        // The entry's own agent is as declared.
        await ctx.roster.Tester.text('plain', { prompt });
        await ctx.claude.text('raw', {
          prompt,
          model: entry.model,
          tools: entry.tools,
          allowedTools: [...entry.allowedTools, ...rules],
          disallowedTools: entry.disallowedTools,
          addDirs: ['a', 'b'],
        });
        return null;
      },
    });
    await runs.run(definition, {
      stateDir,
      runId: 'rules',
      input: null,
      harness: fake.harness,
      profileOverrides: [{ profile: 'Tester', maxTurns: 60 }],
    });
    const sent = Object.fromEntries(fake.requests.map((request) => [request.stepId, request]));
    const allowed = [...entry.allowedTools, ...rules];
    expect(sent['added']?.options).toMatchObject({
      tools: entry.tools,
      allowedTools: allowed,
      disallowedTools: entry.disallowedTools,
      addDirs: ['a', 'b'],
      maxTurns: 60,
      timeoutMs: 2_000,
    });
    expect(sent['w/within']?.options).toMatchObject({ allowedTools: allowed });
    expect(sent['plain']?.options).toMatchObject({ allowedTools: entry.allowedTools });
    const { steps, capabilities } = await readRun({ stateDir, runId: 'rules' });
    // The step names the entry and shows every rule; the manifest keeps the entry as declared.
    expect(attempt(steps['added'])).toMatchObject({
      profile: 'Tester',
      sources: { maxTurns: 'profile-override:0', timeoutMs: 'call-site' },
      request: { profile: 'Tester', allowedTools: allowed },
    });
    expect(capabilities?.profiles['Tester']?.claude.allowedTools).toEqual(entry.allowedTools);
    expect(attempt(steps['w/within'])?.profile).toBe('Tester');
    // A widened call fingerprints as a raw call that spells the whole list.
    expect(steps['added']?.fingerprint).toBe(steps['raw']?.fingerprint);
  });

  it('adds no tool, and refuses rules on a call or an entry of another harness (#745)', async ({
    stateDir,
    runs,
  }) => {
    const fake = capture('ok');
    const untyped = (agent: unknown) =>
      agent as {
        bind: (options: unknown) => { text: (id: string, options: unknown) => Promise<unknown> };
        text: (id: string, options: unknown) => Promise<unknown>;
      };
    const allowedTools = ['Bash(ls:*)'];
    const launch = (
      runId: string,
      body: (roster: Record<'Reader' | 'Shell' | 'Fixer' | 'Probe', unknown>) => Promise<unknown>,
      strict = false,
    ) =>
      runs.run(
        defineWorkflow({
          ...base,
          name: 'roster-rule-guards',
          harnesses: [third],
          ...(strict ? { strictProfiles: true } : {}),
          roster: defineRoster(
            {
              Reader: { harness: 'claude', tools: ['Read'] },
              Shell: { harness: 'claude', tools: ['Bash'], allowedTools: ['Bash(wc:*)'] },
              Fixer: { harness: 'codex' },
              Probe: { harness: 'third' },
            },
            { harnesses: [third] },
          ),
          async run(ctx) {
            await body(ctx.roster);
            return null;
          },
        }),
        { stateDir, runId, input: null, harness: fake.harness, adapters: { third: fake.adapter } },
      );
    // The entry has no Bash, so a Bash rule cannot give it one.
    await expect(
      launch('tool', ({ Reader }) => untyped(Reader).bind({ allowedTools }).text('t', { prompt })),
    ).rejects.toThrow('allowedTools rule "Bash(ls:*)" does not narrow an exposed tool.');
    for (const added of [undefined, { allowedTools }, { addDirs: ['a'] }])
      await expect(
        launch(`call-${String(Object.keys(added ?? {})[0])}`, ({ Shell }) => {
          const agent = added === undefined ? untyped(Shell) : untyped(Shell).bind(added);
          return agent.text('t', { prompt, allowedTools });
        }),
      ).rejects.toThrow('A bound agent call cannot set allowedTools; bind it instead');
    for (const name of ['Fixer', 'Probe'] as const)
      await expect(
        launch(name, (agents) =>
          untyped(agents[name]).bind({ allowedTools }).text('t', { prompt }),
        ),
      ).rejects.toThrow(
        `A roster agent cannot bind allowedTools; roster entry ${name} fixed it (ADR 0063).`,
      );
    await expect(
      launch('tools', ({ Shell }) =>
        untyped(Shell)
          .bind({ tools: ['Read'], allowedTools })
          .text('t', { prompt }),
      ),
    ).rejects.toThrow('A roster agent cannot bind tools; roster entry Shell fixed it (ADR 0063).');
    // A list that JSON could not hold is refused at the bind, as for addDirs.
    await expect(
      launch('list', ({ Shell }) =>
        untyped(Shell).bind({ allowedTools: 'Bash' }).text('t', { prompt }),
      ),
    ).rejects.toThrow('bind allowedTools must be an array.');
    await expect(
      launch(
        'strict',
        ({ Shell }) => untyped(Shell).bind({ allowedTools }).text('t', { prompt }),
        true,
      ),
    ).rejects.toThrow('strictProfiles forbids call-site allowedTools; declare a roster entry.');
    expect(fake.requests).toEqual([]);
  });

  it('resolves an inline child against its own roster', async ({ stateDir, runs }) => {
    const fake = capture('ok');
    const child = defineWorkflow({
      ...base,
      name: 'child',
      roster: defineRoster({ Reviewer: { harness: 'codex', model: 'gpt-5-codex' } }),
      async run(ctx) {
        const untyped = ctx.roster as Readonly<Record<string, unknown>>;
        const names: readonly string[] = ['Clerk', 'toString', 'constructor'];
        return {
          output: (await ctx.roster.Reviewer.text('review', { prompt })).output,
          missing: names.every((name) => untyped[name] === undefined),
        };
      },
    });
    const parent = defineWorkflow({
      ...base,
      name: 'parent',
      roster: defineRoster({
        Reviewer: { harness: 'claude', model: 'opus' },
        Clerk: { harness: 'claude' },
      }),
      async run(ctx) {
        const inner = await ctx.workflow('child', child, null);
        await ctx.roster.Reviewer.text('after', { prompt });
        return inner;
      },
    });
    const result = await runs.run(parent, {
      stateDir,
      runId: 'children',
      input: null,
      harness: fake.harness,
    });
    expect(result.output).toEqual({ output: 'ok', missing: true });
    const sent = Object.fromEntries(fake.requests.map((request) => [request.stepId, request]));
    expect(sent['child/review']).toMatchObject({
      harness: 'codex',
      options: { model: 'gpt-5-codex' },
    });
    expect(sent['after']).toMatchObject({ harness: 'claude', options: { model: 'opus' } });
  });

  it('gives a workflow without a roster an empty, frozen ctx.roster', async ({
    stateDir,
    runs,
  }) => {
    const definition = defineWorkflow({
      ...base,
      name: 'no-roster',
      run: (ctx) =>
        Promise.resolve({
          keys: Object.keys(ctx.roster),
          frozen: Object.isFrozen(ctx.roster),
          prototype: Object.getPrototypeOf(ctx.roster) as unknown,
        }),
    });
    const result = await runs.run(definition, { stateDir, runId: 'empty', input: null });
    expect(result.output).toEqual({ keys: [], frozen: true, prototype: null });
  });
});

// ADR 0063 section 3: ctx.roster.X equals the harness client bound to the entry, so a schema's
// transforms must apply once on every path, whatever the entry's options pass through first.
describe('registered harness option transforms (#620)', () => {
  const seen: unknown[] = [];
  /** What an author writes; the schema's output type would show the transformed values. */
  interface MappedOptions {
    readonly prompt: string;
    readonly tag?: string;
    readonly owner?: string;
    readonly model?: string;
    readonly addDirs?: readonly string[];
    readonly maxTurns?: number;
  }
  const mapped = defineHarness({
    name: 'mapped',
    revision: 1,
    options: z.object({
      prompt: z.string(),
      // Each parse appends again, so a second one shows. A described workflow needs the piped
      // output schema, because a bare transform has no JSON Schema.
      tag: z
        .string()
        .transform((tag) => `${tag}!`)
        .pipe(z.string())
        .optional(),
      // The output is not valid input, so a second parse fails.
      owner: z
        .string()
        .transform((name) => ({ name }))
        .pipe(z.object({ name: z.string() }))
        .optional(),
      model: z
        .enum(['fast', 'deep'])
        .transform((model) => `vendor/${model}`)
        .pipe(z.string())
        .optional(),
      addDirs: z.array(z.string()).default(['base']),
      maxTurns: z.number().int().max(20).optional(),
    }) as unknown as z.ZodType<MappedOptions>,
    capabilities: { structuredOutput: 'native' },
    capabilityKeys: ['tag'],
    access: (options) => {
      seen.push(options.tag);
      return options.tag === undefined || options.tag === 'a!' ? 'read' : 'exec';
    },
  });
  const authored = { tag: 'a', owner: 'ann', model: 'fast' } as const;
  const sent = {
    prompt,
    tag: 'a!',
    owner: { name: 'ann' },
    model: 'vendor/fast',
    addDirs: ['base'],
  };
  const shared = { ...base, name: 'mapped-options', harnesses: [mapped] } as const;
  const entry = { harness: 'mapped', ...authored } as const;

  it('sends one request and fingerprint for an entry, a defaults block, a bound and a raw call', async ({
    runs,
  }) => {
    const definitions = {
      roster: defineWorkflow({
        ...shared,
        roster: defineRoster({ Tagger: entry }, { harnesses: [mapped] }),
        run: async (ctx) => (await ctx.roster.Tagger.text('call', { prompt })).output,
      }),
      defaults: defineWorkflow({
        ...shared,
        defaults: { harnesses: { mapped: { ...authored } } },
        run: async (ctx) => (await ctx.agent('mapped').text('call', { prompt })).output,
      }),
      bound: defineWorkflow({
        ...shared,
        run: async (ctx) =>
          (await ctx.agent('mapped').bind(authored).text('call', { prompt })).output,
      }),
      raw: defineWorkflow({
        ...shared,
        run: async (ctx) =>
          (await ctx.agent('mapped').text('call', { prompt, ...authored })).output,
      }),
    };
    const fingerprints = new Set<string | undefined>();
    for (const [path, definition] of Object.entries(definitions)) {
      const fake = capture('ok');
      const stateDir = await tempDir();
      seen.length = 0;
      await runs.run(definition, {
        stateDir,
        runId: 'mapped',
        input: null,
        adapters: { mapped: fake.adapter },
      });
      expect(fake.requests[0]?.options, path).toMatchObject(sent);
      expect(seen.at(-1), path).toBe('a!');
      expect(seen, path).not.toContain('a!!');
      const record = await readRun({ stateDir, runId: 'mapped' });
      expect(record.steps['call']?.request?.model, path).toBe('vendor/fast');
      fingerprints.add(record.steps['call']?.fingerprint);
    }
    expect(fingerprints.size).toBe(1);
  });

  it('lets call addDirs replace a schema default, as on a bound call', async ({
    stateDir,
    runs,
  }) => {
    const fake = capture('ok');
    const definition = defineWorkflow({
      ...shared,
      roster: defineRoster(
        { Plain: { harness: 'mapped' }, Rooted: { harness: 'mapped', addDirs: ['own'] } },
        { harnesses: [mapped] },
      ),
      async run(ctx) {
        await ctx.roster.Plain.text('entry', { prompt, addDirs: ['c'] });
        await ctx
          .agent('mapped')
          .bind({})
          .text('bound', { prompt, addDirs: ['c'] });
        await ctx.roster.Rooted.text('rooted', { prompt, addDirs: ['c'] });
        return null;
      },
    });
    await runs.run(definition, {
      stateDir,
      runId: 'dirs',
      input: null,
      adapters: { mapped: fake.adapter },
    });
    expect(fake.requests.map((request) => request.options.addDirs)).toEqual([
      ['c'],
      ['c'],
      ['own', 'c'],
    ]);
  });

  it('keeps a limit that the schema defaults in the fingerprint, as on a bound call', async ({
    runs,
  }) => {
    const options: z.ZodType<{
      readonly prompt: string;
      readonly maxTurns?: number;
      readonly maxBudgetUsd?: number;
    }> = z.object({
      prompt: z.string(),
      maxTurns: z.number().int().positive().default(5),
      maxBudgetUsd: z.number().positive().default(2),
    });
    const limited = defineHarness({
      name: 'limited',
      revision: 1,
      options,
      capabilities: { structuredOutput: 'native' },
      access: () => 'read',
    });
    const parts = { ...base, name: 'limited-options', harnesses: [limited] } as const;
    const definitions = {
      bound: defineWorkflow({
        ...parts,
        run: async (ctx) => (await ctx.agent('limited').bind({}).text('call', { prompt })).output,
      }),
      defaults: defineWorkflow({
        ...parts,
        defaults: { harnesses: { limited: {} } },
        run: async (ctx) => (await ctx.agent('limited').text('call', { prompt })).output,
      }),
      roster: defineWorkflow({
        ...parts,
        roster: defineRoster({ Limited: { harness: 'limited' } }, { harnesses: [limited] }),
        run: async (ctx) => (await ctx.roster.Limited.text('call', { prompt })).output,
      }),
      // The entry's own limits are launch policy: they are sent, but are no part of the fingerprint.
      set: defineWorkflow({
        ...parts,
        roster: defineRoster(
          { Limited: { harness: 'limited', maxTurns: 3, maxBudgetUsd: 1 } },
          { harnesses: [limited] },
        ),
        run: async (ctx) => (await ctx.roster.Limited.text('call', { prompt })).output,
      }),
    };
    const fingerprints = new Set<string | undefined>();
    for (const [path, definition] of Object.entries(definitions)) {
      const fake = capture('ok');
      const stateDir = await tempDir();
      await runs.run(definition, {
        stateDir,
        runId: 'limited',
        input: null,
        adapters: { limited: fake.adapter },
      });
      expect(fake.requests[0]?.options, path).toMatchObject(
        path === 'set' ? { maxTurns: 3, maxBudgetUsd: 1 } : { maxTurns: 10, maxBudgetUsd: 0.5 },
      );
      const record = await readRun({ stateDir, runId: 'limited' });
      fingerprints.add(record.steps['call']?.fingerprint);
    }
    expect(fingerprints.size).toBe(1);
  });

  it('checks a limit from launch policy against the schema without parsing its output', async ({
    stateDir,
    runs,
  }) => {
    const fake = capture('ok');
    const definition = defineWorkflow({
      ...shared,
      roster: defineRoster({ Tagger: entry }, { harnesses: [mapped] }),
      run: async (ctx) => (await ctx.roster.Tagger.text('call', { prompt })).output,
    });
    const options = { stateDir, input: null, adapters: { mapped: fake.adapter } };
    await expect(
      runs.run(definition, {
        ...options,
        runId: 'over',
        profileOverrides: [{ profile: 'Tagger', maxTurns: 21 }],
      }),
    ).rejects.toThrow('Invalid harness mapped options: maxTurns');
    expect(fake.requests).toEqual([]);
    await runs.run(definition, {
      ...options,
      runId: 'within',
      profileOverrides: [{ profile: 'Tagger', maxTurns: 20 }],
    });
    expect(fake.requests[0]?.options).toMatchObject({ ...sent, maxTurns: 20 });
  });

  it('classifies and delegates an entry by its once-parsed options under requireGrants', async ({
    stateDir,
    runs,
  }) => {
    const child = defineWorkflow({
      ...shared,
      name: 'mapped-child',
      roster: defineRoster(
        // No model of its own: it takes the parent entry's, which its schema then maps once.
        { Tagger: { harness: 'mapped', tag: 'a' } },
        { harnesses: [mapped] },
      ),
      run: async (ctx) => (await ctx.roster.Tagger.text('call', { prompt })).output,
    });
    const definition = defineWorkflow({
      ...shared,
      requireGrants: true,
      roster: defineRoster({ Tagger: entry }, { harnesses: [mapped] }),
      children: [child],
      async run(ctx) {
        await ctx.roster.Tagger.text('call', { prompt });
        return ctx.workflow('child', child, null);
      },
    });
    const live = resolveCapabilities(definition);
    expect(live.profiles['Tagger']).toMatchObject({
      access: 'read',
      harnesses: { mapped: { tag: 'a!', owner: { name: 'ann' }, model: 'vendor/fast' } },
      harnessInputs: { mapped: authored },
      harnessCapabilities: { mapped: { tag: 'a!' } },
    });
    expect(capabilityManifest(definition).profiles['Tagger']).not.toHaveProperty('harnessInputs');
    const fake = capture('ok');
    const record = await runs.run(definition, {
      stateDir,
      runId: 'granted',
      input: null,
      adapters: { mapped: fake.adapter },
    });
    expect(fake.requests.map((request) => request.options)).toMatchObject([
      sent,
      { prompt, tag: 'a!', model: 'vendor/fast' },
    ]);
    expect(JSON.stringify(record.capabilities)).not.toContain('harnessInputs');
  });

  it('classifies a role whose harness refuses an empty prompt by its access function (#886)', () => {
    const access = vi.fn((options: { prompt?: string; mode?: 'look' | 'fix' | undefined }) =>
      options.mode === 'fix' ? 'write' : 'read',
    );
    const strict = defineHarness({
      name: 'strict',
      revision: 1,
      options: z.object({ prompt: z.string().min(1), mode: z.enum(['look', 'fix']).optional() }),
      capabilities: { structuredOutput: 'native' },
      access,
    });
    const { capabilities } = describeWorkflow(
      defineWorkflow({
        name: 'strict-prompt',
        version: '1',
        input: z.null(),
        output: z.null(),
        requireGrants: true,
        harnesses: [strict],
        roster: defineRoster(
          { Reader: { harness: 'strict' }, Fixer: { harness: 'strict', mode: 'fix' } },
          { harnesses: [strict] },
        ),
        run: () => Promise.resolve(null),
      }),
    );
    expect(capabilities.profiles['Reader']).toMatchObject({
      access: 'read',
      harnessAccess: { strict: 'read' },
    });
    expect(capabilities.profiles['Fixer']?.access).toBe('write');
    expect(capabilities.profiles['text']?.access).toBe('read');
    expect(capabilities.requiredGrants).toEqual(['Fixer']);
    // A role has no prompt, so the classifier gets an empty one.
    expect(access).toHaveBeenCalledWith({ mode: 'fix', prompt: '' });
  });
});

describe('launch overrides and grants', () => {
  it('raises an entry limit on resume with a profile override and records the entry', async ({
    stateDir,
    runs,
  }) => {
    const turnLimit = new HarnessError({
      harness: 'claude',
      kind: 'turn-limit',
      exit: { code: 1, signal: null },
      stderr: '',
      stdout: '',
      reason: '',
      failure: {
        reason: 'limit reached',
        subtype: 'turn-limit',
        terminalReason: null,
        apiStatus: null,
        sessionId: 'failed',
        usage: { inputTokens: 1, outputTokens: 1, costUsd: 0.01 },
        turns: 40,
      },
    });
    const sent: AgentRequest[] = [];
    let fail = true;
    const harness = {
      invoke: (request: AgentRequest) => {
        sent.push(request);
        return fail ? Promise.reject(turnLimit) : Promise.resolve({ text: 'ok', sessionId: null });
      },
    };
    const definition = defineWorkflow({
      ...base,
      name: 'roster-resume',
      roster: defineRoster({ Reviewer: { harness: 'claude', tools: ['Read'], maxTurns: 40 } }),
      async run(ctx) {
        return (await ctx.roster.Reviewer.text('review', { prompt })).output;
      },
    });
    const options = { stateDir, runId: 'resume', input: null, harness };
    await expect(runs.run(definition, options)).rejects.toThrow(
      '--resume --profile Reviewer.maxTurns=',
    );
    fail = false;
    const result = await runs.run(definition, {
      ...options,
      resume: true,
      profileOverrides: [{ profile: 'Reviewer', maxTurns: 60 }],
    });
    expect(result.output).toBe('ok');
    expect(sent.map((request) => (request.options as { maxTurns?: number }).maxTurns)).toEqual([
      40, 60,
    ]);
    const last = attempt((await readRun({ stateDir, runId: 'resume' })).steps['review']);
    expect(last).toMatchObject({
      profile: 'Reviewer',
      policy: { maxTurns: 60 },
      sources: { maxTurns: 'profile-override:0' },
    });
  });

  it('needs a grant for a write-capable entry under requireGrants', async ({ stateDir, runs }) => {
    const fake = capture('ok');
    const definition = defineWorkflow({
      ...base,
      name: 'roster-grants',
      requireGrants: true,
      roster: defineRoster({
        Mechanic: { harness: 'codex', sandbox: 'workspace-write' },
        Clerk: { harness: 'claude' },
      }),
      async run(ctx) {
        await ctx.roster.Clerk.text('note', { prompt });
        return (await ctx.roster.Mechanic.text('fix', { prompt })).output;
      },
    });
    await expect(
      runs.run(definition, { stateDir, runId: 'grants', input: null, harness: fake.harness }),
    ).rejects.toThrow('--grant Mechanic, --grant write, or --grant all');
    expect(fake.requests).toEqual([]);
    const result = await runs.run(definition, {
      stateDir,
      runId: 'granted',
      input: null,
      harness: fake.harness,
      grants: ['Mechanic'],
    });
    expect(result.output).toBe('ok');
    const record = await readRun({ stateDir, runId: 'granted' });
    expect(record.capabilities?.requiredGrants).toEqual(['Mechanic']);
    expect(Object.keys(record.grantedProfiles ?? {})).toEqual(['Mechanic']);
  });

  it('pins a named grant to the harness an entry is pinned to', () => {
    const role = (
      entry: object,
      harnesses: Parameters<typeof resolveCapabilities>[0]['harnesses'] = [],
    ) => {
      const resolved = resolveCapabilities({
        name: 'repinned',
        harnesses,
        roster: { Worker: entry },
      }).profiles['Worker'];
      if (!resolved) throw new Error('Worker did not resolve.');
      return resolved;
    };
    // Bare Claude and Codex entries have the same tools, rules and sandbox; only the pin differs.
    const claude = role({ harness: 'claude' });
    const codex = role({ harness: 'codex' });
    expect(profileGrantDigest(codex)).not.toBe(profileGrantDigest(claude));
    expect(() => {
      requireGrant(codex, ['Worker'], { Worker: profileGrantDigest(claude) }, 'write');
    }).toThrow('--grant Worker');
    // Two write-capable registered harnesses with identical controls: the grant follows the pin.
    const writer = (name: string) => defineHarness({ ...third, name, access: () => 'write' });
    const alpha = writer('alpha');
    const beta = writer('beta');
    const granted = role({ harness: 'alpha' }, [alpha, beta]);
    const repinned = role({ harness: 'beta' }, [alpha, beta]);
    expect(repinned.access).toBe('write');
    const pins = { Worker: profileGrantDigest(granted) };
    expect(() => {
      requireGrant(granted, ['Worker'], pins);
    }).not.toThrow();
    expect(() => {
      requireGrant(repinned, ['Worker'], pins);
    }).toThrow('--grant Worker');
    // An unpinned role keeps the digest it had before rosters, so saved grant pins hold: the
    // unpinned text role with the edit preset's tools and sandbox digests as that preset did.
    const unpinned = resolveCapabilities({
      defaults: {
        claude: { tools: ['Read', 'Grep', 'Glob', 'Edit', 'Write'] },
        codex: { sandbox: 'workspace-write' },
      },
    }).profiles['text'];
    if (!unpinned) throw new Error('text did not resolve.');
    expect(profileGrantDigest(unpinned)).toBe(
      '4a87c86d2adce1b7712d584da2a0cf6a16c3daf76fc049310af0af38ef53f5f9',
    );
  });

  it('delegates a shared roster entry to an inline child under requireGrants', async ({
    stateDir,
    runs,
  }) => {
    const fake = capture('ok');
    const shared = defineRoster({ Mechanic: { harness: 'codex', sandbox: 'workspace-write' } });
    const child = defineWorkflow({
      ...base,
      name: 'child',
      roster: shared,
      async run(ctx) {
        return (await ctx.roster.Mechanic.text('fix', { prompt })).output;
      },
    });
    const wider = defineWorkflow({
      ...base,
      name: 'wider-child',
      roster: defineRoster({
        Mechanic: { harness: 'codex', sandbox: 'workspace-write', networkAccess: true },
      }),
      async run(ctx) {
        return (await ctx.roster.Mechanic.text('fix', { prompt })).output;
      },
    });
    const parent = (inner: typeof child | typeof wider) =>
      defineWorkflow({
        ...base,
        name: 'parent',
        requireGrants: true,
        roster: shared,
        run: (ctx) => ctx.workflow('child', inner, null),
      });
    const result = await runs.run(parent(child), {
      stateDir,
      runId: 'delegated',
      input: null,
      harness: fake.harness,
      grants: ['Mechanic'],
    });
    expect(result.output).toBe('ok');
    await expect(
      runs.run(parent(wider), {
        stateDir,
        runId: 'exceeds',
        input: null,
        harness: fake.harness,
        grants: ['Mechanic'],
      }),
    ).rejects.toThrow('Child role wider-child.Mechanic exceeds parent role Mechanic');
  });

  it('keeps defaults off unpinned blocks and holds a child to the parent entry pin', async ({
    stateDir,
    runs,
  }) => {
    const fake = capture('ok');
    const defaults = { codex: { sandbox: 'workspace-write' } } as const;
    const child = defineWorkflow({
      ...base,
      name: 'writer-child',
      defaults,
      roster: defineRoster({ Reviewer: { harness: 'codex', sandbox: 'workspace-write' } }),
      async run(ctx) {
        return (await ctx.roster.Reviewer.text('fix', { prompt })).output;
      },
    });
    const parent = defineWorkflow({
      ...base,
      name: 'reader-parent',
      requireGrants: true,
      defaults,
      roster: defineRoster({ Reviewer: { harness: 'claude', tools: ['Read'] } }),
      run: (ctx) => ctx.workflow('child', child, null),
    });
    // The Claude reader's Codex block stays read-only despite defaults.codex, so its pinned
    // access needs no grant and carries no Codex sandbox to a child.
    const manifest = capabilityManifest(parent, { requireGrants: true });
    expect(manifest.profiles['Reviewer']).toMatchObject({
      harness: 'claude',
      access: 'read',
      codexAccess: 'read',
      codex: { sandbox: 'read-only' },
    });
    expect(manifest.requiredGrants).toEqual(['text']);
    await expect(
      runs.run(parent, {
        stateDir,
        runId: 'repinned',
        input: null,
        harness: fake.harness,
        grants: ['text'],
      }),
    ).rejects.toThrow(
      'Child role writer-child.Reviewer exceeds parent role Reviewer: harness (codex; the parent role is pinned to claude)',
    );
    expect(fake.requests).toEqual([]);
  });

  it('refuses a child above a pinned parent entry, and ignores restrictions it cannot run under', async ({
    stateDir,
    runs,
  }) => {
    const fake = capture('ok');
    const reader = defineRoster({ Reviewer: { harness: 'claude', tools: ['Read'] } });
    const editor = defineWorkflow({
      ...base,
      name: 'editor-child',
      roster: defineRoster({ Reviewer: { harness: 'claude', tools: ['Read', 'Edit'] } }),
      async run(ctx) {
        return (await ctx.roster.Reviewer.text('edit', { prompt })).output;
      },
    });
    const parent = defineWorkflow({
      ...base,
      name: 'reader-parent',
      requireGrants: true,
      roster: reader,
      run: (ctx) => ctx.workflow('child', editor, null),
    });
    await expect(
      runs.run(parent, { stateDir, runId: 'editor', input: null, harness: fake.harness }),
    ).rejects.toThrow('Child role editor-child.Reviewer exceeds parent role Reviewer');
    // A Codex entry under an unpinned parent role need not repeat Claude-only restrictions.
    const restricted = { claude: { disallowedTools: ['Bash'], strictMcpConfig: true } } as const;
    const codexChild = defineWorkflow({
      ...base,
      name: 'codex-child',
      defaults: restricted,
      roster: defineRoster({ Fixer: { harness: 'codex' } }),
      async run(ctx) {
        return (await ctx.roster.Fixer.text('fix', { prompt })).output;
      },
    });
    const unpinned = defineWorkflow({
      ...base,
      name: 'profile-parent',
      requireGrants: true,
      defaults: restricted,
      // Fixer maps onto the parent's unpinned text role.
      run: (ctx) => ctx.workflow('child', codexChild, null, { profiles: { Fixer: 'text' } }),
    });
    const result = await runs.run(unpinned, {
      stateDir,
      runId: 'unpinned',
      input: null,
      harness: fake.harness,
    });
    expect(result.output).toBe('ok');
  });
});

/** The first ConfigurationError on an error's cause chain. */
function configurationCause(error: unknown): unknown {
  let cause = error;
  while (cause instanceof Error && !(cause instanceof ConfigurationError)) cause = cause.cause;
  return cause;
}

/** Assert that `error` carries a ConfigurationError naming `text` and pointing at rosters. */
function expectRosterRefusal(error: unknown, text: string): void {
  const cause = configurationCause(error);
  expect(cause).toBeInstanceOf(ConfigurationError);
  const message = (cause as Error).message;
  expect(message).toContain(text);
  expect(message).toContain('defineRoster');
  expect(message).toContain('roster');
}

describe('removed profile surface (#726)', () => {
  // The definitions are cast past the types, which no longer admit the removed spellings.
  const removed = [
    {
      label: 'profiles',
      extra: { profiles: { scout: { claude: { tools: ['Read'] } } } },
      text: 'declares profiles, which were removed (#726)',
    },
    {
      label: 'defaults.profile',
      extra: { defaults: { profile: 'text' } },
      text: 'sets defaults.profile, which was removed (#726)',
    },
  ] as const;

  it.for(removed)(
    'refuses $label before any harness call or record, in describe and as an inline child',
    async ({ extra, text }, { stateDir, runs }) => {
      const fake = capture();
      const definition = defineWorkflow({
        ...base,
        name: 'removed',
        run: (ctx: WorkflowContext) => ctx.claude.text('ask', { prompt }),
        ...extra,
      } as never);
      const options = { stateDir, input: null, harness: fake.harness };
      const error: unknown = await runs
        .run(definition, { ...options, runId: 'root' })
        .catch((cause: unknown) => cause);
      expect(error).toBeInstanceOf(ConfigurationError);
      expectRosterRefusal(error, `Workflow removed ${text}`);
      await expect(readRun({ stateDir, runId: 'root' })).rejects.toThrow();
      expect(() => describeWorkflow(definition)).toThrow(ConfigurationError);
      expect(() => describeWorkflow(definition)).toThrow(`Workflow removed ${text}`);
      // An undeclared inline child is refused when the parent dispatches it, before its body.
      const parent = defineWorkflow({
        ...base,
        name: 'parent',
        run: (ctx) => ctx.workflow('child', definition, null),
      });
      expectRosterRefusal(
        await runs.run(parent, { ...options, runId: 'child' }).catch((cause: unknown) => cause),
        `Workflow removed ${text}`,
      );
      // A declared child is refused as the parent's tree is validated.
      expect(() => describeWorkflow({ ...parent, children: [definition] })).toThrow(
        `Workflow removed ${text}`,
      );
      expect(fake.requests).toEqual([]);
    },
  );

  it.for(['claude', 'codex', 'third'] as const)(
    'refuses a raw profile call option on %s without invoking the adapter, also in a settled map',
    async (harness, { stateDir, runs }) => {
      const fake = capture();
      const call = (ctx: {
        readonly claude: { text: (id: string, options: never) => Promise<unknown> };
        readonly codex: { text: (id: string, options: never) => Promise<unknown> };
        agent: (name: 'third') => { text: (id: string, options: never) => Promise<unknown> };
      }) => {
        const client = harness === 'third' ? ctx.agent('third') : ctx[harness];
        return client.text('raw', { prompt, profile: 'text' } as never);
      };
      const options = {
        stateDir,
        input: null,
        harness: fake.harness,
        adapters: { third: fake.adapter },
      };
      const raw = defineWorkflow({
        ...base,
        name: 'raw-profile',
        harnesses: [third],
        run: (ctx) => call(ctx),
      });
      expectRosterRefusal(
        await runs.run(raw, { ...options, runId: 'raw' }).catch((cause: unknown) => cause),
        'Step "raw": the profile call option was removed (#726)',
      );
      const saved = await readRun({ stateDir, runId: 'raw' });
      expect(saved.status).toBe('failed');
      expect(saved.steps['raw']).toBeUndefined();
      // A settled map never journals the refusal as item data: the run still fails.
      let settled = false;
      const mapped = defineWorkflow({
        ...base,
        name: 'raw-profile-map',
        harnesses: [third],
        async run(ctx) {
          await ctx.map('items', [1], { concurrency: 1, onError: 'return' }, () => call(ctx));
          settled = true;
          return null;
        },
      });
      expectRosterRefusal(
        await runs.run(mapped, { ...options, runId: 'map' }).catch((cause: unknown) => cause),
        'the profile call option was removed (#726)',
      );
      expect(settled).toBe(false);
      expect(fake.requests).toEqual([]);
    },
  );

  it('refuses profile at bind time, before any call', async ({ stateDir, runs }) => {
    const fake = capture();
    let bound = false;
    const definition = defineWorkflow({
      ...base,
      name: 'bind-profile',
      run(ctx) {
        ctx.claude.bind({ profile: 'text' } as never);
        bound = true;
        return Promise.resolve(null);
      },
    });
    expectRosterRefusal(
      await runs
        .run(definition, { stateDir, runId: 'bind', input: null, harness: fake.harness })
        .catch((cause: unknown) => cause),
      'bind cannot set profile; it was removed (#726)',
    );
    expect(bound).toBe(false);
    expect(fake.requests).toEqual([]);
  });

  it('still records a roster call under its entry through the internal role channel', async ({
    stateDir,
    runs,
  }) => {
    const fake = capture();
    const definition = defineWorkflow({
      ...base,
      name: 'role-channel',
      harnesses: [third],
      roster,
      run: async (ctx) => (await ctx.roster.Clerk.text('clerk', { prompt })).output,
    });
    await runs.run(definition, { stateDir, runId: 'channel', input: null, harness: fake.harness });
    const saved = await readRun({ stateDir, runId: 'channel' });
    expect(attempt(saved.steps['clerk'])).toMatchObject({ profile: 'Clerk' });
    expect(fake.requests[0]?.options).not.toHaveProperty('profile');
  });
});
