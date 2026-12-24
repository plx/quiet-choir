// Pure helpers for worktree capture: what setup left behind, which paths `git add` stages, and
// which captured symlinks point outside the repository. No I/O; the caller runs Git.

/**
 * The untracked paths in `git status --porcelain -z` output, in Git's order: the `??` entries, and
 * with `ignored` also the `!!` ones. An untracked directory listed as `dir/` (as
 * `--untracked-files=normal` collapses it) is returned without its trailing slash. @internal
 */
export function untrackedPaths(output: string, ignored = false): string[] {
  const fields = output.split('\0');
  const paths: string[] = [];
  for (let index = 0; index < fields.length; index++) {
    const field = fields[index] ?? '';
    if (field.length < 4) continue;
    const status = field.slice(0, 2);
    const path = field.slice(3);
    // A rename or copy entry carries its source path in the next field.
    if (status.includes('R') || status.includes('C')) {
      index++;
      continue;
    }
    if (status !== '??' && !(ignored && status === '!!')) continue;
    const trimmed = path.endsWith('/') ? path.slice(0, -1) : path;
    if (trimmed) paths.push(trimmed);
  }
  return paths;
}

/** Whether `git status --porcelain -z` output reports a change of a tracked path. @internal */
export function hasTrackedChange(output: string): boolean {
  const fields = output.split('\0');
  // A rename is a change too, so its second field, the source path, is never reached.
  return fields.some((field) => field.length >= 4 && !/^(?:\?\?|!!)/u.test(field));
}

/** A path as a `.gitignore` pattern that matches only that path below the root. @internal */
export function exactPattern(path: string): string {
  return `/${path.replace(/[\\*?[ ]/gu, '\\$&')}`;
}

/** `path` and every directory above it, deepest first. */
function withParents(path: string): string[] {
  const paths = [path];
  for (let end = path.lastIndexOf('/'); end > 0; end = path.lastIndexOf('/', end - 1))
    paths.push(path.slice(0, end));
  return paths;
}

/** The one of `names` that is `path` or a directory above it. @internal */
export function coveringName(path: string, names: ReadonlySet<string>): string | undefined {
  return withParents(path).find((name) => names.has(name));
}

/**
 * The names in `left`, listed before a preparation, that steps left in the checkout: all but those
 * in `prior`, which earlier preparations had put there. After a change of the ignore rules Git can
 * name a directory instead of its files, or the reverse, so a name above or below a `prior` one
 * does not count as a step's. @internal
 */
export function stepNames(left: readonly string[], prior: readonly string[]): string[] {
  const names = new Set(prior);
  const above = new Set(prior.flatMap(withParents));
  return left.filter((name) => !above.has(name) && coveringName(name, names) === undefined);
}

/**
 * The pathspecs that leave a capture pattern out of `git add`. Their first path segment gets a
 * wildcard that changes nothing, as in `[t]mp/**` for `tmp/**`. Without one, Git exits with 1 when
 * the text before the first wildcard names an ignored path or something in one, and exits with 128
 * when it names something behind a symbolic link. Both hold for an exclusion too. The brackets need
 * an ASCII letter or digit, `_` or `-`; a segment that has none stays as it is.
 */
function patternExclusions(pattern: string): string[] {
  const glob = pattern.replace(/^([^/*?[\\]*?)([\w-])/u, '$1[$2]');
  // As in Git, a pattern without a wildcard also covers what is below it.
  const globs = /[*?[\\]/u.test(pattern) ? [glob] : [glob, `${glob.replace(/\/$/u, '')}/**`];
  return globs.map((spec) => `:(exclude,glob,top)${spec}`);
}

/**
 * The NUL-separated pathspec list for `git add --all --pathspec-from-file=- --pathspec-file-nul`:
 * everything (`.`), minus each setup path taken literally and each capture pattern as a glob, all
 * relative to the repository root. Passed on stdin, so the list never meets the argument limit. The
 * setup paths have no wildcard, because Git compares thousands of globs too slowly, so Git can
 * refuse one. @internal
 */
export function capturePathspecs(
  setupPaths: readonly string[],
  captureExclude: readonly string[],
): string {
  return [
    '.',
    ...setupPaths.map((path) => `:(exclude,literal,top)${path}`),
    ...captureExclude.flatMap(patternExclusions),
  ]
    .map((spec) => `${spec}\0`)
    .join('');
}

/** One entry of `git diff-tree` or `git diff-index` raw output with `-z --no-renames`. @internal */
export interface RawTreeChange {
  /** Mode in the first tree, `000000` when added. */
  readonly oldMode: string;
  /** Mode in the second tree, `120000` for a symlink, `000000` when deleted. */
  readonly newMode: string;
  /** Object ID in the first tree. */
  readonly oldOid: string;
  /** Object ID in the second tree. */
  readonly oid: string;
  /** Single-letter Git status such as A, M, T or D. */
  readonly status: string;
  /** Repository-relative path. */
  readonly path: string;
}

/**
 * Parse raw output of `git diff-tree` or `git diff-index` with `-z --no-renames`
 * (`:old new oldOid newOid S\0path\0`). Malformed fields are skipped. @internal
 */
export function rawTreeChanges(output: string): RawTreeChange[] {
  const fields = output.split('\0');
  const changes: RawTreeChange[] = [];
  for (let index = 0; index + 1 < fields.length; index++) {
    const meta = fields[index] ?? '';
    if (!meta.startsWith(':')) continue;
    const [oldMode, newMode, oldOid, oid, status] = meta.slice(1).split(' ');
    const path = fields[index + 1] ?? '';
    index++;
    if (!oldMode || !newMode || !oldOid || !oid || !status || !path) continue;
    changes.push({ oldMode, newMode, oldOid, oid, status: status.slice(0, 1), path });
  }
  return changes;
}

/** Captured symlinks: added, modified or type-changed entries whose new mode is 120000. @internal */
export function capturedSymlinks(changes: readonly RawTreeChange[]): RawTreeChange[] {
  return changes.filter(
    (change) => change.newMode === '120000' && ['A', 'M', 'T'].includes(change.status),
  );
}

/**
 * Whether a symlink at repository-relative `linkPath` with `target` points outside the repository,
 * judged lexically (no filesystem access): an absolute target always does, and a relative one does
 * when its `..` segments climb above the root from the link's directory. @internal
 */
export function symlinkEscapes(linkPath: string, target: string): boolean {
  if (target.startsWith('/') || target.startsWith('\\') || /^[A-Za-z]:[\\/]/u.test(target))
    return true;
  const stack = linkPath.split('/').slice(0, -1);
  for (const segment of target.split(/[\\/]/u)) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      if (!stack.length) return true;
      stack.pop();
    } else stack.push(segment);
  }
  return false;
}
