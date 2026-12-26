# @zukhruf/schema-drift

> **Design accepted 2026-12-01.** The root entry point, `./sqlite`, `./postgres` and `./sqlserver` are built (backlog #2625).

A package keeps tables, indexes, views and other objects in a database. A later version of the package can declare them otherwise, for example with one more column. The database still stores the objects as the earlier version made them, and the new code fails on them, for example with `column "reloading" does not exist` (elt #2625). This package compares the objects of a database with their **declaration**, and makes the database store them as declared. No person keeps a version number. The industry calls this declarative schema management, and the difference that it finds schema drift (Atlas, Liquibase).

A store gives its declaration to `@zukhruf/database`, which applies it (or, with `migrate: false`, only checks it) once, at the store's first operation, and throws `SchemaDriftError` when an object is missing or stale ([root ADR 0016](../../docs/adr/0016-a-store-is-one-class-for-each-concept-over-a-database-that-the-host-builds-once.md); it supersedes [ADR 0007](./docs/adr/0007-the-package-declares-its-objects-the-host-applies-them-and-the-package-only-checks-when-it-opens.md) for the stores). A host applies a declaration itself only for data that it owns, such as elt's warehouse, as below.

The package has four entry points. `@zukhruf/schema-drift` has the shared types, and it alone has the error. `@zukhruf/schema-drift/sqlite`, `@zukhruf/schema-drift/postgres` and `@zukhruf/schema-drift/sqlserver` each have the declaration of one engine and the same shared types ([ADR 0006](./docs/adr/0006-the-package-is-zukhruf-schema-drift-with-one-import-path-for-each-engine-and-sqlite-drift-moves-into-it.md)). `@zukhruf/sqlite-drift` moves into `./sqlite` with no change of behaviour, and goes away with no alias.

The words in these documents have one meaning each. See the glossary in [CONTEXT.md](./CONTEXT.md).

## Use it

```sh
npm install @zukhruf/schema-drift
```

`@zukhruf/schema-drift/sqlserver` runs on the host's mssql, an optional peer: install `mssql` beside the package to use it.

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
  { name: '@acme/warehouse', ledgerSchema: '_warehouse' },
);
```

A host that owns the data, such as elt's warehouse, applies it once, when it chooses:

```ts
import { warehouse } from 'elt-postgresql';

await warehouse.apply(queryable, { rows: 'keep' }); // the host chooses keep or replace
```

Code that may not change the database checks it, and runs no DDL:

```ts
await warehouse.check(queryable); // throws SchemaDriftError when an object is missing or stale
```

`queryable` is a `PostgresQueryable`, the port of [`@zukhruf/sql`](../sql/README.md), as for [`@zukhruf/checkpoint`](../checkpoint/README.md#keep-checkpoints-in-postgres-or-sql-server). `drift` and `check` take only its `query`.

A warehouse that an older elt made with `CREATE TABLE IF NOT EXISTS` has the tables but no ledger rows. `check` names each of its tables as stale. `apply` with `rows: 'keep'` rebuilds each one, keeps the rows of the columns that both shapes have, and writes the ledger rows. After `apply`, `check` passes.

## Declare the objects of a package

- `new <Engine>Declaration(statements, options)` takes one CREATE statement for each declared object, in the order to make them. List a schema before its objects, and a table before the tables and views that refer to it.
- `name` is required on every engine: `'<npm package>/<declaration>'`, such as `'@zukhruf/checkpoint/postgres'`. The package gives it, never the host, so it is the same on every host and every deploy. It owns each object of the declaration in the ledger; see [Own the objects](#own-the-objects). A factory whose declarations can share one ledger folds its parameter in: `` `@zukhruf/model-middleware/sqlserver:${table}` ``. A JavaScript caller that gives no name or an empty one gets `TypeError`. SQLite and Postgres take a name of any length. On SQL Server a name of more than 400 characters gets `RangeError`, because the ledger keeps the name in a column of that size ([The ledger](#the-ledger)).
- `rows` is `'replace'` or `'keep'`, an option of `apply`. It tells `apply` what to do with the rows of a stale table. The host gives it, because the host knows whether its rows can be made again; `drift` and `check` do not use it. It has no default, so no caller loses rows because it forgot an option.
- On Postgres and SQL Server, the constructor reads the kind and the qualified name of each statement from its head, and refuses a statement that it cannot read ([ADR 0011](./docs/adr/0011-the-constructor-reads-the-kind-and-the-qualified-name-of-each-statement-from-its-head-and-refuses-one-it-cannot-read.md)). Each name carries its schema: `_warehouse.extraction_coverage`, not `extraction_coverage`. An index takes the schema of its table. Two SQL Server kinds are the exceptions: a full-text catalog has no schema (`docs_catalog`; the constructor refuses one with a schema), and a full-text index is named by its table (`app.docs`).
- The constructor refuses `IF NOT EXISTS`, as [sqlite-drift ADR 0004](./docs/adr/0004-a-statement-owns-the-objects-its-create-makes.md) does: it hides a stale object behind its name.
- The constructor refuses a `CREATE SCHEMA` with `AUTHORIZATION` or with objects in it. The owner and the grants of a schema belong to the host.
- On Postgres and SQL Server, the constructor refuses two functions or two procedures of one qualified name. The package does not declare overloads.
- On Postgres and SQL Server, an element can declare a DML trigger on a table or a view that an earlier statement makes. See [Declare a trigger](#declare-a-trigger).
- On Postgres, an element can also be `COMMENT ON <kind> <name> IS '<text>'`, which describes an object that an earlier statement makes. See [Describe the objects](#describe-the-objects) ([ADR 0017](./docs/adr/0017-a-postgres-declaration-describes-its-objects-with-comment-statements-each-with-a-ledger-row-of-its-own.md)).
- The SQLite constructor keeps the `devDatabase` option of sqlite-drift, beside `name`: it opens the empty database in memory where the statements run once. `apply` can call it again ([Keep the rows on SQLite](#keep-the-rows-on-sqlite)), so it must open a new empty database at each call. `rows` moved from the constructor of sqlite-drift to `apply(database, { rows })` ([ADR 0007](./docs/adr/0007-the-package-declares-its-objects-the-host-applies-them-and-the-package-only-checks-when-it-opens.md), [ADR 0008](./docs/adr/0008-the-sqlite-path-keeps-the-design-of-sqlite-drift-and-adds-check-and-a-report-of-each-object.md)).

### Declare a trigger

A declaration of Postgres or SQL Server declares a DML trigger with its `CREATE TRIGGER` statement ([ADR 0011](./docs/adr/0011-the-constructor-reads-the-kind-and-the-qualified-name-of-each-statement-from-its-head-and-refuses-one-it-cannot-read.md)):

|                                   | Postgres                                                                                                                                                                                   | SQL Server                                                                                                                   |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| Statement                         | `CREATE [OR REPLACE] [CONSTRAINT] TRIGGER <name> … ON <schema>.<table or view> …`, `FOR EACH ROW` or `FOR EACH STATEMENT`, with `REFERENCING`, `WHEN` and `UPDATE OF` as Postgres has them | `CREATE [OR ALTER] TRIGGER <schema>.<name> ON <schema>.<table or view> … AS <body>`; the body may hold statements of its own |
| Name in the report and the ledger | `<schema>.<table>.<trigger>`: the trigger takes the schema of its table, and its name is unique only in that table                                                                         | `<schema>.<trigger>`: the name is unique in its schema                                                                       |
| Refused                           | A schema in the trigger name; `CONSTRAINT` with `OR REPLACE`; `COMMENT ON TRIGGER`                                                                                                         | A name with no schema; a schema other than the table's (error 2108 at `apply` otherwise); `ON DATABASE` and `ON ALL SERVER`  |

- A trigger comes after the statement that makes its table or view. On Postgres it comes after the declared function that it executes too, when its head names that function with its schema. The constructor refuses another order, so `apply` makes the table and the function first.
- `drift` reads `pg_trigger` (an internal trigger is never a declared one) or `sys.triggers` on the declared table. A trigger is missing when the catalog does not list it, and stale when its statement changed or when it is disabled: its statement makes it enabled, as sqlpackage counts the state as a difference (`IgnoreDmlTriggerState=False`). `apply` drops a stale trigger and makes it from its statement.
- The checksum covers each token of the statement: the timing, the events, `REFERENCING`, `FOR EACH`, `WHEN`, the function and its arguments, the body. It does not cover the body of the function, which is its own declared object, or the firing order (`sp_settriggerorder`).
- `apply` drops each trigger on a declared table or view that the declaration does not declare, as sqlpackage's `DropDmlTriggersNotInSource` does. A trigger on a table or a view that the declaration does not name stays. See [Apply a declaration](#apply-a-declaration).

## Find the drift

`drift(database)` on SQLite and `await drift(queryable)` on Postgres and SQL Server give a report: the drift of the whole declaration, each object that does not fit, and each leftover.

```ts
const report = await warehouse.drift(queryable);
// { drift: 'stale',
//   objects: [
//     { name: '_warehouse.extraction_coverage', kind: 'table', drift: 'stale' },
//     { name: '_warehouse.extraction_coverage_target', kind: 'index', drift: 'missing' } ],
//   leftovers: [] }
```

- `drift` is `missing` when the database stores none of the objects, `fits` when it stores each one as declared, and `stale` for all other cases.
- `objects` lists each declared object that is missing or stale, in the order of the declaration. It is empty when the drift is `fits`.
- `leftovers` lists each object that the ledger says the `name` owns, that the declaration no longer names, and that the database still stores: `{ name, kind }`, by kind, then name (#7155). The next `apply` drops each one, or refuses a table with rows under `rows: 'keep'` ([Own the objects](#own-the-objects)). `terraform plan` lists "to destroy" apart from "to change" the same way.
- A leftover does not change `drift`, which is about the declared objects only. `check` does not throw for a leftover, and `SchemaDriftError` never carries one: a leftover breaks no query of the package, and `check` runs in processes that never apply ([ADR 0007](./docs/adr/0007-the-package-declares-its-objects-the-host-applies-them-and-the-package-only-checks-when-it-opens.md)).
- An index or a trigger on a declared table that no ledger row of the `name` owns is not a leftover, though `apply` drops it ([Apply a declaration](#apply-a-declaration)). An object whose ledger row stays but that the database no longer stores is not a leftover either: `apply` only deletes its row. A schema and a Postgres object comment are never leftovers.
- On Postgres and SQL Server, `drift` reads the leftovers in its one query. A ledger that a version before the `owner` column wrote gives no leftovers.
- `drift` only reads. It takes no lock and needs no write permission.

**SQLite** compares the text that SQLite stores in `sqlite_schema` with the text of the declaration, made once in the dev database ([sqlite-drift ADR 0001](./docs/adr/0001-compare-the-text-that-sqlite-stores.md)). A hand edit of an object is drift.

**Postgres and SQL Server** compare a checksum of each declared statement with the ledger row of its object, in one query ([ADR 0009](./docs/adr/0009-postgres-and-sql-server-compare-a-checksum-of-each-declared-statement-with-a-ledger-row-and-need-no-dev-database.md)):

| Ledger row            | Object in the catalog | Drift     |
| --------------------- | --------------------- | --------- |
| Has the same checksum | Exists                | `fits`    |
| Has another checksum  | Exists                | `stale`   |
| None                  | Exists                | `stale`   |
| Any, or none          | Does not exist        | `missing` |

- The checksum is the SHA-256 of the tokens of the statement. A comment, and a change of the spaces and line breaks between two tokens, is not drift. A change of a string, of a quoted name, of a dollar-quoted body (Postgres), of a `[bracketed]` name or of an `N'…'` string (SQL Server) is drift. A change of case of a word is drift too ([ADR 0010](./docs/adr/0010-a-checksum-covers-the-tokens-of-a-statement-and-comments-and-the-spaces-between-tokens-are-not-drift.md)).
- A declared schema fits when it exists, with or without a ledger row: its statement holds only its name.
- An object with no ledger row is stale, also when its shape is the declared one. The package cannot know who made it, or from which text. Thus `apply` repairs a database that older code made with `IF NOT EXISTS`.
- A change that a person makes by hand after `apply` is not seen. The ledger row still has the checksum of the declared statement. Liquibase (`MD5SUM`) and Flyway (`validate`) have the same limit. A dropped object is seen: it is missing.

## Check a database when the package opens

`check(database)` on SQLite and `await check(queryable)` on Postgres and SQL Server run `drift`. On Postgres and SQL Server, `drift` and `check` need only the `query` of the queryable; `apply` also needs its `transaction`. When the drift is not `fits`, they throw `SchemaDriftError`, which names each missing or stale object. The next step is to apply the declaration. A leftover does not make them throw.

```
SchemaDriftError: The database does not store the declaration as declared:
  _warehouse.extraction_coverage (table) is stale.
  _warehouse.extraction_coverage_target (index) is missing.
Apply the declaration.
```

A store calls neither `check` nor `apply`: it gives its declaration to the `provision()` of the `@zukhruf/database` it takes, which applies it, or with `migrate: false` only checks it, at the store's first operation ([root ADR 0016](../../docs/adr/0016-a-store-is-one-class-for-each-concept-over-a-database-that-the-host-builds-once.md), which supersedes [ADR 0007](./docs/adr/0007-the-package-declares-its-objects-the-host-applies-them-and-the-package-only-checks-when-it-opens.md)).

## Apply a declaration

`apply` makes the database store each object of the declaration as declared. It drops each index on a declared table that the declaration does not name, with each `rows` option, as sqlpackage (`DropIndexesNotInSource`), Atlas and Prisma drop them. It drops each trigger that the declaration does not declare on a declared table, and on Postgres and SQL Server on a declared view too, as sqlpackage's `DropDmlTriggersNotInSource` does. A Postgres internal trigger (of a foreign key or a deferrable constraint) and the copy of a trigger on a partition stay, and so do a SQL Server trigger that SQL Server ships (`is_ms_shipped`) and a database or server DDL trigger. An index that the `CREATE TABLE` makes (a primary key, a unique constraint, an `INDEX` that a SQL Server `CREATE TABLE` names) is the table's own and stays. To keep an index or a trigger of its own on a declared table, a host declares it in a declaration that composes the package's ([ADR 0002](./docs/adr/0002-a-stale-object-replaces-the-whole-declaration.md)); on Postgres and SQL Server, an index whose ledger row another declaration owns stays too. `apply` also drops each object that its declaration's `name` owns and no longer names ([Own the objects](#own-the-objects)). An object that no ledger row of the declaration owns stays: on a table that the declaration does not name, and a view or a table that the declaration does not name. `apply` does nothing more when the drift is `fits` and nothing is left to drop. `drift` lists the objects that the `name` owns and that `apply` would drop as `leftovers`, but not an index or a trigger that no ledger row of the `name` owns.

**SQLite** keeps the `apply` of sqlite-drift: with `rows: 'replace'`, one stale object replaces the whole declaration; with `rows: 'keep'`, each stale table is rebuilt from its declared text ([sqlite-drift ADR 0002](./docs/adr/0002-a-stale-object-replaces-the-whole-declaration.md), [ADR 0003](./docs/adr/0003-keep-rows-rebuilds-a-table-and-keeps-its-references.md)). It also keeps a ledger of the owners. See [Apply on SQLite](#apply-on-sqlite).

**Postgres and SQL Server** work only on the stale and the missing objects, in the order of the declaration ([ADR 0012](./docs/adr/0012-keep-rows-rebuilds-a-stale-table-and-replace-drops-and-makes-each-stale-object.md)):

0. On SQL Server only, before the transaction: it reads the drift (one query, so `apply` on a fitting database sends 5 queries), then drops each stale or leftover full-text index and catalog of its `name`, each in one statement under a session lock that `TRY`/`CATCH` releases. Full-text DDL fails inside a transaction (574; [ADR 0019](./docs/adr/0019-sql-server-full-text-ddl-runs-outside-the-transaction-of-apply-each-statement-under-a-session-lock-that-it-releases-itself.md)).
1. `apply` opens one transaction on the queryable. On SQL Server it runs `SET XACT_ABORT ON` and `BEGIN TRANSACTION`.
2. It takes the lock of the package, which the transaction owns, and reads the ledger again inside the lock ([ADR 0014](./docs/adr/0014-apply-takes-a-lock-that-its-transaction-owns-and-reads-the-ledger-again-inside-it.md)).
3. It adds the `owner` column to a ledger that a version before it wrote, and refuses, before any change, a declared object other than a schema whose ledger row another `name` owns.
4. In one statement, it deletes the ledger rows that its `name` owns and the declaration no longer names, and sets its `name` on each row of a declared object that has no owner. With `rows: 'keep'`, a removed table with rows makes it refuse first. It drops each removed trigger, view and index, and on Postgres each removed comment. A removed table whose name a declared object takes drops here too.
5. It drops each index on a declared table and each trigger on a declared table or view that the declaration does not name and that no other `name` owns.
6. It makes the ledger table when it is missing, after the declared schemas.
7. It makes each missing object from its statement.
8. It replaces each stale view, function, procedure, index and trigger: it drops the object and makes it from its statement. These objects keep no rows. The views that read a stale view or call a stale function are dropped first and made again after ([ADR 0018](./docs/adr/0018-a-stale-function-is-replaced-with-the-views-that-call-it.md)). A declared trigger that `apply` drops with its table, its view or the function that it executes is made again from its statement at its own place in the declaration, after what it needs.
9. It replaces or rebuilds each stale table, as `rows` says (see below), and each stale sequence.
10. On Postgres, it runs the `COMMENT` statement of each missing or stale object comment, and of each comment whose object it made.
11. It drops each other removed table, then the removed functions, procedures and sequences, also when nothing drifted. A declared table that no longer refers to a removed table was rebuilt or replaced first, so its old foreign key does not block the drop (#7156). On SQL Server, step 12 comes before this step.
12. It writes the ledger row of each object and each object comment that it made, with the checksum of its statement and its `name` as the owner. The rows commit with the objects, or neither does.
13. On SQL Server only, after the commit: it reads again, and makes each missing or stale full-text catalog, then each full-text index, each with its ledger row in one statement under the same kind of session lock. A table that step 9 rebuilt lost its full-text index, and this step makes it again ([ADR 0019](./docs/adr/0019-sql-server-full-text-ddl-runs-outside-the-transaction-of-apply-each-statement-under-a-session-lock-that-it-releases-itself.md)).

A stale schema does not occur: a declared schema has only its name, so it is missing or it fits. `apply` never drops a schema, because a drop takes each object in it.

### Replace the rows

With `rows: 'replace'`, `apply` drops a stale table and makes it from its statement. Its rows are gone.

- A declared table that refers to the replaced table is replaced too, so no kept row refers to a row that is gone.
- A view that depends on the table is dropped first, and made again after it: a declared view from its statement, any other view from its definition that `apply` read before the drop.
- A declared index on the table is made from its statement. An index that the declaration does not name was dropped before, and is not made again. A declared trigger on the table is made from its statement at its own place in the declaration. A trigger that the declaration does not declare was dropped before, and is not made again.
- A foreign key of a table that the declaration does not name is made again after the table. When that table has a row that refers to a row that is gone, `apply` fails with the error of the database, and the transaction rolls back.
- A stale sequence is dropped and made from its statement. It starts again.
- A stale function is dropped after the views that call it, and the views that read those. On SQL Server, only the schema-bound ones are dropped. After the function, they are made again: a declared view from its statement, any other view from its definition; on SQL Server, the others get `sp_refreshview`. On Postgres, the triggers that execute the function are dropped before it, and made again after it: a declared trigger from its statement at its own place in the declaration, any other from `pg_get_triggerdef`. A SQL Server DML trigger cannot be schema-bound, so it does not stop the drop. A default, a `CHECK`, a computed column or an index expression that calls the function still makes `apply` fail with the error of the database ([ADR 0018](./docs/adr/0018-a-stale-function-is-replaced-with-the-views-that-call-it.md)).

### Keep the rows

With `rows: 'keep'`, `apply` rebuilds each stale table and keeps its rows. This is the table rebuild of DacFx ([its publish script](https://learn.microsoft.com/en-us/sql/tools/sqlpackage/sqlpackage-publish)), with the old table renamed away first, as SQLite rebuilds a table ([sqlite-drift ADR 0003](./docs/adr/0003-keep-rows-rebuilds-a-table-and-keeps-its-references.md)):

1. It reads, from the catalog of the target, the views that depend on the table and the foreign keys that refer to it.
2. It drops those views and foreign keys.
3. It renames the stored table to a temporary name, and renames its constraints, its indexes and its owned sequences away too. The declared names are then free.
4. It makes the table from its statement, under its declared name. Each name that the database gives (`<table>_pkey`, `<table>_<column>_seq`) is the name that a new database gives.
5. It copies the columns that both tables have, read from the catalog of the target, by name, in the order of the primary key. It writes the stored values of an identity column: `OVERRIDING SYSTEM VALUE` on Postgres, `SET IDENTITY_INSERT … ON` on SQL Server. It does not copy a column that the database computes (generated, computed, `rowversion`).
6. On Postgres, it sets the sequence of each identity or `serial` column to the largest copied value (`setval`). SQL Server moves the identity on its own when it inserts a larger value.
7. It drops the old table, and makes each declared index on the table from its statement. An index or a trigger that the declaration does not name was dropped before the rebuild, and is not made again. Each declared trigger on the table is made from its statement at its own place in the declaration, after the copy, so it does not fire for the copied rows.
8. It makes again the foreign keys and the views of step 1: a declared view from its statement, any other view from its definition. On SQL Server, it runs `sp_refreshview` on each view that is not schema-bound and that refers to the table.

A stale sequence keeps its last value: `apply` reads it, makes the sequence from its statement, and sets the value again.

- A column that only the declaration has gets its default.
- A column that only the stored table has is gone, with its values. The declaration states this intent ([ADR 0013](./docs/adr/0013-a-column-that-the-declaration-drops-loses-its-data-as-the-declaration-states.md)).
- `apply` does not find a renamed column. A new name reads as one column dropped and one column added. To keep the values, copy them with your own SQL before `apply`.
- When a stored row does not fit the declared table (`NOT NULL`, `CHECK`, a foreign key, a type), `apply` fails with the error of the database, and the transaction rolls back.
- The grants and the row-level security policies of a rebuilt table or a made-again view are gone. The host grants them again after `apply`. On Postgres, the declared object comments come back; the comments of an undeclared view that `apply` makes again from its definition are gone.

### Own the objects

On every engine, the `name` of a declaration owns each of its objects in the ledger, as a Helm release owns the objects of its chart and a kubectl ApplySet its members ([ADR 0002](./docs/adr/0002-a-stale-object-replaces-the-whole-declaration.md)):

- `apply` refuses, before any change, a declaration that names an object whose ledger row another `name` owns: `An object of the declaration belongs to another declaration: public.runs (table) belongs to '@zukhruf/runs/postgres'.` Helm refuses an object of another release the same way. On SQLite, a table, an index and a view share their names, so `apply` also refuses a view under the name of a table that another `name` owns, and each other pair of the three. The message gives the kind that the ledger row holds.
- On Postgres and SQL Server, a schema holds the objects of several declarations, as a namespace holds several Helm releases, so `apply` takes a schema whose row another `name` owns. The row keeps the `name` whose `apply` made the schema. SQLite has no schema statement: the database file holds the ledger.
- `apply` drops each object whose ledger row its `name` owns and that the declaration no longer names, in the same transaction and lock, and deletes the row. `drift` lists each such object that the database still stores as a leftover ([Find the drift](#find-the-drift)).
- On Postgres and SQL Server, the triggers, the views and the indexes go before the declared objects change. On Postgres, a comment whose object stays gets `COMMENT … IS NULL`. The tables go after the declared tables are rebuilt or made, then the functions and procedures, and the sequences (#7156). A removed table whose name a declared object takes goes first. A schema stays: `apply` deletes its row only, because a drop takes each object in it. For the order on SQLite, see [Apply on SQLite](#apply-on-sqlite).
- A declared table that drops its foreign key to a removed table does not block the drop: the rebuild or the replace takes the old foreign key away first, as a schema compare drops a foreign key before the table it references (Redgate SQL Compare). Before #7156, Postgres failed with `2BP01` and SQL Server with `3726`, and the transaction rolled back.
- With `rows: 'keep'`, `apply` counts each table that it would drop, before any change; on Postgres and SQL Server, it locks the table first. On SQLite, it also counts a table whose name the declaration gives to a view or an index. An empty one drops. One with rows makes `apply` throw `SchemaDriftError` before any change: `objects` holds `{ name, kind: 'table', drift: 'removed', rows }` for each, and the message ends with `Move the rows, or apply with rows: 'replace'.` With `rows: 'replace'`, the table drops with its rows.
- On Postgres and SQL Server, a declared view that reads a dropped object goes first, and `apply` makes it from its statement: on Postgres any view, on SQL Server a schema-bound one. On SQL Server, a view that is not schema-bound gets `sp_refreshview` at the end. Any other object that depends on a dropped one (a view of the host, a foreign key of a declared table) makes `apply` fail with the error of the database, and the transaction rolls back.
- On SQLite, a table that stays and still refers to a removed table makes `apply` throw `<table> references <removed>, which the declaration no longer names.` SQLite would otherwise delete the rows that refer to it, under `ON DELETE CASCADE`, or fail. SQLite drops a table that a view or a trigger reads, so a view that compiled before the drop and does not compile after it makes `apply` throw `The removal of <tables> breaks the view <view>.`, and a table whose trigger writes compiled before and do not compile after makes it throw the error of SQLite. Nothing changes.
- An object that no ledger row of the `name` owns is never dropped this way.
- On Postgres and SQL Server, a ledger row that a version before the owner wrote has none. The first `apply` of a declaration that names its object claims it, also when nothing drifted. A row that no declaration names stays without an owner, and its object stays.
- On SQLite, the first `apply` makes the ledger and writes a row for each declared object, also when nothing drifted. Thus it claims the objects that a version before the ledger made. An object of such a version that no declaration names gets no row, so `apply` never drops it. Drop it with your own SQL.
- A renamed `name` is a new owner: `apply` refuses the objects of the old one.

## Describe the objects

On Postgres, a declaration describes its objects with `COMMENT ON` statements, one element each, after the statement of the object ([ADR 0017](./docs/adr/0017-a-postgres-declaration-describes-its-objects-with-comment-statements-each-with-a-ledger-row-of-its-own.md)). Atlas keeps the same fact as the `comment` attribute of a table, a column and an index.

```ts
export const warehouse = new PostgresDeclaration(
  [
    'CREATE SCHEMA _warehouse',
    "COMMENT ON SCHEMA _warehouse IS 'The tables that elt keeps.'",
    `CREATE TABLE _warehouse.extraction_coverage (
       stream text PRIMARY KEY,
       target_schema text NOT NULL
     )`,
    "COMMENT ON TABLE _warehouse.extraction_coverage IS 'One row for each stream that elt extracts.'",
    "COMMENT ON COLUMN _warehouse.extraction_coverage.target_schema IS 'The schema that the stream lands in.'",
  ],
  { name: 'elt-postgresql/warehouse', ledgerSchema: '_warehouse' },
);
```

- The kinds are `TABLE`, `VIEW`, `COLUMN`, `INDEX`, `SEQUENCE`, `FUNCTION`, `PROCEDURE` and `SCHEMA`. Each name carries its schema; a column is `<schema>.<table>.<column>`, and an index takes the schema of its table. A function or a procedure may give its arguments: `COMMENT ON FUNCTION app.twice(int) IS '…'`.
- The text is a string or a dollar-quoted string. The constructor refuses `IS NULL`: to remove a description, remove its element and run `COMMENT … IS NULL` yourself, as you drop a removed object.
- The constructor refuses a comment whose object no earlier statement makes, of the same kind and name, or a table or a view for a column. It refuses two comments on one target. A column that the table does not have fails at `apply`, with the error of Postgres.
- Each comment has a ledger row of its own, of kind `comment`. The report names it by the kind and the name of its target: `{ name: 'column _warehouse.extraction_coverage.target_schema', kind: 'comment', drift: 'stale' }`.
- A comment is missing when its object has no description, and stale when its text changed. `apply` runs its `COMMENT` statement again and does not touch the object, so a new description never rebuilds a table, also with `rows: 'keep'`.
- Each time `apply` makes an object from its statement (new, replaced, rebuilt, or a declared index or view made again), it runs the comments of the object and its columns again, because Postgres drops a description with its object.
- SQL Server and SQLite declarations do not describe their objects. SQL Server keeps descriptions as `MS_Description` extended properties; their support waits for backlog #6949. SQLite has no comments of objects.

## Compose another package's declaration

A package can keep its tables beside the tables of a package that it uses, in one schema with one ledger. Its declaration then takes the other declaration's `statements`: the statements as that package gave them, in order. A warehouse holds the tables of an audit package that exports its declaration:

```ts
import { auditDeclaration } from '@acme/audit';

import { PostgresDeclaration } from '@zukhruf/schema-drift/postgres';

export const warehouse = new PostgresDeclaration(
  [
    'CREATE SCHEMA _warehouse',
    `CREATE TABLE _warehouse.extraction_coverage (
       stream text PRIMARY KEY,
       target_schema text NOT NULL
     )`,
    ...auditDeclaration('_warehouse').statements,
  ],
  { name: 'elt-postgresql/warehouse', ledgerSchema: '_warehouse' },
);
```

- The host applies `warehouse` once. The audit package's own `check` then passes, because each of its statements has its ledger row in the same ledger schema.
- The composed objects belong to `warehouse`'s `name`, as the objects of a subchart belong to the Helm release of its parent chart. An `apply` of the audit package's own declaration then refuses them, and a `warehouse` that stops composing them drops them.
- Two declarations of one package that replace each other in one ledger (a variant with triggers, say) share one `name`, so an `apply` of either drops what the other added.
- `statements` is a frozen copy. A change to the array that the package gave does not change the declaration.
- The constructor refuses two statements of one object, as for any declaration: `A declaration names each object once: …`. On SQLite, the error of SQLite: `table … already exists`.

## Work on Postgres

`@zukhruf/schema-drift/postgres` imports no driver. The host gives a `PostgresQueryable` of `@zukhruf/sql/postgres` over its own driver. The work that `apply` gives to `transaction(work)` never goes on after a failed query: it asks the catalog whether the ledger exists, and does not try it. Thus a driver may end the transaction on any failed query, as the `fromPglite` adapter of pg-boss and `sql.begin` of postgres.js do. The example gives a `NodePostgresQueryable` over a pg pool, makes the table as an older elt did, and repairs it. The second argument of `NodePostgresQueryable` is the clock, `globalThis` in an app.

```ts
import pg from 'pg';

import { PostgresDeclaration } from '@zukhruf/schema-drift/postgres';
import { NodePostgresQueryable } from '@zukhruf/sql/pg';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const queryable = new NodePostgresQueryable(pool, globalThis);
// An older elt made the table with IF NOT EXISTS, without reloading.
await pool.query(`CREATE SCHEMA _warehouse;
  CREATE TABLE IF NOT EXISTS _warehouse.extraction_coverage (stream text PRIMARY KEY, target_schema text NOT NULL);
  INSERT INTO _warehouse.extraction_coverage VALUES ('orders', 'raw')`);

const warehouse = new PostgresDeclaration(
  [
    'CREATE SCHEMA _warehouse',
    `CREATE TABLE _warehouse.extraction_coverage (
       stream text PRIMARY KEY,
       target_schema text NOT NULL,
       reloading boolean NOT NULL DEFAULT false
     )`,
    'CREATE INDEX extraction_coverage_target ON _warehouse.extraction_coverage (target_schema)',
  ],
  { name: 'elt-postgresql/warehouse', ledgerSchema: '_warehouse' },
);
console.log(await warehouse.drift(queryable));
try {
  await warehouse.check(queryable);
} catch (error) {
  console.log(String(error));
}
await warehouse.apply(queryable, { rows: 'keep' });
console.log(await warehouse.drift(queryable));
console.log(
  (await pool.query('SELECT * FROM _warehouse.extraction_coverage')).rows,
);
await pool.end();
```

Output:

```
{
  drift: 'stale',
  objects: [
    {
      name: '_warehouse.extraction_coverage',
      kind: 'table',
      drift: 'stale'
    },
    {
      name: '_warehouse.extraction_coverage_target',
      kind: 'index',
      drift: 'missing'
    }
  ],
  leftovers: []
}
SchemaDriftError: The database does not store the declaration as declared:
  _warehouse.extraction_coverage (table) is stale.
  _warehouse.extraction_coverage_target (index) is missing.
Apply the declaration.
{ drift: 'fits', objects: [], leftovers: [] }
[ { stream: 'orders', target_schema: 'raw', reloading: false } ]
```

## Work on SQL Server

The host gives a `SqlServerQueryable` of `@zukhruf/sql/sqlserver`. `@zukhruf/schema-drift/sqlserver` knows a missing ledger by its error classes, which load no driver (sql ADR 0018); a host's own adapter throws them with `mapDriverError`. The example gives a `MssqlDataSource`, makes the table as an older elt did, and repairs it.

```ts
import { SqlServerDeclaration } from '@zukhruf/schema-drift/sqlserver';
import { MssqlDataSource } from '@zukhruf/sql/mssql';

await using queryable = new MssqlDataSource({
  server: 'localhost',
  database: 'app',
  user: 'app',
  password: process.env.SQLSERVER_PASSWORD,
});
// An older elt made the table behind a guard, without reloading.
await queryable.query('CREATE SCHEMA _warehouse', {});
await queryable.query(
  `IF OBJECT_ID(N'_warehouse.extraction_coverage', N'U') IS NULL
    CREATE TABLE _warehouse.extraction_coverage (stream nvarchar(200) PRIMARY KEY, target_schema nvarchar(200) NOT NULL);
  INSERT INTO _warehouse.extraction_coverage VALUES (N'orders', N'raw')`,
  {},
);

const warehouse = new SqlServerDeclaration(
  [
    'CREATE SCHEMA _warehouse',
    `CREATE TABLE _warehouse.extraction_coverage (
       stream nvarchar(200) PRIMARY KEY,
       target_schema nvarchar(200) NOT NULL,
       reloading bit NOT NULL DEFAULT 0
     )`,
    'CREATE INDEX extraction_coverage_target ON _warehouse.extraction_coverage (target_schema)',
  ],
  { name: 'elt-sqlserver/warehouse', ledgerSchema: '_warehouse' },
);
console.log(await warehouse.drift(queryable));
try {
  await warehouse.check(queryable);
} catch (error) {
  console.log(String(error));
}
await warehouse.apply(queryable, { rows: 'keep' });
console.log(await warehouse.drift(queryable));
console.log(
  await queryable.query('SELECT * FROM _warehouse.extraction_coverage', {}),
);
```

Output:

```
{
  drift: 'stale',
  objects: [
    {
      name: '_warehouse.extraction_coverage',
      kind: 'table',
      drift: 'stale'
    },
    {
      name: '_warehouse.extraction_coverage.extraction_coverage_target',
      kind: 'index',
      drift: 'missing'
    }
  ],
  leftovers: []
}
SchemaDriftError: The database does not store the declaration as declared:
  _warehouse.extraction_coverage (table) is stale.
  _warehouse.extraction_coverage.extraction_coverage_target (index) is missing.
Apply the declaration.
{ drift: 'fits', objects: [], leftovers: [] }
[ { stream: 'orders', target_schema: 'raw', reloading: false } ]
```

- The qualified name of an index has its table: `_warehouse.extraction_coverage.extraction_coverage_target`. SQL Server keeps an index name unique only in its table.
- The catalog compares names by the collation of the database, as SQL Server does.
- `apply` runs each declared statement through `sp_executesql`, so `CREATE VIEW`, `CREATE FUNCTION`, `CREATE PROCEDURE`, `CREATE TRIGGER` and `CREATE SCHEMA` each run as the only statement of their batch. The body of a function, a procedure or a trigger can hold statements of its own, with `;` between them. Each other kind is one statement.
- The constructor refuses a `GO` on its own line, as two statements, and a statement that starts with `IF`, such as `IF OBJECT_ID(…) IS NULL CREATE TABLE …`, as `IF NOT EXISTS`: the guard hides a stale object behind its name.
- `apply` starts each batch of its transaction with `SET XACT_ABORT ON`. A `SET` inside `sp_executesql` ends with it, and drivers such as mssql send each query with parameters through `sp_executesql`. Thus an error rolls the whole transaction back in the server. A session must then not roll back again: mssql refuses a second rollback with `EABORT` and hides the error of the database. The example listens for the `rollback` event of the transaction.
- Inside the lock, `apply` reads the ledger with `XACT_ABORT` off: under it, error 208 of a missing ledger would end the transaction and its lock.

### Declare full-text search on SQL Server

A SQL Server declaration declares a full-text catalog and a full-text index with their `CREATE` statements ([ADR 0019](./docs/adr/0019-sql-server-full-text-ddl-runs-outside-the-transaction-of-apply-each-statement-under-a-session-lock-that-it-releases-itself.md)):

```ts
const declaration = new SqlServerDeclaration(
  [
    'CREATE SCHEMA app',
    'CREATE TABLE app.docs (id int NOT NULL CONSTRAINT pk_docs PRIMARY KEY, body nvarchar(max) NOT NULL)',
    'CREATE FULLTEXT CATALOG docs_catalog',
    'CREATE FULLTEXT INDEX ON app.docs (body LANGUAGE 1033) KEY INDEX pk_docs ON docs_catalog WITH STOPLIST = SYSTEM, CHANGE_TRACKING AUTO',
  ],
  { name: 'my-package/docs' },
);
```

- A catalog has no schema, so its name has none: `docs_catalog`, kind `fulltext catalog`. A table has at most one full-text index, and the index has no name of its own, so the report and the ledger name it by its table: `app.docs`, kind `fulltext index`.
- SQL Server refuses full-text DDL inside a user transaction (error 574), so `apply` runs it outside its transaction. Before the transaction, it drops each full-text index that is stale, or whose catalog or key index is stale, and each full-text index and catalog that its `name` no longer names. After the commit, it makes each missing or stale catalog, then each missing or stale index. A table that the transaction replaced or rebuilt lost its full-text index, and this step makes it again.
- Each full-text statement is one query that takes the lock of the package with `@LockOwner = 'Session'` and releases it at its end, also when the statement fails, so a pooled session keeps no lock. A query that the driver cancels ends without that release.
- A failure after the commit leaves the transaction's work in place and the full-text object missing or stale. `check` reports it, and the next `apply` makes it.
- On a server without Full-Text Search, `apply` rejects with SQL Server's error 7609. It does not skip the index.
- SQL Server fills a new index in the background (population). `check` does not wait for it, so a search right after `apply` can miss rows.

### Keep the rows on SQL Server

- `apply` renames the old table away with `sp_rename`, and renames away each of its constraints (primary key, unique, default, check, foreign key), also those that SQL Server named. A constraint name is unique in its schema; an index name is unique only in its table, so the indexes of the old table keep their names.
- SQL Server refuses to rename or drop a table that a schema-bound view reads (errors 15336, 3729). `apply` drops the schema-bound views that read the table, and makes them again after it: a declared view from its statement, any other view from `sys.sql_modules`, with the `ANSI_NULLS` and `QUOTED_IDENTIFIER` that it was made under. A view that is not schema-bound stays, and `apply` runs `sp_refreshview` on it, so a `SELECT *` view sees the declared columns.
- It makes again the foreign keys of other tables `WITH CHECK`, with their `ON DELETE` and `ON UPDATE`. Such a foreign key that was disabled is disabled again. A declared trigger is made from its statement, enabled, after `DROP TABLE` of the old table, which holds the trigger's name in the schema until then.
- It copies with `SET IDENTITY_INSERT … ON` when the declared table has an identity column that both tables have. It does not copy a computed column, a `rowversion` column or a column of a temporal period.
- A stale sequence with `rows: 'keep'` restarts at its `last_used_value` plus the increment of the declared sequence. A sequence that never gave a value starts at the `START WITH` of its statement.

## Work on SQLite

`@zukhruf/schema-drift/sqlite` is `@zukhruf/sqlite-drift`, moved in with its behaviour. It uses only `node:sqlite`.

```ts
import { mkdtempDisposable } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SqliteDeclaration } from '@zukhruf/schema-drift/sqlite';
import { open } from '@zukhruf/sqlite-open';

