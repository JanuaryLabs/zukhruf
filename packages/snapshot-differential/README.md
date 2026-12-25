# @zukhruf/snapshot-differential

An upstream with no change log, such as the SQLite store of a desktop app, can give only a list of its records. To load only what changed, you compare each new list with the last one. This package does that comparison: it is a snapshot differential (Labio and Garcia-Molina, "Efficient Snapshot Differential Algorithms for Data Warehousing", VLDB 1996), also known as change data capture by diff compare. A record that is not in the new list is not always deleted. A cache holds only part of its records, and an upstream with a time to live drops old records. Thus a deletion policy judges each such key. The last list, the snapshot, is in a snapshot index: in memory for a small snapshot, or in SQLite for a snapshot larger than memory.

The words in these documents have one meaning each. See the glossary in [CONTEXT.md](./CONTEXT.md).

## Use it

```sh
npm install @zukhruf/snapshot-differential
```

This program diffs two scans of contacts. The index holds the snapshot of the first scan when the second scan is diffed:

```ts title="use-it.ts"
import {
  ClosedWorld,
  MemorySnapshotIndex,
  SnapshotDifferential,
} from '@zukhruf/snapshot-differential';

type Contact = { id: string; name: string };

const contacts = new SnapshotDifferential<Contact>({
  name: 'contacts',
  primaryKey: ['id'],
  key: (contact) => [contact.id],
  policy: new ClosedWorld(),
});

// The snapshot that each diff compares a scan with. A diff makes it the
// snapshot of its scan.
await using index = new MemorySnapshotIndex();
const scans: Contact[][] = [
  [
    { id: '1', name: 'Ada' },
    { id: '2', name: 'Grace' },
  ],
  [
    { id: '1', name: 'Ada Lovelace' },
    { id: '3', name: 'Edsger' },
  ],
];
for (const scan of scans) {
  for await (const change of contacts.diff(scan, index)) {
    if ('state' in change) continue;
    if (change.type === 'delete') console.log('delete', change.key);
    else console.log(change.type, change.record);
  }
}
```

Output:

```
insert { id: '1', name: 'Ada' }
insert { id: '2', name: 'Grace' }
update { id: '1', name: 'Ada Lovelace' }
insert { id: '3', name: 'Edsger' }
delete { id: '2' }
```

## A diff yields the changes, then the snapshot changes

Make one `SnapshotDifferential` for each scan. Give it the primary key fields, a function that gives the primary key values of a record in the same order, and a deletion policy. Then give `diff` the scan and the snapshot index that holds what the last committed scan saw:

```ts
import {
  ClosedWorld,
  MemorySnapshotIndex,
  SnapshotDifferential,
} from '@zukhruf/snapshot-differential';

type Contact = { id: string; name: string };

const differential = new SnapshotDifferential<Contact>({
  name: 'contacts',
  primaryKey: ['id'],
  key: (contact) => [contact.id],
  policy: new ClosedWorld(),
});
await using index = new MemorySnapshotIndex(await store.saved());
for await (const change of differential.diff(contacts, index)) {
  if (change.type === 'insert') await insert(change.record);
  else if (change.type === 'update') await update(change.record);
  else if (change.type === 'delete') await remove(change.key);
  else await store.save(change.state);
}
```

