import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it } from 'vitest';
import {
  assertCompleted,
  ExecError,
  listPending,
  writeAnswer,
  FixtureHarness,
  HarnessError,
  NodeProcessRunner,
  defineWorkflow,
  parseHarnessFixtures,
  readRun,
  RunInterruptedError,
  runWorkflow,
  stepId,
  z,
  type ExecResult,
  type Harness,
  type ProcessRunRequest,
  type HarnessInvocation,
  type HarnessRequest,
  type HarnessResponse,
  type WorkflowClock,
  type WorkflowDefinition,
} from '../src/index.js';
import cross from '../examples/patterns/cross-harness.workflow.js';
import tolerant from '../examples/patterns/tolerant-panel.workflow.js';
import hunt from '../examples/patterns/loop-until-dry.workflow.js';
import pipeline from '../examples/patterns/per-item-pipeline.workflow.js';
import stageLimits from '../examples/patterns/stage-limits.workflow.js';
import revise from '../examples/patterns/review-revise.workflow.js';
import typedRevise from '../examples/patterns/typed-revise.workflow.js';
import * as std from '../src/std/index.js';
import { capabilityManifest } from '../src/workflow/runtime/profiles.js';
import helper from '../examples/patterns/reusable-helper.workflow.js';
import worktrees from '../examples/patterns/worktrees.workflow.js';
import polling from '../examples/patterns/polling.workflow.js';
import salvage from '../examples/patterns/salvage.workflow.js';
import latch from '../examples/patterns/latch.workflow.js';
import extraction from '../examples/patterns/work-then-extract.workflow.js';
import rehearse from '../examples/patterns/rehearse.workflow.js';
import humanReview from '../examples/patterns/human-review.workflow.js';
import agentQuestion from '../examples/patterns/agent-question.workflow.js';
import bound from '../examples/patterns/bound-agent.workflow.js';
import ciGate from '../examples/patterns/ci-gate.workflow.js';
import ticketLoop from '../examples/patterns/ticket-loop.workflow.js';
import { reply } from './setup/reply.js';
import { it as tracked } from './setup/state-dir.js';

it('replays a human-reviewed plan and its answer after a tail failure', async () => {
  const harness = new Fake(() => 'The saved plan');
  const workflow = tailFailure(humanReview);
  const setup = { ...options(), harness };
  const waiting = await runWorkflow(workflow, {
    ...setup,
    input: { task: 'Review retries', revision: 'r1' },
  });
  expect(waiting.status).toBe('suspended');
  await writeAnswer({
    ...setup,
    stepId: 'approve/r1',
    value: { approved: true },
    by: 'human:fixture',
  });
  await expect(runWorkflow(workflow, { ...setup, resume: true })).rejects.toThrow(
    'Injected tail failure',
  );
  const result = await runWorkflow(workflow, { ...setup, resume: true });
  assertCompleted(result);
  expect(result.output).toEqual({ approved: true, plan: 'The saved plan' });
  expect(harness.calls).toHaveLength(1);
  expect(result.steps['approve/r1']?.attempts).toBe(1);
});

it('passes a question of the agent to a person, and repeats no work after the answer', async () => {
  const question = {
    kind: 'question',
    question: 'Keep the old flag for one release?',
    findings: 'Two scripts use it.',
  };
  const harness = new Fake(({ call }) =>
    JSON.stringify(
      call.stepId === 'plan/0' ? question : { kind: 'plan', steps: ['Rename it.', 'Tell them.'] },
    ),
  );
  const workflow = tailFailure(agentQuestion);
  const setup = { ...options(), harness };
  const input = { task: 'Rename the flag', questions: 1 };
  const waiting = await runWorkflow(workflow, { ...setup, input });
  expect(waiting).toMatchObject({
    status: 'suspended',
    // The work that led to the question is saved.
    steps: { 'plan/0': { status: 'completed' } },
  });
  expect(waiting.steps['question/0']?.question?.request).toMatchObject({
    prompt: question.question,
    details: question.findings,
  });
  await writeAnswer({
    ...setup,
    stepId: 'question/0',
    value: 'Yes, with a warning.',
    by: 'human:x',
  });
  await expect(runWorkflow(workflow, { ...setup, resume: true })).rejects.toThrow(
    'Injected tail failure',
  );
  const result = await runWorkflow(workflow, { ...setup, resume: true });
  assertCompleted(result);
  expect(result.output).toEqual({ kind: 'plan', steps: ['Rename it.', 'Tell them.'] });
  expect(harness.calls.map(({ call }) => call.stepId)).toEqual(['plan/0', 'plan/1']);
  // The next agent knows only its prompt, so that has the findings, the question and the answer.
  expect(harness.calls[1]?.options.prompt).toContain(
    'Two scripts use it.\nQuestion: Keep the old flag for one release?\nAnswer: Yes, with a warning.',
  );
});

it('lets the agent correct a question that ctx.ask would refuse, and stops after the last one', async () => {
  const ask = (text: string) => ({ kind: 'question', question: text, findings: '' });
  const harness = new FixtureHarness({
    version: 1,
    calls: [{ step: 'plan/0', reports: [ask('One?\nTwo?'), ask('One?')] }],
  });
  const input = { task: 'Rename the flag', questions: 0 };
  await expect(runWorkflow(agentQuestion, { ...options(), harness, input })).rejects.toThrow(
    'Still open: One?',
  );
  const { steps } = await readRun(options());
  expect(steps['plan/0']?.attemptHistory).toMatchObject([
    { status: 'completed', report: { rejected: 1 } },
  ]);
  expect(steps['question/0']).toBeUndefined();
});

it('shows a long plan clipped on a whole character, with a marker, and approves all of it', async () => {
  // Three bytes a character, so a cut at byte 16,000 would fall inside one.
  const plan = '計'.repeat(6000);
  const harness = new Fake(() => plan);
  const waiting = await runWorkflow(humanReview, {
    ...options(),
    harness,
    input: { task: 'Review retries', revision: 'r1' },
  });
  expect(waiting.status).toBe('suspended');
  const [pending] = await listPending({ stateDir: options().stateDir });
  if (pending === undefined || !('details' in pending)) throw new Error('Expected one question');
  const details = pending.details ?? '';
  expect(details).toMatch(/^計+\n… \(clipped\)$/u);
  expect(Buffer.byteLength(details, 'utf8')).toBeLessThanOrEqual(16_000);
  expect(pending.subject).toEqual({ revision: 'r1', plan });
});