await using scratch = await mkdtempDisposable(join(tmpdir(), 'drift-'));
using database = open(join(scratch.path, 'app.sqlite'));
// An earlier version made the table without failed_at.
database.exec(`CREATE TABLE failures (directory TEXT PRIMARY KEY, error TEXT NOT NULL);
  INSERT INTO failures VALUES ('/data/notes', 'denied')`);

const failures = new SqliteDeclaration(
  [
    'CREATE TABLE failures (directory TEXT PRIMARY KEY, error TEXT NOT NULL, failed_at TEXT NOT NULL)',
    'CREATE INDEX failures_at ON failures (failed_at)',
  ],
  { name: '@acme/scanner/failures' },
);
console.log(failures.drift(database));
try {
  failures.check(database);
} catch (error) {
  console.log(String(error));
}
failures.apply(database, { rows: 'replace' });
console.log(failures.drift(database));
console.log(database.prepare('SELECT count(*) AS rows FROM failures').get());
```

Output:

```
{
  drift: 'stale',
  objects: [
    { name: 'failures', kind: 'table', drift: 'stale' },
    { name: 'failures_at', kind: 'index', drift: 'missing' }
  ],
  leftovers: []
}
SchemaDriftError: The database does not store the declaration as declared:
  failures (table) is stale.
  failures_at (index) is missing.
