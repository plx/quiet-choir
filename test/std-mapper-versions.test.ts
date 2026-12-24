// What the settled maps and calls of every std pattern have in common. Each map is identified by a
// versioned constant, not by the mapper's built source (#663), so a release that only reformats a
// pattern does not refuse in-flight runs. And none saves a failure that says nothing about the work
// (#799, #791).
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect } from 'vitest';
import {
  defineWorkflow,
  HarnessError,
  NodeProcessRunner,
  readRun,
  synthesizeOutput,
  WorkflowRunError,
  z,
  type Agent,
  type ErrorKind,
  type WorkflowContext,
} from '../src/index.js';
import * as std from '../src/std/index.js';
import { it } from './setup/state-dir.js';
import { ScriptedHarness, type Reply } from './std-harness.js';

const execute = promisify(execFile);
const source = new URL('../src/std/', import.meta.url);
const { patterns } = std;
const lens: std.lenses.Lens = { key: 'd', charter: 'Look at D.' };
const other: std.lenses.Lens = { key: 'e', charter: 'Look at E.' };

/** A pattern that fans out, run once with one item or seat where it can, under the scope `p`. */
interface Case {
  /** The settled maps it journals, with the constant that identifies each mapper. */
  readonly maps: Readonly<Record<string, string>>;
  readonly run: (ctx: WorkflowContext, agent: Agent) => Promise<unknown>;
}

const cases: Readonly<Record<string, Case>> = {
  mapReduce: {
    maps: { 'p/map': 'std.map-reduce/1' },
    run: (ctx, agent) =>
      patterns.mapReduce(ctx, {
        id: 'p',
        team: { mapper: agent, reducer: agent },
        items: ['a'],
        task: 'Summarize',
      }),
  },
  isolatedEdits: {
    maps: { 'p/item': 'std.isolated-edits/1' },
    run: (ctx, agent) =>
      patterns.isolatedEdits(ctx, {
        id: 'p',
        team: { editor: agent },
        items: ['a'],
        task: (item) => item,
      }),
  },
  checklist: {
    maps: { 'p/criterion': 'std.checklist/1' },
    run: (ctx, agent) =>
      patterns.checklist(ctx, {
        id: 'p',
        team: { checker: agent },
        subject: 's',
        criteria: ['It works'],
      }),
  },
  gate: {
    maps: {
      'p/dimension': 'std.gate.dimension/1',
      'p/blocker': 'std.gate.blocker/1',
      'p/blocker/d/seat': 'std.gate.seat/1',
    },
    run: (ctx, agent) =>
      patterns.gate(ctx, {
        id: 'p',
        team: { assessor: agent, skeptic: agent },
        subject: 's',
        dimensions: [lens],
        seats: 1,
      }),
  },
  falsify: {
    maps: { 'p/hypothesis': 'std.falsify/1' },
    run: (ctx, agent) =>
      patterns.falsify(ctx, {
        id: 'p',
        team: { theorist: agent, falsifier: agent },
        question: 'Why?',
      }),
  },
  research: {
    maps: { 'p/scout': 'std.research.scout/1', 'p/read': 'std.research.read/1' },
    run: (ctx, agent) =>
      patterns.research(ctx, {
        id: 'p',
        team: { scout: agent, reader: agent, synthesizer: agent },
        question: 'What?',
        angles: [lens],
      }),
  },
  lensPanel: {
    maps: { 'p/lens': 'std.lens-panel/1' },
    run: (ctx, agent) =>
      patterns.lensPanel(ctx, {
        id: 'p',
        team: { reader: agent },
        subject: 's',
        lenses: [lens],
        schema: z.object({ note: z.string() }),
      }),
  },
  vote: {
    maps: { 'p/seat': 'std.vote/1' },
    run: (ctx, agent) =>
      patterns.vote(ctx, { id: 'p', team: { voter: agent }, question: 'Q?', seats: 1 }),
  },
  verify: {
    maps: { 'p/item': 'std.verify/1', 'p/item/0/seat': 'std.verify.seat/1' },
    run: (ctx, agent) =>
      patterns.verify(ctx, { id: 'p', team: { skeptic: agent }, items: ['claim'], seats: 1 }),
  },
  critiqueRevise: {
    maps: { 'p/round/0/lens': 'std.critique-revise/1' },
    run: (ctx, agent) =>
      patterns.critiqueRevise(ctx, {
        id: 'p',
        team: { author: agent, critic: agent },
        brief: 'b',
        lenses: [lens],
        rounds: 1,
      }),
  },
  tournament: {
    maps: { 'p/propose': 'std.tournament.propose/1', 'p/judge': 'std.tournament.judge/1' },
    run: (ctx, agent) =>
      patterns.tournament(ctx, {
        id: 'p',
        team: { proposer: agent, judge: agent, synthesizer: agent },
        brief: 'b',
        entrants: [lens, other],
        judges: 1,
      }),
  },
  classify: {
    maps: { 'p/chunk': 'std.classify/1' },
    run: (ctx, agent) =>
      patterns.classify(ctx, {
        id: 'p',
        team: { tagger: agent },
        items: ['a'],
        labels: { x: 'X', y: 'Y' },
      }),
  },
  tolerantPanel: {
    maps: { p: 'std.tolerant-panel/1' },
    run: (ctx, agent) =>
      patterns.tolerantPanel(ctx, {
        id: 'p',
        team: { panelist: agent },
        items: ['a'],
        prompt: (item) => item,
        concurrency: 1,
      }),
  },
};

