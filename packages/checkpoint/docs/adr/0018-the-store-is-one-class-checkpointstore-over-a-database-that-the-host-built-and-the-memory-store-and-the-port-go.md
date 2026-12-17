# The store is one class, `CheckpointStore`, over a database that the host built, and the memory store and the port go

Status: Proposed 2026-12-17 (backlog #9064).

> **Design for review.** No code yet. The paper is [docs/paper/README.md](../paper/README.md).

Decision-makers: the session a9043e99, for Ezz's review. Ezz ruled the frame on 2026-12-17 in [root ADR 0016](../../../../docs/adr/0016-a-store-is-one-class-for-each-concept-over-a-database-that-the-host-builds-once.md): one class for each concept, its constructor takes the database that the host builds once, no static method, and a concept whose rows fit a table has no memory class. This record applies that frame to checkpoint. The splits that the evidence does not decide are listed at the end of the paper.

Today the package exports four stores and one port:

- `CheckpointStore<W>` is an interface, the port of [ADR 0011](./0011-the-package-has-a-memory-store-and-stores-for-sqlite-postgres-and-sql-server-and-a-host-can-write-its-own.md). `ConsumerGroup` is its only caller in the package. `W` is the type of the `write` of a commit.
- `MemoryCheckpointStore` (`W` is `never`), `SqliteCheckpointStore` (a constructor that checks), and `PostgresCheckpointStore` and `SqlServerCheckpointStore` (a private constructor, a static `open` and a static `declaration`). Each SQL store is on its own subpath.
- The three SQL stores copy the same concept. 44 to 67 % of their code lines are the same as a line of a sibling file, and the copies drift: `list` pages on SQLite and reads every row in one query on Postgres and SQL Server (`src/postgres/postgres-checkpoint-store.ts:255`, `src/sqlserver/sqlserver-checkpoint-store.ts:235`; report `store-api-concept-vs-engine-map.md`, section 2).

Hosts and tests outside the package implement the port, or use the memory store:

| Place                                                                 | What it does                                                                                                                                  |
| --------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| elt `packages/elt/src/core/replication.ts:274`                        | A full refresh claims its partitions in a `ConsumerGroup` over `new MemoryCheckpointStore()`, which no run commits. Production code.          |
| elt, 11 source test files and `packages/destinations/sqlite` tests    | `new ConsumerGroup('test', new MemoryCheckpointStore())`.                                                                                     |
| elt `packages/elt/src/index.test.ts:882`                              | `RecordingCheckpoints implements CheckpointStore<never>`: it wraps the memory store, logs each commit, and refuses chosen claims and commits. |
| zukhruf `packages/sqlite/changefeed/src/changefeed.test.ts:1261`      | `RecordingStore implements CheckpointStore<never>`: it wraps the memory store and keeps the state changes of each commit.                     |
| zukhruf `packages/sqlite/changefeed/src/changefeed.test.ts:79`, `868` | A feed whose checkpoint is in memory.                                                                                                         |

## Decision

1. **`CheckpointStore` is one class, and its constructor takes a `Database` of `@zukhruf/database`.** `new CheckpointStore(database)`. The constructor runs no query. It picks the driver of `database.engine` ([ADR 0019](./0019-each-engine-is-a-private-driver-of-the-store-and-the-fence-the-epoch-and-the-commit-order-are-written-once.md)). It has no option: the table names stay `zukhruf_checkpoints` and `zukhruf_checkpoint_states`, and the schema is the schema of the database. A host that needs a second set of tables on Postgres or SQL Server builds a second database over the same queryable with another schema (database ADR 0001, point 4).
2. **The class is generic over its database, `CheckpointStore<D extends Database = Database>`.** `D` replaces `W`. `ConsumerGroup<D>` and `PartitionContext<P, D>` carry it, so that the `write` of a commit gets a transaction of the host's own engine type ([ADR 0020](./0020-a-commit-runs-in-a-transaction-of-the-database-and-its-write-gets-that-transaction.md)).
3. **The class keeps the seven verbs of the port, with the same signatures:** `claim`, `read`, `get`, `scan`, `commit`, `list` and `reset`. Only the type of `write` changes. `ConsumerGroup` stays the API of a reader: `new ConsumerGroup(name, store)`, with `claim`, `list` and `reset`.
4. **The port leaves the public API.** The interface `CheckpointStore<W>` goes, and its name goes to the class. The port of the engines is the private driver of ADR 0019. Point 7 of ADR 0011 ("a host can write a store for another engine") is superseded.
5. **`MemoryCheckpointStore` goes.** A host or a test that keeps checkpoints in memory builds `new CheckpointStore(new SqliteDatabase(new DatabaseSync(':memory:')))`.
6. **The package has one entry point, `@zukhruf/checkpoint`.** The subpaths `./sqlite`, `./postgres` and `./sqlserver` go, with `SqliteCheckpointStore`, `PostgresCheckpointStore`, `SqlServerCheckpointStore`, `SqliteWrite`, `PostgresWrite` and `SqlServerWrite`. The engine is named only where the host builds the database.

## Each use of the memory store, against SQLite in memory

| Use                                                  | Can a SQLite database in memory serve it?                                                                                                                                                                                                                                                                                                                         |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| elt's group of a full refresh (`replication.ts:274`) | Yes. The group claims and reads empty map states, and nothing commits. elt core then imports `node:sqlite` and `@zukhruf/database`. Whether a full refresh needs a consumer group at all is a question of elt.                                                                                                                                                    |
| A test that needs a fresh store                      | Yes. `DatabaseSync(':memory:')` is a new, empty database, and the contract of the package already runs on SQLite.                                                                                                                                                                                                                                                 |
| A spy that logs each commit (changefeed, elt)        | Not as a spy: a class with private fields cannot be implemented by another object. The test reads the effect in the database: `SELECT total_changes()` before and after a commit gives the rows that it wrote, and the rows of `zukhruf_checkpoint_states` give what it kept. This reads the package's tables, which a test of a host can do on its own database. |
| A spy that refuses a claim or a commit (elt)         | Yes, with a real failure: a SQLite trigger `BEFORE UPDATE ON zukhruf_checkpoints … SELECT RAISE(ABORT, '…')` makes the database refuse the statement, as the contract of ADR 0015 makes the database refuse a batch.                                                                                                                                              |

No use needs the memory store for a reason that SQLite in memory cannot meet. The two spies need a new form, which their owners write (paper, "Open").

## Considered Options

- **Keep the port public, as Event Hubs keeps `CheckpointStore` public.** Event Hubs ships its stores as separate packages (blob, table), so the port is the seam between packages. Here every engine is inside the package (root ADR 0016, point 4), and no host has written a store for another engine. River keeps its driver interface internal for the same reason: "API is not stable. DO NOT IMPLEMENT." (`riverdriver/river_driver_interface.go:52`, v0.51.2).
- **Keep the memory store, as Event Hubs and Kafka Connect ship one.** Root ADR 0016, point 6 rules it out for a concept that fits a table. A memory store is a fourth copy of the concept, and the contract would prove each rule four times.
- **Fold `ConsumerGroup` into the store: `store.claim(group, partition, format)`.** Each call then repeats the group. Kafka's `group.id` and Event Hubs' `consumerGroup` are a name beside the store, not a method argument (Event Hubs: `new EventHubConsumerClient(consumerGroup, …, checkpointStore)`).
- **An option `{ name }` or `{ tables }` on the store, as root ADR 0016 writes `new CheckpointStore(database, { name })`.** A consumer group already keeps the checkpoints of two readers apart, and no host keeps two sets of checkpoint tables in one schema. Other table names would also make a second declaration name for the same concept. The example of root ADR 0016 had no field of this package to fill.
- **Hide the seven verbs, so that only `ConsumerGroup` can call them.** TypeScript has no package-private member, so this needs a module-private symbol or a `WeakMap`. The verbs are the same as today, and Event Hubs keeps its store verbs public. Not kept, but it is a choice for Ezz (paper, question 4).

## Consequences

- A host writes `new ConsumerGroup(name, new CheckpointStore(database))` on every engine.
- elt's `CheckpointStore<unknown>` becomes `CheckpointStore`, and its type parameter `W` of `Destination`, `Load` and `Stage` becomes the database type of the destination.
- The tests of elt's sources and of the SQLite destination build SQLite in memory. The two spies move to the database.
- The README sections "Write your own store", "Keep checkpoints in Postgres or SQL Server" and "Apply the tables before a store opens" go or change. The glossary loses "Queryable" and changes "Checkpoint store" and "Declaration".
- `@zukhruf/checkpoint` depends on `@zukhruf/database`, a package of the base layer, so [ADR 0013](./0013-the-package-is-in-the-base-layer.md) holds. It no longer needs `@zukhruf/sqlite-transaction`, or `mssql` as an optional peer.

## Confirmation

- The call sites above: `git grep` in elt at 17d305b0 (2026-12-17), in zukhruf at 73f2e6e4, and in agent-plugin `apps/coding/skills/optimize/scripts/sweep.ts:713` and `:721`.
- Root ADR 0016 and its research: `store-api-concept-over-engine-leaders.md` (River, Quartz.NET, Temporal: one engine-free concept class over a driver) and `store-api-concept-vs-engine-map.md`, section 2.
- To prove when built: the contract of `src/testing/contract` runs on `new CheckpointStore(database)` for each engine, and no export of the package names an engine (the API report `etc/checkpoint.api.md`).
