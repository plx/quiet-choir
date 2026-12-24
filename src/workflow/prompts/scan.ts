// ADR 0064 sections 1 and 3: a conservative syntactic scan of a template's tags. It finds the
// include, extends, import and from targets, which must each be one string literal, and the
// nondeterministic built-ins, which no template may name. It looks for them only inside `{{ }}` and
// `{% %}` tags, not in `{# #}` comments and `{% raw %}` blocks, so prose that mentions them is fine;
// MiniJinja's own parser decides everything else. It also finds the tags and comments that end a
// line of output, whose newline `trimBlocks` removes, and the filters and tests that tags name.

/** A template dependency written as a single string literal. @internal */
export interface TemplateDependency {
  /** The tag keyword. */
  readonly keyword: 'include' | 'extends' | 'import' | 'from';
  /** The literal target, its escapes decoded as MiniJinja decodes them. */
  readonly target: string;
  /** 1-based line of the tag. */
  readonly line: number;
}

/** A construct the checks refuse. @internal */
export interface ScanProblem {
  /** 1-based line of the tag. */
  readonly line: number;
  /** What is wrong, quoting the tag. */
  readonly message: string;
}

/** A comparison of a dotted name with a string literal, by `==`, `!=`, `in` or `not in`. @internal */
export interface TemplateComparison {
  /** The dotted name, such as `issue.kind`. */
  readonly path: string;
  /** The literal as written, with its quotes. */
  readonly raw: string;
  /** The literal's value, its escapes decoded as MiniJinja decodes them. */
  readonly value: string;
  /** 1-based line of the tag. */
  readonly line: number;
}

/** A filter or test that a tag applies by name, such as `x | trim` or `x is odd`. @internal */
export interface TemplateOperation {
  readonly kind: 'filter' | 'test';
  /** The name, with its dots if it has any. */
  readonly name: string;
  /** 1-based line of the tag. */
  readonly line: number;
  /** The tag as an error quotes it. */
  readonly tag: string;
}

/** The scan of one template source. @internal */
export interface TemplateScan {
  /** Literal dependency targets in source order. */
  readonly dependencies: readonly TemplateDependency[];
  /** Refused constructs in source order. */
  readonly problems: readonly ScanProblem[];
  /** Tags and comments that end a line of output and lose its line break, in source order. */
  readonly joins: readonly ScanProblem[];
  /** Filters and tests in source order, without the refused `random`. */
  readonly operations: readonly TemplateOperation[];
  /** Comparisons of a name with a string literal, in source order. */
  readonly comparisons: readonly TemplateComparison[];
  /** Names the template binds itself, so that they may not be the render's parameters. */
  readonly bound: ReadonlySet<string>;
}

/** A tag or comment. The two tags of a raw block count; what is between them is text. */
interface Tag {
  readonly kind: 'variable' | 'block' | 'comment';
  /** Interior without delimiters, whitespace markers or surrounding space. */
  readonly body: string;
  /** 1-based line of the opening delimiter. */
  readonly line: number;
  /** Offsets of the opening delimiter and just past the closing one. */
  readonly start: number;
  readonly end: number;
  /** Whether a `+` or `-` before the closing delimiter says what happens to the space after it. */
  readonly marked: boolean;
}

/** `value` is the literal's body as written, between its quotes; `raw` includes the quotes. */
interface StringToken {
  readonly kind: 'string';
  readonly value: string;
  readonly raw: string;
}

type Token =
  | StringToken
  | { readonly kind: 'name'; readonly value: string }
  | { readonly kind: 'other'; readonly value: string };

/** The index just past the string literal opening at `start`, or the source length. */
function stringEnd(source: string, start: number): number {
  const quote = source[start];
  for (let index = start + 1; index < source.length; index++) {
    if (source[index] === '\\') index++;
    else if (source[index] === quote) return index + 1;
  }
  return source.length;
}

