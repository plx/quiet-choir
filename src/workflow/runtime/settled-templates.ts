import type { RunRecord } from './record.js';

/** The IDs one saved outcome owns: a completed item of a settled map, or a settled child frame. */
interface OwnedWork {
  readonly steps: readonly string[];
  readonly maps: readonly string[];
  readonly children?: readonly string[];
}

/** Settled work a resume replays without running its mapper or body. */
interface SettledWork {
  readonly id: string;
  /** What the warning says is kept. */
  readonly kept: string;
  readonly outcomes: readonly OwnedWork[];
}

/**
 * One warning per settled map and settled child frame that keeps outcomes from before an accepted
 * edit to prompt templates (ADR 0008 and ADR 0064 section 4). Their mapper or body does not run
 * again, so no prompt is rendered and no step can report the change. Work inside other settled work
 * is covered by the warning of the outermost one.
 *
 * `changed` holds the source files that were edited or removed, and `roots` the prompt roots by
 * prompt name, both relative to the project root. The record names the prompt a call rendered, not
 * the files it included, so every changed file under the prompt's root counts. A call whose `prompt`
 * was a string has no prompt name and gives no warning. @internal
 */
export function settledTemplateWarnings(
  record: Pick<RunRecord, 'id' | 'steps' | 'maps' | 'children'>,
  changed: readonly string[],
  roots: ReadonlyMap<string, ReadonlySet<string>>,
): string[] {
  const settled: readonly SettledWork[] = [
    ...Object.entries(record.maps ?? {}).map(([id, map]) => ({
      id,
      kept: `Settled map ${id} keeps its saved items`,
      outcomes: map.items.filter((item) => item.status === 'completed'),
    })),
    ...Object.entries(record.children ?? {}).map(([id, frame]) => ({
      id,
      kept: `Settled child frame ${id} keeps its saved outcome`,
      outcomes: frame.settled === undefined ? [] : [frame.settled],
    })),
  ];
  const inner = new Set(
    settled.flatMap(({ outcomes }) =>
      outcomes.flatMap(({ maps, children = [] }) => [...maps, ...children]),
    ),
  );
  return settled.flatMap(({ id, kept, outcomes }) => {
    if (inner.has(id)) return [];
    const rendered = outcomes
      .flatMap(({ steps }) => steps)
      .flatMap((step) => record.steps[step]?.request?.promptTemplate ?? []);
    const prompts = [...new Set(rendered)].sort();
    const under = prompts.flatMap((name) => [...(roots.get(name) ?? [])]);
    const files = changed.filter((file) =>
      under.some((root) => root === '' || file.startsWith(`${root}/`)),
    );
    return files.length === 0
      ? []
      : [
          `${kept}, although prompt templates changed (${files.join(', ')}). Its calls rendered ${prompts.join(', ')} from the earlier files and are not run again. To run the calls whose prompt changed, use a new run with --fork-from ${record.id} --reuse matching.`,
        ];
  });
}
