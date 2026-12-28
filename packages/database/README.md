# @zukhruf/database

A store keeps the rows of one concept in a database: a model cache, a checkpoint, a lock lease. The host builds one `Database` for each database, and gives it to each store. The database owns the tables of every store in it: it applies them (or only checks them) once, under one lock, with one policy for the whole database. A store is one class for each concept, and it never names an engine.

```ts
import { SqliteDatabase } from '@zukhruf/database/sqlite';
import { ModelCacheStore } from '@zukhruf/model-middleware';
import { open } from '@zukhruf/sqlite-open';

const database = new SqliteDatabase(open('cache.db'));
const cache = new ModelCacheStore(database, { table: 'model_cache' });
await cache.get(['a']); // the first operation applies the table, then reads
```

## Use it

Build one database for each database, where the host builds its connection. The engine is named here, and only here.

```ts
import { PostgresDatabase } from '@zukhruf/database/postgres';
import { SqliteDatabase } from '@zukhruf/database/sqlite';
import { SqlServerDatabase } from '@zukhruf/database/sqlserver';
import { open } from '@zukhruf/sqlite-open';

new SqliteDatabase(open(path));
new PostgresDatabase(new NodePostgresQueryable(pool), { schema: 'app' });
new SqlServerDatabase(new MssqlDataSource(login), { schema: 'dbo' });
```

