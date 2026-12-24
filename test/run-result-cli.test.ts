import { writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, vi } from 'vitest';

import WorkflowAnswer from '../src/commands/workflow/answer.js';
import WorkflowExecute from '../src/commands/workflow/execute.js';
import WorkflowInspect from '../src/commands/workflow/inspect.js';
import WorkflowResume from '../src/commands/workflow/resume.js';
import { defineWorkflow, resolveStateDir, z } from '../src/index.js';
import { workflowFailure } from '../src/workflow/loader/failure.js';
import type { RehearsalReport } from '../src/workflow/loader/rehearsal.js';
import { WorkflowExecutor } from '../src/workflow/loader/executor.js';
import type { RunRecord } from '../src/workflow/runtime/store.js';
import { it, type CliCapture, type RunnableCommand } from './setup/cli-capture.js';
import type { RunScope } from './setup/state-dir.js';

const projectRoot = dirname(dirname(fileURLToPath(import.meta.url)));

const runRecord = {
  formatVersion: 1,
  id: 'test-run',
  status: 'completed',
  workflow: { name: 'test', version: '1', fingerprint: null },
  cwd: projectRoot,
  input: {},
  output: { answer: 42 },
  error: null,
  steps: {},
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
} satisfies RunRecord;

const pending = [
  {
    stepId: 'gate',
    answerCommand: ['quiet-choir', 'workflow', 'answer', 'test-run', 'gate', '--json', '<value>'],
  },
];
const resumeCommand = ['quiet-choir', 'workflow', 'resume', 'test-run'];
const suspendedRun = { ...runRecord, status: 'suspended', output: null, pending, resumeCommand };
const failedRun = { ...runRecord, status: 'failed', output: null, error: 'boom' } as const;

type Outcome = 'success' | 'suspension' | 'failure';
const outcomes: readonly Outcome[] = ['success', 'suspension', 'failure'];

function mockOutcome(outcome: Outcome, extra: object = {}) {
  return vi.spyOn(WorkflowExecutor.prototype, 'execute').mockResolvedValue(
    outcome === 'failure'
      ? workflowFailure('workflow.failed', 'boom', { run: failedRun })
      : ({
          kind: 'workflow.run.result',
          ok: true,
          run: outcome === 'success' ? runRecord : suspendedRun,
          ...extra,
        } as never),
  );
}

interface Invocation {
  readonly name: string;
  readonly stateDir: string;
  readonly argv: (flags: string[]) => Promise<string[]>;
  readonly command: RunnableCommand;
}

async function invocations(stateDir: string): Promise<Invocation[]> {
  const file = join(stateDir, 'workflow.ts');
  await writeFile(file, 'export default {};\n');
  const state = ['--state-dir', stateDir];
  return [
    {
      name: 'execute',
      stateDir,
      command: WorkflowExecute,
      argv: (flags) =>
        Promise.resolve([file, '--run-id', 'test-run', ...state, '--json', ...flags]),
    },
    {
      name: 'resume',
      stateDir,
      command: WorkflowResume,
      argv: (flags) => Promise.resolve(['test-run', ...state, '--json', ...flags]),
    },
    {
      name: 'answer --resume',
      stateDir,
      command: WorkflowAnswer,
      argv: (flags) =>
        Promise.resolve([
          'test-run',
          'gate',
          '--json',
          '{"approved":true}',
          '--resume',
          ...state,
          ...flags,
        ]),
    },
  ];
}

