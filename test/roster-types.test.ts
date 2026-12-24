// Type-level contracts for rosters (ADR 0063 sections 3-4, #579). The workflows are constructed
// but never run: typecheck (`npm run typecheck`) is the assertion, with one `@ts-expect-error` per
// rejected entry or name and `expectTypeOf` for inferred results.
import { expect, expectTypeOf, it } from 'vitest';
import {
  defineHarness,
  definePackage,
  defineRoster,
  defineTeam,
  defineWorkflow,
  z,
  type Agent,
  type AgentResult,
  type AnyRoster,
  type CheckedRosterEntries,
  type DeepReadonlyOption,
  type EmptyRoster,
  type JsonInput,
  type JsonValue,
  type MapStepError,
  type RegisteredAgentClient,
  type Roster,
  type RosterAgentOf,
  type RosterAgents,
  type RosterClaudeAgent,
  type RosterDecider,
  type RosterDeciderEntry,
  type RosterEntries,
  type RosterEntry,
  type RosterRoleNames,
  type Settled,
  type WorkflowContext,
  type WorkflowDefinition,
} from '../src/index.js';
import { choice, defineDecisionProvider, noul, score } from '../src/integrations/decision.js';

const base = { version: '1', input: z.null(), output: z.null() } as const;
const prompt = 'x';
const Review = z.object({ verdict: z.string() });
const fake = defineHarness({
  name: 'fake',
  revision: 1,
  options: z.object({
    prompt: z.string(),
    thinking: z.enum(['shallow', 'deep']).optional(),
    addDirs: z.array(z.string()).optional(),
  }),
  capabilities: { structuredOutput: 'native' },
  access: () => 'read',
});
const plain = defineHarness({
  ...fake,
  name: 'plain',
  capabilities: { structuredOutput: 'none' },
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
      description: 'Reviews.',
      expectsToolUse: true,
    },
    Mechanic: {
      harness: 'codex',
      model: 'gpt-5-codex',
      effort: 'high',
      sandbox: 'workspace-write',
      timeoutMs: 1_800_000,
    },
    Scout: { harness: 'fake', thinking: 'deep', addDirs: ['notes'] },
    Summarizer: { harness: 'plain' },
  },
  { harnesses: [fake, plain] },
);

/** A helper that takes any structured agent, as a team slot will. */
async function reviewWith(agent: Agent): Promise<{ verdict: string }> {
  return agent.value('review', { prompt, schema: Review });
}
/** A helper that takes any agent, text-only included. */
async function summarize(agent: Agent<{ structuredOutput: 'none' }>): Promise<string> {
  return agent.value('summary', { prompt });
}
/** A bare context helper, as shared workflow libraries write them. */
async function helper(ctx: WorkflowContext): Promise<string> {
  return (await ctx.claude.text('helper', { prompt })).output;
}
/** A helper that takes any definition. */
function described(definition: WorkflowDefinition<null, null>): string {
  return definition.name;
}

export const typed = defineWorkflow({
  ...base,
  name: 'roster-types',
  harnesses: [fake, plain],
  roster,
  async run(ctx) {
    expectTypeOf(await ctx.roster.Reviewer.value('r', { prompt, schema: Review })).toEqualTypeOf<{
      verdict: string;
    }>();
    expectTypeOf(await ctx.roster.Reviewer.text('t', { prompt })).toEqualTypeOf<
      AgentResult<string>
    >();
    expectTypeOf(await ctx.roster.Mechanic.object('o', { prompt, schema: Review })).toEqualTypeOf<
      AgentResult<{ verdict: string }>
    >();
    expectTypeOf(await ctx.roster.Scout.value('s', { prompt, schema: Review })).toEqualTypeOf<{
      verdict: string;
    }>();

    expectTypeOf(ctx.roster).not.toHaveProperty('Reviwer');
    // @ts-expect-error -- a misspelled entry name fails typecheck.
    expectTypeOf(ctx.roster.Reviwer).toBeUnknown();
    // The prefix-bound context keeps the typed roster.
    expectTypeOf(
      await ctx.within('p').roster.Reviewer.value('r', { prompt, schema: Review }),
    ).toEqualTypeOf<{ verdict: string }>();

    // @ts-expect-error -- and still rejects a misspelling.
    expectTypeOf(ctx.within('p').roster.Reviwer).toBeUnknown();

    // Calls take only the per-call keys; everything else is fixed by the entry.
    await ctx.roster.Reviewer.text('placed', {
      prompt,
      cwd: 'pkg',
      worktree: true,
      addDirs: ['docs'],
      onError: 'throw',
      retry: { maxAttempts: 2 },
      timeoutMs: 1,
      idleTimeoutMs: 1,
    });
    // @ts-expect-error -- model is fixed by the entry.
    await ctx.roster.Reviewer.text('t', { prompt, model: 'haiku' });
    // @ts-expect-error -- the role is fixed by the entry.
    await ctx.roster.Reviewer.text('t', { prompt, profile: 'Mechanic' });
    // Codex-backed agents take per-call images.
    await ctx.roster.Mechanic.text('i', { prompt, images: ['shot.png'] });
    // @ts-expect-error -- Claude-backed agents do not.
    await ctx.roster.Reviewer.text('i', { prompt, images: ['shot.png'] });

    // A text-only registration gives a text-only agent.
    expectTypeOf(await ctx.roster.Summarizer.value('t', { prompt })).toEqualTypeOf<string>();

    // @ts-expect-error -- no structured calls on a text-only agent.
    expectTypeOf(ctx.roster.Summarizer.object).toBeUnknown();
    // @ts-expect-error -- and no schema-bearing value.
    await ctx.roster.Summarizer.value('v', { prompt, schema: Review });
    await summarize(ctx.roster.Summarizer);
    // @ts-expect-error -- a text-only agent cannot fill a structured slot.
    await reviewWith(ctx.roster.Summarizer);

    // Built-in and structured registered agents fill an Agent slot.
    await reviewWith(ctx.roster.Reviewer);
    await reviewWith(ctx.roster.Mechanic);
    await reviewWith(ctx.roster.Scout);
    // A typed context still reaches a bare-context helper.
    await helper(ctx);
    await helper(ctx.within('p'));
    return null;
  },
});

