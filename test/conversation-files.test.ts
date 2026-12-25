// Which files of an agent program belong to one session, and what happens to them (#23, ADR 0074).
import { existsSync } from 'node:fs';
import { chmod, mkdir, readdir, stat, utimes, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { describe, expect } from 'vitest';
import type { AttemptRecord } from '../src/index.js';
import { claudeSessionFiles, codexSessionFiles } from '../src/harnesses/session-files.js';
import {
  conversationPath,
  conversationPaths,
  deleteConversation,
  keepPrivate,
} from '../src/workflow/runtime/conversation-files.js';
import { it } from './setup/state-dir.js';

const id = '11111111-2222-5333-8444-555555555555';
const other = '99999999-2222-5333-8444-555555555555';

function attempt(changes: Partial<AttemptRecord>): AttemptRecord {
  return {
    attempt: 1,
    sessionId: id,
    startedAt: new Date().toISOString(),
    ...changes,
  } as AttemptRecord;
}

/** Write files below `home`, and return a function that lists what is left of them. */
async function files(
  home: string,
  contents: Record<string, string>,
): Promise<() => Promise<string[]>> {
  for (const [name, text] of Object.entries(contents)) {
    await mkdir(dirname(join(home, name)), { recursive: true });
    await writeFile(join(home, name), text, { mode: 0o644 });
  }
  return async () =>
    (await readdir(home, { recursive: true, withFileTypes: true }))
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name).slice(home.length + 1))
      .sort();
}

const mode = async (path: string) => ((await stat(path)).mode & 0o777).toString(8);

describe('the files of a session', () => {
  it('are those of Claude Code that carry its ID, and no others', async ({ cwd }) => {
    const home = join(cwd, '.claude');
    const left = await files(home, {
      [`projects/-a/${id}.jsonl`]: 'main',
      [`projects/-a/${id}/tool-results/x.txt`]: 'long output',
      [`tasks/${id}/1.json`]: 'task',
      [`projects/-a/${other}.jsonl`]: id,
      [`projects/-b/${other}/x.txt`]: id,
      'settings.json': id,
    });
    const conversation = claudeSessionFiles(home);
    expect(await conversationPath(conversation, id)).toBe(join(home, `projects/-a/${id}.jsonl`));
    const own = attempt({ conversation });
    expect(await conversationPaths(own)).toHaveLength(3);
    await deleteConversation(own);
    expect(own).not.toHaveProperty('conversation');
    expect(await left()).toEqual([
      `projects/-a/${other}.jsonl`,
      `projects/-b/${other}/x.txt`,
      'settings.json',
    ]);
  });

  it("are the conversation of Codex and those of its subagents, but not a user's copy", async ({
    cwd,
  }) => {
    const home = join(cwd, '.codex');
    const line = (session: string, rest = '') =>
      `{"type":"session_meta","payload":{"session_id":"${session}"${rest}}}`;
    const day = 'sessions/2026/12/24';
    const names = {
      main: `${day}/rollout-2026-12-24T01-00-00-${id}.jsonl`,
      sub: `${day}/rollout-2026-12-24T01-01-00-aaaa.jsonl`,
      copy: `${day}/rollout-2026-12-24T01-02-00-bbbb.jsonl`,
      older: 'sessions/2026/12/01/rollout-2026-12-01T01-00-00-cccc.jsonl',
    };
    const left = await files(home, {
      [names.main]: line(id),
      [names.sub]: line(id, `,"parent_thread_id":"${id}"`),
      [names.copy]: line(other, `,"forked_from_id":"${id}"`),
      [names.older]: line(id),
    });
    // Nothing was added to this folder since the session began, so it is not searched by content.
    const before = new Date(Date.now() - 86_400_000);
    await utimes(join(home, dirname(names.older)), before, before);
    const own = attempt({ conversation: codexSessionFiles(home) });
    expect(await conversationPaths(own)).toEqual([names.main, names.sub].map((n) => join(home, n)));
    await deleteConversation(own);
    expect(await left()).toEqual([names.older, names.copy].sort());
  });

  it('are none for an ID or a pattern that could name something else', async ({ cwd }) => {
    const left = await files(cwd, { 'projects/a.jsonl': 'x', 'projects/b/x.txt': 'x' });
    const all = await left();
    for (const sessionId of ['*', '..', 'a/b', '', 'short', `${id}*`])
      await deleteConversation(
        attempt({ sessionId, conversation: { directory: cwd, patterns: ['projects/{session}'] } }),
      );
    for (const patterns of [
      ['../{session}'],
      [''],
      ['projects//{session}'],
      ['./x'],
      ['projects/*'],
    ])
      await deleteConversation(attempt({ conversation: { directory: cwd, patterns } }));
    await deleteConversation(
      attempt({ conversation: { directory: 'projects', patterns: ['{session}'] } }),
    );
    expect(await left()).toEqual(all);
    // A folder that does not exist, and an attempt that never named its session.
    expect(
      await conversationPaths(attempt({ conversation: claudeSessionFiles(join(cwd, 'none')) })),
    ).toEqual([]);
    expect(
      await conversationPaths(attempt({ sessionId: null, conversation: claudeSessionFiles(cwd) })),
    ).toEqual([]);
  });

  it('become private as soon as they are there, and those that come later at the end', async ({
    cwd,
  }) => {
    const main = join(cwd, 'sessions/2026/12/24', `rollout-1-${id}.jsonl`);
    const sub = join(dirname(main), 'rollout-2-sub.jsonl');
    const own = attempt({ sessionId: null, conversation: codexSessionFiles(cwd) });
    const ended = new AbortController();
    const watching = keepPrivate(own, ended.signal);
    await mkdir(dirname(main), { recursive: true });
    await writeFile(main, 'x');
    await chmod(main, 0o644);
    // The program names its session only now.
    own.sessionId = id;
    await expect.poll(() => mode(main)).toBe('600');
    await writeFile(sub, `{"payload":{"session_id":"${id}"}}`);
    await chmod(sub, 0o644);
    ended.abort();
    expect(await watching).toBeUndefined();
    expect(await mode(sub)).toBe('600');
    expect(existsSync(main)).toBe(true);
  });
});
