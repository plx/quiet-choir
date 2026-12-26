// Explicit opt-in. The installed Claude Code and Codex answer through the report tool of a real run,
// against a scripted model on loopback, with fake keys and fresh homes. No inference, no cost.
//
//   npm run build && npm run test:contract:report -- [--claude] [--codex] [--cases=a,b]
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CliHarness,
  defineWorkflow,
  NodeProcessRunner,
  RunInterruptedError,
  runWorkflow,
  z,
} from '../dist/index.js';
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
/** The schema of examples/patterns/agent-question.workflow.ts. */
const Reply = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('plan'), steps: z.array(z.string()) }),
  z.object({
    kind: z.literal('question'),
    question: z.string().regex(/^(?=.*\S).{1,1024}$/u, 'must be one line, at most 1024 long'),
    findings: z.string(),
  }),
]);
/** The report tools as the scripted model names them. */
const calls = (program) => {
  const tool = (name, input) =>
    program === 'claude' ? { tool: `mcp__quiet-choir__${name}`, input } : { tool: name, input };
  return {
    report: (result) => tool('report', { result }),
    decline: (reason) => tool('decline', { reason }),
    /** The answer as the program's own structured output. */
    native: (result) =>
      program === 'claude'
        ? { tool: 'StructuredOutput', input: result }
        : { text: JSON.stringify(result) },
    shell: (command) =>
      program === 'claude'
        ? { tool: 'Bash', input: { command, description: 'x' } }
        : { tool: 'exec_command', input: { cmd: command } },
  };
};
const said = (request) => JSON.stringify(request.body.messages ?? request.body.input);
const times = (text, part) => text.split(part).length - 1;
const attempt = (run) => run.steps['call'].attemptHistory.at(-1);

/** The port of the model that each run had. */
const ports = new Map();

