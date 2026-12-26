# @zukhruf/checkpoint

Keep how far a reader of a stream got, so that it can resume after a stop or a crash. A **checkpoint** belongs to one consumer group, one stream and one partition of that stream. It holds a position, which names the next record to read, and the keyed state of the reader, which a commit saves as changes. A commit saves the position, the state changes and the next checkpoint id together, and it can write the output of the reader in the same transaction. A newer claim of a partition fences the older one, so a reader that a restart replaced cannot commit.

The package replaces the checkpoint stores of elt and the position of `@zukhruf/sqlite-changefeed`, which move here ([ADR 0001](./docs/adr/0001-the-package-keeps-the-progress-of-a-reader-of-a-stream-and-the-checkpoint-stores-of-elt-and-the-position-of-sqlite-changefeed-move-into-it.md)).

The package has one entry point, `@zukhruf/checkpoint`: `CheckpointStore`, `ConsumerGroup`, the trackers and the errors. One `CheckpointStore` keeps checkpoints in a SQLite, Postgres or SQL Server database that the host built once with [`@zukhruf/database`](../database/README.md).

The words in these documents have one meaning each. See the glossary in [CONTEXT.md](./CONTEXT.md).

## Use it

```sh
npm install @zukhruf/checkpoint @zukhruf/database @zukhruf/sqlite-open
```

```ts
import {
  CheckpointStore,
  ConsumerGroup,
  type Format,
} from '@zukhruf/checkpoint';
import { SqliteDatabase } from '@zukhruf/database/sqlite';
import { open } from '@zukhruf/sqlite-open';

type Position = { readonly above: string };

const positionFormat: Format<Position> = {
  version: 1,
  encode: (position) => position,
  decode: (version, json) => {
    if (version !== 1) throw new TypeError(`Unknown version ${version}`);
    return json as Position;
  },
};

const database = new SqliteDatabase(open('copy.sqlite'));
const group = new ConsumerGroup('mail-copy', new CheckpointStore(database));

const context = await group.claim(
  { stream: 'messages', partition: 'inbox' },
  positionFormat,
); // the first claim makes the two tables, then claims
let from = context.checkpoint?.position ?? { above: '0' };
for await (const page of readMessages(from)) {
  await context.commit(page.next, {
    write: (transaction) => {
      insertRows(transaction.connection, page.rows);
      return undefined;
    },
  });
  from = page.next;
}
```

`readMessages` and `insertRows` are the reader's own code. The host builds the database of [`@zukhruf/database`](../database/README.md) once, over its own connection, and gives it to the store: a `SqliteDatabase`, a `PostgresDatabase` or a `SqlServerDatabase`. The rows and the position commit in one transaction of that database, or neither does. On SQLite the write is synchronous, as node:sqlite is: it returns `undefined`, and the whole commit runs before `commit` returns.

`CheckpointStore<E>` is typed by the name of its engine, `'sqlite'`, `'postgres'` or `'sqlserver'` ([ADR 0018](./docs/adr/0018-the-store-is-one-class-checkpointstore-over-a-database-that-the-host-built-and-the-memory-store-and-the-port-go.md)). `new CheckpointStore(database)` infers it, and `ConsumerGroup<E>`, `PartitionContext<P, E>` and the `Write<E>` of a commit or a reset follow from it. A store has no method: a consumer group is the only way to claim, commit, list and reset.

The store reads `entries` and `list` in pages and holds no open statement between two values, so the host can write to its database or drop a table there while it iterates. A page holds 1000 rows on SQLite; on Postgres and SQL Server it holds at most 20,000 rows, one round trip each, and also ends after the row that brings its text to 4 MiB ([ADR 0017](./docs/adr/0017-a-scan-of-the-postgres-and-sql-server-stores-reads-pages-of-at-most-20000-rows-and-4-mib.md)).

## The tables

The store keeps two tables, `zukhruf_checkpoints` and `zukhruf_checkpoint_states`, in the schema of the database on Postgres and SQL Server. Its first operation, such as the first claim, gives their declaration to `database.provision` with rows `'keep'`, and later operations run no query for it ([ADR 0021](./docs/adr/0021-the-store-provisions-its-two-tables-at-its-first-operation-and-keeps-their-rows.md)).