- Give a new, empty index for the first scan.
- The diff yields an insert for each record whose key the snapshot does not have.
- The diff yields an update for each record whose key the snapshot has with a different fingerprint. The update has `savedFingerprint`, the fingerprint that the snapshot saved for the key.
- The diff yields nothing for a record that did not change.
- The diff yields the snapshot changes last, in a `finish`: for each collection, the saved entries to put under their keys and the keys to remove. Save them only after you applied the changes before them. With `stateEvery`, it also yields them in a `flush` after every `stateEvery` changes (see [A large diff can yield its state in pieces](#a-large-diff-can-yield-its-state-in-pieces)). A flush and a finish are the two kinds of state, and each has `state`. The collections of `diff` are `snapshot`, each key with what the scan saw of it, and `listed`, the listed keys of an open scan in parts.
- Then the index holds the new snapshot, and the next diff compares with it.
- A rescan that changed nothing puts and removes nothing.
- A failed read must throw. An empty scan makes every key a vanished key.

## Choose where the snapshot lives

A snapshot index holds the snapshot that a diff compares a scan with. It is the Strategy of the differential (Gamma et al., _Design Patterns_): the differential keeps every rule of the diff, and asks the index about one key or one group at a time. Each diff writes its edits into the index, and the index makes them the new snapshot when the diff yields a state. Thus a diff that fails, or that the caller stops before a state, changes nothing in the index since the state before it. A diff without `stateEvery` yields one state, its finish, so it changes nothing at all ([ADR 0012](./docs/adr/0012-the-snapshot-is-in-a-snapshot-index.md)).

| Index                        | Holds                                           | Use it for                                       |
| ---------------------------- | ----------------------------------------------- | ------------------------------------------------ |
| `MemorySnapshotIndex`        | the snapshot of `diff` in `Map`s                | a small snapshot, and tests                      |
| `MemoryGroupedSnapshotIndex` | the snapshot of `diffGroups` in `Map`s          | a small snapshot, and tests                      |
| `SqliteSnapshotIndex`        | the snapshot of `diff` in SQLite, on disk       | a snapshot that may not fit in the heap          |
| `SqliteGroupedSnapshotIndex` | the snapshot of `diffGroups` in SQLite, on disk | a snapshot that may not fit in the heap, as Mail |

- A memory index takes what a store saved in its constructor, as `Map`s or other iterables of `[key, value]`. Give no argument for the first scan.
- A SQLite index is in `@zukhruf/snapshot-differential/sqlite`. Make it with `new SqliteSnapshotIndex()`, then give what a store saved to `await index.fill(saved)` before its first diff. `fill` takes iterables or async iterables, such as the rows of a cursor, and holds one entry at a time.
- A SQLite index keeps its tables in an anonymous temporary file of SQLite: a `TEMP` table with `PRAGMA temp_store = FILE`. SQLite removes the name of the file when it makes it, so the file goes when the index is disposed, and also when the process dies. Set `SQLITE_TMPDIR` to choose its folder.
- The heap of a diff holds one key, or one group, at a time with a SQLite index. With a memory index, it holds the whole snapshot.
- Dispose of an index with `await using`.
- The snapshot changes of a SQLite index are read from the index. Read them before the diff yields its next state, and before the next diff of that index begins. Then they throw a `TypeError`.

[Recipe: Diff a scan with each snapshot index](./docs/recipes/diff-a-scan-with-each-snapshot-index.md) runs the same scans with both grouped indexes.

## You can give the fingerprint

By default, a record's fingerprint is the SHA-256 of its canonical form. Give `fingerprint` when you know a better one, for example one hash for each field, so that an update can name the fields that changed:

```ts
const rows = new SnapshotDifferential<Row>({
  name: 'rows',
  primaryKey: ['id'],
  key: (row) => [row.id],
  fingerprint: (row) => hashOfEachField(row),
  policy: new ClosedWorld(),
});

for await (const change of rows.diff(records, index))
  if (change.type === 'update')
    compare(change.savedFingerprint, hashOfEachField(change.record));
```

- The diff compares the fingerprints that your function gives. Two records with the same fingerprint are the same record to the diff.
- `@zukhruf/sqlite-changefeed` gives one 8-byte hash for each column, and names the changed columns of each update.

See [ADR 0008](./docs/adr/0008-the-caller-can-give-the-fingerprint.md).

## A deletion policy judges each vanished key

A vanished key is a key that the snapshot has and the scan does not list. The diff asks the policy about each one, and the policy gives one verdict:

| Verdict   | Meaning                                                                    | The diff                                       |
| --------- | -------------------------------------------------------------------------- | ---------------------------------------------- |
| `deleted` | The upstream deleted the record (the closed-world assumption).             | Yields a delete. The key leaves the snapshot.  |
| `unknown` | The scan cannot tell (the open-world assumption).                          | Yields nothing. The key stays in the snapshot. |
| `expired` | The upstream dropped the record for good, with no deletion, as a TTL does. | Yields nothing. The key leaves the snapshot.   |

The package has three policies:

- `ClosedWorld`: the scan lists every record, so each vanished key was deleted.
- `Retention(horizon)`: the upstream keeps records from the horizon on. A key whose expiry is before the horizon expired. Each other key was deleted. Give the differential the `expiresBy` field, so that the snapshot keeps the expiry of each key.
- `Coverage(covers)`: the upstream holds only part of its records, as a cache does. A vanished key that `covers` accepts was deleted. Each other key is unknown.

To judge keys in a different way, write a subclass of `DeletionPolicy`:

```ts
import {
  DeletionPolicy,
  type VanishedRecord,
  type Verdict,
} from '@zukhruf/snapshot-differential';

// The app keeps a channel's messages only while the channel is open.
class OpenChannels extends DeletionPolicy {
  readonly open: ReadonlySet<string>;

  constructor(open: ReadonlySet<string>) {
    super();
    this.open = open;
  }

  override vanished({ key }: VanishedRecord): Verdict {
    return this.open.has(String(key.channel)) ? 'deleted' : 'unknown';
  }
}
```

In a grouped scan, a vanished key also names the group that held it in the last committed scan, and whether the scan listed that group, also when an earlier part of a scan in parts listed it ([ADR 0009](./docs/adr/0009-a-vanished-key-names-the-group-that-held-it.md)). A source whose groups are complete partitions, such as the pages of a web crawl, deletes a key that vanished from a group it listed again and lets the key of a group it did not list expire:

```ts
class ListedGroups extends DeletionPolicy {
  override vanished({ group }: VanishedRecord): Verdict {
    return group?.listed === true ? 'deleted' : 'expired';
  }
}
```

## An unknown key stays until a scan can tell

The policy judges an unknown key again at each scan:

- When a later scan covers the key and does not list it, the verdict is `deleted`, and the diff yields a delete.
- When a later scan lists the record again with the same fingerprint, the diff yields nothing.
- When a later scan lists the record again with a different fingerprint, the diff yields an update, because the snapshot has the key ([ADR 0005](./docs/adr/0005-a-change-is-an-insert-or-an-update.md)).

For example, a chat app drops a thread from its cache. Then a reply in that thread is deleted. Then the app loads the thread again. The reply is not in the thread, and the scan covers it, so the diff deletes it.

The snapshot keeps each unknown key. Thus the snapshot grows with the records that the upstream holds no more and that no scan can judge.

## A group with the same fingerprint is not read

When a scan comes from inputs that you can fingerprint cheaply, such as files by their size and time, give `diffGroups` one group for each input, and a grouped snapshot index:

```ts
for await (const change of differential.diffGroups(
  files.map((file) => ({
    key: file.path,
    fingerprint: `${file.size}:${file.mtimeMs}`,
    records: () => parse(file.path),
  })),
  index,
)) {
  // …
}
```

- Give a new, empty grouped index for the first scan.
- A group with the same fingerprint as in the snapshot keeps its records. The diff does not call its `records`.
- A group with a `null` fingerprint is always read.
- A kept group, `{ key, kept: true }`, keeps its saved fingerprint and records. Give it when you know that the input did not change but you cannot fingerprint it, such as a page that a crawl did not request. A kept group that the snapshot does not have is an error ([ADR 0004](./docs/adr/0004-a-scan-can-keep-a-group-without-reading-it.md)).
- A failed group, `{ key, failed: true }`, keeps its saved fingerprint and records too. Give it when you could not read the input, such as a page that answered 503. Its keys do not vanish, so a scan that reads the group again deletes only what it no longer gives. A record that another group of the scan gives moved, and leaves the failed group with no change. A failed group that the snapshot does not have keeps nothing and is no error ([ADR 0010](./docs/adr/0010-a-scan-keeps-a-group-that-it-failed-to-read.md)).
- A record that moves to a different group, with the same fingerprint, gets no change. With a different fingerprint, it gets an update.
- The policy judges the vanished keys of the complete scan, also the keys of groups that are not in the scan.

## Save only the entries of a grouped snapshot that changed

A grouped snapshot is three keyed collections: `groups` (each group key and what the group saved), `unknown` (each key that belongs to no group) and `listed` (the groups that the open scan in parts listed). The state change of `diffGroups` gives what changed in each collection since the snapshot that the index held:

```ts
await using index = new SqliteGroupedSnapshotIndex();
await index.fill({
  groups: store.entries('groups'),
  unknown: store.entries('unknown'),
  listed: store.entries('listed'),
});
for await (const change of differential.diffGroups(pages, index)) {
  if (!('state' in change)) continue; // the inserts, updates and deletes come first
  for (const name of ['groups', 'unknown', 'listed'] as const) {
    for (const key of change.state[name].remove) await store.remove(name, key);
    for (const [key, value] of change.state[name].put)
      await store.put(name, key, value);
  }
}
```

- Each collection has a `put` map, the entries to save under their keys, and a `remove` set, the keys to delete.
- A group that the diff did not change is not in `put`: a group with the same fingerprint, a kept group, a failed group, and a group that an open scan has not reached. A group that a record moved out of, also a failed group, is in `put` without that record. The records of each group are sorted by key.
- A part of a scan in parts puts the groups that it read and lists only its own groups. The last part removes every listed group, and every group that the scan did not list and did not fail to read. Thus a part writes about what it read, not the whole snapshot ([ADR 0011](./docs/adr/0011-a-grouped-diff-gives-what-changed-in-each-keyed-collection.md)).
- A listed group is saved as `true`.
- To diff again in the same process, as the next part of a scan in parts, give the same index to the next diff. To diff after a restart, give the saved entries of each collection to a new index. The next diff is the same in both cases. A memory index keeps the snapshot object of each group as you give it, and does not copy it.
- Apply the changes of each state in order, and only after you applied the inserts, updates and deletes before them.
- An index does not change the saved entries that you give it. Do not change the entries of the changes.

## A lookback window keeps only what the next scan reads again

Some scans read a window, and the next scan reads only part of it again, such as the days that an upstream can still restate. Give `diff` a `rereads` function. Only the records that it accepts stay in the snapshot. A record outside the window leaves the snapshot, and the diff never deletes it.

```ts
differential.diff(days, index, {
  rereads: (day) => day.date >= settled,
});
```

## A scan in parts deletes only at its last part

Some upstreams cannot list all their records in one call: an API that pages slowly and stops a client that reads too much. Give `diff` or `diffGroups` the option `continues: true` for each call that lists one part of the scan, and leave it out for the call that lists the last part:

```ts
for await (const page of profile.pages(after)) {
  for await (const change of differential.diff(page.posts, index, {
    continues: page.hasNext,
  })) {
    // …
  }
}
```

- A part yields an insert or an update for each new or changed record that it lists. It does not wait for the last part.
- A part that continues the scan judges no vanished key. Its snapshot keeps every key, and the keys that the open scan listed so far.
- The last part judges each saved key that no part of the scan listed.
- In `diffGroups`, a record that leaves a group that a part reads again waits in `unknown` for the last part's judgment, with the group that held it.
- Two parts can list the same key. One part cannot list a key twice.
- Each part ends with a `finish`, which saves the keys or groups that the part listed. The finish of a part that continues the scan judges no key. The parts can be in different runs. Save the snapshot changes after each part. Give the same index to the next part, or a new index with the saved entries in the next run.
- The next scan starts with no listed keys.

## A large diff can yield its state in pieces

A first load gives an insert for each record, and its state puts every key. A caller that commits the records with the state after them holds the whole load in one commit. Give `diff` or `diffGroups` the option `stateEvery` to bound each commit:

```ts
for await (const change of differential.diff(records, index, {
  stateEvery: 10_000,
})) {
  if (change.type === 'flush') await store.commit(change.state);
  else if (change.type === 'finish') await store.commit(change.state, cursor);
  else await store.write(change);
}
```

- The diff yields a `flush` after every `stateEvery` changes (inserts and updates), and a `finish` at the end. The finish is always the last change, and a diff yields exactly one. A diff that changes nothing yields only the finish.
- A caller that keeps its own state of the upstream with the snapshot, such as `cursor` above, moves it only with the finish. A run that stops after a flush then reads the scan again from the cursor it had.
- Each state has the entries that the diff put since the state before it. Commit them with the records that the diff yielded before that state.
- `diffGroups` yields a state only after a group: after the group that brings the changes since the last state to `stateEvery` or more. No group is in two states.
- It is one scan. A key or a group that comes twice in it is refused, also when a state came between the two.
- The diff judges the vanished keys once, after the scan. Only the finish removes them, drops the groups that the scan did not list, and changes the listed keys or groups.
- A state of `diffGroups` leaves a whole snapshot. It puts each group that a record moved out of, and a key that left a group it read waits in `unknown` with that group until the finish judges it.
- A run that stops after some states needs no other step. The next complete scan, with the same index or a new one with the saved entries, skips the keys that did not change and judges each key that it does not list.
- Use `stateEvery` for a scan that the upstream lists in one call. Use `continues` for an upstream that cannot ([ADR 0013](./docs/adr/0013-a-diff-can-yield-its-state-in-pieces.md)).

## A record and a key can hold bytes

A `Uint8Array` is bytes, and a `Buffer` is a `Uint8Array`. A `BLOB` column of SQLite gives bytes. A record can hold bytes at any depth, and a key value can be bytes:

```ts
type Attachment = { id: Uint8Array; body: Uint8Array };

const attachments = new SnapshotDifferential<Attachment>({
  name: 'attachments',
  primaryKey: ['id'],
  key: (attachment) => [attachment.id],
  policy: new ClosedWorld(),
});
```

- Equal bytes give equal fingerprints, in a `Buffer` or in a `Uint8Array`, and also in a view of a larger buffer.
- Bytes and a string or an array of numbers with the same content give different fingerprints.
- The snapshot keeps a key value of bytes as `{"bytes": "<base64url>"}`. Only bytes and a `bigint` are objects in a key, so no string key has this form.
- A delete gives a key value of bytes back as a `Uint8Array`.
- Other typed arrays, such as `Uint16Array`, are not bytes. A record that holds one fails.

See [ADR 0006](./docs/adr/0006-a-record-and-a-key-can-hold-bytes.md).

## A record and a key can hold a bigint

A number holds an integer exactly only up to 2^53. An `INTEGER` of SQLite holds 64 bits, and `node:sqlite` gives it as a `bigint` with `readBigInts`. A record can hold a `bigint` at any depth, and a key value can be a `bigint`:

```ts
type Visit = { id: bigint; task: bigint };

const visits = new SnapshotDifferential<Visit>({
  name: 'visits',
  primaryKey: ['id'],
  key: (visit) => [visit.id],
  policy: new ClosedWorld(),
});
```

- Equal bigints give equal fingerprints. `5n` and `5` give different fingerprints.
- The snapshot keeps a key value that is a `bigint` as `{"bigint": "<digits>"}`.
- A delete gives a key value that is a `bigint` back as a `bigint`.

See [ADR 0007](./docs/adr/0007-a-record-and-a-key-can-hold-a-bigint.md).

## Errors

Each failure is a `TypeError`. A diff that fails yields no snapshot changes after its last state, and changes nothing in its index since that state. The tests in `src/snapshot-differential.test.ts` check each message but two: the one of a saved key that does not match the primary key (`src/snapshot-differential.ts`, `#keyObject`), and the one of a saved key that this package did not write (`src/snapshot-state.ts`, `keyValuesOf`).

| Error       | When                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TypeError` | One call lists one key twice: `Snapshot <name> returned <key> twice in one scan`. In a scan in parts, this applies to each part.                                                                                                                                                                                                                                                                                           |
| `TypeError` | `diffGroups` gets one group key twice: `Snapshot <name> returned group <key> twice in one scan`.                                                                                                                                                                                                                                                                                                                           |
| `TypeError` | `diffGroups` gets a kept group that the snapshot does not have: `Snapshot <name> kept group <key>, which its snapshot does not have` ([ADR 0004](./docs/adr/0004-a-scan-can-keep-a-group-without-reading-it.md)).                                                                                                                                                                                                          |
| `TypeError` | A record has a value that JSON cannot hold without a change and that is not bytes or a `bigint`, such as `undefined`, a `Date`, a `Map`, an instance of a class or a `Uint16Array`: `Snapshot <name> records must be losslessly JSON serializable, or bytes, to diff snapshots`. An object with a `null` prototype, such as a row from `node:sqlite`, is a plain object and does not fail.                                 |
| `TypeError` | `diffGroups` gets a group fingerprint that is not a string, such as a `Date`: `Snapshot <name> returned group <key> with a fingerprint that is not a string`.                                                                                                                                                                                                                                                              |
| `TypeError` | A group key, a group fingerprint or a record fingerprint is not well-formed Unicode (`String#isWellFormed`), since a SQLite index saves its text in UTF-8: `Snapshot <name> returned group <key as JSON>, whose key is not well-formed Unicode`, `Snapshot <name> returned group <key> with a fingerprint that is not well-formed Unicode`, or `Snapshot <name> gave <key> a fingerprint that is not well-formed Unicode`. |
| `TypeError` | A record has no timestamp in its `expiresBy` field, in the format of `Date#toISOString`: `Snapshot <name> records must carry <field> as a timestamp to expire`.                                                                                                                                                                                                                                                            |
| `TypeError` | A saved entry that an index gets is not one that this package wrote, also a key that a saved snapshot holds twice or that two groups hold, or a holder that names no group of the snapshot: `Saved entry <key> of <collection> is not one that a snapshot differential wrote`.                                                                                                                                             |
| `TypeError` | A SQLite index gets a fill after its first diff: `A SqliteSnapshotIndex fills before its first diff`, or the same of `SqliteGroupedSnapshotIndex`.                                                                                                                                                                                                                                                                         |
| `TypeError` | A caller reads the snapshot changes of a SQLite index after the next diff of that index began: `The changes of a diff are read before the next diff of its index`. Or after the diff yielded its next state: `The changes of a state are read before the next state of its diff`.                                                                                                                                          |
| `TypeError` | `diff` or `diffGroups` gets a `stateEvery` that is not a positive integer: `Snapshot <name> takes stateEvery as a positive integer, not <stateEvery>`.                                                                                                                                                                                                                                                                     |
| `TypeError` | A vanished key of the saved snapshot has fewer values than `primaryKey` has fields, such as a key saved before a field was added to `primaryKey`: `Snapshot key <key> does not match <name>'s primary key`. Or a saved key is not one that this package wrote: `Key <key> is not one that a snapshot differential wrote`.                                                                                                  |
| `TypeError` | `Retention` gets a horizon that is not a timestamp: `Retention horizon <horizon> is not a timestamp`.                                                                                                                                                                                                                                                                                                                      |

## The same concepts in other systems

| This package             | Other systems                                                                                                                                                                                                                                                                           |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Snapshot differential    | Labio and Garcia-Molina, VLDB 1996; change data capture by diff compare in Kimball and Caserta, _The Data Warehouse ETL Toolkit_                                                                                                                                                        |
| `DeletionPolicy`         | The Strategy pattern of Gamma et al., _Design Patterns_, which also names it Policy                                                                                                                                                                                                     |
| `deleted`, `ClosedWorld` | The closed-world assumption of Reiter, "On Closed World Data Bases" (1978)                                                                                                                                                                                                              |
| `unknown`, `Coverage`    | The open-world assumption                                                                                                                                                                                                                                                               |
| `expired`, `Retention`   | Cassandra's TTL; Kafka's `retention.ms`                                                                                                                                                                                                                                                 |
| `rereads`                | The lookback of dbt incremental models; the re-sync window of Fivetran                                                                                                                                                                                                                  |
| `continues`              | The incremental marking of a mark-and-sweep garbage collector: each part marks, and the last part sweeps                                                                                                                                                                                |
| `stateEvery`             | The checkpoint interval of a reader: Airbyte's `state_checkpoint_interval`; the Singer SDK's `STATE_MSG_FREQUENCY`                                                                                                                                                                      |
| Groups and fingerprints  | The up-to-date checks of Make and Bazel                                                                                                                                                                                                                                                 |
| Snapshot changes         | The offsets of Kafka Connect's `OffsetStorageWriter`, which flushes only the partitions written since the last flush; the incremental checkpoint of Flink's `RocksIncrementalSnapshotStrategy`, which uploads only new SST files                                                        |
| `SnapshotIndex`          | The Strategy pattern of Gamma et al., _Design Patterns_                                                                                                                                                                                                                                 |
| `SqliteSnapshotIndex`    | The disk-based algorithms of Labio and Garcia-Molina, VLDB 1996; Scrapy 2.20's `DiskDupeFilter`, a set of seen fingerprints in SQLite (scrapy/scrapy@d890731b, `scrapy/dupefilters.py` lines 185-240); Heritrix's `BdbUriUniqFilter` in BerkeleyDB (internetarchive/heritrix3@ccce7884) |

Airbyte has no equivalent. Outside change data capture, it deletes only when it replaces a complete stream, and its state decides what to read again, never what to delete.

## API

```ts
type KeyValue = string | number | bigint | boolean | Uint8Array;

type VanishedRecord = {
  readonly key: Readonly<Record<string, KeyValue>>;
  readonly expiresBy?: string; // only when the differential has expiresBy
  // only in a grouped scan, for a key a group held: that group, and whether the scan listed it
  readonly group?: { readonly key: string; readonly listed: boolean };
};

type Verdict = 'deleted' | 'unknown' | 'expired';

abstract class DeletionPolicy {
  abstract vanished(record: VanishedRecord): Verdict;
}

class ClosedWorld extends DeletionPolicy {} // each vanished key: 'deleted'

class Retention extends DeletionPolicy {
  constructor(horizon: string); // TypeError: unless a Date#toISOString timestamp
  readonly horizon: string;
}

class Coverage extends DeletionPolicy {
  constructor(covers: (record: VanishedRecord) => boolean); // false: 'unknown'
}

type SnapshotDifferentialOptions<Data> = {
  readonly name: string; // names the snapshot in errors
  readonly primaryKey: readonly string[];
  readonly key: (record: Data) => readonly KeyValue[]; // in primaryKey order
  readonly expiresBy?: string | undefined; // the field of the record's expiry
  readonly policy: DeletionPolicy;
  readonly fingerprint?: (record: Data) => string; // default: SHA-256 of the canonical form
};

type SnapshotGroup<Data> = {
  readonly key: string;
  readonly fingerprint: string | null; // null: always read
  records(): AsyncIterable<Data> | Iterable<Data>;
};

type KeptGroup = {
  readonly key: string;
  readonly kept: true;
};

type FailedGroup = {
  readonly key: string;
  readonly failed: true;
};

type SnapshotChange<Data, State> =
  | { readonly type: 'insert'; readonly record: Data }
  | {
      readonly type: 'update';
      readonly record: Data;
      readonly savedFingerprint: string;
    }
  | {
      readonly type: 'delete';
      readonly key: Readonly<Record<string, KeyValue>>;
    }
  | { readonly type: 'flush'; readonly state: State } // after every stateEvery changes; the diff goes on
  | { readonly type: 'finish'; readonly state: State }; // last: the end of the diff, also of a part

// What a scan saw of one key: its fingerprint, with its expiry when the differential has expiresBy.
type SavedEntry = string | readonly [fingerprint: string, expiresBy: string];

type SavedGroup = {
  readonly fingerprint: string | null;
  readonly snapshot: Readonly<Record<string, SavedEntry>>; // sorted by key
};

type UnknownEntry = {
  readonly saved: SavedEntry;
  readonly holder?: string; // while a scan in parts is open
};

type KeyedChanges<Value> = {
  readonly put: Iterable<readonly [string, Value]>;
  readonly remove: Iterable<string>;
};

type SnapshotChanges = {
  readonly snapshot: KeyedChanges<SavedEntry>;
  readonly listed: KeyedChanges<true>; // while a scan in parts is open
};

type GroupedSnapshotChanges = {
  readonly groups: KeyedChanges<SavedGroup>;
  readonly unknown: KeyedChanges<UnknownEntry>;
  readonly listed: KeyedChanges<true>; // while a scan in parts is open
};

type SavedEntries = Iterable<readonly [string, unknown]>;
type StoredEntries =
  | AsyncIterable<readonly [string, unknown]>
  | Iterable<readonly [string, unknown]>;

type SavedSnapshot<Entries = SavedEntries> = {
  readonly snapshot: Entries;
  readonly listed: Entries;
};

type SavedGroupedSnapshot<Entries = SavedEntries> = {
  readonly groups: Entries;
  readonly unknown: Entries;
  readonly listed: Entries;
};

// The Strategies: the differential calls them; a caller makes, fills and disposes of them.
interface SnapshotIndex extends AsyncDisposable {
  begin(): void;
  saved(key: string): SavedEntry | undefined;
  see(key: string): boolean; // false: this diff listed the key before
  put(key: string, entry: SavedEntry): void;
  drop(key: string): void;
  unseen(): Iterable<UnseenKey>; // in key order
  flush(): SnapshotChanges; // the edits since the last state become the snapshot; the scan goes on (a flush)
  finish(continues: boolean): SnapshotChanges; // the edits since the last state become the snapshot (the finish)
}

interface GroupedSnapshotIndex extends AsyncDisposable {
  begin(): void;
  list(group: string, failed: boolean): boolean; // false: this diff listed the group before
  group(group: string): IndexedGroup | undefined;
  saved(key: string): SavedEntry | undefined;
  see(key: string): boolean;
  put(group: string, saved: SavedGroup): void;
  drop(group: string): void;
  unread(): Iterable<UnreadGroup>;
  movedFrom(): Iterable<MovedFromGroup>;
  vanished(): Iterable<VanishedKey>;
  wait(key: string, entry: UnknownEntry): void; // in no group of the new snapshot
  flush(): GroupedSnapshotChanges;
  finish(continues: boolean): GroupedSnapshotChanges;
}

type UnseenKey = {
  readonly key: string;
  readonly saved: SavedEntry;
  readonly listed: boolean;
};
type IndexedGroup = {
  readonly fingerprint: string | null;
  records(): Iterable<readonly [string, SavedEntry]>;
};
type UnreadGroup = {
  readonly key: string;
  readonly listed: boolean;
  readonly failed: boolean;
};
type MovedFromGroup = {
  readonly key: string;
  readonly fingerprint: string | null;
  readonly rest: readonly (readonly [string, SavedEntry])[];
};
type VanishedKey = {
  readonly key: string;
  readonly saved: SavedEntry;
  readonly holder:
    { readonly key: string; readonly listed: boolean } | undefined;
};

class MemorySnapshotIndex implements SnapshotIndex {
  constructor(saved?: SavedSnapshot); // TypeError: an entry that diff did not write
}

class MemoryGroupedSnapshotIndex implements GroupedSnapshotIndex {
  constructor(saved?: SavedGroupedSnapshot); // TypeError: an entry that diffGroups did not write
}

class SnapshotDifferential<Data extends Record<string, unknown>> {
  constructor(options: SnapshotDifferentialOptions<Data>);
  readonly name: string;
  readonly primaryKey: readonly string[];
  readonly expiresBy: string | undefined;
  readonly policy: DeletionPolicy;
  diff(
    records: AsyncIterable<Data> | Iterable<Data>,
    index: SnapshotIndex,
    options?: {
      readonly rereads?: (record: Data) => boolean;
      readonly continues?: boolean; // default: false
      readonly stateEvery?: number; // a positive integer; default: no flush, only the finish
    },
  ): AsyncGenerator<SnapshotChange<Data, SnapshotChanges>>;
  diffGroups(
    groups:
      | AsyncIterable<SnapshotGroup<Data> | KeptGroup | FailedGroup>
      | Iterable<SnapshotGroup<Data> | KeptGroup | FailedGroup>,
    index: GroupedSnapshotIndex,
    options?: {
      readonly continues?: boolean; // default: false
      readonly stateEvery?: number; // a flush after the group that reaches it
    },
  ): AsyncGenerator<SnapshotChange<Data, GroupedSnapshotChanges>>;
}
```

`@zukhruf/snapshot-differential/sqlite`:

```ts
class SqliteSnapshotIndex implements SnapshotIndex {
  constructor(); // TEMP tables in an anonymous temporary file of SQLite
  fill(saved: SavedSnapshot<StoredEntries>): Promise<void>; // before the first diff
}

class SqliteGroupedSnapshotIndex implements GroupedSnapshotIndex {
  constructor();
  fill(saved: SavedGroupedSnapshot<StoredEntries>): Promise<void>; // before the first diff
}
```

This entry also exports each type of the main entry that its two classes use, such as `SnapshotIndex`, `SavedSnapshot` and `SnapshotChanges`. So a file that imports only this entry can name them.

Save each entry of the snapshot changes as the diff gives it, and give it back unchanged.

## Documentation

**Recipes**

- [Report only the records that changed since the last check](./docs/recipes/report-only-what-changed-since-the-last-check.md)
- [Diff a scan with each snapshot index](./docs/recipes/diff-a-scan-with-each-snapshot-index.md)

**Decisions**

- [ADR 0001: A vanished key is judged by a deletion policy](./docs/adr/0001-a-vanished-key-is-judged-by-a-deletion-policy.md)
- [ADR 0002: A scan can be listed in parts](./docs/adr/0002-a-scan-can-be-listed-in-parts.md)
- [ADR 0003: The differential is a zukhruf package](./docs/adr/0003-the-differential-is-a-zukhruf-package.md)
- [ADR 0004: A scan can keep a group without reading it](./docs/adr/0004-a-scan-can-keep-a-group-without-reading-it.md)
- [ADR 0005: A change is an insert or an update](./docs/adr/0005-a-change-is-an-insert-or-an-update.md)
- [ADR 0006: A record and a key can hold bytes](./docs/adr/0006-a-record-and-a-key-can-hold-bytes.md)
- [ADR 0007: A record and a key can hold a bigint](./docs/adr/0007-a-record-and-a-key-can-hold-a-bigint.md)
- [ADR 0008: The caller can give the fingerprint](./docs/adr/0008-the-caller-can-give-the-fingerprint.md)
- [ADR 0009: A vanished key names the group that held it](./docs/adr/0009-a-vanished-key-names-the-group-that-held-it.md)
- [ADR 0010: A scan keeps a group that it failed to read](./docs/adr/0010-a-scan-keeps-a-group-that-it-failed-to-read.md)
- [ADR 0011: A grouped diff gives what changed in each keyed collection](./docs/adr/0011-a-grouped-diff-gives-what-changed-in-each-keyed-collection.md) (superseded in part by ADR 0012)
- [ADR 0012: The snapshot is in a snapshot index](./docs/adr/0012-the-snapshot-is-in-a-snapshot-index.md) (superseded in part by ADR 0014)
- [ADR 0013: A diff can yield its state in pieces](./docs/adr/0013-a-diff-can-yield-its-state-in-pieces.md)
- [ADR 0014: A fill sorts what the store saved into key order, and a diff puts only a changed entry](./docs/adr/0014-a-fill-sorts-what-the-store-saved-into-key-order-and-a-diff-puts-only-a-changed-entry.md)

**Copied code**

- [Code copied in this package](./docs/copied-code.md)

## Development

Run the commands from the workspace root.

```sh
npx nx run snapshot-differential:test        # builds, then runs the tests in dist/
npx nx run snapshot-differential:typecheck   # formats, lints, then type checks
```

```
src/
  snapshot-differential.ts   SnapshotDifferential: diff, diffGroups, and the judgment of vanished keys
  snapshot-index.ts          SnapshotIndex and GroupedSnapshotIndex, the Strategies that hold the snapshot
  memory-snapshot-index.ts   MemorySnapshotIndex
  memory-grouped-snapshot-index.ts   MemoryGroupedSnapshotIndex
  sqlite.ts                  the exports of @zukhruf/snapshot-differential/sqlite
  snapshot-types.ts          the types that both entries export
  sqlite/                    SqliteSnapshotIndex and SqliteGroupedSnapshotIndex
  snapshot-state.ts          the saved entries, the snapshot changes, and their guards
  deletion-policy.ts         DeletionPolicy, VanishedRecord, Verdict
  closed-world.ts            ClosedWorld
  retention.ts               Retention
  coverage.ts                Coverage
  fingerprint.ts             fingerprints over canonical JSON, with bytes
  timestamp.ts               the timestamp check
  index.ts                   the public exports
  testing/                   inSmallHeap, which the tests use to run a scene in a small heap; not shipped
  snapshot-differential.test.ts   the tests
```