it('keeps typed definitions assignable to unparameterized definition parameters', () => {
  expect(described(typed)).toBe('roster-types');
  expectTypeOf(typed).toExtend<WorkflowDefinition<null, null>>();
});

it('types ctx.roster from the entry names and harnesses', () => {
  type Agents = RosterAgents<typeof roster>;
  expectTypeOf<keyof Agents>().toEqualTypeOf<'Reviewer' | 'Mechanic' | 'Scout' | 'Summarizer'>();
  expectTypeOf<Agents['Reviewer']>().toEqualTypeOf<RosterClaudeAgent>();
  expectTypeOf<RosterClaudeAgent>().toExtend<Agent>();
  // A registered entry gives what bind gives: the harness's own bound call options.
  type Summarizer = RegisteredAgentClient<
    { readonly prompt: string; addDirs?: string[] | undefined },
    { readonly structuredOutput: 'none' }
  >;
  expectTypeOf<Agents['Summarizer']>().toExtend<Summarizer>();
  expectTypeOf<Summarizer>().toExtend<Agents['Summarizer']>();
  expectTypeOf<Agents['Summarizer']>().not.toHaveProperty('object');
  type Scout = RegisteredAgentClient<
    { readonly prompt: string; addDirs?: string[] | undefined },
    { readonly structuredOutput: 'native' }
  >;
  type ScoutAgent = RosterAgentOf<(typeof roster)['Scout'], readonly [typeof fake]>;
  expectTypeOf<ScoutAgent>().toExtend<Scout>();
  expectTypeOf<Scout>().toExtend<ScoutAgent>();
  expectTypeOf<ScoutAgent>().toHaveProperty('object');
  // A bare context reads any name, as a possibly text-only agent.
  expectTypeOf<WorkflowContext['roster']>().toEqualTypeOf<
    RosterAgents<any> // eslint-disable-line @typescript-eslint/no-explicit-any
  >();
});

it('lets only the bind of a Claude entry add allowed rules (#745)', () => {
  const definition = defineWorkflow({
    ...base,
    name: 'roster-rules',
    harnesses: [fake],
    roster,
    async run(ctx) {
      const { Reviewer, Mechanic, Scout } = ctx.roster;
      const wider = Reviewer.bind({ allowedTools: ['Bash(swift test:*)'], addDirs: ['docs'] });
      expectTypeOf(wider).toEqualTypeOf<RosterClaudeAgent>();
      expectTypeOf(wider.bind({ timeoutMs: 1 })).toEqualTypeOf<RosterClaudeAgent>();
      // It still fills a slot typed as an agent, whose own bind takes no rules.
      const agent: Agent = wider;
      // @ts-expect-error -- an Agent may run on a harness without allowed rules.
      agent.bind({ allowedTools: ['Bash(ls:*)'] });
      // @ts-expect-error -- a call cannot add rules; bind them.
      await wider.text('t', { prompt, allowedTools: ['Bash(ls:*)'] });
      // @ts-expect-error -- the entry fixes its tools.
      Reviewer.bind({ tools: ['Bash'], allowedTools: ['Bash'] });
      const denied = { addDirs: ['docs'], disallowedTools: [] };
      // @ts-expect-error -- nor can a variable drop its deny rules.
      Reviewer.bind(denied);
      // @ts-expect-error -- Codex has no allowed rules.
      Mechanic.bind({ allowedTools: ['Bash(ls:*)'] });
      // @ts-expect-error -- nor has this registered harness.
      Scout.bind({ allowedTools: ['Bash(ls:*)'] });
      return null;
    },
  });
  expect(definition.name).toBe('roster-rules');
});