/** The tags and comments of a template, reading the contents of raw blocks as text. */
function tags(source: string): Tag[] {
  const found: Tag[] = [];
  let line = 1;
  let counted = 0;
  const lineAt = (index: number): number => {
    for (; counted < index; counted++) if (source[counted] === '\n') line++;
    return line;
  };
  const add = (kind: Tag['kind'], start: number, end: number): string => {
    const interior = source.slice(start + 2, end - 2);
    const body = interior.replace(/^[-+]/u, '').replace(/[-+]$/u, '').trim();
    found.push({ kind, body, line: lineAt(start), start, end, marked: /[-+]$/u.test(interior) });
    return body;
  };
  let index = 0;
  while (index < source.length) {
    const start = source.indexOf('{', index);
    if (start < 0 || start + 1 >= source.length) break;
    const opener = source[start + 1];
    if (opener === '#') {
      const end = source.indexOf('#}', start + 2);
      if (end < 0) break;
      index = end + 2;
      add('comment', start, index);
      continue;
    }
    if (opener !== '{' && opener !== '%') {
      index = start + 1;
      continue;
    }
    const closer = opener === '{' ? '}}' : '%}';
    let cursor = start + 2;
    while (cursor < source.length && !source.startsWith(closer, cursor))
      cursor =
        source[cursor] === '"' || source[cursor] === "'" ? stringEnd(source, cursor) : cursor + 1;
    if (cursor >= source.length) break;
    index = cursor + 2;
    const body = add(opener === '{' ? 'variable' : 'block', start, index);
    if (opener === '%' && /^raw\b/u.test(body)) {
      const endraw = /\{%[-+]?\s*endraw\s*[-+]?%\}/gu;
      endraw.lastIndex = index;
      const match = endraw.exec(source);
      if (!match) break;
      index = match.index + match[0].length;
      add('block', match.index, index);
    }
  }
  return found;
}

/** Tokens of a tag body: string literals, names and single other characters. */
function tokens(body: string): Token[] {
  const result: Token[] = [];
  let index = 0;
  while (index < body.length) {
    const char = body[index] ?? '';
    if (/\s/u.test(char)) {
      index++;
    } else if (char === '"' || char === "'") {
      const end = stringEnd(body, index);
      result.push({
        kind: 'string',
        value: body.slice(index + 1, Math.max(index + 1, end - 1)),
        raw: body.slice(index, end),
      });
      index = end;
    } else if (/[A-Za-z_]/u.test(char)) {
      const match = /^[A-Za-z_][A-Za-z0-9_]*/u.exec(body.slice(index));
      const value = match?.[0] ?? char;
      result.push({ kind: 'name', value });
      index += value.length;
    } else {
      result.push({ kind: 'other', value: char });
      index++;
    }
  }
  return result;
}

const simpleEscapes: Readonly<Record<string, string>> = {
  '"': '"',
  "'": "'",
  '\\': '\\',
  '/': '/',
  b: '\b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
};

/**
 * Decode a string literal's body (between its quotes) with MiniJinja's escape rules, or return null
 * for a malformed escape, which MiniJinja refuses too: `\"`, `\'`, `\\`, `\/`, `\b`, `\f`, `\n`,
 * `\r` and `\t`; `\x` with exactly two hex digits; one to three octal digits up to `\377`; and
 * `\u` with exactly four hex digits, a high surrogate paired with a following `\u` low one. A
 * backslash before any other character is kept as written. @internal
 */
export function decodeStringLiteral(body: string): string | null {
  let result = '';
  let index = 0;
  const hex = (start: number, digits: number): number | null => {
    const text = body.slice(start, start + digits);
    return text.length === digits && /^[\dA-Fa-f]+$/u.test(text) ? Number.parseInt(text, 16) : null;
  };
  while (index < body.length) {
    const char = body[index] ?? '';
    if (char !== '\\') {
      result += char;
      index++;
      continue;
    }
    const next = body[index + 1];
    if (next === undefined) return null;
    const simple = simpleEscapes[next];
    if (simple !== undefined) {
      result += simple;
      index += 2;
    } else if (next === 'x') {
      const code = hex(index + 2, 2);
      if (code === null) return null;
      result += String.fromCharCode(code);
      index += 4;
    } else if (/[0-7]/u.test(next)) {
      const digits = /^[0-7]{1,3}/u.exec(body.slice(index + 1))?.[0] ?? next;
      const code = Number.parseInt(digits, 8);
      if (code > 0xff) return null;
      result += String.fromCharCode(code);
      index += 1 + digits.length;
    } else if (next === 'u') {
      const code = hex(index + 2, 4);
      if (code === null || (code >= 0xdc00 && code <= 0xdfff)) return null;
      if (code >= 0xd800 && code <= 0xdbff) {
        const low = body.startsWith('\\u', index + 6) ? hex(index + 8, 4) : null;
        if (low === null || low < 0xdc00 || low > 0xdfff) return null;
        result += String.fromCharCode(code, low);
        index += 12;
      } else {
        result += String.fromCharCode(code);
        index += 6;
      }
    } else {
      result += `\\${next}`;
      index += 2;
    }
  }
  return result;
}

