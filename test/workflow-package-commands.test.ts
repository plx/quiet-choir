// The workflow commands over a `*.quiet-choir` directory (ADR 0065 sections 1-2, #584). These cases
// are apart from workflow-package-cli.test.ts because a file runs on one Vitest worker: in one file
// the two took longer than a balanced coverage shard (#483).
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect } from 'vitest';

import WorkflowCheckResume from '../src/commands/workflow/check-resume.js';
import WorkflowExecute from '../src/commands/workflow/execute.js';
import WorkflowInspect from '../src/commands/workflow/inspect.js';
import WorkflowList from '../src/commands/workflow/list.js';
import WorkflowResume from '../src/commands/workflow/resume.js';
import WorkflowTypecheck from '../src/commands/workflow/typecheck.js';
import WorkflowValidate from '../src/commands/workflow/validate.js';
import { readRun } from '../src/index.js';
import { it } from './setup/cli-capture.js';
import {
  commandWords,
  engine,
  failure,
  json,
  project,
  removeProjects,
} from './workflow-package-project.js';

afterEach(removeProjects);

// measured: 15.5 s alone for the slowest CLI case, which runs seven commands that each compile the
// engine from scratch (the CLI passes no program cache), 2.2-13.4 s for the others; about 2.5x that
// under coverage. On the Node 24 coverage CI shards, six runs (Oct 2026, #715), the slowest case
// took 72.9-101.2 s, so the budget is twice that.
describe('packages through the CLI', { timeout: 210_000 }, () => {
  it('executes the entry and --workflow other, then inspects and lists them', async ({
    cli,
    stateDir,
  }) => {
    const fixture = await project();
    await writeFile(fixture.marker, '');
    const harness = ['--harness', `fixture:${fixture.fixtures}`, '--state-dir', stateDir];
    const input = JSON.stringify({ log: fixture.log, marker: fixture.marker });
    const entry = await cli.run(WorkflowExecute, [
      fixture.dir,
      ...harness,
      '--run-id',
      'cli-entry',
      '--input',
      input,
      '--json',
    ]);
    expect(entry.error, entry.stderr).toBeUndefined();
    expect(json(entry.stdout)).toMatchObject({ ok: true, status: 'completed', output: 'main:one' });
    const other = await cli.run(WorkflowExecute, [
      `${fixture.dir}/`,
      '--workflow',
      'other',
      ...harness,
      '--run-id',
      'cli-other',
      '--json',
    ]);
    expect(other.error, other.stderr).toBeUndefined();
    expect(json(other.stdout)).toMatchObject({ ok: true, output: 'other:reviewed' });
    const pkg = { root: fixture.dir, name: 'demo', version: '1' };
    const summary = await cli.run(WorkflowInspect, [
      'cli-other',
      '--state-dir',
      stateDir,
      '--summary',
      '--json',
    ]);
    expect(json(summary.stdout)).toMatchObject({ package: pkg, workflow: { name: 'other' } });
    const human = await cli.run(WorkflowInspect, ['cli-other', '--state-dir', stateDir]);
    expect(human.stdout).toContain('Run cli-other: completed  demo/other@1');
    expect(human.stdout).toContain(`Package: demo@1 at ${fixture.dir}`);
    const rows = await cli.run(WorkflowList, ['--state-dir', stateDir]);
    expect(rows.stdout).toMatch(/cli-other {2}demo\/other@1 {2}/u);
    expect(rows.stdout).toMatch(/cli-entry {2}demo\/main@1 {2}/u);
    const listed = json((await cli.run(WorkflowList, ['--state-dir', stateDir, '--json'])).stdout);
    expect(listed['runs']).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: 'cli-other', package: pkg })]),
    );
  });

  it('runs an ESM package whose manifest imports a .cts workflow', async ({ cli, stateDir }) => {
    const fixture = await project({ otherCts: true });
    const ran = await cli.run(WorkflowExecute, [
      fixture.dir,
      '--workflow',
      'other',
      '--harness',
      `fixture:${fixture.fixtures}`,
      '--state-dir',
      stateDir,
      '--run-id',
      'cli-cts',
      '--json',
    ]);
    expect(ran.error, ran.stderr).toBeUndefined();
    expect(json(ran.stdout)).toMatchObject({ status: 'completed', output: 'other:reviewed' });
    expect((await readRun({ stateDir, runId: 'cli-cts' })).launch?.entrypoint).toBe(
      join(fixture.dir, 'workflows', 'other.cts'),
    );
  });

  it('validates, rehearses and checks resume in both forms', async ({ cli, stateDir }) => {
    const fixture = await project();
    const validated = await cli.run(WorkflowValidate, [fixture.dir, '--json']);
    expect(validated.error, validated.stderr).toBeUndefined();
    expect(json(validated.stdout)).toMatchObject({
      entrypoint: join(fixture.dir, 'workflows', 'main.ts'),
      package: { root: fixture.dir, name: 'demo', version: '1' },
      workflow: { name: 'main' },
    });
    const human = await cli.run(WorkflowValidate, [fixture.dir, '--workflow', 'other']);
    expect(human.stdout).toContain(
      `Validated demo/other@1 (package demo@1, ${join(fixture.dir, 'workflows', 'other.ts')}).`,
    );
    const rehearsal = await cli.run(WorkflowExecute, [
      fixture.dir,
      '--workflow',
      'other',
      '--dry-run',
      '--state-dir',
      stateDir,
      '--json',
    ]);
    expect(rehearsal.error, rehearsal.stderr).toBeUndefined();
    expect(json(rehearsal.stdout)).toMatchObject({
      ok: true,
      run: { workflow: { name: 'other' } },
    });
    const ran = await cli.run(WorkflowExecute, [
      fixture.dir,
      '--workflow',
      'other',
      '--harness',
      `fixture:${fixture.fixtures}`,
      '--state-dir',
      stateDir,
      '--run-id',
      'cli-check',
      '--json',
    ]);
    expect(ran.error, ran.stderr).toBeUndefined();
    for (const argv of [[], ['--workflow', 'other']]) {
      const checked = await cli.run(WorkflowCheckResume, [
        fixture.dir,
        ...argv,
        '--run-id',
        'cli-check',
        '--state-dir',
        stateDir,
        '--json',
      ]);
      expect(checked.error, checked.stderr).toBeUndefined();
      expect(json(checked.stdout)).toMatchObject({ ok: true, check: { compatible: true } });
    }
    const typechecked = await cli.run(WorkflowTypecheck, [fixture.dir, '--json']);
    expect(json(typechecked.stdout)).toMatchObject({
      ok: true,
      entrypoint: join(fixture.dir, 'package.ts'),
    });
  });

  it('resumes by ID and with --resume, and refuses mismatched launch modes', async ({
    cli,
    stateDir,
  }) => {
    const fixture = await project();
    const input = JSON.stringify({ log: fixture.log, marker: fixture.marker });
    const common = ['--state-dir', stateDir, '--json'];
    for (const runId of ['cli-a', 'cli-b', 'cli-c']) {
      const failed = await cli.run(WorkflowExecute, [
        fixture.dir,
        '--run-id',
        runId,
        '--input',
        input,
        ...common,
      ]);
      expect(failed.error).toMatchObject({ oclif: { exit: 1 } });
    }
    await writeFile(fixture.marker, '');
    // A plain module FILE on a package run is refused, with resume and fork entries.
    const module = await cli.run(WorkflowExecute, [
      join(fixture.dir, 'workflows', 'main.ts'),
      '--resume',
      '--run-id',
      'cli-a',
      ...common,
    ]);
    const refusal = failure(module.stdout);
    expect(refusal).toMatchObject({
      code: 'run.incompatible',
      details: {
        storedEntrypoint: join(fixture.dir, 'workflows', 'main.ts'),
        requestedEntrypoint: join(fixture.dir, 'workflows', 'main.ts'),
      },
    });
    const next = refusal['next'] as { argv: string[] }[];
    expect(next.map((entry) => commandWords(entry.argv))).toEqual([
      ['resume', 'cli-a'],
      ['execute', join(fixture.dir, 'workflows', 'main.ts')],
    ]);
    const byId = await cli.run(WorkflowResume, ['cli-a', ...common]);
    expect(byId.error, byId.stderr).toBeUndefined();
    expect(json(byId.stdout)).toMatchObject({ status: 'completed', output: 'main:one' });
    const flag = await cli.run(WorkflowExecute, ['--resume', '--run-id', 'cli-b', ...common]);
    expect(flag.error, flag.stderr).toBeUndefined();
    expect(json(flag.stdout)).toMatchObject({ status: 'completed' });
    // The package path without --workflow resumes the run's own workflow.
    const withPath = await cli.run(WorkflowExecute, [
      fixture.dir,
      '--resume',
      '--run-id',
      'cli-c',
      ...common,
    ]);
    expect(withPath.error, withPath.stderr).toBeUndefined();
    expect(json(withPath.stdout)).toMatchObject({ status: 'completed' });
    expect(await readFile(fixture.log, 'utf8')).toBe('first\nfirst\nfirst\n');
    // --workflow without FILE is a usage error.
    const flagOnly = await cli.run(WorkflowExecute, [
      '--resume',
      '--run-id',
      'cli-b',
      '--workflow',
      'main',
      ...common,
    ]);
    expect(failure(flagOnly.stdout)).toMatchObject({ code: 'usage.flag' });
  });

  it('refuses a package resume of a single-module run', async ({ cli, stateDir }) => {
    const fixture = await project();
    const single = join(fixture.root, 'single.workflow.ts');
    await writeFile(
      single,
      `import { defineWorkflow, z } from ${engine};
export default defineWorkflow({ name: 'main', version: '1', input: z.object({}), output: z.null(), async run(ctx) { await ctx.step('fail', { input: null, schema: z.null(), run: () => { throw new Error('stop'); } }); return null; } });
`,
    );
    const failed = await cli.run(WorkflowExecute, [
      single,
      '--run-id',
      'single',
      '--state-dir',
      stateDir,
      '--json',
    ]);
    expect(failed.error).toMatchObject({ oclif: { exit: 1 } });
    const refused = await cli.run(WorkflowExecute, [
      fixture.dir,
      '--resume',
      '--run-id',
      'single',
      '--state-dir',
      stateDir,
      '--json',
    ]);
    const document = failure(refused.stdout);
    expect(document).toMatchObject({
      code: 'run.incompatible',
      details: {
        storedEntrypoint: single,
        requestedEntrypoint: fixture.dir,
        requestedPackage: fixture.dir,
        requestedWorkflow: 'main',
      },
    });
    const next = document['next'] as { argv: string[] }[];
    expect(next.map((entry) => commandWords(entry.argv))).toEqual([
      ['resume', 'single'],
      ['execute', fixture.dir, '--workflow', 'main'],
    ]);
  });

  it('refuses bad package paths and --workflow with a module FILE', async ({ cli, stateDir }) => {
    const fixture = await project();
    const mjs = join(fixture.root, 'js.quiet-choir');
    await mkdir(mjs);
    await writeFile(join(mjs, 'package.mjs'), 'export default {};\n');
    const refusedMjs = await cli.run(WorkflowExecute, [mjs, '--state-dir', stateDir, '--json']);
    expect(refusedMjs.error).toMatchObject({ oclif: { exit: 2 } });
    const mjsDocument = failure(refusedMjs.stdout);
    expect(mjsDocument).toMatchObject({
      code: 'usage.entrypoint',
      details: { reason: 'JAVASCRIPT_PACKAGE_MANIFEST' },
    });
    expect(mjsDocument['message']).toContain('package.ts');
    const empty = join(fixture.root, 'empty.quiet-choir');
    await mkdir(empty);
    const missing = await cli.run(WorkflowValidate, [empty, '--json']);
    expect(failure(missing.stdout)).toMatchObject({ code: 'usage.file_not_found' });
    const absent = await cli.run(WorkflowExecute, [
      'absent.quiet-choir',
      '--state-dir',
      stateDir,
      '--json',
    ]);
    expect(failure(absent.stdout)).toMatchObject({ code: 'usage.file_not_found' });
    const module = await cli.run(WorkflowValidate, [
      join(fixture.dir, 'workflows', 'main.ts'),
      '--workflow',
      'main',
      '--json',
    ]);
    expect(module.error).toMatchObject({ oclif: { exit: 2 } });
    expect(failure(module.stdout)).toMatchObject({ code: 'usage.flag' });
    const unknown = await cli.run(WorkflowValidate, [fixture.dir, '--workflow', 'nope', '--json']);
    expect(unknown.error).toMatchObject({ oclif: { exit: 2 } });
    expect(failure(unknown.stdout)).toMatchObject({
      code: 'usage.entrypoint',
      details: { reason: 'package_workflow_unknown', workflows: ['main', 'other'] },
    });
    const manifest = await cli.run(WorkflowValidate, [join(fixture.dir, 'package.ts'), '--json']);
    expect(failure(manifest.stdout)).toMatchObject({ code: 'load.definition' });
    expect(failure(manifest.stdout)['message']).toContain(
      'is a package manifest; pass its .quiet-choir directory',
    );
  });
});
