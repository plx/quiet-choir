// Grants, grant pins and launch overrides on roster entries (ADR 0063 sections 4-5, #705/#708),
// which replaced the profile cases removed with profiles (#726), plus the counterparts of
// harness-controls.test.ts:667 and harness-registry.test.ts:232. defineRoster
// deep-freezes its entries, so a case that edits a role between runs builds a second definition
// from a factory. Every agent entry is a declared role, so the launch preflight refuses an ungranted
// elevated entry before the body runs and before any record exists; the call-time grant cause and
// hint are reached only through a raw class-only call in a workflow that has a roster.
import { join } from 'node:path';
import { describe, expect, vi } from 'vitest';
import {
  ConfigurationError,
  defineHarness,
  defineRoster,
  defineWorkflow,
  FileRunStore,
  HarnessError,
  readRun,
  WorkflowRunError,
  z,
  type ClaudeOptions,
  type Harness,
  type HarnessAdapter,
  type OwnedRunStore,
  type RunStore,
} from '../src/index.js';
import { GrantRequiredError } from '../src/workflow/runtime/configuration-error.js';
import {
  parseProfileOverride,
  profileGrantDigest,
  requireGrant,
  resolveCapabilities,
  validateProfileOverrides,
  capabilityManifest,
} from '../src/workflow/runtime/profiles.js';
import { runNextCommands } from '../src/workflow/loader/next-commands.js';
import { it } from './setup/state-dir.js';

const prompt = 'x';
const runId = 'roster-grants';
const base = { name: 'roster-grants', version: '1', input: z.null(), output: z.string() } as const;
const reply = {
  text: 'ok',
  sessionId: 'session',
  usage: { inputTokens: 10, outputTokens: 2, costUsd: 0.31 },
};
const fixerMessage =
  'Role Fixer requires write access. Retry with --grant Fixer, --grant write, or --grant all.';
/** The write entry most cases grant: Claude with Read and Edit. */
const fixer = { harness: 'claude', tools: ['Read', 'Edit'] } as const;

/** A fake harness whose calls are counted; it answers `reply` unless told otherwise. */
function fake() {
  const invoke = vi.fn<Harness['invoke']>().mockResolvedValue(reply);
  return { invoke, harness: { invoke } };
}

/** A Fixer workflow (ctx.now, then the entry), with the grant layer as given (#577). */
const fixerWorkflow = (requireGrants?: boolean) =>
  defineWorkflow({
    ...base,
    ...(requireGrants === undefined ? {} : { requireGrants }),
    roster: defineRoster({ Fixer: fixer }),
    async run(ctx) {
      await ctx.now('prepare');
      return (await ctx.roster.Fixer.text('fix', { prompt })).output;
    },
  });

/** The first GrantRequiredError on an error's cause chain. */
function grantCause(error: unknown): unknown {
  let cause = error;
  while (cause instanceof Error && !(cause instanceof GrantRequiredError)) cause = cause.cause;
  return cause;
}

