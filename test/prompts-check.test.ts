// Load-time prompt checks (ADR 0064 section 3, #581): checkPromptSets on temporary template roots.
import { existsSync, readdirSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { definePrompts, z } from '../src/index.js';
import { checkPromptSets, promptRootFiles } from '../src/workflow/prompts/check.js';
import { renderString } from '../src/workflow/prompts/engine.js';
import { promptSetDescriptor } from '../src/workflow/prompts/prompt.js';
import { decodeStringLiteral, scanTemplate } from '../src/workflow/prompts/scan.js';

// The bundled packages' prompt indexes import `quiet-choir`, which resolves to dist/; map it to src/.
vi.mock('quiet-choir', () => import('../src/index.js'));

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});
async function root(files: Readonly<Record<string, string>>): Promise<string> {
  const parent = await mkdtemp(join(tmpdir(), 'choir-prompt-check-'));
  directories.push(parent);
  await writeFile(join(parent, 'outside.md'), 'outside');
  const directory = join(parent, 'prompts');
  await mkdir(directory);
  for (const [name, text] of Object.entries(files)) {
    await mkdir(dirname(join(directory, name)), { recursive: true });
    await writeFile(join(directory, name), text);
  }
  return directory;
}
/** Check one entry `Main` over `Main.md` with `params`. */
async function check(
  files: Readonly<Record<string, string>>,
  params: z.ZodObject = z.object({}),
  description?: string,
) {
  const directory = await root(files);
  const set = definePrompts(directory, {
    Main: { file: 'Main.md', params, ...(description === undefined ? {} : { description }) },
  });
  const descriptor = promptSetDescriptor(set);
  if (!descriptor) throw new Error('Expected a prompt set descriptor.');
  const result = checkPromptSets([descriptor]);
  return { directory, ...result, entry: result.sets[0]?.entries[0] };
}

