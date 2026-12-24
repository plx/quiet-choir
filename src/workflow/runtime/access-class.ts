// The one owner of the access classes and the run-wide grants (ADR 0010, #779): what each class
// holds, which grants cover it, and which grants to suggest for it. Pure data and comparisons.
import type { AccessClass } from './profiles-model.js';

/** What a class or a run-wide grant holds. */
interface Reach {
  /** Files and commands: 0 nothing, 1 reads files, 2 writes files, 3 runs any command. */
  readonly rank: 0 | 1 | 2 | 3;
  /** Whether the agent can contact any host. An unconfined command can, so `exec` includes it. */
  readonly network: boolean;
}

const classes: Readonly<Record<AccessClass, Reach>> = {
  none: { rank: 0, network: false },
  read: { rank: 1, network: false },
  'read+network': { rank: 1, network: true },
  write: { rank: 2, network: false },
  'write+network': { rank: 2, network: true },
  exec: { rank: 3, network: true },
};

/** Every access class, for schemas and checks. @internal */
export const accessClasses = Object.keys(classes) as readonly AccessClass[] as readonly [
  AccessClass,
  ...AccessClass[],
];

/** The run-wide grants. `network` alone holds no write, so writing with it also needs `write`. */
const runWideGrants: ReadonlyMap<string, Reach> = new Map<string, Reach>([
  ['network', { rank: 1, network: true }],
  ['write', { rank: 2, network: false }],
  ['exec', { rank: 3, network: true }],
  ['all', { rank: 3, network: true }],
]);

/** The words that no role may take, because grants and the access classes use them. @internal */
export const accessWords: readonly string[] = ['none', 'read', ...runWideGrants.keys()];

function holds(granted: Reach, wanted: Reach): boolean {
  return granted.rank >= wanted.rank && (granted.network || !wanted.network);
}

/** Whether a role with access `granted` may do all that `wanted` allows. @internal */
export function accessIncludes(granted: AccessClass, wanted: AccessClass): boolean {
  return holds(classes[granted], classes[wanted]);
}

/** The least class that includes both. @internal */
export function joinAccess(a: AccessClass, b: AccessClass): AccessClass {
  const both = accessClasses.filter((item) => accessIncludes(item, a) && accessIncludes(item, b));
  return both.reduce((least, item) => (accessIncludes(least, item) ? item : least), 'exec');
}

/** Whether a role with this access needs a grant under `requireGrants`. @internal */
export function isElevated(access: AccessClass): boolean {
  return !accessIncludes('read', access);
}

/** Whether a grant is run-wide, so it holds in every child too (ADR 0063 §5). @internal */
export function isRunWideGrant(grant: string): boolean {
  return runWideGrants.has(grant);
}

/** Whether the run-wide grants among these cover `access` together. @internal */
export function runWideGrantsCover(access: AccessClass, grants: readonly string[]): boolean {
  const held = grants.flatMap((grant) => runWideGrants.get(grant) ?? []);
  return (
    held.length > 0 &&
    holds(
      {
        rank: Math.max(...held.map(({ rank }) => rank)) as Reach['rank'],
        network: held.some(({ network }) => network),
      },
      classes[access],
    )
  );
}

/**
 * The run-wide grants to suggest for an access class: `write+network` takes two. A string, since a
 * saved recovery cause holds one. @internal
 */
export function runWideGrantsFor(access: string): readonly string[] {
  if (access === 'read+network') return ['network'];
  if (access === 'write+network') return ['write', 'network'];
  return [access];
}