describe('launch overrides and the manifest', () => {
  it('merges the entry, defaults, named launch rules and step policy in order', async ({
    stateDir,
    runs,
  }) => {
    const { invoke, harness } = fake();
    const definition = defineWorkflow({
      ...base,
      defaults: { maxTurns: 11, maxBudgetUsd: 0.8, claude: { model: 'sonnet' } },
      roster: defineRoster({
        Scout: {
          harness: 'claude',
          tools: ['Read', 'Grep', 'Glob'],
          maxTurns: 30,
          description: 'Reads source',
        },
      }),
      async run(ctx) {
        return (await ctx.roster.Scout.text('read', { prompt })).output;
      },
    });
    const run = await runs.run(definition, {
      stateDir,
      runId,
      input: null,
      harness,
      profileOverrides: [
        { profile: '*', maxTurns: 50, timeoutMs: 6000 },
        { profile: 'Scout', maxTurns: 60 },
      ],
      policy: [{ match: 'read', maxBudgetUsd: 4 }],
    });
    expect(invoke.mock.calls[0]?.[0].options).toEqual({
      isolation: 'restricted',
      prompt,
      model: 'sonnet',
      tools: ['Read', 'Grep', 'Glob'],
      allowedTools: ['Read', 'Grep', 'Glob'],
      maxTurns: 60,
      maxBudgetUsd: 4,
      timeoutMs: 6000,
    });
    expect(run.steps['read']?.attemptHistory?.[0]).toMatchObject({
      profile: 'Scout',
      requestedModel: 'sonnet',
      sources: {
        maxTurns: 'profile-override:1',
        maxBudgetUsd: 'override:0',
        timeoutMs: 'profile-override:0',
      },
    });
  });

  it('infers entry access from tools and narrower rules, and lists required grants', () => {
    const manifest = capabilityManifest(
      defineWorkflow({
        ...base,
        requireGrants: true,
        // Declared out of alphabetical order.
        roster: defineRoster({
          Fixer: {
            harness: 'claude',
            tools: ['Read', 'Edit', 'Bash'],
            allowedTools: ['Read', 'Edit', 'Bash(npm test:*)'],
          },
          Writer: { harness: 'claude', tools: ['Write'] },
          Custom: { harness: 'claude', tools: ['mcp__fixture__update'] },
        }),
        run: () => Promise.resolve('ok'),
      }),
    );
    expect(manifest.profiles['Fixer']?.access).toBe('exec');
    expect(manifest.profiles['Writer']).toMatchObject({
      access: 'write',
      claude: { allowedTools: ['Write'] },
    });
    expect(manifest.profiles['Custom']?.access).toBe('exec');
    expect(manifest.requiredGrants).toEqual(['Custom', 'Fixer', 'Writer']);
  });

  it('parses entry override rules and validates entry names for overrides and grants', async ({
    stateDir,
    runs,
  }) => {
    expect(parseProfileOverride('Reviewer.maxTurns=60')).toEqual({
      profile: 'Reviewer',
      maxTurns: 60,
    });
    expect(parseProfileOverride('*.timeoutMs=1800000')).toEqual({
      profile: '*',
      timeoutMs: 1_800_000,
    });
    const run = vi.fn(() => Promise.resolve('ok'));
    const definition = defineWorkflow({
      ...base,
      roster: defineRoster({ Reviewer: { harness: 'claude', tools: ['Read'] } }),
      run,
    });
    const capabilities = resolveCapabilities(definition);
    expect(validateProfileOverrides([{ profile: 'Reviewer', maxTurns: 60 }], capabilities)).toEqual(
      [{ profile: 'Reviewer', maxTurns: 60 }],
    );
    expect(() =>
      validateProfileOverrides([{ profile: 'Reviewr', maxTurns: 60 }], capabilities),
    ).toThrow('Unknown override role');
    // The removed presets (#726) are unknown roles, so a saved rule naming one is refused too.
    for (const preset of ['readonly', 'edit'])
      expect(() =>
        validateProfileOverrides([{ profile: preset, maxTurns: 60 }], capabilities),
      ).toThrow(`Unknown override role: ${preset}.`);
    expect(() => validateProfileOverrides([{ profile: 'Reviewer' }], capabilities)).toThrow(
      'A role override must set a limit.',
    );
    const options = { stateDir, runId, input: null };
    await expect(
      runs.run(definition, { ...options, profileOverrides: [{ profile: 'Reviewr', maxTurns: 2 }] }),
    ).rejects.toThrow('Unknown override role');
    await expect(runs.run(definition, { ...options, grants: ['Reviewr'] })).rejects.toThrow(
      'Unknown grant',
    );
    expect(run).not.toHaveBeenCalled();
  });

  it.for(['turn-limit', 'budget-limit'] as const)(
    'reports %s with the entry cap, reported turns/spend and a usable flag',
    async (kind, { stateDir, runs }) => {
      const error = new HarnessError({
        harness: 'claude',
        kind,
        exit: { code: 1, signal: null },
        stderr: '',
        stdout: '',
        reason: '',
        failure: {
          reason: 'limit reached',
          subtype: kind,
          terminalReason: null,
          apiStatus: null,
          sessionId: 'failed',
          usage: reply.usage,
          turns: 30,
        },
      });
      const definition = defineWorkflow({
        ...base,
        roster: defineRoster({
          Scout: { harness: 'claude', tools: ['Read'], maxTurns: 30, maxBudgetUsd: 2 },
        }),
        async run(ctx) {
          return (await ctx.roster.Scout.text('ask', { prompt })).output;
        },
      });
      await expect(
        runs.run(definition, {
          stateDir,
          runId,
          input: null,
          harness: { invoke: () => Promise.reject(error) },
        }),
      ).rejects.toThrow(
        `--resume --profile Scout.${kind === 'turn-limit' ? 'maxTurns=60' : 'maxBudgetUsd=4'}`,
      );
      const saved = await readRun({ stateDir, runId });
      expect(saved.error).toContain('turns=30; costUsd=0.31');
      expect(saved.steps['ask']?.failedAttempts?.[0]?.usage?.costUsd).toBe(0.31);
      expect(saved.steps['ask']?.attemptHistory?.[0]?.errorKind).toBe(kind);
    },
  );

  it('keeps entry names and limits outside identity, persists rules, and detects semantic changes', async ({
    stateDir,
    runs,
  }) => {
    let name: 'Old' | 'New' = 'Old';
    let stop = true;
    const { invoke, harness } = fake();
    const reader = { harness: 'claude', tools: ['Read', 'Grep', 'Glob'] } as const;
    const renamed = (model?: string) =>
      defineWorkflow({
        ...base,
        roster: defineRoster({
          Old: reader,
          New: model === undefined ? reader : { ...reader, model },
        }),
        async run(ctx) {
          await ctx.roster[name].text('saved', { prompt });
          await ctx.roster[name].text('pending', { prompt: 'y' });
          if (stop) throw new Error('pause');
          return 'ok';
        },
      });
    const options = { stateDir, runId, input: null, harness };
    invoke.mockResolvedValueOnce(reply).mockRejectedValueOnce(new Error('limit'));
    await expect(runs.run(renamed(), options)).rejects.toThrow('limit');
    name = 'New';
    const overrides = [{ profile: '*', maxTurns: 60 }];
    await expect(
      runs.run(renamed(), { ...options, resume: true, profileOverrides: overrides }),
    ).rejects.toThrow('pause');
    stop = false;
    const result = await runs.run(renamed(), { ...options, resume: true });
    expect(invoke).toHaveBeenCalledTimes(3);
    expect(invoke.mock.calls[2]?.[0].options).toHaveProperty('maxTurns', 60);
    expect(result.profileOverrides).toEqual(overrides);
    expect(result.steps['pending']?.redefinitions).toBeUndefined();
    expect(result.steps['pending']?.attemptHistory?.map((attempt) => attempt.profile)).toEqual([
      'Old',
      'New',
    ]);
    await expect(
      runs.run(renamed('different'), { ...options, resume: true, acceptCodeChange: true }),
    ).rejects.toThrow('model changed');
  });
});

