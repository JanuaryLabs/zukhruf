import {
  ClosedWorld,
  MemorySnapshotIndex,
  SnapshotDifferential,
} from '@zukhruf/snapshot-differential';

import type { CodeIdentity } from './code-identity.ts';
import type { Fingerprints, LockEntry } from './lock.ts';
import type { Reason } from './status.ts';

/** What a stage uses now, to compare with its lock entry. */
export type Current = {
  readonly definition: string;
  readonly runtime: string;
  readonly code: CodeIdentity;
  readonly inputs: ReadonlyMap<string, string>;
  readonly outputs: ReadonlyMap<string, string>;
};

type Fingerprinted = { readonly path: string; readonly fingerprint: string };

type Difference =
  | { readonly key: string; readonly change: 'new'; readonly after: string }
  | {
      readonly key: string;
      readonly change: 'modified';
      readonly before: string;
      readonly after: string;
    }
  | {
      readonly key: string;
      readonly change: 'deleted';
      readonly before: string;
    };

/** Every reason the entry does not match what the stage uses now, in DVC's order. */
export async function reasonsAgainst(
  entry: LockEntry,
  current: Current,
): Promise<Reason[]> {
  const reasons: Reason[] = [];
  if (entry.definition !== current.definition)
    reasons.push({ kind: 'definition' });
  if (entry.runtime !== current.runtime)
    reasons.push({
      kind: 'runtime',
      before: entry.runtime,
      after: current.runtime,
    });
  for (const { key, change } of await differences(
    'modules',
    entry.modules,
    current.code.modules,
  ))
    reasons.push({ kind: 'module', path: key, change });
  for (const difference of await differences(
    'packages',
    entry.packages,
    current.code.packages,
  ))
    reasons.push(packageReason(difference));
  reasons.push(...current.code.untracked);
  for (const { key, change } of await differences(
    'inputs',
    entry.inputs,
    current.inputs,
  ))
    reasons.push({ kind: 'input', path: key, change });
  for (const { key, change } of await differences(
    'outputs',
    entry.outputs,
    current.outputs,
  ))
    reasons.push({ kind: 'output', path: key, change });
  return reasons;
}

function packageReason(difference: Difference): Reason {
  const name = difference.key;
  if (difference.change === 'new')
    return { kind: 'package', name, change: 'new', version: difference.after };
  if (difference.change === 'deleted')
    return {
      kind: 'package',
      name,
      change: 'deleted',
      version: difference.before,
    };
  return {
    kind: 'package',
    name,
    change: 'modified',
    before: difference.before,
    after: difference.after,
  };
}

// A diff of the lock's snapshot with the scan. The lock keeps plain paths
// and names; the differential's key is the JSON array of the primary key
// values (its glossary's "Key"), so each key is converted here and back.
// The diff never reaches its state's store: plan writes nothing.
async function differences(
  name: string,
  saved: Fingerprints,
  scan: ReadonlyMap<string, string>,
): Promise<Difference[]> {
  const differential = new SnapshotDifferential<Fingerprinted>({
    name,
    primaryKey: ['path'],
    key: (record) => [record.path],
    fingerprint: (record) => record.fingerprint,
    policy: new ClosedWorld(),
  });
  await using index = new MemorySnapshotIndex({
    snapshot: Object.entries(saved).map(([path, fingerprint]) => [
      JSON.stringify([path]),
      fingerprint,
    ]),
    listed: [],
  });
  const records = [...scan]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([path, fingerprint]) => ({ path, fingerprint }));
  const found: Difference[] = [];
  for await (const change of differential.diff(records, index)) {
    if (change.type === 'insert')
      found.push({
        key: change.record.path,
        change: 'new',
        after: change.record.fingerprint,
      });
    else if (change.type === 'update')
      found.push({
        key: change.record.path,
        change: 'modified',
        before: change.savedFingerprint,
        after: change.record.fingerprint,
      });
    else if (change.type === 'delete') {
      const key = change.key.path;
      if (typeof key !== 'string')
        throw new TypeError(
          `The ${name} snapshot deleted a key that is not a path`,
        );
      found.push({ key, change: 'deleted', before: saved[key]! });
    }
  }
  return found;
}