let root: string;
const execute = promisify(execFile);
const options = (cwd = root) => ({
  runId: 'pattern',
  cwd,
  stateDir: join(cwd, 'state'),
  fingerprint: 'patterns-v1',
  agentLimit: 4,
});
/** Stands in for the built-in adapters, so a structured call reports, as it does by default. */
class Fake implements Harness {
  public readonly kind = 'cli';
  public readonly calls: HarnessRequest[] = [];
  public constructor(
    private readonly reply: (
      request: HarnessRequest,
      invocation: HarnessInvocation,
    ) => string | Promise<string>,
  ) {}
  public async invoke(
    request: HarnessRequest,
    invocation: HarnessInvocation,
  ): Promise<HarnessResponse> {
    invocation.signal.throwIfAborted();
    this.calls.push(request);
    return reply(await this.reply(request, invocation), invocation);
  }
  public count(stepId: string): number {
    return this.calls.filter((call) => call.call.stepId === stepId).length;
  }
}
function tailFailure<I, O>(workflow: WorkflowDefinition<I, O>): WorkflowDefinition<I, O> {
  return {
    ...workflow,
    async run(ctx, input) {
      const output = await workflow.run(ctx, input);
      await ctx.step('probe/tail', {
        input: null,
        schema: z.null(),
        run({ attempt }) {
          if (attempt === 1) throw new Error('Injected tail failure');
          return null;
        },
      });
      return output;
    },
  };
}
async function replayAfterTail<I, O>(
  workflow: WorkflowDefinition<I, O>,
  input: I,
  harness: Fake,
  { cwd = root, run = runWorkflow }: { cwd?: string; run?: typeof runWorkflow } = {},
) {
  const wrapped = tailFailure(workflow);
  await expect(run(wrapped, { ...options(cwd), input, harness })).rejects.toThrow(
    'Injected tail failure',
  );
  const count = harness.calls.length;
  const resumed = await run(wrapped, { ...options(cwd), resume: true, harness });
  expect(harness.calls).toHaveLength(count);
  const again = await run(wrapped, { ...options(cwd), resume: true, harness });
  expect(again.steps).toEqual(resumed.steps);
  return resumed;
}
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'choir-pattern-')));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

it('cross-harness fan-in drains a slow sibling and resumes only the failed reviewer', async () => {
  let siblingStarted!: () => void;
  const ready = new Promise<void>((resolve) => {
    siblingStarted = resolve;
  });
  const harness = new Fake(async (request, { signal }) => {
    if (request.harness === 'codex') {
      siblingStarted();
      await delay(20, undefined, { signal });
      return JSON.stringify({ approved: true, reason: 'slow saved review' });
    }
    await ready;
    if (request.call.attempt === 1) throw new Error('Reviewer unavailable');
    return JSON.stringify({ approved: false, reason: 'needs revision' });
  });
  const input = {
    topic: 'typed workflows',
    reviewers: [
      { id: 'fast', harness: 'claude' as const, lens: 'clarity' },
      { id: 'slow', harness: 'codex' as const, lens: 'correctness' },
    ],
  };
  await expect(runWorkflow(cross, { ...options(), input, harness })).rejects.toThrow(
    'Reviewer unavailable',
  );
  expect((await readRun(options())).steps['panel/slow/verdict']?.status).toBe('completed');
  const result = await runWorkflow(cross, { ...options(), resume: true, harness });
  assertCompleted(result);
  expect(result.output.map((value) => value.reason)).toEqual([
    'needs revision',
    'slow saved review',
  ]);
  expect(harness.count('panel/fast/verdict')).toBe(2);
  expect(harness.count('panel/slow/verdict')).toBe(1);
});

it('tolerant panel freezes a failed vote even if the reviewer would heal on resume', async () => {
  let failedOnce = false;
  const harness = new Fake((request) => {
    if (request.call.stepId === 'panel/0/answer' && !failedOnce) {
      failedOnce = true;
      throw new Error('Review failed');
    }
    return 'saved vote';
  });
  const result = await replayAfterTail(tolerant, { topic: 't', lenses: ['a', 'b', 'c'] }, harness);
  expect(result.output).toEqual({ quorum: true, answers: ['saved vote', 'saved vote'] });
  expect(harness.count('panel/0/answer')).toBe(1);
  expect(result.maps?.['panel']?.status).toBe('completed');
});

it('loop until dry keeps the known-findings prompt stable across a middle-round failure', async () => {
  const harness = new Fake((request) => {
    if (request.call.stepId === 'hunt/1' && request.call.attempt === 1)
      throw new Error('Transient hunt failure');
    const findings =
      request.call.stepId === 'hunt/0'
        ? ['one', 'one']
        : request.call.stepId === 'hunt/1'
          ? ['one', 'two']
          : [];
    return JSON.stringify({ findings });
  });
  await expect(
    runWorkflow(hunt, { ...options(), input: { topic: 't', rounds: 5 }, harness }),
  ).rejects.toThrow('Transient hunt failure');
  const result = await runWorkflow(hunt, { ...options(), resume: true, harness });
  expect(result.output).toEqual(['one', 'two']);
  expect(harness.count('hunt/0')).toBe(1);
  expect(harness.count('hunt/1')).toBe(2);
  expect(
    harness.calls.filter((r) => r.call.stepId === 'hunt/1').map((r) => r.options.prompt),
  ).toEqual(['t; list new findings beyond ["one"].', 't; list new findings beyond ["one"].']);
  expect(harness.count('hunt/3')).toBe(0);
});

it('per-item pipeline resumes the failed stage and reuses sibling stages', async () => {
  const harness = new Fake((request) => {
    if (request.call.stepId === 'fix/0/implement' && request.call.attempt === 1)
      throw new Error('Temporary implementation failure');
    return request.call.stepId.endsWith('/check')
      ? JSON.stringify({ approved: true })
      : request.options.prompt;
  });
  await expect(
    runWorkflow(pipeline, { ...options(), input: { tasks: ['one', 'two'] }, harness }),
  ).rejects.toThrow('Temporary implementation failure');
  const result = await runWorkflow(pipeline, { ...options(), resume: true, harness });
  expect(result.output).toHaveLength(2);
  assertCompleted(result);
  expect(result.output.every((entry) => entry.approved)).toBe(true);
  expect(harness.count('fix/0/plan')).toBe(1);
  expect(harness.count('fix/0/implement')).toBe(2);
  expect(harness.count('fix/1/check')).toBe(1);
});

it('per-stage limits bound one stage, free failed permits and rerun only the failed calls', async () => {
  const files = ['a', 'b', 'c', 'd', 'e', 'f'];
  // Replies wait until `needed` calls of the stage run together, so the peaks do not need a timer.
  const stage = (needed: number) => {
    let release!: () => void;
    const full = new Promise<void>((resolve) => {
      release = resolve;
    });
    return { active: 0, peak: 0, needed, full, release };
  };
  const stages = { find: stage(files.length), verify: stage(2) };
  // The first two verify calls hold both permits and fail, so a permit that is kept stops the rest.
  let failures = 2;
  const harness = new Fake(async ({ call }) => {
    const current = stages[call.stepId.endsWith('/find') ? 'find' : 'verify'];
    current.active++;
    current.peak = Math.max(current.peak, current.active);
    if (current.active === current.needed) current.release();
    await current.full;
    current.active--;
    if (current === stages.verify && failures-- > 0) throw new Error('Verify failed');
    return call.stepId;
  });
  const setup = { ...options(), agentLimit: files.length, harness };
  await expect(runWorkflow(stageLimits, { ...setup, input: { files } })).rejects.toThrow(
    'Verify failed',
  );
  expect(harness.calls).toHaveLength(2 * files.length);
  expect(stages).toMatchObject({ find: { peak: files.length }, verify: { peak: 2 } });
  const result = await runWorkflow(stageLimits, { ...setup, resume: true });
  assertCompleted(result);
  expect(result.output).toEqual(files.map((_, index) => `file/${String(index)}/verify`));
  expect(harness.calls).toHaveLength(2 * files.length + 2);
});

