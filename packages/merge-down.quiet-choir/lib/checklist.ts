// Pure edits of an epic body's checklist: tick an item's line, insert lines for new items. Shared by
// merge-down (its follow-up epic) and execute-epic-ticket (the epic it burns down). Nothing here
// imports quiet-choir or touches I/O; lib/epic.ts reads the body and writes the edited one.

const CHECKLIST = /^(\s*[-*+]\s+)\[( |x|X)\](\s+)(.*)$/;
// An issue reference: bare (#12) or repository-qualified (owner/name#12). The lookbehind keeps
// "owner/name#12" from also matching as a bare "#12", and skips anchors such as "page#12".
export const REF = /(?<![\w./-])(?:([\w.-]+\/[\w.-]+))?#(\d+)\b/g;

/**
 * For each line of a body, whether it belongs to fenced code: quiet-choir/github's
 * `epicFencedLines`, which the caller passes so the edits skip exactly the lines the snapshot's
 * checklist parser skips (fences in block quotes and list items included), while this module stays
 * free of quiet-choir imports. Examples in fences are never checklist items.
 */
export type FenceMask = (lines: readonly string[]) => readonly boolean[];

/** The first issue of `repo` a checklist line's text names, ignoring inline code. */
function firstOwnRef(text: string, repo: string): number | null {
  const code = text.replace(/(`+)[^\n]*?\1/g, '');
  for (const m of code.matchAll(REF))
    if (m[1] === undefined || m[1].toLowerCase() === repo.toLowerCase()) return Number(m[2]);
  return null;
}

interface ChecklistLine {
  readonly index: number;
  readonly bullet: string;
  readonly checked: boolean;
  readonly ref: number | null;
  readonly indent: number;
}

function checklistLines(
  lines: readonly string[],
  repo: string,
  fenceMask: FenceMask,
): ChecklistLine[] {
  const fenced = fenceMask(lines);
  return lines.flatMap((line, index) => {
    if (fenced[index]) return [];
    const m = CHECKLIST.exec(line);
    if (!m) return [];
    return [
      {
        index,
        bullet: m[1] ?? '- ',
        checked: m[2] !== ' ',
        ref: firstOwnRef(m[4] ?? '', repo),
        indent: (/^\s*/.exec(line)?.[0] ?? '').length,
      },
    ];
  });
}

const eolOf = (text: string): string => (text.includes('\r\n') ? '\r\n' : '\n');

/**
 * The epic body with the first unchecked checklist line (outside fenced code) whose first own
 * reference is `#number` ticked; null when there is nothing to change (already ticked, or not
 * listed), so a retry or resume never edits the body again.
 */
export function tickBody(
  body: string,
  number: number,
  repo: string,
  fenceMask: FenceMask,
): string | null {
  const lines = body.split(/\r?\n/);
  const line = checklistLines(lines, repo, fenceMask).find((l) => l.ref === number);
  if (line === undefined || line.checked) return null;
  lines[line.index] = (lines[line.index] ?? '').replace(/\[ \]/, '[x]');
  return lines.join(eolOf(body));
}

/** The last line of the list item at `at`: its nested items and continuation lines are deeper. */
function endOfItem(lines: readonly string[], at: number, indent: number): number {
  let end = at;
  for (let k = at + 1; k < lines.length; k++) {
    const line = lines[k] ?? '';
    if (!line.trim()) continue;
    if ((/^\s*/.exec(line)?.[0] ?? '').length <= indent) break;
    end = k;
  }
  return end;
}

/**
 * The epic body with `- [ ] #n title` lines for `entries`, in order, right after the checklist
 * item for `#parent` (and its nested items); without a listed parent, after the last outermost
 * item; else under the `## Items` heading, or a new one. Entries already listed are skipped, so a retry is a no-op;
 * null when nothing changes.
 */
export function insertAfter(
  body: string,
  parent: number | null,
  entries: readonly { readonly number: number; readonly title: string }[],
  repo: string,
  fenceMask: FenceMask,
): string | null {
  const eol = eolOf(body);
  const lines = body.split(/\r?\n/);
  const parsed = checklistLines(lines, repo, fenceMask);
  const listed = new Set(parsed.map((l) => l.ref));
  const fresh = entries.filter((e) => !listed.has(e.number));
  if (!fresh.length) return null;
  const text = (e: { number: number; title: string }): string =>
    `[ ] #${String(e.number)} ${e.title.replace(/\s*\r?\n\s*/g, ' ').trim()}`;
  // After the last slice already listed, so a partial earlier insert keeps the order.
  const anchors = [parent, ...entries.map((e) => e.number)].filter(
    (n) => n !== null && listed.has(n),
  );
  const anchorNumber = anchors.at(-1);
  let at = parsed.find((l) => l.ref === anchorNumber);
  if (at === undefined && parsed.length) {
    const outer = Math.min(...parsed.map((l) => l.indent));
    at = parsed.filter((l) => l.indent === outer).at(-1);
  }
  if (at === undefined) {
    const heading = lines.findIndex((l) => /^##\s+Items\s*$/i.test(l));
    const added = fresh.map((e) => `- ${text(e)}`);
    if (heading >= 0) {
      lines.splice(heading + 1, 0, '', ...added);
      return lines.join(eol);
    }
    const base = body.replace(/\s+$/, '');
    return `${base}${base ? eol + eol : ''}## Items${eol}${eol}${added.join(eol)}${eol}`;
  }
  const bullet = at.bullet;
  lines.splice(endOfItem(lines, at.index, at.indent) + 1, 0, ...fresh.map((e) => bullet + text(e)));
  return lines.join(eol);
}
