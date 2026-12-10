import type {
  GroupedSnapshotIndex,
  IndexedGroup,
  MovedFromGroup,
  UnreadGroup,
  VanishedKey,
} from './snapshot-index.ts';
import {
  type GroupedSnapshotChanges,
  type SavedEntry,
  type SavedGroup,
  type SavedGroupedSnapshot,
  type UnknownEntry,
  compareKeys,
  invalid,
  readGroup,
  readListed,
  readUnknown,
  sameEntry,
} from './snapshot-state.ts';

// The edits of the diff that runs, which finish makes the snapshot.
class Edits {
  readonly seen = new Set<string>();
  // Each group the diff listed: true when it failed to read it.
  readonly listed = new Map<string, boolean>();
  readonly put = new Map<string, SavedGroup>();
  readonly dropped = new Set<string>();
  readonly waiting = new Map<string, UnknownEntry>();
}

// A GroupedSnapshotIndex in memory: the grouped snapshot in Maps, for a small
// snapshot and for tests. The constructor takes what a store saved, or
// nothing before the first scan. It keeps the snapshot object of each group
// that the store gives, and does not copy it.
export class MemoryGroupedSnapshotIndex implements GroupedSnapshotIndex {
  readonly #groups = new Map<string, SavedGroup>();
  readonly #unknown = new Map<string, UnknownEntry>();
  readonly #listed = new Set<string>();
  // Every key of the snapshot, so a record that moves between groups or
  // comes back from unknown is compared with its saved fingerprint.
  readonly #saved = new Map<string, SavedEntry>();
  // The group that holds each key of a group.
  readonly #holders = new Map<string, string>();
  #edits = new Edits();