function isName(token: Token | undefined, value: string): boolean {
  return token?.kind === 'name' && token.value === value;
}

/** Whether a token is the keyword, operator or punctuation `value`. */
function isMark(token: Token | undefined, value: string): boolean {
  return token !== undefined && token.kind !== 'string' && token.value === value;
}

/**
 * Tokens that may stand before and after a comparison that is a whole expression of its own. So may
 * the `=` of an assignment or a keyword argument before it.
 */
const opens = ['(', '[', ',', 'and', 'or', 'not', 'if', 'elif', 'else'];
const closes = [')', ']', ',', 'and', 'or', 'if', 'else'];

/**
 * The comparisons in a tag's tokens: `path == 'x'` and `path != 'x'` in either order, and
 * `path in ['x', ...]` or `path not in [...]` with only string literals in the list. Anything next
 * to one that could change an operand, such as a filter, `~` or arithmetic, rules it out.
 */
function comparisonsIn(
  parts: readonly Token[],
): { readonly path: string; readonly literals: readonly StringToken[] }[] {
  const found: { path: string; literals: readonly StringToken[] }[] = [];
  // `path` and `whole` are the first and last token of the name and of the comparison.
  type Span = readonly [first: number, last: number];
  const add = (path: Span, literals: readonly StringToken[], whole: Span): void => {
    const before = parts[whole[0] - 1];
    const after = parts[whole[1] + 1];
    // The `=` of `==`, `!=` and the like follows another mark, not a name.
    const assigned = isMark(before, '=') && parts[whole[0] - 2]?.kind === 'name';
    if (before !== undefined && !assigned && !opens.some((mark) => isMark(before, mark))) return;
    if (after !== undefined && !closes.some((mark) => isMark(after, mark))) return;
    const name = parts.slice(path[0], path[1] + 1).map((token) => token.value);
    found.push({ path: name.join(''), literals });
  };
  const joinsNames = (dot: number): boolean =>
    isMark(parts[dot], '.') && parts[dot - 1]?.kind === 'name' && parts[dot + 1]?.kind === 'name';
  const pathStart = (end: number): number => (joinsNames(end - 1) ? pathStart(end - 2) : end);
  const pathEnd = (start: number): number => (joinsNames(start + 1) ? pathEnd(start + 2) : start);
  for (let index = 1; index < parts.length; index++) {
    if ((isMark(parts[index], '=') || isMark(parts[index], '!')) && isMark(parts[index + 1], '=')) {
      const [left, right] = [parts[index - 1], parts[index + 2]];
      if (left?.kind === 'name' && right?.kind === 'string') {
        const from = pathStart(index - 1);
        add([from, index - 1], [right], [from, index + 2]);
      } else if (left?.kind === 'string' && right?.kind === 'name') {
        const to = pathEnd(index + 2);
        add([index + 2, to], [left], [index - 1, to]);
      }
    } else if (isName(parts[index], 'in') && isMark(parts[index + 1], '[')) {
      const to = isName(parts[index - 1], 'not') ? index - 2 : index - 1;
      if (parts[to]?.kind !== 'name') continue;
      const literals: StringToken[] = [];
      let end = index + 2;
      for (let item = parts[end]; item?.kind === 'string'; item = parts[end]) {
        literals.push(item);
        if (!isMark(parts[++end], ',')) break;
        end++;
      }
      const from = pathStart(to);
      if (isMark(parts[end], ']')) add([from, to], literals, [from, end]);
    }
  }
  return found;
}

