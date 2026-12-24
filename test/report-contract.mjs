// Explicit opt-in. The installed Claude Code and Codex answer through the report tool of a real run,
// against a scripted model on loopback, with fake keys and fresh homes. No inference, no cost.
//
//   npm run build && npm run test:contract:report -- [--claude] [--codex] [--cases=a,b]
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CliHarness, defineWorkflow, runWorkflow, z } from '../dist/index.js';
import { scriptedModel } from './contracts/scripted-model.mjs';

const args = process.argv.slice(2);
assert(
  args.every((arg) => ['--claude', '--codex'].includes(arg) || arg.startsWith('--cases=')),
  'Use --claude, --codex and/or --cases=<comma-separated case names>.',
);
const programs = ['claude', 'codex'].filter(
  (name) => args.includes(`--${name}`) || !args.some((arg) => /^--c(?:laude|odex)$/u.test(arg)),
);
const selected = args
  .find((arg) => arg.startsWith('--cases='))
  ?.slice(8)
  .split(',');
const binaries = {
  claude: process.env['CLAUDE_BINARY'] ?? 'claude',
  codex: process.env['CODEX_BINARY'] ?? 'codex',
};
// Read now: each call below empties the environment. Set, it keeps the runs and prints where they are.
const keep = process.env['QUIET_CHOIR_KEEP'] !== undefined;
const root = await mkdtemp(join(tmpdir(), 'quiet-choir-report-'));

const Plan = z
  .object({ items: z.array(z.object({ id: z.string() })) })
  .superRefine((plan, context) => {
    plan.items.forEach((item, index) => {
      if (item.id !== `T${index + 1}`)
        context.addIssue({
          code: 'custom',
          path: ['items', index, 'id'],
          message: `${item.id} should be numbered T${index + 1}`,
        });
    });
  });
const items = (...ids) => ({ items: ids.map((id) => ({ id })) });
const good = items('T1');
/** The report tools as the scripted model names them. */
const calls = (program) => {
  const tool = (name, input) =>
    program === 'claude' ? { tool: `mcp__quiet-choir__${name}`, input } : { tool: name, input };
  return {
    report: (result) => tool('report', { result }),
    decline: (reason) => tool('decline', { reason }),
    shell: (command) =>
      program === 'claude'
        ? { tool: 'Bash', input: { command, description: 'x' } }
        : { tool: 'exec_command', input: { cmd: command } },
  };
};
const said = (request) => JSON.stringify(request.body.messages ?? request.body.input);
const attempt = (run) => run.steps['call'].attemptHistory.at(-1);

/** Run one call of the program, whose model follows `script`. */
async function run(program, name, { script, schema = Plan, options = {}, prepare }) {
  const directory = join(root, `${program}-${name}`);
  const home = join(directory, 'home');
  const cwd = join(directory, 'work');
  await mkdir(home, { recursive: true });
  await mkdir(cwd);
  await prepare?.(cwd);
  const model = await scriptedModel(
    Array.isArray(script) ? (_, count) => script[Math.min(count, script.length - 1)] : script,
  );
  const { PATH } = process.env;
  for (const key of Object.keys(process.env)) delete process.env[key];
  Object.assign(process.env, {
    PATH,
    HOME: home,
    TMPDIR: directory,
    TERM: 'dumb',
    CLAUDE_CONFIG_DIR: join(home, 'claude'),
    ANTHROPIC_BASE_URL: model.url,
    ANTHROPIC_API_KEY: 'sk-ant-quiet-choir-fake',
    DISABLE_AUTOUPDATER: '1',
    DISABLE_TELEMETRY: '1',
    CODEX_HOME: join(home, 'codex'),
    QUIET_CHOIR_FAKE_API_KEY: 'sk-quiet-choir-fake',
  });
  await mkdir(process.env['CODEX_HOME']);
  const provider = {
    model_provider: 'fixture',
    'model_providers.fixture.name': 'Local contract API',
    'model_providers.fixture.base_url': `${model.url}/v1`,
    'model_providers.fixture.wire_api': 'responses',
    'model_providers.fixture.env_key': 'QUIET_CHOIR_FAKE_API_KEY',
    'model_providers.fixture.requires_openai_auth': false,
    'model_providers.fixture.request_max_retries': 0,
    'model_providers.fixture.stream_max_retries': 0,
  };
  const workflow = defineWorkflow({
    name: 'report-contract',
    version: '1',
    input: z.null(),
    output: z.json(),
    run: (ctx) =>
      ctx[program].value('call', {
        prompt: 'Do the task.',
        schema,
        answerBy: 'report',
        onError: 'return',
        timeoutMs: 120_000,
        ...(program === 'claude'
          ? { model: 'haiku', maxTurns: 30, maxBudgetUsd: 50 }
          : { model: 'gpt-5.5', skipGitRepoCheck: true, config: provider }),
        ...options,
      }),
  });
  try {
    const result = await runWorkflow(workflow, {
      input: null,
      runId: 'contract',
      stateDir: join(directory, 'state'),
      cwd,
      harness: new CliHarness({ claudeBinary: binaries.claude, codexBinary: binaries.codex }),
    }).catch((error) => {
      if (!error.run) throw error;
      return { ...error.run, output: error };
    });
    assert.deepEqual(model.problems, [], `${program} ${name}: the scripted model failed`);
    if (result.output?.ok) assert.deepEqual(result.steps['call'].warnings ?? [], []);
    return { run: result, requests: model.requests, cwd, directory };
  } finally {
    await model.close();
  }
}