  constructor(saved?: SavedGroupedSnapshot) {
    if (saved === undefined) return;
    for (const [key, value] of saved.groups) {
      const group = readGroup(key, value);
      if (this.#groups.has(key)) throw invalid('groups', key);
      this.#groups.set(key, group);
      for (const [record, entry] of Object.entries(group.snapshot)) {
        this.#index(record, entry, 'groups', key);
        this.#holders.set(record, key);
      }
    }
    for (const [key, value] of saved.unknown) {
      const entry = readUnknown(key, value);
      // A holder names a group of the snapshot, since an open scan keeps
      // every group until its last part.
      if (entry.holder !== undefined && !this.#groups.has(entry.holder))
        throw invalid('unknown', key);
      this.#unknown.set(key, entry);
      this.#index(key, entry.saved, 'unknown', key);
    }
    for (const [key, value] of saved.listed) {
      readListed(key, value);
      this.#listed.add(key);
    }
  }

  // A diff that did not finish leaves its edits here: they go.
  begin(): void {
    this.#edits = new Edits();
  }

  list(group: string, failed: boolean): boolean {
    const { listed } = this.#edits;
    if (listed.has(group)) return false;
    listed.set(group, failed);
    return true;
  }

  group(group: string): IndexedGroup | undefined {
    const saved = this.#groups.get(group);
    if (saved === undefined) return undefined;
    return {
      fingerprint: saved.fingerprint,
      records: () => Object.entries(saved.snapshot),
    };
  }

  saved(key: string): SavedEntry | undefined {
    return this.#saved.get(key);
  }

  see(key: string): boolean {
    const { seen } = this.#edits;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }

  put(group: string, saved: SavedGroup): void {
    this.#edits.put.set(group, saved);
  }

  drop(group: string): void {
    this.#edits.dropped.add(group);
  }

  *unread(): Generator<UnreadGroup> {
    const { listed } = this.#edits;
    for (const key of this.#groups.keys()) {
      const failed = listed.get(key);
      if (failed !== false)
        yield { key, listed: this.#listed.has(key), failed: failed === true };
    }
  }

  *movedFrom(): Generator<MovedFromGroup> {
    const { seen, listed, put, dropped } = this.#edits;
    const moved = new Set<string>();
    for (const key of seen) {
      const holder = this.#holders.get(key);
      if (
        holder !== undefined &&
        listed.get(holder) !== false &&
        !put.has(holder) &&
        !dropped.has(holder)
      )
        moved.add(holder);
    }
    for (const key of moved) {
      const group = this.#groups.get(key);
      if (group === undefined) continue;
      yield {
        key,
        fingerprint: group.fingerprint,
        rest: Object.entries(group.snapshot).filter(
          ([record]) => !seen.has(record),
        ),
      };
    }
  }

  *vanished(): Generator<VanishedKey> {
    const { seen, listed, put, dropped } = this.#edits;
    for (const [key, saved] of [...this.#saved].sort(([a], [b]) =>
      compareKeys(a, b),
    )) {
      if (seen.has(key)) continue;
      const group = this.#holders.get(key);
      // A key of a group that the new snapshot keeps as it was, or that a
      // record moved out of, stays in that group.
      if (
        group !== undefined &&
        !dropped.has(group) &&
        (!put.has(group) || Object.hasOwn(put.get(group)?.snapshot ?? {}, key))
      )
        continue;
      const holder = group ?? this.#unknown.get(key)?.holder;
      yield {
        key,
        saved,
        holder:
          holder === undefined
            ? undefined
            : {
                key: holder,
                listed: this.#listed.has(holder) || listed.has(holder),
              },
      };
    }
  }

  wait(key: string, entry: UnknownEntry): void {
    this.#edits.waiting.set(key, entry);
  }

  // Gives what the diff changed since its last state, and makes those edits
  // the snapshot. The diff goes on with the keys and groups it listed.
  flush(): GroupedSnapshotChanges {
    return { ...this.#apply(), listed: { put: [], remove: [] } };
  }

  // Gives what the diff changed since its last state, and makes its edits
  // the snapshot.
  finish(continues: boolean): GroupedSnapshotChanges {
    const listed = [...this.#edits.listed.keys()];
    const changes = {
      ...this.#apply(),
      listed: continues
        ? {
            put: listed
              .filter((key) => !this.#listed.has(key))
              .map((key) => [key, true] as const),
            remove: [],
          }
        : { put: [], remove: [...this.#listed] },
    };
    if (continues) for (const key of listed) this.#listed.add(key);
    else this.#listed.clear();
    this.#edits = new Edits();
    return changes;
  }

  // Makes the groups put and dropped and the keys that wait since the last
  // state the snapshot, and gives what they changed in it: the keys of each
  // group put or dropped and of each unknown key leave first, then the new
  // ones come in.
  #apply(): Omit<GroupedSnapshotChanges, 'listed'> {
    const { put, dropped, waiting } = this.#edits;
    const changes = {
      groups: {
        put: [...put].filter(([key, group]) => !this.#unchanged(key, group)),
        remove: [...dropped],
      },
      unknown: {
        put: [...waiting].filter(([key, entry]) => {
          const before = this.#unknown.get(key);
          return (
            before === undefined ||
            !sameEntry(before.saved, entry.saved) ||
            before.holder !== entry.holder
          );
        }),
        remove: [...this.#unknown.keys()].filter((key) => !waiting.has(key)),
      },
    };
    for (const key of [...put.keys(), ...dropped])
      for (const record of Object.keys(this.#groups.get(key)?.snapshot ?? {})) {
        this.#saved.delete(record);
        this.#holders.delete(record);
      }
    for (const key of this.#unknown.keys()) this.#saved.delete(key);
    for (const key of dropped) this.#groups.delete(key);
    for (const [key, group] of put) {
      this.#groups.set(key, group);
      for (const [record, saved] of Object.entries(group.snapshot)) {
        this.#saved.set(record, saved);
        this.#holders.set(record, key);
      }
    }
    this.#unknown.clear();
    for (const [key, unknown] of waiting) {
      this.#unknown.set(key, unknown);
      this.#saved.set(key, unknown.saved);
    }
    put.clear();
    dropped.clear();
    waiting.clear();
    return changes;
  }

  async [Symbol.asyncDispose](): Promise<void> {
    this.#groups.clear();
    this.#unknown.clear();
    this.#listed.clear();
    this.#saved.clear();
    this.#holders.clear();
  }

  // A group that the diff put as the snapshot saved it, such as a group with
  // no fingerprint whose records did not change: the store has it already.
  #unchanged(key: string, group: SavedGroup): boolean {
    const before = this.#groups.get(key);
    if (before === undefined || before.fingerprint !== group.fingerprint)
      return false;
    const records = Object.entries(group.snapshot);
    return (
      records.length === Object.keys(before.snapshot).length &&
      records.every(([record, entry]) => {
        const saved = before.snapshot[record];
        return saved !== undefined && sameEntry(saved, entry);
      })
    );
  }

  // Indexes a key of the saved entries; a key in two places is not one that
  // a snapshot differential wrote.
  #index(
    key: string,
    saved: SavedEntry,
    collection: string,
    entry: string,
  ): void {
    if (this.#saved.has(key)) throw invalid(collection, entry);
    this.#saved.set(key, saved);
  }
}