it('bounded review/revise returns exhaustion as data and replays without new reviews', async () => {
  const harness = new Fake((request) =>
    request.harness === 'codex'
      ? JSON.stringify({ approved: false, feedback: 'Please clarify.' })
      : 'revised draft',
  );
  const result = await replayAfterTail(revise, { draft: 'initial', rounds: 2 }, harness);
  expect(result.output).toEqual({ approved: false, draft: 'revised draft' });
  expect(harness.calls.map((request) => request.call.stepId)).toEqual([
    'review/0',
    'revise/0',
    'review/1',
  ]);
});

const missing = (...tasks: string[]) =>
  JSON.stringify({
    issues: tasks.map((fix) => ({ where: 'the end', problem: 'No task does it.', fix })),
  });

tracked(
  'typed review/revise patches a structured draft in code until a review approves it',
  async ({ cwd, runs }) => {
    const harness = new Fake((request) => {
      if (request.call.stepId === 'plan/round/0/review') return missing('a rollback');
      if (request.call.stepId === 'plan/round/1/review') return missing();
      return JSON.stringify({ draft: ['write the rollback'] });
    });
    const result = await replayAfterTail(typedRevise, { draft: ['migrate'], rounds: 3 }, harness, {
      cwd,
      run: runs.run,
    });
    expect(result.output).toEqual({
      approved: true,
      draft: ['migrate', 'write the rollback'],
      status: 'complete',
    });
    expect(harness.calls.map((request) => request.call.stepId)).toEqual([
      'plan/round/0/review',
      'plan/round/0/revise',
      'plan/round/1/review',
    ]);
  },
);

tracked(
  'typed review/revise returns a failed revision as data and never retries it',
  async ({ cwd, runs }) => {
    const harness = new Fake((request) => {
      if (request.call.stepId.endsWith('/review')) return missing('a rollback');
      throw new Error('The writer is unavailable');
    });
    const result = await replayAfterTail(typedRevise, { draft: ['migrate'], rounds: 3 }, harness, {
      cwd,
      run: runs.run,
    });
    expect(result.output).toEqual({ approved: false, draft: ['migrate'], status: 'degraded' });
    expect(harness.count('plan/round/0/revise')).toBe(1);
  },
);

it('reusable helper gives repeated leaf IDs distinct stable file scopes', async () => {
  const harness = new Fake((request) => request.options.prompt);
  const result = await replayAfterTail(helper, { paths: ['src/a.ts', 'src/b.ts'] }, harness);
  expect(result.output).toEqual([
    'Read and review this file: src/a.ts',
    'Read and review this file: src/b.ts',
  ]);
  const ids = harness.calls.map((request) => request.call.stepId);
  expect(new Set(ids).size).toBe(2);
  expect(ids.every((id) => id.endsWith('/review/verdict'))).toBe(true);
});

it('reusable helper runs its read-only child under launch grants with no grant', async () => {
  const harness = new Fake((request) => request.options.prompt);
  const result = await runWorkflow(helper, {
    ...options(),
    harness,
    requireGrants: true,
    input: { paths: ['src/a.ts', 'src/b.ts'] },
  });
  assertCompleted(result);
  expect(result.output).toHaveLength(2);
  expect(harness.calls).toHaveLength(2);
  expect(harness.calls[0]?.options).toMatchObject({ tools: ['Read', 'Grep', 'Glob'] });
});

it('each roster recipe asks for grants only on the write entries it calls', () => {
  const required = (workflow: object) =>
    capabilityManifest(workflow, { requireGrants: true }).requiredGrants;
  expect(required(worktrees)).toEqual(['CodexEditor']);
  expect(required(ciGate)).toEqual(['Editor']);
  expect(required(ticketLoop)).toEqual(['Editor']);
  expect(required(extraction)).toEqual([]);
  expect(required(helper)).toEqual([]);
  expect(required(revise)).toEqual([]);
  expect(required(typedRevise)).toEqual([]);
});

it('bound agent applies one set of options to every call and places each item itself', async () => {
  const harness = new Fake(() => JSON.stringify({ summary: 'ok', severe: false }));
  const input = { repos: ['/srv/a', '/srv/b'] };
  const result = await replayAfterTail(bound, input, harness);
  expect(result.output).toEqual([
    { summary: 'ok', severe: false },
    { summary: 'ok', severe: false },
  ]);
  expect(harness.calls).toHaveLength(2);
  const ids = harness.calls.map((call) => call.call.stepId).sort();
  expect(ids[0]).toMatch(/^repos\/srv-a-[0-9a-f]{8}\/triage$/u);
  expect(ids[1]).toMatch(/^repos\/srv-b-[0-9a-f]{8}\/triage$/u);
  for (const call of harness.calls) {
    expect(call.options).toMatchObject({
      model: 'sonnet',
      effort: 'low',
      tools: ['Read', 'Grep', 'Glob'],
    });
  }
  expect(harness.calls.map((call) => call.cwd).sort()).toEqual(['/srv/a', '/srv/b']);
});

// measured: 0.7 s alone, 2.1 s in the full coverage run (dominated by real Git processes)
it('worktree recipe integrates pinned edits and replays without repeating writers', async () => {
  const repo = join(root, 'repo'),
    worktreeRoot = join(root, 'worktrees');
  await mkdir(repo);
  await execute('git', ['init', '--quiet'], { cwd: repo });
  const hooks = join(root, 'empty-hooks');
  await mkdir(hooks);
  await execute('git', ['config', '--local', 'core.hooksPath', hooks], { cwd: repo });
  await execute(
    'git',
    [
      '-c',
      'commit.gpgSign=false',
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      'commit',
      '--allow-empty',
      '-m',
      'base',
    ],
    { cwd: repo },
  );
  const harness = new Fake(async (request) => {
    await writeFile(
      join(request.cwd, `${request.options.prompt.endsWith('first') ? 'first' : 'second'}.txt`),
      request.options.prompt,
    );
    return request.cwd;
  });
  const workflow = tailFailure(worktrees);
  const setup = {
    ...options(),
    cwd: repo,
    grants: ['CodexEditor'],
    harness,
    processRunner: new NodeProcessRunner(),
    worktrees: { root: worktreeRoot },
  };
  await expect(
    runWorkflow(workflow, {
      ...setup,
      input: { items: ['first', 'second'] },
    }),
  ).rejects.toThrow('Injected tail failure');
  const result = await runWorkflow(workflow, { ...setup, resume: true });
  expect(harness.calls).toHaveLength(2);
  assertCompleted(result);
  expect(result.output.conflicts).toEqual([]);
  expect(
    (await execute('git', ['show', `${result.output.commit}:first.txt`], { cwd: repo })).stdout,
  ).toBe('Implement: first');
  expect(
    (await execute('git', ['show', `${result.output.commit}:second.txt`], { cwd: repo })).stdout,
  ).toBe('Implement: second');
  expect((await execute('git', ['status', '--porcelain'], { cwd: repo })).stdout).toBe('');
  expect(
    (await execute('git', ['worktree', 'list', '--porcelain'], { cwd: repo })).stdout.match(
      /^worktree /gmu,
    ),
  ).toHaveLength(1);
}, 10_000);

