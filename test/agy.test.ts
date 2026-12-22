import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AgyAdapter,
  CliHarness,
  defineRoster,
  defineWorkflow,
  readRun,
  runWorkflow,
  z,
  type AgentProgress,
  type AgyOptions,
} from '../src/index.js';
import {
  createFakeBinary,
  childEnvironment,
  agyTextDeniedPermissions,
} from '../src/harness-kit.js';
import * as std from '../src/std/index.js';
import {
  agyInstructionWarning,
  detectAgyInstructionSources,
  detectAgyProjectInstructionSources,
  detectAgyUserInstructionSources,
} from '../src/harnesses/agy-instructions.js';
import { planInvocation, prepareInvocation } from '../src/harnesses/invocation.js';
import { isAgyPermissionDenial, parseAgy } from '../src/harnesses/protocol.js';
import { HarnessStream } from '../src/harnesses/stream.js';
import { RehearsalHarness } from '../src/workflow/loader/rehearsal.js';
import { validateAgentOptions } from '../src/workflow/runtime/options.js';
import {
  capabilityManifest,
  controlAccess,
  profileGrantDigest,
  resolveCapabilities,
} from '../src/workflow/runtime/profiles.js';
import { lintDurability } from '../src/workflow/typecheck/durability-lint.js';
import { configuredProgram } from '../src/workflow/typecheck/typescript-executor.js';
import { testInvocation } from './harness-invocation.js';

const projectRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const fakeAgyBinary = join(projectRoot, 'test/bin/fake-agy.mjs');

let directory: string;
let stateDir: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'choir-agy-test-'));
  stateDir = join(directory, 'state');
  await mkdir(stateDir, { recursive: true });
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

describe('Antigravity protocol parser (parseAgy)', () => {
  it('parses stream-json text and structured results with usage and effective model', () => {
    const textOut = [
      JSON.stringify({
        event: 'init',
        init: { conversation_id: 'conv-1', model: 'gemini-4-hydrogen-medium' },
      }),
      JSON.stringify({
        event: 'result',
        result: {
          conversation_id: 'conv-1',
          status: 'SUCCESS',
          response: 'plain reply',
          num_turns: 2,
          usage: { input_tokens: 12, output_tokens: 8, cache_read_tokens: 4, total_tokens: 20 },
        },
      }),
    ].join('\n');
    const parsed = parseAgy(textOut, false, 'requested-model');
    expect(parsed.kind).toBe('success');
    if (parsed.kind !== 'success') return;
    expect(parsed.response.text).toBe('plain reply');
    expect(parsed.response.sessionId).toBe('conv-1');
    expect(parsed.response.turns).toBe(2);
    expect(parsed.response.usage).toEqual({
      completeness: 'reported',
      inputTokens: 12,
      outputTokens: 8,
      costUsd: null,
      model: { requested: 'requested-model', effective: ['gemini-4-hydrogen-medium'] },
      tokens: {
        uncachedInput: null,
        cacheRead: 4,
        cacheWrite: null,
        output: 8,
        reasoning: null,
      },
      reported: { input_tokens: 12, output_tokens: 8, cache_read_tokens: 4, total_tokens: 20 },
    });

    const structuredOut = JSON.stringify({
      status: 'SUCCESS',
      conversation_id: 'conv-2',
      response: '{"ok":true}',
      structured_output: { ok: true },
      usage: { input_tokens: 5, output_tokens: 3 },
    });
    const flat = parseAgy(structuredOut, true);
    expect(flat.kind).toBe('success');
    if (flat.kind !== 'success') return;
    expect(JSON.parse(flat.response.text)).toEqual({ ok: true });
    expect(flat.response.sessionId).toBe('conv-2');
  });

  it.each([
    ['INVALID', 'Bad input', 'invalid-request'],
    ['ERROR', 'Invalid model selection: unknown', 'invalid-request'],
    ['ERROR', 'RESOURCE_EXHAUSTED: quota exceeded (HTTP 429)', 'rate-limit'],
    ['ERROR', 'Unauthenticated (HTTP 401)', 'authentication'],
    ['ERROR', 'Service unavailable (HTTP 503)', 'overloaded'],
    ['ERROR', 'Permission denied by policy', 'permission'],
    ['CANCELED', 'User cancelled', 'cancelled'],
    ['INTERRUPTED', 'Interrupted', 'cancelled'],
    ['ERROR', 'Something unexpected went wrong', undefined],
  ] as const)('classifies status %s error %s as %s', (status, error, expectedKind) => {
    const out = JSON.stringify({
      event: 'result',
      result: { conversation_id: 'conv-err', status, error },
    });
    const parsed = parseAgy(out, false);
    expect(parsed.kind).toBe('failure');
    if (parsed.kind !== 'failure') return;
    expect(parsed.failure.kind).toBe(expectedKind);
    expect(parsed.failure.reason).toContain(error);
    expect(parsed.failure.sessionId).toBe('conv-err');
  });

  it('returns unparseable on missing structured_output, missing response, missing result, or bad JSON', () => {
    expect(
      parseAgy(
        JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: '{}' } }),
        true,
      ).kind,
    ).toBe('unparseable');
    expect(
      parseAgy(JSON.stringify({ event: 'result', result: { status: 'SUCCESS' } }), false).kind,
    ).toBe('unparseable');
    expect(
      parseAgy(JSON.stringify({ event: 'init', init: { conversation_id: 'c1' } }), false).kind,
    ).toBe('unparseable');
    expect(parseAgy('not json', false).kind).toBe('unparseable');
    expect(parseAgy(JSON.stringify({ foo: 'bar' }), false).kind).toBe('unparseable');
  });

  it('recognizes permission denials in tool_info.error', () => {
    expect(isAgyPermissionDenial({ type: 'PERMISSION_DENIED', message: 'blocked' })).toBe(true);
    expect(isAgyPermissionDenial({ message: 'Command denied by policy' })).toBe(true);
    expect(isAgyPermissionDenial({ message: 'Action requires approval' })).toBe(true);
    expect(isAgyPermissionDenial({ type: 'NOT_FOUND', message: 'file missing' })).toBe(false);
    expect(isAgyPermissionDenial(undefined)).toBe(false);
  });
});

