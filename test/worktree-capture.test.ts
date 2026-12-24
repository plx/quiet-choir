import { describe, expect, it } from 'vitest';
import {
  capturePathspecs,
  capturedSymlinks,
  coveringName,
  rawTreeChanges,
  stepNames,
  symlinkEscapes,
  untrackedPaths,
  exactPattern,
  hasTrackedChange,
} from '../src/workflow/runtime/worktree-capture.js';

const oid = 'a'.repeat(40);
const other = 'b'.repeat(40);
const zero = '0'.repeat(40);

describe('hasTrackedChange', () => {
  it.each([
    ['', false],
    ['?? new\0!! .env\0', false],
    ['?? new\0 M a.txt\0', true],
    ['D  gone\0', true],
    ['R  now\0?? then\0', true],
  ])('%j', (output, changed) => {
    expect(hasTrackedChange(output)).toBe(changed);
  });
});

describe('exactPattern', () => {
  it.each([
    ['node_modules', '/node_modules'],
    ['a b/[x]*?', '/a\\ b/\\[x]\\*\\?'],
    ['back\\slash', '/back\\\\slash'],
    ['!not #this', '/!not\\ #this'],
  ])('%s', (path, pattern) => {
    expect(exactPattern(path)).toBe(pattern);
  });
});

describe('untrackedPaths', () => {
  it.each([
    ['nothing', '', []],
    ['a file', '?? node_modules\0', ['node_modules']],
    ['a collapsed directory without its slash', '?? deps/\0?? a.txt\0', ['deps', 'a.txt']],
    ['names with spaces and newlines', '?? my file\0?? line\nbreak\0', ['my file', 'line\nbreak']],
    ['non-untracked entries ignored', ' M file.txt\0A  new.ts\0?? setup.out\0', ['setup.out']],
    ['a rename source field skipped', 'R  renamed.txt\0original.txt\0?? x\0', ['x']],
    ['a missing trailing NUL', '?? last', ['last']],
  ])('%s', (_label, output, expected) => {
    expect(untrackedPaths(output)).toEqual(expected);
  });

  it('adds the ignored paths on request', () => {
    const output = ' M file.txt\0?? new/\0!! .env\0!! node_modules/\0';
    expect(untrackedPaths(output)).toEqual(['new']);
    expect(untrackedPaths(output, true)).toEqual(['new', '.env', 'node_modules']);
  });
});

describe('coveringName', () => {
  it.each([
    ['the name itself', 'a/.env', 'a/.env'],
    ['a file below a named directory', 'deps/x/y.js', 'deps'],
    ['a name that only starts the same', 'deps2/x', undefined],
    ['a directory above a name', 'a', undefined],
    ['another file', 'b.txt', undefined],
  ])('%s', (_label, path, expected) => {
    expect(coveringName(path, new Set(['deps', 'a/.env']))).toBe(expected);
  });
});

describe('stepNames', () => {
  it.each([
    ['everything when nothing was prepared', ['.env', 'dist'], [], ['.env', 'dist']],
    ['not what an earlier preparation made', ['.env', 'dist'], ['.env'], ['dist']],
    ['not a directory in place of its prepared file', ['a', 'b'], ['a/.env'], ['b']],
    ['not a file in place of its prepared directory', ['deps/x.js'], ['deps'], []],
    ['a file beside a prepared one', ['a/x.js'], ['a/.env'], ['a/x.js']],
  ])('%s', (_label, left, prior, expected) => {
    expect(stepNames(left, prior)).toEqual(expected);
  });
});

const glob = (pattern: string) => `:(exclude,glob,top)${pattern}`;

describe('capturePathspecs', () => {
  it.each([
    ['everything', [], [], []],
    [
      'literal setup paths',
      ['node_modules', 'a*b', 'é/x'],
      [],
      [
        ':(exclude,literal,top)node_modules',
        ':(exclude,literal,top)a*b',
        ':(exclude,literal,top)é/x',
      ],
    ],
    [
      'patterns with a wildcard, after setup paths',
      ['deps'],
      ['**/*.log', 'tmp/**', '*.o', '.cache/v?', 'é/**'],
      [
        ':(exclude,literal,top)deps',
        ...['**/*.log', '[t]mp/**', '*.o', '.[c]ache/v?', 'é/**'].map(glob),
      ],
    ],
    [
      'patterns without a wildcard and what is in them',
      [],
      ['out', 'tmp/', './a/b'],
      ['[o]ut', '[o]ut/**', '[t]mp/', '[t]mp/**', './a/b', './a/b/**'].map(glob),
    ],
  ])('%s', (_label, setup, patterns, expected) => {
    expect(capturePathspecs(setup, patterns)).toBe(['.', ...expected, ''].join('\0'));
  });
});

describe('rawTreeChanges and capturedSymlinks', () => {
  const output = [
    `:000000 120000 ${zero} ${oid} A`,
    'link',
    `:100644 100644 ${other} ${oid} M`,
    'src/b.ts',
    `:100644 120000 ${oid} ${oid} T`,
    'became link',
    `:120000 120000 ${oid} ${oid} M`,
    'dir/moved link',
    `:120000 000000 ${oid} ${zero} D`,
    'gone',
    '',
  ].join('\0');

  it('parses modes, status and paths', () => {
    expect(rawTreeChanges(output)).toEqual([
      { oldMode: '000000', newMode: '120000', oldOid: zero, oid, status: 'A', path: 'link' },
      { oldMode: '100644', newMode: '100644', oldOid: other, oid, status: 'M', path: 'src/b.ts' },
      { oldMode: '100644', newMode: '120000', oldOid: oid, oid, status: 'T', path: 'became link' },
      {
        oldMode: '120000',
        newMode: '120000',
        oldOid: oid,
        oid,
        status: 'M',
        path: 'dir/moved link',
      },
      { oldMode: '120000', newMode: '000000', oldOid: oid, oid: zero, status: 'D', path: 'gone' },
    ]);
  });

  it('keeps added, modified and type-changed symlinks only', () => {
    expect(capturedSymlinks(rawTreeChanges(output)).map(({ path }) => path)).toEqual([
      'link',
      'became link',
      'dir/moved link',
    ]);
  });

  it('skips malformed fields', () => {
    expect(rawTreeChanges('garbage\0:1 2\0path\0')).toEqual([]);
  });
});

describe('symlinkEscapes', () => {
  it.each([
    ['an absolute target', 'link', '/tmp/elsewhere', true],
    ['a Windows drive target', 'link', 'C:\\deps', true],
    ['a parent of a top-level link', 'link', '../outside', true],
    ['climbing out from a nested link', 'a/b/link', '../../../x', true],
    ['two levels up from a one-level link', 'a/rel', '../../outside', true],
    ['a sibling', 'link', 'file.txt', false],
    ['a dot target', 'link', '.', false],
    ['the root from a nested link', 'a/b/link', '../../file', false],
    ['within a nested directory', 'a/link', '../b/./c', false],
    ['down then up inside', 'link', 'x/../y', false],
    ['an empty target', 'link', '', false],
  ])('%s', (_label, link, target, expected) => {
    expect(symlinkEscapes(link, target)).toBe(expected);
  });
});