Apply the declaration.
{ drift: 'fits', objects: [], leftovers: [] }
[Object: null prototype] { rows: 0 }
```

### A SQLite declaration compares the text that SQLite stores

- `new SqliteDeclaration(statements, { name, devDatabase })` makes the objects once in the dev database, and keeps the text that SQLite stores for each one. [ADR 0001](./docs/adr/0001-compare-the-text-that-sqlite-stores.md) tells why.
- The dev database is an empty database in memory. `devDatabase` is an optional function that opens it. When there is no `devDatabase`, the package opens `open(':memory:')` of `@zukhruf/sqlite-open`. `apply` can open a second one ([Keep the rows on SQLite](#keep-the-rows-on-sqlite)). See [Extensions and functions](#extensions-and-functions).
- A statement can also add owned objects to `sqlite_schema`: the shadow tables of a virtual table, `sqlite_sequence` for `AUTOINCREMENT`, and the index of a `UNIQUE` column. SQLite makes and drops an owned object with its declared object. `drift`, `check` and `apply` examine only the declared objects. [ADR 0004](./docs/adr/0004-a-statement-owns-the-objects-its-create-makes.md) tells why.
- The kind of an object is the `type` of `sqlite_schema` (`table`, `index`, `view`, `trigger`), and `virtual table` for a `CREATE VIRTUAL TABLE`.
- `drift` and `check` only read, so they also work on a database opened read-only.
- Each change to a token after the name of the object is drift: a column, a type, a CHECK, STRICT, the query of a view, a string, and a quoted name, also a space in it. SQLite stores that text as the statement has it, and `drift` compares its tokens, by the rules of the tokenizer of SQLite. A comment, and a change of the spaces and line breaks between two tokens, is not drift. Thus a comment that changes, or that wraps to more lines, does not rebuild a table. SQLite writes the text before the name again: it stores `create   table   a (x INT)` as `CREATE TABLE a (x INT)`. Thus a change of case before the name is not drift. A change of quotes is drift: `a`, `"a"` and `[a]` are different tokens. [ADR 0001](./docs/adr/0001-compare-the-text-that-sqlite-stores.md) tells why.
- A change of meaning with no change of text is not drift. When the meaning of a column changes, change its name too.
- SQLite takes names that are different only in ASCII case as one name.

### Apply on SQLite

- `apply(database, { rows })` drops each index and trigger on a declared table that the declaration does not name, with each `rows` option. An index of a `PRIMARY KEY` or a `UNIQUE` (`sqlite_autoindex_*`, origin `pk` or `u` in `pragma_index_list`) is the table's own and stays.
- `apply` does nothing when the drift is `fits`, no such index or trigger is left, and the ledger holds a row of the `name` for each declared object and none for an object that the declaration no longer names. Then it writes nothing.
- When no stored object is stale, `apply` makes each missing object, and the other objects keep their rows.
- With `rows: 'replace'`, when one stored object is stale, `apply` replaces every object of the declaration, and their rows are gone. [ADR 0002](./docs/adr/0002-a-stale-object-replaces-the-whole-declaration.md) tells why.
- With `rows: 'keep'`, `apply` rebuilds each stale table and keeps its rows. See [Keep the rows on SQLite](#keep-the-rows-on-sqlite).
- When `apply` rebuilds or replaces a declared table, SQLite also drops the `TEMP` triggers of the host on that table. An `apply` that changes nothing leaves them. The host makes them again after `apply`.
- `apply` does not drop a table or a view that the declaration does not name, nor an index or a trigger on such a table, unless a ledger row of its `name` owns it.
- A trigger can read a table that is not its own table. SQLite does not examine the body of a trigger at `CREATE`, so a change to one table can break a trigger on another table. Before the change, `apply` records which tables with triggers compile a `DELETE`, an `INSERT` and an `UPDATE`. It finds these tables in `sqlite_schema`, also the tables that the declaration does not name. After the change, it compiles these statements again, and runs no row. When a table compiled them before and does not compile them now, `apply` fails with the error of SQLite. This check is the same with `rows: 'replace'` and `rows: 'keep'`. A trigger that did not compile before does not make `apply` fail.
- In its transaction, `apply` works in this order:
  1. It refuses, before any change, a declared object whose ledger row another `name` owns, and a declared table, index or view whose name another `name` owns as another of these three kinds ([Own the objects](#own-the-objects)).
  2. With `rows: 'keep'`, it counts the rows of each removed table, also a virtual table, and of each table whose name the declaration gives to a view or an index. A table with rows makes it throw `SchemaDriftError` with the drift `removed`, before any change.
  3. It drops each removed trigger, view and index. One on a removed table goes with its table.
  4. It drops each index and trigger on a declared table that the declaration does not name.
  5. It makes, replaces or rebuilds the declared objects, as `rows` says.
  6. It drops each removed table, the tables that refer to another removed table first. A table that stays and still refers to one makes it throw. A view that compiled before and does not compile now makes it throw.
  7. It compiles the writes of each table with triggers, as above.
  8. It makes the ledger when it is missing, deletes the rows of the removed objects and of each object whose kind changed, and writes a row of its `name` for each declared object (`INSERT … ON CONFLICT`).
- A trigger has a namespace of its own. Tables, indexes and views share one. Thus `drift` lists a table that becomes a view or a virtual table under its name as stale, and not as a leftover, and its ledger row takes the new kind. A view and an index keep no rows, so with `rows: 'keep'`, `apply` refuses such a table when it has rows, as it refuses a removed table (step 2).
- In a transaction of the caller, `apply` works in a savepoint, and a rollback of the caller removes its changes. With no transaction, `apply` writes in its own `BEGIN IMMEDIATE` transaction. [`@zukhruf/sqlite-transaction`](../sqlite/transaction) does this work, so when SQLite ends the transaction itself, `apply` throws the original error.

### Keep the rows on SQLite

With `rows: 'keep'`, `apply` keeps the rows of each stale table. It replaces a stale index, trigger or view, because these have no rows. When the declaration gives the name of a stored table to a view or an index, `apply` replaces an empty table, and throws `SchemaDriftError` for one with rows, before any change ([Own the objects](#own-the-objects)). It rebuilds each stale table that stays a table, in the order of the declaration:

1. It drops the indexes and triggers on each stale table before the first rename, because SQLite parses their text again at a rename. Then it renames the stored table to a temporary name, with `PRAGMA legacy_alter_table` on. Thus the references of other tables, views and triggers stay on the name of the table.
2. It makes the table from its declared text, so SQLite stores the declared text.
3. It copies the columns that both tables have, by name. SQLite takes names that are different only in ASCII case as one name. When both tables have a rowid, it also copies the rowid of each row. A copied `INTEGER PRIMARY KEY` column keeps its own values. When the declared table has `AUTOINCREMENT`, it keeps the largest id that the old table gave, so the id of a deleted row is not given again. The exception: when the two tables share no column, and the columns of one of them take the three names `rowid`, `_rowid_` and `oid`, no row is copied and the ids start again at 1.
4. It drops the old table.
5. After the last rebuild, it makes the missing objects, also the declared indexes and triggers on the rebuilt tables. Those that the declaration does not name were dropped before the rebuild.
6. It runs `PRAGMA foreign_key_check` when it rebuilt a table. When a kept row breaks a foreign key, `apply` fails. It also fails, with foreign keys on or off, when a foreign key refers to columns that are not a `PRIMARY KEY` and have no `UNIQUE` constraint, and no `UNIQUE` index of exactly these columns with the collations of the table and no `WHERE`: SQLite then gives `foreign key mismatch`. The check comes after step 5, because the key that a foreign key refers to can be a `CREATE UNIQUE INDEX` of its own.
7. It compiles a `DELETE`, an `INSERT` and an `UPDATE` of each rebuilt table, and runs no row. SQLite does not examine the body of a trigger at `CREATE`. It examines the body when it compiles a statement that fires the trigger. When a trigger on the table names a dropped column, `apply` fails with the error of SQLite. The check of the triggers on other tables comes after this step. See [Apply on SQLite](#apply-on-sqlite).
8. It compiles each view. Before the rebuilds, it records which views compile. When a view compiled before and does not compile now, `apply` fails. A view that did not compile before does not make `apply` fail.

With foreign keys on, SQLite writes to a table only when each key that the table refers to is there, and `apply` makes a missing table and a `UNIQUE` index after the copies. Thus SQLite refuses the rebuild of a stale table when the same `apply` makes its key, and of two stale tables that get references to each other. When SQLite refuses an `apply` that began its own transaction, with foreign keys on, `apply` rolls back and tries once more, with foreign keys off. Before it commits this second try, it makes the objects that the database now stores in a second dev database, without rows, and compiles there a `DELETE`, an `INSERT` and an `UPDATE` of each table, with foreign keys on. It compiles the same statements in the database itself, where foreign keys are off, because only that connection has its own functions, settings such as `trusted_schema`, and `TEMP` triggers. There it also compiles an `INSERT` of only the defaults into each table, and the writes of each `TEMP` table. The dev database gets the `limits` of the connection. When SQLite gives an error for one of them, such as `foreign key mismatch`, `no such table`, `unsafe use of …`, `unknown function: …()` or `triggers nested too deep`, `apply` fails with this error, and nothing changes. This is so for each table of the database, also for one that is not in the declaration and was broken before. Rows of two stale tables that get references to each other with `DEFERRABLE INITIALLY DEFERRED` still fail the `apply`, with `The kept rows break a foreign key: …`.

**The second try has a limit: it cannot see everything that only your connection has.** Only the dev database compiles the actions of the foreign keys (`ON DELETE` and `ON UPDATE`), and it is another connection. It can lack a function, a collation, a virtual-table module, an authorizer, a `TEMP` object or an attached database of your connection, or have a different one. When such a difference meets the action of a foreign key, `apply` can commit a schema where one statement then fails. For example, a chain of `ON DELETE CASCADE` can fit the `triggerDepth` limit in the dev database, but not on a connection where a `TEMP` trigger makes it one step longer.

- These three cases are covered, and `apply` refuses them: a `DEFAULT` that calls a function and that only `SET DEFAULT` uses, a `TEMP` trigger behind a foreign key between `TEMP` tables, and a chain of actions that alone is deeper than the `triggerDepth` limit of the connection.
- To prevent the others, give `devDatabase` what the connection has ([Extensions and functions](#extensions-and-functions)). It cannot have your `TEMP` triggers, because their tables are not there when it opens: drop them before `apply`, and make them again after it.
- When a statement fails after `apply`, no row is lost: SQLite refuses the statement. Its error tells the reason, and most of these errors name the object. Correct the declaration and call `apply` again, or give the connection what it lacks. Then give `devDatabase` the same setup, so that the next `apply` finds the fault.

Another table or view can also stop the rename of step 1. When it has an index or a trigger, and the connection has a `TEMP` table or a `TEMP` view of its name, the rename can fail, because SQLite also parses the text of that index or trigger again at the rename, and looks up the name in `temp` first. Then `apply` fails with the error of SQLite, such as `views may not be indexed`, and the database stays as it was. Drop the `TEMP` object before `apply`.

[ADR 0003](./docs/adr/0003-keep-rows-rebuilds-a-table-and-keeps-its-references.md) tells why.

```ts
import { mkdtempDisposable } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SqliteDeclaration } from '@zukhruf/schema-drift/sqlite';
import { open } from '@zukhruf/sqlite-open';

