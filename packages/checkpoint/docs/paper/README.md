# One `CheckpointStore` over a database that the host built

> **Design for review (#9064).** No code yet. This paper applies [root ADR 0016](../../../../docs/adr/0016-a-store-is-one-class-for-each-concept-over-a-database-that-the-host-builds-once.md) to `@zukhruf/checkpoint`. Its decisions are ADRs 0018 to 0022, each with the status Proposed.

The package has one store class, `CheckpointStore`, for every engine. The host builds a `SqliteDatabase`, a `PostgresDatabase` or a `SqlServerDatabase` of [`@zukhruf/database`](../../../database/README.md) once, and gives it to the store. The store makes its tables at its first operation and keeps their rows. A commit runs in a transaction of that database, and its `write` gets the transaction.

```ts
import { DatabaseSync } from 'node:sqlite';

import { CheckpointStore, ConsumerGroup } from '@zukhruf/checkpoint';
import { SqliteDatabase } from '@zukhruf/database/sqlite';

const database = new SqliteDatabase(new DatabaseSync('copy.sqlite'));
const group = new ConsumerGroup('mail-copy', new CheckpointStore(database));

const context = await group.claim(
  { stream: 'messages', partition: 'inbox' },
  positionFormat,
); // the first claim makes the two tables, then claims
let from = context.checkpoint?.position ?? { above: '0' };
for await (const page of readMessages(from)) {
  await context.commit(page.next, {
    write: async (transaction) => insertRows(transaction.connection, page.rows),
  });
  from = page.next;
}
```

## Decisions

- [ADR 0018](../adr/0018-the-store-is-one-class-checkpointstore-over-a-database-that-the-host-built-and-the-memory-store-and-the-port-go.md): the store is one class, `CheckpointStore`, over a database that the host built, and the memory store and the port go.
- [ADR 0019](../adr/0019-each-engine-is-a-private-driver-of-the-store-and-the-fence-the-epoch-and-the-commit-order-are-written-once.md): each engine is a private driver of the store, and the fence, the epoch and the commit order are written once.
- [ADR 0020](../adr/0020-a-commit-runs-in-a-transaction-of-the-database-and-its-write-gets-that-transaction.md): a commit runs in a transaction of the database, and its write gets that transaction.
- [ADR 0021](../adr/0021-the-store-provisions-its-two-tables-at-its-first-operation-and-keeps-their-rows.md): the store provisions its two tables at its first operation, and keeps their rows.
- [ADR 0022](../adr/0022-hosts-move-with-a-migration-of-zukhruf-nx-that-rewrites-each-call-it-can-prove-and-logs-the-rest.md): hosts move with a migration of `@zukhruf/nx` that rewrites each call it can prove, and logs the rest.

| Decision                                         | Precedent                                                                                                                                                 | Whose                                                        |
| ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| One engine-free class over the host's database   | River `NewClient(driver)`, Quartz.NET `JobStore` over a delegate, Temporal stores over `sqlplugin.DB`                                                     | Ezz (root ADR 0016); the shape of the class is the session's |
| No memory store                                  | Root ADR 0016, point 6                                                                                                                                    | Ezz                                                          |
| The port leaves the public API                   | River: driver "DO NOT IMPLEMENT"; against it, Event Hubs keeps `CheckpointStore` public                                                                   | The session                                                  |
| One private driver for each engine, domain verbs | River `Executor` (66 domain verbs), Temporal `sqlplugin` (about 142); not Quartz's portable base                                                          | The session                                                  |
| The store owns the commit's transaction          | Kafka Streams and Kafka Connect own the transaction (checkpoint ADR 0007); against it, Kafka `sendOffsetsToTransaction` and root ADR 0016, point 5 (`in`) | The session; differs from root ADR 0016 (question 1)         |
| Rows `'keep'`, at the first operation            | Root ADR 0016, point 3; database ADR 0002                                                                                                                 | Ezz                                                          |
| A migration that rewrites what the syntax proves | `@zukhruf/nx` `move-vite-hmr-options-to-ws`                                                                                                               | Ezz asked for a migration; the scope is the session's        |

## Signatures

```ts
// @zukhruf/checkpoint, the only entry point
import type { Database } from '@zukhruf/database';
import type { FencingToken } from '@zukhruf/fencing';

/** Runs in the transaction of a commit, after the check of the epoch (ADR 0020). */
export type Write<D extends Database> = (transaction: D) => Promise<void>;

export class CheckpointStore<D extends Database = Database> {
  /** Runs no query. Picks the driver of database.engine (ADR 0019). */
  constructor(database: D);
  // Each verb first provisions the two tables, with rows 'keep' (ADR 0021).
  claim(
    key: CheckpointKey,
    options?: { readonly signal?: AbortSignal },
  ): Promise<FencingToken>;
  read(
    key: CheckpointKey,
    options?: { readonly signal?: AbortSignal },
  ): Promise<StoredCheckpoint | undefined>;
  get(
    key: CheckpointKey,
    state: string,
    keys: readonly string[],
    options?: { readonly signal?: AbortSignal },
  ): Promise<ReadonlyMap<string, StoredValue>>;
  scan(
    key: CheckpointKey,
    state: string,
    options?: { readonly signal?: AbortSignal },
  ): AsyncIterable<readonly [string, StoredValue]>;
  commit(
    key: CheckpointKey,
    epoch: FencingToken,
    checkpoint: StoredCheckpoint,
    changes: StateChanges,
    options?: { readonly write?: Write<D>; readonly signal?: AbortSignal },
  ): Promise<void>;
  list(
    consumerGroup: string,
    options?: { readonly stream?: string; readonly signal?: AbortSignal },
  ): AsyncIterable<CheckpointSummary>;
  reset(
    consumerGroup: string,
    target: { readonly stream: string; readonly partition?: string },
    options?: { readonly signal?: AbortSignal },
  ): Promise<void>;
}

export class ConsumerGroup<D extends Database = Database> {
  constructor(name: string, store: CheckpointStore<D>);
  readonly name: string;
  claim<P>(
    partition: StreamPartition,
    format: Format<P>,
    options?: { readonly signal?: AbortSignal },
  ): Promise<PartitionContext<P, D>>;
  list(options?: {
    readonly stream?: string;
    readonly signal?: AbortSignal;
  }): AsyncIterable<CheckpointSummary>;
  reset(
    target: { readonly stream: string; readonly partition?: string },
    options?: { readonly signal?: AbortSignal },
  ): Promise<void>;
}

export class PartitionContext<P, D extends Database = Database> {
  readonly consumerGroup: string;
  readonly stream: string;
  readonly partition: string;
  readonly epoch: FencingToken;
  readonly checkpoint: Checkpoint<P> | undefined;
  state<V>(name: string, format: Format<V>): MapState<V>;
  commit(
    position: P,
    options?: { readonly write?: Write<D>; readonly signal?: AbortSignal },
  ): Promise<Checkpoint<P>>;
}

// Unchanged: Json, Format, StreamPartition, Checkpoint, MapState,
// CheckpointKey, StoredValue, StoredCheckpoint, StateChanges,
// CheckpointSummary, UncappedTracker, CappedTracker, CheckpointFencedError,
// IncompatibleCheckpointError, CorruptCheckpointError.

// Removed: the interface CheckpointStore<W>, MemoryCheckpointStore, the
// subpaths ./sqlite, ./postgres and ./sqlserver with SqliteCheckpointStore,
// PostgresCheckpointStore, SqlServerCheckpointStore, SqliteWrite,
// PostgresWrite and SqlServerWrite, and every static member.
```

Inside the package, not exported:

```ts
// src/drivers/checkpoint-driver.ts
interface CheckpointDriver<D extends Database> {
  readonly declaration: {
    readonly name: string;
    readonly statements: readonly string[];
  };
  claim(database: D, key: CheckpointKey, signal?: AbortSignal): Promise<bigint>;
  read(
    database: D,
    key: CheckpointKey,
    signal?: AbortSignal,
  ): Promise<Row | undefined>;
  get(
    database: D,
    key: CheckpointKey,
    state: string,
    keys: readonly string[],
    signal?: AbortSignal,
  ): Promise<readonly Row[]>;
  scanPage(
    database: D,
    key: CheckpointKey,
    state: string,
    after: Cursor | undefined,
    signal?: AbortSignal,
  ): Promise<Page>;
  /** Locks the checkpoint row in the transaction, and gives its stored epoch. */
  fence(
    transaction: D,
    key: CheckpointKey,
    signal?: AbortSignal,
  ): Promise<bigint | undefined>;
  /** Writes the changes and the position in the transaction, in the batches of its engine. */
  save(
    transaction: D,
    key: CheckpointKey,
    checkpoint: StoredCheckpoint,
    changes: StateChanges,
    signal?: AbortSignal,
  ): Promise<void>;
  listPage(
    database: D,
    consumerGroup: string,
    stream: string | undefined,
    after: Cursor | undefined,
    signal?: AbortSignal,
  ): Promise<Page>;
  reset(
    transaction: D,
    consumerGroup: string,
    target: { readonly stream: string; readonly partition?: string },
    signal?: AbortSignal,
  ): Promise<void>;
}
// SqliteCheckpointDriver, PostgresCheckpointDriver, SqlServerCheckpointDriver
```

## What each call does

| Call                                         | What happens underneath                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `new CheckpointStore(database)`              | Nothing runs. A `switch` on `database.engine` picks the driver. The driver writes its statements, with the schema of the database on Postgres and SQL Server.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `new ConsumerGroup(name, store)`             | Nothing runs.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| the first verb of the store, such as a claim | `await database.provision({ name: '@zukhruf/checkpoint/<engine>', statements }, { rows: 'keep', signal })`. With `migrate` (the default), schema-drift's `apply` makes or repairs the two tables under its own lock; with `migrate: false`, `check` throws `SchemaDriftError` for a missing or stale table. On SQLite this runs before `provision` returns. A database whose tables 0.8.70 made has the same ledger rows, so nothing changes. Then the verb.                                                                                                                                                                                                                                                                                                              |
| a later verb                                 | The provision is settled: no query.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `group.claim(partition, format)`             | `claim`: one atomic write that raises the epoch. SQLite and Postgres: `INSERT … ON CONFLICT DO UPDATE SET epoch = epoch + 1 RETURNING epoch` (Postgres keys the row by the SHA-256 of the JSON names); SQL Server: `MERGE … WITH (HOLDLOCK) … OUTPUT inserted.epoch`. On SQLite the claim runs in `database.transaction`, so it waits for an open commit. Then `read`, and `decode` of the format.                                                                                                                                                                                                                                                                                                                                                                        |
| `state.get(key)`, `state.has(key)`           | The changes of the context first; else `get` of the driver: a prepared `get` for each key on SQLite, `key_id = ANY($3::bytea[])` on Postgres, `OPENJSON(@keys)` on SQL Server.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `state.entries()`                            | The store's keyset loop asks the driver for the page after the last key: 1000 rows on SQLite, at most 20,000 rows and 4 MiB on Postgres and SQL Server (ADR 0017). No statement stays open between two values.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `context.commit(position, { write })`        | The provision, then `database.transaction(async (transaction) => …)`: the driver's `fence` locks the checkpoint row and reads the epoch (SQLite: the `BEGIN IMMEDIATE` of the transaction; Postgres: `FOR UPDATE`; SQL Server: `WITH (UPDLOCK, HOLDLOCK)`). The store throws `CheckpointFencedError` when the epoch differs. Then `await write(transaction)`. Then the driver's `save`: SQLite, one statement for each row; Postgres, the position, the cleared map states and one batch at a time, pipelined (ADRs 0015, 0016); SQL Server, batches with `OPENJSON` and `MERGE`, one request at a time. After the engine commits, the context clears its changes and raises its checkpoint id. A throw anywhere rolls back all of it, and the context keeps its changes. |
| `group.list(options)`                        | The keyset loop over `listPage`: SQLite by `(stream, partition)`, 1000 rows; Postgres and SQL Server by the `id` hash, filtered by the `group_id` hash, at most 20,000 rows and 4 MiB.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `group.reset(target)`                        | `database.transaction`: the epoch of each key rises and its checkpoint goes, then its map states go. Postgres and SQL Server find the stream by its hash.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

## Before and after

### zukhruf

| Site                                                                                          | Before                                                                                                             | After                                                                                                                                         |
| --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `Changefeed` of `packages/sqlite/changefeed/src/changefeed.ts`, `CommitOptions` of `claim.ts` | `Changefeed<W>`, `checkpoints: ConsumerGroup<W>`, `CommitOptions<W>` with `write?: W`                              | `Changefeed<D extends Database>`, `ConsumerGroup<D>`, `write?: Write<D>`. By hand, in the same change as the package.                         |
| the host setup of `packages/sqlite/changefeed/src/changefeed.test.ts`                         | `SqliteCheckpointStore.declaration.apply(host, { rows: 'keep' })`; `new SqliteCheckpointStore({ database: host })` | The apply goes; `new CheckpointStore(new SqliteDatabase(host))`, with one `SqliteDatabase` for each `host`.                                   |
| the `ConsumerGroup` tests of `changefeed.test.ts`                                             | `new ConsumerGroup('host', new MemoryCheckpointStore())`                                                           | `new ConsumerGroup('host', new CheckpointStore(new SqliteDatabase(new DatabaseSync(':memory:'))))`                                            |
| `RecordingStore` of `changefeed.test.ts`                                                      | `RecordingStore implements CheckpointStore<never>` keeps the changes of each commit                                | The test counts the rows of each commit with `SELECT total_changes()` on its SQLite database, and reads `zukhruf_checkpoint_states`. By hand. |
| `packages/sqlite/changefeed/README.md`, its ADR 0012                                          | The memory store and `SqliteCheckpointStore`                                                                       | The new calls.                                                                                                                                |
| `packages/schema-drift/src/*/…declaration.test.ts`                                            | The string `'@zukhruf/checkpoint/postgres'` as a sample name                                                       | No change.                                                                                                                                    |

### elt (at 17d305b0)

| Site                                                                                                                                                                                                               | Before                                                                                                                    | After                                                                                                                                                                                         |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/proactive/src/engine/automations.ts:48`                                                                                                                                                                      | `...PostgresCheckpointStore.declaration('proactive').statements` in `@eltjs/proactive/cursors`                            | The spread goes; the declaration keeps `CREATE SCHEMA proactive`. The ledger rows move (question 2).                                                                                          |
| `automations.ts:108`                                                                                                                                                                                               | `await PostgresCheckpointStore.open({ queryable: postgresSession(this.#cursors), schema: 'proactive', signal })`          | `new CheckpointStore(new PostgresDatabase(postgresSession(this.#cursors), { schema: 'proactive' }))`; the `signal` already goes to each `claim`.                                              |
| `automations.ts:29`, `:173`                                                                                                                                                                                        | `PartitionContext<string, PostgresWrite>`                                                                                 | `PartitionContext<string, PostgresDatabase>`                                                                                                                                                  |
| `packages/destinations/postgresql/src/postgres-warehouse.ts:119`, `sqlserver/src/sql-server-warehouse.ts:109`, `sqlite/src/sqlite-warehouse.ts:215`                                                                | The statements of the store's declaration in `@eltjs/elt-<engine>/warehouse`                                              | The spread goes. The ledger rows move (question 2).                                                                                                                                           |
| `postgresql/src/postgres-destination.ts:102`, `:123`, `computed-dataset.ts:340`                                                                                                                                    | `await PostgresCheckpointStore.open({ queryable, schema: warehouse })`                                                    | `new CheckpointStore(new PostgresDatabase(queryable, { schema: warehouse }))`                                                                                                                 |
| `sqlserver/src/sql-server-destination.ts:103`, `:125`, `computed-dataset.ts:344`                                                                                                                                   | `await SqlServerCheckpointStore.open({ queryable, schema: warehouse })`                                                   | `new CheckpointStore(new SqlServerDatabase(queryable, { schema: warehouse }))`                                                                                                                |
| `sqlite/src/sqlite-destination.ts:85`, `:101`, `computed-dataset.ts:267`                                                                                                                                           | `new SqliteCheckpointStore({ database })`                                                                                 | `new CheckpointStore(new SqliteDatabase(database))`. One `SqliteDatabase` for each connection: the load's transactions go through it too (ADR 0020, Consequences).                            |
| `postgresql/src/postgres-writer.ts:807`, `sqlserver/src/sql-server-writer.ts:868`, `sqlite/src/sqlite-writer.ts:733`                                                                                               | `Stage<PostgresWrite>`, `Stage<SqlServerWrite>`, `Stage<SqliteWrite>`; the write uses the queryable or the `DatabaseSync` | `Stage<Write<PostgresDatabase>>` and so on; the write body uses `transaction.queryable` or `transaction.connection`, and on SQLite it may be async. By hand (logged).                         |
| `*-destination.ts` (`Destination<…, XWrite>`, `Load<…, XWrite>`)                                                                                                                                                   | The write type of the engine                                                                                              | `Destination<…, XDatabase>`: the type parameter of elt is now a database. By hand (logged).                                                                                                   |
| `*-change-log.ts` (`:25`, `:36`, `:26`), `packages/elt/src/core/computed-position.ts:46`                                                                                                                           | `CheckpointStore<unknown>`                                                                                                | `CheckpointStore`                                                                                                                                                                             |
| `packages/elt/src/core/destination.ts:31`, `:97`                                                                                                                                                                   | `CheckpointStore<W>`, where `W` is the write                                                                              | `CheckpointStore<D>`, where `D` is the database. By hand (logged).                                                                                                                            |
| `packages/elt/src/core/replication.ts:274`                                                                                                                                                                         | `new ConsumerGroup(connection.name, new MemoryCheckpointStore())`                                                         | `new ConsumerGroup(connection.name, new CheckpointStore(new SqliteDatabase(new DatabaseSync(':memory:'))))`. The group of a full refresh then has the load's type: a question for elt (Open). |
| `packages/elt/src/index.test.ts:882`                                                                                                                                                                               | `RecordingCheckpoints implements CheckpointStore<never>`: logs, refuses claims and commits                                | SQLite in memory, a trigger `RAISE(ABORT, …)` for each refusal, and the log read from the tables. By hand (logged).                                                                           |
| 11 source test files (books, calendar, contacts, mail, messages, notes, reminders, safari, web routes and unchanged pages, whatsapp), `destinations/sqlite/src/index.test.ts`, `packages/elt/src/index.test.ts:92` | `new ConsumerGroup('test', new MemoryCheckpointStore())`                                                                  | `new ConsumerGroup('test', new CheckpointStore(new SqliteDatabase(new DatabaseSync(':memory:'))))`                                                                                            |

### agent-plugin

| Site                                                       | Before                                                                                                           | After                                                                                                      |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `apps/coding/skills/optimize/scripts/sweep.ts:713`, `:721` | `SqliteCheckpointStore.declaration.apply(database, { rows: 'keep' })`; `new SqliteCheckpointStore({ database })` | The apply goes; `new CheckpointStore(new SqliteDatabase(database))`. The tables have the same ledger rows. |

## The map of the migration

`move-checkpoint-stores-to-database`, a migration of `@zukhruf/nx` (ADR 0022). It reads each `.ts`, `.mts` and `.tsx` file that imports `@zukhruf/checkpoint` or one of its subpaths, with the TypeScript compiler API, and rewrites with `applyChangesToString`.

| Form in the host's code                                                                                                      | Rewritten to                                                                                                              | Imports it adds                                                     |
| ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `new SqliteCheckpointStore({ database: E })`                                                                                 | `new CheckpointStore(new SqliteDatabase(E))`                                                                              | `CheckpointStore`; `SqliteDatabase` from `@zukhruf/database/sqlite` |
| `await PostgresCheckpointStore.open({ queryable: Q, schema: S })`                                                            | `new CheckpointStore(new PostgresDatabase(Q, { schema: S }))`; with no `schema`, `{ schema: 'public' }`; the `await` goes | `PostgresDatabase` from `@zukhruf/database/postgres`                |
| `await SqlServerCheckpointStore.open({ queryable: Q, schema: S })`                                                           | `new CheckpointStore(new SqlServerDatabase(Q, { schema: S }))`; with no `schema`, `{ schema: 'dbo' }`; the `await` goes   | `SqlServerDatabase` from `@zukhruf/database/sqlserver`              |
| `new MemoryCheckpointStore()`                                                                                                | `new CheckpointStore(new SqliteDatabase(new DatabaseSync(':memory:')))`                                                   | `DatabaseSync` from `node:sqlite`; `SqliteDatabase`                 |
| The statement `XCheckpointStore.declaration….apply(…);` (also with `await`)                                                  | Removed                                                                                                                   | —                                                                   |
| `...XCheckpointStore.declaration(…).statements` or `...SqliteCheckpointStore.declaration.statements` in an array             | Removed, and logged: "the ledger rows of the declaration in this file own the checkpoint tables" (question 2)             | —                                                                   |
| A type argument `SqliteWrite`, `PostgresWrite`, `SqlServerWrite` of `ConsumerGroup`, `PartitionContext` or `CheckpointStore` | `SqliteDatabase`, `PostgresDatabase`, `SqlServerDatabase`                                                                 | The database type                                                   |
| `SqliteWrite`, `PostgresWrite`, `SqlServerWrite` in any other type position                                                  | `Write<SqliteDatabase>`, `Write<PostgresDatabase>`, `Write<SqlServerDatabase>`                                            | `Write`; the database type                                          |
| The type `SqliteCheckpointStore`, `PostgresCheckpointStore`, `SqlServerCheckpointStore`                                      | `CheckpointStore<SqliteDatabase>`, `CheckpointStore<PostgresDatabase>`, `CheckpointStore<SqlServerDatabase>`              | The database type                                                   |
| `CheckpointStore<unknown>`                                                                                                   | `CheckpointStore`                                                                                                         | —                                                                   |
| `ConsumerGroup<never>`, `PartitionContext<P, never>`, `CheckpointStore<never>` as a type                                     | `ConsumerGroup<SqliteDatabase>` and so on                                                                                 | `SqliteDatabase`                                                    |
| An import from `@zukhruf/checkpoint/sqlite`, `/postgres` or `/sqlserver`                                                     | Its names move to `@zukhruf/checkpoint`; the import goes when it is empty                                                 | —                                                                   |

It logs, with the file and the line, and does not change:

- the body of a `write`, and each function typed with a removed write type: its argument is now a database (`.connection` on SQLite, `.queryable` on Postgres and SQL Server);
- a class that `implements CheckpointStore`;
- a type argument that is a type parameter of the host (`CheckpointStore<W>`), whose meaning changes from a write to a database;
- an `open` with a `signal`, which it drops: the signal goes to the first verb;
- a file that wraps the same expression in `new SqliteDatabase(…)` more than once: one connection takes one `SqliteDatabase`.

It adds `@zukhruf/database`, at the range of `@zukhruf/checkpoint`, to the `dependencies` of each project whose files it rewrites, and runs `formatFiles` once.

## Questions for Ezz

1. **`in` or `write` for the commit's output (ADR 0020).** Root ADR 0016, point 5 says `store.in(transaction)` replaces the write callback of checkpoint. This paper keeps a `write`, which now gets the bound database, because a commit inside the host's transaction resolves before that transaction commits: on a rollback, the context has already dropped its changes and counted its checkpoint id (`PartitionContext.commit` of `src/partition-context.ts`). Kafka's `sendOffsetsToTransaction` takes the `in` form and makes the host claim again after an abort. Keep `write`, or take `in` and the rule "after a rollback, claim again"?
2. **The checkpoint tables of elt's warehouses and of the proactive app (ADR 0021).** elt's declarations own them in the ledger today. Moving them to `@zukhruf/checkpoint/<engine>` needs a step that `@zukhruf/schema-drift` does not have: a declaration that gives up a table without a drop, as it already forgets a schema (Terraform `removed { destroy = false }`). Add that step to schema-drift, or apply elt's warehouses once with `rows: 'replace'` and let every copy read its streams again?
3. **The SQLite write becomes async (ADR 0020, point 3).** While it awaits, other code's statements on the same connection run in the commit. elt's SQLite stage runs its own transactions on that connection. Accept, with the rule "one `SqliteDatabase` for each connection, and every transaction through it", or keep the SQLite write synchronous through a type that differs by engine?
4. **The seven verbs of the store stay public (ADR 0018, point 3).** `ConsumerGroup` is their only caller in the package. Keep them public, as Event Hubs keeps its store's verbs, or hide them behind a module-private symbol?

## Open

- **`@zukhruf/sql`: `quoteIdentifier` of `./sqlserver` loads `mssql`.** `@zukhruf/model-middleware` copies it for this reason, and the SQL Server driver of this package would be the third place. Fix it in `@zukhruf/sql`, before the build (ADR 0019, Consequences).
- **elt:** the group of a full refresh (`replication.ts:274`) gets a store of SQLite in memory. Whether a full refresh needs a consumer group is elt's question. The spy `RecordingCheckpoints`, the `Stage` writes and the type parameter `W` of `Destination` move by hand. One `SqliteDatabase` for each connection of a load.
- **`@zukhruf/sqlite-changefeed`:** `Changefeed<W>` becomes `Changefeed<D>`, and its spy test moves to the database, in the same change as this package.
- **The README and CONTEXT.md of the package change when the code lands:** "Write your own store", "Keep checkpoints in Postgres or SQL Server", "Apply the tables before a store opens", the API block, and the glossary words "Checkpoint store", "Declaration" and "Queryable".
- **ADRs 0007, 0011, 0013 and 0014 get status paragraphs** when these ADRs are accepted.