it('keeps a call option the registered schema requires unless the entry binds it', () => {
  const rooted = defineHarness({
    name: 'rooted',
    revision: 1,
    options: z.object({ prompt: z.string(), addDirs: z.array(z.string()) }),
    capabilities: { structuredOutput: 'native' },
    access: () => 'read',
  });
  const quiet = defineHarness({
    ...rooted,
    name: 'quiet',
    capabilities: { structuredOutput: 'none' },
  });
  const definition = defineWorkflow({
    ...base,
    name: 'roster-required',
    harnesses: [rooted, quiet],
    roster: defineRoster(
      {
        Open: { harness: 'rooted' },
        Bound: { harness: 'rooted', addDirs: ['docs'] },
        Quiet: { harness: 'quiet', addDirs: ['docs'] },
      },
      { harnesses: [rooted, quiet] },
    ),
    async run(ctx) {
      // @ts-expect-error -- the schema requires addDirs and the entry leaves it to each call.
      await ctx.roster.Open.text('t', { prompt });
      await ctx.roster.Open.text('t', { prompt, addDirs: ['src'] });
      // The entry binds addDirs, so a call may omit it, or append to it.
      await ctx.roster.Bound.text('t', { prompt });
      await ctx.roster.Bound.text('t', { prompt, addDirs: ['src'] });
      // As with bind.
      const bound = ctx.agent('rooted').bind({ addDirs: ['docs'] });
      expectTypeOf(ctx.roster.Bound).toExtend<typeof bound>();
      expectTypeOf(bound).toExtend<typeof ctx.roster.Bound>();
      // A text-only registration still gives a text-only agent.
      expectTypeOf(await ctx.roster.Quiet.value('t', { prompt })).toEqualTypeOf<string>();
      expectTypeOf(ctx.roster.Quiet).not.toHaveProperty('object');
      return null;
    },
  });
  expect(definition.name).toBe('roster-required');
});

it('leaves a workflow without a roster with no entries', () => {
  const none = defineWorkflow({
    ...base,
    name: 'no-roster',
    run(ctx) {
      expectTypeOf(ctx.roster).toEqualTypeOf<{}>(); // eslint-disable-line @typescript-eslint/no-empty-object-type
      // @ts-expect-error -- no roster, no entries.
      expectTypeOf(ctx.roster.Reviewer).toBeUnknown();
      return Promise.resolve(null);
    },
  });
  expectTypeOf(none.run).parameter(0).toHaveProperty('roster');
  expect(none.name).toBe('no-roster');
});

it('types each entry from its own harness options', () => {
  const claude = defineRoster({
    Reviewer: {
      harness: 'claude',
      tools: ['Read'],
      maxTurns: 10,
      maxBudgetUsd: 1,
      appendSystemPrompt: 'x',
      addDirs: ['docs'],
      timeoutMs: 1,
      idleTimeoutMs: 1,
      isolation: 'restricted',
    },
  });
  const codex = defineRoster({
    Mechanic: { harness: 'codex', sandbox: 'workspace-write', effort: 'high', networkAccess: true },
  });
  const registered = defineRoster(
    { Scout: { harness: 'fake', thinking: 'shallow' } },
    { harnesses: [fake] },
  );
  // Never called: each of these would also throw or fail validation at runtime.
  const rejected = () => {
    defineRoster({
      // @ts-expect-error -- sandbox is a Codex option.
      Reviewer: { harness: 'claude', sandbox: 'workspace-write' },
    });
    defineRoster({
      // @ts-expect-error -- no cross-harness block.
      Reviewer: { harness: 'claude', codex: {} },
    });
    defineRoster({
      // @ts-expect-error -- the prompt is per call.
      Reviewer: { harness: 'claude', prompt: 'x' },
    });
    defineRoster({
      // @ts-expect-error -- cwd is per call.
      Reviewer: { harness: 'claude', cwd: 'pkg' },
    });
    defineRoster({
      // @ts-expect-error -- the schema is per call.
      Reviewer: { harness: 'claude', schema: Review },
    });
    defineRoster({
      // @ts-expect-error -- worktree is per call.
      Reviewer: { harness: 'claude', worktree: true },
    });
    defineRoster({
      // @ts-expect-error -- onError is per call.
      Reviewer: { harness: 'claude', onError: 'throw' },
    });
    defineRoster({
      // @ts-expect-error -- retry is per call.
      Reviewer: { harness: 'claude', retry: { maxAttempts: 2 } },
    });
    defineRoster({
      // @ts-expect-error -- an entry is the role; it names no profile.
      Reviewer: { harness: 'claude', profile: 'text' },
    });
    defineRoster({
      // @ts-expect-error -- entries have no inheritance.
      Reviewer: { harness: 'claude', extends: 'readonly' },
    });
    defineRoster({
      // @ts-expect-error -- tools are a Claude option.
      Mechanic: { harness: 'codex', tools: ['Read'] },
    });
    defineRoster({
      // @ts-expect-error -- images are per call.
      Mechanic: { harness: 'codex', images: ['x.png'] },
    });
    defineRoster(
      {
        // @ts-expect-error -- tools are a Claude option, not the fake harness's.
        Scout: { harness: 'fake', tools: ['Read'] },
      },
      { harnesses: [fake] },
    );
    // @ts-expect-error -- the fake harness's own option values are checked.
    defineRoster({ Scout: { harness: 'fake', thinking: 'bogus' } }, { harnesses: [fake] });
    // @ts-expect-error -- an unregistered harness is not a harness.
    defineRoster({ Scout: { harness: 'fake', thinking: 'deep' } });
    // @ts-expect-error -- 'none' is a Codex effort level; Claude does not take it.
    defineRoster({ Reviewer: { harness: 'claude', effort: 'none' } });
  };
  defineRoster({ Mechanic: { harness: 'codex', effort: 'none' } });
  expect([claude, codex, registered, rejected]).toHaveLength(4);
});