await using scratch = await mkdtempDisposable(join(tmpdir(), 'drift-'));
using database = open(join(scratch.path, 'app.sqlite'));
// An earlier version made runs without status. Cases refer to runs.
database.exec(`CREATE TABLE runs (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
  CREATE TABLE cases (run INTEGER NOT NULL REFERENCES runs (id) ON DELETE CASCADE);
  INSERT INTO runs VALUES (1, 'nightly');
  INSERT INTO cases VALUES (1)`);

const runs = new SqliteDeclaration(
  [
    "CREATE TABLE runs (id INTEGER PRIMARY KEY, name TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'done')",
  ],
  { name: '@acme/evals/runs' },
);
console.log(runs.drift(database).drift);
runs.apply(database, { rows: 'keep' });
console.log(runs.drift(database).drift);
console.log(database.prepare('SELECT * FROM runs').all());
console.log(database.prepare('SELECT count(*) AS cases FROM cases').get());
```

Output:

```
stale
fits
[ [Object: null prototype] { id: 1, name: 'nightly', status: 'done' } ]
[Object: null prototype] { cases: 1 }
```

- A column that only the declaration has gets its default.
- A column that only the stored table has is discarded, with its values.
- `apply` does not find a renamed column. A new name reads as one column dropped and one column added, so the values of the old column are discarded. To keep them, copy them yourself before `apply`.
- `apply` does not fill values and does not remove rows. When a stored row does not fit the declaration (NOT NULL, CHECK, UNIQUE, a foreign key, STRICT), `apply` fails, and the table and its rows stay as they were. To keep such rows, change them with your own SQL before `apply`.
- Outside a transaction, the copy does not use an `ON CONFLICT` clause of the declared table, so a row that conflicts makes `apply` fail. In a transaction of the caller, the copy uses the clause: `REPLACE` and `IGNORE` can then remove rows, and `ROLLBACK` ends the transaction.
- When foreign keys are on and a table refers to a stale table (also the stale table to itself), `apply` must turn foreign keys off. SQLite ignores `PRAGMA foreign_keys` in a transaction. Thus `apply` turns foreign keys off before its own transaction, and on again after it. In a transaction of the caller, `apply` fails before it changes the database. Call `apply` outside a transaction, or turn foreign keys off before it.
- When no table refers to the stale table, `apply` also works in a transaction of the caller, with foreign keys on, but without the second try. Thus it fails there with `foreign key mismatch`, `no such table` or `FOREIGN KEY constraint failed` when the same `apply` makes the key of a stale table, or when two stale tables get references to each other. Call `apply` outside a transaction, or turn foreign keys off before the transaction.
- When a row already waits for a deferred foreign key in a transaction of the caller, `COMMIT` can accept a row that still refers to no row after a rebuild there. Call `apply` outside a transaction to prevent this.
- After a rebuild, `PRAGMA legacy_alter_table` has its old value again, also when `apply` fails.
- `apply` does not rebuild a virtual table. A module keeps the data of a virtual table in its own way, and a copy of the rows can break it. For example, an external-content FTS5 index can then find the wrong rows. When a virtual table is stale, `apply` fails before it changes the database. Give the virtual table its own declaration, apply that one with `rows: 'replace'`, and fill it again after `apply`.

### Extensions and functions

SQLite keeps virtual-table modules, functions of the application and collations on the connection, not in the database file. Thus a statement that uses one runs only in a connection that has it. The default dev database has only what SQLite has by default. A statement that uses more fails in `new SqliteDeclaration`, for example with `no such module: vec0`. The second try of `apply` makes the objects of all declarations in the dev database, so it needs what these use too ([Keep the rows on SQLite](#keep-the-rows-on-sqlite)). When it does not have one, `apply` fails and names the object. For a function that only a trigger uses, it fails with `no such function: …` alone, because SQLite makes a trigger without a look at its functions. For a function that only a `DEFAULT` behind `SET DEFAULT` uses, it fails with `no such function: …` alone too. `unknown function: …()` is about your connection, not the dev database: a `DEFAULT` calls a function that the connection does not have. Give `devDatabase`, and open the dev database as you open the target database: load the same extensions, register the same functions with the same options (such as `directOnly`) and the same collations, set the same authorizer and the same settings (such as `trusted_schema`), and attach the same databases. `apply` copies the `limits` of the connection itself. A difference can hide a fault from `apply` ([Keep the rows on SQLite](#keep-the-rows-on-sqlite)). The example loads the `vec0` module of the sqlite-vec extension. [ADR 0005](./docs/adr/0005-the-caller-can-give-the-dev-database.md) tells why.

```ts
import { mkdtempDisposable } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import * as sqliteVec from 'sqlite-vec';

