import { expect, it } from 'vitest';

import type { RunRecord, SourceFingerprint } from '../src/index.js';
import { settledTemplateWarnings } from '../src/workflow/runtime/settled-templates.js';

type Steps = Record<string, string | null>;
interface Owned {
  steps?: string[];
  maps?: string[];
  children?: string[];
  running?: boolean;
}

/** The files of the saved source, each with its content as its hash. */
const before = {
  'README.md': '1',
  'kid/prompts/Judge.md': '1',
  'other/Other.md': '1',
  'prompts-old/A.md': '1',
  'prompts/Ask.md': '1',
  'prompts/_fragments/Tail.txt': '1',
  'src/a.ts': '1',
};

/** A record with one agent step per entry of `steps`, whose value is its prompt name, if any. */
function record(
  steps: Steps,
  maps: Record<string, Owned[]>,
  frames: Record<string, Owned | null> = {},
) {
  const owned = ({ steps = [], maps = [], children = [] }: Owned) => ({ steps, maps, children });
  return {
    id: 'r1',
    workflow: { identity: { files: before } },
    steps: Object.fromEntries(
      Object.entries(steps).map(([id, name]) => [
        id,
        { request: name === null ? {} : { promptTemplate: name } },
      ]),
    ),
    maps: Object.fromEntries(
      Object.entries(maps).map(([id, items]) => [
        id,
        {
          items: items.map((item) => ({
            status: item.running ? 'running' : 'completed',
            ...owned(item),
          })),
        },
      ]),
    ),
    children: Object.fromEntries(
      Object.entries(frames).map(([id, settled]) => [
        id,
        settled === null ? {} : { settled: owned(settled) },
      ]),
    ),
  } as unknown as RunRecord;
}

const declared = { Ask: ['prompts'], Judge: ['kid/prompts', 'prompts'], Other: ['other'] };

/** The current source: `before` with some files replaced, or removed by null, and prompt roots. */
function source(
  edits: Record<string, string | null>,
  roots: Record<string, string[]> | null = declared,
): SourceFingerprint {
  const files = Object.entries<string | null>({ ...before, ...edits }).filter(
    ([, hash]) => hash !== null,
  );
  return {
    hash: 'current',
    files: Object.fromEntries(files) as Record<string, string>,
    ...(roots === null
      ? {}
      : {
          promptRoots: new Map(
            Object.entries(roots).map(([name, directories]) => [name, new Set(directories)]),
          ),
        }),
  };
}

const edited = source({ 'prompts/Ask.md': '2' });
const named = (warnings: string[]) => warnings.map((warning) => warning.split(' keeps')[0]);
/** The files that the warning about one settled map names, or none without a warning. */
const files = (warnings: string[]) =>
  warnings.flatMap((warning) => /removed \((.*?)\)/u.exec(warning)?.[1]?.split(', ') ?? []);
const map = (prompt: string | null) => record({ s: prompt }, { m: [{ steps: ['s'] }] });

it('names the map, the changed files under the root, the prompts and the fork', () => {
  const run = record(
    { 'm/a/ask': 'Ask', 'm/b/ask': 'Ask', 'm/b/judge': 'Judge' },
    {
      m: [{ steps: ['m/a/ask'] }, { steps: ['m/b/ask', 'm/b/judge'] }],
    },
  );
  const current = source({
    'prompts-old/A.md': '2',
    'prompts/Ask.md': '2',
    'prompts/New.md': '1',
    'prompts/_fragments/Tail.txt': null,
    'src/a.ts': '2',
  });
  expect(settledTemplateWarnings(run, current)).toEqual([
    'Settled map m keeps its saved items, although prompt templates were edited or removed (prompts/Ask.md, prompts/_fragments/Tail.txt). Its calls rendered Ask, Judge from the earlier files and are not run again. To run the calls whose prompt changed, use a new run with --fork-from r1 --reuse matching.',
  ]);
});

const renamed = { CarefulAsk: ['prompts'], Other: ['other'] };
it.for<[string, string | null, SourceFingerprint, string[]]>([
  ['an edit under another root', 'Other', edited, []],
  ['a string prompt', null, source({ 'prompts/Ask.md': null }, {}), []],
  ['only a new file', 'Ask', source({ 'prompts/New.md': '1' }), []],
  ['only code', 'Ask', source({ 'src/a.ts': null }, renamed), []],
  ['a name like an object member', 'constructor', edited, ['prompts/Ask.md']],
  [
    'an edit and a renamed entry',
    'Ask',
    source({ 'prompts/Ask.md': '2', 'prompts/_fragments/Tail.txt': '2', 'src/a.ts': '2' }, renamed),
    ['prompts/Ask.md', 'prompts/_fragments/Tail.txt'],
  ],
  [
    'another template and another entry instead',
    'Ask',
    source({ 'prompts/Ask.md': null, 'prompts/CarefulAsk.md': '1' }, renamed),
    ['prompts/Ask.md'],
  ],
  [
    'a moved root',
    'Ask',
    source({ 'prompts/Ask.md': null, 'templates/Ask.md': '2' }, { Ask: ['templates'] }),
    ['prompts/Ask.md'],
  ],
  [
    'a template moved to a root that was there before',
    'Ask',
    source({ 'prompts/Ask.md': null, 'other/Ask.md': '2' }, { Ask: ['other'], Other: ['other'] }),
    ['prompts/Ask.md'],
  ],
  ['no prompt set any more', 'Ask', source({ 'prompts/Ask.md': null }, null), ['prompts/Ask.md']],
  [
    'an embedded source, which has no prompt roots',
    'Ask',
    source({ 'prompts/Ask.md': '2', 'src/a.ts': '2' }, null),
    ['prompts/Ask.md'],
  ],
])('counts the files behind a prompt name: %s', ([, prompt, current, expected]) => {
  expect(files(settledTemplateWarnings(map(prompt), current))).toEqual(expected);
});

it.for<[string, RunRecord, string[]]>([
  ['no item that finished', record({ s: 'Ask' }, { m: [{ steps: ['s'], running: true }] }), []],
  ['a frame without a saved outcome', record({ s: 'Ask' }, {}, { c: null }), []],
  ['a settled frame', record({ s: 'Ask' }, {}, { c: { steps: ['s'] } }), ['Settled child frame c']],
  [
    'only the outermost of nested settled work',
    record(
      { s: 'Ask' },
      { outer: [{ steps: ['s'], maps: ['inner'], children: ['c'] }], inner: [{ steps: ['s'] }] },
      { c: { steps: ['s'] } },
    ),
    ['Settled map outer'],
  ],
  [
    'the inner map while the outer item still runs',
    record({ s: 'Ask' }, { outer: [{ running: true }], inner: [{ steps: ['s'] }] }),
    ['Settled map inner'],
  ],
])('warns by outermost saved outcome: %s', ([, run, expected]) => {
  expect(named(settledTemplateWarnings(run, edited))).toEqual(expected);
});
