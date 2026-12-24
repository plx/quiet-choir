import {
  appendFile,
  mkdir,
  readdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ThresholdLogger } from '../src/application/execution.js';
import { WorkflowExecutor } from '../src/workflow/loader/executor.js';
import { TypecheckProgramCache } from '../src/workflow/typecheck/program-cache.js';
import { analyzeTypecheckEntrypoint } from '../src/workflow/typecheck/plan.js';
import { FileRunStore, readRun, writeAnswer, type RunStore } from '../src/index.js';
import { lockRun, writeRun } from '../src/workflow/runtime/store.js';
import { workflowErrorDocument, workflowExitCodes } from '../src/cli/workflow-errors.js';
import { harnessConfigDigest } from '../src/workflow/loader/harness-selection.js';

const repository = dirname(dirname(fileURLToPath(import.meta.url)));
let root: string;
let stateDir: string;
let file: string;
// One program cache for the suite: the first compile checks the whole engine, later ones reuse it.
const typecheckCache = new TypecheckProgramCache();
const executor = () =>
  new WorkflowExecutor({ logger: new ThresholdLogger('silent', () => undefined), typecheckCache });
function plan(entrypoint = file) {
  const analysis = analyzeTypecheckEntrypoint(entrypoint, root);
  if (!analysis.ok) throw new Error('invalid fixture');
  return analysis.plan;
}
function source(
  callback = '() => { /* original */ return "one"; }',
  version = '1',
  tail = 'return value;',
) {
  return `import { defineWorkflow, z } from ${JSON.stringify(join(repository, 'src/index.js'))};
export default defineWorkflow({ name: 'loader-replay', version: '1', input: z.null(), output: z.string(), async run(ctx) {
const value = await ctx.step('effect', { input: null, schema: z.string(), version: ${JSON.stringify(version)}, run: ${callback} });
${tail}
}});`;
}
async function execute(runId: string, extra: object = {}) {
  return executor().execute({
    kind: 'workflow.execute',
    typecheck: plan(),
    runId,
    stateDir,
    cwd: root,
    input: null,
    resume: false,
    ...extra,
  });
}
async function validate(entrypoint = file) {
  const result = await executor().execute({
    kind: 'workflow.validate',
    typecheck: plan(entrypoint),
  });
  if (result.kind !== 'workflow.validate.result') throw new Error(JSON.stringify(result));
  return result;
}
/** Every checkpoint file of a run, by name, so a refusal can prove it wrote nothing. */
async function runFiles(runId: string): Promise<Record<string, string>> {
  const directory = join(stateDir, runId);
  const names = (await readdir(directory, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .sort();
  return Object.fromEntries(
    await Promise.all(
      names.map(async (name): Promise<[string, string]> => [
        name.slice(directory.length + 1),
        await readFile(name, 'utf8'),
      ]),
    ),
  );
}
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'choir-loader-replay-'));
  stateDir = join(root, 'state');
  file = join(root, 'workflow.ts');
  await writeFile(join(root, 'package.json'), '{"type":"module"}');
  await symlink(join(repository, 'node_modules'), join(root, 'node_modules'));
  await writeFile(file, source());
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

