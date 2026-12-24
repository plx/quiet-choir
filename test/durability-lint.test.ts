import { readdirSync } from 'node:fs';
import { basename, dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';
import { beforeAll, describe, expect, it } from 'vitest';

import {
  durabilityLintFiles,
  lintDurability,
  parseDurabilitySuppression,
} from '../src/workflow/typecheck/durability-lint.js';
import type { DurabilityFinding } from '../src/workflow/typecheck/model.js';
import { configuredProgram } from '../src/workflow/typecheck/typescript-executor.js';

const projectRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const fixtures = join(projectRoot, 'test', 'fixtures', 'durability-lint');
const files = readdirSync(fixtures)
  .filter((name) => name.endsWith('.workflow.ts'))
  .sort()
  .map((name) => join(fixtures, name));
const support = join(fixtures, 'support', 'zone-callbacks.ts');

let program: ts.Program;
let findings: DurabilityFinding[];
let errors: string[];

function of(fixture: string): DurabilityFinding[] {
  return findings.filter((finding) => basename(finding.file) === `${fixture}.workflow.ts`);
}

function found(fixture: string): string[] {
  return of(fixture).map((finding) => `${finding.rule}@${String(finding.line)}`);
}

// One program over every fixture, as validate builds it under the root tsconfig, plus its type
// check. measured: 11 s alone at a load of 6, and 19.5 s in a sharded coverage run in CI.
// A fixture that imports all of src/std adds half of that again; import one of its modules.
beforeAll(() => {
  const configured = configuredProgram(files, join(projectRoot, 'tsconfig.json'));
  if ('error' in configured) throw new Error('tsconfig.json could not be read');
  program = configured.program;
  findings = lintDurability(program);
  errors = ts
    .getPreEmitDiagnostics(program)
    .filter((diagnostic) => diagnostic.category === ts.DiagnosticCategory.Error)
    .map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'));
}, 60_000);

describe('durability lint', () => {
  it('type-checks every fixture cleanly, so the lint sees a valid program', () => {
    expect(errors).toEqual([]);
  });

  it.each([
    ['m01-void', ['QC001@10']],
    ['m02-reused-id', ['QC005@11']],
    ['m03-loop-id', ['QC005@13']],
    ['m05-exists-sync', ['QC002@12']],
    ['m06-date-now', ['QC002@10']],
    ['m07-process-env', ['QC002@10']],
    ['m08-nested-step', ['QC003@13']],
    ['m08b-nested-exec', ['QC003@14']],
    ['m20-race', ['QC004@10']],
  ])('flags the %s hazard', (fixture, expected) => {
    expect(found(fixture)).toEqual(expected);
  });

  it.each(['m11b-named-map', 'exclusive-branch', 'legitimate-apis'])(
    'finds nothing in the clean %s fixture',
    (fixture) => {
      expect(found(fixture)).toEqual([]);
    },
  );

  it('flags an ID reused through a bound agent, but not bind or distinct IDs', () => {
    expect(found('bound-agent')).toEqual(['QC005@19']);
  });

  it('treats a review as an effect on every client that has one', () => {
    // Discarded (27-32) and nested in a step (38-40) on a raw client, a bound agent, a roster entry
    // and a registered harness; a literal ID in a loop (45, 46, 48) and one that a text call already
    // uses (50). One ID for each commit is clean.
    expect(found('review-calls')).toEqual([
      'QC001@27',
      'QC001@28',
      'QC001@29',
      'QC001@30',
      'QC001@31',
      'QC001@32',
      'QC003@38',
      'QC003@39',
      'QC003@40',
      'QC005@45',
      'QC005@46',
      'QC005@48',
      'QC005@50',
    ]);
  });

  it('keys the IDs of roster and bound agents by the context they come from', () => {
    // A roster agent, a decider and a raw client sharing one ID (24-26), a looped ID (28), a step
    // and an agent under one within prefix (30), a literal within prefix in a loop (32), a const
    // agent bound again and one from a const roster (38, 39), an agent from a const view (44), one
    // from an inline within in a loop (46) and a voided decision (48). One agent under several
    // prefixes, in named-map items, in its view's own scope and under a per-item prefix is clean; a
    // destructured agent and one passed to a helper are unknown.
    expect(found('agent-receivers')).toEqual([
      'QC005@24',
      'QC005@25',
      'QC005@26',
      'QC005@28',
      'QC005@30',
      'QC005@32',
      'QC005@38',
      'QC005@39',
      'QC005@44',
      'QC005@46',
      'QC001@48',
    ]);
    const message = (line: number) =>
      of('agent-receivers').find((finding) => finding.line === line)?.message;
    expect(message(25)).toContain("Literal ID 'one' is already used at line 23");
    expect(message(32)).toContain("Literal prefix 'q' in ctx.within(...) is inside a loop");
    expect(message(44)).toContain("Literal ID 'nap' is already used at line 43");
    expect(message(46)).toContain("Literal ID 'looped' is inside a loop of its ID namespace");
  });

  it('compares a helper with the body around it only where it runs under the same prefix', () => {
    // An ID shared with a helper called in the body (26), through a standard-library callback (29)
    // or also run by a scope (33); with a function called at once and one passed to a package (36,
    // 37); reused (43) and looped (44) in a function passed to a scope; and reused in a helper with
    // its own context (50). Clean: helpers run by a scope, phase, named map, workflow function or a
    // package function given the context, helpers in an object, functions that see two contexts
    // and helpers called in exclusive branches.
    expect(found('qc005-helpers')).toEqual([
      'QC005@26',
      'QC005@29',
      'QC005@33',
      'QC005@36',
      'QC005@37',
      'QC005@43',
      'QC005@44',
      'QC005@50',
    ]);
  });

  it('checks let and var views and agents only while nothing writes them again', () => {
    expect(found('qc005-let-views')).toEqual(['QC005@16', 'QC005@18', 'QC005@21']);
  });

  it('flags discarded effect, scope and phase promises, also through then chains', () => {
    // Statement, void + then, statement + catch, scope, phase with a body, void budget; awaited, kept,
    // Promise.all-ed and body-less phase calls are clean.
    expect(found('qc001-forms')).toEqual([
      'QC001@13',
      'QC001@14',
      'QC001@15',
      'QC001@16',
      'QC001@17',
      'QC001@18',
    ]);
  });

  it('resolves each nondeterministic API by its declaration', () => {
    // new Date() in a ctx helper, Date(), performance.now() from node:perf_hooks, the global
    // crypto.randomUUID, node:crypto randomUUID, fs.readFileSync and fs.statSync in nested arrows;
    // new Date(0) is clean.
    expect(found('qc002-apis')).toEqual([
      'QC002@10',
      'QC002@23',
      'QC002@24',
      'QC002@25',
      'QC002@26',
      'QC002@29',
      'QC002@30',
    ]);
    expect(of('qc002-apis').find((finding) => finding.line === 29)?.message).toContain(
      'readFileSync()',
    );
  });

  it('flags durable calls in every callback zone but not the callback context.exec', () => {
    // retryAfterMs (also a discarded promise), observe and done; context.exec in observe is clean.
    expect(found('qc003-zones')).toEqual(['QC001@19', 'QC003@19', 'QC003@25', 'QC003@35']);
    expect(of('qc003-zones').find((finding) => finding.rule === 'QC003')?.message).toContain(
      'PollErrorPolicy.retryAfterMs',
    );
  });

  it('flags Promise.race and any over direct, identifier and map-produced durable arrays', () => {
    expect(found('qc004-forms')).toEqual(['QC004@11', 'QC004@15']);
  });

  it('flags literal IDs in array callbacks, while loops and reuse on agent and exec receivers', () => {
    // claude.text in items.map, exec.json in a while loop, ctx.exec reused after an if that does
    // not return; a per-item within(ctx.id(...)) prefix and ctx.id IDs in a loop are clean.
    expect(found('qc005-forms')).toEqual(['QC005@13', 'QC005@17', 'QC005@22']);
    expect(of('qc005-forms')[0]?.message).toContain(
      "Literal ID 'review' is inside a loop of its ID namespace, so every iteration reuses it",
    );
  });

  it('counts an early return only within its own function', () => {
    // A return inside an arrow closure (15), a nested function declaration (24) and a scope
    // callback (33) only leaves that function, so the later outer uses (20, 29, 38) report. A
    // closure inside an outer early-return branch and a same-function throw are clean.
    expect(found('qc005-function-boundary')).toEqual(['QC005@20', 'QC005@29', 'QC005@38']);
    expect(of('qc005-function-boundary')[0]?.message).toContain(
      "Literal ID 'x' is already used at line 15",
    );
  });

  it('keys IDs by literal scope and within prefix and flags literal prefixes reused in loops', () => {
    // A const within view (15) and an inline within (17) reusing an ID; sibling literal scopes
    // (20) and a scope and a within sharing one path (22); a literal within in a for-of body (25)
    // and a literal scope in an array callback (29), reported at the prefix; a view created before
    // a loop and used in it (33) and a fixed-path view in a root named-map callback (38). Different
    // prefixes, nested scopes through a view, per-item, templated and variable prefixes, a literal
    // prefix whose effects use ctx.id, exclusive branches, a view's calls inside its own named
    // maps (the item path), root calls in a view's phase body (the view's path) and an outer
    // view's calls under an unresolved scope, phase or map receiver (unknown) are clean.
    expect(found('qc005-prefixes')).toEqual([
      'QC005@15',
      'QC005@17',
      'QC005@20',
      'QC005@22',
      'QC005@25',
      'QC005@29',
      'QC005@33',
      'QC005@38',
    ]);
    const message = (line: number) =>
      of('qc005-prefixes').find((finding) => finding.line === line)?.message;
    expect(message(25)).toBe(
      "Literal prefix 'x' in ctx.within(...) is inside a loop, so every iteration reuses the literal IDs under it (such as 'per' at line 26); derive the prefix per item with ctx.id(...), or use a named ctx.map.",
    );
    expect(message(29)).toContain("Literal prefix 'y' in ctx.scope(...) is inside a loop");
    expect(message(33)).toContain("Literal ID 'each' is inside a loop of its ID namespace");
    expect(message(22)).toContain("Literal ID 'leaf' is already used at line 21");
  });

  it('treats a callback as a loop only for standard-library iteration APIs', () => {
    // Array map and forEach, Set forEach and Array.from report; a user-defined class or object
    // map(), and a structurally typed receiver, call their callback once and are clean.
    expect(found('iteration-resolution')).toEqual(['QC005@29', 'QC005@30', 'QC005@31', 'QC005@32']);
  });

  it('resolves the context by type, whatever the parameter is called', () => {
    expect(found('renamed-context')).toEqual(['QC005@11', 'QC002@13']);
  });

  it('resolves the context through a local type alias', () => {
    expect(found('aliased-context')).toEqual(['QC005@13', 'QC002@15']);
  });

  it('resolves the context through a subtype or an intersection', () => {
    expect(found('context-subtype')).toEqual(['QC005@10', 'QC002@12', 'QC005@17', 'QC002@19']);
  });

  it('resolves the context through a type parameter constrained to it', () => {
    // The unconstrained and union-constrained parameters are not contexts and report nothing.
    expect(found('context-generic')).toEqual(['QC005@11', 'QC002@13', 'QC005@21', 'QC002@23']);
  });

  it('classifies a parenthesized or asserted callback by its call', () => {
    // Only the repeated array map callback reports; scope and named-map callbacks keep their own
    // namespaces.
    expect(found('callback-wrappers')).toEqual(['QC005@13']);
  });

  it('treats a standard-library sort or toSorted comparator as a loop', () => {
    expect(found('sort-comparator')).toEqual(['QC005@21', 'QC005@25']);
  });

  it('gives a callback bound by name its zone at the definition', () => {
    // { run }, run: name of a function declaration, a satisfies-wrapped name, a poll observe
    // shorthand and an onError classify are clean. A callback also called in the body (36-37) or
    // stored in an array (42) is shared: its Date.now() is still reported at the definition, and
    // its zone use reports the nested ctx.now. A callback that stores itself from its own body
    // (47-50) is shared as well, since only a recursive call keeps it exclusive. The same goes for a
    // named function expression that stores its own name (55-58); one that only calls itself (60-64)
    // stays exclusive and clean. One whose nested closure calls it (73-76) is shared too, since a call
    // in a closure can escape (75).
    expect(found('zone-identifier')).toEqual([
      'QC003@36',
      'QC002@37',
      'QC002@42',
      'QC002@49',
      'QC002@57',
      'QC002@75',
    ]);
    expect(of('zone-identifier').find((finding) => finding.rule === 'QC003')?.message).toContain(
      'inside a StepDefinition.run callback (bound as shared at line 40) is a nested durable call',
    );
  });

  it('walks same-file helpers called from a callback in its zone, once each', () => {
    // A module-level helper with a context parameter from a poll observe (5), a two-level chain
    // (9), a mutually recursive pair called from two steps (21, reported once) and a body-level
    // const (39). The Date.now() of a helper only called from a callback stays reported where it
    // is written (41), the self-recursive countdown and the self-referencing bound tick are clean,
    // a generator helper's durable call is not followed, and a helper written inside the callback
    // keeps the plain message (65).
    expect(found('zone-helpers')).toEqual([
      'QC003@5',
      'QC003@9',
      'QC003@21',
      'QC003@39',
      'QC002@41',
      'QC003@65',
    ]);
    const message = (line: number) =>
      of('zone-helpers').find((finding) => finding.line === line)?.message;
    expect(message(5)).toContain(
      'ctx.step(...) inside a PollSource.observe callback (reached through record() from line 48)',
    );
    expect(message(9)).toContain('(reached through outer() from line 50)');
    expect(message(65)).not.toContain('reached through');
  });

  it('keeps the findings of callbacks it cannot resolve to a same-file function', () => {
    // An imported callback and helper, a parameter, a property access, a call result and a
    // workflow's own run shorthand add nothing; the let (34-35) and destructured (40) callbacks and
    // the bound workflow function (11) keep their body findings.
    expect(found('zone-unresolved')).toEqual(['QC002@11', 'QC002@34', 'QC002@35', 'QC002@40']);
  });

  it('flags a captured stream in a template literal or a concatenation, and names both fixes', () => {
    // A CapturedOutput parameter of a helper (8), a template literal (23), + (25), += (26), one
    // branch of a conditional in a template literal (28) and a stream known to be cut inside a step
    // callback (34). A stream from a call with overflow: 'fail', one rendered by std.text.excerpt or
    // narrowed to a string, a tagged template and the workflow's own type with the same property are
    // clean.
    expect(found('qc007-forms')).toEqual([
      'QC007@8',
      'QC007@23',
      'QC007@25',
      'QC007@26',
      'QC007@28',
      'QC007@34',
    ]);
    const message = (line: number) =>
      of('qc007-forms').find((finding) => finding.line === line)?.message;
    expect(message(23)).toBe(
      "big.stdout is { head, tail, omittedBytes } when the command prints more than its cap, and becomes '[object Object]' in this text; pass overflow: 'fail' to the command to get the whole output or a failure, or use std.text.excerpt(...) to show the gap.",
    );
    expect(message(28)).toMatch(/^This captured stream is \{ head, tail, omittedBytes \}/u);
  });

  it('silences exactly the rules a suppression comment names, on the next line only', () => {
    expect(found('suppression')).toEqual(['QC002@12']);
    // A comment naming another rule silences nothing; one listing the rule among others, or
    // giving no reason, silences it.
    expect(found('suppression-rules')).toEqual(['QC002@11']);
  });

  it('never lints quiet-choir sources the fixtures import', () => {
    const source = `${join(projectRoot, 'src')}${sep}`;
    expect(program.getSourceFiles().some((file) => file.fileName.startsWith(source))).toBe(true);
    // The program lists an imported module before its importer, so compare sorted names. The
    // fixtures' own support module is linted like any workflow helper, and has no findings.
    expect(
      durabilityLintFiles(program)
        .map((file) => file.fileName)
        .sort(),
    ).toEqual([...files, support].sort());
    expect(findings.filter((finding) => finding.file.startsWith(source))).toEqual([]);
    expect(findings.filter((finding) => finding.file === support)).toEqual([]);
  });

  it('returns sorted plain data with 1-based positions', () => {
    expect(JSON.parse(JSON.stringify(findings))).toEqual(findings);
    expect(
      findings.find((finding) => basename(finding.file) === 'm06-date-now.workflow.ts'),
    ).toMatchObject({ rule: 'QC002', line: 10, column: 21 });
    const keys = findings.map((finding) => [finding.file, finding.line, finding.column]);
    expect(keys).toEqual(
      [...keys].sort(
        (a, b) =>
          String(a[0]).localeCompare(String(b[0])) ||
          Number(a[1]) - Number(b[1]) ||
          Number(a[2]) - Number(b[2]),
      ),
    );
  });
});

describe('durability suppression comments', () => {
  it.each([
    ['// quiet-choir-ignore QC002 live clock', { rules: ['QC002'], reason: 'live clock' }],
    ['    //quiet-choir-ignore QC002,QC005  why  ', { rules: ['QC002', 'QC005'], reason: 'why' }],
    ['// quiet-choir-ignore QC001 , QC005', { rules: ['QC001', 'QC005'], reason: '' }],
    ['// quiet-choir-ignore QC002', { rules: ['QC002'], reason: '' }],
  ])('parses %j', (line, expected) => {
    expect(parseDurabilitySuppression(line)).toEqual(expected);
  });

  it.each([
    'const value = 1; // quiet-choir-ignore QC002 trailing',
    '// quiet-choir-ignore',
    '// quiet-choir-ignore QC0025 too many digits',
    '// quiet-choir-ignore qc002 lower case',
    '/* quiet-choir-ignore QC002 block comment */',
  ])('rejects %j', (line) => {
    expect(parseDurabilitySuppression(line)).toBeUndefined();
  });

  it('parses a long hostile line in linear time', () => {
    // A polynomial regex takes minutes at this size, so the bound discriminates by input size
    // rather than by a tight wall-clock budget that a loaded machine could trip.
    const repeats = 200_000;
    const line = `// quiet-choir-ignore QC001${' ,QC001'.repeat(repeats)}${' '.repeat(repeats)}!`;
    const started = performance.now();
    expect(parseDurabilitySuppression(line)?.rules).toHaveLength(repeats + 1);
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});