it('polling resumes after cancellation with its original deadline and times out as data', async () => {
  const file = join(root, 'checks.txt');
  await writeFile(file, 'pending');
  const controller = new AbortController();
  const harness = new Fake(() => {
    throw new Error('Polling must not call agents');
  });
  await expect(
    runWorkflow(polling, {
      ...options(),
      input: { file, ms: 1 },
      harness,
      signal: controller.signal,
      onEvent(event) {
        if (event.type === 'step.waiting' && event.stepId === 'wait') controller.abort();
      },
    }),
  ).rejects.toThrow();
  const interrupted = await readRun(options());
  expect(interrupted.status).toBe('cancelled');
  const result = await runWorkflow(polling, { ...options(), resume: true, harness });
  expect(result.output).toBe('timeout');
  expect(result.steps['started-at']).toEqual(interrupted.steps['started-at']);
  expect(result.steps['wait']?.attempts).toBe(1);
  expect(harness.calls).toHaveLength(0);
});

it('polling tolerates a status file that is briefly missing between checks', async () => {
  const file = join(root, 'checks.txt');
  await writeFile(file, 'pending');
  const harness = new Fake(() => {
    throw new Error('Polling must not call agents');
  });
  const running = runWorkflow(polling, { ...options(), input: { file, ms: 60_000 }, harness });
  /** Wait until the live run's saved wait progress satisfies `ready`. */
  const progress = async (
    ready: (
      wait: NonNullable<Awaited<ReturnType<typeof readRun>>['steps'][string]['wait']>,
    ) => boolean,
  ): Promise<void> => {
    for (;;) {
      const wait = (await readRun(options()).catch(() => undefined))?.steps['wait']?.wait;
      if (wait && ready(wait)) return;
      await delay(5);
    }
  };
  await progress((wait) => wait.checks >= 1);
  // The producer deletes the file before rewriting it; a check in between sees ENOENT.
  await rm(file);
  await progress((wait) => wait.lastError !== undefined);
  await writeFile(file, 'success');
  const result = await running;
  expect(result.output).toBe('success');
  const step = result.steps['wait'];
  expect(step?.error).toBeNull();
  expect(step?.wait).not.toHaveProperty('lastError');
  expect(step?.wait?.note).toEqual({ state: 'pending' });
  expect(harness.calls).toHaveLength(0);
});

it('salvage forks two completed calls without mutating the source checkpoint', async () => {
  const harness = new Fake((request) => {
    if (request.call.runId === 'pattern' && request.call.stepId === 'answer/2')
      throw new Error('Third call unavailable');
    return request.options.prompt;
  });
  await expect(
    runWorkflow(salvage, { ...options(), input: { topics: ['a', 'b', 'c'] }, harness }),
  ).rejects.toThrow('Third call unavailable');
  const file = join(root, 'state/pattern/run.json'),
    before = await readFile(file, 'utf8');
  const result = await runWorkflow(salvage, {
    ...options(),
    runId: 'forked',
    forkFrom: { runId: 'pattern' },
    harness,
  });
  expect(result.output).toEqual(['a', 'b', 'c']);
  expect(
    harness.calls
      .filter((request) => request.call.runId === 'forked')
      .map((request) => request.call.stepId),
  ).toEqual(['answer/2']);
  expect(await readFile(file, 'utf8')).toBe(before);
  await runWorkflow(salvage, { ...options(), runId: 'forked', resume: true, harness });
  expect(harness.calls).toHaveLength(4);
});

it('latch preserves the fallback decision without repaying a healed primary', async () => {
  let primaryFailed = false;
  const harness = new Fake((request) => {
    if (request.call.stepId === 'primary' && !primaryFailed) {
      primaryFailed = true;
      throw new Error('Primary failed');
    }
    return request.call.stepId === 'primary' ? 'would heal' : 'fallback answer';
  });
  const result = await replayAfterTail(latch, { topic: 't' }, harness);
  expect(result.output).toEqual({ source: 'fallback', answer: 'fallback answer' });
  expect(harness.count('primary')).toBe(1);
  expect(result.steps['primary']?.status).toBe('settled-failed');
});

it('latch retries a transient overload before choosing the fallback', async () => {
  const harness = new Fake((request) => {
    if (request.call.stepId === 'primary' && request.call.attempt === 1)
      throw new HarnessError({
        harness: 'claude',
        kind: 'overloaded',
        exit: { code: 1, signal: null },
        failure: null,
        reason: 'overloaded',
        stderr: '',
        stdout: '',
        usage: { inputTokens: null, outputTokens: null, costUsd: null },
      });
    return request.call.stepId === 'primary' ? 'primary answer' : 'fallback answer';
  });
  const result = await runWorkflow(latch, { ...options(), input: { topic: 't' }, harness });
  expect(result.output).toEqual({ source: 'primary', answer: 'primary answer' });
  expect(harness.count('primary')).toBe(2);
  expect(harness.count('fallback')).toBe(0);
});

it('work then extract retries only extraction after local schema rejection', async () => {
  const harness = new Fake((request) =>
    request.call.stepId === 'work'
      ? 'Expensive saved report'
      : JSON.stringify(
          request.call.attempt === 1
            ? { summary: 'bad', ready: 'not a boolean' }
            : { summary: 'ready', ready: true },
        ),
  );
  await expect(
    runWorkflow(extraction, {
      ...options(),
      input: { task: 'Read and summarize the project' },
      harness,
    }),
  ).rejects.toThrow();
  const result = await runWorkflow(extraction, { ...options(), resume: true, harness });
  expect(result.output).toEqual({ summary: 'ready', ready: true });
  expect(harness.count('work')).toBe(1);
  expect(harness.count('extract')).toBe(2);
});

it('rehearses and resumes actual fixture data with no native harness', async () => {
  const fixtures = parseHarnessFixtures(
    JSON.parse(
      await readFile(
        new URL('../examples/patterns/rehearse.fixtures.json', import.meta.url),
        'utf8',
      ),
    ),
  );
  const fixture = new FixtureHarness(fixtures);
  let calls = 0;
  const harness: Harness = {
    kind: fixture.kind,
    invoke(request, invocation) {
      calls++;
      return fixture.invoke(request, invocation);
    },
  };
  const workflow = tailFailure(rehearse);
  await expect(
    runWorkflow(workflow, { ...options(), input: { topic: 't' }, harness }),
  ).rejects.toThrow('Injected tail failure');
  const result = await runWorkflow(workflow, { ...options(), resume: true, harness });
  expect(result.output).toEqual({ approved: true });
  expect(calls).toBe(2);
});

