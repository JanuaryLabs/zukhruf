# The package has a memory store and stores for SQLite, Postgres and SQL Server, and a host can write its own

Superseded on 2026-12-17 (#9064) by [ADR 0018](./0018-the-store-is-one-class-checkpointstore-over-a-database-that-the-host-built-and-the-memory-store-and-the-port-go.md) and [ADR 0019](./0019-each-engine-is-a-private-driver-of-the-store-and-the-fence-the-epoch-and-the-commit-order-are-written-once.md): one class, `CheckpointStore`, over a database of `@zukhruf/database` replaces the four stores; the memory store, the port and the subpaths `./sqlite`, `./postgres` and `./sqlserver` are gone, and a host cannot write a store of its own. The facts of each engine live on in its private driver.

Superseded in part on 2026-12-17 by [sql ADR 0017](../../../sql/docs/adr/0017-a-transaction-gives-the-value-of-its-work-once-it-commits.md) for "the session's `transaction(work)` gives nothing back": the `transaction` of `PostgresQueryable` and `SqlServerQueryable` now gives the value of the work once it commits. The `write` of a commit still gives `Promise<void>`.

Superseded in part on 2026-12-17 (#9085) for the page of the Postgres and SQL Server `scan`. It reads at most 20,000 rows, and ends a page after the row that brings its key and value text to 4 MiB, a bound that the server counts ([ADR 0017](./0017-a-scan-of-the-postgres-and-sql-server-stores-reads-pages-of-at-most-20000-rows-and-4-mib.md)). The SQLite store keeps its keyset of 1000 rows.

Superseded in part on 2026-12-10 (#6882) for the session ports. The Postgres and SQL Server stores take `PostgresQueryable` and `SqlServerQueryable` of `@zukhruf/sql` as their `queryable` option, in place of their own `PostgresSession` and `SqlServerSession` and the `session` option; the write of a commit gets the transaction as that port. Parameters are typed: a value that the port refuses, such as an array, goes as JSON text ([sql ADR 0002](../../../sql/docs/adr/0002-a-store-takes-a-queryable-port-of-query-and-transaction-and-a-store-that-only-reads-picks-query.md)).

Superseded in part on 2026-12-01 (#2625) for "Async open() creates them" and the lock of the open. Each SQL store exports the declaration of its tables (`SqliteCheckpointStore.declaration`, `PostgresCheckpointStore.declaration(schema)`, `SqlServerCheckpointStore.declaration(schema)`), the host applies it, and the constructor or `open` only checks it and throws `SchemaDriftError` of `@zukhruf/schema-drift`. The host no longer drops tables of an older shape by hand: `check` names them as stale, and `apply` repairs them ([ADR 0014](./0014-a-store-checks-its-tables-when-it-opens-and-the-host-applies-the-declaration-that-the-store-exports.md)).

Amended on 2026-11-29 (#6514): the SQLite store pages `scan` and `list` as the Postgres and SQL Server stores page `scan`: a keyset of 1000 rows (`key > ?` and `(stream, partition) > (?, ?)`) read with `all()`. It read each with `iterate()` and yielded from the open statement, so the cursor stayed open on the host's `DatabaseSync` while the caller awaited, and a `DROP TABLE` on that database failed with "database table is locked" (errcode 6; found by elt #6281, whose web copy drops its stage table while a stream scans its map state). The test "the host drops a table while the entries of a map state is paused, and the read then gives every row", and its case for the list of a consumer group, prove it.

Amended on 2026-11-29 (#6505): the Postgres store keys its rows by SHA-256 too, as the SQL Server store does. An entry of a Postgres index holds about 2700 bytes, so a stream name or a map state key of 5000 characters failed with "index row requires 15032 bytes, maximum size is 8191". The checkpoints table is keyed by `id`, the hash of the JSON of `[consumer group, stream, partition]`, and keeps `group_id` and `stream_id`, the hashes of `[consumer group]` and `[consumer group, stream]`, for `list` and `reset`. The states table is keyed by `(id, state_id, key_id)`, the hashes of the JSON text of the state name and of the key. The names stay as text in columns that no index holds, and `scan` pages in the order of `key_id`. The store does not read or migrate a table of the old shape: its first query on one fails, and the host drops the tables (Ezz: "no backward compatibility"). The contract case "a map state key and a stream name of 5000 characters each round-trip through commit, get, entries, list and reset" proves it on each store.

Accepted on 2026-11-28 with three changes. The Postgres and SQL Server stores start with `await Store.open({ session, schema })`, which creates the tables when they are missing, under an advisory or application lock (Ezz's ruling of 2026-11-27: "Async open() creates them"). The session's `transaction(work)` gives nothing back (`island/no-generic-port`). Map state keys are JSON text in every SQL store, because Postgres text refuses a NUL byte and UTF-8 turns a lone surrogate into U+FFFD, so two keys could share one row; the SQL Server store keys each row by the SHA-256 of the JSON names, because an index key holds at most 900 bytes, and filters by those hashes, because its default collation ignores case and trailing spaces.

Status: Accepted 2026-11-28 (backlog #6201).

Decision-makers: the zukhruf session mutex-d0, from the surveys of 2026-11-27.

The leaders separate the store from the reader, and they ship several stores behind one port:

| Leader        | Port                                                                                                          | Stores it ships                                                                                | Source                 |
| ------------- | ------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- | ---------------------- |
| Event Hubs    | `CheckpointStore`: `ListOwnershipAsync`, `ClaimOwnershipAsync`, `GetCheckpointAsync`, `UpdateCheckpointAsync` | blob, table, in memory                                                                         | survey A, items 1d, 2d |
| Kinesis       | `Checkpointer` (`setCheckpoint`, `prepareCheckpoint`) and `LeaseRefresher`                                    | DynamoDB                                                                                       | survey A, item 3d      |
| Orleans       | `IStreamCheckpointStore`: `Load`, `Update(checkpoint, expectedVersion)`                                       | DynamoDB, Azure Table, Redis, grain                                                            | survey A, item 4d      |
| Kafka Connect | `OffsetBackingStore`: `get`, `set`, `connectorPartitions`, `start`, `stop`, `configure`                       | memory, file, Kafka topic                                                                      | survey B, item 2d      |
| Debezium      | `OffsetStore` and `OffsetStoreProvider`                                                                       | file, JDBC, Kafka, Redis, S3, Azure blob, NATS, RocketMQ, RocksDB, config map, Chronicle Queue | survey B, item 3d      |
| Flink         | `StateBackend`, `CheckpointStorage`                                                                           | HashMap, RocksDB, ForSt                                                                        | survey C, Flink d      |

In zukhruf, `@zukhruf/retrieval` and `@zukhruf/embedding-cache` give one entry point for each SQL engine (`./sqlite`, `./postgres`, `./sqlserver`), and their SQL stores take a session port that the host writes over its own driver (retrieval `PostgresSession`, `SqlServerSession`). The hosts of this package keep their progress in SQLite (elt, sqlite-changefeed), Postgres (elt's warehouse) and SQL Server (elt).

## Decision

1. `CheckpointStore<W>` is the port. `ConsumerGroup` is its only caller. `W` is the type of the `write` of a commit ([ADR 0007](./0007-a-commit-saves-the-position-the-state-changes-and-the-next-checkpoint-id-together-and-can-write-the-output-in-the-same-transaction.md)).
2. The port has `claim`, `read`, `get`, `scan`, `commit`, `list` and `reset`. `claim` and `reset` raise the epoch of a key in one atomic write. `commit` checks the epoch, runs the write and writes the checkpoint and the state changes in one transaction, and throws `CheckpointFencedError` when the stored epoch is newer.
3. `@zukhruf/checkpoint` gives `MemoryCheckpointStore`, whose `W` is `never`.
4. `@zukhruf/checkpoint/sqlite` gives `SqliteCheckpointStore` over a `DatabaseSync` that the host opens. Its tables live in that database, so a destination in the same file commits with the checkpoint. Its transaction is `transaction` of `@zukhruf/sqlite-transaction`.
5. `@zukhruf/checkpoint/postgres` and `@zukhruf/checkpoint/sqlserver` give a store over a session that the host writes over its own driver. The session has `query`, as the sessions of `@zukhruf/retrieval`, and `transaction(work)`, which runs the work on one connection in one transaction.
6. Each store keeps two tables: one row for each checkpoint key (epoch, checkpoint id, version, position), and one row for each key, state name and value key (version, value).
7. A host can write a store for another engine. The README section "Write your own store" gives the rules of the port.

## Considered Options

- **One store, SQLite.** A destination in Postgres or SQL Server could not commit its output with its checkpoint.
- **A store for each driver, such as postgres.js and node-postgres.** A session port lets each host keep its driver, as `@zukhruf/retrieval` does.
- **A store of bytes, as Kafka Connect and Debezium.** A store of bytes cannot read one key of one map state, so each read of a large state would read all of it.
- **A memory store and three SQL stores behind one port.** This option was selected.

## Consequences

- The session ports of `@zukhruf/retrieval` have `query` and no `transaction`. The build step counts the copies of these session ports in zukhruf (retrieval, embedding-cache and this package) and follows the Rule of Three for them.
- A store creates its tables when it starts. Its tables change with a new version of the package through `@zukhruf/sqlite-drift` for SQLite.

## Confirmation

- Survey A (items 1d, 2d, 3d, 4d), survey B (items 2d, 3d), survey C (Flink d), 2026-11-27.
- `packages/retrieval/src/postgres/postgres-session.ts` and `packages/retrieval/src/sqlserver/sqlserver-session.ts`: the session ports have only `query`.