it('takes a shared entry declared with satisfies RosterEntry (#627)', () => {
  const Reader = { harness: 'claude', tools: ['Read'], maxTurns: 3 } satisfies RosterEntry;
  const Mechanic = { harness: 'codex', sandbox: 'workspace-write' } satisfies RosterEntry;
  const Scout = { harness: 'fake', thinking: 'deep' } satisfies RosterEntry<readonly [typeof fake]>;
  const Triage = { decider: 'jev' } satisfies RosterEntry;
  const Tracker = {
    harness: 'claude',
    isolation: 'inherit',
    mcpServers: { tracker: { command: 'x', args: ['--stdio'] } },
  } satisfies RosterEntry;
  const shared = defineRoster(
    { Reader, Deep: { ...Reader, model: 'opus' }, Mechanic, Scout, Triage, Tracker },
    { harnesses: [fake] },
  );
  const inline = defineRoster(
    {
      Reader: { harness: 'claude' },
      Deep: { harness: 'claude' },
      Mechanic: { harness: 'codex' },
      Scout: { harness: 'fake' },
      Triage: { decider: 'jev' },
      Tracker: { harness: 'claude' },
    },
    { harnesses: [fake] },
  );
  // The constants keep their harness literals, so ctx.roster is typed as for inline entries.
  expectTypeOf<RosterAgents<typeof shared>>().toEqualTypeOf<RosterAgents<typeof inline>>();
  // @ts-expect-error -- a misspelled key is reported at the constant.
  const misspelled = { harness: 'claude', toolz: ['Read'] } satisfies RosterEntry;
  expect([shared.Deep.model, misspelled.harness]).toEqual(['opus', 'claude']);
  expect(Object.keys(shared)).toEqual(Object.keys(inline));
});

it('refuses an entry that matches no harness, saying what to check (#627)', () => {
  const widened = { harness: 'claude', tools: ['Read'] };
  const erased: Record<string, RosterEntry> = { Reader: { harness: 'claude' } };
  // Never called: a misspelled harness would also throw at runtime.
  const refused = () => {
    // @ts-expect-error -- the constant widened its harness to string.
    defineRoster({ Reader: widened });
    // @ts-expect-error -- maxTurns is a number.
    defineRoster({ Reader: { harness: 'claude', maxTurns: 'x' } });
    // @ts-expect-error -- no harness has this name.
    defineRoster({ Reader: { harness: 'cluade' } });
    // @ts-expect-error -- the entry names are not known.
    defineRoster(erased);
  };
  expect(refused).toBeTypeOf('function');
  // The parameter type is what the compiler prints: a sentence, not `never`.
  type Parameter = CheckedRosterEntries<RosterEntries, readonly []>;
  expectTypeOf<Parameter>().not.toBeNever();
  expectTypeOf<Parameter>().toExtend<`${string}\`harnesses\`${string}satisfies RosterEntry${string}`>();
});

it('makes registered harness options readonly at every depth, keeping tuples', () => {
  const shaped = defineHarness({
    name: 'shaped',
    revision: 1,
    options: z.object({
      prompt: z.string(),
      filters: z.object({ paths: z.array(z.string()), depth: z.number() }).optional(),
      pair: z.tuple([z.string(), z.number()]).optional(),
    }),
    capabilities: { structuredOutput: 'native' },
    access: () => 'read',
  });
  const nested = defineRoster(
    { Scout: { harness: 'shaped', filters: { paths: ['src', 'test'], depth: 2 }, pair: ['a', 1] } },
    { harnesses: [shaped] },
  );
  expectTypeOf<DeepReadonlyOption<[string, number]>>().toEqualTypeOf<readonly [string, number]>();
  expectTypeOf<DeepReadonlyOption<{ paths: string[] } | undefined>>().toEqualTypeOf<
    { readonly paths: readonly string[] } | undefined
  >();
  // Never called: each of these would also fail validation at runtime.
  const rejected = () => {
    // @ts-expect-error -- the tuple's positions are kept, so a reversed pair is refused.
    defineRoster({ Scout: { harness: 'shaped', pair: [1, 'a'] } }, { harnesses: [shaped] });
    defineRoster(
      // @ts-expect-error -- nested option values are still checked.
      { Scout: { harness: 'shaped', filters: { paths: [1], depth: 2 } } },
      { harnesses: [shaped] },
    );
  };
  expect([nested, rejected]).toHaveLength(2);
});