import { SqliteDeclaration } from '@zukhruf/schema-drift/sqlite';
import { open } from '@zukhruf/sqlite-open';

function openWithVectors(path: string): DatabaseSync {
  const database = open(path, { allowExtension: true });
  database.loadExtension(sqliteVec.getLoadablePath());
  return database;
}

await using scratch = await mkdtempDisposable(join(tmpdir(), 'drift-'));
using database = openWithVectors(join(scratch.path, 'app.sqlite'));

const vectors = new SqliteDeclaration(
  ['CREATE VIRTUAL TABLE vectors USING vec0(embedding float[4])'],
  {
    name: '@acme/search/vectors',
    devDatabase: () => openWithVectors(':memory:'),
  },
);
console.log(vectors.drift(database).drift);
vectors.apply(database, { rows: 'replace' });
console.log(vectors.drift(database).drift);
```

Output:

```
missing
fits
```

- The dev database must be empty when the declaration starts. When it has an object, `new SqliteDeclaration` fails.
- `new SqliteDeclaration` closes the dev database, also when it fails. Do not use the connection after you give it.
- The target database must load the same modules. When it does not, `apply` fails with the error of SQLite, for example `no such module: vec0`. `drift` and `check` read only `sqlite_schema`, so they still give the drift.

### Write a SQLite declaration

- A declaration must stand alone in the dev database. Do not declare a trigger or an index on a table that the declaration does not name. When a statement uses a function, a module or a collation, the dev database must have it too.
- With `rows: 'replace'`, give each table its own declaration when it must keep its rows while another table changes.

## What each call does in the database

| Call                                                          | What happens underneath                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `new SqliteDeclaration`                                       | Runs each statement once in the dev database, and keeps the text that SQLite stores for each declared object.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `new PostgresDeclaration`, `new SqlServerDeclaration`         | Reads the kind and the qualified name of each statement from its head, and computes its checksum. Opens no connection.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| SQLite `drift`, `check`                                       | Reads `sqlite_schema` of the target. When the ledger exists, also reads the ledger rows of the `name`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Postgres `drift`, `check`                                     | One `SELECT` that joins the declared names and checksums (as parameters) to the catalog (`pg_class`, `pg_proc`, `pg_namespace`, `pg_attribute`, `pg_description`, `pg_trigger`) and to the ledger, whatever the number of declared objects. The same `SELECT` lists the leftovers. When the ledger table does not exist (`42P01`), one `SELECT` of the catalog more. When the ledger has no `owner` column (`42703`), one `SELECT` with the ledger more, and no leftovers.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| SQL Server `drift`, `check`                                   | One `SELECT` that joins the declared names and checksums to `sys.objects`, `sys.indexes`, `sys.triggers`, `sys.schemas`, `sys.sequences`, `sys.fulltext_catalogs`, `sys.fulltext_indexes` and the ledger, whatever the number of declared objects. The same `SELECT` lists the leftovers. When the ledger table does not exist (error 208), one `SELECT` of the catalog more. When the ledger has no `owner` column (error 207), one `SELECT` with the ledger more, and no leftovers.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| SQLite `apply`                                                | The reads of `drift`, and of the indexes and triggers to drop, outside a transaction; nothing more when they show nothing to do. Else a savepoint in the caller's transaction, or its own `BEGIN IMMEDIATE`: the ledger rows of the declared objects, `count(*)` of each table to drop with `rows: 'keep'`, the steps of sqlite-drift, the `DROP` of each removed object, `CREATE TABLE zukhruf_schema_drift` when it is missing, and the ledger `DELETE` and `INSERT … ON CONFLICT`. When SQLite refuses this work with `rows: 'keep'`, in a transaction of its own and with foreign keys on: a rollback, `PRAGMA foreign_keys = OFF`, and the same work in a second `BEGIN IMMEDIATE`. Before that commit, it opens a second dev database, makes the stored objects there, and compiles the writes of each table in both databases. At the end, `PRAGMA foreign_keys = ON`. See [Keep the rows on SQLite](#keep-the-rows-on-sqlite).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Postgres `apply`                                              | `queryable.transaction`: `pg_advisory_xact_lock(<constant of the package>)`; `to_regclass` of the ledger and its `owner` column in `pg_attribute` (`ALTER TABLE … ADD COLUMN owner` when it lacks one); the `SELECT` of `drift`, with the owner of each ledger row; one statement that deletes the ledger rows that the declaration owns and no longer names, with their objects in the catalog, and sets `owner` on the rows of its objects that have none; one `SELECT` of the indexes and the triggers on the declared tables and views that no declaration names. On a database that fits, these five queries are all, whatever the number of declared objects. Then `LOCK TABLE` and `count(*)` of each table to drop with `rows: 'keep'`, the catalog reads of what depends on each object that drifted or goes, and `CREATE`, `COMMENT ON`, `DROP`, `ALTER … RENAME`, `INSERT … OVERRIDING SYSTEM VALUE SELECT`, `setval` and the ledger `INSERT … ON CONFLICT`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| SQL Server `apply`                                            | The `SELECT` of `drift`, and a `DROP FULLTEXT INDEX` or `DROP FULLTEXT CATALOG` for each full-text object to drop, each in one query under the lock with `@LockOwner = 'Session'`. Then `queryable.transaction` with `SET XACT_ABORT ON`: `sp_getapplock N'@zukhruf/schema-drift', 'Exclusive', @LockOwner = 'Transaction'` with `OBJECT_ID` and `COL_LENGTH` of the ledger in its batch (`ALTER TABLE … ADD owner` when it lacks one); the `SELECT` of `drift`, with the owner of each ledger row; one batch that deletes the ledger rows that the declaration owns and no longer names, with their objects in the catalog, and sets `owner` on the rows of its objects that have none; one `SELECT` of the indexes and the triggers on the declared tables and views that no declaration names. On a database that fits, these four queries and the `SELECT` before the transaction, five in all, are all, whatever the number of declared objects. Every declaration pays that `SELECT`, one round trip for each `apply`, also one with no full-text statement: a release that removed its full-text index needs it to find the leftover. Then `COUNT_BIG(*) … WITH (TABLOCKX, HOLDLOCK)` of each table to drop with `rows: 'keep'`, the catalog reads of what depends on each object that drifted or goes, and `CREATE`, `DROP`, `sp_rename`, `SET IDENTITY_INSERT`, `sp_refreshview` and the ledger `MERGE`. After the commit, when the declaration has a full-text statement, the `SELECT` of `drift` again, and one query under the session lock for each missing or stale catalog and index: its `CREATE` and its ledger `MERGE`. |
| `signal` of Postgres and SQL Server `drift`, `check`, `apply` | Goes to each `queryable.query` as its third argument, so the host's driver stops the query. `apply` with an aborted signal rejects with its reason before `queryable.transaction`. A signal that aborts during `apply` rejects the next query, and the transaction rolls back.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |

## The ledger

On Postgres and SQL Server, `apply` keeps one row for each declared object and each object comment that it made, in the table `zukhruf_schema_drift` ([ADR 0009](./docs/adr/0009-postgres-and-sql-server-compare-a-checksum-of-each-declared-statement-with-a-ledger-row-and-need-no-dev-database.md)). On SQLite, `apply` keeps one row for each declared object, in a table of the same name in `main` ([ADR 0008](./docs/adr/0008-the-sqlite-path-keeps-the-design-of-sqlite-drift-and-adds-check-and-a-report-of-each-object.md)).

| Column       | Postgres      | SQL Server      | SQLite                  | Holds                                                                                                                                                                              |
| ------------ | ------------- | --------------- | ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`       | `text`        | `nvarchar(400)` | `TEXT COLLATE NOCASE`   | The qualified name of the object. Of a comment: the kind and the qualified name of its target, `column app.runs.name`.                                                             |
| `kind`       | `text`        | `nvarchar(20)`  | `TEXT`                  | `table`, `index`, `view`, `comment`, and the other kinds.                                                                                                                          |
| `checksum`   | `text`        | `char(64)`      | None                    | The SHA-256 of the tokens, in hex.                                                                                                                                                 |
| `applied_at` | `timestamptz` | `datetime2`     | `TEXT`, ISO 8601 in UTC | When `apply` wrote the row.                                                                                                                                                        |
| `owner`      | `text`        | `nvarchar(400)` | `TEXT NOT NULL`         | The `name` of the declaration that owns the object. On Postgres and SQL Server, none on a row that a version before it wrote, until a declaration that names the object claims it. |