describe('checkPromptSets errors', () => {
  it.for([
    [
      'an undeclared variable',
      { 'Main.md': 'Hi {{ name }} and {{ nmae }}' },
      z.object({ name: z.string() }),
      'Prompt Main (Main.md): reads variable nmae, which its params schema does not declare',
    ],
    [
      'a nested path missing from a plain object schema',
      { 'Main.md': '{{ issue.number }} {{ issue.titel }}' },
      z.object({ issue: z.object({ number: z.number(), title: z.string() }).optional() }),
      'Prompt Main (Main.md): reads issue.titel, which its params schema does not declare',
    ],
    [
      'a computed include',
      { 'Main.md': 'a\n{% include name %}' },
      z.object({ name: z.string() }),
      'Prompt Main (Main.md): Main.md:2: {% include name %} has a computed or list target',
    ],
    [
      'a list include',
      { 'Main.md': '{% include ["a.md", "b.md"] %}', 'a.md': '' },
      z.object({}),
      '{% include ["a.md", "b.md"] %} has a computed or list target',
    ],
    [
      'a concatenated include',
      { 'Main.md': '{% include "a" ~ ".md" %}', 'a.md': '' },
      z.object({}),
      'must have exactly one string literal target',
    ],
    [
      'ignore missing',
      { 'Main.md': '{%- include "a.md" ignore missing -%}', 'a.md': '' },
      z.object({}),
      'Main.md:1: {% include "a.md" ignore missing %} uses ignore missing',
    ],
    [
      'an include that escapes the root',
      { 'Main.md': '{% include "../outside.md" %}' },
      z.object({}),
      'Main.md:1: include target "../outside.md" resolves outside the prompt root',
    ],
    [
      'an absolute extends target',
      { 'Main.md': '{% extends "/etc/base.md" %}' },
      z.object({}),
      'extends target "/etc/base.md" is absolute',
    ],
    [
      'a missing include',
      { 'Main.md': '{% include "_fragments/none.md" %}' },
      z.object({}),
      'Main.md:1: include target "_fragments/none.md" (_fragments/none.md) does not exist',
    ],
    [
      'the random filter',
      { 'Main.md': '{{ items | random }}' },
      z.object({ items: z.array(z.string()) }),
      'Main.md:1: {{ items | random }} uses the random filter',
    ],
    [
      'a random filter block',
      { 'Main.md': '{% filter random %}ab{% endfilter %}' },
      z.object({}),
      'uses the random filter',
    ],
    [
      'randrange',
      { 'Main.md': 'x\n\n{{ randrange(10) }}' },
      z.object({}),
      'Main.md:3: {{ randrange(10) }} names randrange',
    ],
    [
      'lipsum',
      { 'Main.md': '{% set filler = lipsum(2) %}{{ filler }}' },
      z.object({}),
      'names lipsum',
    ],
    [
      'lipsum in a fragment',
      { 'Main.md': '{% include "_fragments/a.md" %}', '_fragments/a.md': '\n{{ lipsum() }}' },
      z.object({}),
      'Prompt Main (Main.md): _fragments/a.md:2: {{ lipsum() }} names lipsum',
    ],
    [
      'a bad front matter key',
      { 'Main.md': '---\ntitle: Main\n---\nbody' },
      z.object({}),
      'Prompt Main (Main.md): Main.md:2: front matter may hold only a description key',
    ],
    [
      'an unparsable fragment',
      { 'Main.md': '{% include "_fragments/a.md" %}', '_fragments/a.md': 'ok\n{% for %}' },
      z.object({}),
      'syntax error',
    ],
    ['a missing entry file', {}, z.object({}), 'template file Main.md does not exist under'],
    ['a syntax error', { 'Main.md': '{{ a +  }}' }, z.object({}), 'Prompt Main (Main.md): '],
  ] as const)('reports %s', async ([, files, params, message]) => {
    const { errors } = await check(files, params);
    expect(errors).toEqual(expect.arrayContaining([expect.stringContaining(message)]));
  });

  it.for([
    ['a decoded quote', '{% include "it\\\'s.md" %}', { text: 'quote' }],
    ['a decoded slash', "{% include '_fragments\\/a.md' %}", { text: 'a' }],
    [
      'a backslash that survives decoding',
      '{% include "a\\\\b.md" %}',
      'include target "a\\\\b.md" contains a backslash',
    ],
    [
      'a malformed escape',
      '{% include "a\\u12.md" %}',
      'Main.md:1: {% include "a\\u12.md" %} has a malformed escape in its target literal "a\\u12.md"',
    ],
  ] as const)('decodes target escapes before checking paths: %s', async ([, main, expected]) => {
    const { directory, errors } = await check({
      'Main.md': main,
      "it's.md": 'quote',
      '_fragments/a.md': 'a',
      'a\\b.md': 'backslash',
    });
    if (typeof expected === 'string')
      expect(errors).toEqual(expect.arrayContaining([expect.stringContaining(expected)]));
    else {
      expect(errors).toEqual([]);
      const set = definePrompts(directory, { Main: { file: 'Main.md', params: z.object({}) } });
      expect(set.Main({}).text).toBe(expected.text);
    }
  });

  it('refuses a symlinked fragment that leaves the root', async () => {
    const directory = await root({ 'Main.md': '{% include "_fragments/link.md" %}' });
    await mkdir(join(directory, '_fragments'));
    await symlink(join(directory, '..', 'outside.md'), join(directory, '_fragments', 'link.md'));
    const descriptor = promptSetDescriptor(
      definePrompts(directory, { Main: { file: 'Main.md', params: z.object({}) } }),
    );
    if (!descriptor) throw new Error('Expected a descriptor.');
    expect(checkPromptSets([descriptor]).errors).toEqual([
      expect.stringMatching(
        /^Prompt Main \(Main\.md\): _fragments\/link\.md: .*outside the prompt root/u,
      ),
    ]);
  });

  it.for([
    ['the root', '..'],
    ['its own directory', '.'],
  ] as const)(
    'refuses at check and at render a template reached through a link back to %s',
    async ([, target]) => {
      const directory = await root({ 'Main.md': '{% include "sub/up/A.md" %}', 'A.md': 'a' });
      await mkdir(join(directory, 'sub'));
      await writeFile(join(directory, 'sub', 'A.md'), 'a');
      await symlink(target, join(directory, 'sub', 'up'));
      const set = definePrompts(directory, {
        Main: { file: 'Main.md', params: z.object({}) },
        Direct: { file: 'sub/up/A.md', params: z.object({}) },
      });
      const descriptor = promptSetDescriptor(set);
      if (!descriptor) throw new Error('Expected a descriptor.');
      const loops =
        'traverses a directory symlink that loops back to an ancestor directory (sub/up)';
      expect(checkPromptSets([descriptor]).errors).toEqual([
        expect.stringMatching(/^Prompt Main \(Main\.md\): sub\/up\/A\.md: /u),
        expect.stringMatching(/^Prompt Direct \(sub\/up\/A\.md\): sub\/up\/A\.md: /u),
      ]);
      for (const error of checkPromptSets([descriptor]).errors) expect(error).toContain(loops);
      expect(() => set.Main({})).toThrow(loops);
      expect(() => set.Direct({})).toThrow(loops);
      expect(promptRootFiles(directory)).not.toContain(join(directory, 'sub', 'up', 'A.md'));
    },
  );

  it('refuses a template reached through a directory link that leaves the root', async () => {
    const directory = await root({ 'Main.md': '{% include "away/prompts/A.md" %}', 'A.md': 'a' });
    await symlink('..', join(directory, 'away'));
    const descriptor = promptSetDescriptor(
      definePrompts(directory, { Main: { file: 'Main.md', params: z.object({}) } }),
    );
    if (!descriptor) throw new Error('Expected a descriptor.');
    expect(checkPromptSets([descriptor]).errors).toEqual([
      expect.stringContaining('traverses a directory symlink that leaves the prompt root (away)'),
    ]);
  });

  it('renders and lists a template reached through an in-root link to a sibling directory', async () => {
    const directory = await root({
      'Main.md': '{% include "sub/sibling/A.md" %}',
      'other/A.md': 'a',
    });
    await mkdir(join(directory, 'sub'));
    await symlink(join('..', 'other'), join(directory, 'sub', 'sibling'));
    const set = definePrompts(directory, { Main: { file: 'Main.md', params: z.object({}) } });
    const descriptor = promptSetDescriptor(set);
    if (!descriptor) throw new Error('Expected a descriptor.');
    expect(checkPromptSets([descriptor]).errors).toEqual([]);
    expect(set.Main({}).text).toBe('a');
    expect(promptRootFiles(directory)).toContain(join(directory, 'sub', 'sibling', 'A.md'));
  });

  it('aggregates every error of every entry and set', async () => {
    const first = await root({ 'A.md': '{{ a }}', 'B.md': '{{ b | random }}' });
    const second = await root({ 'C.md': '{% include x %}' });
    const sets = [
      definePrompts(first, {
        A: { file: 'A.md', params: z.object({}) },
        B: { file: 'B.md', params: z.object({ b: z.string() }) },
      }),
      definePrompts(second, { C: { file: 'C.md', params: z.object({ x: z.string() }) } }),
    ].map((set) => promptSetDescriptor(set));
    if (sets.some((set) => set === undefined)) throw new Error('Expected descriptors.');
    const { errors } = checkPromptSets(sets as never);
    expect(errors).toHaveLength(3);
    expect(errors[0]).toMatch(/^Prompt A \(A\.md\): reads variable a/u);
    expect(errors[1]).toMatch(/^Prompt B \(B\.md\): B\.md:1: .* random/u);
    expect(errors[2]).toMatch(/^Prompt C \(C\.md\): C\.md:1: .*computed/u);
  });
});