it('accepts only a defineRoster result as a workflow roster', () => {
  const inline = defineWorkflow({
    ...base,
    name: 'inline',
    // @ts-expect-error -- an inline literal bypasses the per-harness typing.
    roster: { Reviewer: { harness: 'claude' } },
    run: () => Promise.resolve(null),
  });
  expect(inline.name).toBe('inline');
});

it('types ctx.roster from the entries a roster copy keeps (#794)', () => {
  const shared = defineRoster(
    {
      Reviewer: { harness: 'claude', tools: ['Read'], description: 'Reviews.' },
      Writer: { harness: 'claude', model: 'haiku' },
      Scout: { harness: 'fake', thinking: 'deep' },
      Triage: { decider: 'jev' },
    },
    { harnesses: [fake] },
  );
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- naming Writer leaves it out.
  const { Writer, ...rest } = shared;
  const run = () => Promise.resolve(null);
  const readers = defineWorkflow({
    ...base,
    name: 'rest-copy',
    harnesses: [fake],
    roster: rest,
    run(ctx) {
      expectTypeOf<keyof typeof ctx.roster>().toEqualTypeOf<'Reviewer' | 'Scout' | 'Triage'>();
      expectTypeOf(ctx.roster.Reviewer).toEqualTypeOf<RosterClaudeAgent>();
      expectTypeOf(ctx.roster.Triage).toEqualTypeOf<RosterDecider>();
      // @ts-expect-error -- the copy left Writer out.
      expectTypeOf(ctx.roster).toHaveProperty('Writer');
      return Promise.resolve(null);
    },
  });
  const copy = defineWorkflow({
    ...base,
    name: 'whole-copy',
    harnesses: [fake],
    roster: { ...shared },
    run(ctx) {
      expectTypeOf(ctx.roster).toEqualTypeOf<RosterAgents<typeof shared>>();
      return Promise.resolve(null);
    },
  });
  const picked = defineWorkflow({
    ...base,
    name: 'picked',
    roster: defineRoster({ Reviewer: shared.Reviewer }),
    run(ctx) {
      expectTypeOf<keyof typeof ctx.roster>().toEqualTypeOf<'Reviewer'>();
      expectTypeOf(ctx.roster.Reviewer).toEqualTypeOf<RosterClaudeAgent>();
      return Promise.resolve(null);
    },
  });
  /** A helper that takes any roster still passes it on. */
  const erased = (any: AnyRoster) =>
    defineWorkflow({ ...base, name: 'erased', roster: any, run }).name;
  expect([Object.keys(readers.roster ?? {}), erased(shared)]).toEqual([
    ['Reviewer', 'Scout', 'Triage'],
    'erased',
  ]);
  expect([copy.roster, picked.roster]).toEqual([shared, { Reviewer: shared.Reviewer }]);

  const refused = [
    defineWorkflow({
      ...base,
      name: 'unbranded',
      // @ts-expect-error -- shared entries in a plain object are not a roster.
      roster: { Reviewer: shared.Reviewer },
      run,
    }),
    defineWorkflow({
      ...base,
      name: 'extra',
      // @ts-expect-error -- defineRoster never checked Extra.
      roster: { ...shared, Extra: { harness: 'claude', sandbox: 'nope' } },
      run,
    }),
    defineWorkflow({
      ...base,
      name: 're-pinned',
      // @ts-expect-error -- nor the harness Reviewer is moved to.
      roster: { ...shared, Reviewer: { harness: 'codex' } },
      run,
    }),
    defineWorkflow({
      ...base,
      name: 'extended',
      // @ts-expect-error -- nor an option added to Reviewer.
      roster: { ...shared, Reviewer: { ...shared.Reviewer, sandbox: 'read-only' } },
      run,
    }),
  ];
  expect(refused).toHaveLength(4);
});

