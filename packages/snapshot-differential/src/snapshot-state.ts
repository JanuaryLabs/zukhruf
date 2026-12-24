import type { KeyValue } from './deletion-policy.ts';
import { isPlainObject } from './fingerprint.ts';

// What the last committed scan saw of one key: the fingerprint of its record,
// or, when the snapshot keeps expiry, the fingerprint and the record's
// expiresBy timestamp.
export type SavedEntry =
  string | readonly [fingerprint: string, expiresBy: string];

export type SavedGroup = {
  readonly fingerprint: string | null;
  readonly snapshot: Readonly<Record<string, SavedEntry>>;
};

// A key that belongs to no group: one the policy judged unknown, or, while a
// scan in parts is open, one that waits for its last part's judgment. holder
// is the group that held a waiting key, which the deletion policy is told.
export type UnknownEntry = {
  readonly saved: SavedEntry;
  readonly holder?: string;
};

// The saved entries of one collection of a snapshot, each under its key, as
// the snapshot changes gave them to a store.
export type SavedEntries = Iterable<readonly [string, unknown]>;

// Saved entries that a store reads as it goes, such as the rows of a cursor.
export type StoredEntries =
  | AsyncIterable<readonly [string, unknown]>
  | Iterable<readonly [string, unknown]>;

// What a store saved of a snapshot: each key with what the last committed
// scan saw of it, and, while a scan in parts is open, the keys its earlier
// parts listed.
export type SavedSnapshot<Entries = SavedEntries> = {
  readonly snapshot: Entries;
  readonly listed: Entries;
};

// What a store saved of a grouped snapshot: each group, each key that belongs
// to no group, and, while a scan in parts is open, the groups its earlier
// parts listed.
export type SavedGroupedSnapshot<Entries = SavedEntries> = {
  readonly groups: Entries;
  readonly unknown: Entries;
  readonly listed: Entries;
};

// What one diff changed in one keyed collection: the entries to save under
// their keys, and the keys to delete. The index reads them as the caller
// iterates them, so the caller reads them before the next diff of the index.
export type KeyedChanges<Value> = {
  readonly put: Iterable<readonly [string, Value]>;
  readonly remove: Iterable<string>;
};

// What one diff changed in each collection of a snapshot. A listed key is
// saved as true under its key.
export type SnapshotChanges = {
  readonly snapshot: KeyedChanges<SavedEntry>;
  readonly listed: KeyedChanges<true>;
};

// What one diff changed in each collection of a grouped snapshot. A listed
// group is saved as true under its key.
export type GroupedSnapshotChanges = {
  readonly groups: KeyedChanges<SavedGroup>;
  readonly unknown: KeyedChanges<UnknownEntry>;
  readonly listed: KeyedChanges<true>;
};

// Sorted by key, so equal scans save byte-identical groups.
export function sorted<Value>(
  values: ReadonlyMap<string, Value>,
): Record<string, Value> {
  return Object.fromEntries([...values].sort(([a], [b]) => compareKeys(a, b)));
}

// By UTF-16 code unit, not by locale, so the order never varies by machine.
export function compareKeys(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

export function fingerprintIn(entry: SavedEntry): string {
  return typeof entry === 'string' ? entry : entry[0];
}

// The expiry that an entry keeps, or null when the snapshot keeps none.
export function expiryIn(entry: SavedEntry): string | null {
  return typeof entry === 'string' ? null : entry[1];
}

// The entry of a fingerprint and the expiry that expiryIn gave.
export function savedEntryOf(
  fingerprint: string,
  expiresBy: string | null,
): SavedEntry {
  return expiresBy === null ? fingerprint : [fingerprint, expiresBy];
}

// Two entries that keep the same fingerprint and expiry.
export function sameEntry(a: SavedEntry, b: SavedEntry): boolean {
  return fingerprintIn(a) === fingerprintIn(b) && expiryIn(a) === expiryIn(b);
}

// A key value as the JSON of a key holds it. Bytes and a bigint are objects,
// and no other key value is one, so no string key has the form of either.
type SavedKeyValue =
  | string
  | number
  | boolean
  | { readonly bytes: string }
  | { readonly bigint: string };

// The JSON array of a record's primary key values.
export function keyOf(values: readonly KeyValue[]): string {
  return JSON.stringify(
    values.map((value): SavedKeyValue => {
      if (value instanceof Uint8Array)
        return {
          bytes: value.toBase64({ alphabet: 'base64url', omitPadding: true }),
        };
      if (typeof value === 'bigint') return { bigint: String(value) };
      return value;
    }),
  );
}

function notWritten(key: string): TypeError {
  return new TypeError(
    `Key ${key} is not one that a snapshot differential wrote`,
  );
}

// The primary key values of a key that keyOf wrote.
export function keyValuesOf(key: string): KeyValue[] {
  const values: unknown = JSON.parse(key);
  if (!Array.isArray(values)) throw notWritten(key);
  return values.map((value: unknown) => {
    if (
      typeof value === 'string' ||
      typeof value === 'number' ||
      typeof value === 'boolean'
    )
      return value;
    if (typeof value === 'object' && value !== null) {
      if ('bytes' in value && typeof value.bytes === 'string')
        return Uint8Array.fromBase64(value.bytes, { alphabet: 'base64url' });
      if ('bigint' in value && typeof value.bigint === 'string')
        return BigInt(value.bigint);
    }
    throw notWritten(key);
  });
}

// The saved entry of a key, as the snapshot changes gave it.
export function readEntry(
  collection: string,
  key: string,
  value: unknown,
): SavedEntry {
  if (!isSavedEntry(value)) throw invalid(collection, key);
  return value;
}

// A saved group, as the snapshot changes gave it. It keeps the snapshot
// object that the store gives, so a group as large as a mailbox is not
// copied.
export function readGroup(key: string, value: unknown): SavedGroup {
  if (
    !isPlainObject(value) ||
    (value.fingerprint !== null && typeof value.fingerprint !== 'string') ||
    !isSnapshot(value.snapshot)
  )
    throw invalid('groups', key);
  return { fingerprint: value.fingerprint, snapshot: value.snapshot };
}

// A key that belongs to no group, as the snapshot changes gave it. A holder
// must name a group of the snapshot, which the index checks once it has
// every group.
export function readUnknown(key: string, value: unknown): UnknownEntry {
  if (
    !isPlainObject(value) ||
    !isSavedEntry(value.saved) ||
    (value.holder !== undefined && typeof value.holder !== 'string')
  )
    throw invalid('unknown', key);
  return value.holder === undefined
    ? { saved: value.saved }
    : { saved: value.saved, holder: value.holder };
}

// A listed key or group, which the snapshot changes save as true.
export function readListed(key: string, value: unknown): true {
  if (value !== true) throw invalid('listed', key);
  return value;
}

// A saved entry that no snapshot differential wrote, such as an entry of
// another program, or a key that two groups hold.
export function invalid(collection: string, key: string): TypeError {
  return new TypeError(
    `Saved entry ${key} of ${collection} is not one that a snapshot differential wrote`,
  );
}

function isSnapshot(value: unknown): value is Record<string, SavedEntry> {
  return isPlainObject(value) && Object.values(value).every(isSavedEntry);
}

function isSavedEntry(value: unknown): value is SavedEntry {
  return (
    typeof value === 'string' ||
    (Array.isArray(value) &&
      value.length === 2 &&
      typeof value[0] === 'string' &&
      typeof value[1] === 'string')
  );
}