describe('checkPromptSets results', () => {
  it('reports variables and description, and warns on an unused key but not one a fragment reads', async () => {
    const { errors, entry } = await check(
      {
        'Main.md':
          '---\ndescription: From front matter\n---\n# {{ title }}\n{% for thread in threads %}{% include "_fragments/thread.md" %}{% endfor %}',
        // The fragment reads its includer's loop variable and a key the entry never names.
        '_fragments/thread.md': '- {{ thread.body }} ({{ footer }})',
      },
      z.object({
        title: z.string(),
        threads: z.array(z.object({ body: z.string() })),
        footer: z.string(),
        unused: z.number().optional(),
      }),
    );
    expect(errors).toEqual([]);
    expect(entry).toEqual({
      name: 'Main',
      file: 'Main.md',
      description: 'From front matter',
      variables: ['threads', 'title'],
      warnings: [
        'Prompt Main (Main.md): parameter unused is never read by the template or its includes',
      ],
    });
  });

  it('prefers the entry description, and counts an extends parent and its imported macro', async () => {
    const { errors, entry } = await check(
      {
        'Main.md':
          '---\ndescription: ignored\n---\n{% extends "_fragments/base.md" %}{% block body %}{{ body }}{% endblock %}',
        '_fragments/base.md':
          '{% from "macros.md" import shout %}{{ heading }}\n{% block body %}{% endblock %}{{ shout(heading) }}',
        '_fragments/macros.md':
          '{% macro shout(text) %}{{ text | upper }}{{ macroOnly }}{% endmacro %}',
      },
      z.object({ body: z.string(), heading: z.string(), macroOnly: z.string() }),
      'From the entry',
    );
    expect(errors).toEqual([]);
    expect(entry?.description).toBe('From the entry');
    expect(entry?.warnings).toEqual([]);
  });

  // An imported macro reads the render's root context whatever the import's context clause says.
  it.for([
    ['import as', '{% import "_fragments/m.md" as m %}{{ m.show() }}'],
    ['import as with context', '{% import "_fragments/m.md" as m with context %}{{ m.show() }}'],
    [
      'import as without context',
      '{% import "_fragments/m.md" as m without context %}{{ m.show() }}',
    ],
    ['from import', '{% from "_fragments/m.md" import show %}{{ show() }}'],
  ] as const)('counts a key read only inside a macro reached by %s', async ([, main]) => {
    const { directory, errors, entry } = await check(
      { 'Main.md': main, '_fragments/m.md': '{% macro show() %}{{ secret }}{% endmacro %}' },
      z.object({ secret: z.string(), unused: z.string().optional() }),
    );
    expect(errors).toEqual([]);
    expect(entry?.warnings).toEqual([
      'Prompt Main (Main.md): parameter unused is never read by the template or its includes',
    ]);
    const set = definePrompts(directory, {
      Main: { file: 'Main.md', params: z.object({ secret: z.string() }) },
    });
    expect(set.Main({ secret: 'S' }).text).toBe('S');
  });

  it('accepts engine globals, loop variables, prose about random, and tags inside comments and raw blocks', async () => {
    const { errors, entry } = await check(
      {
        'Main.md': [
          'Pick a random reviewer; randrange and lipsum are only words here.',
          '{# {% include name %} {{ x | random }} #}',
          '{% raw %}{% include computed %}{{ lipsum() }}{% endraw %}',
          '{%- raw -%} {% extends x %} {%- endraw -%}',
          '{% for i in range(3) %}{{ loop.index }}{% endfor %}{{ dict(a=1) | tojson }}',
          '{{ "a | random" }}{% set ns = namespace(n=0) %}{{ ns.n }}',
          '{{ issue.labels[0].name }}{{ meta.anything }}{{ open.whatever }}',
        ].join('\n'),
      },
      z.object({
        issue: z.object({ labels: z.array(z.object({ name: z.string() })) }),
        meta: z.record(z.string(), z.string()),
        open: z.object({}).loose(),
      }),
    );
    expect(errors).toEqual([]);
    expect(entry?.variables).toEqual(['issue', 'meta', 'open']);
  });

  it('accepts literal include, import and from forms with context clauses', async () => {
    const { errors } = await check(
      {
        'Main.md': [
          '{%- include "_fragments/a.md" -%}',
          "{% include '_fragments/a.md' without context %}",
          '{% import "_fragments/m.md" as m with context %}',
          '{% from "_fragments/m.md" import hello as hi, other %}',
          '{{ m.hello() }}{{ hi() }}{{ other() }}',
        ].join('\n'),
        '_fragments/a.md': 'a',
        '_fragments/m.md': '{% macro hello() %}h{% endmacro %}{% macro other() %}o{% endmacro %}',
      },
      z.object({}),
    );
    expect(errors).toEqual([]);
  });
});