it('checks both names of an options.profiles map (#783)', () => {
  const kid = defineWorkflow({
    ...base,
    name: 'kid',
    roster: defineRoster({
      Judge: { harness: 'claude' },
      CodexJudge: { harness: 'codex' },
      Triage: { decider: 'jev' },
    }),
    run: () => Promise.resolve(null),
  });
  const bare = defineWorkflow({ ...base, name: 'bare', run: () => Promise.resolve(null) });
  const roster = defineRoster({ Reader: { harness: 'claude' }, Route: { decider: 'jev' } });
  const settled = { onError: 'return' } as const;
  const parent = defineWorkflow({
    ...base,
    name: 'parent',
    children: [kid, bare],
    roster,
    async run(ctx) {
      const mapped = { Judge: 'Reader', CodexJudge: 'text', text: 'Reader' } as const;
      await ctx.workflow('a', kid, null, { profiles: mapped });
      await ctx.workflow('b', 'kid', null, { profiles: mapped });
      expectTypeOf(
        await ctx.workflow('c', kid, null, { profiles: mapped, ...settled }),
      ).toEqualTypeOf<Settled<null, MapStepError>>();
      expectTypeOf(
        await ctx.workflow('d', 'kid', null, { profiles: mapped, ...settled }),
      ).toEqualTypeOf<Settled<null, MapStepError>>();
      await ctx.workflow('e', bare, null, { profiles: { text: 'Reader' } });

      // @ts-expect-error -- the child has no Judges.
      await ctx.workflow('f', kid, null, { profiles: { Judges: 'Reader' } });
      // @ts-expect-error -- nor does it by name.
      await ctx.workflow('g', 'kid', null, { profiles: { Judges: 'Reader' } });
      // @ts-expect-error -- this workflow has no Reeder.
      await ctx.workflow('h', kid, null, { profiles: { Judge: 'Reeder' } });
      // @ts-expect-error -- nor for a child called by name.
      await ctx.workflow('i', 'kid', null, { profiles: { Judge: 'Reeder' } });
      // @ts-expect-error -- a settled call checks the names too.
      await ctx.workflow('j', kid, null, { profiles: { Judges: 'Reader' }, ...settled });
      // @ts-expect-error -- also by name.
      await ctx.workflow('k', 'kid', null, { profiles: { Judge: 'Reeder' }, ...settled });
      // @ts-expect-error -- a child's decider is not a role.
      await ctx.workflow('l', kid, null, { profiles: { Triage: 'Reader' } });
      // @ts-expect-error -- nor is the parent's.
      await ctx.workflow('m', kid, null, { profiles: { Judge: 'Route' } });
      // @ts-expect-error -- a child without a roster has only text.
      await ctx.workflow('n', bare, null, { profiles: { Judge: 'Reader' } });
      return null;
    },
  });
  // A child picked at run time, from definitions whose rosters differ.
  const other = defineWorkflow({
    ...base,
    name: 'other',
    roster: defineRoster({ Judge: { harness: 'claude' }, Fixer: { harness: 'codex' } }),
    run: () => Promise.resolve(null),
  });
  const picking = defineWorkflow({
    ...base,
    name: 'picking',
    roster,
    async run(ctx) {
      const picked = Date.now() > 0 ? kid : other;
      expectTypeOf(await ctx.workflow('a', picked, null)).toEqualTypeOf<null>();
      expectTypeOf(await ctx.workflow('b', picked, null, settled)).toEqualTypeOf<
        Settled<null, MapStepError>
      >();
      await ctx.workflow('c', Date.now() > 0 ? bare : other, null);
      for (const each of Object.values({ kid, other, bare })) await ctx.workflow('d', each, null);
      // The map takes the names of every candidate; the run checks the one it picked.
      await ctx.workflow('e', picked, null, { profiles: { Judge: 'Reader', Fixer: 'text' } });
      // @ts-expect-error -- no candidate has Judges.
      await ctx.workflow('f', picked, null, { profiles: { Judges: 'Reader' } });
      // @ts-expect-error -- this workflow has no Reeder.
      await ctx.workflow('g', picked, null, { profiles: { Judge: 'Reeder' }, ...settled });
      return null;
    },
  });
  // A bare context, an erased definition and an erased declaration keep any name.
  const permissive = async (
    ctx: WorkflowContext,
    child: WorkflowDefinition<null, null>,
    any: AnyRoster,
  ) => {
    await ctx.workflow('a', child, null, { profiles: { Any: 'Name' } });
    await ctx.workflow('b', 'any', null, { profiles: { Any: 'Name' } });
    await ctx.workflow('c', kid, null, { profiles: { Judge: 'Name' } });
    // @ts-expect-error -- the child's own names are still known here.
    await ctx.workflow('d', kid, null, { profiles: { Judges: 'Name' } });
    return defineWorkflow({
      ...base,
      name: 'erased',
      roster: any,
      run: (inner) => inner.workflow('e', kid, null, { profiles: { Judge: 'Name' } }),
    });
  };
  expect([parent.name, picking.name, typeof permissive]).toEqual(['parent', 'picking', 'function']);
  expectTypeOf<RosterRoleNames<typeof roster>>().toEqualTypeOf<'Reader' | 'text'>();
  expectTypeOf<RosterRoleNames<EmptyRoster>>().toEqualTypeOf<'text'>();
  expectTypeOf<RosterRoleNames<Roster>>().toEqualTypeOf<string>();
});