No entry imports a driver: the Postgres and SQL Server entries use only the driver-free ports of `@zukhruf/sql`, so a host that builds a `SqliteDatabase` loads no `mssql`, `pg` or `postgres` (#8919), and each entry type-checks with no driver installed (`src/declarations-without-drivers.test.ts`).

## Let another process change the tables

A database applies each store's tables by default. A process that must not change them (a staging slot that reads production, a login that may not make tables) gives `migrate: false`. Then the database only checks the tables, and a missing or stale object fails the store's first operation with `SchemaDriftError`.

```ts
const database = new SqlServerDatabase(source, {
  schema: 'dbo',
  migrate: process.env.BACKGROUND_JOBS_STOPPED === undefined,
});
```

The process that may change them (a deploy step, the writer) builds the same stores with `migrate` left at its default, and their first operations apply.

## Write your own rows in the transaction of a store

`database.transaction(work)` gives `work` the database of the transaction: a `PostgresDatabaseTransaction`, `SqlServerDatabaseTransaction` or `SqliteDatabaseTransaction`, with `engine`, `schema` and `queryable` (`connection` on SQLite), all on the transaction. It has no `transaction`, `provision` or `reserve`, and no store takes it, since a store's statements would then run in a transaction that is not its own (ADR 0004); a nested unit joins with `transaction.queryable.transaction(…)` (sql ADR 0013). A store that commits in a transaction gives that database to the host's code. A commit of `@zukhruf/checkpoint` runs in a transaction of its database, and its `write` gets the database of the transaction, so the host's rows and the checkpoint commit together, or neither does ([checkpoint ADR 0020](../checkpoint/docs/adr/0020-a-commit-runs-in-a-transaction-of-the-database-and-its-write-gets-that-transaction.md)). On Postgres and SQL Server the `write` runs its statements on `transaction.queryable`.

```ts
const group = new ConsumerGroup('mail-copy', new CheckpointStore(database));
const context = await group.claim(inbox, positionFormat);
await context.commit(position, {
  write: async (transaction) => {
    await transaction.queryable.query(
      'INSERT INTO dbo.outbox (body) VALUES (@body)',
      { body },
    );
  },
});
```

On SQLite the transaction is synchronous, as node:sqlite is: `work` returns its value, and `transaction` returns it after the commit. A `work` that returns a promise does not compile (its return type becomes `never`), and one that slips through at run time is refused with a `TypeError`, because its awaits would let other statements of the connection run inside the transaction. For the same reason a SQLite `write` of a checkpoint commit runs its statements on `transaction.connection` and returns `undefined`.

```ts
const count = sqliteDatabase.transaction((transaction) => {
  transaction.connection
    .prepare('INSERT INTO outbox (body) VALUES (?)')
    .run(body);
  return transaction.connection
    .prepare('SELECT count(*) AS n FROM outbox')
    .get();
});
```

## Hold one connection

A database over a data source of `@zukhruf/sql` (`NodePostgresQueryable`, `PostgresJsQueryable`, `MssqlDataSource`) lends one connection of its pool to one caller with `reserve`: its session keeps its settings, TEMP tables and session locks between calls until the caller releases or destroys it ([sql ADR 0019](../sql/docs/adr/0019-a-data-source-lends-one-connection-with-reserve-which-the-borrower-releases-or-destroys.md)). On a database over one connection (`PostgresJsReservedQueryable`) and on SQLite, `reserve` does not compile.

```ts
const database = new PostgresDatabase(new NodePostgresQueryable(pool), {
  schema: 'app',
});
{
  await using connection = await database.reserve({ signal });
  await connection.query('SELECT pg_advisory_lock($1::bigint)', [lock]);
} // released: back to the pool
```

## Signatures

```ts
// @zukhruf/database/sqlite
class SqliteDatabase {
  constructor(
    connection: DatabaseSync,
    options?: { readonly migrate?: boolean },
  );
  readonly engine: 'sqlite';
  readonly connection: DatabaseSync; // a store's driver runs its statements here
  transaction<T>(
    work: (
      transaction: SqliteDatabaseTransaction,
    ) => T extends PromiseLike<unknown> ? never : T,
  ): T; // synchronous, as node:sqlite is
  provision(
    declaration: {
      readonly name: string;
      readonly statements: readonly string[];
    },
    options: { readonly rows: Rows; readonly signal?: AbortSignal },
  ): void; // synchronous, as node:sqlite is
}
class SqliteDatabaseTransaction {
  constructor(connection: DatabaseSync);
  readonly engine: 'sqlite';
  readonly connection: DatabaseSync; // inside the open transaction
}

// @zukhruf/database/postgres
class PostgresDatabase<Q extends PostgresQueryable = PostgresQueryable> {
  constructor(
    queryable: Q,
    options: { readonly schema: string; readonly migrate?: boolean },
  );
  readonly engine: 'postgres';
  readonly schema: string;
  readonly queryable: Q;
  transaction<T>(
    work: (transaction: PostgresDatabaseTransaction) => Promise<T>,
    options?: {
      readonly signal?: AbortSignal;
      readonly isolationLevel?: PostgresIsolationLevel;
    },
  ): Promise<T>;
  provision(
    declaration: {
      readonly name: string;
      readonly statements: readonly string[];
    },
    options: { readonly rows: Rows; readonly signal?: AbortSignal },
  ): Promise<void>;
  reserve(
    this: PostgresDatabase<PostgresDataSource>, // compiles only over a data source
    options?: { readonly signal?: AbortSignal },
  ): Promise<PostgresConnection>;
}
class PostgresDatabaseTransaction {
  constructor(
    transaction: PostgresQueryable,
    options: { readonly schema: string },
  );
  readonly engine: 'postgres';
  readonly schema: string;
  readonly queryable: PostgresQueryable; // the transaction
}

// @zukhruf/database/sqlserver: SqlServerDatabase<Q extends SqlServerQueryable = SqlServerQueryable>
// and SqlServerDatabaseTransaction, the same shape over SqlServerQueryable, SqlServerIsolationLevel,
// SqlServerDataSource and SqlServerConnection.

// @zukhruf/database: also exports the six classes that the unions name, as types only
type Database = SqliteDatabase | PostgresDatabase | SqlServerDatabase; // a store narrows by `engine`
type DatabaseTransaction =
  | SqliteDatabaseTransaction
  | PostgresDatabaseTransaction
  | SqlServerDatabaseTransaction; // what the work of a transaction gets; no store takes it
```

`provision` is for store authors: the store calls it before its first statement. A host never calls it. On SQLite it is synchronous, so a store whose reads are synchronous, such as `Collection` of `@zukhruf/embeddings`, provisions in each of them, and a failure throws at the call; a store over the `Database` union writes `await database.provision(…)` for every engine (ADR 0002).

## What each call does

| Call                                                                                            | What happens underneath                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ----------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `new SqliteDatabase(connection)`                                                                | Nothing runs. The database keeps the connection and an empty map of provisions.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `new ModelCacheStore(database, { table })`                                                      | Nothing runs. The store writes the statements of its tables for the engine of `database`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| first `store.get(keys)`                                                                         | `database.provision(declaration, { rows: 'keep' })`: the database builds the declaration of schema-drift, with its ledger in the database's `schema`; with `migrate`, its `apply` (its own lock and ledger, ADR 0014 of schema-drift); without, `check`. On SQLite this runs before `provision` returns, and a drift, a name with other statements or an aborted signal throws. Then the read.                                                                                                                                                                                                                                                                                                                                                  |
| a later operation of any store with the same declaration name                                   | The provision is already settled: no query. A failed provision is not kept, so the next operation tries again.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `database.transaction(work)`                                                                    | Postgres and SQL Server: the transaction of the queryable of `@zukhruf/sql` (sql ADR 0006); it commits, then resolves with the value of `work`, and a throw rolls it back and rejects (sql ADR 0017). SQLite: `BEGIN IMMEDIATE` on the connection, `work` runs synchronously, `COMMIT`, then the value of `work` is returned; a throw runs `ROLLBACK` (only while SQLite still holds the transaction) and is rethrown; a `work` that returns a promise is rolled back and refused with a `TypeError`; a transaction of the database while one is open throws the engine's error. On every engine `work` gets a new `…DatabaseTransaction` over the transaction; a nested unit joins with `transaction.queryable.transaction(…)` (sql ADR 0013). |
| `database.reserve({ signal })`                                                                  | Postgres and SQL Server over a data source: `reserve` of the data source (sql ADR 0019), which waits for a connection of its pool and gives it to the caller alone; an aborted signal rejects with its reason.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| a store's own write (checkpoint's `commit(position, { write })` and `reset(target, { write })`) | The store gives the write the database of its transaction, so the host's own rows commit with the store's. On Postgres and SQL Server a provision of the database during a transaction runs on its queryable, outside the transaction (SQL Server full-text DDL cannot run in one, schema-drift ADR 0019); on SQLite it runs inside, and a rollback drops it (ADR 0003).                                                                                                                                                                                                                                                                                                                                                                        |

