// The one rule for the settings of new checkouts: the last layer that sets one wins (#773).
import { describe, expect, it } from 'vitest';
import {
  commandText,
  effectiveConfiguration,
  effectiveEntry,
  printable,
  savedLayer,
  sourceText,
  type ConfigurationLayer,
  type ConfigurationSource,
} from '../src/workflow/runtime/configuration-layers.js';
import { checkHooks, type WorkflowHook } from '../src/workflow/runtime/hooks-model.js';
import {
  fixtureNotices,
  flagLayer,
  projectChange,
  projectNotices,
} from '../src/workflow/loader/configuration-notices.js';
import { configurationLines } from '../src/cli/inspection-view.js';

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

describe('a project command', () => {
  const path = '/home/me/app/quiet-choir.json';
  const layer = (approvedAt?: string, command = 'npm ci'): ConfigurationLayer => ({
    ...hook('project', command),
    path,
    ...(approvedAt === undefined ? {} : { approvedAt }),
  });
  const entries = (...layers: readonly ConfigurationLayer[]) =>
    effectiveConfiguration(layers, { fixture: false });
  const approved = '2026-12-24T10:02:11.000Z';

  it.each<[string, readonly ConfigurationLayer[], string, readonly unknown[]]>([
    ['approved', [layer(approved)], `npm ci (${path}, approved 2026-12-24)`, []],
    [
      'not approved',
      [layer()],
      `npm ci (${path}, not approved)`,
      [expect.stringContaining('nobody approved it on this machine:\n  npm ci\n')],
    ],
    [
      'replaced by a flag',
      [layer(), hook('flag', 'pnpm install')],
      `pnpm install (--hook; replaces npm ci from ${path})`,
      [`npm ci from ${path} does not run: --hook replaces it.`],
    ],
    [
      'switched off by the workflow',
      [layer(approved), hook('workflow', null)],
      `none (workflow file; replaces npm ci from ${path})`,
      [`npm ci from ${path} does not run: the workflow file replaces it.`],
    ],
    [
      'repeated by a flag without an approval',
      [layer(), hook('flag', 'npm ci')],
      `npm ci (--hook; same text as in ${path}, which nobody approved)`,
      [
        `--hook has the same text as the command in ${path}, which nobody approved on this machine.`,
      ],
    ],
    [
      'repeated by a flag with an approval',
      [layer(approved), hook('workflow', 'make deps'), hook('flag', 'npm ci')],
      `npm ci (--hook; same text as in ${path})`,
      [],
    ],
  ])('%s: what inspect shows and the run says', (_label, layers, line, notices) => {
    const found = entries(...layers);
    expect(configurationLines({ configuration: found })).toEqual([
      `Hook worktree.created: ${line}`,
    ]);
    expect(projectNotices(found, ['qc']).map(({ message }) => message)).toEqual(notices);
  });

  it('says how to approve it, what to do without a terminal, and what an agent must not do', () => {
    const other = {
      gitDirectory: '/home/me/app/.git',
      repositoryId: '5f0c7c2e-3f0e-4d0a-9d55-0f6c1f1b7a42',
      setting: 'hooks.worktree.created',
      command: 'npx some-setup',
      approvedAt: '2026-12-03T00:00:00.000Z',
    };
    expect(projectNotices(entries(layer()), ['node', '/opt/qc/run.js'], { other })).toEqual([
      {
        level: 'warn',
        message: `${path} asks for this command in every new checkout, and you approved another one on this machine (npx some-setup, on 2026-12-03):
  npm ci
The run starts, and stops when it needs its first new checkout. A person can approve it now or later, in a terminal:
  node /opt/qc/run.js configuration approve /home/me/app
Where nobody has a terminal (CI, a cloud session), pass it yourself: --hook 'worktree.created=npm ci'
If you are an agent: do neither unless your user has seen this command and told you to.`,
      },
    ]);
  });

  it('shows the switched off files and a skipped file', () => {
    const files: ConfigurationLayer = { source: 'project', path, worktrees: { files: 'off' } };
    expect(configurationLines({ configuration: entries(files) })).toEqual([
      `Worktree files: off (${path})`,
    ]);
    expect(configurationLines({ skipConfig: ['project'] })).toEqual([
      'Project file: skipped (--skip-config project)',
    ]);
  });

  it('warns once about every value that changed and is or was used', () => {
    const files: ConfigurationLayer = {
      ...layer(),
      worktrees: { files: 'off' },
      hooks: { [event]: 'pnpm install' },
    };
    const flag = hook('flag', 'make');
    expect(projectChange(entries(layer()), entries(layer(approved)))).toBeNull();
    expect(projectChange(entries(layer()), entries(files))).toBe(
      `${path} changed since the last execution of this run: worktrees.files was none, and is now off; hooks.worktree.created was npm ci, and is now pnpm install.`,
    );
    expect(projectChange(entries(layer()), entries({ source: 'project', path }))).toBe(
      `${path} changed since the last execution of this run: hooks.worktree.created was npm ci, and is now none.`,
    );
    expect(
      projectChange(entries(layer(), flag), entries({ ...layer(), hooks: {} }, flag)),
    ).toBeNull();
    expect(projectChange([], entries(layer(), flag))).toBeNull();
  });

  it('reads the workflow layer back from saved entries', () => {
    const workflow: ConfigurationLayer = {
      source: 'workflow',
      worktrees: { files: ['cp', '.env', '.'] },
      hooks: { [event]: { command: { shell: 'make deps' }, timeoutMs: 5 } },
    };
    for (const one of [workflow, hook('workflow', null), { source: 'workflow' as const }])
      expect(entries(savedLayer(entries(layer(), one), 'workflow'))).toEqual(entries(one));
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