describe('Antigravity stream parser (HarnessStream)', () => {
  it('deduplicates tool counts by step_index, extracts safe targets, tracks denials, and survives oversized lines', async () => {
    const sessions: string[] = [];
    const progress: AgentProgress[] = [];
    const stream = new HarnessStream(
      'agy',
      false,
      2048,
      {
        ...testInvocation(new AbortController().signal),
        onSession: (id) => {
          sessions.push(id);
          return Promise.resolve();
        },
        onProgress: (event) => {
          progress.push(event);
        },
      },
      'requested',
    );

    const secretContent = 'SECRET_FILE_BODY_NEVER_LEAK';
    const oversizedPadding = 'x'.repeat(2500);
    const lines = [
      JSON.stringify({
        event: 'init',
        init: { conversation_id: 'conv-stream', model: 'gemini-4-carbon-high' },
      }),
      // Duplicate step_index (RUNNING then DONE) counts as 1 tool use.
      JSON.stringify({
        event: 'step_update',
        step_update: {
          step_index: 1,
          step_type: 'tool',
          state: 'RUNNING',
          tool_info: {
            tool_name: 'write_file',
            args: { path: 'src/a.ts', content: secretContent },
          },
        },
      }),
      JSON.stringify({
        event: 'step_update',
        step_update: {
          step_index: 1,
          step_type: 'tool',
          state: 'DONE',
          tool_info: {
            tool_name: 'write_file',
            args: { path: 'src/a.ts', content: secretContent },
          },
        },
      }),
      // Denied tool call increments permissionDenials and records tool name.
      JSON.stringify({
        event: 'step_update',
        step_update: {
          step_index: 2,
          step_type: 'tool',
          state: 'DONE',
          tool_info: {
            tool_name: 'run_command',
            args: { command: 'rm -rf /' },
            error: { type: 'PERMISSION_DENIED', message: 'denied by policy' },
          },
        },
      }),
      // Oversized tool step_update: header still lets step_index 3 be counted while body is skipped.
      JSON.stringify({
        event: 'step_update',
        step_update: {
          step_index: 3,
          step_type: 'tool',
          state: 'DONE',
          tool_info: { tool_name: 'read_file', args: { path: 'big.txt', blob: oversizedPadding } },
        },
      }),
      // MCP tool without step_index counts on DONE and suppresses target extraction.
      JSON.stringify({
        event: 'step_update',
        step_update: {
          step_type: 'tool',
          state: 'DONE',
          tool_info: { name: 'mcp_docs_search', parameters: { path: 'hidden.txt' } },
        },
      }),
      JSON.stringify({
        event: 'step_update',
        step_update: { step_index: 4, step_type: 'agent_response', state: 'DONE' },
      }),
      JSON.stringify({
        event: 'result',
        result: {
          conversation_id: 'conv-stream',
          status: 'SUCCESS',
          response: 'streamed answer',
          num_turns: 2,
          usage: { input_tokens: 10, output_tokens: 5, cache_read_tokens: 0, total_tokens: 15 },
        },
      }),
    ];
    vi.useFakeTimers({ toFake: ['performance'] });
    let outcome;
    try {
      for (const line of lines) {
        vi.advanceTimersByTime(150);
        await stream.stdout(Buffer.from(`${line}\n`, 'utf8'));
      }
      outcome = await stream.finish();
    } finally {
      vi.useRealTimers();
    }
    const diag = stream.diagnostics('');
    expect(sessions).toEqual(['conv-stream']);
    expect(outcome.kind).toBe('success');
    if (outcome.kind === 'success') {
      expect(outcome.response.text).toBe('streamed answer');
      expect(outcome.response.permissionDenials).toBe(1);
    }
    expect(diag['model']).toBe('gemini-4-carbon-high');
    expect(diag['toolUses']).toBe(4);
    expect(diag['permissionDenials']).toBe(1);
    expect(diag['deniedTools']).toEqual(['run_command']);
    expect(diag['skippedLines']).toBe(1);
    expect(JSON.stringify(progress)).not.toContain(secretContent);
    expect(JSON.stringify(progress)).not.toContain('hidden.txt');
    expect(
      progress.some(
        (item) => item.summary.includes('write_file') && item.summary.includes('src/a.ts'),
      ),
    ).toBe(true);
    expect(progress.some((item) => item.kind === 'message')).toBe(true);
    expect(std.agy.command.regex('foo\\(bar\\)')).toBe('command(regex:foo\\(bar\\))');
  });
});