describe.each(outcomes)('run commands, %s', (outcome) => {
  const exitCode = { success: 0, suspension: 75, failure: 1 }[outcome];
  const record = { success: runRecord, suspension: suspendedRun, failure: failedRun }[outcome];

  it.for(['execute', 'resume', 'answer --resume'])(
    '%s prints a typed compact document by default',
    async (name, { stateDir, cli }) => {
      const invocation = (await invocations(stateDir)).find((item) => item.name === name);
      if (!invocation) throw new Error(name);
      mockOutcome(outcome);
      const output = await cli.run(invocation.command, await invocation.argv([]));
      const document = JSON.parse(output.stdout) as Record<string, unknown>;
      expect(typeof document['kind']).toBe('string');
      expect(typeof document['ok']).toBe('boolean');
      expect(document['exitCode']).toBe(exitCode);
      expect(document).not.toHaveProperty('run');
      const summary = {
        runId: 'test-run',
        stateDir: resolveStateDir({ runId: 'test-run', stateDir: invocation.stateDir }),
        status: record.status,
        output: record.output,
      };
      if (outcome === 'success') {
        expect(document).toMatchObject({ kind: 'workflow.run.result', ok: true, ...summary });
        expect(document).not.toHaveProperty('summary');
      } else {
        expect(document['summary']).toMatchObject(summary);
      }
      if (outcome === 'suspension') {
        expect(document).toMatchObject({
          kind: 'workflow.run.suspended',
          ok: true,
          pending,
          resumeCommand,
        });
      }
      if (outcome === 'failure') {
        expect(document).toMatchObject({
          kind: 'workflow.error',
          ok: false,
          status: 'failed',
          error: { code: 'workflow.failed' },
          runId: 'test-run',
          stateDir: summary.stateDir,
          failedSteps: [],
        });
      }
    },
  );

  it.for(['execute', 'resume', 'answer --resume'])(
    '%s prints the whole record with --full',
    async (name, { stateDir, cli }) => {
      const invocation = (await invocations(stateDir)).find((item) => item.name === name);
      if (!invocation) throw new Error(name);
      mockOutcome(outcome);
      const output = await cli.run(invocation.command, await invocation.argv(['--full']));
      const document = JSON.parse(output.stdout) as Record<string, unknown>;
      const resolved = resolveStateDir({ runId: 'test-run', stateDir: invocation.stateDir });
      if (outcome === 'success') {
        // Exactly the record plus the state directory: no kind or ok is added.
        expect(document).toEqual({ ...record, stateDir: resolved });
        expect(document).not.toHaveProperty('kind');
        expect(document).not.toHaveProperty('ok');
      } else {
        expect(document['run']).toEqual(record);
        expect(document).not.toHaveProperty('summary');
        expect(document['kind']).toBe(
          outcome === 'failure' ? 'workflow.error' : 'workflow.run.suspended',
        );
        expect(document['exitCode']).toBe(exitCode);
      }
    },
  );
});

describe('run warnings', () => {
  it.for(['execute', 'resume', 'answer --resume'])(
    '%s prints the warnings of a completed run on stderr (#508)',
    async (name, { stateDir, cli }) => {
      const invocation = (await invocations(stateDir)).find((item) => item.name === name);
      if (!invocation) throw new Error(name);
      const warnings = ['Exec fixture rules 0 matched no command.', 'Another warning.'];
      mockOutcome('success', { run: { ...runRecord, warnings } });
      const output = await cli.run(invocation.command, await invocation.argv([]), {
        streams: true,
      });
      const lines = output.stderrWrites.join('').split('\n');
      expect(lines.filter((line) => line.startsWith('Warning: '))).toEqual(
        warnings.map((warning) => `Warning: ${warning}`),
      );
      expect(JSON.parse(output.stdout)).toMatchObject({ status: 'completed', warnings });
    },
  );
});

async function executeInvocation(stateDir: string): Promise<Invocation> {
  const found = (await invocations(stateDir)).find((item) => item.name === 'execute');
  if (!found) throw new Error('execute');
  return found;
}

