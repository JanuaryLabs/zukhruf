// The types of the package that the declarations of both entries use: each
// entry exports them, so a host that imports one entry can name them.
export type {
  GroupedSnapshotIndex,
  IndexedGroup,
  MovedFromGroup,
  SnapshotIndex,
  UnreadGroup,
  UnseenKey,
  VanishedKey,
} from './snapshot-index.ts';
export type {
  GroupedSnapshotChanges,
  KeyedChanges,
  SavedEntries,
  SavedEntry,
  SavedGroup,
  SavedGroupedSnapshot,
  SavedSnapshot,
  SnapshotChanges,
  StoredEntries,
  UnknownEntry,
} from './snapshot-state.ts';
