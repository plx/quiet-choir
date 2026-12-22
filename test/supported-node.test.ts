import { spawnSync } from 'node:child_process';
import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import packageJson from '../package.json' with { type: 'json' };

const projectRoot = fileURLToPath(new URL('..', import.meta.url));
// The launchers are untyped JavaScript, because they run before anything is loaded or compiled.
const { inCaretRange } = (await import(
  new URL('../bin/supported-node.js', import.meta.url).href
)) as { inCaretRange: (version: string, range: string) => boolean };

describe('inCaretRange', () => {
  it.each([
    ['26.0.0', '^26.0.0', true],
    ['26.15.1', '^26.0.0', true],
    ['26.4.1', '^26.4.2', false],
    ['26.4.2', '^26.4.2', true],
    ['26.5.0', '^26.4.2', true],
    ['26.3.9', '^26.4.2', false],
    ['24.24.0', '^26.0.0', false],
    ['27.0.0', '^26.0.0', false],
    // Numbers, not strings.
    ['26.10.0', '^26.9.0', true],
    ['27.0.0-nightly20261222', '^26.0.0', false],
    ['24.1.0', '^24.0.0 || ^26.0.0', true],
    ['25.9.8', '^24.0.0 || ^26.0.0', false],
  ])('puts %s in %s: %s', (version, range, expected) => {
    expect(inCaretRange(version, range)).toBe(expected);
  });

  it('reads the form engines.node has', () => {
    for (const range of packageJson.engines.node.split('||'))
      expect(range.trim()).toMatch(/^\^\d+\.\d+\.\d+$/u);
    expect(inCaretRange(process.versions.node, packageJson.engines.node)).toBe(true);
  });
});

describe('the launchers', () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'qc-supported-node-'));
    // Only the launchers: neither copy has the CLI module it would go on to load.
    await cp(join(projectRoot, 'bin'), join(root, 'bin'), { recursive: true });
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });
  const launch = async (script: string, range: string) => {
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({ type: 'module', engines: { node: range } }),
    );
    return spawnSync(process.execPath, [join(root, 'bin', script), 'workflow', 'list', '--json'], {
      encoding: 'utf8',
    });
  };

  it.each(['run.js', 'dev.js'])(
    '%s refuses another Node.js before loading the CLI',
    async (name) => {
      const refused = await launch(name, '^99.0.0');
      expect(refused.status).toBe(78);
      expect(refused.stdout).toBe('');
      expect(refused.stderr).toContain(
        `quiet-choir needs Node.js 99.0.0 or a newer 99.x, but ${process.execPath} is ${process.version}. Nothing was run.`,
      );
      expect(refused.stderr).toContain(`run: /full/path/to/node ${join(root, 'bin', name)} ...`);
      expect(refused.stderr).not.toContain('ERR_MODULE_NOT_FOUND');

      // With a supported version the same copy goes on to load the CLI, which is not there.
      const accepted = await launch(name, packageJson.engines.node);
      expect(accepted.status).toBe(1);
      expect(accepted.stderr).toContain('ERR_MODULE_NOT_FOUND');
    },
  );
});
