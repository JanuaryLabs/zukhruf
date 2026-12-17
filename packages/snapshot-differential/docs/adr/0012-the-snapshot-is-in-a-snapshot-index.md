# The snapshot is in a snapshot index

Superseded in part on 2026-12-17 (#9085) for decisions 3, 6 and 7, and for the consequence that each key of a scan is written at each pass. A diff puts only a key whose fingerprint or expiry changed; a fill stages what the store saved in tables with no key and sorts it into key order; and the index of the records of a group is a plain index that a fill builds after the entries ([ADR 0014](./0014-a-fill-sorts-what-the-store-saved-into-key-order-and-a-diff-puts-only-a-changed-entry.md)).

Status: Accepted 2026-12-10 (backlog #7611).

Decision-makers: Ezz, on the Strategy pattern and its shape ("ain't this invites strategy pattern?", "I hate static method"); the zukhruf session that built step 1 of #7611, on the signatures, from the evidence below.

Until this decision, `diff` and `diffGroups` read the whole snapshot into `Map`s at each call, and kept every key of the scan in more of them. `diffGroups` built `saved` and `holders` (one entry for each saved key), `seen` (one entry for each key of the scan) and `current` (one entry for each group). The state change gave the whole new snapshot: `sorted(current)` for `diff`, and the snapshot with its changes for `diffGroups`. The heap held the snapshot about three times.

Mail's first full pass in context-compiler failed on 2026-12-10 (#7611, attempt 1108, 42 streams, about 93,000 messages that earlier partial passes had committed). It ran 53 minutes. The heap grew about 20 MB each minute, from 340 MB to 1.13 GB, while the heap profile named `diffGroups` (`snapshot-differential.js` line 85) and `sorted`. Then the heap went to the 4.08 GB limit in less than 30 seconds, and V8 stopped the process ("Ineffective mark-compacts near heap limit"). Mail's attempts 978 and 991 of 2026-12-08 ended the same way. A snapshot differential for an upstream larger than memory is the domain of this package: Labio and Garcia-Molina, the source of the package, give disk-based algorithms for snapshots that do not fit in memory (VLDB 1996).

## Decision

The snapshot that a diff compares a scan with is in a snapshot index, a Strategy (Gamma et al., _Design Patterns_). `SnapshotDifferential` is the context: it keeps every rule of the diff, and asks the index about one key or one group at a time.

1. **Two interfaces, one for each shape.** `SnapshotIndex` serves `diff`, and `GroupedSnapshotIndex` serves `diffGroups`. Each is `AsyncDisposable`. Neither has an optional member: a plain snapshot has no groups, and a grouped one has no plain keys.
2. **The index answers one key or one group at a time.** `saved(key)` gives the saved entry of a key. `group(key)` gives a saved group with its records when the scan reaches it. `see(key)` marks a key listed, and gives `false` when the diff listed it before, which is the error "returned twice". `unseen()` and `vanished()` give the keys that the policy judges. `unread()` and `movedFrom()` give the groups that the rules of failed groups, kept groups and moved records need.
3. **The diff writes its edits into the index as it goes.** `put`, `drop` and `wait` tell the index the new snapshot. A group that the diff does not put or drop stays as it was, so a part of a scan in parts writes about what it read.
4. **A diff ends with `finish`, which makes the edits the snapshot.** `finish` gives the snapshot changes, and the index holds the new snapshot for its next diff. `begin` drops the edits of a diff that did not finish. Thus a diff that fails, or that its caller stops before the state, changes nothing in the index. An alert that throws keeps the snapshot of its last check, as `alert.ts` of startup-credits needs.
5. **The state change gives what changed, never the whole snapshot.** `diff` gives `SnapshotChanges` (`snapshot` and `listed`), and `diffGroups` gives `GroupedSnapshotChanges` (`groups`, `unknown` and `listed`). Each collection has `put` and `remove` as iterables. A SQLite index reads them from its tables as the caller iterates them, until the next diff of the index begins.
6. **Two strategies of each shape.** `MemorySnapshotIndex` and `MemoryGroupedSnapshotIndex` keep the `Map`s of before, for a small snapshot and for tests. Their constructor takes what a store saved. `SqliteSnapshotIndex` and `SqliteGroupedSnapshotIndex`, in the subpath `@zukhruf/snapshot-differential/sqlite`, keep the snapshot in SQLite. `new SqliteSnapshotIndex()` is the value, and `await index.fill(saved)` is the act: it takes iterables or async iterables, such as the rows of a cursor, one entry at a time, in one transaction. There is no static factory.
7. **The SQLite tables are `TEMP` tables in an anonymous temporary file.** The index opens SQLite in memory with `@zukhruf/sqlite-open`, sets `PRAGMA temp_store = FILE`, and makes `TEMP` tables. SQLite writes them to a file in `SQLITE_TMPDIR` and removes the name of that file when it makes it, so the file goes when the index closes, and also when the process dies. A key is a `TEXT` primary key of a `WITHOUT ROWID` table, and a `UNIQUE (group_key, key)` constraint is the index of the records of a group.
8. **The Map-taking forms are gone.** `diff(records, state)`, `diffGroups(groups, snapshot)`, `savedGroups`, `noGroups`, `SnapshotState`, `GroupedSnapshot` and `GroupedSnapshotState` are removed, with no alias. `@zukhruf/sqlite-changefeed` moves to `MemorySnapshotIndex` in the same change.

## Considered Options

- **Keep the Maps, and make them smaller.** A smaller entry moves the limit, but the heap still holds the snapshot, and Mail's snapshot grows with the mailbox.
- **A path for the SQLite file, which the index creates and removes.** This was the first design of #7611. The rule `island/no-runtime-ddl` of this workspace rejects `CREATE TABLE` in library code, and a kept table needs a declaration that the host applies (schema-drift ADR 0007). The index keeps nothing: its tables are temporary, which the rule allows, as SQLite's own temporary objects. A file at a path also stays when the process dies, as Mail's process did; the anonymous temporary file does not.
- **The changes in batches of arrays.** An iterable gives the same bound with less code: a SQLite index reads one row at a time, and a memory index gives its arrays.
- **An async interface.** Both strategies are synchronous, as `node:sqlite` is, and an `await` for each key of a scan costs a microtask with no gain. A strategy over a remote store changes the interface when it comes (no backward compatibility).
- **The difference in the destination**, as dlt, the Singer SDK and Airbyte compute it (#7611, the survey of 2026-12-08). It removes the download of the snapshot too, but it needs a capability of `@zukhruf/checkpoint` that does not exist yet (elt #7741). The index is the step that fixes the heap now.
- **A snapshot index, with a memory and a SQLite strategy.** This option was selected.

## Consequences

- Each caller makes an index and gives it to the diff. elt's `core/snapshot.ts` and startup-credits' `alert.ts` move in step 2 of #7611.
- A SQLite index writes and reads each key of a scan once in the local SQLite file at each pass, and fills the whole snapshot from the store first. The pass still downloads the whole snapshot from the store; elt #7741 can remove that later.
- A memory index still holds the snapshot in the heap, and is for small snapshots.
- The order of the vanished keys is the key order of the index: by UTF-16 code unit in a memory index, and by the bytes of UTF-8 in a SQLite index. The two orders differ only for a key with a character above U+FFFF.
- A diff that fails changes nothing in its index. Before, the caller kept the old snapshot itself.
- The changes of a SQLite index are valid until the next diff of that index begins.

## Confirmation

- `src/snapshot-differential.test.ts`: each behavior test of the diff runs with both strategies, through `test.each` of `@zukhruf/parameterized-test` (144 tests). A test of before that read `savedGroups`, `noGroups` or a state object now reads the snapshot changes, a store that saves them, or a new index made from that store.
- A grouped scan of a million keys diffs under `SqliteGroupedSnapshotIndex` in a heap of 48 MB, and runs out of that heap under `MemoryGroupedSnapshotIndex`. A probe diffed it in 24 MB with the SQLite index; the memory index ran out of a heap of 256 MB. A mutant that keeps every key in a `Map` at `fill`, and one that keeps every seen key in a `Set`, each fail that test.
- A plain scan of a million keys, which sees, judges and changes half a million keys each, diffs under `SqliteSnapshotIndex` in a heap of 48 MB, and runs out of that heap under `MemorySnapshotIndex`. A mutant that reads the unseen keys or the changes with `.all()`, and one that keeps every seen key in a `Set`, each fail that test.
- A process killed in the middle of a diff leaves no file in the folder that `TMPDIR` and `SQLITE_TMPDIR` name. A mutant that opens the index at a path in `os.tmpdir()` fails that test.
- A probe of 200,000 rows in a `TEMP` table: `lsof` showed the process holding an `etilqs_` file in `SQLITE_TMPDIR` while a listing of that folder was empty. With 2,000 rows SQLite made no file.
- A probe of 1,000,000 rows in a `TEMP` table: a peak resident size of 94 MB with `temp_store = FILE`, and 318 MB with `temp_store = MEMORY` (Node 26.13.1, whose SQLite has `TEMP_STORE=1`).
- Mutants of the new code, each caught: an index that keeps the edits of an unfinished diff (memory and SQLite, plain and grouped), changes read after the next diff, a fill that does not roll back, a fill after a diff, a vanished query that misses a key that left a group read again, no moved records, an unknown change that ignores the holder, an `unseen` that ignores the listed keys, and an apply that keeps a dropped key.
- Precedents: Labio and Garcia-Molina's disk-based snapshot differential (VLDB 1996); Scrapy 2.20's `DiskDupeFilter`, a set of seen fingerprints in SQLite with `INSERT OR IGNORE` (scrapy/scrapy@d890731b, `scrapy/dupefilters.py` lines 185-240); Heritrix's `BdbUriUniqFilter` in BerkeleyDB (internetarchive/heritrix3@ccce7884, lines 79 and 327).
