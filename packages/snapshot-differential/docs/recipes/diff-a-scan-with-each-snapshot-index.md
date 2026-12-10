# Recipe: Diff a scan with each snapshot index

**Use case.** A mail source diffs the headers of every message at each pass, one group for each message file. A mailbox of a hundred thousand messages has a million keys. A memory index holds each of them in the heap, and Mail's first pass in context-compiler stopped at the 4 GB limit of the heap with them (#7611). A SQLite index holds them on disk, and the heap holds one group at a time. The diff is the same with each index.

**What you need.** A `SnapshotDifferential`, a store that keeps each saved entry of the snapshot changes under its key, and one of the grouped snapshot indexes: `MemoryGroupedSnapshotIndex` or `SqliteGroupedSnapshotIndex`.

## The steps

1. At each pass, make a new index, and give it what the store saved. A memory index takes it in its constructor. A SQLite index takes it in `fill`, one entry at a time, also from an async iterable.
2. Give the groups of the scan and the index to `diffGroups`, with `stateEvery` to bound each commit of a first load.
3. Apply each insert, update and delete.
4. Save the snapshot changes of each state, a flush or the finish, in the store: remove the keys of `remove`, and put the entries of `put`.
5. Dispose of the index with `await using`.

## The program

The program diffs two scans of a small mailbox with each grouped index. The second scan removes the file `b.emlx`, and adds the file `c.emlx`. The store keeps the JSON of each saved entry, as the rows of a table do.

```ts title="diff-a-scan-with-each-snapshot-index.ts"
import {
  ClosedWorld,
  type GroupedSnapshotIndex,
  MemoryGroupedSnapshotIndex,
  type SavedGroupedSnapshot,
  SnapshotDifferential,
  type SnapshotGroup,
} from '@zukhruf/snapshot-differential';
import { SqliteGroupedSnapshotIndex } from '@zukhruf/snapshot-differential/sqlite';

type Header = { id: string; value: string };

const headers = new SnapshotDifferential<Header>({
  name: 'headers',
  primaryKey: ['id'],
  key: (header) => [header.id],
  policy: new ClosedWorld(),
});

// One group for each message file, with its headers as records.
function mailbox(messages: Record<string, Header[]>): SnapshotGroup<Header>[] {
  return Object.entries(messages).map(([file, records]) => ({
    key: file,
    fingerprint: JSON.stringify(records),
    records: () => records,
  }));
}

// A store that keeps each saved entry of the three collections under its key,
// as the rows of a table do.
type Store = {
  groups: Map<string, string>;
  unknown: Map<string, string>;
  listed: Map<string, string>;
};

// The saved entries of the store, one at a time, as a cursor reads them.
async function* rows(table: Map<string, string>) {
  for (const [key, json] of table) yield [key, JSON.parse(json)] as const;
}

function saved(
  store: Store,
): SavedGroupedSnapshot<AsyncIterable<readonly [string, unknown]>> {
  return {
    groups: rows(store.groups),
    unknown: rows(store.unknown),
    listed: rows(store.listed),
  };
}

// Diffs one scan, prints its changes, and saves what changed in the snapshot
// at each state. A real mailbox gives a stateEvery such as 10,000.
async function scan(
  index: GroupedSnapshotIndex,
  groups: SnapshotGroup<Header>[],
  store: Store,
): Promise<void> {
  for await (const change of headers.diffGroups(groups, index, {
    stateEvery: 2,
  })) {
    if (change.type === 'insert') console.log('  insert', change.record.id);
    else if (change.type === 'update')
      console.log('  update', change.record.id);
    else if (change.type === 'delete') console.log('  delete', change.key.id);
    else {
      for (const name of ['groups', 'unknown', 'listed'] as const) {
        for (const key of change.state[name].remove) store[name].delete(key);
        for (const [key, value] of change.state[name].put)
          store[name].set(key, JSON.stringify(value));
      }
      console.log(
        `  ${change.type}, saved groups:`,
        [...store.groups.keys()].join(', '),
      );
    }
  }
}

const first = mailbox({
  'a.emlx': [{ id: '<1@mail>', value: 'Hello' }],
  'b.emlx': [{ id: '<2@mail>', value: 'Invoice' }],
});
const second = mailbox({
  'a.emlx': [{ id: '<1@mail>', value: 'Hello' }],
  'c.emlx': [{ id: '<3@mail>', value: 'Receipt' }],
});

for (const strategy of [
  'MemoryGroupedSnapshotIndex',
  'SqliteGroupedSnapshotIndex',
]) {
  const store: Store = {
    groups: new Map(),
    unknown: new Map(),
    listed: new Map(),
  };
  console.log(strategy);
  for (const groups of [first, second]) {
    // Each pass reads the snapshot from the store into a new index.
    if (strategy === 'MemoryGroupedSnapshotIndex') {
      await using index = new MemoryGroupedSnapshotIndex({
        groups: [...store.groups].map(([key, json]) => [key, JSON.parse(json)]),
        unknown: [...store.unknown].map(([key, json]) => [
          key,
          JSON.parse(json),
        ]),
        listed: [...store.listed].map(([key, json]) => [key, JSON.parse(json)]),
      });
      await scan(index, groups, store);
    } else {
      await using index = new SqliteGroupedSnapshotIndex();
      await index.fill(saved(store));
      await scan(index, groups, store);
    }
  }
}
```