/** Keywords inside a tag after which `is` is a variable's own name. The tag's keyword is another. */
const beforeOperand: ReadonlySet<string> = new Set('and or not in if else as import'.split(' '));

/**
 * The filters and tests in a tag's tokens: the name after `|`, after `is` or `is not`, and of a
 * `{% filter name %}` block. `is` can also name a variable or a key, so it counts only after the
 * end of an operand.
 */
function operationsIn(
  parts: readonly Token[],
  block: boolean,
): Pick<TemplateOperation, 'kind' | 'name'>[] {
  const found: Pick<TemplateOperation, 'kind' | 'name'>[] = [];
  const add = (kind: TemplateOperation['kind'], start: number): void => {
    const first = parts[start];
    if (first?.kind !== 'name') return;
    let name = first.value;
    for (let dot = start + 1; isMark(parts[dot], '.'); dot += 2) {
      const next = parts[dot + 1];
      if (next?.kind !== 'name') break;
      name += `.${next.value}`;
    }
    found.push({ kind, name });
  };
  const endsOperand = (index: number): boolean => {
    const token = parts[index];
    if (token === undefined || (block && index === 0)) return false;
    if (token.kind === 'other') return /[)\]}\p{L}\p{N}]/u.test(token.value);
    return token.kind === 'string' || !beforeOperand.has(token.value);
  };
  for (const [index, token] of parts.entries()) {
    if (isMark(token, '|') || (block && index === 0 && isName(token, 'filter')))
      add('filter', index + 1);
    else if (isName(token, 'is') && endsOperand(index - 1))
      add('test', isName(parts[index + 1], 'not') ? index + 2 : index + 1);
  }
  return found;
}

/**
 * The names a block tag may bind for the template: a `for` target and its `loop`, a `set` target,
 * the parameters of a macro or call block, and import names. Where telling a target from a value
 * would take a parser (`with`, defaults), every name in the tag counts, since a name wrongly taken
 * as bound only leaves its comparisons unchecked.
 */
function boundIn(parts: readonly Token[]): string[] {
  const rest = parts.slice(1);
  const names = (tokens: readonly Token[]): string[] =>
    tokens.flatMap((token) => (token.kind === 'name' ? [token.value] : []));
  const until = (mark: string): string[] => {
    const at = rest.findIndex((token) => isMark(token, mark));
    return names(at < 0 ? rest : rest.slice(0, at));
  };
  switch (parts[0]?.value) {
    case 'for':
      return ['loop', ...until('in')];
    case 'set':
      return until('=');
    case 'call':
      return isMark(rest[0], '(') ? names(rest) : [];
    case 'with':
    case 'macro':
    case 'import':
    case 'from':
      return names(rest);
    default:
      return [];
  }
}

/** Whether `rest` is empty or exactly `with context` or `without context`. */
function contextClause(rest: readonly Token[]): boolean {
  return (
    rest.length === 0 ||
    (rest.length === 2 &&
      (isName(rest[0], 'with') || isName(rest[0], 'without')) &&
      isName(rest[1], 'context'))
  );
}

const dependencyKeywords: ReadonlySet<string> = new Set(['include', 'extends', 'import', 'from']);

/** The body with every string literal emptied, so quoted text cannot match a built-in name. */
function withoutStrings(body: string): string {
  let result = '';
  let index = 0;
  while (index < body.length) {
    const char = body[index] ?? '';
    if (char === '"' || char === "'") {
      result += `${char}${char}`;
      index = stringEnd(body, index);
    } else {
      result += char;
      index++;
    }
  }
  return result;
}

/** The `include` tags of a template, by the offsets of `{%` and just past `%}`. @internal */
export function includeTags(
  source: string,
): readonly { readonly start: number; readonly end: number }[] {
  return tags(source).filter((tag) => tag.kind === 'block' && /^include\b/u.test(tag.body));
}

/** Whether a template has a parent or blocks, or names blocks with `self` or `super`. @internal */
export function usesBlocks(source: string): boolean {
  return tags(source).some(
    (tag) =>
      (tag.kind === 'block' && /^(?:block|extends)\b/u.test(tag.body)) ||
      (tag.kind !== 'comment' && /\b(?:self|super)\b/u.test(withoutStrings(tag.body))),
  );
}

