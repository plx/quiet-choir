// The one rule for the settings of new checkouts: the last layer that sets one wins (#773).
import { describe, expect, it } from 'vitest';
import {
  commandText,
  effectiveConfiguration,
  effectiveEntry,
  printable,
  sourceText,
  type ConfigurationLayer,
  type ConfigurationSource,
} from '../src/workflow/runtime/configuration-layers.js';
import { checkHooks, type WorkflowHook } from '../src/workflow/runtime/hooks-model.js';
import { fixtureNotices, flagLayer } from '../src/workflow/loader/configuration-notices.js';

const event = 'worktree.created';
const hook = (source: ConfigurationSource, value: WorkflowHook): ConfigurationLayer => ({
  source,
  hooks: { [event]: value },
});

describe('effectiveConfiguration', () => {
  const project = hook('project', 'npm ci');
  it.each<[string, readonly ConfigurationLayer[], unknown, unknown]>([
    ['project', [project], { shell: 'npm ci' }, undefined],
    [
      'project and flag',
      [project, hook('flag', 'pnpm install')],
      { shell: 'pnpm install' },
      { shell: 'pnpm install' },
    ],
    [
      'project and workflow',
      [project, hook('workflow', 'make deps')],
      { shell: 'make deps' },
      undefined,
    ],
    ['project and a workflow that wants none', [project, hook('workflow', null)], null, undefined],
    ['project and an empty flag', [project, hook('flag', null)], null, null],
    [
      'workflow and options',
      [hook('options', 'a'), hook('workflow', 'b')],
      { shell: 'a' },
      { shell: 'a' },
    ],
    ['options and flag', [hook('flag', 'a'), hook('options', 'b')], { shell: 'a' }, { shell: 'a' }],
    [
      'a layer that sets nothing',
      [project, { source: 'flag', hooks: {} }],
      { shell: 'npm ci' },
      undefined,
    ],
    ['no layer', [], undefined, undefined],
  ])('%s', (_label, layers, live, fixture) => {
    const used = (options: { fixture: boolean }) =>
      effectiveEntry(effectiveConfiguration(layers, options), 'hooks.worktree.created')?.value;
    expect(used({ fixture: false })).toEqual(live);
    expect(used({ fixture: true })).toEqual(fixture);
  });

  it('lists every value by setting and layer, whatever the order they were given in', () => {
    expect(
      effectiveConfiguration(
        [
          { source: 'flag', worktrees: { files: 'off' } },
          hook('options', { command: ['npm', 'ci'], timeoutMs: 5 }),
          {
            source: 'project',
            path: '/r/quiet-choir.json',
            worktrees: { files: 'off' },
            hooks: { [event]: 'npm ci' },
            approvedAt: '2026-12-24',
          },
        ],
        { fixture: false },
      ),
    ).toEqual([
      {
        setting: 'worktrees.files',
        source: 'project',
        path: '/r/quiet-choir.json',
        value: 'off',
        effective: false,
      },
      { setting: 'worktrees.files', source: 'flag', value: 'off', effective: true },
      {
        setting: 'hooks.worktree.created',
        source: 'project',
        path: '/r/quiet-choir.json',
        value: { shell: 'npm ci' },
        effective: false,
        approvedAt: '2026-12-24',
      },
      {
        setting: 'hooks.worktree.created',
        source: 'options',
        value: ['npm', 'ci'],
        timeoutMs: 5,
        effective: true,
      },
    ]);
  });
});

describe('what messages show', () => {
  it.each([
    ['npm ci', 'npm ci'],
    ['', ''],
    ['a\nb', '"a\\nb"'],
    ['\u001b[2J', '"\\u001b[2J"'],
    ['c\u0430t \u{1f600} \u007f', '"c\\u0430t \\ud83d\\ude00 \\u007f"'],
  ])('escapes what is not printable ASCII: %j', (text, shown) => {
    expect(printable(text)).toBe(shown);
    expect(commandText({ shell: text })).toBe(shown);
  });

  it('shows an argument list as JSON, and names the sources', () => {
    expect(commandText(['cp', 'ü x', '.'])).toBe('["cp","\\u00fc x","."]');
    const setting = 'hooks.worktree.created';
    expect([
      sourceText({ setting, source: 'project', path: '/r/quiet\u001bchoir.json' }),
      sourceText({ setting, source: 'workflow' }),
      sourceText({ setting, source: 'options' }),
      sourceText({ setting, source: 'flag' }),
      sourceText({ setting: 'worktrees.files', source: 'flag' }),
    ]).toEqual([
      '"/r/quiet\\u001bchoir.json"',
      'workflow file',
      'RunOptions',
      '--hook',
      '--worktree-files',
    ]);
  });
});

describe('fixtureNotices', () => {
  const workflow: ConfigurationLayer = {
    source: 'workflow',
    worktrees: { files: { shell: 'cp ../.env .' } },
    hooks: { [event]: 'make deps' },
  };
  it('names what the workflow asks for and does not get', () => {
    expect(fixtureNotices([workflow, flagLayer({})])).toEqual([
      "The workflow's worktrees.files (cp ../.env .) is not used with a fixture harness. Pass --worktree-files to use it.",
      "The workflow's hook worktree.created (make deps) does not run with a fixture harness. Pass --hook to run it.",
    ]);
  });
  it('says nothing about what a flag replaces, or about a workflow that asks for nothing', () => {
    const flags = flagLayer({ worktrees: { files: 'auto' }, hooks: { [event]: null } });
    expect(fixtureNotices([workflow, flags])).toEqual([]);
    expect(
      fixtureNotices([
        { source: 'workflow', worktrees: { files: 'off' }, hooks: { [event]: null } },
      ]),
    ).toEqual([]);
  });
});

describe('checkHooks', () => {
  it.each([
    ['a list', [], 'hooks must be an object with an event as its key.'],
    [
      'a misspelled event',
      { 'worktree.create': 'npm ci' },
      'hooks names the unknown event "worktree.create"; the events are: worktree.created.',
    ],
    [
      'a blank command',
      { [event]: ' ' },
      'hooks["worktree.created"] must be a shell command, { command, timeoutMs? }, or null for no command.',
    ],
    [
      'a bare argument list',
      { [event]: ['npm', 'ci'] },
      'must be a shell command, { command, timeoutMs? }',
    ],
    [
      'a missing command',
      { [event]: { timeoutMs: 5 } },
      'hooks["worktree.created"].command must be an argument list',
    ],
    [
      'text as the command',
      { [event]: { command: 'npm ci' } },
      '.command must be an argument list or { shell',
    ],
    [
      'an unknown field',
      { [event]: { command: ['x'], timeout: 5 } },
      'has the unknown field "timeout"',
    ],
    [
      'a zero time limit',
      { [event]: { command: ['x'], timeoutMs: 0 } },
      'timeoutMs must be an integer from 1 to 2147483647.',
    ],
  ])('refuses %s', (_label, value, message) => {
    expect(() => checkHooks(value)).toThrow(message);
  });
  it.each([
    {},
    { [event]: undefined },
    { [event]: null },
    { [event]: 'npm ci' },
    { [event]: { command: { shell: 'npm ci' }, timeoutMs: 60_000 } },
  ])('accepts %j', (value) => {
    expect(checkHooks(value)).toBe(value);
  });
});