The key is `(kind, name)`. The table lives in the schema that `ledgerSchema` names: `public` on Postgres and `dbo` on SQL Server when there is no `ledgerSchema`. The package that exports the declaration names the schema, usually the schema of its own objects, so the host needs no grant on `public`. Two declarations can share one ledger table, because each row has the qualified name of its object and the `name` of its owner. `apply` adds the `owner` column to a ledger that an older version made, inside its lock.

The SQLite ledger records only who owns each object. It has no checksum: `drift` still compares the stored text with the dev database, so a hand edit is still drift. kubectl's ApplySet records only the members of a set, and the live objects stay the truth. The table is `STRICT` and `WITHOUT ROWID`, and its key is `(kind, name)`: a trigger can have the name of a table, and `NOCASE` matches SQLite's rule that names differ only beyond ASCII case. Each `apply` writes the row of each declared object, not only of the objects that it made. `drift` and `check` read the ledger and never write it, so they work on a database opened read-only, also one with no ledger.

## Errors

| Error                                                                                        | When                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| -------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SchemaDriftError`                                                                           | `check` found an object that is missing or stale. `objects` lists each one with its name, kind and drift. Apply the declaration ([ADR 0016](./docs/adr/0016-the-package-owns-one-error-class-schemadrifterror-and-every-other-error-is-the-error-of-the-database.md)). Or `apply` with `rows: 'keep'` found a table with rows which is no table in the declaration: `{ name, kind: 'table', drift: 'removed', rows }`. Move the rows, or apply with `rows: 'replace'`. Nothing changes. |
| `A declaration needs a name: …` (`TypeError`)                                                | A JavaScript caller gave a constructor no `name` or an empty one. TypeScript refuses a missing one.                                                                                                                                                                                                                                                                                                                                                                                     |
| `The ledger of a SQL Server declaration keeps a name of …` (`RangeError`)                    | The SQL Server constructor got a `name` of more than 400 characters, the size of the `owner` column. The message gives the first 128 characters of the name, the limit and the length.                                                                                                                                                                                                                                                                                                  |
| `An object of the declaration belongs to another declaration: …`                             | `apply` found a declared object whose ledger row another `name` owns. On SQLite, also a declared table, index or view whose name another `name` owns as another of these three kinds ([Own the objects](#own-the-objects)). Nothing changes.                                                                                                                                                                                                                                            |
| `A statement of a declaration must start with CREATE …`                                      | The Postgres or SQL Server constructor cannot read the kind and the name from the head of a statement.                                                                                                                                                                                                                                                                                                                                                                                  |
| `A declared object needs a schema in its name: …`                                            | The Postgres or SQL Server constructor found a name with no schema.                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `A declaration does not use IF NOT EXISTS: …`                                                | A constructor found `IF NOT EXISTS`. On SQL Server, also a statement that starts with `IF`, such as `IF OBJECT_ID(…) IS NULL CREATE TABLE …`. On SQLite, the message of sqlite-drift: `An element of a declaration makes one object. …`.                                                                                                                                                                                                                                                |
| `A declared schema has only its name: …`                                                     | A `CREATE SCHEMA` has `AUTHORIZATION` or objects in it.                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `A full-text catalog has no schema in its name: …`                                           | The SQL Server constructor found `CREATE FULLTEXT CATALOG <schema>.<name>`. SQL Server refuses it too (error 102).                                                                                                                                                                                                                                                                                                                                                                      |
| `A statement of a declaration must close each …`                                             | The Postgres or SQL Server constructor found a string, a quoted name, a dollar-quoted body, a `[bracketed]` name or a comment that does not close.                                                                                                                                                                                                                                                                                                                                      |
| `A declaration names each object once: …`                                                    | Two statements make objects of one kind and one qualified name, also two overloads of one function. On Postgres, also two comments on one target: `comment table app.runs`.                                                                                                                                                                                                                                                                                                             |
| `A comment of a declaration describes an object that an earlier statement makes: …`          | The Postgres constructor found a comment whose object no earlier statement makes.                                                                                                                                                                                                                                                                                                                                                                                                       |
| `A trigger of a declaration is on a table or a view that an earlier statement makes: …`      | The Postgres or SQL Server constructor found a trigger before the statement of its table or view, or on one that the declaration does not make.                                                                                                                                                                                                                                                                                                                                         |
| `A trigger of a declaration executes a declared function that an earlier statement makes: …` | The Postgres constructor found a trigger before the declared function that its head names.                                                                                                                                                                                                                                                                                                                                                                                              |
| `A trigger takes the schema of its table, so its name has none: …`                           | The Postgres constructor found a schema in the name of a trigger.                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `A trigger is in the schema of its table: …`                                                 | The SQL Server constructor found a trigger whose schema is not its table's.                                                                                                                                                                                                                                                                                                                                                                                                             |
| `A declared trigger is a DML trigger on a table or a view: …`                                | The SQL Server constructor found `ON DATABASE` or `ON ALL SERVER`.                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `A comment of a declaration must be COMMENT ON, a kind …`                                    | The Postgres constructor cannot read a comment: another kind, such as `TRIGGER`, or more than a text after `IS`.                                                                                                                                                                                                                                                                                                                                                                        |
| `A declared comment has a text: …`                                                           | The Postgres constructor found `COMMENT … IS NULL`.                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `apply needs rows: 'replace' or 'keep'. …` (`TypeError`)                                     | A JavaScript caller gave `apply` no `rows`. TypeScript refuses the call. Nothing changes.                                                                                                                                                                                                                                                                                                                                                                                               |
| The error of SQLite                                                                          | `new SqliteDeclaration` fails when a statement does not run in the dev database.                                                                                                                                                                                                                                                                                                                                                                                                        |
| `The dev database must be empty. …`                                                          | `new SqliteDeclaration` fails when the dev database has an object.                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `no such module: …`, `no such function: …`, `unknown function: …()`                          | `new SqliteDeclaration`, or SQLite `apply` on the target database, when that connection does not have a module or a function that a statement uses.                                                                                                                                                                                                                                                                                                                                     |
| `An element of a declaration holds one statement. …`                                         | `new SqliteDeclaration` fails when one string holds two statements. The Postgres and SQL Server constructors end the message with `:` and the element; on SQL Server, a `GO` on its own line is a second statement.                                                                                                                                                                                                                                                                     |
| `An element of a declaration makes one object. …`                                            | `new SqliteDeclaration` fails when a statement makes no object, for example `CREATE TABLE IF NOT EXISTS` of a declared table, a `TEMP` table, or an `INSERT`.                                                                                                                                                                                                                                                                                                                           |
| `The virtual table … cannot keep its rows: …`                                                | SQLite `apply` with `rows: 'keep'`, and a virtual table is stale. Nothing changes.                                                                                                                                                                                                                                                                                                                                                                                                      |
| `database is locked`                                                                         | SQLite `apply` with no transaction waits for the busy timeout of the connection, then fails.                                                                                                                                                                                                                                                                                                                                                                                            |
| `Keeping the rows of a table that other tables reference needs foreign keys off, …`          | SQLite `apply` with `rows: 'keep'`, in a transaction of the caller, with foreign keys on, and another table refers to a stale table. Nothing changes.                                                                                                                                                                                                                                                                                                                                   |
| `foreign key mismatch - …`, `no such table: main.…`                                          | SQLite `apply` with `rows: 'keep'` and foreign keys on, and a foreign key refers to a table or a key that is not there. In a transaction of the caller, the same `apply` can be the one that makes it: call `apply` outside a transaction. Else make the table or the key first. The table that refers to it can also be one that is not in the declaration. Nothing changes.                                                                                                           |
| `The dev database cannot make …, so apply cannot try its writes with foreign keys on. …`     | SQLite `apply` with `rows: 'keep'` and foreign keys on makes a key after the table that refers to it, and the database stores an object that needs a module, a function or a collation that `devDatabase` does not have. The `cause` has the error of SQLite, and the text ends with the error of the first try. Nothing changes.                                                                                                                                                       |
| `The kept rows break a foreign key: …`                                                       | SQLite `apply` with `rows: 'keep'`, and `PRAGMA foreign_key_check` finds a kept row that refers to no row. The database stays as it was.                                                                                                                                                                                                                                                                                                                                                |
| `… references …, which the declaration no longer names.`                                     | SQLite `apply`, and a table that stays still has a foreign key to a table that the declaration no longer names. Nothing changes.                                                                                                                                                                                                                                                                                                                                                        |
| `The removal of … breaks the view …`                                                         | SQLite `apply` dropped a table that the declaration no longer names, and a view compiled before the drop and does not compile after it. The `cause` has the error of SQLite. Nothing changes.                                                                                                                                                                                                                                                                                           |
| `The rebuild breaks the view …`                                                              | SQLite `apply` with `rows: 'keep'`, and a view compiled before the rebuild and does not compile after it. The `cause` has the error of SQLite. The database stays as it was.                                                                                                                                                                                                                                                                                                            |
| The error of the database                                                                    | `apply` fails on a statement, a copy, a foreign key or a lock. The transaction rolls back, and the database stays as it was. The package does not wrap it.                                                                                                                                                                                                                                                                                                                              |

## What the package does not do

- **It keeps no migration files and no history of versions.** The declaration is the one source of the shape. The ledger has one row for each object, not one for each change.
- **It does not find a rename.** A renamed table or column is one object or column dropped and one made. Copy the values yourself before `apply`.
- **It does not change data.** It runs no data migration and writes no seed rows. A host writes them after `apply`.
- **It does not change an object in place.** It does no `ALTER` for each difference, as Atlas, pg-schema-diff, EF Core and Prisma do. A diff needs a dev database or a reader of the catalog that knows every clause of every engine ([ADR 0009](./docs/adr/0009-postgres-and-sql-server-compare-a-checksum-of-each-declared-statement-with-a-ledger-row-and-need-no-dev-database.md)).
- **It does not change objects online.** It runs in one transaction, so it does no `CREATE INDEX CONCURRENTLY` and no online rebuild. A rebuild locks the table until the commit. SQL Server full-text DDL is the one exception: it runs outside the transaction ([ADR 0019](./docs/adr/0019-sql-server-full-text-ddl-runs-outside-the-transaction-of-apply-each-statement-under-a-session-lock-that-it-releases-itself.md)).
- **It does not wait for a full-text index to fill.** SQL Server populates it in the background after `apply`.
- **It does not see a hand edit on Postgres or SQL Server.** It sees only the checksum of the statement that it applied.
- **It does not drop an object that no ledger row of its `name` owns, except an index or a trigger on a declared table.** An object that a version before the ledger made and that no declaration names stays. Drop it with your own SQL. `apply` never drops a schema.
- **It does not keep grants, policies, or comments that it does not declare.** The host grants again after `apply`. On Postgres, the declaration describes its own objects ([ADR 0017](./docs/adr/0017-a-postgres-declaration-describes-its-objects-with-comment-statements-each-with-a-ledger-row-of-its-own.md)).
- **It does not support MySQL or MariaDB yet.**

What is in the package now, what comes later, and what never comes:

| Now                                                                                                                                                                                                                                                                                                                           | Later                                                                                                                                           | Never                                                                                |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| Tables, indexes, views, sequences, functions, procedures, triggers and schemas on SQLite, Postgres and SQL Server (SQLite: also virtual tables; Postgres and SQL Server: DML triggers). Object comments on Postgres. Full-text catalogs and indexes on SQL Server. `drift`, `check`, `apply`. `rows: 'replace'` and `'keep'`. | Materialized views, types and enums, policies and grants on Postgres and SQL Server. `MS_Description` on SQL Server (#6949). MySQL and MariaDB. | Migration files. Renames. `ALTER` for each difference. A dev database in production. |

## Who uses it

zukhruf's own SQLite packages use `./sqlite`. `@zukhruf/sqlite-queue`, `@zukhruf/sqlite-notify`, `@zukhruf/model-middleware`, `@zukhruf/embeddings`, `@zukhruf/event-detection` and `@zukhruf/checkpoint` give their declarations to `@zukhruf/database`, which provisions them (root ADR 0016, #9063, #9064, #9371, #9372). The other moves follow the release, each with its backlog item.

| Consumer                                               | How                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Record                             |
| ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- |
| `@zukhruf/sqlite-notify`                               | `Notifications` takes a `SqliteDatabase` and provisions its three tables at its first `listen` or `notify`, with rows `'keep'`; `NotificationsThread` builds its own `SqliteDatabase` over the path in its thread. The package exports no declaration, and the file records no release: one release of the package works on a file.                                                                                                                                          | notify ADRs 0015 and 0017, #9372   |
| `@zukhruf/embeddings`, `@zukhruf/event-detection`      | `Collection` takes a `SqliteDatabase` and provisions its documents table (rows `replace`, since each row comes again from the cache) and its cache (rows `keep`) at each operation, synchronously; `EventDetector` takes a `SqliteDatabase` and provisions its tables (rows `replace`, since each row derives from the reports that the host adds) at each operation, synchronously (root ADR 0016).                                                                         |
| The other importers of `@zukhruf/sqlite-drift`         | 24 files move to `@zukhruf/schema-drift/sqlite`: elt 10, context-compiler 6, deepagents 8. `Declaration` becomes `SqliteDeclaration`, `rows` moves from the constructor to `apply`, and `drift(...)` gives a report in place of a string.                                                                                                                                                                                                                                    | ADR 0006                           |
| `@zukhruf/checkpoint`                                  | `CheckpointStore` takes a `SqliteDatabase`, `PostgresDatabase` or `SqlServerDatabase` and provisions its two tables at its first operation, with rows `'keep'`; the package exports no declaration and no store of an engine (#9064).                                                                                                                                                                                                                                        | checkpoint ADR 0021, root ADR 0016 |
| elt-postgresql                                         | Exports the `warehouse` declaration of its fixed tables, views, functions, sequences and schemas. The hosts apply it at start; each load's `CheckpointStore` provisions its two checkpoint tables itself (checkpoint ADR 0021).                                                                                                                                                                                                                                              | #2625                              |
| `@zukhruf/model-middleware`                            | Its one `ModelCacheStore(database, { table })` gives `@zukhruf/database` the declaration of its table for SQLite, Postgres or SQL Server, with rows `keep`; the database provisions it at the store's first operation (root ADR 0016).                                                                                                                                                                                                                                       |
| `@zukhruf/database`                                    | Builds a `SqliteDeclaration`, `PostgresDeclaration` or `SqlServerDeclaration` from each store's `{ name, statements }`, with its ledger in the database's schema, and runs `apply` (or `check` under `migrate: false`) once for each declaration name, at a store's first operation (root ADR 0016).                                                                                                                                                                         |
| `@zukhruf/mutex` database lock stores                  | `new PostgresStore(database, …)` and `new SqlServerStore(database, …)` take a database of `@zukhruf/database` and hand their unexported declarations to its `provision` at their first `acquire`, `tryAcquire` or `isHeld`, with rows `'keep'` only, so the token sequence never starts again; over a database built with `migrate: false` they only check. The MySQL and MariaDB stores keep the errors of the database until this package has a MySQL-family path (#7003). | mutex ADR 0048, #9184              |
| elt-sqlite, elt-sqlserver                              | Each exports one `warehouse` declaration of its fixed objects; the checkpoint tables are the `CheckpointStore`'s own, which each load provisions (checkpoint ADR 0021); elt-sqlite also exports `catalog`, the descriptions and the catalog view, for a file that only takes published views. A load only checks, and the hosts apply (elt #6877).                                                                                                                           |
| elt-sqlite load output, the vectorizer keyword indexes | Stay the output of a load, which elt makes from DDL text, outside this package: their names come from the host's data, so no ledger row names them (elt #7518, elt-postgresql ADR 0014). elt keeps copies of the replace set and the table rebuild until a ledger-free reconciler takes them (#7549).                                                                                                                                                                        |
| deepagents stores                                      | Export their declarations and only check when they open.                                                                                                                                                                                                                                                                                                                                                                                                                     | #6878                              |
| context-compiler hosts                                 | Apply the declarations of the stores that they use.                                                                                                                                                                                                                                                                                                                                                                                                                          | #6879                              |
| capricious `apps/scifact` (retrieval-eval until #8172) | Its `Fts5Indexer` applies one `SqliteDeclaration` of the passages table and its FTS5 table with `rows: 'replace'` to each new index (`src/indexing/fts5-indexer.ts`).                                                                                                                                                                                                                                                                                                        | #7685                              |

## The same concepts in other systems

| Concept                                                 | Other systems                                                                                                                                                                                                                                                                                                   |
| ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Schema drift, declarative schema management             | [Atlas](https://atlasgo.io/concepts/declarative-vs-versioned) (`schema apply`), Liquibase (drift reports), Prisma `db push`, Drizzle Kit `push`, DacFx and SqlPackage `Publish`.                                                                                                                                |
| A checksum of each applied unit                         | Liquibase `DATABASECHANGELOG.MD5SUM` for each changeset (`CheckSum.java:85-90`, `StandardChangeLogHistoryService.java:553`). Flyway's `checksum` column and `validate` ("Migration checksum mismatch", `ValidateVerbExtension.java:269`).                                                                       |
| The host applies, the package checks                    | Spring Batch `spring.batch.jdbc.initialize-schema=never`, Django `migrate`, Hangfire `PrepareSchemaIfNecessary = false`, pg-boss `migrate: false`, Temporal's check of the schema version at start. `@zukhruf/mutex`'s lock stores already run no DDL.                                                          |
| A lock around apply only                                | Flyway `pg_try_advisory_xact_lock` (`PostgreSQLAdvisoryLockTemplate.java:101`) and `sp_getapplock` (`SQLServerApplicationLockTemplate.java:66`), EF Core 9 `sp_getapplock '__EFMigrationsLock'` (`SqlServerHistoryRepository.cs:169`), golang-migrate `pg_advisory_lock` (`database/postgres/postgres.go:241`). |
| Rebuild a table and keep its rows                       | DacFx: `CREATE TABLE tmp_ms_xx_<t>`, `SET IDENTITY_INSERT ON`, `INSERT … SELECT … ORDER BY` the key, `DROP TABLE`, `sp_rename`, in one transaction with `SET XACT_ABORT ON`. SQLite's 12 steps of "Making Other Kinds Of Table Schema Changes".                                                                 |
| Block a change that loses data                          | DacFx `BlockOnPossibleDataLoss`, Atlas lint (destructive changes), Prisma `db push --accept-data-loss`. This package does not block ([ADR 0013](./docs/adr/0013-a-column-that-the-declaration-drops-loses-its-data-as-the-declaration-states.md)).                                                              |
| Compare the stored text with a copy in the dev database | Röthlisberger's SQLite migrator: it makes the declaration in memory and compares `sqlite_schema`.                                                                                                                                                                                                               |
| Rebuild with a map of renamed columns                   | sqlite-utils `table.transform()`: it rebuilds a table with the 12 steps, keeps the rows, and takes a map of renamed columns. SQLite `rows: 'keep'` has no such map ([ADR 0003](./docs/adr/0003-keep-rows-rebuilds-a-table-and-keeps-its-references.md)).                                                        |
| Find a declaration that changed                         | Android Room (`RoomConnectionManager.kt`): Room keeps a version number, and a hash of the declaration finds a number that a person forgot to raise ([ADR 0001](./docs/adr/0001-compare-the-text-that-sqlite-stores.md)).                                                                                        |
| A description of an object                              | Atlas's `comment` attribute, applied alone with `COMMENT ON` when only it changes (`sql/postgres/migrate.go:361-370`). DacFx's `MS_Description` extended properties, published with `sp_addextendedproperty` and `sp_updateextendedproperty`.                                                                   |
| Dev database                                            | Atlas's dev database, Prisma's shadow database. Only the SQLite path has one, in memory.                                                                                                                                                                                                                        |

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
  | 'trigger' // SQLite; a DML trigger on Postgres and SQL Server
  | 'index'
  | 'view'
  | 'sequence'
  | 'function'
  | 'procedure'
  | 'schema'
  | 'comment' // Postgres only, for now
  | 'fulltext catalog' // SQL Server only
  | 'fulltext index'; // SQL Server only

/** One declared object that does not fit. */
export type DriftedObject = {
  /** Qualified on Postgres and SQL Server: '_warehouse.extraction_coverage'. An index on SQL Server: 'dbo.runs.runs_by_name'. A trigger on Postgres: 'app.runs.runs_audited'; on SQL Server: 'dbo.runs_audited'. A full-text index on SQL Server: its table, 'dbo.docs'; a full-text catalog: its name, 'docs_catalog'. A comment on Postgres: the kind of its target and its name, 'column _warehouse.extraction_coverage.stream'. */
  readonly name: string;
  readonly kind: ObjectKind;
  readonly drift: 'missing' | 'stale';
};

/** An object that the name of the declaration owns in the ledger and that the declaration no longer names. The next apply drops it, or refuses a table with rows under rows 'keep' (ADR 0002). */
export type Leftover = {
  /** As the ledger names it: qualified on Postgres and SQL Server. */
  readonly name: string;
  readonly kind: ObjectKind;
};

export type DriftReport = {
  /** The drift of the declared objects only: a leftover never changes it. */
  readonly drift: Drift;
  /** Each missing or stale object, in the order of the declaration. Empty when drift is 'fits'. */
  readonly objects: readonly DriftedObject[];
  /** Each object that the ledger says the name owns, that the declaration no longer names and that the database still stores, by kind, then name. */
  readonly leftovers: readonly Leftover[];
};

/** A table that apply would drop, since the declaration no longer names it as a table, and that has rows. */
export type RemovedTable = {
  readonly name: string;
  readonly kind: 'table';
  readonly drift: 'removed';
  readonly rows: number;
};

/** check found an object that is missing or stale, or apply with rows 'keep' found a table with rows that the declaration no longer names as a table. The next step: apply the declaration, or move the rows. */
export class SchemaDriftError extends Error {
  readonly objects: readonly (DriftedObject | RemovedTable)[];
}
```