## Errors

The database throws no error class of its own. A drift is `SchemaDriftError` of `@zukhruf/schema-drift`, which names each missing or stale object; every other error is the engine's error from `@zukhruf/sql` or `node:sqlite`.

## What the package does not do

- **It runs no query of a store.** The SQL of a concept is in that concept's package, in one driver for each engine.
- **It keeps no migration history.** A declaration is the shape now, and schema-drift finds the difference (schema-drift ADR 0001, 0009).
- **It opens no connection.** The host builds the connection, and owns its end.

## The same concepts in other systems

| System       | Object the host builds                             | Who applies the tables               | Check-only switch       |
| ------------ | -------------------------------------------------- | ------------------------------------ | ----------------------- |
| EF Core      | `DbContext`; `context.Database` (`DatabaseFacade`) | `Database.Migrate()`                 | not calling it          |
| River (Go)   | `riverpgxv5.New(pool)`, a driver                   | `rivermigrate.New(driver)`           | `Validate`              |
| pg-boss      | `new PgBoss({ db })`                               | `start()`                            | `migrate: false`        |
| Rails        | `database.yml` entry                               | `db:prepare`                         | `database_tasks: false` |
| Quartz.NET 4 | `UsePersistentStore(s => s.UseSqlServer(…))`       | `SchemaProvisioning.CreateIfMissing` | `Validate` (default)    |

## Why not a package from npm

