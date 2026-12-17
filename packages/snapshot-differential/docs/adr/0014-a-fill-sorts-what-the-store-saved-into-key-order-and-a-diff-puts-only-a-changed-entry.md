# A fill sorts what the store saved into key order, and a diff puts only a changed entry

Status: Accepted 2026-12-17 (backlog #9085).

Decision-makers: Ezz asked for a bulk load of the fill and for a diff that skips an unchanged entry (context-compiler #7421). The zukhruf session of 2026-12-17 chose the shapes, and the index of the records of a group, from the measures below.

[ADR 0012](./0012-the-snapshot-is-in-a-snapshot-index.md) put the snapshot in a snapshot index on disk to bound the heap, and no one measured its speed. A Calendar pass of context-compiler with no change took 615 s at the median (#7421). Two of its costs were in the SQLite index:

- **The fill.** A store gives what it saved in its own order: the checkpoint stores of `@zukhruf/checkpoint` read a map state in the order of the SHA-256 of each key. `fill` wrote each entry into a `WITHOUT ROWID` B-tree in that order, so most keys went to a page of the B-tree that the SQLite cache no longer held. For 2,176,151 keys, the inserts took 10.3 to 10.5 s, and the same inserts in key order 1.6 s (#7421). A cache of 256 MB gave 9.5 s: the order is the cost.
- **The diff.** `diff` called `put` for each record of the scan, and the index wrote each put into `saved` at the next state, so a pass with no change wrote the whole snapshot again. ADR 0012 accepted that each key of a scan is written at each pass.

## Decision

1. **A fill stages what the store saved, then sorts it into its tables.** `fill` writes each entry, in the order the store gives it, into a `TEMP` table with no key (`filled`, `filled_listed`; the grouped index also `filled_groups` and `filled_entries`), so each insert goes at the end of the table. Then one `INSERT … SELECT … ORDER BY key` writes them into `saved`: SQLite's sorter puts them in key order, in its own memory and in temporary files, not in the heap. The listed keys go in with `INSERT OR IGNORE`, so a key listed twice is listed once. The staging tables are empty when the fill ends. All of it is in the one transaction of the fill, so a fill that fails leaves the index as it was.
2. **A key twice is still an error that names it.** The sorted insert fails on the primary key (`SQLITE_CONSTRAINT_PRIMARYKEY`, errcode 1555), and only then a query finds the key that the fill gave twice, or that an earlier fill gave. The grouped index names the group when a group came twice, the group that gave a record key the second time, or the key when an unknown key gave it the second time.
3. **The grouped index builds the index of the records of a group after the entries.** `saved_entries` has a plain index `entries_of_group (group_key, key)` in place of the `UNIQUE (group_key, key)` constraint: the primary key on `key` keeps each pair unique. The fill drops it before the sorted insert and makes it after, so the sorter builds it, where the entries in key order would reach it in a random order.
4. **A diff puts a key only when its entry changed.** `diff` puts a record's entry when the snapshot has no entry of the key, or when the entry has another fingerprint or another expiry (`sameEntry`). A key that the diff does not put keeps its entry, as the `SnapshotIndex` interface says of every key the diff does not drop. The vanished keys come from the keys that the diff listed with `see`, not from its puts, so the vanished keys and their order do not change. The snapshot changes of a state were already only the changed entries.
5. **`diffGroups` does not change.** The grouped index already drops from its edits each group whose fingerprint and records equal the saved ones before it writes `saved_entries` (`#apply`), so an unchanged group writes no saved row.

## Considered Options

- **The inserts in the store's order, with a larger cache.** 9.5 s against 9.9 s with a cache of 256 MB for 2.18 million keys (#7421).
- **The sorter with more memory or threads.** `PRAGMA cache_size = -65536` made the sort slower (2.77 s against 2.12 s), and `PRAGMA threads = 4` saved 0.4 s with worker threads. The defaults stay.
- **An in-memory sort of the entries.** It holds every key in the heap, which ADR 0012 exists to prevent.
- **The `UNIQUE (group_key, key)` constraint during the sorted insert.** With record keys spread over the key space, as message ids are, it took 1.4 s to stage and 7.9 s to save 2,176,151 records, against 1.4 s and 3.4 s with the index built after. With keys that follow their group, the two shapes cost the same (2.8 s to save).
- **A skip in the index.** `put` of the index would look the key up again, which the diff did already with `saved`.

## Consequences

- A fill of 2,176,151 keys from a store's order takes 4.3 to 4.4 s in SQLite (2.0 s to stage, 2.3 s to sort), against 10.3 to 10.5 s. A fill of keys that come in key order takes longer than before, about 1.4 s against 1.0 s for a million keys, as it sorts them again; no store of the package gives that order.
- A diff with no change over 2,176,151 keys took 10.6 to 11.1 s, against 15.4 to 25.1 s. What is left is the work of each record: its key, its fingerprint, `see`, which writes the key into `seen` in the order of the scan, and `saved`.
- The heap bound of ADR 0012 stays: the heap holds one entry or one group of a fill. The process holds about 20 to 30 MB more for the sorter, outside the heap, and the temporary file holds the staging rows until the fill ends.
- The pass still downloads the whole saved snapshot from the store at each pass. elt #7741 can remove that.

## Confirmation

- Measures of 2026-12-17 on devbox, Node 26.14.0, `node:sqlite`, against the version 0.8.605 that elt installs, in turns, with the load average of the machine between 6 and 84:
  - The SQLite part of a fill of 2,176,151 keys in a random order: 10.46 and 10.27 s old, 4.29 and 4.40 s new. Through the API, with the probe's own generator of about 4 s: 11.4, 13.9 and 11.3 s old, 8.2, 8.3 and 7.2 s new.
  - A diff with no change over the same keys, `stateEvery: 100_000`: 15.4, 25.1 and 19.9 s old, 10.6, 11.1 and 10.9 s new.
  - A grouped fill of 2,176,151 records in 108,808 groups, record keys spread, through the API with a generator of about 6 s: 19.9 and 18.7 s old, 11.8 and 11.9 s new.
- Tests in `src/snapshot-differential.test.ts`: "a rescan puts only the keys whose fingerprint or expiry changed, and a key it does not put keeps its entry", for each index, counts the puts through a `SnapshotIndex` that wraps it. "SqliteSnapshotIndex: a fill of a million keys in a random order takes less than twice the CPU time of a fill of the same keys in key order", and the same of `SqliteGroupedSnapshotIndex`, fill in a process of their own, whose CPU time leaves out the tests beside them: 1094 ms against 3765 ms on the old flat fill, 3237 ms against 11,727 ms on the old grouped fill, about 1.2 to 1.3 times on the new ones. The tests of ADR 0012, the heap of 48 MB and the temporary file with no name, pass.
- Mutation proof (write-test `mutate.mjs`, mutants in memory, 2026-12-17), each caught: a diff that puts every record; the flat fill in the store's order; the grouped fill in the store's order. Two earlier forms of the fill test let the old flat fill pass: wall time on a machine at a load of 80, and CPU time of a process whose other tests ran beside it.
