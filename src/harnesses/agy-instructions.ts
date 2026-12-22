import { readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { InstructionSource } from '../harness-kit.js';
import { absent, Collector, kindOf, maxSkills, SkillBudget } from './instruction-files.js';

/*
 * Antigravity CLI (`agy`) instruction and rules discovery based on official documentation
 * (https://antigravity.google/docs/rules/):
 *
 * - User level (under `$HOME/.gemini` and `$HOME/.agents/skills`):
 *   - `$HOME/.gemini/AGENTS.md` and `$HOME/.gemini/GEMINI.md`
 *   - `$HOME/.gemini/config/AGENTS.md` and `$HOME/.gemini/config/GEMINI.md`
 *   - `$HOME/.gemini/config/rules/*.md` (1-level scan)
 *   - `$HOME/.gemini/skills` and `$HOME/.agents/skills` (`SKILL.md` files)
 * - Project level (from the nearest ancestor of `cwd` holding `.git` down to `cwd`, or `cwd` alone):
 *   - `AGENTS.md`, `GEMINI.md`, `.agents/AGENTS.md`, `.agents/GEMINI.md`
 *   - `.agents/rules/*.md` and `.agent/rules/*.md` (1-level scan)
 *   - `.agents/skills` (`SKILL.md` files, skipped when the directory equals `home`)
 *
 * `agy` has no `--ignore-rules` flag, so these files load in every isolation mode, including
 * restricted. Detection records paths and SHA-256 digests only, never file contents, and is a
 * diagnostic outside step identity.
 */

const byName = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

/** Inputs for the Antigravity instruction detectors. @internal */
export interface AgyInstructionOptions {
  /** Working directory of the Antigravity call. */
  readonly cwd: string;
  /** Child home directory; a relative value resolves against `cwd`. Defaults to `os.homedir()`. */
  readonly home?: string | undefined;
  /** Cancellation; an abort rejects instead of becoming a warning. */
  readonly signal?: AbortSignal | undefined;
}

/** Instruction sources found by one detection pass, as paths and digests only. @internal */
export interface AgyInstructionDetection {
  /** User sources first, then project sources from the Git root down to cwd. */
  readonly sources: readonly InstructionSource[];
  /** Skill files found beyond the listing cap, counted but not listed. */
  readonly omittedSkills: number;
  /** Read problems; detection never throws for them. */
  readonly warnings: readonly string[];
}

/** Record all top-level `.md` rule files in `directory` in sorted order. */
async function rulesDirectory(
  found: Collector,
  scope: InstructionSource['scope'],
  directory: string,
  signal: AbortSignal | undefined,
): Promise<void> {
  signal?.throwIfAborted();
  let names: string[];
  try {
    names = (await readdir(directory, { withFileTypes: true }))
      .filter((entry) => !entry.name.startsWith('.') && entry.name.endsWith('.md'))
      .map((entry) => entry.name)
      .sort(byName);
  } catch (error) {
    signal?.throwIfAborted();
    if (!absent(error)) found.fail(directory, error);
    return;
  }
  for (const name of names) await found.add(scope, 'rule', join(directory, name), 'skip');
}

/**
 * Detect user-level instruction and rule files Antigravity loads in every isolation mode.
 * @internal
 */
export async function detectAgyUserInstructionSources(
  options: AgyInstructionOptions,
): Promise<AgyInstructionDetection> {
  const found = new Collector('Antigravity', options.signal);
  const budget = new SkillBudget();
  const home = resolve(options.cwd, options.home ?? homedir());
  const gemini = join(home, '.gemini');
  await found.add('user', 'agents', join(gemini, 'AGENTS.md'), 'skip');
  await found.add('user', 'gemini-md', join(gemini, 'GEMINI.md'), 'skip');
  await found.add('user', 'agents', join(gemini, 'config', 'AGENTS.md'), 'skip');
  await found.add('user', 'gemini-md', join(gemini, 'config', 'GEMINI.md'), 'skip');
  await rulesDirectory(found, 'user', join(gemini, 'config', 'rules'), options.signal);
  await found.skills('user', join(gemini, 'skills'), budget);
  await found.skills('user', join(home, '.agents', 'skills'), budget);
  return { sources: found.sources, omittedSkills: budget.omitted, warnings: found.warnings };
}

/**
 * Detect project-level instruction and rule files Antigravity loads for one working directory.
 * @internal
 */
export async function detectAgyProjectInstructionSources(
  options: AgyInstructionOptions,
): Promise<Pick<AgyInstructionDetection, 'sources' | 'warnings'>> {
  const { signal } = options;
  const found = new Collector('Antigravity', signal);
  const cwd = resolve(options.cwd);
  const home = resolve(cwd, options.home ?? homedir());
  const directories = [cwd];
  try {
    for (let current = cwd; ; current = dirname(current)) {
      signal?.throwIfAborted();
      if ((await kindOf(join(current, '.git'))) !== 'absent') {
        directories.length = 0;
        for (let next = cwd; ; next = dirname(next)) {
          directories.unshift(next);
          if (next === current) break;
        }
        break;
      }
      if (dirname(current) === current) break;
    }
  } catch (error) {
    found.fail(join(cwd, '.git'), error);
  }
  const budget = new SkillBudget();
  for (const directory of directories) {
    await found.add('project', 'agents', join(directory, 'AGENTS.md'), 'skip');
    await found.add('project', 'gemini-md', join(directory, 'GEMINI.md'), 'skip');
    await found.add('project', 'agents', join(directory, '.agents', 'AGENTS.md'), 'skip');
    await found.add('project', 'gemini-md', join(directory, '.agents', 'GEMINI.md'), 'skip');
    await rulesDirectory(found, 'project', join(directory, '.agents', 'rules'), signal);
    await rulesDirectory(found, 'project', join(directory, '.agent', 'rules'), signal);
    if (directory !== home)
      await found.skills('project', join(directory, '.agents', 'skills'), budget);
  }
  if (budget.omitted)
    found.warnings.push(
      `Antigravity loads ${String(budget.omitted)} more project skill file${budget.omitted === 1 ? '' : 's'} for ${cwd} than the ${String(maxSkills)} recorded.`,
    );
  return { sources: found.sources, warnings: found.warnings };
}

/**
 * Detect both user- and project-level instruction sources Antigravity loads for one call. @internal
 */
export async function detectAgyInstructionSources(
  options: AgyInstructionOptions,
): Promise<AgyInstructionDetection> {
  const user = await detectAgyUserInstructionSources(options);
  const project = await detectAgyProjectInstructionSources(options);
  return {
    sources: [...user.sources, ...project.sources],
    omittedSkills: user.omittedSkills,
    warnings: [...user.warnings, ...project.warnings],
  };
}

/** One run warning naming the user-level files Antigravity loads even in restricted mode. @internal */
export function agyInstructionWarning(detection: AgyInstructionDetection): string | undefined {
  const user = detection.sources.filter((source) => source.scope === 'user');
  const files = user.filter((source) => source.kind !== 'skill');
  const skills = user.filter((source) => source.kind === 'skill').length + detection.omittedSkills;
  if (!user.length && !detection.omittedSkills) return undefined;
  const parts = files.map((source) => `${source.path} (sha256 ${source.sha256.slice(0, 12)})`);
  if (skills) parts.push(`${String(skills)} skill description file${skills === 1 ? '' : 's'}`);
  return `Antigravity loads user-level instructions and rules in every isolation mode, including restricted: ${parts.join(', ')}. Results can depend on who runs this workflow; agy has no --ignore-rules flag.`;
}