| Package         | Version, weekly downloads (2026-12-17) | Why it fails                                                                                                                             |
| --------------- | -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| kysely          | 0.29.10, 33.5 M                        | A query builder with dialects and transactions. It has no ledger and no drift check, and it would replace `@zukhruf/sql` (sql ADR 0013). |
| knex            | 3.3.0, 7.6 M                           | Versioned migration files that the host runs; no declared shape and no drift check.                                                      |
| umzug           | 3.8.3, 3.5 M                           | A runner of versioned migrations: the same model as knex.                                                                                |
| typeorm         | 1.1.4, 7.9 M                           | An ORM; `synchronize` derives tables from entity classes and can drop data.                                                              |
| @mikro-orm/core | 7.2.15, 1.8 M                          | An ORM with a schema generator from entities; not declared SQL.                                                                          |

## Who uses it

| Consumer                                                                | How                                                                                                                                                                                                                                                                                                                                             | Record                            |
| ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| `@zukhruf/model-middleware`                                             | `ModelCacheStore(database, { table })` replaces `SqliteModelCacheStore`, `SqlServerModelCacheStore` and `MemoryModelCacheStore`, and adds Postgres                                                                                                                                                                                              | #9063                             |
| `@zukhruf/checkpoint`                                                   | `new CheckpointStore(database)`, one class for the three engines, keyed by the engine                                                                                                                                                                                                                                                           | #9064                             |
| `@zukhruf/embeddings`                                                   | `new Collection(sqliteDatabase, { model })` provisions its documents (rows `replace`) and its cache (rows `keep`) before every operation                                                                                                                                                                                                        | #9063                             |
| `@zukhruf/event-detection`                                              | `new EventDetector(sqliteDatabase, options)` provisions its tables (rows `replace`) before every operation                                                                                                                                                                                                                                      | #9104                             |
| `@zukhruf/vector-decisions`                                             | `DecisionService.load({ database: sqliteDatabase, … })` builds its `ModelCacheStore` over it                                                                                                                                                                                                                                                    | #9063                             |
| `@zukhruf/mutex`                                                        | `new PostgresStore(postgresDatabase, options)` takes a `PostgresDatabase<PostgresDataSource>` and holds each key on a connection from `reserve()`; `new SqlServerStore(sqlServerDatabase, options)` runs each statement on the database's queryable. Each provisions its objects (rows `keep`) at its first `acquire`, `tryAcquire` or `isHeld` | #9184                             |
| agent-plugin `packages/memory-recall` and `packages/google-tasks-cache` | `new ModelCacheStore(new SqliteDatabase(database), { table })` keeps the vectors of the search indexes in one file, `vectors.sqlite` (`vector-cache.ts`, agent-plugin 18ca4796)                                                                                                                                                                 | agent-plugin #10562               |
| `@workspace/settings` (context-compiler)                                | `Settings` makes a `SqliteDatabase` over its open settings.sqlite, runs its write transactions with `transaction`, and gives the database to `Notifications` of `@zukhruf/sqlite-notify`, so a hint of a change is sent in the transaction of that change. It replaced `transaction` of `@zukhruf/sqlite-transaction`                           | context-compiler 6b39260 (#10047) |
| deepagents, elt                                                         | their stores                                                                                                                                                                                                                                                                                                                                    | #9065, #9066                      |

## Documentation

**Decisions**

- [ADR 0001](./docs/adr/0001-each-engine-is-a-class-on-its-own-subpath-and-takes-the-connection-that-the-host-built.md): each engine is a class on its own subpath, and takes the connection that the host built (amended by ADR 0004).
- [ADR 0002](./docs/adr/0002-a-database-provisions-each-declaration-once-at-the-first-operation-of-a-store-and-migrate-false-only-checks.md): a database provisions each declaration once, at the first operation of a store, and `migrate: false` only checks (superseded in part by ADR 0004).
- [ADR 0003](./docs/adr/0003-a-transaction-gives-its-work-a-database-bound-to-it-and-a-store-joins-it-with-in.md): a transaction gives its work a database bound to it, and a store joins it with `in` (superseded in part by ADR 0004).
- [ADR 0004](./docs/adr/0004-a-database-over-a-data-source-reserves-a-connection-and-a-transaction-gives-its-work-a-database-of-its-own-type.md): a database over a data source reserves a connection, and a transaction gives its work a database of its own type (built, #9192: [the paper](../sql/docs/paper/README.md), which spans `@zukhruf/sql` and this package).
