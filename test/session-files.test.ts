// What the conversations of Claude Code and Codex say about usage, and the databases of a Codex call
// that keeps its conversation (#23, ADR 0074).
import { mkdir, readdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect } from 'vitest';
import { planInvocation, prepareInvocation } from '../src/harnesses/invocation.js';
import { CodexProtocol, parseClaude, ClaudeProtocol } from '../src/harnesses/protocol.js';
import {
  codexUsageSince,
  earlierTotals,
  prepareCodexDatabases,
} from '../src/harnesses/session-files.js';
import { it } from './setup/state-dir.js';

const jsonl = (...lines: unknown[]) => lines.map((line) => `${JSON.stringify(line)}\n`).join('');
const counts = (inputTokens: number, outputTokens: number, costUSD: number) => ({
  inputTokens,
  outputTokens,
  cacheReadInputTokens: 0,
  cacheCreationInputTokens: 0,
  costUSD,
});

describe('a continued conversation of Claude Code', () => {
  const result = (total: number, models: object, extra: object = {}) => ({
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: 'x',
    session_id: 's',
    total_cost_usd: total,
    modelUsage: models,
    ...extra,
  });
  const usageOf = (events: object[], earlier: Awaited<ReturnType<typeof earlierTotals>>) => {
    const protocol = new ClaudeProtocol(false, null, earlier);
    for (const event of events) protocol.feed(event as Record<string, unknown>);
    return protocol.usage;
  };

  it('counts only its own share, from what the conversation had saved', async ({ cwd }) => {
    const path = join(cwd, 'x.jsonl');
    await writeFile(
      path,
      `${jsonl(
        { type: 'cost-state', totalCostUSD: 1, modelUsage: { opus: counts(5, 5, 1) } },
        { type: 'assistant', text: 'the words "cost-state" and "modelUsage"' },
        {
          type: 'cost-state',
          totalCostUSD: 3.1,
          modelUsage: { opus: counts(30, 10, 3), haiku: counts(1, 1, 0.1) },
        },
      )}{"type":"cost-state","totalCostUSD":9`,
    );
    const earlier = await earlierTotals('claude', path);
    const models = { opus: counts(100, 20, 3.3), haiku: counts(1, 1, 0.1) };
    const usage = usageOf([result(3.4, models)], earlier);
    expect(usage).toMatchObject({
      inputTokens: 70,
      outputTokens: 10,
      costUsd: 0.3,
      // The second model answered only in the session before.
      byModel: { opus: { uncachedInput: 70, output: 10, costUsd: 0.3 } },
      model: { effective: ['opus'] },
      reported: { total_cost_usd: 3.4, earlier: { costUsd: 3.1 } },
    });
    // Without a saved total, such as after SIGKILL, the program's next total leaves it out as well.
    await writeFile(path, jsonl({ type: 'user' }));
    expect(
      usageOf([result(0.3, { opus: counts(7, 1, 0.3) })], await earlierTotals('claude', path)),
    ).toMatchObject({ inputTokens: 7, outputTokens: 1, costUsd: 0.3 });
  });

  it('trusts what a newer version says about the session itself, over several results', () => {
    // The file says something else, as it would if a later version moved the total elsewhere.
    const earlier = { counts: {}, costUsd: 0 };
    const own = (models: object) => ({ model_usage_since_last_result: models });
    expect(
      usageOf(
        [
          result(3.5, { opus: counts(100, 20, 3.5) }, own({ opus: counts(60, 5, 0.5) })),
          result(3.6, { opus: counts(110, 21, 3.6) }, own({ opus: counts(10, 1, 0.1) })),
        ],
        earlier,
      ),
    ).toMatchObject({ inputTokens: 70, outputTokens: 6, costUsd: 0.6 });
  });

  it('changes nothing for a new session', () => {
    const line = JSON.stringify(
      result(3.5, { opus: counts(100, 20, 3.5) }, { model_usage_since_last_result: {} }),
    );
    const parsed = parseClaude(line, false);
    expect(parsed).toMatchObject({ response: { usage: { inputTokens: 100, costUsd: 3.5 } } });
    expect(JSON.stringify(parsed)).not.toContain('earlier');
  });
});

