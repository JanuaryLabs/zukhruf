# Keep rows rebuilds a stale table, and replace drops and makes each stale object

Superseded in part on 2026-12-03 (#7069): `apply` drops the indexes on a declared table that the declaration does not name before it rebuilds or replaces the table, so a rebuild makes none of them again. Since 2026-12-03 (#7060, step a) a declared trigger is made from its statement at its own place in the declaration, after the copy, and since #7060 step c `apply` drops each trigger on a declared table or view that the declaration does not declare before the rebuild, so steps 1 and 7 below read and make no trigger, and the capture of triggers from the catalog is gone. A disabled undeclared SQL Server trigger is no longer disabled again: it is dropped ([ADR 0002](./0002-a-stale-object-replaces-the-whole-declaration.md)).

Superseded in part on 2026-12-02 (#2625) for a stale function and for comments. A stale function is replaced with the views that call it ([ADR 0018](./0018-a-stale-function-is-replaced-with-the-views-that-call-it.md)). On Postgres, the declared comments of a rebuilt table and of each object made again come back ([ADR 0017](./0017-a-postgres-declaration-describes-its-objects-with-comment-statements-each-with-a-ledger-row-of-its-own.md)).

> **Design accepted 2026-12-01.** Built on Postgres and SQL Server.

Status: Accepted 2026-12-01 (backlog #2625).

Decision-makers: Ezz, with the session ab798a6e. Ezz ruled the steps of `replace` and `keep`, one transaction, and no `ALTER` for each difference (2026-12-01). The session chose to rename the old table away first, to replace the declared tables that refer to a replaced table, and to make undeclared indexes and triggers again.

On Postgres and SQL Server, `drift` knows which objects are missing or stale, but not how a stale one differs ([ADR 0009](./0009-postgres-and-sql-server-compare-a-checksum-of-each-declared-statement-with-a-ledger-row-and-need-no-dev-database.md)). The main path of the leaders is one `ALTER` for each difference: Atlas, pg-schema-diff, pg-delta, EF Core and Prisma. A diff needs the shape of the declared object, so a dev database or a parser. With neither, `apply` can only make the object again from its statement.

DacFx rebuilds a table when it cannot change it in place. Its publish script, in one transaction with `SET XACT_ABORT ON`:

1. `CREATE TABLE [dbo].[tmp_ms_xx_Sites]` with the new shape.
2. `SET IDENTITY_INSERT [dbo].[tmp_ms_xx_Sites] ON`, `INSERT INTO … SELECT … FROM [dbo].[Sites] ORDER BY [Id] ASC`, `SET IDENTITY_INSERT … OFF`.
3. `DROP TABLE [dbo].[Sites]`, `EXECUTE sp_rename N'[dbo].[tmp_ms_xx_Sites]', N'Sites'`.

DacFx drops the foreign keys of other tables and the schema-bound views first, and makes them again after. SQL Server refuses `DROP TABLE` while a foreign key refers to the table (error 3726) or a schema-bound view reads it (3729). Postgres refuses `DROP TABLE` while a view or a foreign key depends on it (2BP01), unless `CASCADE`, which drops them.

Postgres gives names to the objects that a table makes: `<table>_pkey`, `<table>_<column>_key`, `<table>_<column>_seq`. Index and constraint names are unique in a schema. A table made under a temporary name gets the temporary names, and a rename of the table does not rename them. sqlite-drift renames the old table away first, so the declared text stays as declared ([sqlite-drift ADR 0003](./0003-keep-rows-rebuilds-a-table-and-keeps-its-references.md)).

## Decision

`apply` works on the stale and the missing objects, in the order of the declaration, in one transaction. It makes each missing object from its statement. Each stale view, function, procedure and index has no rows, so `apply` replaces it: it drops it and makes it from its statement.

With `rows: 'replace'`, a stale table is dropped and made from its statement:

1. Its dependents are read from the catalog and dropped: the views that read it, and the foreign keys of other tables that refer to it.
2. Each declared table that refers to it is replaced too, so no kept row refers to a row that is gone.
3. After the table, its dependents are made again: a declared view from its statement, any other view and foreign key from the definition read in step 1. A row of an undeclared table that refers to a row that is gone makes the foreign key fail, and `apply` rolls back.
4. A stale sequence is dropped and made from its statement.

With `rows: 'keep'`, a stale table is rebuilt:

1. `apply` reads from the catalog the views that read the table, the foreign keys that refer to it, and its indexes and triggers that the declaration does not name, with their definitions (`pg_get_viewdef`, `pg_get_constraintdef`, `pg_get_indexdef`, `pg_get_triggerdef`; `OBJECT_DEFINITION` and `sys.foreign_keys` on SQL Server).
2. It drops those views and foreign keys.
3. It renames the old table to a temporary name, and renames away its constraints, its indexes and its owned sequences, so each declared name is free.
4. It makes the table from its statement, under its declared name.
5. It copies the columns that both tables have, by name, read from the catalog of the target, in the order of the old table's primary key. It writes the stored values of identity columns (`OVERRIDING SYSTEM VALUE`; `SET IDENTITY_INSERT ON`). It skips the columns that the database computes.
6. On Postgres, it sets each identity sequence to the largest copied value (`setval`). SQL Server moves the identity on its own.
7. It drops the old table, and makes again the indexes and triggers of step 1.
8. It makes again the foreign keys and the views of step 1. On SQL Server, it runs `sp_refreshview` on each view that is not schema-bound and that reads the table.

A stale sequence with `rows: 'keep'` keeps its last value: `apply` reads it, makes the sequence from its statement, and sets the value again.

Postgres runs it in `session.transaction`. SQL Server runs `SET XACT_ABORT ON` and `BEGIN TRANSACTION` in `session.transaction`, so each error rolls back all of it.

## Considered Options

- **`ALTER` for each difference**, as Atlas, pg-schema-diff, pg-delta, EF Core and Prisma. It needs a diff, so a dev database or a reader of each clause. The no-dev-database ruling of ADR 0009 rejects it.
- **Make the new table under a temporary name, then rename it**, as DacFx. On Postgres the table keeps the temporary names of its key, its indexes and its sequences, so a rebuilt database has other names than a new one. Renaming the old table away first gives the declared names on both engines.
- **`DROP TABLE … CASCADE` on Postgres.** It drops the dependents with no record of them. A view that the declaration does not name would be gone.
- **Replace the whole declaration when one object is stale**, as sqlite-drift ADR 0002. SQLite needs it because a table cannot drop while a foreign key refers to it with foreign keys on. Here `apply` drops and makes the dependents, so only the stale tables, and the declared tables that refer to them, lose their rows.
- **Leave undeclared indexes and triggers gone after a rebuild.** A host that added an index of its own would lose it with no notice. sqlite-drift makes them again too.
- **Rename the old table away, make the declared one, copy, drop, and make the dependents again.** This option was selected.

## Consequences

- A rebuild takes an `ACCESS EXCLUSIVE` lock (Postgres) or a schema modification lock (SQL Server) on the table until the commit. A large table blocks its readers for the length of the copy.
- The grants, the comments and the policies of a rebuilt table and of a view made again are gone. The host grants again after `apply`.
- A view of another package that reads a rebuilt table is made again from its definition. When it names a column that the declaration dropped, `apply` fails with the error of the database.
- `apply` does not run online. `CREATE INDEX CONCURRENTLY` cannot run in a transaction, so it is not used.

## Confirmation

- DacFx publish script (`~/.claude/scratch/schema-drift-research/docs/dacfx-publish-sample.sql`, lines 55-93): `tmp_ms_xx_`, `SET XACT_ABORT ON`, `SET IDENTITY_INSERT ON`, `ORDER BY [Id] ASC`, `DROP TABLE`, `sp_rename`.
- sqlite-drift ADR 0003: rename the old table away first.
- The build step tests, on each engine: keep rows of the common columns; keep identity values, and the next insert gets a larger id; a view of another package survives a rebuild; a foreign key of another table survives; an undeclared index survives; a stale sequence keeps its value; a row that does not fit rolls back the whole `apply`; replace replaces the declared referring table; the names of the key and the sequences equal those of a new database.
