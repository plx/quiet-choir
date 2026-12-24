// The project the package suites share (workflow-package-cli and workflow-package-commands): a
// `demo.quiet-choir/` package with two workflows, and ways to run it through the executor.
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { vi } from 'vitest';

import { ThresholdLogger } from '../src/application/execution.js';
import { WorkflowExecutor } from '../src/workflow/loader/executor.js';
import { readHarnessSelection } from '../src/workflow/loader/harness-selection.js';
import type { PackageSelection, WorkflowCommandResult } from '../src/workflow/loader/model.js';
import { analyzePackagePath } from '../src/workflow/package/plan.js';
import type { TypecheckPlan } from '../src/workflow/typecheck/model.js';
import { TypecheckProgramCache } from '../src/workflow/typecheck/program-cache.js';

const repository = dirname(dirname(fileURLToPath(import.meta.url)));
export const engine = JSON.stringify(join(repository, 'src/index.js'));
export const typecheckCache = new TypecheckProgramCache();
const roots: string[] = [];

/** The `afterEach` of a suite that uses {@link project}: removes its projects and their settings. */
export async function removeProjects(): Promise<void> {
  vi.unstubAllEnvs();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
}

/** What {@link project} made: its paths and the package's typecheck and selection plans. */
export interface Project {
  readonly root: string;
  readonly dir: string;
  readonly fixtures: string;
  readonly log: string;
  readonly marker: string;
  readonly typecheck: TypecheckPlan;
  readonly selection: (workflow: string | null) => PackageSelection;
}

interface ProjectOptions {
  /** Declare `entry: main` (default true). */
  readonly entry?: boolean;
  /** The manifest's root expression; defaults to the module format's directory. */
  readonly root?: string;
  /** A CommonJS project (package.json type commonjs). */
  readonly commonjs?: boolean;
  /** Body of `workflows/other.ts`, replacing the default. */
  readonly other?: string;
  /**
   * Put `other` in `workflows/other.cts`, which the manifest imports by default interop, and its
   * output prefix in `workflows/helper.cts`, which it imports as `./helper.cjs`.
   */
  readonly otherCts?: boolean;
  /** A package-level prompt set over `prompts/Review.md` with this template. */
  readonly template?: string;
}

/**
 * A `workflows/other.ts` that declares a roster entry pinned to Claude and, with `ownPrompts`, its
 * own prompt set over `other-prompts/Bad.md`, whose `{}` params the caller's template must match.
 */
export function rosterOther(ownPrompts = false): string {
  return `import { join } from 'node:path';
import { definePrompts, defineRoster, defineWorkflow, z } from ${engine};

const roster = defineRoster({
  Reviewer: { harness: 'claude', model: 'sonnet', description: 'Reviews the change.' },
});
${ownPrompts ? "const own = definePrompts(join(import.meta.dirname, '..', 'other-prompts'), { Bad: { file: 'Bad.md', params: z.object({}) } });" : ''}
export default defineWorkflow({
  name: 'other',
  version: '1',
  description: 'Review the change.',
  input: z.object({}),
  output: z.string(),
  roster,
${ownPrompts ? '  prompts: [own],\n' : ''}  async run(ctx) {
    const reply = await ctx.claude.text('review', { prompt: 'Review the change.' });
    return \`other:\${reply.output}\`;
  },
});
`;
}

export const mainSource = `import { appendFileSync, existsSync } from 'node:fs';
import { defineWorkflow, z } from ${engine};
import { MainInput } from '../contracts.js';

export default defineWorkflow({
  name: 'main',
  version: '1',
  input: MainInput,
  output: z.string(),
  async run(ctx, input) {
    const first = await ctx.step('first', {
      input: input.log,
      schema: z.string(),
      run: () => {
        appendFileSync(input.log, 'first\\n');
        return 'one';
      },
    });
    await ctx.step('gate', {
      input: input.marker,
      schema: z.boolean(),
      run: () => {
        if (input.marker !== null && !existsSync(input.marker)) throw new Error('gate closed');
        return true;
      },
    });
    return \`main:\${first}\`;
  },
});
`;

export const otherSource = `import { defineWorkflow, z } from ${engine};

export default defineWorkflow({
  name: 'other',
  version: '1',
  input: z.object({}),
  output: z.string(),
  async run(ctx) {
    const reply = await ctx.claude.text('review', { prompt: 'Review the change.' });
    return \`other:\${reply.output}\`;
  },
});
`;

/**
 * A project with `demo.quiet-choir/` (package.ts, contracts.ts, workflows/main.ts and
 * workflows/other.ts), a fixture file answering `review`, and a log and marker path for `main`.
 */