describe('a conversation of Codex', () => {
  const count = (minute: number, input: number, output: number) => ({
    timestamp: `2026-12-24T10:0${String(minute)}:00.000Z`,
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: {
        total_token_usage: { input_tokens: input, cached_input_tokens: 2, output_tokens: output },
      },
    },
  });

  it('says what each session used, also a killed one', async ({ cwd }) => {
    const path = join(cwd, 'x.jsonl');
    await writeFile(
      path,
      `${jsonl(
        count(1, 10, 1),
        count(2, 30, 3),
        // A notice about the plan's limits has no totals.
        { ...count(3, 0, 0), payload: { type: 'token_count', info: null } },
        count(5, 70, 9),
      )}{"timestamp":"2026-12-24T10:06`,
    );
    const since = (minute: number) =>
      codexUsageSince(path, `2026-12-24T10:0${String(minute)}:30.000Z`, 'gpt-5.5');
    expect(await since(0)).toMatchObject({ inputTokens: 70, outputTokens: 9 });
    expect(await since(4)).toMatchObject({
      inputTokens: 40,
      outputTokens: 6,
      tokens: { cacheRead: 0 },
      model: { requested: 'gpt-5.5' },
    });
    // No request ended since then, so what it used is not known.
    expect(await since(5)).toBeNull();

    const protocol = new CodexProtocol(null, true, await earlierTotals('codex', path));
    protocol.feed({ type: 'turn.completed', usage: { input_tokens: 75, output_tokens: 10 } });
    expect(protocol.usage).toMatchObject({ inputTokens: 5, outputTokens: 1 });
  });
});

describe('the arguments of a call that keeps its conversation', () => {
  const codex = (options: object = {}) => ({
    harness: 'codex' as const,
    cwd: '/tmp',
    outputSchema: null,
    options: { prompt: 'x', ...options },
  });
  const continueFrom = { sessionId: 'thread-1234', message: 'go on', path: '/x' };

  it("let the call's own configuration win, and leave out images that Codex has already", () => {
    const image = { sha256: 'x', base64: Buffer.from([0x89]).toString('base64') };
    const request = {
      ...codex({ images: ['a.png'], config: { 'features.memories': true } }),
      imageAttachments: [image],
    };
    const first = planInvocation(request, null, undefined, { keepSession: true });
    expect(first.argv.indexOf('features.memories=false')).toBeLessThan(
      first.argv.indexOf('features.memories=true'),
    );
    expect(first.artifacts).toHaveLength(1);
    const next = planInvocation(request, null, undefined, { keepSession: true, continueFrom });
    expect(next.artifacts).toEqual([]);
    expect(next.argv.slice(-3)).toEqual(['resume', 'thread-1234', '-']);
    // Without it, nothing differs from before.
    const { argv, codexDatabases } = planInvocation(codex());
    expect(argv).toContain('--ephemeral');
    expect(argv.join(' ')).not.toMatch(/memories|sqlite_home|resume/u);
    expect(codexDatabases).toBeUndefined();
  });

  it("give Codex its own databases, with a copy of the user's index that goes with the call", async ({
    cwd,
  }) => {
    const user = join(cwd, 'user');
    await mkdir(user);
    const index = new DatabaseSync(join(user, 'state_5.sqlite'));
    index.exec('CREATE TABLE threads (id TEXT)');
    index.exec("INSERT INTO threads VALUES ('known')");
    index.close();
    await writeFile(join(user, 'thread_history_1.sqlite'), 'text of other conversations');
    const own = join(cwd, 'own');
    await prepareCodexDatabases(own, user);
    // Not the one that repeats the conversations.
    expect((await readdir(own)).filter((name) => !/-(?:shm|wal)$/u.test(name))).toEqual([
      'state_5.sqlite',
    ]);
    expect((await stat(own)).mode & 0o777).toBe(0o700);
    const copy = new DatabaseSync(join(own, 'state_5.sqlite'), { readOnly: true });
    expect(copy.prepare('SELECT id FROM threads').all()).toEqual([{ id: 'known' }]);
    copy.close();
    // One that cannot be read costs time, and no more.
    await writeFile(join(user, 'state_6.sqlite'), 'no database');
    await prepareCodexDatabases(join(cwd, 'again'), user);
    await prepareCodexDatabases(join(cwd, 'none'), join(cwd, 'missing'));
    expect(await readdir(join(cwd, 'none'))).toEqual([]);
  });

  it('do not reach the probe of the doctor, whose conversation nobody continues', async () => {
    const invocation = await prepareInvocation(codex());
    expect(invocation.args).toContain('--ephemeral');
    expect(invocation.args.join(' ')).not.toContain('sqlite_home');
    await invocation.dispose();
  });
});