```ts
// @zukhruf/schema-drift/sqlite
import type { DatabaseSync } from 'node:sqlite';

export type {
  Drift,
  DriftedObject,
  DriftReport,
  Leftover,
  ObjectKind,
  RemovedTable,
  Rows,
} from '@zukhruf/schema-drift';

export class SqliteDeclaration {
  /** The statements as the caller gave them, in order, frozen. */
  readonly statements: readonly string[];
  /** name owns each object of the declaration in the ledger: '<npm package>/<declaration>'. devDatabase opens the empty database in memory. The declaration closes it. */
  constructor(
    statements: readonly string[],
    options: {
      readonly name: string;
      readonly devDatabase?: () => DatabaseSync;
    },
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

// PostgresQueryable is the port of @zukhruf/sql/postgres.

export type {
  Drift,
  DriftedObject,
  DriftReport,
  Leftover,
  ObjectKind,
  RemovedTable,
  Rows,
} from '@zukhruf/schema-drift';

/** Each element is a CREATE statement, or a COMMENT ON statement that describes an object of an earlier element. */
export class PostgresDeclaration {
  /** The statements as the caller gave them, in order, frozen. */
  readonly statements: readonly string[];
  /** name owns each object of the declaration in the ledger: '<npm package>/<declaration>'. ledgerSchema is the schema of the ledger table. Default: 'public'. */
  constructor(
    statements: readonly string[],
    options: { readonly name: string; readonly ledgerSchema?: string },
  );
  /** Each query gets the signal. */
  drift(
    queryable: Pick<PostgresQueryable, 'query'>,
    options?: { readonly signal?: AbortSignal },
  ): Promise<DriftReport>;
  /** Throws SchemaDriftError when the drift is not 'fits'. */
  check(
    queryable: Pick<PostgresQueryable, 'query'>,
    options?: { readonly signal?: AbortSignal },
  ): Promise<void>;
  /** The host chooses rows when it applies. It has no default. An aborted signal rejects before the transaction begins. */
  apply(
    queryable: PostgresQueryable,
    options: { readonly rows: Rows; readonly signal?: AbortSignal },
  ): Promise<void>;
}
```