describe('launch grants on named entries', () => {
  // A named elevated entry is a declared role, so the launch preflight refuses it before the body
  // runs; the profile case's call-time refusal is not reachable through ctx.roster.
  it.for(['Fixer', 'write', 'exec', 'all'])(
    'enforces launch grants and saves %s for resume',
    async (grant, { stateDir, runs }) => {
      let stop = true;
      const body = vi.fn();
      const { invoke, harness } = fake();
      const definition = defineWorkflow({
        ...base,
        requireGrants: true,
        roster: defineRoster({ Fixer: fixer }),
        async run(ctx) {
          body();
          await ctx.roster.Fixer.text('fix', { prompt });
          if (stop) throw new Error('pause');
          return 'ok';
        },
      });
      const options = { stateDir, runId, input: null, harness };
      await expect(runs.run(definition, options)).rejects.toThrow(
        '--grant Fixer, --grant write, or --grant all',
      );
      expect(body).not.toHaveBeenCalled();
      await expect(runs.run(definition, { ...options, grants: [grant] })).rejects.toThrow('pause');
      stop = false;
      const result = await runs.run(definition, { ...options, resume: true });
      expect(result.grants).toEqual([grant]);
      expect(invoke).toHaveBeenCalledTimes(1);
      expect((await readRun({ stateDir, runId })).capabilities?.requiredGrants).toEqual(['Fixer']);
    },
  );

  // Refused at launch, not at the call (the call-time refusal is covered by the raw class-only call
  // below): no record, no body effect, and the same launch with the grant runs.
  it.for([
    { label: 'the definition', flag: true, extra: {} },
    { label: 'RunOptions', flag: undefined, extra: { requireGrants: true } },
  ] as const)(
    'refuses an ungranted entry before the body when $label opts in',
    async ({ flag, extra }, { stateDir, runs }) => {
      const { invoke, harness } = fake();
      const options = { stateDir, runId, input: null, harness, ...extra };
      const error: unknown = await runs
        .run(fixerWorkflow(flag), options)
        .catch((cause: unknown) => cause);
      expect(error).toBeInstanceOf(GrantRequiredError);
      expect(error).toBeInstanceOf(ConfigurationError);
      expect(error).toMatchObject({ profile: 'Fixer', access: 'write' });
      expect((error as Error).message).toBe(fixerMessage);
      expect(invoke).not.toHaveBeenCalled();
      await expect(readRun({ stateDir, runId })).rejects.toThrow();
      await expect(
        runs.run(fixerWorkflow(flag), { ...options, grants: ['Fixer'] }),
      ).resolves.toMatchObject({ status: 'completed' });
      expect((await readRun({ stateDir, runId })).capabilities?.requiredGrants).toEqual(['Fixer']);
    },
  );

  it('names exec access and the exec grant for an exec entry', async ({ stateDir, runs }) => {
    const definition = defineWorkflow({
      ...base,
      requireGrants: true,
      roster: defineRoster({ Runner: { harness: 'claude', tools: ['Bash'] } }),
      async run(ctx) {
        return (await ctx.roster.Runner.text('run', { prompt })).output;
      },
    });
    const { harness } = fake();
    const error: unknown = await runs
      .run(definition, { stateDir, runId, input: null, harness })
      .catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(GrantRequiredError);
    expect((error as Error).message).toBe(
      'Role Runner requires exec access. Retry with --grant Runner, --grant exec, or --grant all.',
    );
  });

  it('names a misspelled tool when it alone makes an entry exec (#780)', async ({
    stateDir,
    runs,
  }) => {
    const { invoke, harness } = fake();
    const refusal = async (entry: Pick<ClaudeOptions, 'tools' | 'extraArgs'>) => {
      const definition = defineWorkflow({
        ...base,
        requireGrants: true,
        roster: defineRoster({ Typo: { harness: 'claude', ...entry } }),
        async run(ctx) {
          return (await ctx.roster.Typo.text('ask', { prompt })).output;
        },
      });
      const error: unknown = await runs
        .run(definition, { stateDir, runId, input: null, harness })
        .catch((cause: unknown) => cause);
      expect(error).toBeInstanceOf(GrantRequiredError);
      return (error as Error).message;
    };
    const plain =
      'Role Typo requires exec access. Retry with --grant Typo, --grant exec, or --grant all.';
    const files = ['Read', 'Grep', 'Glob'];
    expect(await refusal({ tools: [...files, 'WebSerch'] })).toBe(
      `${plain} Only the unrecognized tool WebSerch makes this exec access; check its spelling first.`,
    );
    expect(await refusal({ tools: [...files, 'WebSerch', 'Edti'] })).toBe(
      `${plain} Only the unrecognized tools WebSerch, Edti make this exec access; check their spelling first.`,
    );
    // A known exec tool, an MCP tool or another exec control is a reason of its own.
    expect(await refusal({ tools: ['Bash', 'WebSerch'] })).toBe(plain);
    expect(await refusal({ tools: ['WebSerch', 'mcp__docs__search'] })).toBe(plain);
    expect(await refusal({ tools: ['WebSerch'], extraArgs: ['--verbose-x'] })).toBe(plain);
    expect(invoke).not.toHaveBeenCalled();
  });

  it('blames a misspelled default tool on the text role only when Codex is not exec too', () => {
    const refusal = (codex: object) => {
      const manifest = resolveCapabilities({
        defaults: { claude: { tools: ['WebSerch'] }, codex },
      });
      try {
        requireGrant(manifest.defaults, [], {});
      } catch (error) {
        return (error as GrantRequiredError).unrecognizedTools;
      }
      throw new Error('Expected a refusal.');
    };
    expect(refusal({})).toEqual(['WebSerch']);
    // Live search is not exec, so the misspelled name is still the only cause.
    expect(refusal({ webSearch: 'live' })).toEqual(['WebSerch']);
    expect(refusal({ isolation: 'inherit' })).toEqual([]);
  });

  // Refused at launch: --grant write does not cover an exec entry.
  it('does not treat write as exec permission for an entry', async ({ stateDir, runs }) => {
    const { invoke, harness } = fake();
    const definition = defineWorkflow({
      ...base,
      requireGrants: true,
      roster: defineRoster({ Runner: { harness: 'claude', tools: ['Bash'] } }),
      async run(ctx) {
        return (await ctx.roster.Runner.text('run', { prompt })).output;
      },
    });
    const options = { stateDir, runId, input: null, harness };
    await expect(runs.run(definition, { ...options, grants: ['write'] })).rejects.toThrow(
      'requires exec access',
    );
    expect(invoke).not.toHaveBeenCalled();
    await expect(runs.run(definition, { ...options, grants: ['exec'] })).resolves.toMatchObject({
      status: 'completed',
    });
  });

  // Refused at launch: a Codex entry with inherited native configuration is exec.
  it('includes native Codex controls in entry access and grants (harness-controls.test.ts:667)', async ({
    stateDir,
    runs,
  }) => {
    const manifest = capabilityManifest(
      defineWorkflow({
        ...base,
        roster: defineRoster({
          Builder: {
            harness: 'codex',
            isolation: 'inherit',
            harnessProfile: 'native',
            effort: 'max',
          },
          Reader: {
            harness: 'claude',
            tools: ['Read', 'Grep', 'Glob'],
            appendSystemPrompt: 'role',
            effort: 'low',
          },
        }),
        run: () => Promise.resolve('ok'),
      }),
    );
    expect(manifest.profiles['Builder']?.access).toBe('exec');
    expect(manifest.profiles['Reader']?.access).toBe('read');
    const { invoke, harness } = fake();
    const definition = defineWorkflow({
      ...base,
      strictProfiles: true,
      requireGrants: true,
      roster: defineRoster({
        Builder: { harness: 'codex', isolation: 'inherit', harnessProfile: 'native' },
      }),
      async run(ctx) {
        return (await ctx.roster.Builder.text('ask', { prompt })).output;
      },
    });
    const options = { stateDir, runId, input: null, harness };
    await expect(runs.run(definition, { ...options, grants: ['write'] })).rejects.toThrow(
      'requires exec',
    );
    expect(invoke).not.toHaveBeenCalled();
    const result = await runs.run(definition, { ...options, grants: ['Builder'] });
    expect(result.output).toBe('ok');
  });

  it('needs a grant for live Codex web search only, and pins the mode (#781)', async ({
    stateDir,
    runs,
  }) => {
    const { invoke, harness } = fake();
    let stop = true;
    const definition = (webSearch?: 'disabled' | 'cached' | 'live') =>
      defineWorkflow({
        ...base,
        requireGrants: true,
        roster: defineRoster({
          Searcher: { harness: 'codex', ...(webSearch === undefined ? {} : { webSearch }) },
        }),
        async run(ctx) {
          if (stop) throw new Error('pause');
          return (await ctx.roster.Searcher.text('ask', { prompt })).output;
        },
      });
    const access = (webSearch?: 'disabled' | 'cached' | 'live') =>
      capabilityManifest(definition(webSearch)).profiles['Searcher']?.access;
    expect([access(), access('disabled'), access('cached'), access('live')]).toEqual([
      'read',
      'read',
      'read',
      'read+network',
    ]);
    const options = { stateDir, input: null, harness };
    await expect(runs.run(definition('live'), { ...options, runId: 'bare' })).rejects.toThrow(
      'Role Searcher requires read+network access.',
    );
    // A named grant pins the mode, so a later change to live needs a new grant.
    await expect(
      runs.run(definition('cached'), { ...options, runId, grants: ['Searcher'] }),
    ).rejects.toThrow('pause');
    stop = false;
    await expect(runs.run(definition('live'), { ...options, runId, resume: true })).rejects.toThrow(
      'Role Searcher requires read+network access.',
    );
    expect(invoke).not.toHaveBeenCalled();
    await runs.run(definition('live'), { ...options, runId, resume: true, grants: ['Searcher'] });
    expect(invoke.mock.calls[0]?.[0].options).toMatchObject({ webSearch: 'live' });
  });

  it('needs a network grant for WebFetch, by name or for the run (#779)', async ({
    stateDir,
    runs,
  }) => {
    const { invoke, harness } = fake();
    const definition = (tools: string[]) =>
      defineWorkflow({
        ...base,
        requireGrants: true,
        roster: defineRoster({ Researcher: { harness: 'claude', tools } }),
        async run(ctx) {
          return (await ctx.roster.Researcher.text('look', { prompt })).output;
        },
      });
    const web = definition(['Read', 'WebSearch', 'WebFetch']);
    expect(capabilityManifest(web)).toMatchObject({
      profiles: { Researcher: { access: 'read+network', claudeAccess: 'read+network' } },
      requiredGrants: ['Researcher'],
    });
    const launch = (workflow: typeof web, id: string, grants: string[] = []) =>
      runs.run(workflow, { stateDir, runId: id, input: null, harness, grants });
    const refusal =
      'Role Researcher requires read+network access. Retry with --grant Researcher, --grant network, or --grant all.';
    await expect(launch(web, 'bare')).rejects.toThrow(refusal);
    // A write grant is about files, so it does not open the network.
    await expect(launch(web, 'files', ['write'])).rejects.toThrow(refusal);
    expect(invoke).not.toHaveBeenCalled();
    for (const grant of ['Researcher', 'network', 'exec', 'all'])
      expect((await launch(web, `with-${grant}`, [grant])).status).toBe('completed');
    // Web search runs at the provider, so a role that only searches needs none.
    const search = definition(['Read', 'WebSearch']);
    expect(capabilityManifest(search).requiredGrants).toEqual([]);
    expect((await launch(search, 'search')).status).toBe('completed');
  });

  it('needs write and network for Codex network access, together or by name (#779)', async ({
    stateDir,
    runs,
  }) => {
    const { invoke, harness } = fake();
    const definition = defineWorkflow({
      ...base,
      requireGrants: true,
      roster: defineRoster({
        Installer: { harness: 'codex', sandbox: 'workspace-write', networkAccess: true },
      }),
      async run(ctx) {
        return (await ctx.roster.Installer.text('install', { prompt })).output;
      },
    });
    const launch = (id: string, grants: string[]) =>
      runs.run(definition, { stateDir, runId: id, input: null, harness, grants });
    for (const grant of ['write', 'network'])
      await expect(launch(`only-${grant}`, [grant])).rejects.toThrow(
        'Role Installer requires write+network access. Retry with --grant Installer, --grant write --grant network, or --grant all.',
      );
    expect(invoke).not.toHaveBeenCalled();
    for (const grants of [['write', 'network'], ['Installer'], ['exec']])
      expect((await launch(`with-${grants.join('-')}`, grants)).status).toBe('completed');
  });

  it('asks a raw WebFetch call for the run-wide network grant, and records the cause (#779)', async ({
    stateDir,
    runs,
  }) => {
    const { harness } = fake();
    const definition = defineWorkflow({
      ...base,
      requireGrants: true,
      async run(ctx) {
        return (await ctx.claude.text('fetch', { prompt, tools: ['WebFetch'] })).output;
      },
    });
    const options = { stateDir, runId, input: null, harness };
    await expect(runs.run(definition, options)).rejects.toThrow(
      'Role text requires read+network access for call-site capability overrides, which roster entry grants do not cover. Retry with --grant network or --grant all.',
    );
    const record = await readRun({ stateDir, runId });
    expect(record.recoveryCause).toMatchObject({ kind: 'grant', access: 'read+network' });
    expect(record.recoveryHint).toContain("set grants: ['network'] (or grants: ['all'])");
    const resumed = await runs.run(definition, { ...options, resume: true, grants: ['network'] });
    expect(resumed.status).toBe('completed');
  });

  it('needs a run-wide grant for a call with rules that bind added, also in a child (#745)', async ({
    stateDir,
    runs,
  }) => {
    const { invoke, harness } = fake();
    const roster = defineRoster({
      Tester: { harness: 'claude', tools: ['Bash'], allowedTools: ['Bash(git log:*)'] },
    });
    const child = defineWorkflow({
      ...base,
      name: 'child',
      roster,
      async run(ctx) {
        const tester = ctx.roster.Tester.bind({ allowedTools: ['Bash(swift test:*)'] });
        return (await tester.text('check', { prompt })).output;
      },
    });
    const parent = defineWorkflow({
      ...base,
      requireGrants: true,
      roster,
      async run(ctx) {
        await ctx.roster.Tester.text('declared', { prompt });
        const tester = ctx.roster.Tester.bind({ allowedTools: ['Bash(swift test:*)'] });
        await tester.text('check', { prompt });
        return ctx.workflow('child', child, null);
      },
    });
    const options = { stateDir, runId, input: null, harness };
    // The named grant covers the entry as declared, not the rules added to it.
    await expect(runs.run(parent, { ...options, grants: ['Tester'] })).rejects.toThrow(
      'Role Tester requires exec access for call-site capability overrides, which roster entry grants do not cover. Retry with --grant exec or --grant all.',
    );
    expect(invoke.mock.calls.map(([request]) => request.stepId)).toEqual(['declared']);
    await runs.run(parent, { ...options, resume: true, grants: ['exec'] });
    expect(invoke.mock.calls.map(([request]) => request.stepId)).toEqual([
      'declared',
      'check',
      'child/check',
    ]);
    expect(invoke.mock.calls[2]?.[0].options).toMatchObject({
      allowedTools: ['Bash(git log:*)', 'Bash(swift test:*)'],
    });
  });

  // Refused at launch: the registered harness reports exec for the entry's tools.
  it('uses registered harness access for an entry grant (harness-registry.test.ts:232)', async ({
    stateDir,
    runs,
  }) => {
    const tool = defineHarness({
      name: 'tool',
      revision: 1,
      options: z.object({ prompt: z.string(), tools: z.array(z.string()).optional() }),
      capabilities: { structuredOutput: 'none' },
      capabilityKeys: ['tools'],
      access: (options) => (options.tools?.length ? 'exec' : 'none'),
    });
    const invoke = vi
      .fn<HarnessAdapter['invoke']>()
      .mockResolvedValue({ text: 'done', sessionId: null });
    const definition = defineWorkflow({
      ...base,
      requireGrants: true,
      harnesses: [tool],
      roster: defineRoster(
        { Worker: { harness: 'tool', tools: ['shell'] } },
        { harnesses: [tool] },
      ),
      async run(ctx) {
        return (await ctx.roster.Worker.text('work', { prompt })).output;
      },
    });
    const options = { stateDir, runId, input: null, adapters: { tool: { invoke } } };
    await expect(runs.run(definition, options)).rejects.toThrow('requires exec access');
    expect(invoke).not.toHaveBeenCalled();
    const result = await runs.run(definition, { ...options, grants: ['Worker'] });
    expect(result.output).toBe('done');
    expect(invoke.mock.calls[0]?.[0].options).toMatchObject({ tools: ['shell'] });
  });

  // Refused at launch: a fork is a new run, so it holds no grant of its source.
  it('does not pass an entry grant to a fork', async ({ stateDir, runs }) => {
    const { invoke, harness } = fake();
    const definition = fixerWorkflow(true);
    const options = { stateDir, runId, input: null, harness };
    await runs.run(definition, { ...options, grants: ['Fixer'] });
    await expect(
      runs.run(definition, { ...options, runId: 'fork', forkFrom: { runId } }),
    ).rejects.toThrow('--grant Fixer');
    expect(invoke).toHaveBeenCalledTimes(1);
  });
});