/** Replies the maps above need: the gate's panel runs only for a blocker, the reader for a lead. */
const replies: Readonly<Record<string, unknown>> = {
  'p/dimension/d/assess': { status: 'blocker', summary: 'Broken.', evidence: ['a.ts:1'] },
  'p/scout/d/leads': { leads: [{ ref: 'a.md', why: 'It says so.' }] },
};

const answer: Reply = ({ stepId, outputSchema }) =>
  replies[stepId] ?? (outputSchema === null ? 'text' : synthesizeOutput(outputSchema, stepId));

/** A workflow that returns the pattern's result. */
const workflowOf = (run: Case['run']) =>
  defineWorkflow({
    name: 'mappers',
    version: '1',
    input: z.null(),
    output: z.unknown(),
    run: (ctx) => run(ctx, ctx.claude.bind({})),
  });

/** Run options in `stateDir`, with a Git repository for the pattern that needs one. */
async function setUp(name: string, stateDir: string) {
  const repo = join(stateDir, 'repo');
  await mkdir(repo);
  if (name === 'isolatedEdits') {
    const author = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid'];
    const git = (...args: string[]) => execute('git', [...author, ...args], { cwd: repo });
    await git('init', '--quiet');
    await git('-c', 'commit.gpgSign=false', 'commit', '--quiet', '--allow-empty', '-m', 'base');
  }
  return {
    runId: 'mappers',
    cwd: repo,
    stateDir: join(stateDir, 'state'),
    fingerprint: 'std-v1',
    processRunner: new NodeProcessRunner(),
    worktrees: { root: join(stateDir, 'worktrees') },
  };
}

it.for(Object.entries(cases))(
  '%s identifies the mapper of each settled map by its constant',
  async ([name, { maps, run }], { stateDir, runs }) => {
    const options = { ...(await setUp(name, stateDir)), harness: new ScriptedHarness(answer) };
    await runs.run(workflowOf(run), { ...options, input: null });
    const saved = Object.entries((await readRun(options)).maps ?? {});
    const digest = (version: string) =>
      createHash('sha256').update(JSON.stringify({ version })).digest('hex');
    expect(Object.fromEntries(saved.map(([id, map]) => [id, map.components?.mapper]))).toEqual(
      Object.fromEntries(Object.entries(maps).map(([id, version]) => [id, digest(version)])),
    );
  },
);