/** The nondeterministic built-ins of ADR 0064 section 1, removed from the environment. */
const nondeterministic: readonly (readonly [RegExp, string])[] = [
  [/[|]\s*random\b/u, 'uses the random filter'],
  [/^filter\s+random\b/u, 'uses the random filter'],
  [/\brandrange\b/u, 'names randrange'],
  [/\blipsum\b/u, 'names lipsum'],
];

/** A `set` tag that captures the block it opens, such as `{% set note %}`, not an assignment. */
const capturingSet = /^set\s+\w+\s*(?:\||$)/u;

/**
 * The block tags and comments that end a line of output and so lose the line break after it:
 * `trimBlocks` removes the first newline after every one that is not closed with `+` or `-`. A tag
 * reported here has text or a `{{ }}` expression before it on its line, and one of these after it:
 *
 * - the next line, which joins this one, unless nothing more is printed;
 * - one blank line and then more output, so that a paragraph break becomes a line break.
 *
 * Only one branch of an `if` or `for` renders, so text in an `else` branch does not follow a tag of
 * the branch before it, and text of that branch does not come before the `else` tag. Text after the
 * `endif` or `endfor` follows every branch.
 *
 * With two blank lines a paragraph break is left, so the author has allowed for the trim. A next tag
 * that opens with `-` strips the line break whatever this one does. Text captured by a macro, a
 * block `set` or a child template's `block` is not printed where it stands, so it does not count as
 * output on the line of the closing tag.
 */