describe('call-time grant cause through a raw class-only call', () => {
  // A named entry never reaches the call-time check (it is refused at launch), so these cases run a
  // raw call with call-site tools in a workflow whose roster has a granted write entry. The launch
  // grant of Fixer passes the preflight; the raw call drops named grants and needs a class grant.
  const rawEdit = (requireGrants?: boolean, prepare = true) =>
    defineWorkflow({
      ...base,
      ...(requireGrants === undefined ? {} : { requireGrants }),
      roster: defineRoster({ Fixer: fixer }),
      async run(ctx) {
        if (prepare)
          await ctx.step('prepare', { input: null, schema: z.string(), run: () => 'ready' });
        return (await ctx.claude.text('edit', { prompt, tools: ['Edit'] })).output;
      },
    });
  const classOnly = { kind: 'grant', profile: 'text', access: 'write', classOnly: true };

  it.for([
    { label: 'the definition', flag: true, extra: {} },
    { label: 'RunOptions', flag: undefined, extra: { requireGrants: true } },
  ] as const)(
    'advises an access-class grant, not a code change, when $label opts in',
    async ({ flag, extra }, { stateDir, runs }) => {
      const { invoke, harness } = fake();
      const definition = rawEdit(flag);
      const options = { stateDir, runId, input: null, harness, ...extra };
      const error: unknown = await runs
        .run(definition, { ...options, grants: ['Fixer'] })
        .catch((cause: unknown) => cause);
      expect(error).toBeInstanceOf(WorkflowRunError);
      const message = (error as Error).message;
      expect(message).toMatch(/^Step edit \(claude\) failed:/u);
      expect(message).toContain('Retry with --grant write or --grant all.');
      expect(message).not.toContain('--grant Fixer');
      expect(message).not.toContain('accept-code-change');
      const grant = grantCause(error);
      expect(grant).toBeInstanceOf(GrantRequiredError);
      expect(grant).toBeInstanceOf(ConfigurationError);
      expect(grant).toMatchObject({ profile: 'text', access: 'write', classOnly: true });
      const saved = await readRun({ stateDir, runId });
      expect(saved.steps['edit']).toBeUndefined();
      // Refused before any attempt, so the root cause names a configuration kind (#311).
      expect(saved.rootCause).toMatchObject({
        stepId: 'edit',
        effect: 'claude',
        errorKind: 'configuration',
      });
      expect(saved.recoveryCause).toEqual(classOnly);
      // An embedded run has no stored launch, so the hint names the option, not a command.
      expect(saved.recoveryHint).toContain("grants: ['write'] (or grants: ['all'])");
      expect(saved.recoveryHint).not.toContain('Fixer');
      expect(saved.recoveryHint).not.toContain('accept-code-change');
      // An embedded run stores no entrypoint, so give it one to see the CLI's next entry.
      const launch = { entrypoint: join(stateDir, 'w.mts'), tsconfig: null };
      const [entry, ...rest] = runNextCommands({ ...saved, launch }, 'failed', stateDir);
      expect(rest).toEqual([]);
      expect(entry?.argv.slice(-2)).toEqual(['--grant', 'write']);
      // The entry grant repeats the failure; the emitted access-class grant completes the run.
      await expect(
        runs.run(definition, { ...options, resume: true, grants: ['Fixer'] }),
      ).rejects.toThrow('Retry with --grant write or --grant all.');
      await expect(
        runs.run(definition, { ...options, resume: true, grants: ['write'] }),
      ).resolves.toMatchObject({ status: 'completed' });
      expect(invoke).toHaveBeenCalledTimes(1);
    },
  );

  it('carries a misspelled call-site tool into the saved cause, hint and next entry (#780)', async ({
    stateDir,
    runs,
  }) => {
    const definition = defineWorkflow({
      ...base,
      requireGrants: true,
      async run(ctx) {
        return (await ctx.claude.text('look', { prompt, tools: ['Read', 'WebSerch'] })).output;
      },
    });
    const { harness } = fake();
    const advice =
      ' Only the unrecognized tool WebSerch makes this exec access; check its spelling first.';
    await expect(runs.run(definition, { stateDir, runId, input: null, harness })).rejects.toThrow(
      `Retry with --grant exec or --grant all.${advice}`,
    );
    const saved = await readRun({ stateDir, runId });
    expect(saved.recoveryCause).toEqual({
      kind: 'grant',
      profile: 'text',
      access: 'exec',
      classOnly: true,
      unrecognizedTools: ['WebSerch'],
    });
    expect(saved.recoveryHint?.endsWith(advice)).toBe(true);
    const launch = { entrypoint: join(stateDir, 'w.mts'), tsconfig: null };
    const [entry] = runNextCommands({ ...saved, launch }, 'failed', stateDir);
    expect(entry?.why.endsWith(advice)).toBe(true);
    expect(entry?.argv.slice(-2)).toEqual(['--grant', 'exec']);
  });

  it('gives the same advice when the raw call is the first effect (#480)', async ({
    stateDir,
    runs,
  }) => {
    const { invoke, harness } = fake();
    const definition = rawEdit(true, false);
    const options = { stateDir, runId, input: null, harness };
    const error: unknown = await runs
      .run(definition, { ...options, grants: ['Fixer'] })
      .catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(WorkflowRunError);
    expect((error as Error).message).toMatch(
      /^Step edit \(claude\) failed:.*--grant write or --grant all/u,
    );
    expect((error as Error).message).not.toContain('(unknown)');
    const saved = await readRun({ stateDir, runId });
    expect(saved.steps).toEqual({});
    expect(saved.recoveryCause).toEqual(classOnly);
    expect(saved.recoveryHint).toContain("grants: ['write'] (or grants: ['all'])");
    const launch = { entrypoint: join(stateDir, 'w.mts'), tsconfig: null };
    const next = runNextCommands({ ...saved, launch }, 'failed', stateDir);
    expect(next.map(({ argv }) => argv.slice(-2))).toEqual([['--grant', 'write']]);
    expect(invoke).not.toHaveBeenCalled();
    // The advice works: a resume with the access class completes the run that recorded nothing.
    await expect(
      runs.run(definition, { ...options, resume: true, grants: ['write'] }),
    ).resolves.toMatchObject({ status: 'completed' });
  });
});

