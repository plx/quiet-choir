import type { SourceFingerprint } from './replay-model.js';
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
 * `record` still has the earlier source files, and `source` is the current one. The record names the
 * prompt a call rendered, not its files, so an edited or removed file counts for that prompt when it
 * is under a root that declares the name now. The edit can also rename the entry or move the
 * template: a removed template counts for every prompt, and an edited one for every prompt that is
 * not declared now. A template is then any `.md` file, as every entry's `file` is, or any file under
 * a declared root. A new file does not count: only an edited template or edited code can use it.
 *
 * A call whose `prompt` was a string has no prompt name and gives no warning. @internal
 */
export function settledTemplateWarnings(
  record: Pick<RunRecord, 'id' | 'workflow' | 'steps' | 'maps' | 'children'>,
  source: SourceFingerprint,
): string[] {
  const roots: ReadonlyMap<string, ReadonlySet<string>> = source.promptRoots ?? new Map();
  const under = (file: string, directories: Iterable<string>): boolean =>
    [...directories].some((root) => root === '' || file.startsWith(`${root}/`));
  const everyRoot = new Set([...roots.values()].flatMap((directories) => [...directories]));
  const counts = (file: string, prompt: string): boolean => {
    const declared = roots.get(prompt);
    if (declared !== undefined && under(file, declared)) return true;
    const template = file.endsWith('.md') || under(file, everyRoot);
    return template && (declared === undefined || !Object.hasOwn(source.files, file));
  };
  const changed = Object.entries(record.workflow.identity?.files ?? {})
    .filter(([file, hash]) => source.files[file] !== hash)
    .map(([file]) => file)
    .sort();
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
    const files = changed.filter((file) => prompts.some((prompt) => counts(file, prompt)));
    return files.length === 0
      ? []
      : [
          `${kept}, although prompt templates were edited or removed (${files.join(', ')}). Its calls rendered ${prompts.join(', ')} from the earlier files and are not run again. To run the calls whose prompt changed, use a new run with --fork-from ${record.id} --reuse matching.`,
        ];
  });
}