Output:

```
MemoryGroupedSnapshotIndex
  insert <1@mail>
  insert <2@mail>
  flush, saved groups: a.emlx, b.emlx
  finish, saved groups: a.emlx, b.emlx
  insert <3@mail>
  delete <2@mail>
  finish, saved groups: a.emlx, c.emlx
SqliteGroupedSnapshotIndex
  insert <1@mail>
  insert <2@mail>
  flush, saved groups: a.emlx, b.emlx
  finish, saved groups: a.emlx, b.emlx
  insert <3@mail>
  delete <2@mail>
  finish, saved groups: a.emlx, c.emlx
```

## What the output shows

- **The two indexes give the same changes.** Each one inserts the three headers, and deletes the header of `b.emlx`, which the second scan does not list.
- **The store holds the same snapshot.** After the second scan, the store has the groups `a.emlx` and `c.emlx` with each index.
- **The first scan commits in a state before its end.** Its second insert brings the changes to `stateEvery`, so the diff yields a flush after `b.emlx`, and then its finish, which has nothing more to save. The second scan has one change, so it yields only its finish, with the delete before it. The finish is always the last change of a diff. See [ADR 0013](../adr/0013-a-diff-can-yield-its-state-in-pieces.md).
- **The SQLite index reads the store as it goes.** `fill` takes the rows of the store from an async generator, one entry at a time. The memory index takes arrays, because its constructor cannot wait.

## Things to know

- **Choose the SQLite index for a snapshot that may not fit in the heap.** Its tables are `TEMP` tables of SQLite in an anonymous temporary file, so the heap holds one group of the scan at a time. The test "a grouped scan larger than the heap diffs under SqliteGroupedSnapshotIndex, and runs out of heap under MemoryGroupedSnapshotIndex" in `src/snapshot-differential.test.ts` diffs a million keys in a heap of 48 MB. See [ADR 0012](../adr/0012-the-snapshot-is-in-a-snapshot-index.md).
- **Choose the memory index for a small snapshot, and for tests.** It needs no SQLite, and it keeps the snapshot object of each group that the store gives.
- **One index can serve the parts of one scan in parts.** Give the same index to the next part: the last diff made it the new snapshot. Make a new index at the next pass, from the store.
- **Read the snapshot changes of a state before the next state.** The snapshot changes of a SQLite index are read from its tables, and they throw a `TypeError` once the diff yields its next state or the next diff begins.
- **A process that dies leaves no file.** SQLite removes the name of its temporary file when it makes it. Set `SQLITE_TMPDIR` to choose the folder of that file.