describe('dry-run documents', () => {
  const rehearsal = {
    kind: 'workflow.rehearsal',
    warnings: [],
    calls: [],
    commands: [],
    decisions: [],
    merges: [],
    replays: [],
    nominalClaudeCeilingUsd: 0,
  } as unknown as RehearsalReport;

  it('keeps run in a rehearsal success', async ({ stateDir, cli }) => {
    const execute = await executeInvocation(stateDir);
    mockOutcome('success', { rehearsal });
    const output = await cli.run(execute.command, await execute.argv(['--dry-run']));
    expect(JSON.parse(output.stdout)).toMatchObject({
      kind: 'workflow.rehearsal',
      ok: true,
      run: { id: 'test-run', output: { answer: 42 } },
    });
  });

  it('keeps run in a rehearsal suspension', async ({ stateDir, cli }) => {
    const execute = await executeInvocation(stateDir);
    mockOutcome('suspension', { rehearsal });
    const output = await cli.run(execute.command, await execute.argv(['--dry-run']));
    const document = JSON.parse(output.stdout) as Record<string, unknown>;
    expect(document).toMatchObject({
      kind: 'workflow.run.suspended',
      stateDir: null,
      run: { id: 'test-run' },
      rehearsal: { kind: 'workflow.rehearsal' },
    });
    expect(document).not.toHaveProperty('summary');
  });

  it('counts decisions in the stderr summary when any ran', async ({ stateDir, cli }) => {
    const execute = await executeInvocation(stateDir);
    const decision = { stepId: 'ask', attempt: 1, provider: 'p', model: null, error: null };
    mockOutcome('success', {
      rehearsal: {
        ...rehearsal,
        decisions: [
          { ...decision, outputSource: 'fixture' },
          { ...decision, attempt: 2, outputSource: 'synthesized' },
        ],
      } as RehearsalReport,
    });
    const { stderrWrites } = await cli.run(execute.command, await execute.argv(['--dry-run']), {
      streams: true,
    });
    expect(stderrWrites.join('')).toMatch(
      /Rehearsal: 0 calls;.*; 2 decisions \(1 synthesized\)\./u,
    );
  });

  it('keeps run in a failure that carries a rehearsal', async ({ stateDir, cli }) => {
    const execute = await executeInvocation(stateDir);
    vi.spyOn(WorkflowExecutor.prototype, 'execute').mockResolvedValue(
      workflowFailure('workflow.failed', 'boom', { run: failedRun, rehearsal }),
    );
    const output = await cli.run(execute.command, await execute.argv(['--dry-run']));
    const document = JSON.parse(output.stdout) as Record<string, unknown>;
    expect(document).toMatchObject({
      run: { id: 'test-run' },
      rehearsal: { kind: 'workflow.rehearsal' },
    });
    expect(document).not.toHaveProperty('summary');
  });
});

describe('other commands', () => {
  it('keep the whole run in their failure documents', async ({ stateDir, cli }) => {
    vi.spyOn(WorkflowExecutor.prototype, 'execute').mockResolvedValue(
      workflowFailure('run.not_found', 'Run does not exist.', {
        run: failedRun,
        runId: 'test-run',
        stateDir,
      }),
    );
    const output = await cli.run(WorkflowInspect, ['test-run', '--state-dir', stateDir, '--json']);
    const document = JSON.parse(output.stdout) as Record<string, unknown>;
    expect(document['run']).toEqual(failedRun);
    expect(document).not.toHaveProperty('summary');
  });
});

describe('answer.invalid on a run with many steps', () => {
  async function savedRun(stateDir: string, runs: RunScope) {
    const definition = defineWorkflow({
      name: 'many',
      version: '1',
      input: z.null(),
      output: z.number(),
      async run(ctx) {
        for (let index = 0; index < 60; index++)
          await ctx.step(`step-${String(index)}`, {
            input: index,
            schema: z.string(),
            run: () => 'x'.repeat(500),
          });
        return 60;
      },
    });
    return runs.run(definition, { stateDir, runId: 'many', input: null, harness: {} as never });
  }

  async function invalid(stateDir: string, runs: RunScope, cli: CliCapture, flags: string[]) {
    const saved = await savedRun(stateDir, runs);
    const output = await cli.run(WorkflowAnswer, [
      'many',
      'gate',
      '--json',
      '{not json',
      '--state-dir',
      stateDir,
      ...flags,
    ]);
    return { saved, output, document: JSON.parse(output.stdout) as Record<string, unknown> };
  }

  it('is a small document with a summary and no run', async ({ stateDir, runs, cli }) => {
    const { saved, output, document } = await invalid(stateDir, runs, cli, []);
    expect(Buffer.byteLength(JSON.stringify(saved))).toBeGreaterThan(20_000);
    expect(Buffer.byteLength(output.stdout)).toBeLessThan(4096);
    expect(document).toMatchObject({
      kind: 'workflow.error',
      exitCode: 2,
      error: { code: 'answer.invalid' },
      summary: { runId: 'many', status: 'completed', counts: { total: 60, completed: 60 } },
    });
    expect(document).not.toHaveProperty('run');
  });

  it('restores the run with --full', async ({ stateDir, runs, cli }) => {
    const { document } = await invalid(stateDir, runs, cli, ['--full']);
    expect(document).toMatchObject({ error: { code: 'answer.invalid' }, run: { id: 'many' } });
    expect(document).not.toHaveProperty('summary');
  });
});