it('rehearses the review team with harness-pinned fixtures and resumes every call', async () => {
  const fixtures = parseHarnessFixtures({
    version: 1,
    calls: [
      { step: 'review/0', harness: 'codex', output: { approved: false, feedback: 'Tighten it.' } },
      { step: 'revise/0', harness: 'claude', text: 'A tighter draft.' },
      { step: 'review/1', harness: 'codex', output: { approved: true, feedback: '' } },
    ],
  });
  const fixture = new FixtureHarness(fixtures);
  const ids: string[] = [];
  const harness: Harness = {
    kind: fixture.kind,
    invoke(request, invocation) {
      ids.push(request.call.stepId);
      return fixture.invoke(request, invocation);
    },
  };
  const workflow = tailFailure(revise);
  const input = { draft: 'A draft.', rounds: 3 };
  await expect(runWorkflow(workflow, { ...options(), input, harness })).rejects.toThrow(
    'Injected tail failure',
  );
  expect(ids).toEqual(['review/0', 'revise/0', 'review/1']);
  const result = await runWorkflow(workflow, { ...options(), resume: true, harness });
  expect(result.output).toEqual({ approved: true, draft: 'A tighter draft.' });
  expect(ids).toHaveLength(3);
  // A slot filled with the wrong agent has no matching rule: the critic would run on claude.
  const swapped = tailFailure({
    ...revise,
    run: (ctx, value) =>
      std.patterns.reviewRevise(ctx, {
        team: { actor: ctx.codex.bind({}), critic: ctx.claude.bind({ tools: [] }) },
        draft: value.draft,
        rounds: value.rounds,
      }),
  });
  await expect(
    runWorkflow(swapped, { ...options(), runId: 'swapped', input, harness }),
  ).rejects.toThrow('No fixture matches step review/0 (claude');
});

it('rehearses the tolerant panel from fixtures and freezes the failed vote on resume', async () => {
  const fixtures = parseHarnessFixtures({
    version: 1,
    calls: [
      {
        step: 'panel/0/answer',
        harness: 'claude',
        error: 'Panelist failed',
        kind: 'invalid-request',
      },
      { step: 'panel/*/answer', harness: 'claude', text: 'A saved vote.' },
    ],
  });
  const fixture = new FixtureHarness(fixtures);
  const ids: string[] = [];
  const harness: Harness = {
    kind: fixture.kind,
    invoke(request, invocation) {
      ids.push(request.call.stepId);
      return fixture.invoke(request, invocation);
    },
  };
  const workflow = tailFailure(tolerant);
  const input = { topic: 't', lenses: ['a', 'b', 'c'] };
  await expect(runWorkflow(workflow, { ...options(), input, harness })).rejects.toThrow(
    'Injected tail failure',
  );
  expect([...ids].sort()).toEqual(['panel/0/answer', 'panel/1/answer', 'panel/2/answer']);
  const result = await runWorkflow(workflow, { ...options(), resume: true, harness });
  expect(result.output).toEqual({ quorum: true, answers: ['A saved vote.', 'A saved vote.'] });
  expect(ids).toHaveLength(3);
});

it('std reviewRevise scopes its IDs under id and uses custom prompts', async () => {
  const workflow = defineWorkflow({
    name: 'scoped-review',
    version: '1',
    input: z.null(),
    output: z.array(z.boolean()),
    async run(ctx) {
      const team = { actor: ctx.claude.bind({}), critic: ctx.codex.bind({}) };
      const prompts = {
        review: (draft: string) => `Judge: ${draft}`,
        revise: (draft: string, feedback: string) => `Fix ${draft} (${feedback})`,
      };
      const first = await std.patterns.reviewRevise(ctx, {
        team,
        draft: 'one',
        rounds: 2,
        id: 'first',
        prompts,
      });
      const second = await std.patterns.reviewRevise(ctx, {
        team,
        draft: 'two',
        rounds: 1,
        id: 'second',
      });
      for (const result of [first, second])
        expect(std.patterns.ReviewReviseResult.parse(result)).toStrictEqual(result);
      return [first.approved, second.approved];
    },
  });
  const harness = new Fake((request) =>
    request.harness === 'codex'
      ? JSON.stringify({ approved: request.options.prompt === 'Judge: fixed', feedback: 'more' })
      : 'fixed',
  );
  const result = await runWorkflow(workflow, { ...options(), input: null, harness });
  expect(result.output).toEqual([true, false]);
  expect(harness.calls.map((request) => [request.call.stepId, request.options.prompt])).toEqual([
    ['first/review/0', 'Judge: one'],
    ['first/revise/0', 'Fix one (more)'],
    ['first/review/1', 'Judge: fixed'],
    ['second/review/0', 'Review this draft: two'],
  ]);
});

it('std tolerantPanel parses answers with a schema and counts failed items', async () => {
  const Vote = z.object({ score: z.number() });
  const workflow = defineWorkflow({
    name: 'scored-panel',
    version: '1',
    input: z.null(),
    output: z.object({ quorum: z.boolean(), scores: z.array(z.number()), failed: z.number() }),
    async run(ctx) {
      const panel = await std.patterns.tolerantPanel(ctx, {
        id: 'votes',
        team: { panelist: ctx.claude.bind({}) },
        items: ['a', 'b', 'c', 'd'],
        prompt: (item, index) => `${item}#${String(index)}`,
        concurrency: 4,
        schema: Vote,
      });
      expect(std.patterns.TolerantPanelResult(Vote).parse(panel)).toStrictEqual(panel);
      return {
        quorum: panel.quorum,
        scores: panel.answers.map((vote) => vote.score),
        failed: panel.failed,
      };
    },
  });
  const harness = new Fake((request) => {
    if (request.call.stepId === 'votes/1/answer' || request.call.stepId === 'votes/3/answer')
      throw new Error('No vote');
    return JSON.stringify({ score: request.options.prompt.length });
  });
  const result = await runWorkflow(workflow, { ...options(), input: null, harness });
  expect(result.output).toEqual({ quorum: false, scores: [3, 3], failed: 2 });
  expect(harness.calls.map((request) => request.options.prompt).sort()).toEqual([
    'a#0',
    'b#1',
    'c#2',
    'd#3',
  ]);
});

it('std reviewRevise and tolerantPanel check their teams before any effect', async () => {
  const workflow = defineWorkflow({
    name: 'unfilled-teams',
    version: '1',
    input: z.enum(['review', 'panel']),
    output: z.null(),
    async run(ctx, which) {
      if (which === 'review') {
        await std.patterns.reviewRevise(ctx, {
          team: { actor: ctx.claude.bind({}) } as unknown as std.patterns.ReviewTeam,
          draft: 'one',
          rounds: 2,
        });
      } else {
        await std.patterns.tolerantPanel(ctx, {
          id: 'votes',
          team: {} as std.patterns.PanelTeam,
          items: ['a', 'b'],
          prompt: (item) => item,
          concurrency: 2,
        });
      }
      return null;
    },
  });
  const harness = new Fake(() => 'unused');
  await expect(
    runWorkflow(workflow, { ...options(), runId: 'review', input: 'review', harness }),
  ).rejects.toThrow('Team slot critic is not filled.');
  await expect(
    runWorkflow(workflow, { ...options(), runId: 'panel', input: 'panel', harness }),
  ).rejects.toThrow('Team slot panelist is not filled.');
  expect(harness.calls).toHaveLength(0);
});