describe('grant pins on entries', () => {
  it('pins an entry grant to its capabilities across explicit source acceptance', async ({
    stateDir,
    runs,
  }) => {
    const body = vi.fn(() => Promise.resolve('ok'));
    const widened = (tools: readonly string[]) =>
      defineWorkflow({
        ...base,
        requireGrants: true,
        roster: defineRoster({ Fixer: { harness: 'claude', tools } }),
        run: body,
      });
    const options = { stateDir, runId, input: null };
    await runs.run(widened(['Read', 'Edit']), { ...options, grants: ['Fixer'] });
    const exec = widened(['Read', 'Edit', 'Bash']);
    await expect(
      runs.run(exec, { ...options, resume: true, acceptCodeChange: true }),
    ).rejects.toThrow('requires exec access');
    expect(body).toHaveBeenCalledTimes(1);
    await runs.run(exec, { ...options, resume: true, acceptCodeChange: true, grants: ['Fixer'] });
    // Once on the accepted-replay preflight's disposable copy and once for real (#215).
    expect(body).toHaveBeenCalledTimes(3);
  });

  it('refuses a saved entry grant for a pending step whose mcpServers token rotated', async ({
    stateDir,
    runs,
  }) => {
    const sensitive = (token: string) =>
      defineWorkflow({
        ...base,
        requireGrants: true,
        roster: defineRoster({
          P: {
            harness: 'claude',
            isolation: 'inherit',
            mcpServers: { tracker: { command: 'tracker', env: { TOKEN: token } } },
          },
        }),
        async run(ctx) {
          return (await ctx.roster.P.text('pending', { prompt })).output;
        },
      });
    const { invoke, harness } = fake();
    invoke.mockRejectedValue(new Error('offline'));
    const options = { stateDir, runId, input: null, harness };
    await expect(runs.run(sensitive('token'), { ...options, grants: ['P'] })).rejects.toThrow(
      'offline',
    );
    // Entry digests include the harness pin, so the profile-era constant does not apply.
    expect((await readRun({ stateDir, runId })).grantedProfiles?.['P']).toMatch(/^[a-f0-9]{64}$/u);
    // The saved entry grant keeps its old pin; passing --grant P again would re-pin the new value.
    await expect(runs.run(sensitive('rotated'), { ...options, resume: true })).rejects.toThrow(
      'Retry with --grant P',
    );
    expect(invoke).toHaveBeenCalledTimes(1);
    invoke.mockResolvedValue(reply);
    await expect(
      runs.run(sensitive('rotated'), { ...options, resume: true, grants: ['all'] }),
    ).resolves.toMatchObject({ status: 'completed' });
  });

  it.for(['P', 'all'])(
    'refuses a saved entry grant whose sensitive registered option rotated, until --grant %s',
    async (grant, { stateDir, runs }) => {
      const vault = defineHarness({
        name: 'vault',
        revision: 1,
        options: z.object({
          prompt: z.string(),
          headers: z.record(z.string(), z.string()).optional(),
          token: z.string().optional(),
        }),
        capabilities: { structuredOutput: 'none' },
        capabilityKeys: ['headers'],
        sensitiveOptions: ['headers', 'token'],
        access: (options) => (options.headers ? 'write' : 'none'),
      });
      const vaultWorkflow = (header: string) =>
        defineWorkflow({
          ...base,
          requireGrants: true,
          harnesses: [vault],
          roster: defineRoster(
            { P: { harness: 'vault', headers: { Authorization: header }, token: 'token' } },
            { harnesses: [vault] },
          ),
          async run(ctx) {
            return (await ctx.roster.P.text('pending', { prompt })).output;
          },
        });
      const invoke = vi.fn<HarnessAdapter['invoke']>().mockRejectedValue(new Error('offline'));
      const options = { stateDir, runId, input: null, adapters: { vault: { invoke } } };
      await expect(
        runs.run(vaultWorkflow('header'), { ...options, grants: ['P'] }),
      ).rejects.toThrow('offline');
      expect((await readRun({ stateDir, runId })).grantedProfiles?.['P']).toMatch(
        /^[a-f0-9]{64}$/u,
      );
      await expect(
        runs.run(vaultWorkflow('rotated'), { ...options, resume: true }),
      ).rejects.toThrow('Retry with --grant P');
      expect(invoke).toHaveBeenCalledTimes(1);
      invoke.mockResolvedValue(reply);
      await expect(
        runs.run(vaultWorkflow('rotated'), { ...options, resume: true, grants: [grant] }),
      ).resolves.toMatchObject({ status: 'completed' });
    },
  );
});

