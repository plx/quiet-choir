import { expect, it } from 'vitest';

import type { RunRecord } from '../src/index.js';
import { settledTemplateWarnings } from '../src/workflow/runtime/settled-templates.js';

type Steps = Record<string, string | null>;
interface Owned {
  steps?: string[];
  maps?: string[];
  children?: string[];
  running?: boolean;
}

/** A record with one agent step per entry of `steps`, whose value is its prompt name, if any. */
function record(
  steps: Steps,
  maps: Record<string, Owned[]>,
  frames: Record<string, Owned | null> = {},
) {
  const owned = ({ steps = [], maps = [], children = [] }: Owned) => ({ steps, maps, children });
  return {
    id: 'r1',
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

const roots = new Map([
  ['Ask', new Set(['prompts'])],
  ['Judge', new Set(['kid/prompts', 'prompts'])],
  ['Other', new Set(['other'])],
]);
const edited = ['prompts/Ask.md', 'prompts/_fragments/Tail.md'];
const named = (warnings: string[]) => warnings.map((warning) => warning.split(' keeps')[0]);

it('names the map, the changed files under the root, the prompts and the fork', () => {
  const run = record(
    { 'm/a/ask': 'Ask', 'm/b/ask': 'Ask', 'm/b/judge': 'Judge' },
    {
      m: [{ steps: ['m/a/ask'] }, { steps: ['m/b/ask', 'm/b/judge'] }],
    },
  );
  expect(settledTemplateWarnings(run, [...edited, 'src/a.ts', 'prompts-old/A.md'], roots)).toEqual([
    'Settled map m keeps its saved items, although prompt templates changed (prompts/Ask.md, prompts/_fragments/Tail.md). Its calls rendered Ask, Judge from the earlier files and are not run again. To run the calls whose prompt changed, use a new run with --fork-from r1 --reuse matching.',
  ]);
});

it.for<[string, RunRecord, string[]]>([
  ['a prompt from another root', record({ s: 'Other' }, { m: [{ steps: ['s'] }] }), []],
  ['a string prompt', record({ s: null }, { m: [{ steps: ['s'] }] }), []],
  ['an unknown prompt name', record({ s: 'constructor' }, { m: [{ steps: ['s'] }] }), []],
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
  expect(named(settledTemplateWarnings(run, edited, roots))).toEqual(expected);
});