it('std tolerantPanel accepts a value typed as the exported options', async () => {
  const workflow = defineWorkflow({
    name: 'typed-options-panel',
    version: '1',
    input: z.null(),
    output: z.object({ quorum: z.boolean(), answers: z.array(z.string()) }),
    async run(ctx) {
      const options: std.patterns.TolerantPanelOptions<string> = {
        id: 'typed',
        team: { panelist: ctx.claude.bind({}) },
        items: ['a', 'b'],
        prompt: (item) => item,
        concurrency: 2,
      };
      const panel: std.patterns.TolerantPanelResult = await std.patterns.tolerantPanel(
        ctx,
        options,
      );
      expect(std.patterns.TolerantPanelResult().parse(panel)).toStrictEqual(panel);
      return { quorum: panel.quorum, answers: panel.answers };
    },
  });
  const harness = new Fake((request) => `re:${request.options.prompt}`);
  const result = await runWorkflow(workflow, { ...options(), input: null, harness });
  expect(result.output).toEqual({ quorum: true, answers: ['re:a', 're:b'] });
});

it('std tolerantPanel decides the quorum over the settled results, not the live items array', async () => {
  const items = ['a', 'b', 'c'];
  const workflow = defineWorkflow({
    name: 'mutated-items-panel',
    version: '1',
    input: z.null(),
    output: z.object({ quorum: z.boolean(), answers: z.number(), failed: z.number() }),
    async run(ctx) {
      const panel = await std.patterns.tolerantPanel(ctx, {
        id: 'mutated',
        team: { panelist: ctx.claude.bind({}) },
        items,
        prompt: (item) => {
          items.length = 0;
          return item;
        },
        concurrency: 3,
      });
      return { quorum: panel.quorum, answers: panel.answers.length, failed: panel.failed };
    },
  });
  const harness = new Fake(() => 'vote');
  const result = await runWorkflow(workflow, { ...options(), input: null, harness });
  expect(result.output).toEqual({ quorum: true, answers: 3, failed: 0 });
});

it('std tolerantPanel refuses to replay its settled votes after a version change', async () => {
  let version = '1';
  const workflow = tailFailure(
    defineWorkflow({
      name: 'versioned-panel',
      version: '1',
      input: z.null(),
      output: z.boolean(),
      async run(ctx) {
        const panel = await std.patterns.tolerantPanel(ctx, {
          id: 'versioned',
          team: { panelist: ctx.claude.bind({}) },
          items: ['a', 'b'],
          prompt: (item) => item,
          concurrency: 2,
          version,
        });
        return panel.quorum;
      },
    }),
  );
  const harness = new Fake(() => 'vote');
  await expect(runWorkflow(workflow, { ...options(), input: null, harness })).rejects.toThrow(
    'Injected tail failure',
  );
  expect(harness.calls).toHaveLength(2);
  version = '2';
  await expect(runWorkflow(workflow, { ...options(), resume: true, harness })).rejects.toThrow(
    /changed.*version/su,
  );
  expect(harness.calls).toHaveLength(2);
  version = '1';
  const result = await runWorkflow(workflow, { ...options(), resume: true, harness });
  expect(result.output).toBe(true);
  expect(harness.calls).toHaveLength(2);
});

it('polling observes readiness without creating one checkpointed step per poll', async () => {
  const file = join(root, 'checks.txt');
  await writeFile(file, 'pending');
  let started!: () => void;
  const ready = new Promise<void>((resolve) => {
    started = resolve;
  });
  const harness = new Fake(() => {
    throw new Error('Polling must not call agents');
  });
  const running = runWorkflow(polling, {
    ...options(),
    input: { file, ms: 10000 },
    harness,
    onEvent(event) {
      if (event.type === 'step.waiting' && event.stepId === 'wait') started();
    },
  });
  await ready;
  await delay(120);
  await writeFile(`${file}.next`, 'success');
  await rename(`${file}.next`, file);
  const result = await running;
  expect(result.output).toBe('success');
  expect(Object.keys(result.steps)).toEqual(['started-at', 'wait']);
  const resumed = await runWorkflow(polling, { ...options(), resume: true, harness });
  expect(resumed.steps).toEqual(result.steps);
});

it('bounded review/revise exits immediately when approved', async () => {
  const harness = new Fake(() => JSON.stringify({ approved: true, feedback: 'Ready' }));
  const result = await replayAfterTail(revise, { draft: 'initial', rounds: 5 }, harness);
  expect(result.output).toEqual({ approved: true, draft: 'initial' });
  expect(harness.calls).toHaveLength(1);
});

it('replays durable command verdicts and gh JSON snapshots after a tail failure', async () => {
  const verdict = (await import('../examples/patterns/command-verdict.workflow.js')).default;
  const github = (await import('../examples/patterns/github-snapshot.workflow.js')).default;
  // Recorded gh responses (test/fixtures/github), chosen by the read each argv performs.
  const recorded = (argv: readonly string[]): string => {
    const query = argv.find((arg) => arg.startsWith('query=')) ?? '';
    const file = !query
      ? 'code-scanning-alerts.json'
      : query.includes('viewer {')
        ? 'repo-info.json'
        : query.includes('reviewThreads(')
          ? 'review-threads.json'
          : query.includes('pullRequests(')
            ? 'pr-list.json'
            : query.includes('issue(number')
              ? 'issue-view-comments.json'
              : 'pr-view.json';
    return readFileSync(new URL(`./fixtures/github/${file}`, import.meta.url), 'utf8');
  };
  for (const [name, workflow, input, live] of [
    ['verdict', verdict, { argv: ['fake', 'test'] }, 1],
    ['github', github, { repo: 'enterprise.test/owner/repo', pr: 329 }, 6],
  ] as const) {
    const argvs: (readonly string[])[] = [];
    const wrapped = tailFailure(workflow as WorkflowDefinition<unknown, unknown>);
    const setup = {
      ...options(),
      runId: name,
      input,
      processRunner: {
        run: (request: ProcessRunRequest) => {
          const argv = request.command as readonly string[];
          argvs.push(argv);
          return Promise.resolve({
            code: request.schema ? 0 : 1,
            signal: null,
            stdout: request.schema ? recorded(argv) : '',
            stderr: '',
            truncated: false,
            durationMs: 1,
          });
        },
      },
    };
    await expect(runWorkflow(wrapped, setup)).rejects.toThrow('Injected tail failure');
    expect(argvs).toHaveLength(live);
    const resumed = await runWorkflow(wrapped, { ...setup, resume: true });
    expect(resumed.output).toEqual(
      name === 'verdict'
        ? { verdict: 'red', code: 1 }
        : {
            head: '9fd831de10de270b1f355f7f7e0c56e2c36ca864',
            ci: 'success',
            scanning: 'ok: 4 alerts',
            issue: 'Add a static durability lint (QC001-QC006) to workflow validate and execute',
            unresolved: 0,
            stacked: [329],
          },
    );
    // The resume replays every completed read: no gh runs again.
    expect(argvs).toHaveLength(live);
    if (name === 'github')
      for (const argv of argvs)
        expect(argv.slice(0, 4)).toEqual(['gh', 'api', '--hostname', 'enterprise.test']);
  }
});