it('takes inline definitions as children and package workflows (#642)', () => {
  const Reader = { harness: 'claude', tools: ['Read'] } satisfies RosterEntry;
  const main = defineWorkflow({
    ...base,
    name: 'inline-children',
    children: [
      defineWorkflow({
        ...base,
        name: 'bare',
        output: z.object({ n: z.number() }),
        run(ctx) {
          expectTypeOf(ctx.roster).not.toHaveProperty('Reader');
          // @ts-expect-error -- a child without a roster has no entries.
          expectTypeOf(ctx.roster.Reader).toBeUnknown();
          return Promise.resolve({ n: 1 });
        },
      }),
      defineWorkflow({
        ...base,
        name: 'reading',
        roster: defineRoster({ Reader }),
        run(ctx) {
          expectTypeOf<keyof typeof ctx.roster>().toEqualTypeOf<'Reader'>();
          expectTypeOf(ctx.roster.Reader).toEqualTypeOf<RosterClaudeAgent>();
          return Promise.resolve(null);
        },
      }),
    ],
    async run(ctx) {
      // By-name dispatch still knows each inline child.
      expectTypeOf(await ctx.workflow('a', 'bare', null)).toEqualTypeOf<{ n: number }>();
      expectTypeOf(await ctx.workflow('b', 'reading', null)).toEqualTypeOf<null>();
      // @ts-expect-error -- no child has this name.
      await ctx.workflow('c', 'missing', null);
      return null;
    },
  });
  const bundle = definePackage({
    root: import.meta.dirname,
    name: 'inline-package',
    version: '1',
    workflows: [
      main,
      defineWorkflow({ ...base, name: 'in-place', run: () => Promise.resolve(null) }),
    ],
  });
  expect(bundle.workflows.map((workflow) => workflow.name)).toEqual([
    'inline-children',
    'in-place',
  ]);
  expect(main.children?.map((child) => child.name)).toEqual(['bare', 'reading']);
});

it('derives a subset and a superset by naming entries (#625, #626)', () => {
  const limits = { timeoutMs: 300_000 };
  const shared = defineRoster(
    {
      Reader: { harness: 'claude', tools: ['Read'], maxTurns: 20, ...limits },
      CodexReader: { harness: 'codex', sandbox: 'read-only', ...limits },
      Scout: { harness: 'fake', thinking: 'deep' },
      Triage: { decider: 'jev', model: 'jev-1' },
      Writer: { harness: 'claude', tools: ['Edit'] },
    },
    { harnesses: [fake] },
  );
  const { Reader, CodexReader, Scout, Triage } = shared;
  const subset = defineRoster({ Reader, CodexReader });
  const superset = defineRoster(
    { Reader, CodexReader, Scout, Triage, Extra: { harness: 'codex', effort: 'high' } },
    { harnesses: [fake] },
  );
  type Shared = RosterAgents<typeof shared>;
  type Superset = RosterAgents<typeof superset>;
  expectTypeOf<RosterAgents<typeof subset>>().toEqualTypeOf<
    Pick<Shared, 'Reader' | 'CodexReader'>
  >();
  expectTypeOf<Omit<Superset, 'Extra'>>().toEqualTypeOf<Omit<Shared, 'Writer'>>();
  expectTypeOf<Superset['Extra']>().toEqualTypeOf<Shared['CodexReader']>();
  expect(subset).toEqual({ Reader, CodexReader });
  expect(superset).toEqual({
    Reader: { harness: 'claude', tools: ['Read'], maxTurns: 20, timeoutMs: 300_000 },
    CodexReader: { harness: 'codex', sandbox: 'read-only', timeoutMs: 300_000 },
    Scout: { harness: 'fake', thinking: 'deep' },
    Triage: { decider: 'jev', model: 'jev-1' },
    Extra: { harness: 'codex', effort: 'high' },
  });
  // Never called: naming Scout alone would also throw at runtime.
  const refused = () => {
    // @ts-expect-error -- a registered harness must be passed again.
    defineRoster({ Scout });
    const claudeLimits = { ...limits, maxTurns: 20 };
    // @ts-expect-error -- maxTurns is a Claude-only limit.
    defineRoster({ CodexReader: { harness: 'codex', ...claudeLimits } });
  };
  expect(refused).toBeTypeOf('function');
});

