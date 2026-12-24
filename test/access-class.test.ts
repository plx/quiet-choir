// The access classes, the run-wide grants and the rule that classes a role (ADR 0010, #779).
import { describe, expect, it } from 'vitest';
import { claudeDefinition, codexDefinition } from '../src/harnesses/builtins/definitions.js';
import {
  accessClasses,
  accessIncludes,
  accessWords,
  isElevated,
  isRunWideGrant,
  joinAccess,
  runWideGrantsCover,
  runWideGrantsFor,
} from '../src/workflow/runtime/access-class.js';
import { controlAccess } from '../src/workflow/runtime/profiles.js';
import type { AccessClass } from '../src/index.js';

/** The rule table of ADR 0010 and docs/roster.md: what a role has, its class, and the grants. */
const rules: readonly [
  harness: 'claude' | 'codex',
  options: Parameters<typeof controlAccess>[1],
  access: AccessClass,
  grants: readonly string[],
][] = [
  ['claude', {}, 'none', []],
  ['claude', { tools: ['Read', 'Grep', 'Glob'] }, 'read', []],
  ['claude', { tools: ['WebSearch'] }, 'read', []],
  ['claude', { tools: ['WebFetch'] }, 'read+network', ['network']],
  ['claude', { tools: ['Read', 'WebFetch'] }, 'read+network', ['network']],
  // As with Bash, a narrower allowed rule does not change the class.
  [
    'claude',
    { tools: ['WebFetch'], allowedTools: ['WebFetch(domain:github.com)'] },
    'read+network',
    ['network'],
  ],
  ['claude', { tools: ['Read', 'Edit'] }, 'write', ['write']],
  ['claude', { tools: ['WebFetch', 'Edit'] }, 'write+network', ['write', 'network']],
  // A shell, an MCP server or an unknown tool can reach the network, so exec includes it.
  ['claude', { tools: ['Bash'] }, 'exec', ['exec']],
  ['claude', { tools: ['WebFetch', 'Bash'] }, 'exec', ['exec']],
  ['claude', { tools: ['mcp__tracker__search'] }, 'exec', ['exec']],
  ['claude', { mcpServers: {} }, 'exec', ['exec']],
  ['codex', {}, 'read', []],
  ['codex', { webSearch: 'cached' }, 'read', []],
  ['codex', { webSearch: 'live' }, 'read+network', ['network']],
  ['codex', { sandbox: 'workspace-write' }, 'write', ['write']],
  ['codex', { sandbox: 'workspace-write', networkAccess: false }, 'write', ['write']],
  [
    'codex',
    { sandbox: 'workspace-write', networkAccess: true },
    'write+network',
    ['write', 'network'],
  ],
  [
    'codex',
    { sandbox: 'workspace-write', webSearch: 'live' },
    'write+network',
    ['write', 'network'],
  ],
  [
    'codex',
    { sandbox: 'workspace-write', networkAccess: true, isolation: 'inherit' },
    'exec',
    ['exec'],
  ],
];

describe('access classes', () => {
  it.each(rules)('class %s %j as %s', (harness, options, access, grants) => {
    expect(controlAccess(harness, options)).toBe(access);
    // The registered definitions state the same class as the resolver.
    const definition = harness === 'claude' ? claudeDefinition : codexDefinition;
    expect(definition.access?.(options)).toBe(access);
    expect(isElevated(access)).toBe(grants.length > 0);
    if (grants.length === 0) return;
    expect(runWideGrantsFor(access)).toEqual(grants);
    expect(runWideGrantsCover(access, grants)).toBe(true);
    // Each grant of the suggestion is needed.
    for (const omitted of grants)
      expect(
        runWideGrantsCover(
          access,
          grants.filter((grant) => grant !== omitted),
        ),
      ).toBe(false);
  });

  it('cover each class by exactly the run-wide grants that hold it', () => {
    const covered = (...grants: string[]) =>
      accessClasses.filter((access) => runWideGrantsCover(access, grants));
    expect(covered()).toEqual([]);
    expect(covered('Reviewer')).toEqual([]);
    expect(covered('network')).toEqual(['none', 'read', 'read+network']);
    expect(covered('write')).toEqual(['none', 'read', 'write']);
    expect(covered('write', 'network')).toEqual(accessClasses.filter((name) => name !== 'exec'));
    expect(covered('exec')).toEqual(accessClasses);
    expect(covered('all')).toEqual(accessClasses);
  });

  it('order and join the classes with the network beside read and write', () => {
    expect(accessIncludes('write', 'read+network')).toBe(false);
    expect(accessIncludes('read+network', 'write')).toBe(false);
    expect(accessIncludes('write+network', 'read+network')).toBe(true);
    expect(accessIncludes('exec', 'write+network')).toBe(true);
    expect(joinAccess('read+network', 'write')).toBe('write+network');
    expect(joinAccess('none', 'read')).toBe('read');
    for (const a of accessClasses)
      for (const b of accessClasses) {
        const joined = joinAccess(a, b);
        expect(joinAccess(b, a)).toBe(joined);
        expect(accessIncludes(joined, a) && accessIncludes(joined, b)).toBe(true);
      }
  });

  it('reserve the words that a grant could name', () => {
    expect([...accessWords].sort()).toEqual(['all', 'exec', 'network', 'none', 'read', 'write']);
    expect(accessWords.filter(isRunWideGrant).sort()).toEqual(['all', 'exec', 'network', 'write']);
    expect(isRunWideGrant('toString')).toBe(false);
  });
});
