// The Node.js version gate of both launchers. It runs before any other module of the CLI loads, so
// it imports only a built-in and keeps to syntax that old Node.js versions parse.
import { readFileSync } from 'node:fs';

/** Whether `version` (`x.y.z`) is in `range`, a caret range or several joined by `||`. */
export function inCaretRange(version, range) {
  const parts = (text) => (text.match(/\d+/gu) || []).slice(0, 3).map(Number);
  const [major, minor, patch] = parts(version);
  return range.split('||').some((caret) => {
    const [floorMajor, floorMinor, floorPatch] = parts(caret);
    return (
      major === floorMajor && (minor > floorMinor || (minor === floorMinor && patch >= floorPatch))
    );
  });
}

/**
 * Exit with 78 and an explanation on stderr unless this Node.js is in the package's `engines.node`.
 * npm checks that range only at install, and another `node` can start an installed CLI.
 */
export function requireSupportedNode() {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const range = manifest.engines.node;
  if (inCaretRange(process.versions.node, range)) return;
  // npm's ^26.2.0 in words.
  const wanted = range.replace(/\^((\d+)\.\d+\.\d+)/gu, '$1 or a newer $2.x');
  // An installed `quiet-choir` is a script that Node.js cannot find by its bare name.
  const script = /\s/u.test(process.argv[1]) ? JSON.stringify(process.argv[1]) : process.argv[1];
  console.error(
    `quiet-choir needs Node.js ${wanted}, but ${process.execPath} is ${process.version}. Nothing was run.\n` +
      `Put a supported Node.js first on PATH, or run: /full/path/to/node ${script} ...\n` +
      'A version manager can select another version in this directory.',
  );
  process.exit(78);
}