// Each case type-checks fixtures that import the whole engine source up to four times. The suite's
// shared program cache makes only the first compile a full engine check; that compile, tsImport and
// the run itself dominate. measured: the heaviest case (symlink spellings) takes 2.8 s alone,
// 7.5-8.8 s in local full coverage runs (28.2-34.0 s for the slowest case before the cache), and
// 15.0 s on the Node 22.13 and 24.4 s on the Node 24 CI legs; before the cache it took 30.0 s on Node
// 22.13 and 60.6 s on Node 24. This is a correctness suite, not a benchmark.
// Node 24 coverage CI shards, six runs (Oct 2026, #715): 14.4-27.9 s for the symlink case.
describe('source-aware loader recovery', { timeout: 60_000 }, () => {
  it('normalizes symlink spellings, excludes engine sources, and validates the exact stored fingerprint', async () => {
    const alias = join(root, 'alias');
    await symlink(root, alias);
    const original = await validate();
    const viaAlias = await validate(join(alias, 'workflow.ts'));
    expect(viaAlias.workflow.fingerprint).toBe(original.workflow.fingerprint);
    expect(Object.keys(original.workflow.identity?.files ?? {})).toEqual(['workflow.ts']);
    expect(original.workflow.identity?.engine).toEqual({ version: '0.0.0', formatVersion: 6 });
    const result = await execute('source');
    expect(result).toMatchObject({
      ok: true,
      run: { workflow: { fingerprint: original.workflow.fingerprint }, cwd: await realpath(root) },
    });
    const resumed = await executor().execute({
      kind: 'workflow.execute',
      typecheck: plan(join(alias, 'workflow.ts')),
      runId: 'source',
      stateDir,
      cwd: alias,
      resume: true,
    });
    expect(resumed).toMatchObject({ ok: true });
  });

  it('normalizes relative file names under a selected tsconfig and reports file/schema drift', async () => {
    await writeFile(join(root, 'helper.ts'), 'export const value = "one";');
    await writeFile(
      file,
      `import { value as helper } from './helper.js';\n${source('() => helper')}`,
    );
    await writeFile(
      join(root, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          module: 'NodeNext',
          target: 'ES2023',
          strict: true,
          skipLibCheck: true,
          types: ['node'],
        },
      }),
    );
    const initial = await validate();
    expect(Object.keys(initial.workflow.identity?.files ?? {}).sort()).toEqual([
      'helper.ts',
      'tsconfig.json',
      'workflow.ts',
    ]);
    await execute('source');
    const bytes = await readFile(join(stateDir, 'source', 'run.json'), 'utf8');
    const release = await lockRun(stateDir, 'source');
    try {
      await appendFile(join(root, 'helper.ts'), '\n// changed helper\n');
      const report = await executor().execute({
        kind: 'workflow.check-resume',
        typecheck: plan(),
        runId: 'source',
        stateDir,
        cwd: root,
      });
      expect(report).toMatchObject({
        kind: 'workflow.error',
        code: 'run.incompatible',
        details: { compatible: false, files: ['helper.ts'], canAcceptCodeChange: true },
        run: JSON.parse(bytes) as unknown,
      });
      expect(await readFile(join(stateDir, 'source', 'run.json'), 'utf8')).toBe(bytes);
    } finally {
      await release();
    }
  });

  it('hashes transpiled callback logic but ignores comment/formatting edits, and honors explicit versions', async () => {
    await execute('source');
    const before = await readFile(join(stateDir, 'source', 'run.json'), 'utf8');
    await writeFile(file, source('()=>{return "one";}'));
    const commentFork = await execute('comments', { forkFrom: { runId: 'source' } });
    expect(commentFork).toMatchObject({
      ok: true,
      run: { steps: { effect: { reusedFrom: { runId: 'source' } } } },
    });
    await writeFile(file, source('() => { return "two"; }'));
    const logicFork = await execute('logic', { forkFrom: { runId: 'source' } });
    expect(logicFork).toMatchObject({ ok: true, run: { output: 'two' } });
    expect(
      (await readRun({ stateDir, runId: 'logic' })).steps['effect']?.reusedFrom,
    ).toBeUndefined();
    await writeFile(file, source('()=>{return "one";}', '2'));
    await execute('version', { forkFrom: { runId: 'source' } });
    expect(
      (await readRun({ stateDir, runId: 'version' })).steps['effect']?.reusedFrom,
    ).toBeUndefined();
    expect(await readFile(join(stateDir, 'source', 'run.json'), 'utf8')).toBe(before);
  });

  it('repairs an unfinished callback without a live preflight call, and refuses an edited completed callback without changes', async () => {
    const counter = join(root, 'counter');
    const prefix = "import { appendFileSync } from 'node:fs';\n";
    const counted = (body: string) =>
      `() => { appendFileSync(new URL('./counter', import.meta.url), 'run\\n'); ${body} }`;
    await writeFile(file, prefix + source(counted('throw new Error("bug");')));
    expect(await execute('source')).toMatchObject({ ok: false });
    expect(await readFile(counter, 'utf8')).toBe('run\n');
    await writeFile(file, prefix + source(counted('return "fixed";')));
    expect(await execute('source', { resume: true })).toMatchObject({
      ok: false,
      message: expect.stringContaining('workflow.ts') as unknown,
    });
    expect(await execute('source', { resume: true, acceptCodeChange: true })).toMatchObject({
      ok: true,
      run: { output: 'fixed' },
    });
    // The preflight stubs the unfinished callback; only the real resume runs it.
    expect(await readFile(counter, 'utf8')).toBe('run\nrun\n');
    const fixed = await readRun({ stateDir, runId: 'source' });
    expect(fixed.codeChanges?.[0]?.files).toEqual(['workflow.ts']);
    expect(fixed.steps['effect']?.redefinitions).toHaveLength(1);

    await writeFile(file, prefix + source(counted('return "other";')));
    const plain = await execute('source', { resume: true });
    expect(plain).toMatchObject({ ok: false, code: 'run.incompatible' });
    const plainMessage = plain.ok ? '' : plain.message;
    expect(plainMessage.indexOf('--fork-from source')).toBeGreaterThanOrEqual(0);
    expect(plainMessage.indexOf('--fork-from source')).toBeLessThan(
      plainMessage.indexOf('--accept-code-change'),
    );
    expect(plainMessage).toContain('--dry-run --resume --accept-code-change');
    const bytes = await runFiles('source');
    const refused = await execute('source', { resume: true, acceptCodeChange: true });
    expect(refused).toMatchObject({
      ok: false,
      code: 'run.incompatible',
      message: expect.stringContaining('callback changed on a completed step') as unknown,
      details: { divergent: [{ stepId: 'effect', components: ['callback'] }] },
    });
    if (refused.ok) throw new Error('expected a refusal');
    expect(workflowExitCodes[refused.code]).toBe(3);
    expect(refused.message).not.toContain('re-finalize');
    expect(refused.next).toEqual([
      {
        why: 'Step effect: callback changed on a completed step. Fork a new run that reruns it and reuses the other matching steps.',
        argv: (refused.details as { next: string[][] }).next[0],
      },
    ]);
    expect(await runFiles('source')).toEqual(bytes);
    const kept = await readRun({ stateDir, runId: 'source' });
    expect(kept).toMatchObject({ status: 'completed', output: 'fixed' });
    expect(kept.workflow.fingerprint).toBe(fixed.workflow.fingerprint);
    expect(kept.codeChanges).toHaveLength(1);
    expect(await readFile(counter, 'utf8')).toBe('run\nrun\n');
  });

  it.for([
    {
      kind: 'step',
      id: 'early',
      recorded: "await ctx.step('early', { input: null, schema: z.string(), run: () => 'e' });",
      noun: 'recorded steps (early)',
    },
    {
      kind: 'map',
      id: 'reviews',
      recorded:
        "await ctx.map('reviews', [0, 1], { concurrency: 2, onError: 'return' }, (item) => Promise.resolve(item * 2));",
      noun: 'settled maps (reviews)',
    },
    {
      kind: 'child-frame',
      id: 'audit',
      recorded:
        "await ctx.workflow('audit', defineWorkflow({ name: 'audit', version: '1', input: z.null(), output: z.string(), run: () => Promise.resolve('a') }), null);",
      noun: 'completed or settled child frames (audit)',
    },
  ] as const)(
    'refuses an accepted resume whose edit skips a completed $kind, without changes and alike in a dry run',
    async ({ kind, id, recorded, noun }) => {
      await writeFile(file, source(undefined, undefined, `${recorded}\nreturn value;`));
      expect(await execute('source')).toMatchObject({ ok: true, run: { status: 'completed' } });
      const saved = await readRun({ stateDir, runId: 'source' });
      // The edit drops the recorded call, so the body would finish without revisiting it.
      await writeFile(file, source());
      const bytes = await runFiles('source');
      const refused = await execute('source', { resume: true, acceptCodeChange: true });
      if (refused.ok) throw new Error(JSON.stringify(refused));
      expect(refused.code).toBe('run.incompatible');
      expect(workflowExitCodes[refused.code]).toBe(3);
      const details = refused.details as {
        divergent: { stepId: string; skipped: string }[];
        next: string[][];
      };
      expect(details.divergent).toEqual([{ stepId: id, skipped: kind }]);
      expect(details.next).toHaveLength(1);
      const next = details.next[0] ?? [];
      const at = next.indexOf('--fork-from');
      expect(next.slice(at, at + 6)).toEqual([
        '--fork-from',
        'source',
        '--reuse',
        'matching',
        '--invalidate',
        id,
      ]);
      expect(next.slice(0, 4)).toEqual([
        'quiet-choir',
        'workflow',
        'execute',
        await realpath(file),
      ]);
      expect(next.slice(-4)).toEqual(['--run-id', '<NEW_RUN_ID>', '--state-dir', stateDir]);
      expect(refused.message).toContain(`The changed workflow skipped ${noun}.`);
      expect(refused.message).toContain('nothing was changed');
      expect(refused.message).toContain(`--fork-from source --reuse matching --invalidate ${id}`);
      expect(refused.message).not.toContain('re-finalize');
      expect(refused.next).toEqual([
        {
          why: `The changed workflow skipped ${noun}. Fork a new run under the current code, reusing matching completed steps.`,
          argv: next,
        },
      ]);
      expect(await runFiles('source')).toEqual(bytes);
      const kept = await readRun({ stateDir, runId: 'source' });
      expect(kept.status).toBe('completed');
      expect(kept.workflow.fingerprint).toBe(saved.workflow.fingerprint);
      expect(kept.output).toBe(saved.output);
      expect(kept.codeChanges).toEqual(saved.codeChanges);

      const preview = await execute('source', {
        resume: true,
        acceptCodeChange: true,
        dryRun: true,
      });
      expect(preview).toMatchObject({ ok: false, code: refused.code, message: refused.message });
      expect(preview.ok ? null : preview.details).toEqual(refused.details);
      // The message and details name the fork, but a rehearsal offers no runnable command.
      expect(preview).not.toHaveProperty('next');
      expect(await runFiles('source')).toEqual(bytes);
    },
  );

  it('names a changed settled-failed step as settled-failed, without changes and alike in a dry run', async () => {
    const settled = (callback: string) =>
      source(
        undefined,
        undefined,
        `await ctx.step('probe', { input: null, schema: z.string(), onError: 'return', run: ${callback} });\nreturn value;`,
      );
    await writeFile(file, settled('() => { throw new Error("one"); }'));
    expect(await execute('source')).toMatchObject({
      ok: true,
      run: { status: 'completed', steps: { probe: { status: 'settled-failed' } } },
    });
    await writeFile(file, settled('() => { throw new Error("two"); }'));
    const bytes = await runFiles('source');
    const refused = await execute('source', { resume: true, acceptCodeChange: true });
    if (refused.ok) throw new Error(JSON.stringify(refused));
    expect(refused).toMatchObject({
      code: 'run.incompatible',
      message: expect.stringContaining(
        'Step probe: callback changed on a settled-failed step. --accept-code-change never reuses a changed settled-failed step',
      ) as unknown,
      details: { divergent: [{ stepId: 'probe', components: ['callback'] }] },
    });
    const argv = (refused.details as { next: string[][] }).next[0] ?? [];
    expect(argv.slice(argv.indexOf('--invalidate'), argv.indexOf('--run-id'))).toEqual([
      '--invalidate',
      'probe',
    ]);
    expect(refused.next).toEqual([
      {
        why: 'Step probe: callback changed on a settled-failed step. Fork a new run that reruns it and reuses the other matching steps.',
        argv,
      },
    ]);
    const preview = await execute('source', { resume: true, acceptCodeChange: true, dryRun: true });
    expect(preview).toMatchObject({ ok: false, code: refused.code, message: refused.message });
    expect(preview.ok ? null : preview.details).toEqual(refused.details);
    expect(preview).not.toHaveProperty('next');
    expect(await runFiles('source')).toEqual(bytes);
  });

  it('previews an accepted resume past a delivered but unconsumed answer, as the real resume continues (#425)', async () => {
    const asking = (tail: string) =>
      source(
        undefined,
        undefined,
        `const answer = await ctx.ask('q', { prompt: 'Text?', schema: z.string() });\n${tail}`,
      );
    await writeFile(file, asking('return value + answer;'));
    expect(await execute('source')).toMatchObject({ ok: true, run: { status: 'suspended' } });
    const delivery = await writeAnswer({ stateDir, runId: 'source', stepId: 'q', value: 'yes' });
    await writeFile(file, asking('return value + answer + "!";'));
    const bytes = await runFiles('source');
    expect(
      await execute('source', { resume: true, acceptCodeChange: true, dryRun: true }),
    ).toMatchObject({ ok: true, run: { status: 'completed', output: 'oneyes!' } });
    expect(await runFiles('source')).toEqual(bytes);
    expect(bytes).toHaveProperty([relative(join(stateDir, 'source'), delivery.path)]);
    expect(await execute('source', { resume: true, acceptCodeChange: true })).toMatchObject({
      ok: true,
      run: { status: 'completed', output: 'oneyes!' },
    });
  });

  it('offers the saved suspension instead of the fork when an interrupt outranks the refusal', async () => {
    const asking = (callback: string) =>
      source(
        callback,
        undefined,
        "await ctx.ask('approve', { prompt: 'Approve?', schema: z.boolean() });\nreturn value;",
      );
    await writeFile(file, asking('() => "one"'));
    expect(await execute('source')).toMatchObject({ ok: true, run: { status: 'suspended' } });
    await writeFile(file, asking('() => "two"'));
    const bytes = await runFiles('source');
    // The signal arrives after the preflight has refused, while the runner releases its ownership.
    const interrupt = new AbortController();
    const files = new FileRunStore(stateDir);
    const store: RunStore = {
      stateDir: files.stateDir,
      read: (id) => files.read(id),
      list: () => files.list(),
      open: async (id, options) => {
        const owned = await files.open(id, options);
        const release = owned.release.bind(owned);
        return Object.assign(owned, {
          release: async () => {
            await release();
            interrupt.abort(new Error('SIGTERM'));
          },
        });
      },
    };
    const interrupted = await new WorkflowExecutor({
      logger: new ThresholdLogger('silent', () => undefined),
      typecheckCache,
      store,
      signal: interrupt.signal,
    }).execute({
      kind: 'workflow.execute',
      typecheck: plan(),
      runId: 'source',
      stateDir,
      cwd: root,
      resume: true,
      acceptCodeChange: true,
    });
    if (interrupted.ok) throw new Error(JSON.stringify(interrupted));
    expect(interrupted.code).toBe('workflow.interrupted');
    // The refusal did happen: without the interrupt this failure would offer its fork.
    expect(interrupted.message).toContain('callback changed on a completed step');
    expect(interrupted.next).toEqual([
      {
        why: 'Answer approve: substitute <ANSWER_JSON>.',
        argv: [
          ...['quiet-choir', 'workflow', 'answer', 'source', 'approve'],
          ...['--state-dir', stateDir, '--json', '<ANSWER_JSON>'],
        ],
      },
      {
        why: 'Resume once its waits are answered or due; an unanswered wait suspends it again.',
        argv: ['quiet-choir', 'workflow', 'resume', 'source', '--state-dir', stateDir],
      },
    ]);
    expect(await runFiles('source')).toEqual(bytes);
  });

  it('refuses an accepted resume whose body catches the changed completed step and falls back (#502)', async () => {
    const caught = (callback: string) =>
      `import { defineWorkflow, z } from ${JSON.stringify(join(repository, 'src/index.js'))};
export default defineWorkflow({ name: 'loader-replay', version: '1', input: z.null(), output: z.string(), async run(ctx) {
try {
  return await ctx.step('effect', { input: null, schema: z.string(), run: ${callback} });
} catch {
  return 'fallback';
}
}});`;
    await writeFile(file, caught('() => "one"'));
    expect(await execute('source')).toMatchObject({ ok: true, run: { output: 'one' } });
    const saved = await readRun({ stateDir, runId: 'source' });
    await writeFile(file, caught('() => "two"'));
    const bytes = await runFiles('source');
    const refused = await execute('source', { resume: true, acceptCodeChange: true });
    if (refused.ok) throw new Error(JSON.stringify(refused));
    expect(refused).toMatchObject({
      code: 'run.incompatible',
      message: expect.stringContaining('callback changed on a completed step') as unknown,
      details: { divergent: [{ stepId: 'effect', components: ['callback'] }] },
    });
    expect(workflowExitCodes[refused.code]).toBe(3);
    const next = (refused.details as { next: string[][] }).next[0] ?? [];
    const at = next.indexOf('--fork-from');
    expect(next.slice(at, at + 6)).toEqual([
      '--fork-from',
      'source',
      '--reuse',
      'matching',
      '--invalidate',
      'effect',
    ]);
    expect(await runFiles('source')).toEqual(bytes);
    const kept = await readRun({ stateDir, runId: 'source' });
    expect(kept).toMatchObject({ status: 'completed', output: 'one' });
    expect(kept.workflow.fingerprint).toBe(saved.workflow.fingerprint);
    expect(kept.codeChanges).toEqual(saved.codeChanges);
  });

  /**
   * A workflow that catches the refusal of its edited step `effect`, which runs in the body or in a
   * child. The child asks a question after the step, so its frame is unfinished after the first run.
   */
  const catching = (callback: string, tail: string, child = false): string => {
    const step = `ctx.step('effect', { input: null, schema: z.string(), run: ${callback} })`;
    return `import { defineWorkflow, z } from ${JSON.stringify(join(repository, 'src/index.js'))};
const kid = defineWorkflow({ name: 'kid', version: '1', input: z.null(), output: z.string(), async run(ctx) {
const value = await ${step};
await ctx.ask('hold', { prompt: 'Text?', schema: z.string() });
return value;
} });
export default defineWorkflow({ name: 'loader-replay', version: '1', input: z.null(), output: z.string(), ${child ? 'children: [kid], ' : ''}async run(ctx) {
let value: string | null = null;
try { value = await ${child ? "ctx.workflow('kid', kid, null)" : step}; } catch { value = null; }
${tail}
}});`;
  };

  it.for([
    { name: 'completes with a fallback', tail: "return value ?? 'fallback';" },
    {
      name: 'suspends on a question',
      tail: "return ctx.ask('q', { prompt: 'Text?', schema: z.string() });",
    },
    // A dry run refuses ctx.worktree before any Git; the real preflight synthesizes it.
    { name: 'fails at a worktree', tail: "await ctx.worktree('w');\nreturn 'fallback';" },
    {
      name: 'completes, the step being in a child',
      tail: "return value ?? 'fallback';",
      child: true,
    },
  ] as const)(
    'previews the refusal of an accepted resume whose body catches the divergence and $name (#604)',
    async ({ tail, ...rest }) => {
      const child = 'child' in rest;
      await writeFile(file, catching('() => "one"', "return value ?? 'none';", child));
      expect(await execute('source')).toMatchObject({
        ok: true,
        run: child ? { status: 'suspended' } : { status: 'completed', output: 'one' },
      });
      await writeFile(file, catching('() => "two"', tail, child));
      const bytes = await runFiles('source');
      const accepted = { resume: true, acceptCodeChange: true };
      const refused = await execute('source', accepted);
      const preview = await execute('source', { ...accepted, dryRun: true });
      if (refused.ok || preview.ok) throw new Error(JSON.stringify([refused, preview]));
      expect(refused.code).toBe('run.incompatible');
      expect(refused.details).toMatchObject({ divergent: [{ components: ['callback'] }] });
      expect(preview).toMatchObject({
        code: refused.code,
        message: refused.message,
        details: refused.details,
        rehearsal: { kind: 'workflow.rehearsal' },
      });
      expect(await runFiles('source')).toEqual(bytes);
    },
  );

  it('reports an interrupt, not the refusal, when a preview is aborted after its body caught the divergence (#604)', async () => {
    await writeFile(file, catching('() => "one"', "return value ?? 'none';"));
    expect(await execute('source')).toMatchObject({ ok: true, run: { output: 'one' } });
    await writeFile(
      file,
      catching(
        '() => "two"',
        "ctx.log('caught');\nreturn ctx.ask('q', { prompt: 'Text?', schema: z.string() });",
      ),
    );
    const interrupt = new AbortController();
    const interrupted = await new WorkflowExecutor({
      logger: new ThresholdLogger('info', (line) => {
        if (line.includes('caught')) interrupt.abort(new Error('SIGTERM'));
      }),
      typecheckCache,
      signal: interrupt.signal,
    }).execute({
      kind: 'workflow.execute',
      typecheck: plan(),
      runId: 'source',
      stateDir,
      cwd: root,
      input: null,
      resume: true,
      acceptCodeChange: true,
      dryRun: true,
    });
    expect(interrupted).toMatchObject({ ok: false, code: 'workflow.interrupted' });
    expect(interrupted).not.toHaveProperty('next');
  });

  const step = (id: string, callback = `() => '${id}'`) =>
    `await ctx.step('${id}', { input: null, schema: z.string(), run: ${callback} });`;
  const body = (code: string) =>
    `import { defineWorkflow, z } from ${JSON.stringify(join(repository, 'src/index.js'))};
export default defineWorkflow({ name: 'loader-replay', version: '1', input: z.null(), output: z.string(), async run(ctx) {
${code}
return 'done';
}});`;
  it.for([
    {
      name: 'before-live',
      first: "throw new Error('tail');",
      // The edit starts a live step before it revisits `early`.
      edited: `${step('late')}\n${step('early')}`,
      divergent: [{ stepId: 'early', skipped: 'step', before: 'late' }],
      invalidate: [],
      reused: ['early'],
      warning: 'Replay divergence before live step late',
    },
    {
      name: 'healed',
      first: `try { ${step('primary', "() => { throw new Error('down'); }")} } catch { ${step('fallback')} }\nthrow new Error('tail');`,
      // The edit fixes the failed step, revisits its fallback and then starts a live step.
      edited: `${step('early')}\n${step('primary')}\n${step('fallback')}\n${step('late')}`,
      divergent: [{ stepId: 'primary', healed: true, dependents: ['fallback'] }],
      invalidate: ['fallback'],
      reused: ['early'],
      warning: 'Healed step primary now succeeded',
    },
  ] as const)(
    'refuses an accepted resume that strict replay would stop ($name), without changes and alike in a dry run (#422)',
    async ({ first, edited, divergent, invalidate, reused, warning }) => {
      await writeFile(file, body(`${step('early')}\n${first}`));
      expect(await execute('source')).toMatchObject({ ok: false, code: 'workflow.failed' });
      await writeFile(file, body(edited));
      const bytes = await runFiles('source');
      const accepted = { resume: true, acceptCodeChange: true };
      const refused = await execute('source', { ...accepted, strictReplay: true });
      if (refused.ok) throw new Error(JSON.stringify(refused));
      expect(refused.code).toBe('run.incompatible');
      expect(workflowExitCodes[refused.code]).toBe(3);
      expect(refused.message).toContain('--strict-replay stops there');
      expect(refused.message).toContain('nothing was changed');
      const details = refused.details as { divergent: unknown; next: string[][] };
      expect(details.divergent).toEqual(divergent);
      expect(details.next).toHaveLength(2);
      const [fork = [], lenient] = details.next;
      const at = fork.indexOf('--fork-from');
      expect(fork.slice(at, fork.indexOf('--run-id'))).toEqual([
        ...['--fork-from', 'source', '--reuse', 'matching'],
        ...invalidate.flatMap((id) => ['--invalidate', id]),
      ]);
      expect(lenient).toEqual([
        ...['quiet-choir', 'workflow', 'resume', 'source'],
        ...['--state-dir', stateDir, '--accept-code-change'],
      ]);
      expect(refused.next?.map((entry) => entry.argv)).toEqual(details.next);
      const preview = await execute('source', { ...accepted, strictReplay: true, dryRun: true });
      expect(preview).toMatchObject({ ok: false, code: refused.code, message: refused.message });
      expect(preview.ok ? null : preview.details).toEqual(refused.details);
      expect(preview).not.toHaveProperty('next');
      expect(await runFiles('source')).toEqual(bytes);
      // The first command: the fork repeats no recorded step but the one it invalidates.
      const forked = await execute('forked', {
        forkFrom: { runId: 'source', reuse: 'matching', invalidate },
      });
      expect(forked).toMatchObject({ ok: true, run: { status: 'completed', output: 'done' } });
      const steps = Object.entries((await readRun({ stateDir, runId: 'forked' })).steps);
      expect(steps.flatMap(([id, saved]) => (saved.reusedFrom ? [id] : []))).toEqual(reused);
      // The second command: the same resume without strict replay goes on with a warning.
      const resumed = await execute('source', accepted);
      expect(resumed).toMatchObject({ ok: true, run: { status: 'completed', output: 'done' } });
      expect((await readRun({ stateDir, runId: 'source' })).replayWarnings?.[0]).toContain(warning);
    },
  );

  it.for([
    { name: 'a recorded policy', embedded: false },
    { name: 'no stored launch', embedded: true },
  ])(
    'offers a resume without strict replay that a run with $name can use (#422)',
    async ({ embedded }) => {
      await writeFile(file, body(`${step('early')}\nthrow new Error('tail');`));
      expect(await execute('source', { worktrees: { keep: 'all' } })).toMatchObject({ ok: false });
      if (embedded) {
        const record = await readRun({ stateDir, runId: 'source' });
        delete record.launch;
        await writeRun(stateDir, record);
      }
      await writeFile(file, body(`${step('late')}\n${step('early')}`));
      const accepted = { resume: true, acceptCodeChange: true };
      const entrypoint = await realpath(file);
      const expected = [
        ...['quiet-choir', 'workflow'],
        ...(embedded ? ['execute', entrypoint, '--resume', '--run-id'] : ['resume']),
        ...['source', '--state-dir', stateDir, '--accept-code-change'],
        ...(embedded ? [] : ['--worktree-keep', 'all']),
      ];
      // A flag of the refused command is not the recorded one, also in a preview's copy.
      const strict = { ...accepted, strictReplay: true, worktrees: { keep: 'none' } };
      for (const dryRun of [false, true]) {
        const refused = await execute('source', { ...strict, dryRun });
        if (refused.ok) throw new Error(JSON.stringify(refused));
        expect(refused.code).toBe('run.incompatible');
        expect((refused.details as { next: string[][] }).next[1]).toEqual(expected);
      }
      // `resume` cannot find an embedded run's file; the command that names it goes on.
      const resumed = embedded
        ? await execute('source', accepted)
        : await executor().execute({
            kind: 'workflow.resume',
            runId: 'source',
            stateDir,
            acceptCodeChange: true,
          });
      expect(resumed).toMatchObject({ ok: true, run: { status: 'completed', output: 'done' } });
    },
  );

  /** A workflow whose settled map `reviews` is completed; each option is one component the edit can move. */
  const settledSource = ({
    items = "[{ id: 'a', n: 1 }, { id: 'b', n: 2 }]",
    prefix = '',
    version = '1',
    mapper = 'Promise.resolve(item.n * 2)',
    tail = 'return value + JSON.stringify(rows);',
    imports = '',
  }: {
    items?: string;
    prefix?: string;
    version?: string;
    mapper?: string;
    tail?: string;
    imports?: string;
  } = {}) =>
    imports +
    source(
      undefined,
      undefined,
      `const rows = await ctx.map('reviews', ${items}, { concurrency: 1, onError: 'return', version: ${JSON.stringify(version)}, key: (item) => ${JSON.stringify(prefix)} + item.id }, (item) => ${mapper});\n${tail}`,
    );

  it.for([
    {
      name: 'items',
      components: ['items'],
      edit: { items: "[{ id: 'a', n: 1 }, { id: 'b', n: 5 }]" },
    },
    { name: 'keys', components: ['keys'], edit: { prefix: 'k-' } },
    { name: 'version', components: ['version'], edit: { version: '2' } },
    {
      name: 'cwd',
      components: ['cwd'],
      edit: { tail: 'return value + JSON.stringify(rows) + "";' },
    },
    {
      name: 'legacy',
      components: [],
      legacy: true,
      edit: { mapper: 'Promise.resolve(item.n * 3)' },
    },
  ] as const)(
    'refuses an accepted resume whose settled map $name changed, without changes and alike in a dry run',
    async ({ name, components, edit, ...rest }) => {
      await writeFile(file, settledSource());
      expect(await execute('source')).toMatchObject({ ok: true, run: { status: 'completed' } });
      if (name === 'cwd' || name === 'legacy') {
        // The run-level cwd gate refuses a real move, and a legacy journal predates the digests:
        // edit the saved journal itself.
        const record = await readRun({ stateDir, runId: 'source' });
        const journal = record.maps?.['reviews'];
        if (!journal?.components) throw new Error('missing map components');
        if (name === 'cwd') {
          journal.components.cwd = 'moved';
          journal.fingerprint = 'moved';
        } else delete journal.components;
        await writeRun(stateDir, record);
      }
      const saved = await readRun({ stateDir, runId: 'source' });
      await writeFile(file, settledSource(edit));
      const bytes = await runFiles('source');
      const refused = await execute('source', { resume: true, acceptCodeChange: true });
      if (refused.ok) throw new Error(JSON.stringify(refused));
      expect(refused.code).toBe('run.incompatible');
      expect(workflowExitCodes[refused.code]).toBe(3);
      const details = refused.details as {
        divergent: { stepId: string; components: string[]; map: true; legacy?: true }[];
        next: string[][];
      };
      expect(details.divergent).toEqual([
        {
          stepId: 'reviews',
          components,
          map: true,
          ...('legacy' in rest ? { legacy: true } : {}),
        },
      ]);
      expect(details.next).toHaveLength(1);
      const next = details.next[0] ?? [];
      const at = next.indexOf('--fork-from');
      expect(next.slice(at, at + 6)).toEqual([
        '--fork-from',
        'source',
        '--reuse',
        'matching',
        '--invalidate',
        'reviews',
      ]);
      expect(next.slice(0, 4)).toEqual([
        'quiet-choir',
        'workflow',
        'execute',
        await realpath(file),
      ]);
      expect(next.slice(-4)).toEqual(['--run-id', '<NEW_RUN_ID>', '--state-dir', stateDir]);
      expect(refused.message).toContain(
        'legacy' in rest
          ? 'Settled map reviews changed after an item completed; its journal predates per-component fingerprints, so the changed component is unknown.'
          : `Settled map reviews: ${components.join(', ')} changed after an item completed.`,
      );
      expect(refused.message).toContain('nothing was changed');
      expect(refused.message).toContain('--fork-from source --reuse matching --invalidate reviews');
      expect(refused.message).not.toContain('re-finalize');
      expect(refused.next).toEqual([
        {
          why: `${
            'legacy' in rest
              ? 'Settled map reviews changed after an item completed; its journal predates per-component fingerprints, so the changed component is unknown.'
              : `Settled map reviews: ${components.join(', ')} changed after an item completed.`
          } Fork a new run that runs the map again and reuses matching completed steps.`,
          argv: next,
        },
      ]);
      expect(await runFiles('source')).toEqual(bytes);
      const kept = await readRun({ stateDir, runId: 'source' });
      expect(kept.status).toBe('completed');
      expect(kept.workflow.fingerprint).toBe(saved.workflow.fingerprint);
      expect(kept.output).toBe(saved.output);
      expect(kept.codeChanges).toEqual(saved.codeChanges);

      const preview = await execute('source', {
        resume: true,
        acceptCodeChange: true,
        dryRun: true,
      });
      expect(preview).toMatchObject({ ok: false, code: refused.code, message: refused.message });
      expect(preview.ok ? null : preview.details).toEqual(refused.details);
      // The message and details name the fork, but a rehearsal offers no runnable command.
      expect(preview).not.toHaveProperty('next');
      expect(await runFiles('source')).toEqual(bytes);
    },
  );

  it('accepts a mapper-only edit to a settled map under --accept-code-change with zero repeated effects', async () => {
    const counter = join(root, 'counter');
    const imports = "import { appendFileSync } from 'node:fs';\n";
    const counted = (factor: number) =>
      `(appendFileSync(new URL('./counter', import.meta.url), 'x'), Promise.resolve(item.n * ${String(factor)}))`;
    await writeFile(file, settledSource({ imports, mapper: counted(2) }));
    const first = await execute('source');
    expect(first).toMatchObject({ ok: true, run: { status: 'completed' } });
    expect(await readFile(counter, 'utf8')).toBe('xx');
    const saved = await readRun({ stateDir, runId: 'source' });
    // Only the mapper changes, plus the tail so the re-finalized output shows.
    await writeFile(
      file,
      settledSource({
        imports,
        mapper: counted(3),
        tail: "return 'final ' + value + JSON.stringify(rows);",
      }),
    );
    const accepted = await execute('source', { resume: true, acceptCodeChange: true });
    expect(accepted).toMatchObject({ ok: true, run: { status: 'completed' } });
    const run = await readRun({ stateDir, runId: 'source' });
    // The completed items keep their old outcomes: the mapper edit does not rerun them.
    if (typeof saved.output !== 'string') throw new Error('expected a string output');
    expect(run.output).toBe(`final ${saved.output}`);
    expect(await readFile(counter, 'utf8')).toBe('xx');
    expect(run.codeChanges).toHaveLength(2);
    expect(run.codeChanges?.filter((entry) => entry.map === undefined)).toHaveLength(1);
    expect(run.codeChanges?.filter((entry) => entry.map === 'reviews')).toMatchObject([
      { components: ['mapper'], map: 'reviews' },
    ]);
  });

  it('refuses an accepted resume whose completed agent step changed, leaving the suspended run intact', async () => {
    const ops = join(root, 'ops.workflow.ts');
    const opsSource = (
      prompt: string,
    ) => `import { defineWorkflow, z } from ${JSON.stringify(join(repository, 'src/index.js'))};
export default defineWorkflow({ name: 'ops', version: '1', input: z.null(), output: z.string(), async run(ctx) {
const scan = await ctx.claude.text('scan', { prompt: ${JSON.stringify(prompt)} });
const approved = await ctx.ask('approve', { prompt: 'Approve?', schema: z.boolean() });
return approved ? scan.output : 'rejected';
}});`;
    const harness = {
      kind: 'fixture' as const,
      config: {},
      fixtures: { version: 1 as const, calls: [], unmatched: 'synthesize' as const },
    };
    await writeFile(ops, opsSource('scan the repository'));
    const first = await executor().execute({
      kind: 'workflow.execute',
      typecheck: plan(ops),
      runId: 'ops2',
      stateDir,
      cwd: root,
      input: null,
      resume: false,
      harness,
    });
    expect(first).toMatchObject({ ok: true, run: { status: 'suspended' } });
    const saved = await readRun({ stateDir, runId: 'ops2' });
    await writeFile(ops, opsSource('scan the repository carefully'));
    const bytes = await runFiles('ops2');
    const resume = (extra: object = {}) =>
      executor().execute({
        kind: 'workflow.resume',
        runId: 'ops2',
        stateDir,
        harness,
        acceptCodeChange: true,
        ...extra,
      });
    const refused = await resume();
    if (refused.ok) throw new Error(JSON.stringify(refused));
    expect(refused.code).toBe('run.incompatible');
    expect(workflowExitCodes[refused.code]).toBe(3);
    const details = refused.details as {
      divergent: { stepId: string; components: string[] }[];
      next: string[][];
    };
    expect(details.divergent[0]?.stepId).toBe('scan');
    expect(details.divergent[0]?.components).toContain('prompt');
    const next = details.next[0] ?? [];
    const flags = next.slice(next.indexOf('--fork-from'), next.indexOf('--fork-from') + 6);
    expect(flags).toEqual(['--fork-from', 'ops2', '--reuse', 'matching', '--invalidate', 'scan']);
    expect(next.slice(0, 4)).toEqual(['quiet-choir', 'workflow', 'execute', await realpath(ops)]);
    expect(next.slice(-4)).toEqual(['--run-id', '<NEW_RUN_ID>', '--state-dir', stateDir]);
    expect(refused.message).toContain('--fork-from ops2 --reuse matching --invalidate scan');
    expect(refused.message).not.toContain('re-finalize');
    // The nested execution fills the entry, the resume passes it on, and the CLI document has it
    // beside the unchanged details.
    expect(workflowErrorDocument(refused, { compact: true })).toMatchObject({
      exitCode: 3,
      error: { code: 'run.incompatible', message: refused.message, details },
      next: [
        {
          why: `Step scan: ${details.divergent[0]?.components.join(', ') ?? ''} changed on a completed step. Fork a new run that reruns it and reuses the other matching steps.`,
          argv: next,
        },
      ],
    });
    expect(await runFiles('ops2')).toEqual(bytes);
    const kept = await readRun({ stateDir, runId: 'ops2' });
    expect(kept.status).toBe('suspended');
    expect(kept.workflow.fingerprint).toBe(saved.workflow.fingerprint);
    expect(kept.codeChanges?.length ?? 0).toBe(saved.codeChanges?.length ?? 0);
    expect(kept.steps['approve']?.status).toBe('waiting');

    const preview = await resume({ dryRun: true });
    expect(preview).toMatchObject({ ok: false, code: refused.code, message: refused.message });
    if (preview.ok) throw new Error(JSON.stringify(preview));
    expect(preview.details).toEqual(refused.details);
    expect(workflowErrorDocument(preview)).toMatchObject({ next: [] });
    expect(await runFiles('ops2')).toEqual(bytes);

    const check = await executor().execute({
      kind: 'workflow.check-resume',
      typecheck: plan(ops),
      runId: 'ops2',
      stateDir,
      cwd: root,
      acceptCodeChange: true,
    });
    expect(check).toMatchObject({
      ok: true,
      check: {
        canAcceptCodeChange: true,
        message: expect.stringContaining('--dry-run --resume --accept-code-change') as unknown,
      },
    });

    const forked = await executor().execute({
      kind: 'workflow.execute',
      typecheck: plan(ops),
      runId: 'ops4',
      stateDir,
      cwd: root,
      resume: false,
      harness,
      forkFrom: { runId: 'ops2', reuse: 'matching', invalidate: ['scan'] },
    });
    expect(forked).toMatchObject({ ok: true, run: { status: 'suspended' } });
    expect((await readRun({ stateDir, runId: 'ops4' })).steps['scan']?.reusedFrom).toBeUndefined();
    expect(await runFiles('ops2')).toEqual(bytes);
  });

  it('preflights an accepted resume exactly once, and reports a change it could not reach as a failure', async () => {
    const bodies = join(root, 'bodies');
    const counted = (callback: string, tail: string, gap = '') =>
      `import { appendFileSync } from 'node:fs';
import { defineWorkflow, z } from ${JSON.stringify(join(repository, 'src/index.js'))};
export default defineWorkflow({ name: 'loader-replay', version: '1', input: z.null(), output: z.string(), async run(ctx) {
appendFileSync(new URL('./bodies', import.meta.url), 'body\\n');
${gap}
const value = await ctx.step('effect', { input: null, schema: z.string(), run: ${callback} });
${tail}
}});`;
    const lines = async () => (await readFile(bodies, 'utf8')).split('\n').length - 1;
    await writeFile(file, counted('() => "one"', 'throw new Error("tail");'));
    expect(await execute('source')).toMatchObject({ ok: false });
    expect(await lines()).toBe(1);
    await writeFile(file, counted('() => "one"', 'return value;'));
    expect(await execute('source', { resume: true, acceptCodeChange: true })).toMatchObject({
      ok: true,
      run: { output: 'one' },
    });
    // Once on runWorkflow's disposable copy and once for real; a second preflight would make three.
    expect(await lines()).toBe(3);

    // A pattern the preflight cannot synthesize stops its copy before the changed step, so it finds
    // nothing and the real run changes the record before it fails: that is no refusal.
    await writeFile(
      file,
      counted(
        '() => "two"',
        'return value;',
        "await ctx.step('gap', { input: null, schema: z.string().regex(/^x$/u), run: () => 'x' });",
      ),
    );
    const failed = await execute('source', { resume: true, acceptCodeChange: true });
    expect(failed).toMatchObject({
      ok: false,
      code: 'workflow.failed',
      message: expect.stringContaining('callback changed on a completed step') as unknown,
    });
    expect(await lines()).toBe(5);
    const saved = await readRun({ stateDir, runId: 'source' });
    expect(saved.status).toBe('failed');
    expect(saved.codeChanges).toHaveLength(2);
  });

  it('re-finalizes a tail validation failure and surfaces the recovery hint', async () => {
    const effectPath = join(root, 'effects');
    const prefix = "import { appendFileSync } from 'node:fs';\n";
    const callback = `() => { appendFileSync(new URL('./effects', import.meta.url), 'effect\\n'); return 'done'; }`;
    await writeFile(file, prefix + source(callback, '1', 'return undefined as unknown as string;'));
    const failed = await execute('source');
    expect(failed).toMatchObject({
      ok: false,
      message: expect.stringContaining('All recorded work has terminal outcomes') as unknown,
    });
    await writeFile(file, prefix + source(callback));
    const preview = await executor().execute({
      kind: 'workflow.check-resume',
      typecheck: plan(),
      runId: 'source',
      stateDir,
      cwd: root,
      acceptCodeChange: true,
    });
    expect(preview).toMatchObject({ check: { compatible: true, refinalizable: true } });
    expect(await execute('source', { resume: true, acceptCodeChange: true })).toMatchObject({
      ok: true,
      run: { output: 'done' },
    });
    expect(await readFile(effectPath, 'utf8')).toBe('effect\n');
  });

  it('gives no resume advice for a dry-run failure or a refusal, and appends only a saved failure hint', async () => {
    await writeFile(file, source(undefined, '1', 'return undefined as unknown as string;'));
    const dry = await execute('rehearsed', { dryRun: true });
    if (dry.ok) throw new Error(JSON.stringify(dry));
    expect(dry.message).not.toContain('--resume');
    expect(dry.message).not.toContain('accept-code-change');
    expect(dry.next ?? []).toEqual([]);
    expect(dry.run?.recoveryHint).toBeUndefined();

    const failed = await execute('source');
    if (failed.ok) throw new Error(JSON.stringify(failed));
    expect(failed.message).toContain('re-finalize');
    expect((await readRun({ stateDir, runId: 'source' })).recoveryHint).toContain('re-finalize');

    // An effect failure appends a plain resume; a later refusal carries its own advice instead.
    const plain = 'Resume with --resume once the cause is fixed or has passed';
    await writeFile(file, source('() => { throw new Error("down"); }'));
    const down = await execute('effect');
    if (down.ok) throw new Error(JSON.stringify(down));
    expect(down.message).toContain(plain);
    expect(down.message).not.toContain('accept-code-change');
    const effect = await readRun({ stateDir, runId: 'effect' });
    expect(effect.recoveryHint).toContain(plain);
    expect(effect.recoveryCause).toEqual({ kind: 'effect' });
    await writeFile(file, source('() => { throw new Error("down"); }', '2'));
    const refused = await execute('effect', { resume: true });
    if (refused.ok) throw new Error(JSON.stringify(refused));
    expect(refused.code).toBe('run.incompatible');
    expect(refused.message).not.toContain(plain);
  });

  // This also covers the former named-role grant failure, whose call-time path is the raw call here.
  it('advises --grant for a roster workflow: a class grant for a raw call, a launch refusal for an entry', async () => {
    const rosterSource = (body: string) =>
      `import { defineRoster, defineWorkflow, z } from ${JSON.stringify(join(repository, 'src/index.js'))};
const roster = defineRoster({ Fixer: { harness: 'claude', tools: ['Read', 'Edit'] } });
export default defineWorkflow({ name: 'loader-roster-grant', version: '1', input: z.null(), output: z.string(), roster, async run(ctx) {
${body}
}});`;
    // A named entry is refused at launch, so the call-time path runs a raw class-only call after a
    // step; the Fixer grant passes the launch preflight and does not admit the raw call.
    await writeFile(
      file,
      rosterSource(`await ctx.step('prepare', { input: null, schema: z.string(), run: () => 'ready' });
return (await ctx.claude.text('edit', { prompt: 'x', tools: ['Edit'] })).output;`),
    );
    const fixtures = { version: 1 as const, calls: [], unmatched: 'synthesize' as const };
    const harness = { kind: 'fixture' as const, config: {}, fixtures };
    await expect(execute('open', { harness })).resolves.toMatchObject({ ok: true });
    // The plan's requireGrants reaches the run, which keeps it for the grant resume.
    const failed = await execute('grant', { harness, requireGrants: true, grants: ['Fixer'] });
    if (failed.ok) throw new Error(JSON.stringify(failed));
    expect(failed.code).toBe('workflow.failed');
    expect(failed.message).toMatch(/^Step edit \(claude\) failed:/u);
    expect(failed.message).toContain('workflow resume grant --grant write');
    expect(failed.message).not.toContain('accept-code-change');
    expect((await readRun({ stateDir, runId: 'grant' })).requireGrants).toBe(true);
    await expect(execute('grant', { harness, resume: true })).resolves.toMatchObject({
      ok: false,
      code: 'workflow.failed',
    });
    await expect(
      execute('grant', { harness, resume: true, grants: ['write'] }),
    ).resolves.toMatchObject({ ok: true });

    // A named entry is a declared role: the launch preflight refuses it before the body runs and
    // before any record exists.
    await writeFile(
      file,
      rosterSource(`return (await ctx.roster.Fixer.text('fix', { prompt: 'x' })).output;`),
    );
    const refused = await execute('entry', { harness, requireGrants: true });
    if (refused.ok) throw new Error(JSON.stringify(refused));
    // A launch refusal is a usage error (exit 2), not a failed run.
    expect(refused.code).toBe('usage.flag');
    expect(workflowExitCodes[refused.code]).toBe(2);
    expect(refused.message).toContain('--grant Fixer, --grant write, or --grant all');
    await expect(readRun({ stateDir, runId: 'entry' })).rejects.toThrow();
  });

  it('reports source changes on a completed run instead of silently returning stale final output', async () => {
    const prefix = "import { appendFileSync } from 'node:fs';\n";
    const callback = `() => { appendFileSync(new URL('./effects', import.meta.url), 'effect\\n'); return 'one'; }`;
    await writeFile(file, prefix + source(callback));
    await execute('source');
    await writeFile(file, prefix + source(callback, '1', 'return `${value}-new`;'));
    expect(await execute('source', { resume: true })).toMatchObject({ ok: false });
    expect(await execute('source', { resume: true, acceptCodeChange: true })).toMatchObject({
      ok: true,
      run: { output: 'one-new' },
    });
    // A tail-only fix re-finalizes with zero repeated effects.
    expect(await readFile(join(root, 'effects'), 'utf8')).toBe('effect\n');
    expect((await readRun({ stateDir, runId: 'source' })).codeChanges).toHaveLength(1);
  });

  it('hashes external workflow sources independently of where the checkout was copied', async () => {
    const other = join(root, 'copy');
    await mkdir(other);
    await writeFile(join(other, 'package.json'), '{"type":"module"}');
    await writeFile(join(other, 'workflow.ts'), source());
    expect((await validate(join(other, 'workflow.ts'))).workflow.fingerprint).toBe(
      (await validate()).workflow.fingerprint,
    );
  });

  it('refuses every omitted-input path alike when the saved input cannot be restored, and names --input only where it exists', async () => {
    const counter = join(root, 'counter.ts');
    await writeFile(
      counter,
      `import { appendFileSync } from 'node:fs';
import { defineWorkflow, z } from ${JSON.stringify(join(repository, 'src/index.js'))};
export default defineWorkflow({ name: 'counter', version: '1', input: z.number().overwrite((n) => n + 1), output: z.number(), async run(ctx, input) {
await ctx.step('effect', { input, schema: z.null(), run: () => { appendFileSync(new URL('./effects', import.meta.url), String(input) + '\\n'); return null; } });
return (await ctx.ask('go', { prompt: 'Go?', schema: z.boolean() })) ? input : 0;
}});`,
    );
    const common = { runId: 'counter', stateDir };
    const launch = { kind: 'workflow.execute' as const, typecheck: plan(counter), cwd: root };
    const first = { ...launch, ...common, resume: false };
    expect(await executor().execute({ ...first, input: 1 })).toMatchObject({
      ok: true,
      run: { status: 'suspended' },
    });
    const bytes = await runFiles('counter');
    const reason = 'input_not_restorable';
    const check = await executor().execute({
      kind: 'workflow.check-resume',
      typecheck: plan(counter),
      cwd: root,
      ...common,
    });
    expect(check).toMatchObject({ ok: false, code: 'run.incompatible', details: { reason } });
    if (check.ok) throw new Error('expected a refusal');
    const resume = { ...first, resume: true };
    const commands = (check.next ?? []).map(({ argv }) => argv.slice(argv.indexOf('workflow') + 1));
    expect(commands).toEqual([
      expect.arrayContaining(['execute', '--resume', '--run-id', 'counter', '<INPUT_JSON>']),
      expect.arrayContaining(['execute', '--fork-from', 'counter', '<INPUT_JSON>']),
    ]);
    for (const attempt of [resume, { kind: 'workflow.resume' as const, ...common }]) {
      const refused = await executor().execute(attempt);
      expect(refused).toMatchObject({
        ok: false,
        code: 'run.input_changed',
        message: check.message,
        details: check.details,
        next: check.next,
      });
    }
    // A rehearsal refuses alike, but reports no command: its copied state is discarded.
    const rehearsed = await executor().execute({ ...resume, dryRun: true });
    expect(rehearsed).toMatchObject({ ok: false, code: 'run.input_changed', details: { reason } });
    expect(rehearsed).not.toHaveProperty('next.0');
    const fork = { ...first, runId: 'fork', forkFrom: { runId: 'counter' } };
    const refusedFork = await executor().execute(fork);
    expect(refusedFork).toMatchObject({
      ok: false,
      code: 'run.input_changed',
      details: { reason, forkFrom: { runId: 'counter' } },
    });
    expect(refusedFork).not.toHaveProperty('next.0');
    expect(await runFiles('counter')).toEqual(bytes);
    // The refused fork leaves nothing, not even an empty directory, so its ID can still be used.
    expect(await readdir(stateDir)).not.toContain('fork');
    // answer --resume delivers the answer to the inbox before the resume is refused.
    const { steps } = await readRun(common);
    expect(
      await executor().execute({
        kind: 'workflow.answer',
        ...common,
        stepId: 'go',
        value: true,
        resume: true,
      }),
    ).toMatchObject({ ok: false, code: 'run.input_changed', details: { reason } });
    expect((await readRun(common)).steps).toEqual(steps);

    expect(await executor().execute({ ...resume, input: 1, dryRun: true })).toMatchObject({
      ok: true,
      run: { input: 2 },
    });
    expect(await executor().execute({ ...resume, input: 1 })).toMatchObject({
      ok: true,
      run: { status: 'completed', input: 2, output: 2 },
    });
    expect(await readFile(join(root, 'effects'), 'utf8')).toBe('2\n');
  });

  it('repeats --input in the commands of a refusal whose supplied input hid an unrestorable saved one', async () => {
    const counter = join(root, 'counter.ts');
    const write = (callback: string) =>
      writeFile(
        counter,
        `import { defineWorkflow, z } from ${JSON.stringify(join(repository, 'src/index.js'))};
export default defineWorkflow({ name: 'counter', version: '1', input: z.object({ n: z.number().overwrite((n) => n + 1) }), output: z.string(), async run(ctx, input) {
const value = await ctx.step('effect', { input, schema: z.string(), run: ${callback} });
await ctx.step('tail', { input: null, schema: z.null(), run: () => { throw new Error('tail'); } });
return value;
}});`,
      );
    await write('() => "one"');
    const launch = { kind: 'workflow.execute' as const, typecheck: plan(counter), cwd: root };
    const first = { ...launch, runId: 'counter', stateDir, resume: false, input: { n: 1 } };
    expect(await executor().execute(first)).toMatchObject({ ok: false, code: 'workflow.failed' });
    expect((await readRun(first)).input).toEqual({ n: 2 });
    const refuse = async (extra: object) => {
      const result = await executor().execute({ ...first, resume: true, ...extra });
      if (result.ok) throw new Error('expected a refusal');
      expect(result.code).toBe('run.incompatible');
      const next = (result.next ?? []).map(({ argv }) => argv.slice(argv.indexOf('workflow') + 1));
      return { ...result, next };
    };
    const at = ['--state-dir', stateDir];
    const input = ['--input', '<INPUT_JSON>'];
    const source = ['execute', await realpath(counter), '--fork-from', 'counter'];
    const fork = [...source, '--run-id', '<NEW_RUN_ID>', ...at, ...input];

    // The step's callback changed too, so the accepted resume is refused by its preflight.
    await write('() => "two"');
    const before = await runFiles('counter');
    const changed = await refuse({});
    expect(changed).toMatchObject({ details: { changed: ['code'], inputRequired: true } });
    expect(changed.details).not.toHaveProperty('reason');
    expect(changed.message).toContain(
      'Supply the input there too (RunOptions.input, or --input JSON on workflow execute): the current input schema cannot restore the saved one.',
    );
    expect(changed.next).toEqual([
      ['execute', '--resume', '--run-id', 'counter', ...at, '--accept-code-change', ...input],
      fork,
    ]);
    // A supplied input that differs as well leaves only the fork.
    expect((await refuse({ input: { n: 2 } })).next).toEqual([fork]);
    const diverged = [...source, '--reuse', 'matching', '--invalidate', 'effect'];
    for (const extra of [{}, { dryRun: true }]) {
      const refused = await refuse({ acceptCodeChange: true, ...extra });
      const argv = [...diverged, '--run-id', '<NEW_RUN_ID>', ...at, ...input];
      expect(refused.details).toMatchObject({ next: [expect.arrayContaining(argv)] });
      expect(refused.next).toEqual('dryRun' in extra ? [] : [argv]);
      expect(refused.message).toContain('--input <INPUT_JSON>');
    }
    expect(await runFiles('counter')).toEqual(before);

    // An input schema that restores the saved input needs no --input, supplied or not.
    await writeFile(
      counter,
      (await readFile(counter, 'utf8')).replace('.overwrite((n) => n + 1)', ''),
    );
    const restored = await refuse({ input: { n: 2 } });
    expect(restored.details).not.toHaveProperty('inputRequired');
    expect(restored.message).not.toContain('Supply the input');
    expect(restored.next).toEqual([
      ['resume', 'counter', ...at, '--accept-code-change'],
      fork.slice(0, -2),
    ]);
  });

  it('refuses a resume or answer --resume under a changed harness configuration unless allowed', async () => {
    const ops = join(root, 'ops.ts');
    await writeFile(
      ops,
      `import { defineWorkflow, z } from ${JSON.stringify(join(repository, 'src/index.js'))};
export default defineWorkflow({ name: 'ops', version: '1', input: z.null(), output: z.string(), async run(ctx) {
const scan = await ctx.claude.text('scan', { prompt: 'scan' });
const approved = await ctx.ask('approve', { prompt: 'Approve?', schema: z.boolean() });
return approved ? scan.output : 'rejected';
}});`,
    );
    const fixtures = { version: 1 as const, calls: [], unmatched: 'synthesize' as const };
    const started = { kind: 'fixture' as const, config: { maxOutputBytes: 4096 }, fixtures };
    const changed = { kind: 'fixture' as const, config: {}, fixtures };
    const start = async (runId: string) => {
      expect(
        await executor().execute({
          kind: 'workflow.execute',
          typecheck: plan(ops),
          runId,
          stateDir,
          cwd: root,
          input: null,
          resume: false,
          harness: started,
        }),
      ).toMatchObject({ ok: true, run: { status: 'suspended' } });
      expect((await readRun({ stateDir, runId })).harness?.configDigest).toBe(
        harnessConfigDigest(started),
      );
    };
    const answer = (runId: string, extra: object = {}) =>
      executor().execute({
        kind: 'workflow.answer',
        runId,
        stateDir,
        stepId: 'approve',
        value: true,
        resume: true,
        harness: changed,
        ...extra,
      });

    await start('config');
    const bytes = await runFiles('config');
    const refused = await executor().execute({
      kind: 'workflow.resume',
      runId: 'config',
      stateDir,
      harness: changed,
    });
    if (refused.ok) throw new Error(JSON.stringify(refused));
    expect(refused.code).toBe('run.incompatible');
    expect(workflowExitCodes[refused.code]).toBe(3);
    expect(refused.details).toEqual({
      previousConfigDigest: harnessConfigDigest(started),
      requestedConfigDigest: harnessConfigDigest(changed),
    });
    expect(await runFiles('config')).toEqual(bytes);
    // The same configuration, in any key order, resumes normally (and parks on the question).
    expect(
      await executor().execute({
        kind: 'workflow.resume',
        runId: 'config',
        stateDir,
        harness: { ...started, config: { maxOutputBytes: 4096 } },
      }),
    ).toMatchObject({ ok: true, run: { status: 'suspended' } });
    // answer --resume delivers the answer, then the resume is refused like any other.
    expect(await answer('config')).toMatchObject({ ok: false, code: 'run.incompatible' });
    expect((await readRun({ stateDir, runId: 'config' })).status).toBe('suspended');
    expect(
      await executor().execute({
        kind: 'workflow.resume',
        runId: 'config',
        stateDir,
        harness: changed,
        allowHarnessConfigChange: true,
      }),
    ).toMatchObject({ ok: true, run: { status: 'completed' } });
    expect((await readRun({ stateDir, runId: 'config' })).harness?.configDigest).toBe(
      harnessConfigDigest(changed),
    );

    await start('answered');
    expect(await answer('answered', { allowHarnessConfigChange: true })).toMatchObject({
      ok: true,
      run: { status: 'completed' },
    });
    expect((await readRun({ stateDir, runId: 'answered' })).harness?.configDigest).toBe(
      harnessConfigDigest(changed),
    );
  });
});
