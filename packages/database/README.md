# @zukhruf/database

> **Design for review.** This is the API on paper of zukhruf #9063 ([root ADR 0016](../../docs/adr/0016-a-store-is-one-class-for-each-concept-over-a-database-that-the-host-builds-once.md)). No code exists yet.

A store keeps the rows of one concept in a database: a model cache, a checkpoint, a lock lease. The host builds one `Database` for each database, and gives it to each store. The database owns the tables of every store in it: it applies them (or only checks them) once, under one lock, with one policy for the whole database. A store is one class for each concept, and it never names an engine.

```ts
import { DatabaseSync } from 'node:sqlite';

import { SqliteDatabase } from '@zukhruf/database/sqlite';
import { ModelCacheStore } from '@zukhruf/model-middleware';

const database = new SqliteDatabase(new DatabaseSync('cache.db'));
const cache = new ModelCacheStore(database, { table: 'model_cache' });
await cache.get(['a']); // the first operation applies the table, then reads
```

## Use it

Build one database for each database, where the host builds its connection. The engine is named here, and only here.

```ts
import { PostgresDatabase } from '@zukhruf/database/postgres';
import { SqliteDatabase } from '@zukhruf/database/sqlite';
import { SqlServerDatabase } from '@zukhruf/database/sqlserver';

new SqliteDatabase(new DatabaseSync(path));
new PostgresDatabase(new NodePostgresQueryable(pool), { schema: 'app' });
new SqlServerDatabase(new SqlServerDataSource(login), { schema: 'dbo' });
```

Each subpath imports only its own driver library, so a host that builds a `SqliteDatabase` never loads `mssql`, `pg` or `postgres` (#8919).

## Let another process change the tables

A database applies each store's tables by default. A process that must not change them (a staging slot that reads production, a login that may not make tables) gives `migrate: false`. Then the database only checks the tables, and a missing or stale object fails the store's first operation with `SchemaDriftError`.

```ts
const database = new SqlServerDatabase(source, {
  schema: 'dbo',
  migrate: process.env.BACKGROUND_JOBS_STOPPED === undefined,
});
```

The process that may change them (a deploy step, the writer) builds the same stores with `migrate` left at its default, and their first operations apply.

## Use several stores in one transaction

`database.transaction(work)` gives `work` a database bound to the transaction. A store bound to it with `in` runs in that transaction.

```ts
await database.transaction(async (transaction) => {
  await checkpoints.in(transaction).commit(claim, position);
  await outbox.in(transaction).add(message);
});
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
  transaction(
    work: (transaction: SqliteDatabase) => Promise<void>,
  ): Promise<void>;
  provision(
    declaration: SqliteDeclaration,
    options: { readonly rows: Rows },
  ): Promise<void>;
}

// @zukhruf/database/postgres
class PostgresDatabase {
  constructor(
    queryable: PostgresQueryable,
    options: { readonly schema: string; readonly migrate?: boolean },
  );
  readonly engine: 'postgres';
  readonly schema: string;
  readonly queryable: PostgresQueryable;
  transaction(
    work: (transaction: PostgresDatabase) => Promise<void>,
    options?: {
      readonly signal?: AbortSignal;
      readonly isolationLevel?: PostgresIsolationLevel;
    },
  ): Promise<void>;
  provision(
    declaration: PostgresDeclaration,
    options: { readonly rows: Rows; readonly signal?: AbortSignal },
  ): Promise<void>;
}

// @zukhruf/database/sqlserver: SqlServerDatabase, the same shape over SqlServerQueryable and SqlServerDeclaration.

// @zukhruf/database
type Database = SqliteDatabase | PostgresDatabase | SqlServerDatabase; // a store narrows by `engine`
```

`provision` is for store authors: the store calls it before its first statement. A host never calls it.

## What each call does

| Call                                                          | What happens underneath                                                                                                                                                                            |
| ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `new SqliteDatabase(connection)`                              | Nothing runs. The database keeps the connection and an empty map of provisions.                                                                                                                    |
| `new ModelCacheStore(database, { table })`                    | Nothing runs. The store builds its declaration for the engine of `database`.                                                                                                                       |
| first `store.get(keys)`                                       | `database.provision(declaration, { rows: 'keep' })`: with `migrate`, schema-drift's `apply` (its own lock and ledger, ADR 0014 of schema-drift); without, `check`. Then the read.                  |
| a later operation of any store with the same declaration name | The provision is already settled: no query. A failed provision is not kept, so the next operation tries again.                                                                                     |
| `database.transaction(work)`                                  | The transaction of `@zukhruf/sql` (a nested one is a savepoint, sql ADR 0006). `work` gets a database that shares the provisions of its root.                                                      |
| `store.in(transaction)`                                       | A view of the store whose statements run in the transaction. Its provision runs on the root database, outside the transaction: SQL Server full-text DDL cannot run in one (schema-drift ADR 0019). |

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

| Consumer                    | How                                                                                                                                                | Record       |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ |
| `@zukhruf/model-middleware` | `ModelCacheStore(database, { table })` replaces `SqliteModelCacheStore`, `SqlServerModelCacheStore` and `MemoryModelCacheStore`, and adds Postgres | #9063        |
| `@zukhruf/checkpoint`       | `CheckpointStore(database, { name })`                                                                                                              | #9064        |
| deepagents, elt             | their stores                                                                                                                                       | #9065, #9066 |

## Documentation

**Decisions**

- [ADR 0001](./docs/adr/0001-each-engine-is-a-class-on-its-own-subpath-and-takes-the-connection-that-the-host-built.md): each engine is a class on its own subpath, and takes the connection that the host built.
- [ADR 0002](./docs/adr/0002-a-database-provisions-each-declaration-once-at-the-first-operation-of-a-store-and-migrate-false-only-checks.md): a database provisions each declaration once, at the first operation of a store, and `migrate: false` only checks.
- [ADR 0003](./docs/adr/0003-a-transaction-gives-its-work-a-database-bound-to-it-and-a-store-joins-it-with-in.md): a transaction gives its work a database bound to it, and a store joins it with `in`.