it('types a decider entry as ctx.decide with the provider and model fixed', () => {
  const jev = defineDecisionProvider({
    name: 'jev',
    revision: 1,
    capabilities: {
      kinds: ['noul', 'choice', 'score'],
      maxOptions: 255,
      levels: [2, 10],
      idempotencyKey: false,
    },
    transport: () => () => Promise.resolve({ body: {} }),
  });
  const deciders = defineRoster({
    Triage: { decider: 'jev', model: 'jev-1', description: 'Routes tickets.' },
    Default: { decider: 'jev' },
    Writer: { harness: 'claude' },
  });
  const questions = {
    refund: noul({ instructions: 'Refund?' }),
    route: choice({ instructions: 'Which team?', options: { billing: null, support: null } }),
    urgency: score({ instructions: 'How urgent?', levels: ['low', 'high'] }),
  };
  const Pair = defineTeam({ actor: 'Acts.', critic: 'Judges.' });
  const definition = defineWorkflow({
    ...base,
    name: 'roster-deciders',
    decisions: [jev],
    roster: deciders,
    async run(ctx) {
      expectTypeOf(ctx.roster.Triage).toEqualTypeOf<RosterDecider>();
      const answers = await ctx.roster.Triage.decide('triage', { state: { n: 1 }, questions });
      expectTypeOf(answers.route.choice).toEqualTypeOf<'billing' | 'support'>();
      expectTypeOf(answers.urgency.score).toEqualTypeOf<number>();
      expectTypeOf(answers.refund).not.toHaveProperty('confidence');
      // The roster call and ctx.decide infer the same answers.
      const direct = await ctx.decide('direct', { provider: 'jev', state: null, questions });
      expectTypeOf(answers).toEqualTypeOf(direct);
      expectTypeOf(
        await ctx.roster.Default.decide('settled', { state: null, questions, onError: 'return' }),
      ).toEqualTypeOf<Settled<typeof answers>>();
      await ctx.within('p').roster.Triage.decide('scoped', {
        state: null,
        questions,
        retry: { maxAttempts: 2 },
        timeoutMs: 1,
      });

      // @ts-expect-error -- the entry fixes the provider.
      await ctx.roster.Triage.decide('t', { provider: 'jev', state: null, questions });
      // @ts-expect-error -- and the model.
      await ctx.roster.Triage.decide('t', { model: 'x', state: null, questions });
      // A decider is not an agent: no text, value, object or bind.
      expectTypeOf(ctx.roster.Triage).not.toHaveProperty('text');
      expectTypeOf(ctx.roster.Triage).not.toHaveProperty('value');
      expectTypeOf(ctx.roster.Triage).not.toHaveProperty('object');
      expectTypeOf(ctx.roster.Triage).not.toHaveProperty('bind');
      // @ts-expect-error -- so a helper taking an Agent rejects it.
      await reviewWith(ctx.roster.Triage);
      // @ts-expect-error -- so it cannot fill a team slot.
      Pair.from({ actor: ctx.roster.Writer, critic: ctx.roster.Triage });
      // A roster holding a decider still fills slots that name agent entries.
      Pair.from({ ...ctx.roster, actor: ctx.roster.Writer, critic: ctx.roster.Writer });
      return null;
    },
  });
  expect(definition.name).toBe('roster-deciders');
  type Entries = RosterAgents<typeof deciders>;
  expectTypeOf<Entries['Default']>().toEqualTypeOf<RosterDecider>();
  expectTypeOf<Entries['Writer']>().toEqualTypeOf<RosterClaudeAgent>();
  expectTypeOf<RosterAgentOf<RosterDeciderEntry, readonly []>>().toEqualTypeOf<RosterDecider>();
  expectTypeOf<RosterDeciderEntry>().toExtend<RosterEntry>();
});

it('refuses decider entries that set harness or agent keys', () => {
  const refused = [
    // @ts-expect-error -- an entry is an agent or a decider, not both.
    () => defineRoster({ Both: { harness: 'claude', decider: 'jev' } }),
    // @ts-expect-error -- a decider takes no agent key.
    () => defineRoster({ Triage: { decider: 'jev', tools: [] } }),
    // @ts-expect-error -- nor expectsToolUse.
    () => defineRoster({ Triage: { decider: 'jev', expectsToolUse: true } }),
    // @ts-expect-error -- nor a limit.
    () => defineRoster({ Triage: { decider: 'jev', timeoutMs: 1 } }),
    // @ts-expect-error -- the model is a string.
    () => defineRoster({ Triage: { decider: 'jev', model: 1 } }),
  ];
  for (const define of refused) expect(define).toThrow(/Roster entry (Both|Triage)/u);
});

it('types the free-form JSON controls of an entry without walking JsonValue (#710)', () => {
  const hoisted: Readonly<Record<string, JsonValue>> = { tracker: { command: 'x' } };
  const roster = defineRoster({
    Inline: {
      harness: 'claude',
      isolation: 'inherit',
      mcpServers: { tracker: { command: 'x', args: ['--stdio'], env: { TOKEN: 't' } } },
      settings: { permissions: { deny: ['Read(.env)'] } },
      agents: { reviewer: { description: 'Reviews', prompt: 'Review.', tools: ['Read'] } },
    },
    Hoisted: { harness: 'claude', isolation: 'inherit', mcpServers: hoisted, settings: hoisted },
    Configured: {
      harness: 'codex',
      isolation: 'inherit',
      config: { 'model_providers.x.base_url': 'http://localhost' },
    },
  });
  expectTypeOf<DeepReadonlyOption<JsonValue | undefined>>().toEqualTypeOf<JsonInput | undefined>();
  expectTypeOf<DeepReadonlyOption<unknown>>().toEqualTypeOf<unknown>();
  // Never called: each of these would also fail validation at runtime.
  const rejected = () => {
    // @ts-expect-error -- an unknown key is still refused next to a free-form control.
    defineRoster({ P: { harness: 'claude', mcpServers: hoisted, unknown: 1 } });
    // @ts-expect-error -- another harness's control is still refused next to a free-form control.
    defineRoster({ P: { harness: 'claude', settings: hoisted, sandbox: 'read-only' } });
    // @ts-expect-error -- a setting must be JSON.
    defineRoster({ P: { harness: 'claude', settings: { hook: () => 1 } } });
  };
  expect([roster, rejected]).toHaveLength(2);
});