it('gives each ctx.map call of a pattern module its own constant, and a case above', async () => {
  // flow.ts passes the caller's mapper, which stays identified by its source.
  const files = (await readdir(source)).filter(
    (name) => name.endsWith('.ts') && name !== 'flow.ts',
  );
  const code = (await Promise.all(files.map((name) => readFile(new URL(name, source), 'utf8'))))
    .join('\n')
    .replace(/^\s*(?:\/\*\*|\*|\/\/).*$/gmu, '');
  const constants = [...code.matchAll(/'(std\.[a-z.-]+\/\d+)'/gu)].map((match) => match[1]);
  const covered = Object.values(cases).flatMap(({ maps }) => Object.values(maps));
  expect(constants.toSorted()).toEqual(covered.toSorted());
  expect(code.match(/\bctx\.map\(/gu)).toHaveLength(constants.length);
});

/** What tolerates a failed call without a map of its own above. */
const others: Readonly<Record<string, Case['run']>> = {
  'critiqueRevise without lenses': (ctx, agent) =>
    patterns.critiqueRevise(ctx, {
      id: 'p',
      team: { author: agent, critic: agent },
      brief: 'b',
      rounds: 1,
    }),
  fixUntilGreen: (ctx, agent) =>
    patterns.fixUntilGreen(ctx, {
      id: 'p',
      team: { mechanic: agent, surgeon: agent },
      check: ['false'],
      rounds: 1,
    }),
  escalate: (ctx, agent) =>
    patterns.escalate(ctx, {
      id: 'p',
      team: { mechanic: agent, surgeon: agent },
      task: 't',
      accept: () => true,
    }),
  'route with a fallback': (ctx, agent) =>
    patterns.route<'a' | 'b'>(ctx, {
      id: 'p',
      team: { router: agent },
      subject: 's',
      routes: { a: 'A', b: 'B' },
      fallback: 'b',
    }),
  'flow.waves': (ctx, agent) =>
    std.flow.waves(ctx, {
      id: 'p',
      items: ['a', 'b'],
      key: (item) => item,
      dependsOn: (item) => (item === 'b' ? ['a'] : []),
      run: (item) => agent.value('ask', { prompt: item }),
    }),
  'flow.each': (ctx, agent) =>
    std.flow.each(ctx, 'p', ['a', 'b'], {}, (item) => agent.value('ask', { prompt: item })),
};
const failure = (kind: ErrorKind) =>
  new HarnessError({
    harness: 'claude',
    kind,
    exit: { code: 1, signal: null },
    failure: null,
    reason: kind,
    stderr: '',
    stdout: '',
  });

/** The kinds no pattern saves. */
const kinds = [
  'rate-limit',
  'overloaded',
  'network',
  'authentication',
] as const satisfies ErrorKind[];

it('names the failures that no pattern saves in one public, frozen list', () => {
  expect([...patterns.throwOn].sort()).toEqual([...kinds].sort());
  expect(Object.isFrozen(patterns.throwOn)).toBe(true);
});

const tolerant = [
  ...Object.entries(cases).map(([name, { run }]) => [name, run] as const),
  ...Object.entries(others),
];

// Every call with every kind: one kind for a call would not show that it lists the others.
it.for(tolerant.flatMap(([name, run]) => kinds.map((kind) => [name, kind, run] as const)))(
  '%s fails the run when one of its calls fails with %s, and a resume completes it',
  async ([name, kind, run], { stateDir, runs }) => {
    const options = await setUp(name, stateDir);
    const healthy = new ScriptedHarness(answer);
    const whole = await runs.run(workflowOf(run), { ...options, harness: healthy, input: null });
    const steps = healthy.ids();
    expect(steps.length).toBeGreaterThan(0);
    for (const [index, stepId] of steps.entries()) {
      let limited = true;
      const harness = new ScriptedHarness((request) => {
        if (limited && request.stepId === stepId) throw failure(kind);
        return answer(request);
      });
      const again = { ...options, runId: `limited-${String(index)}`, harness };
      const error: unknown = await runs
        .run(workflowOf(run), { ...again, input: null })
        .catch((caught: unknown) => caught);
      if (!(error instanceof WorkflowRunError)) throw new Error(`${stepId} did not fail the run.`);
      expect(error.run.rootCause).toMatchObject({ stepId, errorKind: kind });
      limited = false;
      const resumed = await runs.run(workflowOf(run), { ...again, resume: true });
      expect(resumed.output).toEqual(whole.output);
      expect(harness.count(stepId)).toBe(2);
    }
  },
);