/** Each case is one session, and says what a change of the program would break. */
const cases = {
  /** Prose first, then a report that breaks a refinement, then a right one, in one session. */
  async corrects(program, { report }) {
    const { run: result, requests } = await run(program, 'corrects', {
      script: [{ text: 'All done.' }, report(items('T9')), report(good), { text: 'Bye.' }],
    });
    assert.deepEqual(result.output, { ok: true, value: good });
    assert.equal(attempt(result).report.rejected, 1);
    assert.equal(attempt(result).diagnostics.toolUses, 0, 'a report is no tool use');
    assert.match(said(requests[1]), /No report has been accepted yet/u, 'no Stop-hook reminder');
    assert.match(said(requests[2]), /items\.0\.id: T9 should be numbered T1/u);
    // Claude ends right after an accepted report; Codex asks its model once more.
    assert.equal(requests.length, program === 'claude' ? 3 : 4);
  },
  async declines(program, { decline }) {
    const { run: result } = await run(program, 'declines', {
      script: [decline('The file is missing.'), { text: 'Bye.' }],
    });
    assert.deepEqual(result.output, {
      ok: false,
      error: { message: 'The file is missing.', kind: 'declined', attempts: 1 },
    });
  },
  /** Three reminders, then the program may end. */
  async 'never-reports'(program) {
    const { run: result, requests } = await run(program, 'never-reports', {
      script: [{ text: 'All done.' }],
    });
    assert.equal(result.output.error?.kind, 'no-report');
    assert.equal(attempt(result).response, 'All done.');
    assert.equal(requests.length, 4);
  },
  /** Three equal refusals in a row, and the hook lets the agent go. */
  async 'gives-up'(program, { report }) {
    const { run: result, requests } = await run(program, 'gives-up', {
      script: (_, count) => (count < 3 ? report(items('T9')) : { text: 'Bye.' }),
    });
    assert.equal(result.output.error?.kind, 'schema');
    assert.equal(result.output.error?.message, 'items.0.id: T9 should be numbered T1');
    assert.equal(requests.length, 4);
    assert.match(said(requests[3]), /No more reports are read/u);
  },
  /** Each program must refuse a report that a subagent makes, and still take the main agent's. */
  async subagent(program, { report, shell }) {
    const sub = (body) =>
      said({ body }).includes('SUBTASK') && !said({ body }).includes('Do the task.');
    const claudeSub = (body) => !JSON.stringify(body.messages).includes('"name":"Agent"');
    let tried = false;
    let answer;
    let done = false;
    /** The main agent waits until the subagent was refused, reports once and ends. */
    const main = () => {
      if (done) return { text: 'Bye.' };
      if (answer === undefined) return shell('sleep 1');
      done = true;
      return report(good);
    };
    const script = (body, count) => {
      if (program === 'claude') {
        if (count === 0)
          return {
            tool: 'Agent',
            input: { description: 'sub', prompt: 'SUBTASK', subagent_type: 'general-purpose' },
          };
        if (claudeSub(body)) {
          if (tried) answer ??= said({ body });
          if (tried) return { text: 'Sub done.' };
          tried = true;
          return report(items('T1', 'T2'));
        }
        return main();
      }
      if (sub(body)) {
        if (tried) {
          answer ??= said({ body });
          return { text: 'Sub done.' };
        }
        tried = true;
        return report(items('T1', 'T2'));
      }
      if (said({ body }).includes('SUBTASK')) return main();
      const spawn = (body.tools ?? []).length
        ? JSON.stringify(body).match(/"name":"(spawn_agent)"/u)?.[1]
        : undefined;
      return spawn
        ? { tool: spawn, input: { message: 'SUBTASK', task_name: 'sub', agent_type: 'default' } }
        : {
            tools: [
              {
                item: {
                  type: 'tool_search_call',
                  id: 'ts',
                  call_id: 'call_search',
                  execution: 'client',
                  arguments: { query: 'spawn agent subagent' },
                },
              },
            ],
          };
    };
    const { run: result } = await run(program, 'subagent', {
      script,
      options: program === 'claude' ? { tools: ['Agent', 'Bash'] } : {},
    });
    assert.match(answer ?? '', /Only the main agent may report/u, 'the subagent was not refused');
    assert.deepEqual(result.output, { ok: true, value: good });
    assert.equal(attempt(result).report.rejected, 0);
  },
  /** An agent with its own tool list, deny rules and hooks of the caller. */
  async 'own-controls'(program, { report }) {
    const touch = (path) => ({ hooks: [{ type: 'command', command: `touch ${path}` }] });
    const mark = join(root, `${program}-own-controls`, 'mark');
    const { run: result, requests } = await run(program, 'own-controls', {
      script: [{ text: 'All done.' }, report(good), { text: 'Bye.' }],
      options:
        program === 'claude'
          ? {
              agent: 'reviewer',
              agents: { reviewer: { description: 'd', prompt: 'Review.', tools: ['Read'] } },
              tools: ['Read'],
              settings: { hooks: { Stop: [touch(mark)] } },
              disallowedTools: ['Bash'],
            }
          : { instructions: 'none', sandbox: 'workspace-write' },
    });
    assert.deepEqual(result.output, { ok: true, value: good });
    assert.match(said(requests[1]), /No report has been accepted yet/u);
    if (program === 'claude')
      assert((await readdir(join(mark, '..'))).includes('mark'), 'the caller lost its own hook');
  },
  /** What the model is shown: the whole schema, also a large one, somewhere it is not shortened. */
  async 'large-schema'(program, { report }) {
    const Large = z.object(
      Object.fromEntries(
        Array.from({ length: 120 }, (_, index) => [
          `field_${index}`,
          z
            .string()
            .max(50)
            .optional()
            .describe(`Description number ${index} ${'x'.repeat(60)}`),
        ]),
      ),
    );
    const { run: result, requests } = await run(program, 'large-schema', {
      schema: Large,
      script: [report({ field_0: 'a' }), { text: 'Bye.' }],
    });
    assert.deepEqual(result.output, { ok: true, value: { field_0: 'a' } });
    const tool = requests[0].offered.find(({ name }) => /report$/u.test(name));
    const shown =
      program === 'claude' ? JSON.stringify(tool.input_schema) : String(tool.description);
    assert.equal(shown.match(/Description number/gu)?.length, 120);
    assert.match(shown, /"maxLength":50/u);
    assert.match(String(tool.description), /call decline instead of inventing/u);
  },
  /** A list at the root, and definitions that refer to each other. */
  async 'recursive-list'(program, { report }) {
    const Node = z.object({
      name: z.string(),
      get children() {
        return z.array(Node);
      },
    });
    const tree = [{ name: 'a', children: [{ name: 'b', children: [] }] }];
    const { run: result } = await run(program, 'recursive-list', {
      schema: z.array(Node),
      script: [report(tree), { text: 'Bye.' }],
    });
    assert.deepEqual(result.output, { ok: true, value: tree });
  },
  /** Shapes that native output refuses, and that a program may refuse in a tool's schema too. */
  async 'loose-shapes'(program, { report }) {
    const answer = ['a', { any: [1, null] }, { x: 1 }, { known: 'b', other: 2 }];
    const { run: result } = await run(program, 'loose-shapes', {
      schema: z.tuple([
        z.string(),
        z.unknown(),
        z.record(z.string(), z.number()),
        z.looseObject({ known: z.string() }),
      ]),
      script: [report(answer), { text: 'Bye.' }],
    });
    assert.deepEqual(result.output, { ok: true, value: answer });
  },
  /**
   * Claude Code counts the tools it refused in its last event only. So nobody knows the number when
   * the deadline ends it, and `onPermissionDenied: 'fail'` must not read that as none.
   */
  async 'refused-then-killed'(program, { report, shell }) {
    if (program === 'codex') return 'skip';
    const options = {
      tools: ['Bash'],
      allowedTools: ['Bash(sleep *)'],
      onPermissionDenied: 'fail',
    };
    const ended = await run(program, 'refused-then-ended', {
      script: [shell('touch refused.txt'), report(good), { text: 'Bye.' }],
      options,
    });
    assert.equal(ended.run.output.error?.kind, 'permission');
    const killed = await run(program, 'refused-then-killed', {
      script: [shell('touch refused.txt'), { tools: [report(good), shell('sleep 60')] }],
      options: { ...options, timeoutMs: 12_000 },
    });
    assert.deepEqual(await readdir(killed.cwd), []);
    assert.equal(killed.run.output.error?.kind, 'timeout');
    assert.equal(attempt(killed.run).diagnostics.permissionDenials, undefined);
    assert.deepEqual(attempt(killed.run).report.accepted.value, good);
    assert.match(killed.run.steps['call'].warnings[0], /accepted report does not count/u);
  },
  /** Other work in the same reply as the report is still done. */
  async 'with-other-work'(program, { report, shell }) {
    const { run: result, cwd } = await run(program, 'with-other-work', {
      script: [{ tools: [report(good), shell('sleep 1; echo x > work.txt')] }, { text: 'Bye.' }],
      options: program === 'claude' ? { tools: ['Bash'] } : { sandbox: 'workspace-write' },
    });
    assert.deepEqual(result.output, { ok: true, value: good });
    assert.deepEqual(await readdir(cwd), ['work.txt']);
  },
  /** The user's hooks setting switches ours off too. The rule does not need them. */
  async 'without-hooks'(program, { report }) {
    if (program === 'codex') return 'skip';
    const options = { settings: { disableAllHooks: true } };
    const silent = await run(program, 'without-hooks', {
      script: [{ text: 'All done.' }],
      options,
    });
    assert.equal(silent.run.output.error?.kind, 'no-report');
    assert.equal(silent.requests.length, 1);
    const told = await run(program, 'without-hooks-report', {
      script: [report(good), { text: 'Bye.' }],
      options,
    });
    assert.deepEqual(told.run.output, { ok: true, value: good });
  },
  /** The program's own turn limit, the plan mode and the user's own configuration. */
  async 'tight-limits'(program, { report }) {
    const { run: result } = await run(program, 'tight-limits', {
      script: [report(good), { text: 'Bye.' }],
      options: {
        isolation: 'inherit',
        ...(program === 'claude' ? { maxTurns: 1, permissionMode: 'plan' } : {}),
      },
    });
    assert.deepEqual(result.output, { ok: true, value: good });
  },
  /** An agent that cannot get the tool is stopped at once, and the call is not saved as a failure. */
  async 'no-tool'(program) {
    const execPath = process.execPath;
    try {
      // Codex cannot start this server; Claude Code hides the tool from an agent with its own list.
      if (program === 'codex') process.execPath = '/nonexistent/node';
      const { run: result, requests } = await run(program, 'no-tool', {
        prepare: async (cwd) => {
          await mkdir(join(cwd, '.claude', 'agents'), { recursive: true });
          await writeFile(
            join(cwd, '.claude', 'agents', 'limited.md'),
            '---\nname: limited\ndescription: d\ntools: Read\n---\nReview.\n',
          );
        },
        script: [{ text: 'All done.' }],
        options: program === 'claude' ? { isolation: 'inherit', agent: 'limited' } : {},
      });
      assert.equal(result.status, 'failed');
      assert.equal(attempt(result).errorKind, 'configuration');
      assert.match(attempt(result).error, /did not (?:offer|start)/u);
      assert(requests.length <= 1);
    } finally {
      process.execPath = execPath;
    }
  },
};
assert(!selected || selected.every((name) => Object.hasOwn(cases, name)), 'Unknown case.');

let failed = 0;
try {
  for (const program of programs) {
    const version = execFileSync(binaries[program], ['--version'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { PATH: process.env['PATH'], HOME: root, CODEX_HOME: root },
    });
    for (const [name, check] of Object.entries(cases)) {
      if (selected && !selected.includes(name)) continue;
      try {
        const skipped = (await check(program, calls(program))) === 'skip';
        console.log(
          `${skipped ? 'skip' : 'ok  '} ${program} ${/\d+\.\d+\.\d+/u.exec(version)?.[0]} ${name}`,
        );
      } catch (error) {
        failed++;
        console.error(`FAIL ${program} ${name}: ${error.stack}`);
      }
    }
  }
} finally {
  if (keep) console.log(root);
  else await rm(root, { recursive: true, force: true });
}
process.exitCode = failed ? 1 : 0;