it('settles a command-verdict timeout and replays it without running the command again', async () => {
  const verdict = (await import('../examples/patterns/command-verdict.workflow.js')).default;
  let calls = 0;
  const setup = {
    ...options(),
    runId: 'verdict-timeout',
    input: { argv: ['fake', 'test'] as [string, ...string[]] },
    processRunner: {
      run: () => {
        calls++;
        return Promise.reject(
          new ExecError('Command timed out.', 'timeout', {
            code: null,
            signal: 'SIGTERM',
            stdout: 'partial',
            stderr: '',
            truncated: false,
            durationMs: 1,
          }),
        );
      },
    },
  };
  const wrapped = tailFailure(verdict);
  await expect(runWorkflow(wrapped, setup)).rejects.toThrow('Injected tail failure');
  expect((await readRun(setup)).steps['prove']?.settledError).toMatchObject({
    kind: 'timeout',
    code: null,
    signal: 'SIGTERM',
    stdoutTail: 'partial',
  });
  const resumed = await runWorkflow(wrapped, { ...setup, resume: true });
  expect(resumed.output).toEqual({ verdict: 'red', code: null });
  expect(calls).toBe(1);
});

it('reports a command-verdict command that cannot start as not run, live and on replay', async () => {
  const verdict = (await import('../examples/patterns/command-verdict.workflow.js')).default;
  const { NodeProcessRunner } = await import('../src/index.js');
  const setup = {
    ...options(),
    runId: 'verdict-not-run',
    input: { argv: ['qc-test-missing-binary'] as [string, ...string[]] },
  };
  const wrapped = tailFailure(verdict);
  await expect(
    runWorkflow(wrapped, { ...setup, processRunner: new NodeProcessRunner() }),
  ).rejects.toThrow('Injected tail failure');
  const resumed = await runWorkflow(wrapped, { ...setup, resume: true });
  expect(resumed.output).toEqual({ verdict: 'not-run', code: null });
});

it('replays file publication and mutation-guard recipes without repeating mutations', async () => {
  const update = (await import('../examples/patterns/file-update.workflow.js')).default;
  const guard = (await import('../examples/patterns/guard-mutation.workflow.js')).default;
  const { NodeProcessRunner } = await import('../src/index.js');
  await execute('git', ['init', '-q'], { cwd: root });
  const file = join(root, 'file');
  await writeFile(file, 'baseline\r\n');
  const updateSetup = { ...options(), input: { file, prefix: 'new\r\n' } };
  const wrappedUpdate = tailFailure(update);
  await expect(runWorkflow(wrappedUpdate, updateSetup)).rejects.toThrow('Injected tail failure');
  await runWorkflow(wrappedUpdate, { ...updateSetup, resume: true });
  expect(await readFile(file, 'utf8')).toBe('new\r\nbaseline\r\n');
  const wrappedGuard = tailFailure(guard);
  const guardSetup = {
    ...options(),
    runId: 'guard',
    input: {
      file,
      argv: [
        process.execPath,
        '-e',
        "require('node:fs').writeFileSync('file','mutation');process.exitCode=1;",
      ],
    },
    processRunner: new NodeProcessRunner(),
  };
  await expect(runWorkflow(wrappedGuard, guardSetup)).rejects.toThrow('Injected tail failure');
  const resumed = await runWorkflow(wrappedGuard, { ...guardSetup, resume: true });
  expect(resumed.output).toBe(1);
  expect(await readFile(file, 'utf8')).toBe('new\r\nbaseline\r\n');
});

// ---------------------------------------------------------------------------------------------
// GitHub recipes over recorded gh responses (test/fixtures/github), answered in process by the
// step or wait ID each command runs under; nothing reaches github.com.

const recordedGh = (file: string): unknown =>
  JSON.parse(readFileSync(new URL(`./fixtures/github/${file}`, import.meta.url), 'utf8'));
const answered = (stdout: unknown): Promise<ExecResult> =>
  Promise.resolve({
    code: 0,
    signal: null,
    stdout: typeof stdout === 'string' ? stdout : JSON.stringify(stdout),
    stderr: '',
    truncated: false,
    durationMs: 1,
  });
/** A cancellable real-time sleep for a clock moved ahead of the wall clock. */
const realSleep: WorkflowClock['sleep'] = (ms, signal) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        reject(signal.reason instanceof Error ? signal.reason : new Error('Clock cancelled'));
      },
      { once: true },
    );
  });

interface RecordedPr {
  data: {
    repository: {
      pullRequest: {
        number: number;
        headRefOid: string;
        commits: {
          nodes: {
            commit: {
              statusCheckRollup: {
                contexts: { nodes: { name: string; status: string; conclusion: string | null }[] };
              };
            };
          }[];
        };
      };
    };
  };
}
/** The recorded pull request (#329) projected to what `pr.head` reads, at `sha`, with "Tests". */
function prHeadAt(sha: string, tests: 'pending' | 'failure' | 'success'): unknown {
  const pr = (recordedGh('pr-view.json') as RecordedPr).data.repository.pullRequest;
  const contexts = pr.commits.nodes[0]?.commit.statusCheckRollup.contexts.nodes ?? [];
  const nodes = [
    ...contexts,
    {
      __typename: 'CheckRun',
      name: 'Tests',
      status: tests === 'pending' ? 'IN_PROGRESS' : 'COMPLETED',
      conclusion: tests === 'pending' ? null : tests.toUpperCase(),
      detailsUrl: 'https://github.com/octo-org/quiet-choir/actions/runs/37078499704/job/1',
      checkSuite: { workflowRun: { databaseId: 37078499704 } },
    },
  ];
  const rollup = { state: 'PENDING', contexts: { pageInfo: { hasNextPage: false }, nodes } };
  return {
    data: {
      repository: {
        pullRequest: {
          number: pr.number,
          state: 'OPEN',
          headRefOid: sha,
          commits: { nodes: [{ commit: { oid: sha, statusCheckRollup: rollup } }] },
        },
      },
    },
  };
}

