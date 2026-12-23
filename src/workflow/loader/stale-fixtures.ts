import type { FixtureHarness } from '../../harnesses/fixture.js';
import type { FixtureProcessRunner } from '../../harnesses/fixture-exec.js';

/** Most rules or entries one warning of a real run names; a dry run's report names them all. */
const NAMED_RULES = 10;

/** The warning for exec rules that matched no command, or nothing without any. @internal */
export function staleExecWarning(rules: readonly string[]): string[] {
  return rules.length === 0
    ? []
    : [
        `Exec fixture rules ${rules.join(', ')} matched no command; check their step, argvPrefix, op, digests, occurrence and call. Rules for steps replayed from a checkpoint are always stale.`,
      ];
}

/**
 * The warning for decision entries that answered no attempt, or nothing without any. `alsoStale`
 * extends what the last sentence says is always stale. @internal
 */
export function staleDecisionWarning(entries: readonly string[], alsoStale = ''): string[] {
  return entries.length === 0
    ? []
    : [
        `Decision fixture entries ${entries.join(', ')} answered no decision; check their step IDs, which must be exact and fully qualified. Entries for steps replayed from a checkpoint${alsoStale} are always stale.`,
      ];
}

/** The warning for agent rules that matched no call, or nothing without any. @internal */
export function staleCallWarning(rules: readonly string[]): string[] {
  return rules.length === 0
    ? []
    : [
        `Agent fixture rules ${rules.join(', ')} matched no call; check their step, harness and attempt. Rules for steps replayed from a checkpoint are always stale.`,
      ];
}

/** An agent rule by its index in its own file, after the harness name of a named file. @internal */
export function callRuleName({
  harness,
  index,
}: {
  readonly harness: string | null;
  readonly index: number;
}): string {
  return harness === null ? String(index) : `${harness}:${String(index)}`;
}

/** What answers a real run from fixture files; the counts of used rules live in each. @internal */
export interface RunFixtures {
  /** The global `--harness fixture:FILE`. */
  readonly global?: FixtureHarness | undefined;
  /** Each `--harness NAME=fixture:FILE`. */
  readonly named: ReadonlyMap<string, FixtureHarness>;
  /** The global file's exec rules. */
  readonly exec?: FixtureProcessRunner | undefined;
}

/**
 * Warnings for the fixture rules a completed real run left unused, at most one per kind of rule. An
 * agent rule is named with its filters, because no report beside the warning lists the rules. A run
 * that suspended counts only the rules its last process used. @internal
 */
export function staleFixtureWarnings({ global, named, exec }: RunFixtures): string[] {
  const calls = [
    ...[...named].map(([harness, fixture]) => ({ harness, fixture })),
    ...(global === undefined ? [] : [{ harness: null, fixture: global }]),
  ].flatMap(({ harness, fixture }) =>
    fixture.staleCalls().map(({ fixture: rule, index }) => {
      const filters = [
        `step ${rule.step}`,
        ...(rule.harness === undefined ? [] : [`harness ${rule.harness}`]),
        ...(rule.attempt === undefined ? [] : [`attempt ${String(rule.attempt)}`]),
      ];
      return `${callRuleName({ harness, index })} (${filters.join(', ')})`;
    }),
  );
  return [
    ...staleExecWarning(bounded((exec?.stale() ?? []).map(String))),
    ...staleDecisionWarning(bounded(global?.staleDecisions() ?? [])),
    ...staleCallWarning(bounded(calls)),
  ];
}

/** The first {@link NAMED_RULES} names and how many more there are. */
function bounded(names: readonly string[]): readonly string[] {
  return names.length <= NAMED_RULES
    ? names
    : [...names.slice(0, NAMED_RULES), `and ${String(names.length - NAMED_RULES)} more`];
}