describe('Antigravity invocation planning, validation, and access controls', () => {
  it('plans closed text baseline and full typed flags with ephemeral 0600 files', async () => {
    const baseline = planInvocation({
      harness: 'agy',
      cwd: directory,
      options: { prompt: 'hello' },
      outputSchema: null,
    });
    expect(baseline.argv).toEqual([
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--disable-slash-commands',
      '--mode=default',
      '--settings',
      '<quiet-choir>/settings.json',
    ]);
    expect(baseline.artifacts).toEqual([
      expect.objectContaining({
        argument: 7,
        name: 'settings.json',
        placeholder: '<quiet-choir>/settings.json',
      }),
    ]);

    const prepared = await prepareInvocation({
      harness: 'agy',
      cwd: directory,
      options: {
        prompt: 'edit file',
        model: 'gemini-4-carbon-high',
        effort: 'high',
        mode: 'accept-edits',
        toolPermission: 'request-review',
        sandbox: true,
        permissions: { allow: ['read_file(*)', 'write_file(*)'], deny: ['command(*)'] },
        agent: 'reviewer',
        settings: { customFlag: true },
        addDirs: ['sub'],
        extraArgs: ['--verbose=true'],
      },
      outputSchema: {
        type: 'object',
        properties: { ok: { type: 'boolean' } },
        required: ['ok'],
        additionalProperties: false,
      },
    });
    const settingsPath = prepared.args[prepared.args.indexOf('--settings') + 1];
    const schemaPath = prepared.args[prepared.args.indexOf('--json-schema') + 1];
    expect(settingsPath).toBeTruthy();
    expect(schemaPath).toBeTruthy();
    if (!settingsPath || !schemaPath) return;
    expect(prepared.args).toEqual(
      expect.arrayContaining([
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json',
        '--disable-slash-commands',
        '--mode=accept-edits',
        '--sandbox',
        '--effort',
        'high',
        '--agent',
        'reviewer',
        '--add-dir',
        join(directory, 'sub'),
        '--model',
        'gemini-4-carbon-high',
        '--verbose=true',
      ]),
    );
    expect((await stat(settingsPath)).mode & 0o777).toBe(0o600);
    expect((await stat(schemaPath)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(settingsPath, 'utf8'))).toEqual({
      customFlag: true,
      toolPermission: 'request-review',
      permissions: { allow: ['read_file(*)', 'write_file(*)'], deny: ['command(*)'] },
    });
    expect(JSON.parse(await readFile(schemaPath, 'utf8'))).toMatchObject({ type: 'object' });
    await prepared.dispose();
    await expect(stat(settingsPath)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(stat(schemaPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects bypass modes, owned extraArgs, owned settings keys, and malformed permissions', () => {
    expect(() => {
      validateAgentOptions('agy', { prompt: 'x', toolPermission: 'always-proceed' as never });
    }).toThrow();
    for (const flag of [
      '--dangerously-skip-permissions',
      '--dangerously-allow-all',
      '--mode=auto',
      '--settings=/tmp/x.json',
      '--sandbox',
      '--output-format=json',
      '--input-format=text',
      '--json-schema={}',
      '--disable-slash-commands',
      '--model=x',
      '--effort=low',
      '--agent=foo',
      '-p',
      'positional',
    ])
      expect(() => {
        validateAgentOptions('agy', { prompt: 'x', extraArgs: [flag] });
      }, flag).toThrow();

    for (const key of [
      'model',
      'effort',
      'mode',
      'sandbox',
      'agent',
      'permissions',
      'toolPermission',
      'env',
    ])
      expect(() => {
        validateAgentOptions('agy', { prompt: 'x', settings: { [key]: 'x' } });
      }, key).toThrow(/owned by typed/u);

    expect(() => {
      validateAgentOptions('agy', { prompt: 'x', settings: { nested: 'always-proceed' } });
    }).toThrow(/Bypass permission/u);

    for (const bad of ['read_file', ' read_file(*)', 'read_file()', 'read_file(\n)'])
      expect(() => {
        validateAgentOptions('agy', { prompt: 'x', permissions: { deny: [bad] } });
      }, bad).toThrow(/Invalid agy permissions/u);
  });

  it('classifies agy access conservatively, redacts settings in manifests, and pins grant digests', () => {
    const allDenied = [...agyTextDeniedPermissions];
    expect(
      controlAccess('agy', {
        mode: 'default',
        toolPermission: 'strict',
        permissions: { deny: allDenied },
      }),
    ).toBe('none');
    expect(
      controlAccess('agy', {
        mode: 'default',
        toolPermission: 'strict',
        permissions: {
          allow: ['read_file(*)'],
          deny: allDenied.filter((r) => r !== 'read_file(*)'),
        },
      }),
    ).toBe('read');
    expect(
      controlAccess('agy', {
        mode: 'default',
        toolPermission: 'strict',
        permissions: { deny: allDenied },
        addDirs: ['/tmp'],
      }),
    ).toBe('read');
    expect(
      controlAccess('agy', {
        mode: 'accept-edits',
        toolPermission: 'request-review',
        permissions: {
          allow: ['read_file(*)', 'write_file(*)'],
          deny: ['command(*)', 'read_url(*)', 'execute_url(*)', 'download_url(*)', 'mcp(*)'],
        },
      }),
    ).toBe('write');
    // Un-denied write_file(*) is still write even if read_file(*) is denied.
    expect(
      controlAccess('agy', {
        mode: 'default',
        toolPermission: 'strict',
        permissions: {
          deny: [
            'read_file(*)',
            'command(*)',
            'read_url(*)',
            'execute_url(*)',
            'download_url(*)',
            'mcp(*)',
          ],
        },
      }),
    ).toBe('write');
    for (const execOpts of [
      { mode: 'auto' as const, permissions: { deny: allDenied } },
      { toolPermission: 'proceed-in-sandbox' as const, permissions: { deny: allDenied } },
      { permissions: { deny: ['write_file(*)'] } },
      { permissions: { allow: ['command(git status)'], deny: allDenied } },
      { isolation: 'inherit' as const, permissions: { deny: allDenied } },
      { agent: 'custom', permissions: { deny: allDenied } },
      { settings: { a: 1 }, permissions: { deny: allDenied } },
      { extraArgs: ['--foo=bar'], permissions: { deny: allDenied } },
      { env: { FOO: '1' }, permissions: { deny: allDenied } },
    ] as Partial<AgyOptions>[])
      expect(controlAccess('agy', execOpts), JSON.stringify(execOpts)).toBe('exec');

    // defineRoster's DeepReadonlyOption recurses through JsonValue in settings (TS2589), so hide
    // settings from the static entry type while preserving it at runtime.
    const SecretAgy = {
      ...std.agy.Edit,
      settings: { customSecretKey: 'never-show-in-manifest' },
      env: { AGY_TOKEN: 'secret-token' },
    } as typeof std.agy.Edit;
    const workflow = defineWorkflow({
      name: 'agy-manifest',
      version: '1',
      input: z.null(),
      output: z.null(),
      roster: defineRoster({ SecretAgy }),
      run: () => Promise.resolve(null),
    });
    const pub = capabilityManifest(workflow);
    expect(pub.profiles['SecretAgy']?.access).toBe('exec');
    expect(pub.profiles['SecretAgy']?.agy).not.toHaveProperty('settings');
    expect(pub.profiles['SecretAgy']?.agy).not.toHaveProperty('env');
    expect(pub.profiles['SecretAgy']?.redacted?.agy?.settings).toMatchObject({
      keys: ['customSecretKey'],
    });
    expect(JSON.stringify(pub)).not.toContain('never-show-in-manifest');
    expect(JSON.stringify(pub)).not.toContain('secret-token');

    const r1 = resolveCapabilities({
      roster: defineRoster({ A: std.agy.ReadOnly }),
    }).profiles['A'];
    const r2 = resolveCapabilities({
      roster: defineRoster({ A: std.agy.Edit }),
    }).profiles['A'];
    if (!r1 || !r2) throw new Error('Expected resolved agy profiles');
    expect(profileGrantDigest(r1)).not.toBe(profileGrantDigest(r2));
  });

  it('scrubs Antigravity session variables while preserving Gemini/Google Cloud vars', () => {
    const host = {
      ANTIGRAVITY_SESSION_ID: 's1',
      ANTIGRAVITY_CONVERSATION_ID: 'c1',
      AGY_SESSION_ID: 's2',
      AGY_CONVERSATION_ID: 'c2',
      ANTIGRAVITY_INTERNAL_PORT: '9999',
      AGY_INTERNAL_TOKEN: 'tok',
      GEMINI_API_KEY: 'gk',
      GOOGLE_CLOUD_PROJECT: 'proj',
      GOOGLE_API_KEY: 'ak',
      AGY_CLI_MAC_OPTION_AS_ALT: '1',
      PATH: '/usr/bin',
    };
    const scrubbed = childEnvironment(undefined, undefined, host);
    for (const removed of [
      'ANTIGRAVITY_SESSION_ID',
      'ANTIGRAVITY_CONVERSATION_ID',
      'AGY_SESSION_ID',
      'AGY_CONVERSATION_ID',
      'ANTIGRAVITY_INTERNAL_PORT',
      'AGY_INTERNAL_TOKEN',
    ]) {
      expect(scrubbed.env).not.toHaveProperty(removed);
      expect(scrubbed.summary.scrubbed).toContain(removed);
    }
    expect(scrubbed.env['GEMINI_API_KEY']).toBe('gk');
    expect(scrubbed.env['GOOGLE_CLOUD_PROJECT']).toBe('proj');
    expect(scrubbed.env['GOOGLE_API_KEY']).toBe('ak');
    expect(scrubbed.env['AGY_CLI_MAC_OPTION_AS_ALT']).toBe('1');
    expect(scrubbed.summary.variables).toEqual(
      expect.arrayContaining([
        'AGY_CLI_MAC_OPTION_AS_ALT',
        'GEMINI_API_KEY',
        'GOOGLE_API_KEY',
        'GOOGLE_CLOUD_PROJECT',
      ]),
    );
  });
});

describe('Antigravity ambient instruction discovery', () => {
  it('detects user and project instruction, rule, and skill files by path and digest only', async () => {
    const home = join(directory, 'home');
    const repo = join(directory, 'repo');
    const nested = join(repo, 'packages', 'sub');
    await mkdir(join(home, '.gemini', 'config', 'rules'), { recursive: true });
    await mkdir(join(home, '.gemini', 'skills', 'user-skill'), { recursive: true });
    await mkdir(join(home, '.agents', 'skills', 'shared-skill'), { recursive: true });
    await mkdir(join(repo, '.git'), { recursive: true });
    await mkdir(join(repo, '.agents', 'rules'), { recursive: true });
    await mkdir(join(repo, '.agent', 'rules'), { recursive: true });
    await mkdir(join(repo, '.agents', 'skills', 'proj-skill'), { recursive: true });
    await mkdir(nested, { recursive: true });

    const userGemini = join(home, '.gemini', 'GEMINI.md');
    const userRule = join(home, '.gemini', 'config', 'rules', '01-style.md');
    const userSkill = join(home, '.gemini', 'skills', 'user-skill', 'SKILL.md');
    const projGemini = join(repo, 'GEMINI.md');
    const projRuleA = join(repo, '.agents', 'rules', 'a.md');
    const projRuleB = join(repo, '.agent', 'rules', 'b.md');
    const projSkill = join(repo, '.agents', 'skills', 'proj-skill', 'SKILL.md');
    const subAgents = join(nested, 'AGENTS.md');

    await writeFile(userGemini, 'USER_SECRET_TEXT');
    await writeFile(userRule, 'user rule');
    await writeFile(userSkill, '# skill');
    await writeFile(projGemini, 'project gemini');
    await writeFile(projRuleA, 'rule a');
    await writeFile(projRuleB, 'rule b');
    await writeFile(projSkill, '# proj skill');
    await writeFile(subAgents, 'sub agents');

    const user = await detectAgyUserInstructionSources({ cwd: nested, home });
    expect(user.sources).toEqual(
      expect.arrayContaining([
        {
          scope: 'user',
          kind: 'gemini-md',
          path: userGemini,
          sha256: createHash('sha256').update('USER_SECRET_TEXT').digest('hex'),
        },
        expect.objectContaining({ scope: 'user', kind: 'rule', path: userRule }),
        expect.objectContaining({ scope: 'user', kind: 'skill', path: userSkill }),
      ]),
    );
    const warn = agyInstructionWarning(user);
    expect(warn).toContain(userGemini);
    expect(warn).toContain('skill description file');
    expect(warn).not.toContain('USER_SECRET_TEXT');

    const project = await detectAgyProjectInstructionSources({ cwd: nested, home });
    expect(project.sources.map((s) => [s.kind, s.path])).toEqual([
      ['gemini-md', projGemini],
      ['rule', projRuleA],
      ['rule', projRuleB],
      ['skill', projSkill],
      ['agents', subAgents],
    ]);

    const both = await detectAgyInstructionSources({ cwd: nested, home });
    expect(both.sources.length).toBe(user.sources.length + project.sources.length);
  });
});

describe('Antigravity end-to-end workflow execution, grants, delegation, rehearsal, and lint', () => {
  it('runs ctx.agy text, object, value, and roster calls through fake-agy and replays without re-running', async () => {
    const fakeLog = join(directory, 'fake-agy.log');
    const cli = new CliHarness({ agyBinary: fakeAgyBinary });
    const workflow = defineWorkflow({
      name: 'agy-e2e',
      version: '1',
      input: z.null(),
      output: z.object({
        text: z.string(),
        answer: z.string(),
        rostered: z.string(),
      }),
      roster: defineRoster({
        Reviewer: std.roles.AgyReviewer,
      }),
      async run(ctx) {
        const t = await ctx.agy.text('ask-text', {
          prompt: 'say hello',
          env: { QUIET_CHOIR_FAKE_LOG: fakeLog },
        });
        const obj = await ctx.agy.object('ask-obj', {
          prompt: 'give answer',
          schema: z.object({ answer: z.string() }),
          env: { QUIET_CHOIR_FAKE_LOG: fakeLog },
        });
        const rostered = await ctx.roster.Reviewer.value('ask-roster', {
          prompt: 'review this',
        });
        return { text: t.output, answer: obj.output.answer, rostered };
      },
    });

    const first = await runWorkflow(workflow, {
      stateDir,
      cwd: directory,
      runId: 'agy-run',
      input: null,
      harness: cli,
    });
    expect(first.status).toBe('completed');
    if (first.status !== 'completed') return;
    expect(first.output).toEqual({
      text: 'hello from captured agy',
      answer: 'captured answer',
      rostered: 'hello from captured agy',
    });

    const logged = (await readFile(fakeLog, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { harness: string; stdin: string; schema: unknown });
    expect(logged).toHaveLength(2);
    expect(logged[0]?.harness).toBe('agy');
    expect(JSON.parse(logged[0]?.stdin ?? '{}')).toEqual({
      event: 'user',
      message: { content: 'say hello' },
    });
    expect(logged[1]?.schema).toMatchObject({ type: 'object', required: ['answer'] });

    // Resume replays completed steps with no further harness invocations.
    const resumed = await runWorkflow(workflow, {
      stateDir,
      cwd: directory,
      runId: 'agy-run',
      input: null,
      resume: true,
    });
    expect(resumed.status).toBe('completed');
    const saved = await readRun({ stateDir, runId: 'agy-run' });
    expect(saved.harnesses?.['agy']?.version).toBe('1.6.1');
  });

  it('enforces onPermissionDenied fail, strictProfiles, requireGrants, and child delegation ceilings', async () => {
    const denyingBin = await createFakeBinary(
      'fake-agy-deny',
      `
      for await (const _ of process.stdin) {}
      process.stdout.write(JSON.stringify({event:'init',init:{conversation_id:'c-deny',model:'m'}}) + '\\n');
      process.stdout.write(JSON.stringify({event:'step_update',step_update:{step_index:0,step_type:'tool',state:'DONE',tool_info:{tool_name:'run_command',error:{type:'PERMISSION_DENIED',message:'denied by policy'}}}}) + '\\n');
      process.stdout.write(JSON.stringify({event:'result',result:{conversation_id:'c-deny',status:'SUCCESS',response:'ok'}}) + '\\n');
      `,
    );
    try {
      const adapter = new AgyAdapter({ binary: denyingBin.path, killGraceMs: 25 });
      const failWorkflow = defineWorkflow({
        name: 'agy-deny-fail',
        version: '1',
        input: z.null(),
        output: z.string(),
        async run(ctx) {
          return (
            await ctx.agy.text('call', {
              prompt: 'try command',
              onPermissionDenied: 'fail',
            })
          ).output;
        },
      });
      await expect(
        runWorkflow(failWorkflow, {
          stateDir,
          cwd: directory,
          runId: 'deny-fail',
          input: null,
          adapters: { agy: adapter },
        }),
      ).rejects.toThrow(/permission denials/iu);
    } finally {
      await denyingBin.dispose();
    }

    // strictProfiles rejects call-site agy capabilities.
    const strictWorkflow = defineWorkflow({
      name: 'agy-strict',
      version: '1',
      input: z.null(),
      output: z.string(),
      strictProfiles: true,
      async run(ctx) {
        const raw = { prompt: 'x', sandbox: true } as { prompt: string };
        return (await ctx.agy.text('raw', raw)).output;
      },
    });
    await expect(
      runWorkflow(strictWorkflow, {
        stateDir,
        cwd: directory,
        runId: 'agy-strict',
        input: null,
        harness: new CliHarness({ agyBinary: fakeAgyBinary }),
      }),
    ).rejects.toThrow(/strictProfiles forbids call-site sandbox/u);

    // requireGrants blocks AgyEditor until granted.
    const grantWorkflow = defineWorkflow({
      name: 'agy-grants',
      version: '1',
      input: z.null(),
      output: z.string(),
      requireGrants: true,
      roster: defineRoster({ Editor: std.roles.AgyEditor }),
      async run(ctx) {
        return ctx.roster.Editor.value('edit', { prompt: 'edit' });
      },
    });
    await expect(
      runWorkflow(grantWorkflow, {
        stateDir,
        cwd: directory,
        runId: 'agy-grant-denied',
        input: null,
        harness: new CliHarness({ agyBinary: fakeAgyBinary }),
      }),
    ).rejects.toThrow(/grant/iu);

    const granted = await runWorkflow(grantWorkflow, {
      stateDir,
      cwd: directory,
      runId: 'agy-grant-ok',
      input: null,
      grants: ['Editor'],
      harness: new CliHarness({ agyBinary: fakeAgyBinary }),
    });
    expect(granted.status).toBe('completed');

    // Child delegation: widening agy from ReadOnly to Edit is refused; narrowing Edit to ReadOnly passes.
    const editChild = defineWorkflow({
      name: 'agy-edit-child',
      version: '1',
      input: z.null(),
      output: z.string(),
      roster: defineRoster({ Worker: std.roles.AgyEditor }),
      async run(ctx) {
        return ctx.roster.Worker.value('work', { prompt: 'edit' });
      },
    });
    const readChild = defineWorkflow({
      name: 'agy-read-child',
      version: '1',
      input: z.null(),
      output: z.string(),
      roster: defineRoster({ Worker: std.roles.AgyReader }),
      async run(ctx) {
        return ctx.roster.Worker.value('work', { prompt: 'read' });
      },
    });
    const wideningParent = defineWorkflow({
      name: 'agy-widening-parent',
      version: '1',
      input: z.null(),
      output: z.string(),
      requireGrants: true,
      roster: defineRoster({ Reader: std.roles.AgyReader }),
      children: [editChild],
      async run(ctx) {
        return ctx.workflow('child', editChild, null, {
          profiles: { Worker: 'Reader' },
        });
      },
    });
    await expect(
      runWorkflow(wideningParent, {
        stateDir,
        cwd: directory,
        runId: 'agy-widen',
        input: null,
        harness: new CliHarness({ agyBinary: fakeAgyBinary }),
      }),
    ).rejects.toThrow(/exceeds/iu);

    const narrowingParent = defineWorkflow({
      name: 'agy-narrowing-parent',
      version: '1',
      input: z.null(),
      output: z.string(),
      requireGrants: true,
      roster: defineRoster({ Editor: std.roles.AgyEditor }),
      children: [readChild],
      async run(ctx) {
        return ctx.workflow('child', readChild, null, {
          profiles: { Worker: 'Editor' },
        });
      },
    });
    const narrowed = await runWorkflow(narrowingParent, {
      stateDir,
      cwd: directory,
      runId: 'agy-narrow',
      input: null,
      grants: ['Editor'],
      harness: new CliHarness({ agyBinary: fakeAgyBinary }),
    });
    expect(narrowed.status).toBe('completed');
  });

  it('plans agy calls in RehearsalHarness and flags ctx.agy constant IDs in durability lint', async () => {
    const rehearsal = new RehearsalHarness({ kind: 'cli', config: {} });
    const workflow = defineWorkflow({
      name: 'agy-rehearse',
      version: '1',
      input: z.null(),
      output: z.object({ summary: z.string() }),
      async run(ctx) {
        return ctx.agy.value('summarize', {
          prompt: 'summarize',
          effort: 'medium',
          schema: z.object({ summary: z.string() }),
        });
      },
    });
    const result = await runWorkflow(workflow, {
      stateDir,
      cwd: directory,
      runId: 'agy-dry',
      input: null,
      harness: rehearsal,
    });
    expect(result.status).toBe('completed');
    const report = rehearsal.report(result);
    expect(report.harnessCounts['agy']).toBe(1);
    expect(report.calls[0]?.plan?.argv).toEqual(
      expect.arrayContaining([
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json',
        '--disable-slash-commands',
        '--mode=default',
        '--effort',
        'medium',
      ]),
    );

    // Durability lint detects constant step ID on ctx.agy inside a loop (QC005).
    const workflowFile = join(directory, 'loop.workflow.mts');
    await writeFile(
      workflowFile,
      `
import { defineWorkflow, z } from ${JSON.stringify(join(projectRoot, 'src/index.js'))};
export default defineWorkflow({
  name: 'agy-loop',
  version: '1',
  input: z.array(z.string()),
  output: z.null(),
  async run(ctx, items) {
    for (const item of items) {
      await ctx.agy.text('fixed-id', { prompt: item });
    }
    return null;
  },
});
`,
    );
    const built = configuredProgram([workflowFile], join(projectRoot, 'tsconfig.json'));
    expect('program' in built).toBe(true);
    if (!('program' in built)) return;
    expect(built.diagnostics().map((d) => d.messageText)).toEqual([]);
    const findings = lintDurability(built.program);
    expect(findings.some((finding) => finding.rule === 'QC005')).toBe(true);
  }, 60_000);
});