it('CI gate suspends on a pending check, fixes and pushes once under SHA-keyed IDs, and replays', async () => {
  const gate = (await import('../examples/patterns/ci-gate.workflow.js')).default;
  const first = (recordedGh('pr-view.json') as RecordedPr).data.repository.pullRequest.headRefOid;
  const second = '5b4b02c0e1f2a3b4c5d6e7f8091a2b3c4d5e6f70';
  const [ciFirst, ciSecond] = [stepId('ci', first), stepId('ci', second)];
  const log: string[] = [];
  const checks = new Map<string, number>();
  const processRunner = {
    run: (request: ProcessRunRequest, { stepId: id }: HarnessInvocation) => {
      log.push(id);
      if (id === 'head') return answered(recordedGh('pr-view.json'));
      if (id === stepId('push', first)) {
        const shell = (request.command as { shell?: string }).shell;
        expect(shell).toContain('git push');
        // Hook output must not reach stdout: only the final rev-parse line is the SHA.
        expect(shell).toMatch(/git push\) >&2 && git rev-parse HEAD$/u);
        return answered(`${second}\n`);
      }
      const n = (checks.get(id) ?? 0) + 1;
      checks.set(id, n);
      if (id === ciFirst) return answered(prHeadAt(first, n === 1 ? 'pending' : 'failure'));
      if (id === ciSecond) return answered(prHeadAt(second, 'success'));
      return Promise.reject(new Error(`Unexpected command ${JSON.stringify(request.command)}`));
    },
  };
  const harness = new Fake(() => 'Fixed the failing test.');
  const workflow = tailFailure(gate);
  const setup = {
    ...options(),
    runId: 'ci-gate',
    input: { repo: 'octo-org/quiet-choir', pr: 329, rounds: 2 },
    processRunner,
    harness,
    grants: ['write'],
  };
  // The first check sees "Tests" pending; the next check is 30 s away, so the run suspends.
  const suspended = await runWorkflow(workflow, setup);
  expect(suspended.status).toBe('suspended');
  expect(log).toEqual(['head', ciFirst]);
  expect(harness.calls).toHaveLength(0);
  // A resume with the clock past nextCheckAt: failure, one fix, one push, then success.
  const clock: WorkflowClock = { now: () => Date.now() + 60_000, sleep: realSleep };
  await expect(runWorkflow(workflow, { ...setup, resume: true, clock })).rejects.toThrow(
    'Injected tail failure',
  );
  expect(log).toEqual(['head', ciFirst, ciFirst, stepId('push', first), ciSecond]);
  expect(harness.calls).toHaveLength(1);
  expect(harness.calls[0]?.call.stepId).toBe(stepId('fix', first));
  expect(JSON.stringify(harness.calls[0]?.options)).toContain(`CI failed on ${first}: Tests.`);
  // The final resume replays the head read, both waits, the fix and the push.
  const result = await runWorkflow(workflow, { ...setup, resume: true });
  assertCompleted(result);
  expect(result.output).toEqual({ status: 'success', sha: second, fixes: 1 });
  expect(log).toHaveLength(5);
  expect(harness.calls).toHaveLength(1);
  expect(Object.keys(result.steps).sort()).toEqual(
    ['head', ciFirst, stepId('fix', first), stepId('push', first), ciSecond, 'probe/tail'].sort(),
  );
  expect(result.steps[ciFirst]?.wait?.checks).toBe(2);
  expect(result.steps[ciSecond]?.wait?.checks).toBe(1);
});

interface RecordedEpic {
  data: { repository: { issue: { subIssues: { nodes: { number: number; state: string }[] } } } };
}
/** A fake gh for the ticket loop: snapshots by ID, the issue with comments, and the close step. */
function ticketGh(closed: readonly number[] = []) {
  const log: string[] = [];
  const epic = (after: boolean) => {
    const raw = recordedGh('epic-snapshot.json') as RecordedEpic;
    for (const item of raw.data.repository.issue.subIssues.nodes)
      if (after && closed.includes(item.number)) item.state = 'CLOSED';
    return raw;
  };
  const processRunner = {
    run: (request: ProcessRunRequest, { stepId: id }: HarnessInvocation) => {
      const argv = request.command as readonly string[];
      const number = Number(argv.find((arg) => arg.startsWith('number='))?.slice(7));
      const patch = argv.includes('PATCH');
      log.push(id === 'close' ? `close ${patch ? 'PATCH' : 'state'}` : id);
      if (id === 'before' || id === 'after') return answered(epic(id === 'after'));
      if (id === 'issue') {
        const pages = recordedGh('issue-view-comments.json') as {
          data: { repository: { issue: Record<string, unknown> } };
        }[];
        for (const page of pages) Object.assign(page.data.repository.issue, { number });
        return answered(pages);
      }
      if (id === 'close' && patch) return answered({ number: 163 });
      if (id === 'close')
        return answered({
          data: { repository: { issue: { number, state: 'OPEN', stateReason: null } } },
        });
      return Promise.reject(new Error(`Unexpected command ${JSON.stringify(argv)}`));
    },
  };
  return { log, processRunner };
}

it('ticket loop resumes after an interruption without repeating its reads or the implement call', async () => {
  const loop = (await import('../examples/patterns/ticket-loop.workflow.js')).default;
  const { log, processRunner } = ticketGh([163]);
  const harness = new Fake(() => 'Implemented.');
  const controller = new AbortController();
  const setup = {
    ...options(),
    runId: 'ticket-163',
    input: { repo: 'octo-org/quiet-choir', epic: 99, ticket: 163 },
    processRunner,
    harness,
    grants: ['write'],
  };
  // Interrupt once the implement call completes, as a worker shutting down would.
  await expect(
    runWorkflow(loop, {
      ...setup,
      signal: controller.signal,
      onEvent(event) {
        if (event.type === 'step.completed' && event.stepId === 'implement')
          controller.abort(new RunInterruptedError('Worker shutting down.'));
      },
    }),
  ).rejects.toThrow();
  const interrupted = await readRun(setup);
  expect(interrupted.status).toBe('suspended');
  expect(log).toEqual(['before', 'issue']);
  expect(harness.calls).toHaveLength(1);
  expect(JSON.stringify(harness.calls[0]?.options)).toContain('Implement #163: ');
  // The Editor roster entry supplies the tools the old edit preset gave.
  expect(harness.calls[0]?.options).toMatchObject({
    tools: ['Read', 'Grep', 'Glob', 'Edit', 'Write'],
  });
  // The resume replays the snapshot, the issue read and the implement call.
  const result = await runWorkflow(loop, { ...setup, resume: true });
  assertCompleted(result);
  expect(result.output).toEqual({ status: 'closed', next: 164 });
  expect(log).toEqual(['before', 'issue', 'close state', 'close PATCH', 'after']);
  expect(harness.calls).toHaveLength(1);
  // A further resume makes no calls at all.
  const again = await runWorkflow(loop, { ...setup, resume: true });
  expect(again.output).toEqual(result.output);
  expect(log).toHaveLength(5);
  expect(harness.calls).toHaveLength(1);
});

it('ticket loop skips a ticket that is no longer the pick and returns the next one', async () => {
  const loop = (await import('../examples/patterns/ticket-loop.workflow.js')).default;
  const { log, processRunner } = ticketGh();
  const harness = new Fake(() => {
    throw new Error('A skipped ticket must not call an agent');
  });
  const result = await runWorkflow(loop, {
    ...options(),
    runId: 'ticket-164',
    input: { repo: 'octo-org/quiet-choir', epic: 99, ticket: 164 },
    processRunner,
    harness,
  });
  assertCompleted(result);
  expect(result.output).toEqual({ status: 'skipped', next: 163 });
  expect(log).toEqual(['before']);
  expect(harness.calls).toHaveLength(0);
});