- With `migrate` (the default of the database), schema-drift makes or repairs the tables. With `migrate: false`, the first operation throws `SchemaDriftError` of `@zukhruf/schema-drift` for a missing or stale table, and its `objects` name each one.
- `rows` is `'keep'`, and the host cannot change it: a checkpoint is progress, and a store with no checkpoints reads each stream again from its start.
- The declaration names stay `@zukhruf/checkpoint/sqlite`, `@zukhruf/checkpoint/postgres` and `@zukhruf/checkpoint/sqlserver`, so a database whose tables a host applied with 0.8.70 has the same ledger rows, and its first provision changes nothing.
- The package exports no declaration. A host whose own declaration composed the statements (elt's warehouses) removes them and applies its declaration once with `rows: 'replace'`; the store then makes its tables, and each partition starts with no checkpoint (Ezz, 2026-12-17: the tables are rebuilt, and the data that exists never decides).

## Resume a reader from its checkpoint

`group.claim(partition, format)` takes the partition for this reader and reads its checkpoint ([ADR 0005](./docs/adr/0005-a-claim-gives-the-saved-checkpoint-or-none-and-the-reader-picks-its-start-when-it-has-none.md)).

- `context.checkpoint` is the checkpoint that the claim read: its `position` and its `checkpointId`. It is `undefined` when the partition had no checkpoint. Then the reader picks its own start, for example the first record or the newest one. It does not change after a commit, as Flink gives the restored checkpoint only once; each commit resolves with the new checkpoint.
- The position names the next record to read. Each record before it is done ([ADR 0004](./docs/adr/0004-a-position-is-an-opaque-json-value-with-a-format-version-and-it-names-the-next-record-to-read.md)).
- The package never reads the position. The `format` writes it as JSON with a version, and reads it back.

A partition is a part of a stream that the reader reads in order, such as a mailbox, a table or a shard. A stream that has no parts has one partition, for example `'0'`. An input with a new identity is a new stream or a new partition, so it has a new checkpoint ([ADR 0003](./docs/adr/0003-a-checkpoint-belongs-to-a-consumer-group-a-stream-and-a-partition-and-an-input-with-a-new-identity-has-a-new-checkpoint.md)).

## Keep keyed state beside the position

`context.state(name, format)` gives a map state: one value for each key, kept with the checkpoint ([ADR 0006](./docs/adr/0006-keyed-state-is-a-set-of-named-map-states-and-a-commit-writes-only-what-changed.md)).

```ts
const seen = context.state('seen', fingerprintFormat);

if ((await seen.get(row.key)) !== row.fingerprint) changed.push(row);
seen.set(row.key, row.fingerprint);
```

- `get`, `has` and `entries` read the committed values and the changes of this context. They are async: the store reads a key when it is asked, so the state can be larger than memory.
- `set`, `delete` and `clear` change the state in memory. The next commit saves only these changes.
- Each name is one map state. Two map states of one partition never share a key.

## Commit the output and the checkpoint together

`context.commit(position, options)` saves the position, the changes of each map state and the next checkpoint id, all of them or none of them ([ADR 0007](./docs/adr/0007-a-commit-saves-the-position-the-state-changes-and-the-next-checkpoint-id-together-and-can-write-the-output-in-the-same-transaction.md)). It resolves with the new checkpoint.

- With `write`, the store runs the write in the transaction of the commit, after it checks the epoch. The output and the checkpoint commit together. A fenced reader writes no output.
- With no `write`, the commit is alone. The reader commits its output first, then the checkpoint. A crash between the two reads the last records again: delivery is at least once.
- The type of `write` comes from the engine of the store, `Write<E>`, and it gets the database of the commit's transaction, a `…DatabaseTransaction` that no store takes ([database ADR 0004](../database/docs/adr/0004-a-database-over-a-data-source-reserves-a-connection-and-a-transaction-gives-its-work-a-database-of-its-own-type.md)) ([ADR 0020](./docs/adr/0020-a-commit-runs-in-a-transaction-of-the-database-and-its-write-gets-that-transaction.md)). A SQLite write gets a `SqliteDatabase`, runs its statements on `transaction.connection` and returns `undefined`; an async SQLite write does not compile, and one that gives a promise at run time throws a `TypeError` and rolls back. A Postgres or SQL Server write gets a `PostgresDatabase` or `SqlServerDatabase`, runs on `transaction.queryable` and returns a promise. The write runs the host's own statements on that bound database, so they commit or roll back with the checkpoint.
- Every transaction of a SQLite connection goes through its one `SqliteDatabase`: a root transaction opened while another is open throws the engine's error, and the work of a transaction gets a `SqliteDatabaseTransaction`, which has no `transaction` of its own.

## Stop a reader that a newer claim replaced

Each claim of a partition gets a new epoch. The newest claim owns the partition ([ADR 0008](./docs/adr/0008-a-newer-claim-fences-an-older-one-and-a-commit-of-a-fenced-claim-throws-and-writes-nothing.md)).

```ts
try {
  await context.commit(next);
} catch (error) {
  if (error instanceof CheckpointFencedError) return; // a newer run reads this partition now
  throw error;
}
```

- A commit checks the epoch in its transaction. When a newer claim or a reset took the partition, the commit throws `CheckpointFencedError` and writes nothing, also no output.
- No claim waits for the owner to finish, and no claim expires. A restart claims the partition again, and the reader of the old run stops at its next commit.

## Change the format of a position

The `format` of a position or of a map state has a version. A commit writes the version beside the JSON. A claim gives the stored version to `decode` ([ADR 0004](./docs/adr/0004-a-position-is-an-opaque-json-value-with-a-format-version-and-it-names-the-next-record-to-read.md)).

- To change a format, raise its `version`, and let `decode` read each older version that it can migrate.
- When `decode` throws, the claim or the read throws `IncompatibleCheckpointError`, with the error of `decode` as its cause. Then migrate in `decode`, or reset the partition.

## List and reset the checkpoints of a consumer group

```ts
for await (const checkpoint of group.list({ stream: 'messages' }))
  console.log(checkpoint.partition, checkpoint.checkpointId);

await group.reset({ stream: 'messages', partition: 'inbox' });
```

- `list` gives the checkpoint of each partition, with no position and no state ([ADR 0009](./docs/adr/0009-a-consumer-group-lists-and-resets-its-checkpoints-and-a-reset-fences-the-live-owner.md)).
- `reset` removes the checkpoint and the state of one partition, or of each partition of a stream. It fences the live owner first, so the owner cannot commit an old position after the reset.

To drop the output of the reader too, give the reset a `write` ([ADR 0023](./docs/adr/0023-a-reset-can-write-in-its-own-transaction-as-a-commit-does.md)):

```ts
await group.reset(
  { stream: 'messages' },
  {
    write: (transaction) => {
      transaction.connection.exec('DELETE FROM messages');
      return undefined;
    },
  },
);
```

- The store runs the write in the transaction of the reset, after it fences the owners and removes the checkpoints. The output and the checkpoints go together. When the write throws, nothing changed, and `reset` rejects with that error.
- The write has the type and the rules of the write of a commit, `Write<E>`. It runs also when the stream has no checkpoint.
- On Postgres and SQL Server, a claim of the same stream that comes during a reset waits for its end. It then starts with no checkpoint if the reset removed it. So do not wait for such a claim in the write: neither would end.

## Find the position when records finish out of order

A reader that handles records in parallel can finish them out of order. The checkpoint must not pass a record that is not done. A tracker gives the highest position below which each record is done ([ADR 0010](./docs/adr/0010-a-tracker-gives-the-highest-position-below-which-every-record-is-done.md)).

```ts
const tracker = new CappedTracker<Position>(1000);

const done = await tracker.track(batch.next, batch.records.length);
await handle(batch);
const position = done();
if (position) await context.commit(position);
```

- `track(position, size)` records a batch in the order that the reader read it, and gives the function that marks it done.
- The function marks the batch done and gives the highest position below which each batch is done, or `undefined` while no batch is done from the first one on. A batch that ends while an earlier one is open does not move it, as `Highest` of `Jeffail/checkpoint` does not.
- `CappedTracker` waits in `track` while more than its capacity is open. `UncappedTracker` never waits.

## Keep checkpoints in Postgres or SQL Server

```ts
import { CheckpointStore, ConsumerGroup } from '@zukhruf/checkpoint';
import { PostgresDatabase } from '@zukhruf/database/postgres';
import { PostgresJsQueryable } from '@zukhruf/sql/postgres-js';

const database = new PostgresDatabase(new PostgresJsQueryable(sql), {
  schema: 'copy',
});
const group = new ConsumerGroup('mail-copy', new CheckpointStore(database));
```

`sql` is the host's postgres.js `Sql`. A `PostgresDatabase` takes a `PostgresQueryable` and a `SqlServerDatabase` a `SqlServerQueryable`, the ports of [`@zukhruf/sql`](../sql/README.md): give `new NodePostgresQueryable(pool, globalThis)` over a pg `Pool`, or a `MssqlDataSource`. The second argument of `NodePostgresQueryable` is the clock, `globalThis` in an app. The host makes the schema. An entry of a Postgres index holds about 2700 bytes, and a key of a SQL Server index 900 bytes, so each row is keyed by the SHA-256 of the JSON text of its names ([ADR 0019](./docs/adr/0019-each-engine-is-a-private-driver-of-the-store-and-the-fence-the-epoch-and-the-commit-order-are-written-once.md)). A consumer group, a stream, a partition or a map state key of any length fits. The names are kept as text in columns that no index holds, for `list` and `entries`.

- `entries` and `list` give the keys in the order of their hashes.
- A commit writes the state changes in batches of at most 1000 rows and 4 MiB, in its one transaction, so its memory does not grow with the state ([ADR 0015](./docs/adr/0015-a-commit-writes-the-state-changes-in-batches-of-at-most-1000-rows-and-4-mib-in-its-one-transaction.md)). On SQLite the commit writes one row for each statement.
- A Postgres commit waits for the fence, then sends the position, the cleared map states and a batch of the changes of every map state together, and waits once for each batch ([ADR 0016](./docs/adr/0016-a-postgres-commit-sends-the-statements-that-need-no-reply-together-and-waits-once-for-each-batch.md)). The session of a transaction runs its queries in the order sent: postgres.js does, and node-postgres in pipeline mode (`pipeline: true`). A SQL Server commit waits for each statement, as tedious runs one request at a time.
- `list` and `reset` find a consumer group and a stream by their hashes, so names that differ only in case or a trailing space stay apart.
- No module of the package loads `pg` or `mssql`: a host of SQLite loads neither.

## Errors

| Error                         | When                                                                                                                                                                                                                                                                                                                                                     |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CheckpointFencedError`       | A commit of a context whose epoch is older than the stored epoch: a newer claim or a reset took the partition. The commit wrote nothing. The reader stops. It does not retry.                                                                                                                                                                            |
| `IncompatibleCheckpointError` | `decode` of a format threw for a stored version. The error of `decode` is its `cause`. Migrate the version in `decode`, or reset the partition.                                                                                                                                                                                                          |
| `CorruptCheckpointError`      | A stored checkpoint or value is not a valid record of the store: its JSON does not parse, or a field is missing. Only a reset repairs it.                                                                                                                                                                                                                |
| `SchemaDriftError`            | Of `@zukhruf/schema-drift`. The first operation of a store over a database built with `migrate: false` found a table of the store missing or stale. `objects` names each table. Let a process with `migrate` run, or repair the tables ([ADR 0021](./docs/adr/0021-the-store-provisions-its-two-tables-at-its-first-operation-and-keeps-their-rows.md)). |
| The error of the driver       | The store cannot reach its database. The package does not wrap it ([ADR 0012](./docs/adr/0012-the-package-owns-three-error-classes-one-for-each-next-step.md)). The reader can retry.                                                                                                                                                                    |

## What the package does not do

- **It does not build or close the database.** The host builds one database of `@zukhruf/database` for each connection, decides with `migrate` whether a first operation may change the tables, and closes the connection ([ADR 0018](./docs/adr/0018-the-store-is-one-class-checkpointstore-over-a-database-that-the-host-built-and-the-memory-store-and-the-port-go.md)).
- **It has no store in memory and no port for a store of the host.** A test or a run that keeps no checkpoint builds `new CheckpointStore(new SqliteDatabase(open(':memory:')))`, with `open` of `@zukhruf/sqlite-open`.
- **It does not decide when to commit.** The reader commits after each page, each batch or each interval. A commit cadence belongs to the reader, as auto commit belongs to the Kafka consumer and the commit policy to the Debezium engine ([ADR 0001](./docs/adr/0001-the-package-keeps-the-progress-of-a-reader-of-a-stream-and-the-checkpoint-stores-of-elt-and-the-position-of-sqlite-changefeed-move-into-it.md)).
- **It does not assign partitions to workers.** A claim takes a partition, and a newer claim takes it from an older one. Load balancing over workers is the work of a group coordinator, such as `@zukhruf/election` or `@zukhruf/pool`.
- **It does not know the start of a stream.** "The first record", "the newest record" and "a time" are words of the input. The reader picks its start when `context.checkpoint` is `undefined`.
- **It does not keep old checkpoints.** A commit replaces the checkpoint. A store of older checkpoints for a rollback (savepoints) comes later (Ezz, 2026-11-27).
- **It does not replay the steps of a program.** A journal of step results is durable execution, which is the work of a separate package.

## Who uses it

`@zukhruf/sqlite-changefeed` keeps its position in it since 0.8.211 (#6280), the proactive app of elt keeps the cursor of each automation in it since elt 04f74b93 (#6282), the destinations of elt keep the checkpoint of each copy in it since elt 32d406bf (#6281), and elt keeps the position of each computed dataset in the store of its destination since elt a0683a81 (#7810). Each other consumer moves after the release, with a migration item in its repository ([ADR 0001](./docs/adr/0001-the-package-keeps-the-progress-of-a-reader-of-a-stream-and-the-checkpoint-stores-of-elt-and-the-position-of-sqlite-changefeed-move-into-it.md)).

| Consumer                     | How                                                                                                                                                                                                                                                                                                                                                                                                            | Record       |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ |
| elt                          | Done in elt 32d406bf: `CheckpointStore`, its SQLite, Postgres and SQL Server stores, `Connection.checkpoints`, the binding and the keyed entries of a `STATE` message went away. Each destination keeps the store on its load: the load's connection in SQLite and Postgres, and the load's `SqlServerDataSource` in SQL Server (elt 54c74a9e). A copy claims its partition, and its stage commits in `write`. | #6281, #7826 |
| elt computed datasets        | Done in elt a0683a81: elt core keeps the position of a computed dataset in the store of its destination. A refresh claims the position with a `ConsumerGroup` and commits it after its writes. When the claim fails with `IncompatibleCheckpointError` or `CorruptCheckpointError`, the refresh resets the position and reads its inputs in full.                                                              | #7810        |
| `@zukhruf/sqlite-changefeed` | Done in 0.8.211: `Position`, `PositionFile`, `PositionInMemory` and `SequencedBatch` went away. The host gives a consumer group, the WAL progress is the position, the fingerprints of each table are a map state, and the host commits with `feed.commit({ write })`.                                                                                                                                         | #6280        |
| eca and its proactive host   | Done in elt 04f74b93: the cursor of each automation is the position of a checkpoint in the Postgres store, and a newer run fences the older one.                                                                                                                                                                                                                                                               | #6282        |

## The same concepts in other systems

| Concept                      | Other systems                                                                                                                                                                                                                                                                                                                  |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Checkpoint store             | Event Hubs `CheckpointStore` ([.NET](https://github.com/Azure/azure-sdk-for-net/blob/9841bf0096d377f09c976fea5c201ffe9606b4ff/sdk/eventhub/Azure.Messaging.EventHubs/src/Primitives/CheckpointStore.cs)), Kinesis `Checkpointer`, Orleans `IStreamCheckpointStore`, Kafka Connect `OffsetBackingStore`, Debezium `OffsetStore` |
| Consumer group and partition | Kafka `group.id` and `TopicPartition`, Event Hubs `consumerGroup` and `partitionId`, Kinesis application and shard                                                                                                                                                                                                             |
| Position                     | Kafka committed offset ("the offset of the next message"), Event Hubs `CheckpointPosition`, Kafka Connect source offset, Spark `Offset`                                                                                                                                                                                        |
| Format with a version        | Flink `SimpleVersionedSerializer`, Airbyte `StateMigration`                                                                                                                                                                                                                                                                    |
| Map state                    | Flink `MapState`, Spark `MapState`, Kafka Streams `KeyValueStore`                                                                                                                                                                                                                                                              |
| Commit of changes only       | Flink incremental checkpoints and the changelog, Kafka Streams changelog topics, Spark delta files                                                                                                                                                                                                                             |
| Output in the commit         | Kafka `sendOffsetsToTransaction`, Kafka Streams exactly-once, Kafka Connect exactly-once sources (KIP-618)                                                                                                                                                                                                                     |
| Epoch and fencing            | Kinesis lease counter (`ShutdownException`), Kafka `CommitFailedException` and `ProducerFencedException`, Kafka Streams `TaskMigratedException`, Kafka Connect zombie fencing                                                                                                                                                  |
| Reset                        | Kafka Connect `DELETE /connectors/{name}/offsets` (KIP-875), Airbyte `eraseState`, Singer `reset_stream`                                                                                                                                                                                                                       |
| Tracker                      | Go `Jeffail/checkpoint` `Capped` and `Uncapped`, Kafka Connect `SubmittedRecords`                                                                                                                                                                                                                                              |

No package on npm does this work for any store. Each candidate of the search on 2026-11-27 fails one requirement:

| Package                            | Why it does not fit                                                                   |
| ---------------------------------- | ------------------------------------------------------------------------------------- |
| `@azure/event-hubs` and its stores | Only for Event Hubs. No keyed state. A checkpoint write does not check the owner.     |
| `kafkajs`, `kafka-node`            | Only for Kafka. The broker is the store.                                              |
| `@langchain/langgraph-checkpoint`  | The state of a graph per thread, not the position of a reader of a stream.            |
| `keyv`                             | A key-value store. No position, no commit of a position and state together, no owner. |

## Move from 0.8.70

0.8.70 had four stores and a port; the next release has one `CheckpointStore` over a database that the host built ([ADRs 0018 to 0022](./docs/adr/0018-the-store-is-one-class-checkpointstore-over-a-database-that-the-host-built-and-the-memory-store-and-the-port-go.md)). A migration of `@zukhruf/nx`, `move-checkpoint-stores-to-database`, rewrites each form below that the syntax proves, and logs the rest with its file and line ([ADR 0022](./docs/adr/0022-hosts-move-with-a-migration-of-zukhruf-nx-that-rewrites-each-call-it-can-prove-and-logs-the-rest.md)).

| Form in the host's code                                                                                                      | Rewritten to                                                                                                              | Imports it adds                                                     |
| ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `new SqliteCheckpointStore({ database: E })`                                                                                 | `new CheckpointStore(new SqliteDatabase(E))`                                                                              | `CheckpointStore`; `SqliteDatabase` from `@zukhruf/database/sqlite` |
| `await PostgresCheckpointStore.open({ queryable: Q, schema: S })`                                                            | `new CheckpointStore(new PostgresDatabase(Q, { schema: S }))`; with no `schema`, `{ schema: 'public' }`; the `await` goes | `PostgresDatabase` from `@zukhruf/database/postgres`                |
| `await SqlServerCheckpointStore.open({ queryable: Q, schema: S })`                                                           | `new CheckpointStore(new SqlServerDatabase(Q, { schema: S }))`; with no `schema`, `{ schema: 'dbo' }`; the `await` goes   | `SqlServerDatabase` from `@zukhruf/database/sqlserver`              |
| `new MemoryCheckpointStore()`                                                                                                | `new CheckpointStore(new SqliteDatabase(open(':memory:')))`                                                               | `open` from `@zukhruf/sqlite-open`; `SqliteDatabase`                |
| The statement `XCheckpointStore.declaration….apply(…);` (also with `await`)                                                  | Removed                                                                                                                   | —                                                                   |
| `...XCheckpointStore.declaration(…).statements` or `...SqliteCheckpointStore.declaration.statements` in an array             | Removed, and logged: the host applies its own declaration once with `rows: 'replace'`                                     | —                                                                   |
| A type argument `SqliteWrite`, `PostgresWrite`, `SqlServerWrite` of `ConsumerGroup`, `PartitionContext` or `CheckpointStore` | `'sqlite'`, `'postgres'`, `'sqlserver'`                                                                                   | —                                                                   |
| `SqliteWrite`, `PostgresWrite`, `SqlServerWrite` in any other type position                                                  | `Write<'sqlite'>`, `Write<'postgres'>`, `Write<'sqlserver'>`                                                              | `Write`                                                             |
| The type `SqliteCheckpointStore`, `PostgresCheckpointStore`, `SqlServerCheckpointStore`                                      | `CheckpointStore<'sqlite'>`, `CheckpointStore<'postgres'>`, `CheckpointStore<'sqlserver'>`                                | —                                                                   |
| `ConsumerGroup<never>`, `PartitionContext<P, never>`, `CheckpointStore<never>` as a type                                     | `ConsumerGroup<'sqlite'>` and so on                                                                                       | —                                                                   |
| An import from `@zukhruf/checkpoint/sqlite`, `/postgres` or `/sqlserver`                                                     | Its names move to `@zukhruf/checkpoint`; the import goes when it is empty                                                 | —                                                                   |

Each name in the last column is imported under the name the file already gives that export; when the file binds the plain name to something else (another module's `SqlServerDatabase`, its own `Write`), it is imported under a scope-prefixed alias, such as `ZukhrufSqlServerDatabase` or `zukhrufOpen`, and the alias is logged.

It logs, and does not change:

- the body of a `write`, and each function typed with a removed write type: its argument is now a database (`.connection` on SQLite, `.queryable` on Postgres and SQL Server), and a SQLite write returns `undefined`;
- `CheckpointStore<unknown>`, `ConsumerGroup<unknown>` and a type argument that is a type parameter of the host (`CheckpointStore<W>`): a store is invariant in its engine, so a function that takes the store of any engine takes a type parameter `E extends Engine`;
- a class that `implements CheckpointStore`: the port is gone, and a spy reads the effect in the database (`SELECT total_changes()`, the rows of `zukhruf_checkpoint_states`, a trigger `RAISE(ABORT, …)` for a refusal, made after the store's first operation on its database, since that operation's provision drops each trigger on the store's tables that the declaration does not name; a host that builds a new database for each unit of work makes the trigger inside the unit);
- an `open` with a `signal`: the signal goes to the first operation;
- an `open` that is not awaited, an `open` or `new SqliteCheckpointStore` with options it cannot read, a declaration used other than in an apply, a check or a spread, an engine argument that names no engine, and an import of a removed subpath that is a re-export, a dynamic import or a namespace import;
- a file that wraps the same expression in `new SqliteDatabase(…)` more than once: one connection takes one `SqliteDatabase`.

It adds `@zukhruf/database`, at the range of `@zukhruf/checkpoint`, to the nearest `package.json` that declares `@zukhruf/checkpoint`, in the same section (`dependencies` or `devDependencies`), logs a file whose project has no such manifest, and runs `formatFiles` once.

## API

```ts
// @zukhruf/checkpoint, the only entry point
import type { PostgresDatabase } from '@zukhruf/database/postgres';
import type { SqliteDatabase } from '@zukhruf/database/sqlite';
import type { SqlServerDatabase } from '@zukhruf/database/sqlserver';
import type { FencingToken } from '@zukhruf/fencing';

export type Json =
  | null
  | boolean
  | number
  | string
  | readonly Json[]
  | { readonly [key: string]: Json };

/** How a value is written as JSON and read back, with a version. */
export type Format<T> = {
  readonly version: number;
  encode(value: T): Json;
  /** Reads a value that `version` wrote. Throws when it cannot. */
  decode(version: number, json: Json): T;
};

export type StreamPartition = {
  readonly stream: string;
  readonly partition: string;
};
export type CheckpointKey = StreamPartition & {
  readonly consumerGroup: string;
};
export type Checkpoint<P> = {
  readonly position: P;
  /** 1 at the first commit of the partition, one more at each commit. */
  readonly checkpointId: number;
};
export type StoredValue = { readonly version: number; readonly json: Json };
export type StoredCheckpoint = StoredValue & { readonly checkpointId: number };
export type StateChanges = {
  readonly cleared: ReadonlySet<string>;
  readonly deleted: ReadonlyMap<string, ReadonlySet<string>>;
  readonly set: ReadonlyMap<string, ReadonlyMap<string, StoredValue>>;
};
export type CheckpointSummary = {
  readonly stream: string;
  readonly partition: string;
  readonly checkpointId: number;
  readonly epoch: FencingToken;
};

/** The database of each engine, by the name in its `engine`. */
export type Engines = {
  readonly sqlite: SqliteDatabase;
  readonly postgres: PostgresDatabase;
  readonly sqlserver: SqlServerDatabase;
};
export type Engine = keyof Engines;

/** Runs in the transaction of a commit, after the check of the epoch (ADR 0020), or of a reset, after it raises the epochs (ADR 0023). */
export type Write<E extends Engine> = (
  transaction: Engines[E],
) => E extends 'sqlite' ? undefined : Promise<void>;

/** Where checkpoints are kept: the two tables of the package in the host's database. */
export class CheckpointStore<in out E extends Engine> {
  /** Runs no query. The first operation of a consumer group provisions the tables. */
  constructor(database: Engines[E] & { readonly engine: E });
}

export class ConsumerGroup<E extends Engine> {
  constructor(name: string, store: CheckpointStore<E>);
  readonly name: string;
  /** Takes the partition with a new epoch, which fences each older claim, and reads its checkpoint. */
  claim<P>(
    partition: StreamPartition,
    format: Format<P>,
    options?: { readonly signal?: AbortSignal },
  ): Promise<PartitionContext<P, E>>;
  /** The partitions of this group that have a checkpoint. */
  list(options?: {
    readonly signal?: AbortSignal;
    readonly stream?: string;
  }): AsyncIterable<CheckpointSummary>;
  /** Removes the checkpoint and the map states of one partition, or of each partition of a stream, and fences their owners. Runs `write` in the same transaction. */
  reset(
    target: { readonly stream: string; readonly partition?: string },
    options?: { readonly signal?: AbortSignal; readonly write?: Write<E> },
  ): Promise<void>;
}

export class PartitionContext<P, E extends Engine> {
  readonly consumerGroup: string;
  readonly stream: string;
  readonly partition: string;
  readonly epoch: FencingToken;
  /** The checkpoint that the claim read, or undefined when the partition had none. */
  readonly checkpoint: Checkpoint<P> | undefined;
  state<V>(name: string, format: Format<V>): MapState<V>;
  /** Saves the position, the changes of each map state and the next checkpoint id, all or none. */
  commit(
    position: P,
    options?: { readonly signal?: AbortSignal; readonly write?: Write<E> },
  ): Promise<Checkpoint<P>>;
}

export interface MapState<V> {
  get(
    key: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<V | undefined>;
  has(
    key: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<boolean>;
  entries(options?: {
    readonly signal?: AbortSignal;
  }): AsyncIterable<[key: string, value: V]>;
  set(key: string, value: V): void;
  delete(key: string): void;
  clear(): void;
}

export class UncappedTracker<P> {
  track(position: P, size: number): () => P | undefined;
  highest(): P | undefined;
  get pending(): number;
}
export class CappedTracker<P> {
  constructor(capacity: number);
  track(
    position: P,
    size: number,
    options?: { readonly signal?: AbortSignal },
  ): Promise<() => P | undefined>;
  highest(): P | undefined;
  get pending(): number;
}

export class CheckpointFencedError extends Error {
  readonly key: CheckpointKey;
  readonly epoch: FencingToken;
}
export class IncompatibleCheckpointError extends Error {
  readonly key: CheckpointKey;
  readonly version: number;
}
export class CorruptCheckpointError extends Error {
  readonly key: CheckpointKey;
}
```

## Documentation

**Decisions**

- [ADR 0001](./docs/adr/0001-the-package-keeps-the-progress-of-a-reader-of-a-stream-and-the-checkpoint-stores-of-elt-and-the-position-of-sqlite-changefeed-move-into-it.md): the package keeps the progress of a reader of a stream, and the checkpoint stores of elt and the position of sqlite-changefeed move into it.
- [ADR 0002](./docs/adr/0002-the-package-is-zukhruf-checkpoint-and-the-sqlite-sense-of-the-word-is-a-wal-checkpoint.md): the package is `@zukhruf/checkpoint`, and the SQLite sense of the word is a WAL checkpoint.
- [ADR 0003](./docs/adr/0003-a-checkpoint-belongs-to-a-consumer-group-a-stream-and-a-partition-and-an-input-with-a-new-identity-has-a-new-checkpoint.md): a checkpoint belongs to a consumer group, a stream and a partition, and an input with a new identity has a new checkpoint.
- [ADR 0004](./docs/adr/0004-a-position-is-an-opaque-json-value-with-a-format-version-and-it-names-the-next-record-to-read.md): a position is an opaque JSON value with a format version, and it names the next record to read.
- [ADR 0005](./docs/adr/0005-a-claim-gives-the-saved-checkpoint-or-none-and-the-reader-picks-its-start-when-it-has-none.md): a claim gives the saved checkpoint or none, and the reader picks its start when it has none.
- [ADR 0006](./docs/adr/0006-keyed-state-is-a-set-of-named-map-states-and-a-commit-writes-only-what-changed.md): keyed state is a set of named map states, and a commit writes only what changed.
- [ADR 0007](./docs/adr/0007-a-commit-saves-the-position-the-state-changes-and-the-next-checkpoint-id-together-and-can-write-the-output-in-the-same-transaction.md): a commit saves the position, the state changes and the next checkpoint id together, and can write the output in the same transaction.
- [ADR 0008](./docs/adr/0008-a-newer-claim-fences-an-older-one-and-a-commit-of-a-fenced-claim-throws-and-writes-nothing.md): a newer claim fences an older one, and a commit of a fenced claim throws and writes nothing.
- [ADR 0009](./docs/adr/0009-a-consumer-group-lists-and-resets-its-checkpoints-and-a-reset-fences-the-live-owner.md): a consumer group lists and resets its checkpoints, and a reset fences the live owner.
- [ADR 0010](./docs/adr/0010-a-tracker-gives-the-highest-position-below-which-every-record-is-done.md): a tracker gives the highest position below which every record is done.
- [ADR 0011](./docs/adr/0011-the-package-has-a-memory-store-and-stores-for-sqlite-postgres-and-sql-server-and-a-host-can-write-its-own.md): the package has a memory store and stores for SQLite, Postgres and SQL Server, and a host can write its own (superseded by ADRs 0018 and 0019).
- [ADR 0012](./docs/adr/0012-the-package-owns-three-error-classes-one-for-each-next-step.md): the package owns three error classes, one for each next step (superseded in part by ADR 0014).
- [ADR 0013](./docs/adr/0013-the-package-is-in-the-base-layer.md): the package is in the base layer.
- [ADR 0014](./docs/adr/0014-a-store-checks-its-tables-when-it-opens-and-the-host-applies-the-declaration-that-the-store-exports.md): a store checks its tables when it opens, and the host applies the declaration that the store exports (superseded for the stores by [root ADR 0016](../../docs/adr/0016-a-store-is-one-class-for-each-concept-over-a-database-that-the-host-builds-once.md) and for this package by ADR 0021, on 2026-12-17).
- [ADR 0015](./docs/adr/0015-a-commit-writes-the-state-changes-in-batches-of-at-most-1000-rows-and-4-mib-in-its-one-transaction.md): a commit writes the state changes in batches of at most 1000 rows and 4 MiB, in its one transaction (amended in part by ADR 0016, superseded in part by ADR 0017).
- [ADR 0016](./docs/adr/0016-a-postgres-commit-sends-the-statements-that-need-no-reply-together-and-waits-once-for-each-batch.md): a Postgres commit sends the statements that need no reply together, and waits once for each batch.
- [ADR 0017](./docs/adr/0017-a-scan-of-the-postgres-and-sql-server-stores-reads-pages-of-at-most-20000-rows-and-4-mib.md): a scan of the Postgres and SQL Server stores reads pages of at most 20,000 rows and 4 MiB.
- [ADR 0018](./docs/adr/0018-the-store-is-one-class-checkpointstore-over-a-database-that-the-host-built-and-the-memory-store-and-the-port-go.md): the store is one class, `CheckpointStore`, over a database that the host built, and the memory store and the port go.
- [ADR 0019](./docs/adr/0019-each-engine-is-a-private-driver-of-the-store-and-the-fence-the-epoch-and-the-commit-order-are-written-once.md): each engine is a private driver of the store, and the fence, the epoch and the commit order are written once.
- [ADR 0020](./docs/adr/0020-a-commit-runs-in-a-transaction-of-the-database-and-its-write-gets-that-transaction.md): a commit runs in a transaction of the database, and its write gets that transaction.
- [ADR 0021](./docs/adr/0021-the-store-provisions-its-two-tables-at-its-first-operation-and-keeps-their-rows.md): the store provisions its two tables at its first operation, and keeps their rows.
- [ADR 0022](./docs/adr/0022-hosts-move-with-a-migration-of-zukhruf-nx-that-rewrites-each-call-it-can-prove-and-logs-the-rest.md): hosts move with a migration of `@zukhruf/nx` that rewrites each call it can prove, and logs the rest.
- [ADR 0023](./docs/adr/0023-a-reset-can-write-in-its-own-transaction-as-a-commit-does.md): a reset can write in its own transaction, as a commit does.
