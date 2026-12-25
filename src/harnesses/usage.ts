import type { AgentUsage, JsonValue } from '../harness-kit.js';
import type { ModelUsage, TokenCounts } from '../harness-kit.js';
import { knownSum, measurement, normalizeUsage, usageObject } from '../harness-kit.js';
import type { EarlierTotals } from './session-files.js';

/** `total` without what `earlier` already counted. An unknown total stays unknown. */
function share(total: unknown, earlier: unknown): JsonValue {
  const all = measurement(total);
  // Costs are sums of fractions, so the difference has a tail of rounding errors.
  return all === null ? null : Number(Math.max(0, all - (measurement(earlier) ?? 0)).toFixed(10));
}

/** The counts of `total` without those of `earlier`, for the names that `total` has. */
function shares(total: Record<string, unknown>, earlier: unknown): Record<string, JsonValue> {
  const before = usageObject(earlier) ?? {};
  return Object.fromEntries(
    Object.entries(total).map(([name, count]) => [name, share(count, before[name])]),
  );
}

/** Whether a program that continued a conversation used a model again. */
const used = (counts: Record<string, JsonValue>): boolean =>
  Object.values(counts).some((count) => typeof count === 'number' && count > 0);

/**
 * What a continued Claude Code conversation had cost before this session, from the session's first
 * result: newer versions say there what the session itself used. Older ones do not, and then it is
 * what the conversation had `saved`. @internal
 */
export function claudeEarlier(
  result: Readonly<Record<string, unknown>>,
  saved: EarlierTotals,
): EarlierTotals {
  const own = usageObject(result['model_usage_since_last_result']);
  if (own === undefined) return saved;
  const cost = Object.values(own)
    .map((counts) => measurement(usageObject(counts)?.['costUSD']) ?? 0)
    .reduce((total, value) => total + value, 0);
  return {
    counts: Object.fromEntries(
      Object.entries(usageObject(result['modelUsage']) ?? {}).map(([name, counts]) => [
        name,
        shares(usageObject(counts) ?? {}, own[name]),
      ]),
    ),
    costUsd: measurement(share(result['total_cost_usd'], cost)) ?? 0,
  };
}

/**
 * Claude's top-level usage is not a session total; use modelUsage for token totals. In a continued
 * conversation both it and the cost are running totals, so `earlier` is taken off. @internal
 */
export function claudeUsage(
  raw: Record<string, unknown>,
  requested: string | null,
  earlier?: EarlierTotals,
): AgentUsage {
  const data =
    earlier === undefined
      ? raw
      : {
          ...raw,
          total_cost_usd: share(raw['total_cost_usd'], earlier.costUsd),
          modelUsage: Object.fromEntries(
            Object.entries(usageObject(raw['modelUsage']) ?? {})
              .map(
                ([name, counts]) =>
                  [name, shares(usageObject(counts) ?? {}, earlier.counts[name])] as const,
              )
              .filter(([, counts]) => used(counts)),
          ),
        };
  const models = usageObject(data['modelUsage']);
  const entries = Object.entries(models ?? {});
  const byModel: Record<string, ModelUsage> = Object.fromEntries(
    entries.map(([name, raw]) => {
      const value = usageObject(raw);
      return [
        name,
        {
          uncachedInput: measurement(value?.['inputTokens']),
          cacheRead: measurement(value?.['cacheReadInputTokens']),
          cacheWrite: measurement(value?.['cacheCreationInputTokens']),
          output: measurement(value?.['outputTokens']),
          reasoning: measurement(value?.['thinkingTokens']),
          costUsd: measurement(value?.['costUSD']),
        },
      ];
    }),
  );
  const all = Object.values(byModel);
  const sum = (key: keyof TokenCounts): number | null => knownSum(all.map((value) => value[key]));
  const tokens: TokenCounts = {
    uncachedInput: sum('uncachedInput'),
    cacheRead: sum('cacheRead'),
    cacheWrite: sum('cacheWrite'),
    output: sum('output'),
    reasoning: sum('reasoning'),
  };
  const costUsd = measurement(data['total_cost_usd']);
  return normalizeUsage({
    inputTokens: knownSum([tokens.uncachedInput, tokens.cacheRead, tokens.cacheWrite]),
    outputTokens: tokens.output,
    costUsd,
    tokens,
    byModel,
    model: { requested, effective: entries.length ? entries.map(([name]) => name) : null },
    reported: {
      usage: (raw['usage'] ?? null) as JsonValue,
      modelUsage: (raw['modelUsage'] ?? null) as JsonValue,
      total_cost_usd: (raw['total_cost_usd'] ?? null) as JsonValue,
      ...(earlier === undefined ? {} : { earlier: earlier as unknown as JsonValue }),
    },
  });
}

/**
 * Codex passes through Responses totals; preserve cache-write evidence without guessing a partition.
 * In a continued conversation they are running totals, so `earlier` is taken off. @internal
 */
export function codexUsage(
  raw: unknown,
  requested: string | null,
  earlier?: EarlierTotals,
): AgentUsage {
  const totals = usageObject(raw);
  const value = totals && earlier ? shares(totals, earlier.counts) : totals;
  const inputTokens = measurement(value?.['input_tokens']);
  const outputTokens = measurement(value?.['output_tokens']);
  return normalizeUsage({
    inputTokens,
    outputTokens,
    costUsd: null,
    tokens: {
      uncachedInput: null,
      cacheRead: measurement(value?.['cached_input_tokens']),
      cacheWrite: measurement(value?.['cache_write_input_tokens']),
      output: outputTokens,
      reasoning: measurement(value?.['reasoning_output_tokens']),
    },
    model: { requested, effective: null },
    reported: (totals && earlier
      ? { ...totals, earlier: earlier.counts }
      : (raw ?? null)) as JsonValue,
  });
}
