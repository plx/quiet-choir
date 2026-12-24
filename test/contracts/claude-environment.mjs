// Which effort and which subagent model the installed Claude Code sends when the person's environment
// names another one than the call, through the whole adapter. Loopback and a dummy key; no inference.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { CliHarness } from '../../dist/index.js';
import { fakeApi } from './local-api.mjs';

const role = 'ENVIRONMENT_FIXTURE_HELPER';
/** The person's own defaults. */
const host = { CLAUDE_CODE_EFFORT_LEVEL: 'max', CLAUDE_CODE_SUBAGENT_MODEL: 'haiku' };

/** Make one call that starts the subagent once, and return what each of the two agents sent. */
async function sent(directory, options, helper = {}) {
  const cwd = join(directory, 'project');
  await mkdir(cwd, { recursive: true });
  const agents = {};
  const api = await fakeApi('claude-environment', {
    turn(body) {
      const tool = body.tools?.find(({ name }) => ['Agent', 'Task'].includes(name));
      const by = JSON.stringify(body.system ?? '').includes(role) ? 'helper' : 'main';
      // Such as the title of the session.
      if (!tool && by === 'main') return undefined;
      const first = agents.main === undefined;
      agents[by] ??= { effort: body.output_config?.effort, model: body.model };
      const input = { description: 'x', prompt: 'x', subagent_type: 'helper' };
      return first ? { tool: { id: 'toolu_1', name: tool.name, input } } : undefined;
    },
  });
  const child = {
    HOME: directory,
    CLAUDE_CONFIG_DIR: join(directory, 'config'),
    ANTHROPIC_BASE_URL: api.url,
    ANTHROPIC_API_KEY: 'sk-ant-local-fixture',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_AUTOUPDATER: '1',
  };
  const kept = ['PATH', ...Object.keys(child), ...Object.keys(host)];
  const unset = Object.keys(process.env).filter((name) => !kept.includes(name));
  const before = Object.keys(host).map((name) => [name, process.env[name]]);
  Object.assign(process.env, host);
  try {
    await new CliHarness().invoke(
      {
        harness: 'claude',
        cwd,
        outputSchema: null,
        options: {
          prompt: 'Start the helper.',
          model: 'sonnet',
          tools: ['Task'],
          agents: { helper: { description: 'x', prompt: role, ...helper } },
          env: { set: child, unset },
          timeoutMs: 60_000,
          ...options,
        },
      },
      {
        signal: new AbortController().signal,
        runId: 'contract',
        stepId: 'environment',
        attempt: 1,
        trackProcess: () => Promise.resolve({ release: () => Promise.resolve() }),
      },
    );
  } finally {
    for (const [name, value] of before)
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    await api.close();
  }
  assert(agents.main && agents.helper, `Only ${Object.keys(agents).join()} reached the fake API.`);
  return agents;
}

/** The call's own choices win, and the person's defaults fill what it leaves open. */
export async function claudeEnvironment(directory) {
  const open = await sent(directory, {});
  assert.equal(open.main.effort, 'max');
  assert.match(open.helper.model, /haiku/u);
  const named = await sent(directory, { effort: 'low' }, { model: 'opus' });
  // A subagent on another model has the default effort of that model.
  assert.equal(named.main.effort, 'low');
  assert.notEqual(named.helper.effort, 'max');
  assert.match(named.main.model, /sonnet/u);
  // Claude Code itself takes the subagent's own model first, so the adapter keeps the variable.
  assert.match(named.helper.model, /opus/u);
  const helper = await sent(directory, {}, { effort: 'low', model: 'opus' });
  assert.equal(helper.helper.effort, 'low');
  return { name: 'claude-environment', callWinsOverHostEffort: true, hostDefaultsKept: true };
}
