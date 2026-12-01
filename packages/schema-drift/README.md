# @zukhruf/schema-drift

> **Design accepted 2026-12-01: no code yet.** The README, the glossary and the ADRs are the API on paper, which the maintainer approved (backlog #2625).

A package keeps tables, indexes, views and other objects in a database. A later version of the package can declare them otherwise, for example with one more column. The database still stores the objects as the earlier version made them, and the new code fails on them, for example with `column "reloading" does not exist` (elt #2625). This package compares the objects of a database with their **declaration**, and makes the database store them as declared. No person keeps a version number. The industry calls this declarative schema management, and the difference that it finds schema drift (Atlas, Liquibase).

The package that keeps the tables exports their declaration. The host applies it when it chooses: at deploy, at start, or from its own tool. The package itself only checks, when it opens, and throws `SchemaDriftError` when an object is missing or stale ([ADR 0007](./docs/adr/0007-the-package-declares-its-objects-the-host-applies-them-and-the-package-only-checks-when-it-opens.md)).

The package has four entry points. `@zukhruf/schema-drift` has the error and the shared types. `@zukhruf/schema-drift/sqlite`, `@zukhruf/schema-drift/postgres` and `@zukhruf/schema-drift/sqlserver` each have the declaration of one engine ([ADR 0006](./docs/adr/0006-the-package-is-zukhruf-schema-drift-with-one-import-path-for-each-engine-and-sqlite-drift-moves-into-it.md)). `@zukhruf/sqlite-drift` moves into `./sqlite` with no change of behaviour, and goes away with no alias.

The words in these documents have one meaning each. See the glossary in [CONTEXT.md](./CONTEXT.md).

## Use it

```sh
npm install @zukhruf/schema-drift
```

The package that keeps the tables exports their declaration:

```ts
import { PostgresDeclaration } from '@zukhruf/schema-drift/postgres';

export const warehouse = new PostgresDeclaration(
  [
    'CREATE SCHEMA _warehouse',
    `CREATE TABLE _warehouse.extraction_coverage (
       stream text PRIMARY KEY,
       target_schema text NOT NULL,
       reloading boolean NOT NULL DEFAULT false
     )`,
    'CREATE INDEX extraction_coverage_target ON _warehouse.extraction_coverage (target_schema)',
  ],
  { ledgerSchema: '_warehouse' },
);
```

The host applies it, once, when it chooses:

```ts
import { warehouse } from 'elt-postgresql';

await warehouse.apply(session, { rows: 'keep' }); // the host chooses keep or replace
```

The package checks it when it opens, and runs no DDL:

```ts
await warehouse.check(session); // throws SchemaDriftError when an object is missing or stale
```

`session` is a `PostgresSession` that the host writes over its own driver, as for [`@zukhruf/checkpoint`](../checkpoint/README.md#keep-checkpoints-in-postgres-or-sql-server) ([ADR 0015](./docs/adr/0015-the-postgres-and-sql-server-paths-take-a-driver-free-session-a-fourth-copy-of-the-session-ports.md)).

A warehouse that an older elt made with `CREATE TABLE IF NOT EXISTS` has the tables but no ledger rows. `check` names each of its tables as stale. `apply` with `rows: 'keep'` rebuilds each one, keeps the rows of the columns that both shapes have, and writes the ledger rows. After `apply`, `check` passes.

## Declare the objects of a package

- `new <Engine>Declaration(statements, options)` takes one CREATE statement for each declared object, in the order to make them. List a schema before its objects, and a table before the tables and views that refer to it.
- `rows` is `'replace'` or `'keep'`, an option of `apply`. It tells `apply` what to do with the rows of a stale table. The host gives it, because the host knows whether its rows can be made again; `drift` and `check` do not use it. It has no default, so no caller loses rows because it forgot an option.
- On Postgres and SQL Server, the constructor reads the kind and the qualified name of each statement from its head, and refuses a statement that it cannot read ([ADR 0011](./docs/adr/0011-the-constructor-reads-the-kind-and-the-qualified-name-of-each-statement-from-its-head-and-refuses-one-it-cannot-read.md)). Each name carries its schema: `_warehouse.extraction_coverage`, not `extraction_coverage`. An index takes the schema of its table.
- The constructor refuses `IF NOT EXISTS`, as [sqlite-drift ADR 0004](../sqlite/drift/docs/adr/0004-a-statement-owns-the-objects-its-create-makes.md) does: it hides a stale object behind its name.
- The constructor refuses a `CREATE SCHEMA` with `AUTHORIZATION` or with objects in it. The owner and the grants of a schema belong to the host.
- On Postgres and SQL Server, the constructor refuses two functions or two procedures of one qualified name. The package does not declare overloads.
- The SQLite declaration keeps the options of sqlite-drift: `devDatabase` opens the empty database in memory where the statements run once ([ADR 0008](./docs/adr/0008-the-sqlite-path-keeps-the-design-of-sqlite-drift-and-adds-check-and-a-report-of-each-object.md)).

## Find the drift

`drift(database)` on SQLite and `await drift(session)` on Postgres and SQL Server give a report: the drift of the whole declaration, and each object that does not fit.

```ts
const report = await warehouse.drift(session);
// { drift: 'stale',
//   objects: [{ name: '_warehouse.extraction_coverage', kind: 'table', drift: 'stale' }] }
```

- `drift` is `missing` when the database stores none of the objects, `fits` when it stores each one as declared, and `stale` for all other cases.
- `objects` lists each declared object that is missing or stale, in the order of the declaration. It is empty when the drift is `fits`.
- `drift` only reads. It takes no lock and needs no write permission.

**SQLite** compares the text that SQLite stores in `sqlite_schema` with the text of the declaration, made once in the dev database ([sqlite-drift ADR 0001](../sqlite/drift/docs/adr/0001-compare-the-text-that-sqlite-stores.md)). A hand edit of an object is drift.

**Postgres and SQL Server** compare a checksum of each declared statement with the ledger row of its object, in one query ([ADR 0009](./docs/adr/0009-postgres-and-sql-server-compare-a-checksum-of-each-declared-statement-with-a-ledger-row-and-need-no-dev-database.md)):

| Ledger row            | Object in the catalog | Drift     |
| --------------------- | --------------------- | --------- |
| Has the same checksum | Exists                | `fits`    |
| Has another checksum  | Exists                | `stale`   |
| None                  | Exists                | `stale`   |
| Any, or none          | Does not exist        | `missing` |

- The checksum is the SHA-256 of the tokens of the statement. A comment, and a change of the spaces and line breaks between two tokens, is not drift. A change of a string, of a quoted name, of a dollar-quoted body (Postgres), of a `[bracketed]` name or of an `N'…'` string (SQL Server) is drift. A change of case of a word is drift too ([ADR 0010](./docs/adr/0010-a-checksum-covers-the-tokens-of-a-statement-and-comments-and-the-spaces-between-tokens-are-not-drift.md)).
- An object with no ledger row is stale, also when its shape is the declared one. The package cannot know who made it, or from which text. Thus `apply` repairs a database that older code made with `IF NOT EXISTS`.
- A change that a person makes by hand after `apply` is not seen. The ledger row still has the checksum of the declared statement. Liquibase (`MD5SUM`) and Flyway (`validate`) have the same limit. A dropped object is seen: it is missing.

## Check a database when the package opens

`check(database)` on SQLite and `await check(session)` on Postgres and SQL Server run `drift`. When the drift is not `fits`, they throw `SchemaDriftError`, which names each missing or stale object. The next step is to apply the declaration.

```
SchemaDriftError: The database does not store the declaration as declared:
  _warehouse.extraction_coverage (table) is stale.
Apply the declaration.
```

A package calls `check` in its constructor or its `open`. It does not call `apply` ([ADR 0007](./docs/adr/0007-the-package-declares-its-objects-the-host-applies-them-and-the-package-only-checks-when-it-opens.md)).

## Apply a declaration

`apply` makes the database store each object of the declaration as declared. It does nothing when the drift is `fits`. It does not drop an object that the declaration does not name.

**SQLite** keeps the `apply` of sqlite-drift: with `rows: 'replace'`, one stale object replaces the whole declaration; with `rows: 'keep'`, each stale table is rebuilt from its declared text ([sqlite-drift ADR 0002](../sqlite/drift/docs/adr/0002-a-stale-object-replaces-the-whole-declaration.md), [ADR 0003](../sqlite/drift/docs/adr/0003-keep-rows-rebuilds-a-table-and-keeps-its-references.md)).

**Postgres and SQL Server** work only on the stale and the missing objects, in the order of the declaration ([ADR 0012](./docs/adr/0012-keep-rows-rebuilds-a-stale-table-and-replace-drops-and-makes-each-stale-object.md)):

1. `apply` opens one transaction on the session. On SQL Server it runs `SET XACT_ABORT ON` and `BEGIN TRANSACTION`.
2. It takes the lock of the package, which the transaction owns, and reads the ledger again inside the lock ([ADR 0014](./docs/adr/0014-apply-takes-a-lock-that-its-transaction-owns-and-reads-the-ledger-again-inside-it.md)).
3. It makes the ledger table when it is missing, after the declared schemas.
4. It makes each missing object from its statement.
5. It replaces each stale view, function, procedure and index: it drops the object and makes it from its statement. These objects keep no rows.
6. It replaces or rebuilds each stale table, as `rows` says (see below), and each stale sequence.
7. It writes the ledger row of each object that it made, with the checksum of its statement. The rows commit with the objects, or neither does.

A stale schema does not occur: a declared schema has only its name, so it is missing or it fits. `apply` never drops a schema, because a drop takes each object in it.

### Replace the rows

With `rows: 'replace'`, `apply` drops a stale table and makes it from its statement. Its rows are gone.

- A declared table that refers to the replaced table is replaced too, so no kept row refers to a row that is gone.
- A view that depends on the table is dropped first, and made again after it: a declared view from its statement, any other view from its definition that `apply` read before the drop.
- A foreign key of a table that the declaration does not name is made again after the table. When that table has a row that refers to a row that is gone, `apply` fails with the error of the database, and the transaction rolls back.
- A stale sequence is dropped and made from its statement. It starts again.

### Keep the rows

With `rows: 'keep'`, `apply` rebuilds each stale table and keeps its rows. This is the table rebuild of DacFx ([its publish script](https://learn.microsoft.com/en-us/sql/tools/sqlpackage/sqlpackage-publish)), with the old table renamed away first, as SQLite rebuilds a table ([sqlite-drift ADR 0003](../sqlite/drift/docs/adr/0003-keep-rows-rebuilds-a-table-and-keeps-its-references.md)):

1. It reads, from the catalog of the target, the views that depend on the table, the foreign keys that refer to it, and the indexes and triggers on it that the declaration does not name.
2. It drops those views and foreign keys.
3. It renames the stored table to a temporary name, and renames its constraints, its indexes and its owned sequences away too. The declared names are then free.
4. It makes the table from its statement, under its declared name. Each name that the database gives (`<table>_pkey`, `<table>_<column>_seq`) is the name that a new database gives.
5. It copies the columns that both tables have, read from the catalog of the target, by name, in the order of the primary key. It writes the stored values of an identity column: `OVERRIDING SYSTEM VALUE` on Postgres, `SET IDENTITY_INSERT … ON` on SQL Server. It does not copy a column that the database computes (generated, computed, `rowversion`).
6. On Postgres, it sets the sequence of each identity column to the largest copied value (`setval`). SQL Server moves the identity on its own when it inserts a larger value.
7. It drops the old table, and makes again the indexes and triggers of step 1 from their catalog definitions.
8. It makes again the foreign keys and the views of step 1: a declared view from its statement, any other view from its definition. On SQL Server, it runs `sp_refreshview` on each view that is not schema-bound and that refers to the table.

A stale sequence keeps its last value: `apply` reads it, makes the sequence from its statement, and sets the value again.

- A column that only the declaration has gets its default.
- A column that only the stored table has is gone, with its values. The declaration states this intent ([ADR 0013](./docs/adr/0013-a-column-that-the-declaration-drops-loses-its-data-as-the-declaration-states.md)).
- `apply` does not find a renamed column. A new name reads as one column dropped and one column added. To keep the values, copy them with your own SQL before `apply`.
- When a stored row does not fit the declared table (`NOT NULL`, `CHECK`, a foreign key, a type), `apply` fails with the error of the database, and the transaction rolls back.
- The grants, the comments and the row-level security policies of a rebuilt table or a made-again view are gone. The host grants them again after `apply`.

## What each call does in the database

| Call                                                  | What happens underneath                                                                                                                                                                                                                                       |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `new SqliteDeclaration`                               | Runs each statement once in the dev database, and keeps the text that SQLite stores for each declared object.                                                                                                                                                 |
| `new PostgresDeclaration`, `new SqlServerDeclaration` | Reads the kind and the qualified name of each statement from its head, and computes its checksum. Opens no connection.                                                                                                                                        |
| SQLite `drift`, `check`                               | Reads `sqlite_schema` of the target.                                                                                                                                                                                                                          |
| Postgres `drift`, `check`                             | One `SELECT` that joins the declared names and checksums (as parameters) to the catalog (`pg_class`, `pg_proc`, `pg_namespace`) and to the ledger. When the ledger table does not exist (`42P01`), one `SELECT` of the catalog.                               |
| SQL Server `drift`, `check`                           | One `SELECT` that joins the declared names and checksums to `sys.objects`, `sys.indexes`, `sys.schemas`, `sys.sequences` and the ledger. When the ledger table does not exist (error 208), one `SELECT` of the catalog.                                       |
| SQLite `apply`                                        | A savepoint in the caller's transaction, or its own `BEGIN IMMEDIATE`. The steps of sqlite-drift.                                                                                                                                                             |
| Postgres `apply`                                      | `session.transaction`: `pg_advisory_xact_lock(<constant of the package>)`, the ledger read again, then `CREATE`, `DROP`, `ALTER … RENAME`, `INSERT … OVERRIDING SYSTEM VALUE SELECT`, `setval` and the ledger `INSERT … ON CONFLICT`.                         |
| SQL Server `apply`                                    | `session.transaction` with `SET XACT_ABORT ON`: `sp_getapplock N'@zukhruf/schema-drift', 'Exclusive', @LockOwner = 'Transaction'`, the ledger read again, then `CREATE`, `DROP`, `sp_rename`, `SET IDENTITY_INSERT`, `sp_refreshview` and the ledger `MERGE`. |

## The ledger

On Postgres and SQL Server, `apply` keeps one row for each declared object that it made, in the table `zukhruf_schema_drift` ([ADR 0009](./docs/adr/0009-postgres-and-sql-server-compare-a-checksum-of-each-declared-statement-with-a-ledger-row-and-need-no-dev-database.md)).

| Column       | Postgres      | SQL Server      | Holds                                          |
| ------------ | ------------- | --------------- | ---------------------------------------------- |
| `name`       | `text`        | `nvarchar(400)` | The qualified name of the object.              |
| `kind`       | `text`        | `nvarchar(20)`  | `table`, `index`, `view`, and the other kinds. |
| `checksum`   | `text`        | `char(64)`      | The SHA-256 of the tokens, in hex.             |
| `applied_at` | `timestamptz` | `datetime2`     | When `apply` wrote the row.                    |

The key is `(kind, name)`. The table lives in the schema that `ledgerSchema` names: `public` on Postgres and `dbo` on SQL Server when there is no `ledgerSchema`. The package that exports the declaration names the schema, usually the schema of its own objects, so the host needs no grant on `public`. Two declarations can share one ledger table, because each row has the qualified name of its object.

## Errors

| Error                                                   | When                                                                                                                                                                                                                                                                   |
| ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SchemaDriftError`                                      | `check` found an object that is missing or stale. `objects` lists each one with its name, kind and drift. Apply the declaration ([ADR 0016](./docs/adr/0016-the-package-owns-one-error-class-schemadrifterror-and-every-other-error-is-the-error-of-the-database.md)). |
| `A statement of a declaration must start with CREATE …` | The Postgres or SQL Server constructor cannot read the kind and the name from the head of a statement.                                                                                                                                                                 |
| `A declared object needs a schema in its name: …`       | The Postgres or SQL Server constructor found a name with no schema.                                                                                                                                                                                                    |
| `A declaration does not use IF NOT EXISTS: …`           | A constructor found `IF NOT EXISTS`. On SQLite, the message of sqlite-drift: `An element of a declaration makes one object. …`.                                                                                                                                        |
| `A declared schema has only its name: …`                | A `CREATE SCHEMA` has `AUTHORIZATION` or objects in it.                                                                                                                                                                                                                |
| `A declaration names each object once: …`               | Two statements make objects of one kind and one qualified name, also two overloads of one function.                                                                                                                                                                    |
| The errors of sqlite-drift                              | The SQLite path, as in the [sqlite-drift README](../sqlite/drift/README.md#errors).                                                                                                                                                                                    |
| The error of the database                               | `apply` fails on a statement, a copy, a foreign key or a lock. The transaction rolls back, and the database stays as it was. The package does not wrap it.                                                                                                             |

## What the package does not do

- **It keeps no migration files and no history of versions.** The declaration is the one source of the shape. The ledger has one row for each object, not one for each change.
- **It does not find a rename.** A renamed table or column is one object or column dropped and one made. Copy the values yourself before `apply`.
- **It does not change data.** It runs no data migration and writes no seed rows. A host writes them after `apply`.
- **It does not change an object in place.** It does no `ALTER` for each difference, as Atlas, pg-schema-diff, EF Core and Prisma do. A diff needs a dev database or a reader of the catalog that knows every clause of every engine ([ADR 0009](./docs/adr/0009-postgres-and-sql-server-compare-a-checksum-of-each-declared-statement-with-a-ledger-row-and-need-no-dev-database.md)).
- **It does not change objects online.** It runs in one transaction, so it does no `CREATE INDEX CONCURRENTLY` and no online rebuild. A rebuild locks the table until the commit.
- **It does not see a hand edit on Postgres or SQL Server.** It sees only the checksum of the statement that it applied.
- **It does not drop an object that the declaration does not name.** A removed statement leaves its object and its ledger row. Drop them with your own SQL.
- **It does not keep grants, comments or policies.** The host grants again after `apply`.
- **It does not support MySQL or MariaDB yet.**

What is in the package now, what comes later, and what never comes:

| Now                                                                                                                                                                                                            | Later                                                                                                             | Never                                                                                |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| Tables, indexes, views, sequences, functions, procedures and schemas on SQLite, Postgres and SQL Server (SQLite: also virtual tables and triggers). `drift`, `check`, `apply`. `rows: 'replace'` and `'keep'`. | Triggers, materialized views, types and enums, policies and grants on Postgres and SQL Server. MySQL and MariaDB. | Migration files. Renames. `ALTER` for each difference. A dev database in production. |

## Who uses it

Nothing uses it yet. These moves follow the release, each with its backlog item.

| Consumer                                                                                            | How                                                                                                                                                                                                           | Record                             |
| --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- |
| The importers of `@zukhruf/sqlite-drift`                                                            | 29 files move to `@zukhruf/schema-drift/sqlite`: zukhruf 5, elt 10, context-compiler 6, deepagents 8. `Declaration` becomes `SqliteDeclaration`, and `drift(...)` gives a report in place of a string.        | ADR 0006                           |
| `@zukhruf/checkpoint`                                                                               | Each of its three stores exports its declaration. `SqliteCheckpointStore` and the `open` of the Postgres and SQL Server stores only check. This supersedes checkpoint ADR 0011's "Async open() creates them". | checkpoint ADR 0011, backlog #2625 |
| elt-postgresql                                                                                      | Exports the `warehouse` declaration of its fixed tables, views, functions, sequences and schemas. The hosts apply it at start.                                                                                | #2625                              |
| zukhruf SQLite packages (embeddings, event-detection, sqlite-notify, sqlite-queue, embedding-cache) | Export their declarations and only check when they open.                                                                                                                                                      | #6874                              |
| `@zukhruf/mutex` database lock stores                                                               | A named error when the host has not made the objects of the store.                                                                                                                                            | #6875                              |
| elt-sqlite, elt-sqlserver, the vectorizer keyword indexes                                           | Declare and export their fixed tables. The hosts apply.                                                                                                                                                       | #6877                              |
| deepagents stores                                                                                   | Export their declarations and only check when they open.                                                                                                                                                      | #6878                              |
| context-compiler hosts                                                                              | Apply the declarations of the stores that they use.                                                                                                                                                           | #6879                              |

## The same concepts in other systems

| Concept                                     | Other systems                                                                                                                                                                                                                                                                                                   |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Schema drift, declarative schema management | [Atlas](https://atlasgo.io/concepts/declarative-vs-versioned) (`schema apply`), Liquibase (drift reports), Prisma `db push`, Drizzle Kit `push`, DacFx and SqlPackage `Publish`.                                                                                                                                |
| A checksum of each applied unit             | Liquibase `DATABASECHANGELOG.MD5SUM` for each changeset (`CheckSum.java:85-90`, `StandardChangeLogHistoryService.java:553`). Flyway's `checksum` column and `validate` ("Migration checksum mismatch", `ValidateVerbExtension.java:269`).                                                                       |
| The host applies, the package checks        | Spring Batch `spring.batch.jdbc.initialize-schema=never`, Django `migrate`, Hangfire `PrepareSchemaIfNecessary = false`, pg-boss `migrate: false`, Temporal's check of the schema version at start. `@zukhruf/mutex`'s lock stores already run no DDL.                                                          |
| A lock around apply only                    | Flyway `pg_try_advisory_xact_lock` (`PostgreSQLAdvisoryLockTemplate.java:101`) and `sp_getapplock` (`SQLServerApplicationLockTemplate.java:66`), EF Core 9 `sp_getapplock '__EFMigrationsLock'` (`SqlServerHistoryRepository.cs:169`), golang-migrate `pg_advisory_lock` (`database/postgres/postgres.go:241`). |
| Rebuild a table and keep its rows           | DacFx: `CREATE TABLE tmp_ms_xx_<t>`, `SET IDENTITY_INSERT ON`, `INSERT … SELECT … ORDER BY` the key, `DROP TABLE`, `sp_rename`, in one transaction with `SET XACT_ABORT ON`. SQLite's 12 steps of "Making Other Kinds Of Table Schema Changes".                                                                 |
| Block a change that loses data              | DacFx `BlockOnPossibleDataLoss`, Atlas lint (destructive changes), Prisma `db push --accept-data-loss`. This package does not block ([ADR 0013](./docs/adr/0013-a-column-that-the-declaration-drops-loses-its-data-as-the-declaration-states.md)).                                                              |
| Dev database                                | Atlas's dev database, Prisma's shadow database. Only the SQLite path has one, in memory.                                                                                                                                                                                                                        |

No package on npm does this work. Each candidate of the search on 2026-12-01 fails one requirement:

| Package                             | Why it does not fit                                                                                                            |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `@supabase/pg-delta` 1.0.0-alpha.61 | No stable release. It diffs against a shadow database.                                                                         |
| `@pgkit/migra` 0.6.1                | Last release 2025-08. It does not pin `search_path`, so its output depends on the session. It diffs against a second database. |
| `extract-pg-schema` 5.9.0           | It opens its own `pg` connection, and it reads a model for code generation. It does not compare.                               |
| pg-schema-diff                      | Go. It diffs against a temporary database.                                                                                     |
| DacFx and SqlPackage                | .NET.                                                                                                                          |
| Atlas                               | Go. SQL Server needs Atlas Pro.                                                                                                |

## API

```ts
// @zukhruf/schema-drift

/** How a database stores the objects of a declaration: none of them, each one as declared, or anything else. */
export type Drift = 'missing' | 'stale' | 'fits';

/** What apply does with the rows of a stale table. It has no default. */
export type Rows = 'replace' | 'keep';

export type ObjectKind =
  | 'table'
  | 'virtual table' // SQLite only
  | 'trigger' // SQLite only, for now
  | 'index'
  | 'view'
  | 'sequence'
  | 'function'
  | 'procedure'
  | 'schema';

/** One declared object that does not fit. */
export type DriftedObject = {
  /** Qualified on Postgres and SQL Server: '_warehouse.extraction_coverage'. An index on SQL Server: 'dbo.runs.runs_by_name'. */
  readonly name: string;
  readonly kind: ObjectKind;
  readonly drift: 'missing' | 'stale';
};

export type DriftReport = {
  readonly drift: Drift;
  /** Each missing or stale object, in the order of the declaration. Empty when drift is 'fits'. */
  readonly objects: readonly DriftedObject[];
};

/** check found an object that is missing or stale. The next step: apply the declaration. */
export class SchemaDriftError extends Error {
  readonly objects: readonly DriftedObject[];
}
```

```ts
// @zukhruf/schema-drift/sqlite
import type { DatabaseSync } from 'node:sqlite';

export class SqliteDeclaration {
  /** devDatabase opens the empty database in memory. The declaration closes it. */
  constructor(
    statements: readonly string[],
    options?: { readonly devDatabase?: () => DatabaseSync },
  );
  drift(database: DatabaseSync): DriftReport;
  /** Throws SchemaDriftError when the drift is not 'fits'. */
  check(database: DatabaseSync): void;
  /** The host chooses rows when it applies. It has no default. */
  apply(database: DatabaseSync, options: { readonly rows: Rows }): void;
}
```

```ts
// @zukhruf/schema-drift/postgres

export type SignalOption = { readonly signal?: AbortSignal };

/**
 * The port through which the declaration sends its SQL: the host writes it
 * over its own driver. The parameters are positional, `$1` for the first.
 * `transaction(work)` runs the work on one connection in one transaction.
 * A copy of the PostgresSession of @zukhruf/checkpoint (docs/copied-session-ports.md).
 */
export type PostgresSession = {
  query(
    sql: string,
    parameters: readonly unknown[],
    options?: SignalOption,
  ): Promise<readonly Record<string, unknown>[]>;
  transaction(work: (session: PostgresSession) => Promise<void>): Promise<void>;
};

export class PostgresDeclaration {
  /** ledgerSchema is the schema of the ledger table. Default: 'public'. */
  constructor(
    statements: readonly string[],
    options?: { readonly ledgerSchema?: string },
  );
  drift(session: PostgresSession): Promise<DriftReport>;
  /** Throws SchemaDriftError when the drift is not 'fits'. */
  check(session: PostgresSession): Promise<void>;
  /** The host chooses rows when it applies. It has no default. */
  apply(
    session: PostgresSession,
    options: { readonly rows: Rows },
  ): Promise<void>;
}
```

```ts
// @zukhruf/schema-drift/sqlserver

export type SignalOption = { readonly signal?: AbortSignal };

/**
 * The port through which the declaration sends its SQL: the host writes it
 * over its own driver. The parameters are named, `@p0` for the key `p0`.
 * `transaction(work)` runs the work on one connection in one transaction.
 * A copy of the SqlServerSession of @zukhruf/checkpoint (docs/copied-session-ports.md).
 */
export type SqlServerSession = {
  query(
    sql: string,
    parameters: Readonly<Record<string, unknown>>,
    options?: SignalOption,
  ): Promise<readonly Record<string, unknown>[]>;
  transaction(
    work: (session: SqlServerSession) => Promise<void>,
  ): Promise<void>;
};

export class SqlServerDeclaration {
  /** ledgerSchema is the schema of the ledger table. Default: 'dbo'. */
  constructor(
    statements: readonly string[],
    options?: { readonly ledgerSchema?: string },
  );
  drift(session: SqlServerSession): Promise<DriftReport>;
  /** Throws SchemaDriftError when the drift is not 'fits'. */
  check(session: SqlServerSession): Promise<void>;
  /** The host chooses rows when it applies. It has no default. */
  apply(
    session: SqlServerSession,
    options: { readonly rows: Rows },
  ): Promise<void>;
}
```

## Documentation

**Decisions**

ADRs 0001 to 0005 are the decisions of `@zukhruf/sqlite-drift`. They move into `docs/adr` of this package with their numbers in the build step. Until then, the links go to `packages/sqlite/drift`.

- [ADR 0001](../sqlite/drift/docs/adr/0001-compare-the-text-that-sqlite-stores.md): compare the text that SQLite stores.
- [ADR 0002](../sqlite/drift/docs/adr/0002-a-stale-object-replaces-the-whole-declaration.md): a stale object replaces the whole declaration.
- [ADR 0003](../sqlite/drift/docs/adr/0003-keep-rows-rebuilds-a-table-and-keeps-its-references.md): keep rows rebuilds a table and keeps its references.
- [ADR 0004](../sqlite/drift/docs/adr/0004-a-statement-owns-the-objects-its-create-makes.md): a statement owns the objects its CREATE makes.
- [ADR 0005](../sqlite/drift/docs/adr/0005-the-caller-can-give-the-dev-database.md): the caller can give the dev database.
- [ADR 0006](./docs/adr/0006-the-package-is-zukhruf-schema-drift-with-one-import-path-for-each-engine-and-sqlite-drift-moves-into-it.md): the package is `@zukhruf/schema-drift`, with one import path for each engine, and sqlite-drift moves into it.
- [ADR 0007](./docs/adr/0007-the-package-declares-its-objects-the-host-applies-them-and-the-package-only-checks-when-it-opens.md): the package declares its objects, the host applies them, and the package only checks when it opens.
- [ADR 0008](./docs/adr/0008-the-sqlite-path-keeps-the-design-of-sqlite-drift-and-adds-check-and-a-report-of-each-object.md): the SQLite path keeps the design of sqlite-drift, and adds check and a report of each object.
- [ADR 0009](./docs/adr/0009-postgres-and-sql-server-compare-a-checksum-of-each-declared-statement-with-a-ledger-row-and-need-no-dev-database.md): Postgres and SQL Server compare a checksum of each declared statement with a ledger row, and need no dev database.
- [ADR 0010](./docs/adr/0010-a-checksum-covers-the-tokens-of-a-statement-and-comments-and-the-spaces-between-tokens-are-not-drift.md): a checksum covers the tokens of a statement, and comments and the spaces between tokens are not drift.
- [ADR 0011](./docs/adr/0011-the-constructor-reads-the-kind-and-the-qualified-name-of-each-statement-from-its-head-and-refuses-one-it-cannot-read.md): the constructor reads the kind and the qualified name of each statement from its head, and refuses one it cannot read.
- [ADR 0012](./docs/adr/0012-keep-rows-rebuilds-a-stale-table-and-replace-drops-and-makes-each-stale-object.md): keep rows rebuilds a stale table, and replace drops and makes each stale object.
- [ADR 0013](./docs/adr/0013-a-column-that-the-declaration-drops-loses-its-data-as-the-declaration-states.md): a column that the declaration drops loses its data, as the declaration states.
- [ADR 0014](./docs/adr/0014-apply-takes-a-lock-that-its-transaction-owns-and-reads-the-ledger-again-inside-it.md): apply takes a lock that its transaction owns, and reads the ledger again inside it.
- [ADR 0015](./docs/adr/0015-the-postgres-and-sql-server-paths-take-a-driver-free-session-a-fourth-copy-of-the-session-ports.md): the Postgres and SQL Server paths take a driver-free session, a fourth copy of the session ports.
- [ADR 0016](./docs/adr/0016-the-package-owns-one-error-class-schemadrifterror-and-every-other-error-is-the-error-of-the-database.md): the package owns one error class, `SchemaDriftError`, and every other error is the error of the database.