export async function project(options: ProjectOptions = {}): Promise<Project> {
  const base = await mkdtemp(join(tmpdir(), 'choir-package-cli-'));
  roots.push(base);
  const root = await realpath(base);
  await symlink(join(repository, 'node_modules'), join(root, 'node_modules'));
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({ type: options.commonjs === true ? 'commonjs' : 'module' }),
  );
  const dir = join(root, 'demo.quiet-choir');
  await mkdir(join(dir, 'workflows'), { recursive: true });
  await writeFile(
    join(dir, 'contracts.ts'),
    `import { z } from ${engine};\nexport const MainInput = z.object({ log: z.string(), marker: z.string().nullable() });\n`,
  );
  await writeFile(join(dir, 'workflows', 'main.ts'), mainSource);
  // A resource and a helper that no module imports: only the whole-directory walk sees them.
  await mkdir(join(dir, 'resources'));
  await writeFile(join(dir, 'resources', 'notes.txt'), 'notes\n');
  await mkdir(join(dir, 'lib'));
  await writeFile(join(dir, 'lib', 'unused.ts'), 'export const unused = 1;\n');
  const otherFile = options.otherCts === true ? 'other.cts' : 'other.ts';
  if (options.otherCts === true)
    await writeFile(join(dir, 'workflows', 'helper.cts'), "export const prefix = 'other';\n");
  await writeFile(
    join(dir, 'workflows', otherFile),
    options.other ??
      (options.otherCts === true
        ? `import { prefix } from './helper.cjs';\n${otherSource.replace('`other:$', '`${prefix}:$')}`
        : otherSource),
  );
  const prompts = options.template !== undefined;
  if (prompts) {
    await mkdir(join(dir, 'prompts'));
    await writeFile(join(dir, 'prompts', 'Review.md'), options.template);
    await writeFile(
      join(dir, 'prompts.ts'),
      `import { join } from 'node:path';
import { definePrompts, z } from ${engine};
export const prompts = definePrompts(join(${options.commonjs === true ? '__dirname' : 'import.meta.dirname'}, 'prompts'), {
  Review: { file: 'Review.md', params: z.object({ title: z.string() }) },
});
`,
    );
  }
  await writeFile(
    join(dir, 'package.ts'),
    `import { definePackage } from ${engine};
import main from './workflows/main.js';
${options.otherCts === true ? "import otherModule from './workflows/other.cjs';" : "import other from './workflows/other.js';"}
${prompts ? "import { prompts } from './prompts.js';\n" : ''}${options.otherCts === true ? 'const other = otherModule.default;\n' : ''}
export default definePackage({
  root: ${options.root ?? (options.commonjs === true ? '__dirname' : 'import.meta.dirname')},
  name: 'demo',
  version: '1',
  description: 'A demo package.',
  whenToUse: 'Trying packages out.',
  workflows: [main, other],
${options.entry === false ? '' : '  entry: main,\n'}${prompts ? '  prompts: [prompts],\n' : ''}});
`,
  );
  const fixtures = join(root, 'fixtures.json');
  await writeFile(
    fixtures,
    JSON.stringify({ version: 1, calls: [{ step: 'review', text: 'reviewed' }] }),
  );
  vi.stubEnv('XDG_CACHE_HOME', join(root, 'cache'));
  const analysis = analyzePackagePath(dir, root);
  if (!analysis.ok) throw new Error(analysis.error.message);
  return {
    root,
    dir,
    fixtures,
    log: join(root, 'first.log'),
    marker: join(root, 'open'),
    typecheck: analysis.typecheck,
    selection: (workflow: string | null): PackageSelection => ({ ...analysis.package, workflow }),
  };
}

export function executor(lines: string[] = []): WorkflowExecutor {
  return new WorkflowExecutor({
    typecheckCache,
    logger: new ThresholdLogger('warn', (line) => lines.push(line)),
  });
}

export async function execute(
  fixture: Project,
  stateDir: string,
  runId: string,
  workflow: string | null,
  extra: Record<string, unknown> = {},
): Promise<WorkflowCommandResult> {
  return executor().execute({
    kind: 'workflow.execute',
    typecheck: fixture.typecheck,
    package: fixture.selection(workflow),
    runId,
    stateDir,
    cwd: fixture.root,
    resume: false,
    harness: await readHarnessSelection(`fixture:${fixture.fixtures}`, undefined, fixture.root),
    input:
      workflow === 'other' ? {} : { log: fixture.log, marker: fixture.marker as string | null },
    ...extra,
  });
}

export function json(stdout: string): Record<string, unknown> {
  return JSON.parse(stdout) as Record<string, unknown>;
}

/** The words of a next entry after `workflow`, up to its `--fork-from` or `--state-dir`. */
export function commandWords(argv: readonly string[]): string[] {
  const words = argv.slice(argv.indexOf('workflow') + 1);
  const end = words.findIndex((word) => word === '--fork-from' || word === '--state-dir');
  return end === -1 ? words : words.slice(0, end);
}

/** A failure document's `error` (code, message, details) with its `next` entries. */
export function failure(stdout: string): Record<string, unknown> {
  const document = json(stdout);
  return { ...(document['error'] as Record<string, unknown>), next: document['next'] };
}