// MiniJinja looks up a filter or test only when it renders the expression, so a misspelled one in a
// branch that a rehearsal does not take would fail after paid calls (#915).
describe('checkPromptSets filters and tests (#915)', () => {
  const params = z.object({ a: z.boolean(), x: z.string(), xs: z.array(z.string()) });

  it.for([
    ['a filter', '{% if a %}{{ x | or_nome }}{% endif %}', 'filter or_nome'],
    ['a filter behind another', '{{ x | default("|") | trimm }}', 'filter trimm'],
    ['a filter block', '{% filter uper %}a{% endfilter %}', 'filter uper'],
    ['a second filter of a block', '{% filter upper | trimm %}a{% endfilter %}', 'filter trimm'],
    ['a filter in a block set', '{% set y | trimm %}a{% endset %}{{ y }}', 'filter trimm'],
    ['a dotted filter', '{{ x | upper.first }}', 'filter upper.first'],
    ['a date-time filter', '{{ x | dateformat }}', 'filter dateformat'],
    ['a test', '{% if x is evne %}b{% endif %}', 'test evne'],
    ['a negated test', '{{ (a) is not evne }}', 'test evne'],
    ['a test of a string', '{{ "a" is strng }}', 'test strng'],
    ['a test of a list item', '{{ xs[0] is strng }}', 'test strng'],
    ['a Python constant', '{{ x is None }}', 'test None'],
    ['a test after another', '{{ x is defined and x is evne }}', 'test evne'],
  ] as const)('refuses %s that does not exist', async ([, tag, what]) => {
    const { errors } = await check({ 'Main.md': `one\n${tag}` }, params);
    expect(errors).toEqual([
      expect.stringMatching(
        new RegExp(
          `^Prompt Main \\(Main\\.md\\): Main\\.md:2: \\{.*\\} uses the ${what}, which does not exist$`,
          'u',
        ),
      ),
    ]);
  });

  it('names the file and line in a fragment', async () => {
    const { errors } = await check({
      'Main.md': '{% include "_fragments/a.md" %}',
      '_fragments/a.md': '\n{% for t in [1] %}{{ t | or_nome }}{% endfor %}',
    });
    expect(errors).toEqual([
      'Prompt Main (Main.md): _fragments/a.md:2: {{ t | or_nome }} uses the filter or_nome, which does not exist',
    ]);
  });

  it('reports the random filter once, as nondeterministic', async () => {
    const { errors } = await check(
      { 'Main.md': '{{ xs | random }}{% filter random %}{% endfilter %}' },
      params,
    );
    expect(errors).toHaveLength(2);
    for (const error of errors) expect(error).toContain('uses the random filter');
  });

  it('accepts every built-in filter and test, and or_none', async () => {
    const filters =
      'abs attr batch bool capitalize chain count d default dictsort e escape first float format groupby indent int items join last length lines list lower map max min or_none pprint reject rejectattr replace reverse round safe select selectattr slice sort split string sum title tojson trim unique upper urlencode zip';
    const tests =
      'boolean defined divisibleby endingwith eq equalto escaped even false filter float ge greaterthan gt in integer iterable le lessthan lower lt mapping ne none number odd safe sameas sequence startingwith string test true undefined upper';
    const { errors } = await check(
      {
        'Main.md': [
          ...filters.split(' ').map((name) => `{{ x | ${name} }}`),
          ...tests.split(' ').map((name) => `{{ x is ${name} }}{{ x is not ${name} }}`),
        ].join('\n'),
      },
      params,
    );
    expect(errors).toEqual([]);
  });

  it.for([
    ['a comment', '{# {{ x | nope }} {{ x is nope }} #}'],
    ['a raw block', '{% raw %}{{ x | nope }} {{ x is nope }}{% endraw %}'],
    ['a string', '{{ "x | nope, x is nope" }}'],
    ['prose', 'x | nope, x is nope'],
    ['a variable named is', '{{ is }}{% if is and x %}{% endif %}{{ [is or x, not is and x] }}'],
    ['a loop over a variable named is', '{% for is in xs %}{{ is is defined }}{% endfor %}'],
    ['a key named is', '{% set o = dict(is=1) %}{{ o.is and x }}{{ o["is"] }}'],
  ] as const)('ignores names in %s', async ([, source]) => {
    const { errors } = await check(
      { 'Main.md': source },
      z.object({ is: z.string(), x: z.string(), xs: z.array(z.string()) }),
    );
    expect(errors).toEqual([]);
  });
});