// ADR 0063 §5 (#577) on entries: grants, pins and the run-level flag are opt-in. Every refusal here
// is the launch preflight's: Fixer is a declared role, so it is refused before the body runs.
describe('requireGrants opt-in on entries (#577)', () => {
  it('runs a write entry without a grant by default', async ({ stateDir, runs }) => {
    const { invoke, harness } = fake();
    const run = await runs.run(fixerWorkflow(), { stateDir, runId, input: null, harness });
    expect(run.status).toBe('completed');
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke.mock.calls[0]?.[0].options).toMatchObject({ tools: ['Read', 'Edit'] });
    const saved = await readRun({ stateDir, runId });
    expect(saved.grants).toEqual([]);
    expect(saved).not.toHaveProperty('requireGrants');
    expect(saved.capabilities).toMatchObject({ requiredGrants: [], strictProfiles: false });
    expect(saved.capabilities?.profiles['Fixer']?.access).toBe('write');
  });

  it('needs no grant in a workflow that lists only the read-only entries of a shared roster (#784)', async ({
    stateDir,
    runs,
  }) => {
    const shared = defineRoster({
      Reader: { harness: 'claude', tools: ['Read'] },
      Fixer: fixer,
    });
    const { invoke, harness } = fake();
    const options = { stateDir, input: null, harness, requireGrants: true };
    // Only Reader is called, but the grant check covers every entry the workflow lists.
    const body = vi.fn();
    const full = defineWorkflow({
      ...base,
      roster: shared,
      async run(ctx) {
        body();
        return (await ctx.roster.Reader.text('read', { prompt })).output;
      },
    });
    await expect(runs.run(full, { ...options, runId: 'full' })).rejects.toThrow(fixerMessage);
    expect(body).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();

    const report = defineWorkflow({
      ...base,
      roster: defineRoster({ Reader: shared.Reader }),
      async run(ctx) {
        return (await ctx.roster.Reader.text('read', { prompt })).output;
      },
    });
    const run = await runs.run(report, { ...options, runId: 'report' });
    expect(run).toMatchObject({ status: 'completed', grants: [] });
    expect(run.capabilities?.requiredGrants).toEqual([]);
    expect(run.capabilities?.profiles).not.toHaveProperty('Fixer');
  });

  it('records and pins entry grants with the layer off and still rejects unknown names', async ({
    stateDir,
    runs,
  }) => {
    const { harness } = fake();
    await runs.run(fixerWorkflow(), { stateDir, runId, input: null, harness, grants: ['Fixer'] });
    const saved = await readRun({ stateDir, runId });
    expect(saved.grants).toEqual(['Fixer']);
    const entry = resolveCapabilities(fixerWorkflow()).profiles['Fixer'];
    if (!entry) throw new Error('Fixer missing');
    expect(saved.grantedProfiles).toEqual({ Fixer: profileGrantDigest(entry) });
    await expect(
      runs.run(fixerWorkflow(), { stateDir, runId: 'typo', input: null, grants: ['Fixr'] }),
    ).rejects.toThrow('Unknown grant: Fixr.');
  });

  it('asks again for a named grant that pins another class of a registered harness (#886)', async ({
    stateDir,
    runs,
  }) => {
    const definition = (access: 'read' | 'exec') => {
      const vault = defineHarness({
        name: 'vault',
        revision: 1,
        options: z.object({ prompt: z.string().min(1) }),
        capabilities: { structuredOutput: 'native' },
        access: () => access,
      });
      return defineWorkflow({
        ...base,
        requireGrants: true,
        harnesses: [vault],
        roster: defineRoster({ Look: { harness: 'vault' }, Fixer: fixer }, { harnesses: [vault] }),
        async run(ctx) {
          await ctx.roster.Look.text('look', { prompt });
          return (await ctx.roster.Fixer.text('fix', { prompt })).output;
        },
      });
    };
    const { invoke, harness } = fake();
    const look = vi.fn<HarnessAdapter['invoke']>().mockResolvedValue(reply);
    invoke.mockRejectedValueOnce(new Error('offline'));
    const adapters = { vault: { invoke: look } };
    const options = { stateDir, runId, input: null, harness, adapters };
    // Every role's pin holds the class of every registered harness. These are the pins of a build
    // that classed vault exec because its schema refuses an empty prompt.
    await expect(
      runs.run(definition('exec'), { ...options, grants: ['text', 'Look', 'Fixer'] }),
    ).rejects.toThrow('offline');
    const { grantedProfiles } = await readRun({ stateDir, runId });
    // Only the entry that is elevated by itself still needs a grant, and its old pin does not count.
    await expect(runs.run(definition('read'), { ...options, resume: true })).rejects.toThrow(
      fixerMessage,
    );
    expect((await readRun({ stateDir, runId })).grantedProfiles).toEqual(grantedProfiles);
    expect(invoke).toHaveBeenCalledTimes(1);
    const resumed = await runs.run(definition('read'), {
      ...options,
      resume: true,
      grants: ['Fixer'],
    });
    expect(resumed.status).toBe('completed');
    expect(resumed.capabilities?.requiredGrants).toEqual(['Fixer']);
    // The step that finished before is reused.
    expect(look).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it('asks for the grant at a call that a prompt classes above its entry (#886)', async ({
    stateDir,
    runs,
  }) => {
    const definition = (access: (options: { prompt?: string }) => 'read' | 'exec') => {
      const vault = defineHarness({
        name: 'vault',
        revision: 1,
        options: z.object({ prompt: z.string().min(1) }),
        capabilities: { structuredOutput: 'native' },
        access,
      });
      return defineWorkflow({
        ...base,
        requireGrants: true,
        harnesses: [vault],
        roster: defineRoster({ Look: { harness: 'vault' } }, { harnesses: [vault] }),
        async run(ctx) {
          await ctx.roster.Look.text('deploy', { prompt: 'deploy' });
          return (await ctx.roster.Look.text('look', { prompt })).output;
        },
      });
    };
    const look = vi
      .fn<HarnessAdapter['invoke']>()
      .mockResolvedValueOnce(reply)
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue(reply);
    const options = { stateDir, runId, input: null, adapters: { vault: { invoke: look } } };
    // These are the pins of a build that classed every role exec.
    await expect(
      runs.run(
        definition(() => 'exec'),
        { ...options, grants: ['text', 'Look'] },
      ),
    ).rejects.toThrow('offline');
    const byPrompt = definition((call) => (call.prompt === 'deploy' ? 'exec' : 'read'));
    // No role needs a grant, so the body starts. The old pin does not cover the elevated call, also
    // when its step is complete.
    await expect(runs.run(byPrompt, { ...options, resume: true })).rejects.toThrow(
      'Step deploy: Role Look requires exec access. Retry with --grant Look, --grant exec, or --grant all.',
    );
    expect(look).toHaveBeenCalledTimes(2);
    const resumed = await runs.run(byPrompt, { ...options, resume: true, grants: ['Look'] });
    expect(resumed.status).toBe('completed');
    expect(resumed.capabilities?.requiredGrants).toEqual([]);
    // Only the call that failed runs again.
    expect(look).toHaveBeenCalledTimes(3);
  });

  it('keeps the run-level flag across resumes and does not pass it to a fork', async ({
    stateDir,
    runs,
  }) => {
    // A first launch refused at the preflight leaves no record, so the flag would have nothing to
    // stick to. Start from a run that exists: the layer is off and the call fails, then resumes
    // add the flag, which takes the preflight's existing-record path.
    const { invoke, harness } = fake();
    invoke.mockRejectedValueOnce(new Error('offline'));
    const options = { stateDir, runId, input: null, harness };
    await expect(runs.run(fixerWorkflow(), options)).rejects.toThrow('offline');
    await expect(
      runs.run(fixerWorkflow(), { ...options, resume: true, requireGrants: true }),
    ).rejects.toBeInstanceOf(GrantRequiredError);
    expect((await readRun({ stateDir, runId })).requireGrants).toBe(true);
    // A resume without the option keeps the layer on, so the ungranted entry is refused again.
    await expect(runs.run(fixerWorkflow(), { ...options, resume: true })).rejects.toThrow(
      '--grant Fixer',
    );
    // requireGrants: false does not turn it off either.
    await expect(
      runs.run(fixerWorkflow(), { ...options, resume: true, requireGrants: false }),
    ).rejects.toThrow('--grant Fixer');
    expect(invoke).toHaveBeenCalledTimes(1);
    // A fork is a new run: it does not inherit the flag and needs no grant.
    await expect(
      runs.run(fixerWorkflow(), { ...options, runId: 'fork', forkFrom: { runId } }),
    ).resolves.toMatchObject({ status: 'completed' });
    expect(await readRun({ stateDir, runId: 'fork' })).not.toHaveProperty('requireGrants');
    expect(invoke).toHaveBeenCalledTimes(2);
    // The emitted grant resume completes without repeating the flag.
    await expect(
      runs.run(fixerWorkflow(), { ...options, resume: true, grants: ['Fixer'] }),
    ).resolves.toMatchObject({ status: 'completed' });
    expect((await readRun({ stateDir, runId })).requireGrants).toBe(true);
  });

  it('refreshes the manifest when the flag is first given to a completed run', async ({
    stateDir,
    runs,
  }) => {
    const { invoke, harness } = fake();
    const options = { stateDir, runId, input: null, harness };
    await runs.run(fixerWorkflow(), options);
    const first = await readRun({ stateDir, runId });
    expect(first).not.toHaveProperty('requireGrants');
    expect(first.capabilities?.requiredGrants).toEqual([]);
    const resumed = await runs.run(fixerWorkflow(), {
      ...options,
      resume: true,
      requireGrants: true,
      grants: ['Fixer'],
    });
    expect(resumed.requireGrants).toBe(true);
    expect(resumed.capabilities?.requiredGrants).toEqual(['Fixer']);
    const saved = await readRun({ stateDir, runId });
    expect(saved.requireGrants).toBe(true);
    expect(saved.capabilities?.requiredGrants).toEqual(['Fixer']);
    // A later resume with no options leaves the manifest as it is.
    await runs.run(fixerWorkflow(), { ...options, resume: true });
    const again = await readRun({ stateDir, runId });
    expect(again.requireGrants).toBe(true);
    expect(again.capabilities).toEqual(saved.capabilities);
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('refreshes the manifest of a completed run after a grant refusal already saved the flag', async ({
    stateDir,
    runs,
  }) => {
    const { invoke, harness } = fake();
    const options = { stateDir, runId, input: null, harness };
    await runs.run(fixerWorkflow(), options);
    expect(invoke).toHaveBeenCalledTimes(1);
    await expect(
      runs.run(fixerWorkflow(), { ...options, resume: true, requireGrants: true }),
    ).rejects.toBeInstanceOf(GrantRequiredError);
    const refused = await readRun({ stateDir, runId });
    expect(refused.requireGrants).toBe(true);
    expect(refused.capabilities?.requiredGrants).toEqual([]);
    const resumed = await runs.run(fixerWorkflow(), {
      ...options,
      resume: true,
      grants: ['Fixer'],
    });
    expect(resumed.requireGrants).toBe(true);
    expect(resumed.capabilities?.requiredGrants).toEqual(['Fixer']);
    const saved = await readRun({ stateDir, runId });
    expect(saved.requireGrants).toBe(true);
    expect(saved.capabilities?.requiredGrants).toEqual(['Fixer']);
    await runs.run(fixerWorkflow(), { ...options, resume: true });
    expect((await readRun({ stateDir, runId })).capabilities).toEqual(saved.capabilities);
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('saves the run-level flag when a resume that first gives it is refused before the body', async ({
    stateDir,
    runs,
  }) => {
    const { invoke, harness } = fake();
    invoke.mockRejectedValueOnce(new Error('offline'));
    const options = { stateDir, runId, input: null, harness };
    // With the layer off the write entry runs ungranted, and this run fails.
    await expect(runs.run(fixerWorkflow(), options)).rejects.toThrow('offline');
    const failed = await readRun({ stateDir, runId });
    expect(failed.status).toBe('failed');
    expect(failed).not.toHaveProperty('requireGrants');
    const refused: unknown = await runs
      .run(fixerWorkflow(), { ...options, resume: true, requireGrants: true })
      .catch((cause: unknown) => cause);
    expect(refused).toBeInstanceOf(GrantRequiredError);
    expect((refused as Error).message).toBe(fixerMessage);
    expect(invoke).toHaveBeenCalledTimes(1);
    // Only the flag is saved: the status, grants and policy are those of the failed run.
    const saved = await readRun({ stateDir, runId });
    expect(saved.requireGrants).toBe(true);
    expect(saved).toMatchObject({
      status: 'failed',
      grants: [],
      grantedProfiles: {},
      policy: failed.policy,
      capabilities: failed.capabilities,
    });
    // The printed retry without --require-grants still enforces, so a resume with no grant is
    // refused again, and one with only the grant completes.
    await expect(runs.run(fixerWorkflow(), { ...options, resume: true })).rejects.toThrow(
      GrantRequiredError,
    );
    expect(invoke).toHaveBeenCalledTimes(1);
    await expect(
      runs.run(fixerWorkflow(), { ...options, resume: true, grants: ['Fixer'] }),
    ).resolves.toMatchObject({ status: 'completed' });
    expect(invoke).toHaveBeenCalledTimes(2);
    const completed = await readRun({ stateDir, runId });
    expect(completed.requireGrants).toBe(true);
    expect(completed.capabilities?.requiredGrants).toEqual(['Fixer']);
  });

  it.for([
    {
      label: 'a write entry',
      entry: fixer,
      refusal:
        'Role Fixer requires write access. Retry with --require-grants and --grant Fixer, --grant write, or --grant all.',
    },
    {
      // The refusal is built again here, so it must keep the misspelled tool (#780).
      label: 'an entry with a misspelled tool',
      entry: { harness: 'claude', tools: ['Read', 'WebSerch'] },
      refusal:
        'Role Fixer requires exec access. Retry with --require-grants and --grant Fixer, --grant exec, or --grant all. Only the unrecognized tool WebSerch makes this exec access; check its spelling first.',
    },
  ] as const)(
    'repeats --require-grants in the retry text when the refusal cannot save the flag: $label',
    async ({ entry, refusal }, { stateDir, runs }) => {
      const definition = defineWorkflow({
        ...base,
        roster: defineRoster({ Fixer: entry }),
        run: async (ctx) => (await ctx.roster.Fixer.text('fix', { prompt })).output,
      });
      const { invoke, harness } = fake();
      invoke.mockRejectedValueOnce(new Error('offline'));
      await expect(runs.run(definition, { stateDir, runId, input: null, harness })).rejects.toThrow(
        'offline',
      );
      const file = new FileRunStore(stateDir);
      const store: RunStore = {
        stateDir: file.stateDir,
        read: (id) => file.read(id),
        list: () => file.list(),
        open: async (id, openOptions): Promise<OwnedRunStore> => {
          const owned = await file.open(id, openOptions);
          return {
            read: () => owned.read(),
            append: () => Promise.reject(new Error('disk full')),
            compact: () => owned.compact(),
            artifacts: (stepId, attempt) => owned.artifacts(stepId, attempt),
            trackProcess: (invocation, process) => owned.trackProcess(invocation, process),
            release: () => owned.release(),
          };
        },
      };
      const refused: unknown = await runs
        .run(definition, {
          stateDir,
          runId,
          input: null,
          harness,
          store,
          resume: true,
          requireGrants: true,
        })
        .catch((cause: unknown) => cause);
      expect(refused).toBeInstanceOf(AggregateError);
      const grant = (refused as AggregateError).errors[0] as unknown;
      expect(grant).toBeInstanceOf(GrantRequiredError);
      expect((grant as Error).message).toBe(refusal);
      expect((refused as Error).message).toContain('disk full');
      expect(await readRun({ stateDir, runId })).not.toHaveProperty('requireGrants');
    },
  );
});
