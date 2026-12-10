import type {
  GroupedSnapshotChanges,
  SavedEntry,
  SavedGroup,
  SnapshotChanges,
  UnknownEntry,
} from './snapshot-state.ts';

// A key of the snapshot that the diff did not list: what the snapshot saved
// of it, and whether an earlier part of the open scan listed it.
export type UnseenKey = {
  readonly key: string;
  readonly saved: SavedEntry;
  readonly listed: boolean;
};

// The Strategy that holds the snapshot which diff compares a scan with
// (Gamma et al., Design Patterns). The differential asks it about one key at
// a time, and tells it the new snapshot as it goes. A diff starts with begin,
// can give a state with flush, and ends with finish. Its edits are the new
// snapshot only from the next state on, so a diff that fails or stops before
// a state changes nothing since the state before it.
export interface SnapshotIndex extends AsyncDisposable {
  // Starts a diff of the snapshot that the last finished diff left.
  begin(): void;
  // What the snapshot saved of the key, undefined when it has no such key.
  saved(key: string): SavedEntry | undefined;
  // Marks the key listed by this diff; false when this diff listed it before.
  see(key: string): boolean;
  // The key is in the new snapshot with this entry.
  put(key: string, entry: SavedEntry): void;
  // The key leaves the new snapshot. Every other key of the snapshot stays.
  drop(key: string): void;
  // The keys of the snapshot that this diff did not list, in key order.
  unseen(): Iterable<UnseenKey>;
  // Gives what the diff changed since its last state, and makes it the
  // snapshot. The diff goes on with the keys it listed, and changes no listed
  // key.
  flush(): SnapshotChanges;
  // Ends the diff and gives what it changed since its last state. A part that
  // continues the scan adds the keys it listed to the listed keys; the last
  // part clears them.
  finish(continues: boolean): SnapshotChanges;
}

// A group of the snapshot as the scan reaches it.
export type IndexedGroup = {
  readonly fingerprint: string | null;
  records(): Iterable<readonly [string, SavedEntry]>;
};

// A group of the snapshot that this diff did not read: whether an earlier
// part of the open scan listed it, and whether this diff failed to read it.
export type UnreadGroup = {
  readonly key: string;
  readonly listed: boolean;
  readonly failed: boolean;
};

// A group of the snapshot that this diff did not read and did not drop, of
// which another group of this diff gave a record: its fingerprint and the
// records that no group of this diff gave.
export type MovedFromGroup = {
  readonly key: string;
  readonly fingerprint: string | null;
  readonly rest: readonly (readonly [string, SavedEntry])[];
};

// A key of the grouped snapshot that the new snapshot does not hold yet: not
// listed by this diff, and in no group of the new snapshot. holder is the
// group that held it, with whether the open scan listed that group.
export type VanishedKey = {
  readonly key: string;
  readonly saved: SavedEntry;
  readonly holder:
    { readonly key: string; readonly listed: boolean } | undefined;
};

// The Strategy that holds the grouped snapshot which diffGroups compares a
// scan with. A diff starts with begin, can give a state with flush, and ends
// with finish, as for SnapshotIndex. A group of the snapshot stays in the new snapshot unless the
// diff puts or drops it. The keys that belong to no group are those the diff
// makes wait.
export interface GroupedSnapshotIndex extends AsyncDisposable {
  // Starts a diff of the snapshot that the last finished diff left.
  begin(): void;
  // Marks the group listed by this diff, read or failed; false when this diff
  // listed it before.
  list(group: string, failed: boolean): boolean;
  // The group of the snapshot, undefined when it has no such group.
  group(group: string): IndexedGroup | undefined;
  // What the snapshot saved of the key, in a group or in no group.
  saved(key: string): SavedEntry | undefined;
  // Marks the key listed by this diff; false when this diff listed it before.
  see(key: string): boolean;
  // The group is in the new snapshot with these records.
  put(group: string, saved: SavedGroup): void;
  // The group leaves the new snapshot.
  drop(group: string): void;
  // The groups of the snapshot that this diff did not read, also the ones it
  // failed to read.
  unread(): Iterable<UnreadGroup>;
  // The groups of the snapshot that a record moved out of.
  movedFrom(): Iterable<MovedFromGroup>;
  // The keys that vanished from the snapshot, in key order.
  vanished(): Iterable<VanishedKey>;
  // The key is in the new snapshot in no group.
  wait(key: string, entry: UnknownEntry): void;
  // Gives what the diff changed since its last state, and makes it the
  // snapshot. The diff goes on with the keys and groups it listed, and
  // changes no listed group.
  flush(): GroupedSnapshotChanges;
  // Ends the diff and gives what it changed since its last state. A part
  // that continues the scan adds the groups it listed to the listed groups;
  // the last part clears them.
  finish(continues: boolean): GroupedSnapshotChanges;
}