```ts
// @zukhruf/schema-drift/sqlserver

// SqlServerQueryable is the port of @zukhruf/sql/sqlserver.

export type {
  Drift,
  DriftedObject,
  DriftReport,
  Leftover,
  ObjectKind,
  RemovedTable,
  Rows,
} from '@zukhruf/schema-drift';

export class SqlServerDeclaration {
  /** The statements as the caller gave them, in order, frozen. */
  readonly statements: readonly string[];
  /** name owns each object of the declaration in the ledger: '<npm package>/<declaration>'. ledgerSchema is the schema of the ledger table. Default: 'dbo'. */
  constructor(
    statements: readonly string[],
    options: { readonly name: string; readonly ledgerSchema?: string },
  );
  /** Each query gets the signal. */
  drift(
    queryable: Pick<SqlServerQueryable, 'query'>,
    options?: { readonly signal?: AbortSignal },
  ): Promise<DriftReport>;
  /** Throws SchemaDriftError when the drift is not 'fits'. */
  check(
    queryable: Pick<SqlServerQueryable, 'query'>,
    options?: { readonly signal?: AbortSignal },
  ): Promise<void>;
  /** The host chooses rows when it applies. It has no default. An aborted signal rejects before the transaction begins. */
  apply(
    queryable: SqlServerQueryable,
    options: { readonly rows: Rows; readonly signal?: AbortSignal },
  ): Promise<void>;
}
```

## Documentation

**Decisions**

ADRs 0001 to 0005 are the decisions of `@zukhruf/sqlite-drift`, which moved into this package with their numbers.

- [ADR 0001](./docs/adr/0001-compare-the-text-that-sqlite-stores.md): compare the text that SQLite stores.
- [ADR 0002](./docs/adr/0002-a-stale-object-replaces-the-whole-declaration.md): a stale object replaces the whole declaration.
- [ADR 0003](./docs/adr/0003-keep-rows-rebuilds-a-table-and-keeps-its-references.md): keep rows rebuilds a table and keeps its references.
- [ADR 0004](./docs/adr/0004-a-statement-owns-the-objects-its-create-makes.md): a statement owns the objects its CREATE makes.
- [ADR 0005](./docs/adr/0005-the-caller-can-give-the-dev-database.md): the caller can give the dev database.
- [ADR 0006](./docs/adr/0006-the-package-is-zukhruf-schema-drift-with-one-import-path-for-each-engine-and-sqlite-drift-moves-into-it.md): the package is `@zukhruf/schema-drift`, with one import path for each engine, and sqlite-drift moves into it.
- [ADR 0007](./docs/adr/0007-the-package-declares-its-objects-the-host-applies-them-and-the-package-only-checks-when-it-opens.md): the package declares its objects, the host applies them, and the package only checks when it opens (superseded for the stores by [root ADR 0016](../../docs/adr/0016-a-store-is-one-class-for-each-concept-over-a-database-that-the-host-builds-once.md) on 2026-12-17).
- [ADR 0008](./docs/adr/0008-the-sqlite-path-keeps-the-design-of-sqlite-drift-and-adds-check-and-a-report-of-each-object.md): the SQLite path keeps the design of sqlite-drift, and adds check and a report of each object.
- [ADR 0009](./docs/adr/0009-postgres-and-sql-server-compare-a-checksum-of-each-declared-statement-with-a-ledger-row-and-need-no-dev-database.md): Postgres and SQL Server compare a checksum of each declared statement with a ledger row, and need no dev database.
- [ADR 0010](./docs/adr/0010-a-checksum-covers-the-tokens-of-a-statement-and-comments-and-the-spaces-between-tokens-are-not-drift.md): a checksum covers the tokens of a statement, and comments and the spaces between tokens are not drift.
- [ADR 0011](./docs/adr/0011-the-constructor-reads-the-kind-and-the-qualified-name-of-each-statement-from-its-head-and-refuses-one-it-cannot-read.md): the constructor reads the kind and the qualified name of each statement from its head, and refuses one it cannot read (superseded in part by ADR 0017).
- [ADR 0012](./docs/adr/0012-keep-rows-rebuilds-a-stale-table-and-replace-drops-and-makes-each-stale-object.md): keep rows rebuilds a stale table, and replace drops and makes each stale object (superseded in part by ADR 0017 and ADR 0018).
- [ADR 0013](./docs/adr/0013-a-column-that-the-declaration-drops-loses-its-data-as-the-declaration-states.md): a column that the declaration drops loses its data, as the declaration states.
- [ADR 0014](./docs/adr/0014-apply-takes-a-lock-that-its-transaction-owns-and-reads-the-ledger-again-inside-it.md): apply takes a lock that its transaction owns, and reads the ledger again inside it.
- [ADR 0015](./docs/adr/0015-the-postgres-and-sql-server-paths-take-a-driver-free-session-a-fourth-copy-of-the-session-ports.md): the Postgres and SQL Server paths take a driver-free session, a fourth copy of the session ports (superseded: they take `PostgresQueryable` and `SqlServerQueryable` of `@zukhruf/sql`, #6882).
- [ADR 0016](./docs/adr/0016-the-package-owns-one-error-class-schemadrifterror-and-every-other-error-is-the-error-of-the-database.md): the package owns one error class, `SchemaDriftError`, and every other error is the error of the database.
- [ADR 0017](./docs/adr/0017-a-postgres-declaration-describes-its-objects-with-comment-statements-each-with-a-ledger-row-of-its-own.md): a Postgres declaration describes its objects with COMMENT statements, each with a ledger row of its own.
- [ADR 0018](./docs/adr/0018-a-stale-function-is-replaced-with-the-views-that-call-it.md): a stale function is replaced with the views that call it.
- [ADR 0019](./docs/adr/0019-sql-server-full-text-ddl-runs-outside-the-transaction-of-apply-each-statement-under-a-session-lock-that-it-releases-itself.md): SQL Server full-text DDL runs outside the transaction of apply, each statement under a session lock that it releases itself.

## Development

This package is part of the [zukhruf](../../README.md) workspace. Run the commands from the workspace root.

```sh
npm install
npx nx run schema-drift:test        # builds, then runs the tests in src/
npx nx run schema-drift:typecheck   # formats, lints, then type checks
npx nx run schema-drift:build       # compiles src/ to dist/
```

```
src/
  index.ts                            the root entry point: the shared types and SchemaDriftError
  drift.ts                            Drift, Rows, ObjectKind, DriftedObject, DriftReport, Leftover, RemovedTable
  ownership.ts                        the name, the refusal of another owner's objects, and the leftovers, for each engine
  schema-drift-error.ts               SchemaDriftError
  sqlite.ts                           the ./sqlite entry point
  sqlite/sqlite-declaration.ts        SqliteDeclaration
  sqlite/sqlite-declaration.test.ts   the tests, on real SQLite files
  postgres.ts                         the ./postgres entry point
  postgres/postgres-statement.ts      the tokens, the checksum and the head of a statement or a comment
  postgres/postgres-declaration.ts    PostgresDeclaration
  postgres/postgres-declaration.test.ts   the tests, on a real Postgres of @zukhruf/testing/postgres
  sqlserver.ts                        the ./sqlserver entry point
  sqlserver/sqlserver-statement.ts    the tokens, the checksum and the head of a statement
  sqlserver/sqlserver-declaration.ts  SqlServerDeclaration
  sqlserver/sqlserver-declaration.test.ts the tests, on a real SQL Server of @zukhruf/testing/sqlserver
```
