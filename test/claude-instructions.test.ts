import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  claudeConfigDirOf,
  detectClaudeInstructionSources,
  loadsAddedClaudeMd,
  type ClaudeInstructionOptions,
} from '../src/harnesses/claude-instructions.js';
import { outsideRepositories } from './setup/temporary.js';

let root: string;
beforeEach(async () => {
  // Canonical, because project files are recorded by their canonical path.
  root = await realpath(await mkdtemp(join(outsideRepositories, 'choir-claude-instructions-')));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const sha = (text: string): string => createHash('sha256').update(text).digest('hex');
const at = (path: string): string => join(root, ...path.split('/'));

/** Write files below the test root, creating their directories. */
async function files(entries: Readonly<Record<string, string>>): Promise<void> {
  for (const [path, text] of Object.entries(entries)) {
    await mkdir(dirname(at(path)), { recursive: true });
    await writeFile(at(path), text);
  }
}
async function link(target: string, path: string): Promise<void> {
  await mkdir(dirname(at(path)), { recursive: true });
  await symlink(at(target), at(path));
}

/** Detect for an inherit call with HOME and the configuration directory outside cwd's ancestors. */
const detect = (
  options: Partial<ClaudeInstructionOptions> & Pick<ClaudeInstructionOptions, 'cwd'>,
): ReturnType<typeof detectClaudeInstructionSources> =>
  detectClaudeInstructionSources({
    inherit: true,
    configDir: at('config'),
    home: at('home'),
    ...options,
  });
/** `scope:kind:path` of each source below the test root, so a host's own files cannot interfere. */
const names = (found: Awaited<ReturnType<typeof detect>>): string[] =>
  found.sources
    .filter((source) => source.path.startsWith(root))
    .map(
      (source) =>
        `${source.scope}:${source.kind}:${source.path.slice(root.length + 1).replaceAll('\\', '/')}`,
    );

// The rules below were measured on Claude Code 2.1.283 and 2.1.357 by the claude-inherit-* and
// claude-added-dir-* contract cases.
describe('Claude environment', () => {
  it('prefers CLAUDE_CONFIG_DIR over HOME/.claude', () => {
    expect(claudeConfigDirOf({ CLAUDE_CONFIG_DIR: '/config', HOME: '/h' })).toBe('/config');
    expect(claudeConfigDirOf({ HOME: '/h' })).toBe(join('/h', '.claude'));
  });

  it('treats empty values as unset', () => {
    expect(claudeConfigDirOf({ CLAUDE_CONFIG_DIR: '', HOME: '/h' })).toBe(join('/h', '.claude'));
    expect(claudeConfigDirOf({ CLAUDE_CONFIG_DIR: '', HOME: '' })).toBe(join(homedir(), '.claude'));
  });

  it.each([
    ['1', true],
    ['true', true],
    ['TRUE', true],
    ['yes', true],
    ['on', true],
    ['0', false],
    ['false', false],
    ['no', false],
    ['2', false],
    ['', false],
    [undefined, false],
  ])('reads the added-directory opt-in %s as %s', (value, expected) => {
    expect(loadsAddedClaudeMd({ CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD: value })).toBe(
      expected,
    );
  });
});

describe('user files', () => {
  it('records CLAUDE.md as a user source by path and digest only', async () => {
    const text = 'SECRET-CLAUDE-CANARY @imported.md';
    await files({ 'config/CLAUDE.md': text });
    const found = await detect({ cwd: root });
    expect(found).toEqual({
      sources: [
        { scope: 'user', kind: 'claude-md', path: at('config/CLAUDE.md'), sha256: sha(text) },
      ],
      warnings: [],
    });
    expect(JSON.stringify(found)).not.toContain('SECRET-CLAUDE-CANARY');
  });

  it('records a blank file, erring toward recording', async () => {
    await files({ 'config/CLAUDE.md': ' \n' });
    expect((await detect({ cwd: root })).sources).toEqual([
      expect.objectContaining({ sha256: sha(' \n') }),
    ]);
  });

  it('resolves a relative configuration directory against cwd', async () => {
    await files({ 'work/conf/CLAUDE.md': 'x' });
    expect(names(await detect({ configDir: 'conf', cwd: at('work') }))).toEqual([
      'user:claude-md:work/conf/CLAUDE.md',
    ]);
  });

  it('reports nothing when the file or directory is absent', async () => {
    expect(names(await detect({ cwd: at('absent') }))).toEqual([]);
    await mkdir(at('config/CLAUDE.md'), { recursive: true });
    const found = await detect({ cwd: root });
    expect(names(found)).toEqual([]);
    expect(found.warnings).toEqual([]);
  });

  it('records rules with nested directories, and imports and links to anywhere', async () => {
    await files({
      'config/CLAUDE.md': '@./near.md @~/personal.md',
      'config/near.md': '',
      'home/personal.md': '',
      'config/rules/a.md': `@${at('far/import.md')}`,
      'config/rules/deep/er/b.md': '',
      'config/rules/notes.txt': '',
      'config/rules/scoped.md': '---\npaths: src/**\n---\n',
      'far/import.md': '',
      'dotfiles/linked.md': '',
    });
    await link('dotfiles/linked.md', 'config/rules/z.md');
    expect(names(await detect({ cwd: at('work') }))).toEqual([
      'user:claude-md:config/CLAUDE.md',
      'user:claude-md:config/near.md',
      'user:claude-md:home/personal.md',
      'user:rule:config/rules/a.md',
      'user:claude-md:far/import.md',
      'user:rule:config/rules/deep/er/b.md',
      'user:rule:config/rules/z.md',
    ]);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'turns an unreadable file into a warning instead of throwing',
    async () => {
      await files({ 'config/CLAUDE.md': 'secret' });
      await chmod(at('config/CLAUDE.md'), 0o000);
      const found = await detect({ cwd: root });
      expect(names(found)).toEqual([]);
      expect(found.warnings).toEqual([
        expect.stringMatching(/^Could not inspect Claude instruction file .*CLAUDE\.md: /u),
      ]);
    },
  );

  it('also records HOME/.claude files when CLAUDE_CONFIG_DIR is set and HOME is an ancestor of cwd', async () => {
    await files({
      'config/CLAUDE.md': 'configured',
      'home/.claude/CLAUDE.md': 'ancestor',
      'home/.claude/rules/r.md': 'rule',
      'home/work/repo/CLAUDE.md': 'project',
    });
    const expected = [
      'user:claude-md:config/CLAUDE.md',
      'user:claude-md:home/.claude/CLAUDE.md',
      'user:rule:home/.claude/rules/r.md',
    ];
    expect(names(await detect({ cwd: at('home/work/repo') }))).toEqual([
      ...expected,
      'project:claude-md:home/work/repo/CLAUDE.md',
    ]);
    // HOME itself counts as an ancestor.
    expect(names(await detect({ cwd: at('home') }))).toEqual(expected);
  });

  it('records only the configured file when cwd is outside HOME', async () => {
    await files({
      'config/CLAUDE.md': 'configured',
      'home/.claude/CLAUDE.md': 'other',
      // A sibling whose name starts with the home directory's name is not inside it.
      'home-other/file': '',
    });
    expect(names(await detect({ cwd: at('home-other') }))).toEqual([
      'user:claude-md:config/CLAUDE.md',
    ]);
  });

  it('records HOME/.claude/CLAUDE.md once when it is the configuration directory', async () => {
    await files({ 'home/.claude/CLAUDE.md': 'x', 'home/repo/file': '' });
    const configDir = claudeConfigDirOf({ HOME: at('home') });
    expect(names(await detect({ configDir, cwd: at('home/repo') }))).toEqual([
      'user:claude-md:home/.claude/CLAUDE.md',
    ]);
  });

  it('rejects on an aborted signal', async () => {
    await files({ 'config/CLAUDE.md': 'x' });
    const controller = new AbortController();
    controller.abort(new Error('stop'));
    await expect(detect({ cwd: root, signal: controller.signal })).rejects.toThrow('stop');
  });
});

describe('project files', () => {
  it('walks from the filesystem root down to cwd, past the Git root and not below cwd', async () => {
    await files({
      'above/CLAUDE.md': '',
      'above/repo/.git/HEAD': '',
      'above/repo/.claude/CLAUDE.md': '',
      'above/repo/CLAUDE.local.md': '',
      'above/repo/pkg/CLAUDE.md': 'text',
      'above/repo/pkg/.claude/rules/r.md': '',
      'above/repo/pkg/.claude/CLAUDE.local.md': '',
      'above/repo/pkg/AGENTS.md': '',
      'above/repo/pkg/below/CLAUDE.md': '',
    });
    expect(names(await detect({ cwd: at('above/repo/pkg') }))).toEqual([
      'project:claude-md:above/CLAUDE.md',
      'project:claude-md:above/repo/.claude/CLAUDE.md',
      'project:claude-md:above/repo/CLAUDE.local.md',
      'project:claude-md:above/repo/pkg/CLAUDE.md',
      'project:rule:above/repo/pkg/.claude/rules/r.md',
    ]);
  });

  it.each([
    ['a list', 'paths:\n  - "src/**"'],
    ['an unindented list', 'description: d\npaths:\n- src/**\nother: 1'],
    ['an inline list', 'paths: ["**", "src/**"]'],
    ['an unquoted glob', 'paths: **/*.ts'],
    ['CRLF lines', 'paths: "*"\r'],
    ['braces', 'paths: "src/{a,b}/**"'],
    ['comments', '# note\npaths: # note\n  # note\n  - src/** # note'],
    ['a repeated key, whose last value counts', 'paths: "**"\npaths: src/**'],
    ['text after the closing dashes', 'paths: src/** ---x'],
  ])('leaves out a rule whose paths are %s', async (_name, frontmatter) => {
    await files({ 'repo/.claude/rules/rule.md': `---\n${frontmatter}\n---\nx` });
    expect(names(await detect({ cwd: at('repo') }))).toEqual([]);
  });

  it.each([
    ['an empty value', '---\npaths:\n---\nx'],
    ['an empty list', '---\npaths: []\n---\nx'],
    ['only **', '---\npaths:\n  - "**"\n---\nx'],
    ['** and a comment', '---\npaths: "**" # every file\n---\nx'],
    ['a comment for a value', '---\npaths: # none\n---\nx'],
    ['/**', '---\npaths: /**\n---\nx'],
    ['**/**', '---\npaths: "**/**"\n---\nx'],
    ['** in braces', '---\npaths: "{**,**}"\n---\nx'],
    ['a folded **', '---\npaths: >\n  **\n---\nx'],
    ['a boolean', '---\npaths: true\n---\nx'],
    ['a number', '---\npaths: 5\n---\nx'],
    ['a tag', '---\npaths: !!str "**"\n---\nx'],
    ['an object', '---\npaths:\n  include: src/**\n---\nx'],
    ['an inline object', '---\npaths: {a, b}\n---\nx'],
    ['an unquoted glob in a list, which is invalid', '---\npaths:\n  - **/*.ts\n---\nx'],
    ['an invalid list under another key', '---\nglobs:\n  - *.ts\npaths: src/**\n---\nx'],
    ['a repeated key, whose last value counts', '---\npaths: src/**\npaths: "**"\n---\nx'],
    ['another key', '---\nglobs: src/**\n---\nx'],
    ['no space after the key', '---\npaths:src/**\n---\nx'],
    ['dashes that end the frontmatter early', '---\nabout: a --- b\npaths: src/**\n---\nx'],
    ['no closing line', '---\npaths: src/**\nx'],
    ['frontmatter after text', 'x\n---\npaths: src/**\n---\n'],
  ])('records a rule with %s', async (_name, text) => {
    await files({ 'repo/.claude/rules/rule.md': text });
    expect(names(await detect({ cwd: at('repo') }))).toEqual([
      'project:rule:repo/.claude/rules/rule.md',
    ]);
  });

  it('leaves out a rule limited to paths that starts with a byte order mark', async () => {
    await files({ 'repo/.claude/rules/rule.md': '\ufeff---\npaths: src/**\n---\nx' });
    expect(names(await detect({ cwd: at('repo') }))).toEqual([]);
  });

  it('still follows the imports of a rule that is limited to paths', async () => {
    await files({
      'repo/.claude/rules/scoped.md': '---\npaths: src/**\n---\n@../../notes.md',
      'repo/notes.md': '',
    });
    expect(names(await detect({ cwd: at('repo') }))).toEqual(['project:claude-md:repo/notes.md']);
  });

  it('follows links to CLAUDE.md anywhere, and links to rules only into cwd', async () => {
    await files({
      'repo/AGENTS.md': '@./beside-target.md',
      'repo/beside-target.md': '',
      'repo/shared/s.md': '',
      'repo/pkg/docs/inside.md': '',
      'repo/pkg/docs/dir/x.md': '',
    });
    await link('repo/AGENTS.md', 'repo/pkg/CLAUDE.md');
    await link('repo/shared/s.md', 'repo/pkg/.claude/rules/outside.md');
    await link('repo/shared', 'repo/pkg/.claude/rules/outside-dir');
    await link('repo/pkg/docs/inside.md', 'repo/pkg/.claude/rules/inside.md');
    await link('repo/pkg/docs/dir', 'repo/pkg/.claude/rules/dir');
    // A link back to the walked directory ends instead of repeating.
    await link('repo/pkg/.claude/rules', 'repo/pkg/.claude/rules/loop');
    const found = await detect({ cwd: at('repo/pkg') });
    expect(names(found)).toEqual([
      'project:claude-md:repo/pkg/CLAUDE.md',
      'project:rule:repo/pkg/.claude/rules/dir/x.md',
      'project:rule:repo/pkg/.claude/rules/inside.md',
    ]);
    expect(found.warnings).toEqual([]);
  });

  it('records a canonical path when cwd is reached through a link', async () => {
    await files({ 'real/repo/CLAUDE.md': '' });
    await link('real/repo', 'alias');
    expect(names(await detect({ cwd: at('alias') }))).toEqual([
      'project:claude-md:real/repo/CLAUDE.md',
    ]);
  });
});

describe('imports', () => {
  it('follows four hops and stops at a cycle', async () => {
    await files({
      'repo/CLAUDE.md': '@docs/1.md',
      'repo/docs/1.md': '@2.md @../CLAUDE.md',
      'repo/docs/2.md': '@3.md',
      'repo/docs/3.md': '@4.md',
      'repo/docs/4.md': '@5.md',
      'repo/docs/5.md': '',
    });
    expect(names(await detect({ cwd: at('repo') }))).toEqual(
      ['CLAUDE.md', 'docs/1.md', 'docs/2.md', 'docs/3.md', 'docs/4.md'].map(
        (path) => `project:claude-md:repo/${path}`,
      ),
    );
  });

  it('records an import of a project file only inside cwd, wherever it is written', async () => {
    await files({
      'repo/CLAUDE.md': '@beside.md @pkg/inside.md',
      'repo/beside.md': '',
      'repo/pkg/inside.md': '',
      'repo/pkg/CLAUDE.md': `@../beside.md @~/personal.md @${at('repo/pkg/absolute.md')}`,
      'repo/pkg/absolute.md': '',
      'home/personal.md': '',
    });
    await link('home/personal.md', 'repo/pkg/linked.md');
    await files({ 'repo/pkg/CLAUDE.local.md': '@linked.md' });
    expect(names(await detect({ cwd: at('repo/pkg') }))).toEqual([
      'project:claude-md:repo/CLAUDE.md',
      'project:claude-md:repo/pkg/inside.md',
      'project:claude-md:repo/pkg/CLAUDE.md',
      'project:claude-md:repo/pkg/absolute.md',
      'project:claude-md:repo/pkg/CLAUDE.local.md',
    ]);
  });

  it.each([
    ['at the start of a line', '@x.md'],
    ['after text', 'See @x.md for more'],
    ['in a list', '- @x.md'],
    ['in emphasis', '**@x.md**'],
    ['in emphasis that ends a sentence', 'See **@x.md**.'],
    ['before a full stop', 'See @x.md.'],
    ['before a closing parenthesis', '(see @x.md).'],
    ['before a closing bracket', '[see @x.md]'],
    ['before a semicolon', 'See @x.md; then'],
    ['with a fragment', '@x.md#part'],
    ['in link text', '[@x.md](x.md)'],
    ['before a link', '@x.md[a](b)'],
    ['after a link', '[a](b)@x.md'],
    ['in a quote without a space', '>@x.md'],
    ['in inline HTML', 'A <b>@x.md</b>'],
    ['after a line break tag', 'a<br>@x.md<br>'],
    ['between code spans', '`a`@x.md`b`'],
    ['in a table', '| a |\n|---|\n| @x.md |'],
    ['after a closed fence', '```\ncode\n```\n@x.md'],
    ['after an unclosed backtick on another line', 'a ` b\n@x.md'],
    ['after a comment mark in a code span', 'Never write `<!--` comments.\n@x.md'],
    ['after a comment that does not close', 'a <!-- b\n\n@x.md'],
    ['after a one-line span of three backticks', '```npm test``` runs the tests.\n@x.md'],
    ['after a fence inside a fence', '```md\n```js\n```\n@x.md\n```'],
    ['after a fence that its list item ends', '- ```js\n  code\n\n@x.md'],
    ['after a fence that its quote ends', '> ```js\n> code\n\n@x.md'],
    ['after an indented fence marker', 'text\n\n    ```\n\n@x.md'],
    ['late in a large file', `${'line of text\n'.repeat(30_000)}@x.md`],
  ])('records an import %s', async (_name, text) => {
    await files({ 'repo/CLAUDE.md': text, 'repo/x.md': '' });
    expect(names(await detect({ cwd: at('repo') })).slice(1)).toEqual([
      'project:claude-md:repo/x.md',
    ]);
  });

  it.each([
    ['in a code span', 'Use `@x.md` here'],
    ['in a fence', '```md\n@x.md\n```'],
    ['in a comment', '<!--\n@x.md\n-->'],
    ['directly in parentheses', '(@x.md)'],
    ['before a line number', '@x.md:12'],
  ])('also records an import %s, which Claude skips', async (_name, text) => {
    await files({ 'repo/CLAUDE.md': text, 'repo/x.md': '' });
    expect(names(await detect({ cwd: at('repo') })).slice(1)).toEqual([
      'project:claude-md:repo/x.md',
    ]);
  });

  it('does not take an address for an import', async () => {
    await files({ 'repo/CLAUDE.md': 'mail me@x.md', 'repo/x.md': '' });
    expect(names(await detect({ cwd: at('repo') }))).toEqual(['project:claude-md:repo/CLAUDE.md']);
  });

  it('reads an escaped space, and ignores text after @ that names no file', async () => {
    await files({
      'repo/CLAUDE.md': `@with\\ space.md @someone @docs @${'x'.repeat(5000)} @@ @/`,
      'repo/with space.md': '',
      'repo/docs/a.md': '',
    });
    const found = await detect({ cwd: at('repo') });
    expect(names(found).slice(1)).toEqual(['project:claude-md:repo/with space.md']);
    expect(found.warnings).toEqual([]);
  });
});

describe('auto-memory', () => {
  const memory = (path: string): string =>
    `config/projects/${at(path).replace(/[^A-Za-z0-9]/gu, '-')}/memory/MEMORY.md`;

  it('records the index of the Git root, or of cwd outside Git, without its imports', async () => {
    await files({
      [memory('repo')]: '@topic.md',
      [memory('repo').replace('MEMORY.md', 'topic.md')]: '',
      [memory('repo/pkg')]: '',
      [memory('plain/dir')]: '',
      'repo/.git/HEAD': '',
      'repo/pkg/file': '',
      'plain/dir/file': '',
    });
    expect(names(await detect({ cwd: at('repo/pkg') }))).toEqual([`user:memory:${memory('repo')}`]);
    expect(names(await detect({ cwd: at('plain/dir') }))).toEqual([
      `user:memory:${memory('plain/dir')}`,
    ]);
  });

  it('uses the main checkout for a linked worktree and the submodule for a submodule', async () => {
    await files({
      [memory('main')]: '',
      [memory('tree')]: '',
      [memory('main/sub')]: '',
      'main/.git/worktrees/tree/commondir': '../..\n',
      'tree/.git': `gitdir: ${at('main/.git/worktrees/tree')}\n`,
      'main/.git/modules/sub/HEAD': '',
      'main/sub/.git': 'gitdir: ../.git/modules/sub\n',
    });
    expect(names(await detect({ cwd: at('tree') }))).toEqual([`user:memory:${memory('main')}`]);
    expect(names(await detect({ cwd: at('main/sub') }))).toEqual([
      `user:memory:${memory('main/sub')}`,
    ]);
  });

  it('names a bare repository by its own directory', async () => {
    await files({
      [memory('bare.git')]: '',
      'bare.git/worktrees/tree/commondir': '../..',
      'tree/.git': `gitdir: ${at('bare.git/worktrees/tree')}`,
    });
    expect(names(await detect({ cwd: at('tree') }))).toEqual([`user:memory:${memory('bare.git')}`]);
  });
});

it('takes only CLAUDE.local.md from the main checkout around a nested linked worktree', async () => {
  const tree = 'top/main/.claude/worktrees/one';
  await files({
    'top/CLAUDE.md': '',
    'top/main/.git/worktrees/one/commondir': '../..\n',
    'top/main/CLAUDE.md': '',
    'top/main/CLAUDE.local.md': '',
    'top/main/.claude/CLAUDE.md': '',
    'top/main/.claude/rules/r.md': '',
    [`${tree}/.git`]: `gitdir: ${at('top/main/.git/worktrees/one')}\n`,
    [`${tree}/CLAUDE.md`]: '',
    [`${tree}/pkg/.claude/rules/r.md`]: '',
  });
  expect(names(await detect({ cwd: at(`${tree}/pkg`) }))).toEqual([
    'project:claude-md:top/CLAUDE.md',
    'project:claude-md:top/main/CLAUDE.local.md',
    `project:claude-md:${tree}/CLAUDE.md`,
    `project:rule:${tree}/pkg/.claude/rules/r.md`,
  ]);
});

describe('AGENTS.md files', () => {
  const agents = {
    'top/AGENTS.md': '',
    'top/repo/.git/HEAD': '',
    'top/repo/AGENTS.md': '@pkg/inside.md @outside.md',
    'top/repo/outside.md': '',
    'top/repo/.claude/AGENTS.md': '',
    'top/repo/pkg/AGENTS.md': '@inside.md',
    'top/repo/pkg/inside.md': '',
    'top/repo/pkg/.claude/AGENTS.md': '',
  };
  const recorded = [
    'project:agents:top/AGENTS.md',
    'project:agents:top/repo/AGENTS.md',
    'project:claude-md:top/repo/pkg/inside.md',
    'project:agents:top/repo/.claude/AGENTS.md',
    'project:agents:top/repo/pkg/AGENTS.md',
    'project:agents:top/repo/pkg/.claude/AGENTS.md',
  ];
  const cwd = 'top/repo/pkg';
  const found = async (options: Partial<ClaudeInstructionOptions> = {}): Promise<string[]> =>
    names(await detect({ cwd: at(cwd), ...options })).filter(
      (name) => name.includes(':agents:') || name.endsWith('/inside.md'),
    );

  it('records them from every directory down to cwd, with their imports inside cwd', async () => {
    await files({
      ...agents,
      'config/AGENTS.md': '',
      'add/AGENTS.md': '',
      [`${cwd}/AGENTS.local.md`]: '',
      [`${cwd}/AGENTS.override.md`]: '',
      [`${cwd}/below/AGENTS.md`]: '',
    });
    const options = { cwd: at(cwd), addDirs: [at('add')], addedClaudeMd: true };
    expect(names(await detect(options))).toEqual(recorded);
    expect(names(await detect({ ...options, inherit: false }))).toEqual([]);
  });

  it.each([
    ['CLAUDE.md above the Git root', 'top/CLAUDE.md', 'text'],
    ['.claude/CLAUDE.md', 'top/repo/.claude/CLAUDE.md', 'text'],
    ['CLAUDE.local.md', `${cwd}/CLAUDE.local.md`, 'text'],
    ['text after a comment', `${cwd}/CLAUDE.md`, '<!-- a -->text'],
    ['text after frontmatter', `${cwd}/CLAUDE.md`, '---\nname: x\n---\ntext'],
    ['a comment in code', `${cwd}/CLAUDE.md`, '`<!-- a -->`'],
    ['an import of no file', `${cwd}/CLAUDE.md`, '@missing.md'],
    ['a line of dashes', `${cwd}/CLAUDE.md`, '---\n'],
  ])('records none beside %s', async (_name, path, text) => {
    await files({ ...agents, [path]: text });
    expect(await found()).toEqual([]);
  });

  it.each([
    ['an empty CLAUDE.md', `${cwd}/CLAUDE.md`, ''],
    ['a blank CLAUDE.md', 'top/CLAUDE.md', ' \n\u00a0\n'],
    ['frontmatter and comments', `${cwd}/CLAUDE.md`, '---\nname: x\n---\n<!-- a\n\n@b.md -->\n'],
    ['frontmatter after a byte order mark', `${cwd}/CLAUDE.md`, '\ufeff---\nname: x\n---\n'],
    ['a rule', `${cwd}/.claude/rules/r.md`, 'text'],
    ["the user's CLAUDE.md", 'config/CLAUDE.md', 'text'],
    ['CLAUDE.md below cwd', `${cwd}/below/CLAUDE.md`, 'text'],
    ['CLAUDE.md of an added directory', 'add/CLAUDE.md', 'text'],
  ])('still records them beside %s', async (_name, path, text) => {
    await files({ ...agents, [path]: text, [`${cwd}/b.md`]: 'text' });
    expect(await found({ addDirs: [at('add')], addedClaudeMd: true })).toEqual(recorded);
  });

  it("does not count the user's CLAUDE.md in a home directory above cwd", async () => {
    const home = { home: at('top'), configDir: at('top/.claude') };
    await files({ ...agents, 'top/.claude/CLAUDE.md': 'text', 'top/.claude/AGENTS.md': '' });
    const expected = [
      'user:agents:top/AGENTS.md',
      'user:agents:top/.claude/AGENTS.md',
      ...recorded.slice(1),
    ];
    expect(await found(home)).toEqual(expected);
    // 2.1.357 does not read it either when CLAUDE_CONFIG_DIR is set elsewhere.
    expect(await found({ home: at('top') })).toEqual(expected);
    await files({ 'top/CLAUDE.md': 'text' });
    expect(await found(home)).toEqual([]);
  });

  it('takes none from the main checkout around a nested linked worktree', async () => {
    const tree = 'top/repo/.claude/worktrees/one';
    await files({
      ...agents,
      'top/repo/CLAUDE.md': 'text',
      'top/repo/.git/worktrees/one/commondir': '../..\n',
      [`${tree}/.git`]: `gitdir: ${at('top/repo/.git/worktrees/one')}\n`,
      [`${tree}/AGENTS.md`]: '',
    });
    expect(await found({ cwd: at(tree) })).toEqual([
      'project:agents:top/AGENTS.md',
      `project:agents:${tree}/AGENTS.md`,
    ]);
    await files({ 'top/repo/CLAUDE.local.md': 'text' });
    expect(await found({ cwd: at(tree) })).toEqual([]);
  });
});

describe('skills, commands and agent definitions', () => {
  /** One skill, command and agent definition below `directory`, each named after `name`. */
  const extensions = (directory: string, name: string): Record<string, string> => ({
    [`${directory}/skills/${name}/SKILL.md`]: '',
    [`${directory}/commands/${name}.md`]: '',
    [`${directory}/agents/${name}.md`]: '',
  });
  const recorded = (scope: string, directory: string, name: string): string[] => [
    `${scope}:skill:${directory}/skills/${name}/SKILL.md`,
    `${scope}:command:${directory}/commands/${name}.md`,
    `${scope}:agent-definition:${directory}/agents/${name}.md`,
  ];

  it('records those of the user, and of the project from the Git root down to cwd', async () => {
    await files({
      ...extensions('config', 'user'),
      ...extensions('above/.claude', 'above'),
      'above/repo/.git/HEAD': '',
      ...extensions('above/repo/.claude', 'root'),
      ...extensions('above/repo/mid/.claude', 'mid'),
      ...extensions('above/repo/mid/pkg/.claude', 'cwd'),
      ...extensions('above/repo/mid/pkg/below/.claude', 'below'),
    });
    const found = await detect({ cwd: at('above/repo/mid/pkg') });
    expect(names(found)).toEqual([
      ...recorded('user', 'config', 'user'),
      ...recorded('project', 'above/repo/.claude', 'root'),
      ...recorded('project', 'above/repo/mid/.claude', 'mid'),
      ...recorded('project', 'above/repo/mid/pkg/.claude', 'cwd'),
    ]);
    expect(names(await detect({ cwd: at('above/repo/mid/pkg'), inherit: false }))).toEqual([]);
  });

  it('records one level of skills, and commands and agents at any level', async () => {
    await files({
      'repo/.git/HEAD': '',
      'repo/.claude/skills/one/SKILL.md': '',
      'repo/.claude/skills/one/inner/SKILL.md': '',
      'repo/.claude/skills/SKILL.md': '',
      'repo/.claude/commands/group/deep/run.md': '',
      'repo/.claude/commands/notes.txt': '',
      'repo/.claude/agents/group/deep/helper.md': '',
      'repo/.claude/agents/notes.txt': '',
      'far/SKILL.md': '',
      'far/agent.md': '',
    });
    await link('far', 'repo/.claude/skills/two');
    await link('far/agent.md', 'repo/.claude/agents/linked.md');
    expect(names(await detect({ cwd: at('repo') }))).toEqual([
      'project:skill:repo/.claude/skills/one/SKILL.md',
      'project:skill:repo/.claude/skills/two/SKILL.md',
      'project:command:repo/.claude/commands/group/deep/run.md',
      'project:agent-definition:repo/.claude/agents/group/deep/helper.md',
      'project:agent-definition:repo/.claude/agents/linked.md',
    ]);
  });

  it('walks to the filesystem root outside Git, but stops below the home directory', async () => {
    await files({
      ...extensions('top/.claude', 'top'),
      ...extensions('top/home/.claude', 'home'),
      ...extensions('top/home/mid/.claude', 'mid'),
      'top/home/mid/dir/file': '',
    });
    const cwd = at('top/home/mid/dir');
    expect(names(await detect({ cwd, home: at('top/home') }))).toEqual(
      recorded('project', 'top/home/mid/.claude', 'mid'),
    );
    // The default configuration directory is HOME/.claude, so its files are the user's.
    expect(
      names(await detect({ cwd, home: at('top/home'), configDir: at('top/home/.claude') })),
    ).toEqual([
      ...recorded('user', 'top/home/.claude', 'home'),
      ...recorded('project', 'top/home/mid/.claude', 'mid'),
    ]);
    expect(names(await detect({ cwd }))).toEqual([
      ...recorded('project', 'top/.claude', 'top'),
      ...recorded('project', 'top/home/.claude', 'home'),
      ...recorded('project', 'top/home/mid/.claude', 'mid'),
    ]);
  });

  it('takes a directory that a linked worktree lacks from the main checkout', async () => {
    await files({
      'main/.git/worktrees/tree/commondir': '../..\n',
      ...extensions('main/.claude', 'main'),
      ...extensions('main/pkg/.claude', 'main-pkg'),
      'tree/.git': `gitdir: ${at('main/.git/worktrees/tree')}\n`,
      'tree/.claude/agents/notes.txt': '',
      'tree/pkg/.claude/skills/pkg/SKILL.md': '',
    });
    expect(names(await detect({ cwd: at('tree/pkg') }))).toEqual([
      'project:skill:main/.claude/skills/main/SKILL.md',
      'project:command:main/.claude/commands/main.md',
      'project:skill:tree/pkg/.claude/skills/pkg/SKILL.md',
    ]);
  });
});

describe('added directories', () => {
  const added = {
    'add/.claude/skills/one/SKILL.md': 'SECRET-SKILL-CANARY',
    'add/.claude/skills/one/inner/SKILL.md': '',
    'add/.claude/skills/flat.md': '',
    'add/.claude/skills/.dot/SKILL.md': '',
    'add/.claude/commands/run.md': '',
    'add/.claude/commands/group/sub.md': '',
    'add/.claude/commands/notes.txt': '',
    'add/.claude/agents/helper.md': '',
    'add/skills/other/SKILL.md': '',
    'add/CLAUDE.md': '@import.md',
    'add/import.md': '',
    'add/.claude/CLAUDE.md': '',
    'add/CLAUDE.local.md': '',
    'add/.claude/rules/r.md': '',
    'add/.claude/rules/scoped.md': '---\npaths: src/**\n---\n',
    'parent/CLAUDE.md': '',
    'parent/second/.claude/skills/two/SKILL.md': '',
    'work/file': '',
  };
  const extensions = [
    'project:skill:add/.claude/skills/.dot/SKILL.md',
    'project:skill:add/.claude/skills/one/SKILL.md',
    'project:command:add/.claude/commands/group/sub.md',
    'project:command:add/.claude/commands/run.md',
    'project:agent-definition:add/.claude/agents/helper.md',
    'project:skill:parent/second/.claude/skills/two/SKILL.md',
  ];
  const shared = [
    'project:claude-md:add/CLAUDE.md',
    'project:claude-md:add/.claude/CLAUDE.md',
    'project:rule:add/.claude/rules/r.md',
  ];
  const addDirs = ['../add', '../parent/second'];

  it('records skills, commands and agents for an inherit call, resolved against cwd', async () => {
    await files(added);
    await files({ 'far/linked/SKILL.md': '' });
    await link('far/linked', 'add/.claude/skills/zlinked');
    const found = await detect({ cwd: at('work'), addDirs });
    expect(names(found)).toEqual([
      ...extensions.slice(0, 2),
      'project:skill:add/.claude/skills/zlinked/SKILL.md',
      ...extensions.slice(2),
    ]);
    expect(JSON.stringify(found)).not.toContain('SECRET-SKILL-CANARY');
    expect(names(await detect({ cwd: at('work') }))).toEqual([]);
  });

  it('adds CLAUDE.md and rule files only with the opt-in', async () => {
    await files(added);
    expect(names(await detect({ cwd: at('work'), addDirs, addedClaudeMd: true }))).toEqual([
      ...extensions,
      ...shared,
      'project:claude-md:add/CLAUDE.local.md',
    ]);
  });

  it('records for a restricted call only the CLAUDE.md and rule files of the opt-in', async () => {
    await files({ ...added, 'config/CLAUDE.md': '', 'work/CLAUDE.md': '' });
    const restricted = { inherit: false, cwd: at('work'), addDirs };
    expect(names(await detect(restricted))).toEqual([]);
    expect(names(await detect({ ...restricted, addedClaudeMd: true }))).toEqual(shared);
  });
});

describe('limits', () => {
  it('lists 64 files of each sort per scope and counts the rest', async () => {
    const many = (count: number, path: (name: string) => string): Record<string, string> =>
      Object.fromEntries(
        Array.from({ length: count }, (_, index) => [path(String(index).padStart(3, '0')), '']),
      );
    await files({
      ...many(66, (name) => `repo/.claude/rules/${name}.md`),
      ...many(65, (name) => `config/skills/${name}/SKILL.md`),
      ...many(67, (name) => `config/agents/${name}.md`),
      'repo/CLAUDE.md': '@notes.md',
      'repo/notes.md': '',
      'repo/.claude/skills/own/SKILL.md': '',
    });
    const found = await detect({ cwd: at('repo') });
    expect(names(found)).toHaveLength(64 * 3 + 3);
    expect(names(found)).toContain('project:claude-md:repo/notes.md');
    expect(names(found)).toContain('project:skill:repo/.claude/skills/own/SKILL.md');
    // Only a warning about project files names the cwd, so a run keeps one for the user's files.
    const user = [
      'Claude may load 1 more user skill file than the 64 recorded.',
      'Claude may load 3 more user agent definition files than the 64 recorded.',
    ];
    expect(found.warnings).toEqual([
      ...user,
      `Claude may load 2 more project rule files for ${at('repo')} than the 64 recorded.`,
    ]);
    await files({ 'other/file': '' });
    expect((await detect({ cwd: at('other') })).warnings).toEqual(user);
  });

  it('stops looking up imports after 1000 paths', async () => {
    const targets = Array.from({ length: 1001 }, (_, index) => `@absent${String(index)}`);
    await files({ 'repo/CLAUDE.md': `${targets.join('\n')}\n@late.md`, 'repo/late.md': '' });
    const found = await detect({ cwd: at('repo') });
    expect(names(found)).toEqual(['project:claude-md:repo/CLAUDE.md']);
    expect(found.warnings).toEqual([
      `Stopped following Claude @imports for ${at('repo')} after 1000 paths; more imported files may load.`,
    ]);
  });
});
