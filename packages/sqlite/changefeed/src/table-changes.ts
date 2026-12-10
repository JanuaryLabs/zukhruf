import {
  ClosedWorld,
  MemorySnapshotIndex,
  type SavedEntry,
  type SnapshotChanges,
  SnapshotDifferential,
} from '@zukhruf/snapshot-differential';

import type { ChangeEvent } from './change-event.ts';
import { changedColumns, columnHashes } from './column-hashes.ts';
import type { KeyedRow, Table } from './tables.ts';

// What the feed saw of one table: the columns that its fingerprints hash, and
// one fingerprint for each key.
type SavedTable = {
  readonly columns: readonly string[];
  readonly fingerprints: ReadonlyMap<string, string>;
};

/** The change events of one table in a pass, and what changed in its fingerprints. */
export type TableChanges = {
  readonly events: ChangeEvent[];
  readonly fingerprints: {
    /** The fingerprint of each new or changed key. */
    readonly put: ReadonlyMap<string, string>;
    /** Each key that is gone. */
    readonly remove: ReadonlySet<string>;
  };
};

// The change events of one table against what the feed saw of it, and what
// changed in its fingerprints. null: the feed did not see the table, so each
// row is a read. The index is in memory: a pass already holds the events of
// each table, and the fingerprints of a table of an app's database fit there.
export async function tableChanges(
  table: Table,
  saved: SavedTable | null,
): Promise<TableChanges> {
  const events: ChangeEvent[] = [];
  await using index = new MemorySnapshotIndex(
    saved === null ? undefined : { snapshot: saved.fingerprints, listed: [] },
  );
  for await (const change of differentialOf(table).diff(table.rows(), index)) {
    switch (change.type) {
      case 'insert':
        events.push({
          table: table.name,
          op: saved === null ? 'read' : 'insert',
          key: change.record.key,
          after: change.record.after,
        });
        break;
      case 'update':
        // The differential gives an update only for a key of the saved
        // snapshot.
        if (saved === null)
          throw new TypeError(`${table.name} gave an update with no snapshot`);
        events.push({
          table: table.name,
          op: 'update',
          key: change.record.key,
          after: change.record.after,
          changed: changedColumns(
            { hashes: change.savedFingerprint, columns: saved.columns },
            {
              hashes: columnHashes(change.record.after, table.columns),
              columns: table.columns,
            },
          ),
        });
        break;
      case 'delete':
        events.push({ table: table.name, op: 'delete', key: change.key });
        break;
      // A diff with no stateEvery yields no flush.
      case 'flush':
        break;
      case 'finish':
        return { events, fingerprints: fingerprintsOf(change.state) };
    }
  }
  throw new TypeError(`The differential of ${table.name} gave no snapshot`);
}

// The fingerprints of one table with no events: it keeps no row, only the
// fingerprint of each.
export async function snapshotOf(
  table: Table,
): Promise<TableChanges['fingerprints']> {
  await using index = new MemorySnapshotIndex();
  for await (const change of differentialOf(table).diff(table.rows(), index))
    if (change.type === 'finish') return fingerprintsOf(change.state);
  throw new TypeError(`The differential of ${table.name} gave no snapshot`);
}

// What changed in the fingerprints of a table: the differential's changes of
// its snapshot, read before the index goes.
function fingerprintsOf(
  changes: SnapshotChanges,
): TableChanges['fingerprints'] {
  return {
    put: new Map(
      Iterator.from(changes.snapshot.put).map(([key, entry]) => [
        key,
        fingerprintOf(entry),
      ]),
    ),
    remove: new Set(changes.snapshot.remove),
  };
}

function differentialOf(table: Table): SnapshotDifferential<KeyedRow> {
  return new SnapshotDifferential<KeyedRow>({
    name: table.name,
    primaryKey: table.keyColumns,
    key: (row) => table.keyColumns.map((column) => keyValueOf(row, column)),
    fingerprint: (row) => columnHashes(row.after, table.columns),
    // A pass reads each row of the table, so a key it does not find was
    // deleted.
    policy: new ClosedWorld(),
  });
}

function keyValueOf(row: KeyedRow, column: string) {
  const value = row.key[column];
  if (value === undefined)
    throw new TypeError(`A row has no value for the key column ${column}`);
  return value;
}

// The feed gives the differential no expiresBy, so each entry is a
// fingerprint alone.
function fingerprintOf(entry: SavedEntry): string {
  if (typeof entry !== 'string')
    throw new TypeError('The feed keeps no expiry');
  return entry;
}
