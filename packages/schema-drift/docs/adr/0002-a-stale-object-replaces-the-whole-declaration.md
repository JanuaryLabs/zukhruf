# A stale object replaces the whole declaration

Amended on 2026-12-03 (#7069): `apply` drops each index on a declared table that the declaration does not name, with `rows: 'replace'` and with `rows: 'keep'`, on each engine. On SQLite, which can declare a trigger, it drops each such trigger too. A Postgres or SQL Server declaration declares its triggers since #7060 step a (320e8877), but there `apply` still keeps each trigger the declaration does not name until #7060 step c, and a rebuild makes those triggers of the table again: another process can rely on a trigger on a declared table, as the `PostgresNotifyChangeSource` of deepagents does on the tables of its stream store. An index that the table's own `CREATE TABLE` makes (a primary key, a unique constraint, an `INDEX` that a SQL Server `CREATE TABLE` names, `sqlite_autoindex_*`) stays, and so does every object on a table that the declaration does not name. A rebuild ([ADR 0003](./0003-keep-rows-rebuilds-a-table-and-keeps-its-references.md), [ADR 0012](./0012-keep-rows-rebuilds-a-stale-table-and-replace-drops-and-makes-each-stale-object.md)) no longer makes such an index again. Ezz ruled it: "we need to follow leaders", then "be strict and follow leaders". The leaders drop them by default, and drop a trigger only where a trigger can be declared: sqlpackage publish (`DropIndexesNotInSource`, `DropConstraintsNotInSource` and `DropDmlTriggersNotInSource` are True, [sqlpackage-publish](https://learn.microsoft.com/sql/tools/sqlpackage/sqlpackage-publish)), Atlas `schema apply` (`sql/internal/sqlx/diff.go`: `DropIndex`, `DropForeignKey`, `DropCheck`), Skeema `push` (an index or foreign key drop is not unsafe, `internal/tengo/table_alter_clause.go`) and Prisma (`sql_schema_differ.rs`: `DropIndex`, `DropForeignKey`). The trigger case was deepagents #6878: it shortened the Postgres index names of its stores, and each old database kept the old index next to the new one. A host that wants an index of its own on a declared table declares it in a declaration that composes the package's. `drift` and `check` do not report these objects yet. A constraint that `ALTER TABLE ADD CONSTRAINT` adds to a declared Postgres or SQL Server table is not dropped yet: the catalog does not record which statement made a constraint. The consequence below that `apply` does not drop an object that the declaration does not name now holds for every object but these.

`rows: 'keep'` changes this decision for a caller that asks for it. See [ADR 0003](./0003-keep-rows-rebuilds-a-table-and-keeps-its-references.md).

When a stored object is not as declared, `apply` must make it as declared. Röthlisberger's migrator keeps the rows: it does the 12 steps of SQLite to change a table, and it copies the rows into the new table. The first callers of this package keep data that they can make again: a new run makes the stored data again, and they have no migrations. A caller that must keep its rows asks `drift` and changes its tables itself.

`node:sqlite` turns on foreign keys by default. SQLite cannot drop a table while rows of another table refer to its rows. Thus `apply` cannot replace only the stale table when another table refers to it. For example, a table of results can refer to a table of runs.

## Considered Options

- **Change each stale table and keep its rows.** The callers do not need the rows, and the 12 steps cannot change every column, for example a new column that is NOT NULL with no default.
- **Replace only the stale objects.** This fails when another table refers to a stale table.
- **Replace every object of the declaration when one is stale, and only make the missing ones when none is stale.** This option was selected. `apply` drops every stored declared object in the reverse order of the declaration, then makes all of them in order. The owned objects go with their declared objects ([ADR 0004](./0004-a-statement-owns-the-objects-its-create-makes.md)).

## Consequences

- One stale table empties every table of its declaration. A caller that wants one table to keep its rows when another changes gives each table its own declaration.
- A declaration lists a table before the tables that refer to it.
- A new object in a declaration keeps the rows of the other objects: `apply` only makes the missing object.
- `apply` does not drop an object that the declaration does not name.
