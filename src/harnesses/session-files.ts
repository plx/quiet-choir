import { createReadStream } from 'node:fs';
import { mkdir, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { AgentUsage, JsonValue, SessionFiles } from '../harness-kit.js';
import { codexUsage } from './usage.js';

/*
 * The conversations that Claude Code and Codex keep on disk, for a call that a later attempt may
 * continue (ADR 0074). Neither program documents the format of its files. `npm run
 * test:contract:report` checks what is read here against the installed programs.
 */

/** One line of a conversation. */
export interface SessionLine {
  readonly type: unknown;
  readonly timestamp: unknown;
  /** The whole line. */
  readonly data: Record<string, unknown>;
  /** Codex puts the content of every line here; empty for a line without it. */
  readonly payload: Record<string, unknown>;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** The lines of a conversation that mention one of `names` as a JSON string, in order. @internal */
export async function sessionLines(path: string, names: readonly string[]): Promise<SessionLine[]> {
  const marks = names.map((name) => `"${name}"`);
  const lines: SessionLine[] = [];
  const input = createReadStream(path, 'utf8');
  try {
    for await (const text of createInterface({ input, crlfDelay: Infinity })) {
      if (!marks.some((mark) => text.includes(mark))) continue;
      try {
        const data = record(JSON.parse(text));
        if (data)
          lines.push({
            type: data['type'],
            timestamp: data['timestamp'],
            data,
            payload: record(data['payload']) ?? {},
          });
      } catch {
        // A program that was stopped leaves half a line.
      }
    }
  } finally {
    input.destroy();
  }
  return lines;
}

/** The last token totals in these lines of a Codex conversation, or undefined. @internal */
export function tokenTotals(lines: readonly SessionLine[]): Record<string, unknown> | undefined {
  const info = lines
    .map(({ payload }) => record(payload['info']))
    .findLast((value) => value !== undefined);
  return record(info?.['total_token_usage']);
}

/** Where Claude Code keeps a conversation, and what else it keeps for each session. @internal */
export function claudeSessionFiles(configDirectory: string): SessionFiles {
  return {
    directory: configDirectory,
    patterns: [
      'projects/*/{session}.jsonl',
      'projects/*/{session}',
      'tasks/{session}',
      'session-env/{session}',
    ],
  };
}

/** Where Codex keeps a conversation, and those of its subagents, each with an ID of its own. @internal */
export function codexSessionFiles(home: string): SessionFiles {
  return {
    directory: home,
    patterns: ['sessions/*/*/*/rollout-*-{session}.jsonl', 'sessions/*/*/*/rollout-*.jsonl'],
  };
}

/** What a conversation had cost before a new session went on with it, as its program counts it. */
export interface EarlierTotals {
  /** Claude Code's `modelUsage`, or Codex's token totals. */
  readonly counts: Readonly<Record<string, JsonValue>>;
  /** Claude Code's cost in dollars; absent for Codex. */
  readonly costUsd?: number;
}

/**
 * What the program counted in a conversation so far. Both report a running total when they continue
 * one. Claude Code saves its total when a session ends, so that of a killed session is missing here
 * and in its next total alike. Codex saves its total after every request.
 * @internal
 */
export async function earlierTotals(
  harness: 'claude' | 'codex',
  path: string,
): Promise<EarlierTotals> {
  if (harness === 'codex')
    return {
      counts: (tokenTotals(await sessionLines(path, ['token_count'])) ?? {}) as Record<
        string,
        JsonValue
      >,
    };
  const state = (await sessionLines(path, ['cost-state'])).findLast(
    ({ type }) => type === 'cost-state',
  )?.data;
  const cost = state?.['totalCostUSD'];
  return {
    counts: (record(state?.['modelUsage']) ?? {}) as Record<string, JsonValue>,
    costUsd: typeof cost === 'number' ? cost : 0,
  };
}

/**
 * What Codex used in the conversation at `path` since `since`: the last total minus the one before.
 * Null when no request ended since then. @internal
 */
export async function codexUsageSince(
  path: string,
  since: string,
  requested: string | null,
): Promise<AgentUsage | null> {
  const lines = await sessionLines(path, ['token_count']);
  const start = Date.parse(since);
  const earlier = lines.filter(({ timestamp }) => Date.parse(String(timestamp)) < start);
  const totals = tokenTotals(lines.slice(earlier.length));
  return totals === undefined
    ? null
    : codexUsage(totals, requested, {
        counts: (tokenTotals(earlier) ?? {}) as Record<string, JsonValue>,
      });
}

/** Codex's index of its conversations, whose number is the version of its layout. */
const threadIndex = /^state_\d+\.sqlite$/u;

/**
 * Create the folder for the databases of one Codex process, because their rows repeat the
 * conversation. A new index would make Codex read every conversation in its home first, which can
 * take more than a minute, so this one starts as a copy of the user's index. Without one, or when
 * it cannot be read, Codex starts slower and works the same. @internal
 */
export async function prepareCodexDatabases(
  directory: string,
  home: string | undefined,
): Promise<void> {
  await mkdir(directory, { mode: 0o700 });
  if (home === undefined) return;
  const names = await readdir(home).catch(() => []);
  for (const name of names.filter((entry) => threadIndex.test(entry)))
    try {
      // Loaded on use: most calls never need it.
      const { DatabaseSync, backup } = await import('node:sqlite');
      const source = new DatabaseSync(join(home, name), { readOnly: true });
      try {
        await backup(source, join(directory, name));
      } finally {
        source.close();
      }
    } catch {
      // Codex builds its own.
    }
}