/** The files below `directory` that contain `text`. */
async function mentions(directory, text) {
  const found = [];
  for (const entry of await readdir(directory, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    if (entry.isFile() && (await readFile(path)).includes(text)) found.push(path);
  }
  return found;
}

/**
 * Run one call of the program, whose model follows `script`. With `interrupt`, the run stops at the
 * first request that the model leaves unanswered. `resume` goes on with the run of the same name.
 */
async function run(
  program,
  name,
  { script, schema = Plan, options = {}, prepare, interrupt = false, resume = false },
) {
  const directory = join(root, `${program}-${name}`);
  const stamp = Date.now();
  const home = join(directory, 'home');
  const cwd = join(directory, 'work');
  await mkdir(home, { recursive: true });
  await mkdir(cwd, { recursive: true });
  await prepare?.(cwd);
  const next = Array.isArray(script)
    ? (_, count) => script[Math.min(count, script.length - 1)]
    : script;
  const stop = new AbortController();
  const model = await scriptedModel((body, count) => {
    const step = next(body, count);
    // The program has saved what came before this request by now.
    if (step.hang && interrupt)
      setTimeout(() => stop.abort(new RunInterruptedError('contract')), 500);
    return step;
  }, ports.get(directory));
  // The URL is in the options of a Codex call, so a run that goes on needs the same one.
  ports.set(directory, model.port);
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
  await mkdir(process.env['CODEX_HOME'], { recursive: true });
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
        // No answerBy: the report tool is the default.
        ...(schema === null ? {} : { schema }),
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
      processRunner: new NodeProcessRunner(),
      worktrees: { root: join(directory, 'worktrees') },
      signal: stop.signal,
      ...(resume ? { resume: true, acceptCodeChange: true } : {}),
      ...(interrupt ? { workflowFingerprint: 'contract' } : {}),
    }).catch((error) => {
      if (!error.run) throw error;
      return { ...error.run, output: error };
    });
    assert.deepEqual(model.problems, [], `${program} ${name}: the scripted model failed`);
    if (result.output?.ok) {
      // With the user's own configuration, Codex can leave a sync of its plugins behind when it ends.
      const reaped = 'Reaping leftover process group after leader exit.';
      const expected = program === 'codex' && options?.isolation === 'inherit' ? reaped : undefined;
      assert.deepEqual(
        (result.steps['call'].warnings ?? []).filter((warning) => warning !== expected),
        [],
      );
      assert.deepEqual(await mentions(home, 'Do the task.'), [], 'the conversation is still there');
    }
    return { run: result, requests: model.requests, cwd, directory, home };
  } finally {
    if (keep)
      await writeFile(join(directory, `requests-${stamp}.json`), JSON.stringify(model.requests));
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
  /**
   * An interrupted session goes on: the program sends the old conversation again and adds our
   * message, each attempt counts only its own tokens, and while the step is unfinished one file that
   * only the user can read holds the conversation.
   */
  async continues(program, { report, shell }) {
    const options =
      program === 'claude'
        ? { tools: ['Bash'], allowedTools: ['Bash(*)'] }
        : { sandbox: 'workspace-write' };
    const stopped = await run(program, 'continues', {
      script: [shell('echo x >> work.txt'), report(items('T9')), { hang: true }],
      options,
      interrupt: true,
    });
    assert.equal(stopped.run.status, 'suspended');
    const kept = await mentions(stopped.home, 'Do the task.');
    assert.equal(kept.length, 1, kept.join(', '));
    assert.equal((await stat(kept[0])).mode & 0o777, 0o600);
    const again = await run(program, 'continues', {
      script: [{ hang: true }],
      options,
      interrupt: true,
      resume: true,
    });
    assert.equal(again.run.status, 'suspended');
    const {
      run: result,
      requests,
      cwd,
    } = await run(program, 'continues', {
      script: [report(good), { text: 'Bye.' }],
      options,
      resume: true,
    });
    assert.deepEqual(result.output, { ok: true, value: good });
    assert.equal(await readFile(join(cwd, 'work.txt'), 'utf8'), 'x\n');
    const sent = said(requests[0]);
    assert.equal(times(sent, 'Do the task.'), 1, 'the prompt is there once');
    assert.match(sent, /echo x >> work\.txt/u);
    assert.equal(times(sent, 'reason: it was interrupted'), 2, 'our message, once per attempt');
    assert.match(sent, /breaks these rules:\\n- items\.0\.id: T9 should be numbered T1/u);
    const [first, second, third] = result.steps['call'].attemptHistory;
    assert.deepEqual([second.continues?.attempt, third.continues?.attempt], [1, 2]);
    // The scripted model counts 110 tokens for each answer. Claude Code tells nothing when it is killed.
    const tokens = ({ usage }) =>
      usage?.inputTokens == null ? null : usage.inputTokens + usage.outputTokens;
    assert.deepEqual(
      [first, second, third].map(tokens),
      program === 'claude' ? [null, null, 110] : [220, null, 220],
    );
    if (program === 'claude') assert.notEqual(third.sessionId, first.sessionId);
    else assert.equal(third.sessionId, first.sessionId);
  },
  /**
   * The same in a checkout of the call. The files of both sessions are captured, and Claude Code
   * leaves no folder that is named after the checkout.
   */
  async 'continues-worktree'(program, { report, shell }) {
    const prepare = async (cwd) => {
      const git = (...args) => execFileSync('git', args, { cwd });
      git('init', '-q');
      git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'x');
    };
    const options = {
      worktree: true,
      ...(program === 'claude'
        ? { tools: ['Bash'], allowedTools: ['Bash(*)'] }
        : { sandbox: 'workspace-write' }),
    };
    await run(program, 'continues-worktree', {
      script: [shell('echo x >> one.txt'), { hang: true }],
      options,
      prepare,
      interrupt: true,
    });
    const {
      run: result,
      requests,
      home,
    } = await run(program, 'continues-worktree', {
      script: [shell('echo x >> two.txt'), report(good), { text: 'Bye.' }],
      options,
      resume: true,
    });
    assert.deepEqual(result.output, { ok: true, value: good });
    assert.match(said(requests[0]), /echo x >> one\.txt/u);
    const [first, second] = result.steps['call'].attemptHistory;
    assert.equal(second.continues?.attempt, 1);
    assert.equal(second.worktree.path, first.worktree.path);
    assert.deepEqual(
      result.steps['call'].worktree.files.map(({ path }) => path),
      ['one.txt', 'two.txt'],
    );
    if (program === 'claude') assert.deepEqual(await readdir(join(home, 'claude', 'projects')), []);
  },
  /** Codex writes the conversation through the link in its temporary home, and finds it there again. */
  async 'continues-private-home'(program, { report, shell }) {
    if (program === 'claude') return 'skip';
    const options = { instructions: 'none', sandbox: 'workspace-write' };
    const { home } = await run(program, 'continues-private-home', {
      script: [shell('echo x >> work.txt'), { hang: true }],
      options,
      interrupt: true,
    });
    const kept = await mentions(home, 'Do the task.');
    assert.equal(kept.length, 1, kept.join(', '));
    assert.equal((await stat(kept[0])).mode & 0o777, 0o600);
    // Our databases are private, and nothing else of the temporary home is in the user's.
    assert.deepEqual(await readdir(join(home, 'codex')), ['sessions']);
    const { run: result, requests } = await run(program, 'continues-private-home', {
      script: [report(good), { text: 'Bye.' }],
      options,
      resume: true,
    });
    assert.deepEqual(result.output, { ok: true, value: good });
    assert.match(said(requests[0]), /echo x >> work\.txt/u);
    const [first, second] = result.steps['call'].attemptHistory;
    assert.equal(second.continues?.attempt, 1);
    assert.equal(first.usage.outputTokens, 10);
    assert.equal(second.usage.outputTokens, 20);
  },
  /**
   * A session that does not start leaves the conversation as good as it was. Codex says
   * `thread/resume failed` here too, so the adapter has to tell this from an unreadable conversation.
   */
  async 'continues-after-no-start'(program, { report, shell }) {
    // Claude Code writes its copy of the conversation before anything of this kind can happen.
    if (program === 'claude') return 'skip';
    const options = { sandbox: 'workspace-write', isolation: 'inherit', onError: 'throw' };
    const { home } = await run(program, 'continues-after-no-start', {
      script: [shell('echo x >> work.txt'), { hang: true }],
      options,
      interrupt: true,
    });
    const configuration = join(home, 'codex', 'config.toml');
    const down = '[mcp_servers.down]\ncommand = "/nonexistent/x"\nrequired = true\n';
    await writeFile(configuration, down);
    const stopped = await run(program, 'continues-after-no-start', {
      script: [{ hang: true }],
      options,
      resume: true,
    });
    assert.equal(stopped.requests.length, 0);
    assert.match(attempt(stopped.run).error, /required MCP servers failed to initialize/u);
    assert.equal(attempt(stopped.run).errorKind, 'protocol');
    assert.equal(attempt(stopped.run).continues.attempt, 1);
    await rm(configuration);
    const { run: result, requests } = await run(program, 'continues-after-no-start', {
      script: [report(good), { text: 'Bye.' }],
      options,
      resume: true,
    });
    assert.deepEqual(result.output, good);
    assert.equal(attempt(result).continues.attempt, 1);
    assert.match(said(requests[0]), /echo x >> work\.txt/u);
  },
  /** A conversation that the program cannot read is not tried twice. */
  async 'unreadable-conversation'(program, { report }) {
    const { home } = await run(program, 'unreadable-conversation', {
      script: [{ hang: true }],
      options: { onError: 'throw' },
      interrupt: true,
    });
    for (const path of await mentions(home, 'Do the task.')) await writeFile(path, '');
    const refused = await run(program, 'unreadable-conversation', {
      script: [{ hang: true }],
      options: { onError: 'throw' },
      resume: true,
    });
    assert.equal(refused.requests.length, 0);
    assert.equal(attempt(refused.run).continues.attempt, 1);
    if (program === 'codex') assert.equal(attempt(refused.run).errorKind, 'invalid-request');
    const { run: result } = await run(program, 'unreadable-conversation', {
      script: [report(good), { text: 'Bye.' }],
      options: { onError: 'throw' },
      resume: true,
    });
    assert.deepEqual(result.output, good);
    assert.match(attempt(result).newSession, /^the conversation of attempt 2 /u);
  },
  /** The same after a session that ended by itself, whose total the program saves and adds to. */
  async 'continues-after-refusals'(program, { report }) {
    const refused = await run(program, 'continues-after-refusals', {
      script: (_, count) => (count < 3 ? report(items('T9')) : { text: 'Bye.' }),
      options: { onError: 'throw' },
    });
    assert.equal(refused.run.status, 'failed');
    const Other = z.object({ names: z.array(z.string()).describe('MARKED') });
    const { run: result, requests } = await run(program, 'continues-after-refusals', {
      schema: Other,
      script: [report({ names: ['a'] }), { text: 'Bye.' }],
      options: { onError: 'throw' },
      resume: true,
    });
    assert.deepEqual(result.output, { names: ['a'] });
    assert.match(said(requests[0]), /must now match this JSON Schema.*MARKED/su);
    const [first, second] = result.steps['call'].attemptHistory;
    assert.equal(second.continues.attempt, 1);
    assert.equal(first.usage.outputTokens, 40);
    assert.equal(second.usage.outputTokens, program === 'claude' ? 10 : 20);
    if (program === 'claude') {
      assert.equal(first.usage.reported.modelUsage !== null, true);
      const perToken = first.usage.costUsd / first.usage.outputTokens;
      assert(Math.abs(second.usage.costUsd / second.usage.outputTokens - perToken) < 1e-9);
    }
  },
  /**
   * A step whose last session answered natively goes on with the tool, and the other way round, as
   * after a change of the default. The new session has the old conversation, has only its own way to
   * answer, and hears which rules the answer of the last one broke.
   */
  async 'continues-other-way'(program, { report, native, shell }) {
    const work =
      program === 'claude'
        ? { tools: ['Bash'], allowedTools: ['Bash(*)'] }
        : { sandbox: 'workspace-write' };
    const ways = {
      report: { answer: report, options: {}, told: /Your last report breaks these rules/u },
      native: {
        answer: native,
        options: { answerBy: 'native' },
        told: /Your last answer breaks these rules/u,
      },
    };
    // Newer versions of Claude Code keep the definition of a tool that is gone, and tell the agent so.
    const withdrawn = /do not call these tools:[^"]*mcp__quiet-choir__report/u;
    const offersTool = (request) =>
      request.offered.some(({ name }) => /report$/u.test(name)) && !withdrawn.test(said(request));
    const asksNatively = ({ offered, body }) =>
      offered.some(({ name }) => name === 'StructuredOutput') || body.text?.format !== undefined;
    for (const [before, after] of [
      ['native', 'report'],
      ['report', 'native'],
    ]) {
      const name = `continues-${before}-${after}`;
      const wrong = ways[before].answer(items('T9'));
      const first = await run(program, name, {
        // A wrong native answer ends its session. After a refused report the agent stops here.
        script: [shell('echo x >> work.txt'), wrong, { hang: true }],
        options: { ...work, ...ways[before].options, onError: 'throw' },
        interrupt: before === 'report',
      });
      assert.equal(first.run.status, before === 'report' ? 'suspended' : 'failed');
      const { run: result, requests } = await run(program, name, {
        script: [ways[after].answer(good), { text: 'Bye.' }],
        options: { ...work, ...ways[after].options, onError: 'throw' },
        resume: true,
      });
      assert.deepEqual(result.output, good);
      assert.equal(attempt(result).continues?.attempt, 1);
      const [sent] = requests;
      assert.match(said(sent), /echo x >> work\.txt/u);
      assert.match(said(sent), ways[before].told);
      assert.match(said(sent), /items\.0\.id: T9 should be numbered T1/u);
      assert.match(
        said(sent),
        after === 'report' ? /then call report/u : /then give your final answer/u,
      );
      assert.equal(offersTool(sent), after === 'report');
      assert.equal(asksNatively(sent), after === 'native');
    }
  },
  /** What the tool costs: no request more on Claude Code, and one more for each report on Codex. */
  async requests(program, { report, native, shell }) {
    const options =
      program === 'claude'
        ? { tools: ['Bash'], allowedTools: ['Bash(*)'] }
        : { sandbox: 'workspace-write' };
    for (const steps of [0, 3]) {
      const work = Array(steps).fill(shell('echo x'));
      const count = async (name, answer, more) => {
        const { run: result, requests } = await run(program, `${name}-${steps}`, {
          script: [...work, answer, { text: 'Bye.' }],
          options: { ...options, ...more },
        });
        assert.deepEqual(result.output, { ok: true, value: good });
        return requests.length;
      };
      assert.equal(await count('native', native(good), { answerBy: 'native' }), steps + 1);
      assert.equal(await count('tool', report(good)), steps + (program === 'claude' ? 1 : 2));
    }
  },
  /** The recipe of an agent that may answer or ask: a union at the root, checked in the session. */
  async 'answer-or-question'(program, { report }) {
    const question = { kind: 'question', question: 'Keep the\nold name?', findings: 'Two names.' };
    const asked = { ...question, question: 'Keep the old name?' };
    const { run: result, requests } = await run(program, 'answer-or-question', {
      schema: Reply,
      script: [report(question), report(asked), { text: 'Bye.' }],
    });
    assert.deepEqual(result.output, { ok: true, value: asked });
    assert.match(said(requests[1]), /question: must be one line/u);
    const { run: answered } = await run(program, 'answer', {
      schema: Reply,
      script: [report({ kind: 'plan', steps: ['Rename it.'] }), { text: 'Bye.' }],
    });
    assert.deepEqual(answered.output, { ok: true, value: { kind: 'plan', steps: ['Rename it.'] } });
  },
  /** A retry of a call without a schema, after its time limit. */
  async 'continues-text'(program, { shell }) {
    const { run: result, requests } = await run(program, 'continues-text', {
      schema: null,
      script: (body, count) =>
        count === 0
          ? shell('echo x >> work.txt')
          : count === 1
            ? { hang: true }
            : { text: 'All done.' },
      options: {
        timeoutMs: 10_000,
        retry: { maxAttempts: 2, delayMs: 0 },
        ...(program === 'claude'
          ? { tools: ['Bash'], allowedTools: ['Bash(*)'] }
          : { sandbox: 'workspace-write' }),
      },
    });
    assert.deepEqual(result.output, { ok: true, value: 'All done.' });
    assert.equal(requests.length, 3);
    assert.match(said(requests[2]), /reason: time limit\).*give your final answer/su);
    assert.equal(attempt(result).continues.attempt, 1);
  },
  /** Without a kept conversation nothing of it stays, and the next attempt starts again. */
  async 'keeps-nothing'(program, { report }) {
    const {
      run: result,
      requests,
      home,
    } = await run(program, 'keeps-nothing', {
      script: [{ hang: true }, report(good), { text: 'Bye.' }],
      options: { timeoutMs: 12_000, retry: { maxAttempts: 2, delayMs: 0, session: 'fresh' } },
    });
    assert.deepEqual(result.output, { ok: true, value: good });
    assert.doesNotMatch(said(requests[1]), /quiet-choir stopped this session/u);
    assert.equal(attempt(result).newSession, "retry.session is 'fresh'");
    assert.deepEqual(await mentions(home, 'Do the task.'), []);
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