describe('checkPromptSets line joins (#765)', () => {
  const params = z.object({
    a: z.string(),
    b: z.string().optional(),
    xs: z.array(z.string()).optional(),
  });
  const next = 'so the next line joins this one';
  const lost = 'so the blank line that follows is lost';
  const joinWarnings = async (files: Readonly<Record<string, string>>) => {
    const { errors, entry } = await check(files, params);
    expect(errors).toEqual([]);
    return (entry?.warnings ?? []).filter((warning) => !warning.includes('is never read'));
  };

  it.for([
    [
      'text and an endif',
      'x\nAt {{ a }}{% if b %}:{{ b }}{% endif %}\nNext',
      2,
      '{% endif %}',
      next,
    ],
    [
      'an expression and an endfor',
      '{% for x in xs %}{{ x }}{% endfor %}\nB',
      1,
      '{% endfor %}',
      next,
    ],
    ['an opening tag', 'At {{ a }}{% if b %}\n({{ b }}){% endif %}', 1, '{% if b %}', next],
    ['a comment', 'A{# note #}\nB', 1, 'a {# #} comment', next],
    ['the end of a raw block', '{% raw %}{{ a }}{% endraw %}\nB', 1, '{% endraw %}', next],
    ['a carriage return', 'A{% if b %}b{% endif %}\r\nB', 1, '{% endif %}', next],
    ['a paragraph break', 'A{% if b %}b{% endif %}\n\nB', 1, '{% endif %}', lost],
    [
      'a nested block',
      '{% if a %}\nA{% if b %}b{% endif %}\n{% endif %}\nB',
      2,
      '{% endif %}',
      next,
    ],
    [
      'a loop item',
      '{% for x in xs %}\n- {{ x }}{% if b %}!{% endif %}\n{% endfor %}',
      2,
      '{% endif %}',
      next,
    ],
    [
      'an include after it',
      'A{% if b %}b{% endif %}\n{% include "_fragments/f.md" %}',
      1,
      '{% endif %}',
      next,
    ],
    [
      'a line with a captured block',
      'A {% set s %}s{% endset %}\n{{ s }}',
      1,
      '{% endset %}',
      next,
    ],
    [
      'a branch before text that follows the chain',
      '{% if a %}\nA{% if b %}b{% endif %}\n{% else %}\nB\n{% endif %}\nC',
      2,
      '{% endif %}',
      next,
    ],
    [
      'a line that every branch joins',
      'A{% if b %}b{% endif %}\n{% if a %}\n{% else %}\nB\n{% endif %}',
      1,
      '{% endif %}',
      next,
    ],
    [
      'an else after text that comes before the chain',
      'At {% if a %}{{ a }}{% else %}\nB{% endif %}',
      1,
      '{% else %}',
      next,
    ],
    [
      'a loop item in one branch',
      '{% for x in xs %}\n{% if a %}\nA{% if b %}b{% endif %}\n{% else %}\nB\n{% endif %}\n{% endfor %}',
      3,
      '{% endif %}',
      next,
    ],
  ] as const)('warns once about %s', async ([, main, line, tag, effect]) => {
    const warnings = await joinWarnings({ 'Main.md': main, '_fragments/f.md': 'f' });
    expect(warnings).toEqual([expect.stringContaining(effect)]);
    expect(warnings[0]).toContain(`Prompt Main (Main.md): Main.md:${String(line)}: ${tag} ends a`);
    expect(warnings[0]).toContain(tag.startsWith('a ') ? 'End it with +#}' : 'End it with +%}');
  });

  it.for([
    ['a + closer', 'A{% if b %}b{% endif +%}\nB{# note +#}\nC'],
    ['a - closer', 'A{% if b %}b{% endif -%}\nB{# note -#}\nC'],
    [
      'a next tag that strips the line break itself',
      'A{% if b %}b{% endif %}\n{%- if b %} c{% endif %}',
    ],
    [
      'tag-only lines',
      'A\n{% if b %}\n  {% for x in xs %}{# each #}\n- {{ x }}\n{% endfor %}\n{% endif %}\nB',
    ],
    ['a trailing space', 'A{% if b %}b{% endif %} \nB'],
    ['an expression at the end of a line', '{% if b %}b{% endif %}{{ a }}\nB'],
    ['raw and commented tags', '{% raw %}\nA{% if b %}\nB\n{% endraw %}\n{# A{% endif %}\nB #}\nC'],
    ['the end of the file', 'A\nB{% if b %}b{% endif %}\n'],
    ['nothing printed after it', '{% if a %}\nA{% if b %}b{% endif %}\n\n{% endif %}\n'],
    [
      'text in the other branches only',
      '{% if a %}\nA{% if b %}b{% endif %}\n{% elif b %}\nB{% if b %}b{% endif %}\n\n{% else %}\nC\n{% endif %}\n',
    ],
    [
      "text in a loop's else branch only",
      '{% for x in xs %}{{ x }}{% else %}\nA{% if b %}b{% endif %}\n{% endfor %}\n',
    ],
    ['an else after text of its own chain', '{% if a %}\nA{% elif b %}\nB{% else %}\nC{% endif %}'],
    ['two blank lines, of which one stays', 'A{% if b %}\n\n\nB{% endif %}'],
    ['front matter', '---\ndescription: Main\n---\nA\nB'],
    ['a one-line macro', '{% macro m(x) %}<{{ x }}>{% endmacro %}\n{{ m(a) }}'],
    ['a one-line captured block', '{% set s %}s{% endset %}\n{{ s }}'],
    [
      "a child template's one-line blocks",
      '{% extends "_fragments/base.md" %}\n{% block t %}{{ a }}{% endblock %}\n{% block u %}u{% endblock %}\n',
    ],
  ] as const)('does not warn about %s', async ([, main]) => {
    const base = '{% block t %}{% endblock +%}\n{% block u %}{% endblock %}';
    expect(await joinWarnings({ 'Main.md': main, '_fragments/base.md': base })).toEqual([]);
  });

  it('lists the warnings of a chain in source order', async () => {
    const tail = '{% if b %}b{% endif %}';
    const warnings = await joinWarnings({
      'Main.md': `{% if a %}\nA${tail}\n{% else %}\nB${tail}\nC\n{% endif %}\nD`,
    });
    expect(warnings.map((warning) => /Main\.md:(\d+):/u.exec(warning)?.[1])).toEqual(['2', '4']);
  });

  it('names the file of a fragment, once per set', async () => {
    const directory = await root({
      'A.md': '{% include "_fragments/f.md" %}',
      'B.md': 'B{# b #}\nb\n{% include "_fragments/f.md" %}',
      '_fragments/f.md': 'one\ntwo{# f #}\nthree',
    });
    const none = z.object({});
    const descriptor = promptSetDescriptor(
      definePrompts(directory, {
        A: { file: 'A.md', params: none },
        B: { file: 'B.md', params: none },
      }),
    );
    if (!descriptor) throw new Error('Expected a descriptor.');
    const { errors, sets } = checkPromptSets([descriptor]);
    expect(errors).toEqual([]);
    expect(sets[0]?.entries.map((entry) => entry.warnings)).toEqual([
      [expect.stringMatching(/^Prompt A \(A\.md\): _fragments\/f\.md:2: a \{# #\} comment ends/u)],
      [expect.stringMatching(/^Prompt B \(B\.md\): B\.md:1: /u)],
    ]);
  });

  const packages = fileURLToPath(new URL('../packages/', import.meta.url));
  it.for(readdirSync(packages).filter((name) => existsSync(join(packages, name, 'prompts.ts'))))(
    'finds nothing to report in the bundled package %s',
    async (name) => {
      const index = (await import(join(packages, name, 'prompts.ts'))) as { prompts: object };
      const descriptor = promptSetDescriptor(index.prompts);
      if (!descriptor) throw new Error('Expected a descriptor.');
      const { errors, sets } = checkPromptSets([descriptor]);
      expect(errors).toEqual([]);
      expect(sets.flatMap((set) => set.entries.flatMap((entry) => entry.warnings))).toEqual([]);
    },
  );
});

describe('checkPromptSets comparisons (#797)', () => {
  const Kind = z.enum(['bug', 'chore', "won't fix"]);
  const params = z.object({
    kind: Kind,
    maybe: Kind.nullable().optional(),
    set: Kind.default('bug').readonly(),
    yes: z.literal('yes'),
    on: z.literal([true, 1, 'auto']),
    issue: z.object({ kind: Kind, labels: z.array(z.object({ kind: Kind })) }).optional(),
    either: z.union([Kind, z.string()]),
    choice: z.discriminatedUnion('type', [z.object({ type: z.literal('a'), kind: Kind })]),
    byName: z.record(z.string(), Kind),
    piped: Kind.transform((kind) => `${kind}!`),
    text: z.string(),
    xs: z.array(z.string()),
  });
  const options = "bug, chore, won't fix";

  it.for([
    ['==', "a\n{% if kind == 'bgu' %}b{% endif %}", 'kind', "'bgu'", options],
    ['!=', '\n{% if kind != "bgu" %}b{% endif %}', 'kind', '"bgu"', options],
    [
      'swapped operands',
      "\n{% if 'bgu' == issue.kind %}b{% endif %}",
      'issue.kind',
      "'bgu'",
      options,
    ],
    ['in', "\n{% if kind in ['bug', 'bgu'] %}b{% endif %}", 'kind', "'bgu'", options],
    ['not in', "\n{% if kind not in ['bgu',] %}b{% endif %}", 'kind', "'bgu'", options],
    ['a dotted path', "\n{% if issue.kind == 'bgu' %}b{% endif %}", 'issue.kind', "'bgu'", options],
    ['a literal', "\n{% if yes == 'no' %}b{% endif %}", 'yes', "'no'", 'yes'],
    [
      'an optional and nullable enum',
      "\n{% if maybe == 'bgu' %}b{% endif %}",
      'maybe',
      "'bgu'",
      options,
    ],
    [
      'a defaulted and readonly enum',
      "\n{% if set == 'bgu' %}b{% endif %}",
      'set',
      "'bgu'",
      options,
    ],
    ['elif', "{% if text %}\n{% elif kind == 'bgu' %}b{% endif %}", 'kind', "'bgu'", options],
    [
      'part of a condition',
      "\n{% if text and not (kind == 'bgu' or xs) %}b{% endif %}",
      'kind',
      "'bgu'",
      options,
    ],
    ['an inline if', "\n{{ 'a' if kind == 'bgu' else 'b' }}", 'kind', "'bgu'", options],
    ['a set value', "\n{% set isBug = kind == 'bgu' %}{{ isBug }}", 'kind', "'bgu'", options],
    ['a keyword argument', "\n{{ dict(isBug=kind == 'bgu') }}", 'kind', "'bgu'", options],
    [
      'options that are not strings',
      "\n{% if on == 'true' %}b{% endif %}",
      'on',
      "'true'",
      'true (not a string), 1 (not a string), auto',
    ],
    [
      'an escaped literal',
      "\n{% if kind == 'won\\'t fxi' %}b{% endif %}",
      'kind',
      "'won\\'t fxi'",
      options,
    ],
  ] as const)('refuses an unknown option: %s', async ([, main, path, literal, allowed]) => {
    const { errors } = await check({ 'Main.md': main }, params);
    expect(errors).toEqual([
      `Prompt Main (Main.md): Main.md:2: compares ${path} with ${literal}, which is not one of its options: ${allowed}`,
    ]);
  });

  it.for([
    [
      'options',
      "{% if kind == 'bug' or kind in ['chore', 'won\\'t fix'] or yes != 'yes' %}b{% endif %}",
    ],
    ['a loop variable', "{% for kind in xs %}{% if kind == 'x' %}b{% endif %}{% endfor %}"],
    [
      'a second loop variable',
      "{% for text, kind in byName | items %}{{ kind == 'x' }}{% endfor %}",
    ],
    ['a name set in the template', "{% set kind = text %}{{ kind == 'x' }}"],
    ['a captured block', "{% set kind %}x{% endset %}{{ kind == 'x' }}"],
    ['a with block', "{% with kind = text %}{{ kind == 'x' }}{% endwith %}"],
    ['a macro parameter', "{% macro m(kind) %}{{ kind == 'x' }}{% endmacro %}{{ m('x') }}"],
    [
      'a call block parameter',
      "{% macro m() %}{{ caller('x') }}{% endmacro %}{% call(kind) m() %}{{ kind == 'x' }}{% endcall %}",
    ],
    ['an import', "{% import '_fragments/set.md' as kind %}{{ kind == 'x' }}"],
    ['a name set in an included file', "{% include '_fragments/set.md' %}{{ kind == 'x' }}"],
    [
      'a filtered or joined operand',
      "{{ kind | upper == 'BUG' }}{{ 'a' ~ kind == 'abug' }}{{ kind == 'b' ~ 'ug' }}",
    ],
    ['a filtered result', "{{ kind == 'x' | default('bug') }}{{ kind == 'x' is defined }}"],
    ['an adjacent literal', "{{ kind == 'b' 'ug' }}{{ kind in ['b' 'ug'] }}"],
    [
      'a union, record, array, pipe or string',
      "{{ either == 'x' }}{{ choice.type == 'x' }}{{ byName.a == 'x' }}{{ issue.labels[0].kind == 'x' }}{{ piped == 'x' }}{{ text == 'x' }}",
    ],
    ['a chained comparison', "{{ text == kind == 'x' }}{{ text != kind == 'x' }}"],
    ['a list with a computed item', "{{ kind in ['x', text] }}"],
    [
      'prose, comments, raw blocks and strings',
      "kind == 'x' {# {{ kind == 'x' }} #}{% raw %}{{ kind == 'x' }}{% endraw %}{{ \"kind == 'x'\" }}",
    ],
    ['a fragment', "{% include '_fragments/compare.md' %}"],
  ] as const)('accepts %s', async ([, main]) => {
    const { errors } = await check(
      {
        'Main.md': main,
        '_fragments/set.md': '{% set kind = text %}',
        '_fragments/compare.md': "{{ kind == 'x' }}",
      },
      params,
    );
    expect(errors).toEqual([]);
  });

  it('refuses a comparison in a shared file only when it can match for none of its prompts', async () => {
    const mode = (value: z.ZodType) => ({ file: 'Review.md', params: z.object({ mode: value }) });
    const errors = async (literal: string, schemas: Readonly<Record<string, z.ZodType>>) => {
      const directory = await root({
        'Review.md': `{% if mode == '${literal}' %}Be quick.{% else %}Be deep.{% endif %}`,
        // Another file of the set does not count.
        'Other.md': '{{ mode }}',
      });
      const set = definePrompts(directory, {
        ...Object.fromEntries(Object.entries(schemas).map(([name, value]) => [name, mode(value)])),
        Other: { file: 'Other.md', params: z.object({ mode: z.string() }) },
      });
      const descriptor = promptSetDescriptor(set);
      if (!descriptor) throw new Error('Expected a descriptor.');
      return checkPromptSets([descriptor]).errors;
    };
    const [Quick, Deep] = [z.literal('quick'), z.literal('deep')];
    expect(await errors('quick', { Quick, Deep })).toEqual([]);
    expect(await errors('quik', { Any: z.string(), Deep })).toEqual([]);
    expect(await errors('quik', { Quick, Deep })).toEqual([
      "Prompt Quick (Review.md): Review.md:1: compares mode with 'quik', which is not one of its options: quick",
      "Prompt Deep (Review.md): Review.md:1: compares mode with 'quik', which is not one of its options: deep",
    ]);
  });

  it('skips a name that the template it extends binds around its block', async () => {
    const files = {
      'Main.md': "{% extends '_fragments/base.md' %}{% block b %}{{ kind == 'x' }}{% endblock %}",
      '_fragments/base.md': "{% for kind in ['x'] %}{% block b %}{% endblock %}{% endfor %}",
    };
    const schema = z.object({ kind: Kind });
    const { directory, errors } = await check(files, schema);
    expect(errors).toEqual([]);
    const set = definePrompts(directory, { Main: { file: 'Main.md', params: schema } });
    expect(set.Main({ kind: 'bug' }).text).toBe('True');
  });

  it('treats a params key named like an engine global as the key it shadows', async () => {
    const { errors, entry } = await check(
      {
        'Main.md': '{{ range == \'c\' }} {{ dict.a }} {{ dict.b }}{% include "_fragments/n.md" %}',
        '_fragments/n.md': '{{ namespace }}',
      },
      z.object({
        range: z.enum(['a', 'b']),
        dict: z.object({ a: z.string() }),
        namespace: z.string(),
      }),
    );
    expect(errors).toEqual([
      'Prompt Main (Main.md): reads dict.b, which its params schema does not declare (parsing drops unknown keys, so the render would fail)',
      "Prompt Main (Main.md): Main.md:1: compares range with 'c', which is not one of its options: a, b",
    ]);
    expect(entry?.variables).toEqual(['dict', 'range']);
    expect(entry?.warnings).toEqual([]);
  });
});

describe('scanTemplate', () => {
  it('honors whitespace markers, quoted delimiters and line numbers', () => {
    expect(
      scanTemplate(
        'a\n{%- include "x.md" -%}\n{{ "%}" }}{%+ extends \'y.md\' +%}\n{% set s = "{% include z %}" %}',
      ),
    ).toEqual({
      dependencies: [
        { keyword: 'include', target: 'x.md', line: 2 },
        { keyword: 'extends', target: 'y.md', line: 3 },
      ],
      problems: [],
      joins: [],
      operations: [],
      comparisons: [],
      bound: new Set(['s']),
    });
  });

  // The decoder must agree with the engine, which reads the same literal when it renders.
  it.for([
    'plain.md',
    "it\\'s",
    '\\"q\\"',
    'a\\\\b',
    '\\/\\b\\f\\n\\r\\t',
    '\\x41\\xff',
    '\\0\\12\\0123\\377',
    '\\u0041\\u00e9\\uFFFF',
    '\\ud83d\\ude00',
    '\\q\\8\\U0041\\ ',
    '\\x4',
    '\\xZZ',
    '\\400',
    '\\u12',
    '\\u{41}',
    '\\ud83d',
    '\\ude00',
    '\\ud83d\\n',
    '\\ud83d\\u0041',
  ])('decodes the literal body %s as the engine does', (body) => {
    let engine: string | null;
    try {
      engine = renderString(`{{ "${body}" }}`, {});
    } catch {
      engine = null;
    }
    expect(decodeStringLiteral(body)).toBe(engine);
  });

  it('flags a dependency tag with anything computed after its literal', () => {
    expect(scanTemplate('{% import "m.md" %}').problems).toEqual([
      {
        line: 1,
        message:
          '{% import "m.md" %} must have exactly one string literal target, with nothing computed after it',
      },
    ]);
    expect(scanTemplate('{% extends "a.md" if x else "b.md" %}').problems).toHaveLength(1);
  });
});

describe('promptRootFiles', () => {
  it('lists every regular file sorted, walking in-root directory symlinks at their own path', async () => {
    const directory = await root({
      'B.md': 'b',
      'A.md': 'a',
      '_fragments/c.md': 'c',
      'notes.txt': 'n',
    });
    await symlink(join(directory, '_fragments'), join(directory, 'linked'));
    // A link back to a directory being walked, one leaving the root, and a dangling one are skipped.
    await symlink('..', join(directory, '_fragments', 'up'));
    await mkdir(join(dirname(directory), 'elsewhere'));
    await writeFile(join(dirname(directory), 'elsewhere', 'x.md'), 'x');
    await symlink(join(dirname(directory), 'elsewhere'), join(directory, 'escape'));
    await symlink('gone', join(directory, 'dangling'));
    expect(promptRootFiles(directory)).toEqual(
      ['A.md', 'B.md', 'notes.txt', '_fragments/c.md', 'linked/c.md']
        .map((name) => join(directory, name))
        .sort(),
    );
    expect(promptRootFiles(join(directory, 'missing'))).toEqual([]);
  });
});