function lineJoins(source: string, found: readonly Tag[]): ScanProblem[] {
  const joins: ScanProblem[] = [];
  // Reported only once something is printed after them.
  let pending: ScanProblem[] = [];
  // The open `if` and `for` tags. `output` and `before` are the output and pending joins at the
  // opening tag, `held` the pending joins of the branches already closed, and `repeats` whether the
  // open branch is the body of a loop.
  const chains: {
    readonly output: boolean;
    readonly before: ReadonlySet<ScanProblem>;
    readonly held: ScanProblem[];
    repeats: boolean;
  }[] = [];
  const printed = (): void => {
    joins.push(...pending);
    pending = [];
  };
  const captures = new Map([['macro', 'endmacro']]);
  const captured: { readonly end: string; readonly output: boolean }[] = [];
  // Whether the current source line has printed anything yet.
  let output = false;
  let position = 0;
  for (const tag of found) {
    const text = source.slice(position, tag.start);
    const line = text.lastIndexOf('\n');
    if (/\S/u.test(text)) printed();
    output = /\S/u.test(text.slice(line + 1)) || (output && line < 0);
    position = tag.end;
    if (tag.kind === 'variable') {
      printed();
      output = true;
      continue;
    }
    if (tag.kind === 'block') {
      const keyword = /^\w+/u.exec(tag.body)?.[0] ?? '';
      if (keyword === 'include' || keyword === 'call') printed();
      if (keyword === 'extends') captures.set('block', 'endblock');
      const chain = chains.at(-1);
      if (keyword === 'if' || keyword === 'for')
        chains.push({ output, before: new Set(pending), held: [], repeats: keyword === 'for' });
      else if ((keyword === 'elif' || keyword === 'else') && chain !== undefined) {
        chain.held.push(...pending.filter((join) => !chain.before.has(join)));
        pending = pending.filter((join) => chain.before.has(join));
        chain.repeats = false;
        if (!chain.output) continue;
      } else if (keyword === 'endif' || keyword === 'endfor')
        pending.push(...(chains.pop()?.held ?? []));
      const end = capturingSet.test(tag.body) ? 'endset' : captures.get(keyword);
      if (end !== undefined) {
        captured.push({ end, output });
        output = false;
      } else if (captured.at(-1)?.end === keyword) output = captured.pop()?.output ?? false;
    }
    if (!output || tag.marked) continue;
    const newlines = /\r?\n(?:[ \t]*\r?\n)*(?!\s*\{[%{#]-)/uy;
    newlines.lastIndex = tag.end;
    const blank = (newlines.exec(source)?.[0].split('\n').length ?? 0) - 2;
    if (blank < 0 || blank > 1) continue;
    const comment = tag.kind === 'comment';
    const [keep, join] = comment ? ['+#}', '-#}'] : ['+%}', '-%}'];
    const shown = comment ? 'a {# #} comment' : `{% ${tag.body} %}`;
    pending.push({
      line: tag.line,
      message:
        blank === 0
          ? `${shown} ends a line of text, and trimBlocks removes the newline after it, so the next line joins this one. End it with ${keep} to keep the line break, or with ${join} if the join is intended`
          : `${shown} ends a line of text, and trimBlocks removes the newline after it, so the blank line that follows is lost. End it with ${keep} to keep the blank line; if only a line break is intended, delete the blank line too`,
    });
    // The next line of a loop's body can be its first line again.
    if (blank === 0 && chains.some(({ repeats }) => repeats)) printed();
  }
  if (/\S/u.test(source.slice(position))) printed();
  return joins.sort((left, right) => left.line - right.line);
}

/**
 * Scan a template source (front matter already replaced) for its dependencies, refusals, joined
 * lines, filters and tests, and comparisons with string literals. @internal
 */
export function scanTemplate(source: string): TemplateScan {
  const dependencies: TemplateDependency[] = [];
  const problems: ScanProblem[] = [];
  const operations: TemplateOperation[] = [];
  const comparisons: TemplateComparison[] = [];
  const bound = new Set<string>();
  const found = tags(source);
  for (const tag of found) {
    if (tag.kind === 'comment') continue;
    const shown = tag.kind === 'variable' ? `{{ ${tag.body} }}` : `{% ${tag.body} %}`;
    const code = withoutStrings(tag.body);
    for (const [pattern, what] of nondeterministic)
      if (pattern.test(code))
        problems.push({
          line: tag.line,
          message: `${shown} ${what}, a nondeterministic built-in that templates cannot use`,
        });
    const parts = tokens(tag.body);
    for (const { kind, name } of operationsIn(parts, tag.kind === 'block'))
      if (kind !== 'filter' || name !== 'random')
        operations.push({ kind, name, line: tag.line, tag: shown });
    for (const { path, literals } of comparisonsIn(parts))
      for (const literal of literals) {
        const value = decodeStringLiteral(literal.value);
        if (value !== null) comparisons.push({ path, raw: literal.raw, value, line: tag.line });
      }
    if (tag.kind !== 'block') continue;
    for (const name of boundIn(parts)) bound.add(name);
    const keyword = parts[0]?.kind === 'name' ? parts[0].value : '';
    if (!dependencyKeywords.has(keyword)) continue;
    const target = parts[1];
    const rest = parts.slice(2);
    const refuse = (message: string): void => {
      problems.push({ line: tag.line, message: `${shown} ${message}` });
    };
    if (
      keyword === 'include' &&
      rest.some((token, at) => isName(token, 'ignore') && isName(rest[at + 1], 'missing'))
    ) {
      refuse(
        'uses ignore missing; every include target must exist under the prompt root, so drop the clause',
      );
      continue;
    }
    if (target?.kind !== 'string') {
      refuse(
        `has a computed or list target; ${keyword} takes exactly one string literal, such as {% ${keyword} "_fragments/part.md"${keyword === 'import' ? ' as part' : keyword === 'from' ? ' import name' : ''} %}`,
      );
      continue;
    }
    const valid =
      keyword === 'include'
        ? contextClause(rest)
        : keyword === 'extends'
          ? rest.length === 0
          : keyword === 'import'
            ? isName(rest[0], 'as') && rest[1]?.kind === 'name' && contextClause(rest.slice(2))
            : isName(rest[0], 'import');
    if (!valid) {
      refuse(`must have exactly one string literal target, with nothing computed after it`);
      continue;
    }
    const decoded = decodeStringLiteral(target.value);
    if (decoded === null) {
      refuse(`has a malformed escape in its target literal ${target.raw}`);
      continue;
    }
    dependencies.push({
      keyword: keyword as TemplateDependency['keyword'],
      target: decoded,
      line: tag.line,
    });
  }
  return {
    dependencies,
    problems,
    joins: lineJoins(source, found),
    operations,
    comparisons,
    bound,
  };
}
