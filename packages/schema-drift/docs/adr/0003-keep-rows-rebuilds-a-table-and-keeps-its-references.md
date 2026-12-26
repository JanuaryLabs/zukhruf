# Keep rows rebuilds a table and keeps its references

Amended on 2026-12-25 (#10599): when SQLite refuses an `apply` with `rows: 'keep'` that owns its transaction and has foreign keys on, `apply` rolls back and tries once more with foreign keys off. With foreign keys on, SQLite compiles a write to a table only when each key that the table refers to exists ([foreignkeys.html](https://sqlite.org/foreignkeys.html#fk_indexes)), and `apply` makes a missing table and a declared `UNIQUE` index after the copies. Thus a stale table that referred to a key of the same `apply` failed at each call with `foreign key mismatch` or `no such table`, and two stale tables that got references to each other failed too.

**The second try commits only what SQLite takes with foreign keys on, and SQLite is asked, not predicted.** With foreign keys off, SQLite compiles a write without a look at the keys, and the pragma does nothing in a transaction ([pragma.html](https://sqlite.org/pragma.html#pragma_foreign_keys)), so a write with `WHERE 0` in the transaction of `apply` proves nothing about them. `PRAGMA foreign_key_check` works there and still runs, but it finds a missing parent table only through a row that has a value. Thus `apply` makes the stored objects in a dev database ([ADR 0005](./0005-the-caller-can-give-the-dev-database.md)), turns foreign keys on there, and compiles a `DELETE`, an `INSERT` and an `UPDATE` of each table, as it already does for a rebuilt table. SQLite then looks for each parent, and compiles each trigger and each action of a foreign key itself.

The dev database does not have what only the connection of the host has: its functions, its settings such as `trusted_schema`, and its `TEMP` triggers. Thus `apply` compiles the same writes in the database too, in its transaction. Foreign keys are off there, so a write to a parent does not compile the actions, but each table that an action writes gets a write of its own, and that write compiles the triggers of the table. The database finds what is wrong on the connection in these writes, and the dev database finds a parent or a key that is not there. An error of SQLite in one of the two rolls the second try back. Three more faults needed a line each: only `SET DEFAULT` compiles a `DEFAULT`, so the database also compiles an `INSERT` of the defaults into each table; an action between two `TEMP` tables of the host fires a `TEMP` trigger, so the database also compiles the writes of each `TEMP` table; and the depth of a chain of actions counts against the `triggerDepth` limit, so the dev database gets the limits of the connection.

**The limit of the second try, which we accept.** No pair of databases closes this class. The actions of a foreign key compile only with foreign keys on, which SQLite does not turn on in the transaction of `apply`, so only the dev database compiles them, and a second database never equals the connection of the host. It can lack a function, a collation, a virtual-table module, an authorizer, a `TEMP` object or an attached database, or have a different one. When such a difference meets the action of a foreign key, `apply` can commit a schema where one statement then fails, which it refused before this change. One such case is known: a chain of `ON DELETE CASCADE` that fits the `triggerDepth` limit in the dev database and gets one step longer through a `TEMP` trigger of the host. The statement fails and changes no row. The host corrects the declaration, or gives the connection what it lacks, and gives `devDatabase` the same setup. The README tells the host this.

The first try is what `apply` did before, with one difference: in its own transaction, the copy is `INSERT OR ABORT`, so an `ON CONFLICT` clause of the declared table has no effect in it. With a plain `INSERT`, `REPLACE` and `IGNORE` removed kept rows. So `apply` refuses nothing else that it did before this change, also not a table whose parent was missing before, or whose parent a later declaration makes.

In a transaction of the caller, nothing changes, the text of the errors too. SQLite keeps one count, for the whole connection, of the rows that wait for a deferred foreign key, and `COMMIT` asks only whether it is 0. We tried four times to make the new cases work there. The reviews found four paths by which a rebuild changes the count of the caller, so that `COMMIT` accepts a broken row or refuses valid rows: a drop of an old table between two copies, the same drop after the last copy, `PRAGMA defer_foreign_keys` off after the copy, and the copy itself, for a `TEXT` key and an `INTEGER` child. The second and the fourth can still occur for a table that `apply` rebuilds there, as before this change.

Options that were not taken:

- **Predict with checks of our own whether SQLite takes the new schema.** Two versions did. The first looked for a missing `UNIQUE` index and a missing parent. The second put temporary triggers on each table with a missing parent. Each review found one more way to a parent that the list did not have; the last was `ON DELETE CASCADE`.
- **Foreign keys off for each rebuild, with no first try.** Then the dev database must make each schema that `apply` can change, and a database with a module or a function that the dev database does not have, or with a table that was broken before, would lose a rebuild that works.

The flaw of the option that was taken: the second try refuses when any table of the database does not take a write, also one that `apply` did not change, and when the dev database cannot make an object. Before this change, `apply` failed in each of these cases too. A refused `apply` also does the work of the rebuild twice.

Amended on 2026-12-25 (#10590): with `rows: 'keep'`, the row count of a stored table whose name the declaration gives to a view or an index follows the rule of a removed table ([ADR 0002](./0002-a-stale-object-replaces-the-whole-declaration.md)). `apply` drops an empty one, also when another table still refers to it: `apply` refuses that for a removed table, and does not refuse it here yet (#10635). One with rows makes `apply` throw `SchemaDriftError` with the drift `removed` before any change ([ADR 0016](./0016-the-package-owns-one-error-class-schemadrifterror-and-every-other-error-is-the-error-of-the-database.md)). A view and an index keep no rows, so there is no table to copy the rows into. Before this change, `apply` dropped the table like a stale view: its rows were gone, and with foreign keys on, the rows that refer to them under `ON DELETE CASCADE` too. Postgres and SQL Server already refuse this change, because the kind is a part of the key of their ledger lookup, so the table is a removed one there. The consequence below that a stale table keeps its rows holds for a table that stays a table.

Amended on 2026-12-25 (#10198): `apply` drops the indexes and triggers on each stale table before the first rename, so they no longer move with the rename. SQLite parses the stored text of an index and a trigger again at `ALTER TABLE … RENAME`, also with `legacy_alter_table` on, and looks up the name of its table in `temp` first. Thus the rename failed beside a `TEMP` table or a `TEMP` view of that name: `error in trigger … after rename: no such table: main.jobs`. They went with the old table before this change too, and `apply` still makes the declared ones again when it makes the missing objects.

Amended on 2026-12-24 (#5316): `apply` asks SQLite whether the new table has a counter, and does not look for the keyword `AUTOINCREMENT` in the CREATE text. SQLite writes the row of a table in `sqlite_sequence` at the first write to a table with `AUTOINCREMENT` ([autoinc.html](https://sqlite.org/autoinc.html)), and the copy is that write, also when it copies no row. After the copy, one `UPDATE` puts the old value in the row that has the declared name. The owner accepted three results of this change:

- **The two tables share no column, and the columns of one of them take the three names `rowid`, `_rowid_` and `oid`.** There is no copy, so there is no row, and the ids start again at 1. No row was kept in this case before the change either. The owner: "Replace the scan (Recommended)".
- **The stored table is `WITHOUT ROWID`, shares no column with the declared table, and has a leftover row.** A leftover row is a row of `sqlite_sequence` that belongs to no current table with `AUTOINCREMENT`. An older version of this package could leave one, and so could a hand edit. There is no copy here too, so the ids start at 1, and the value of the leftover row is not used. The owner, for this case and the next one: "Accept both (Recommended)".
- **The stored table has a counter, the declared table has no `AUTOINCREMENT`, and a leftover row has the declared name in another letter case than the stored name.** The `UPDATE` puts the true counter of the table in the leftover row. Without a leftover row, the `UPDATE` changes nothing for a table with no `AUTOINCREMENT`.

The rule below that a table with `AUTOINCREMENT` keeps its old value, and does not give an old id again, holds in all cases but the first two.

Superseded in part on 2026-12-03 (#7069): `apply` drops the indexes and triggers on a declared table that the declaration does not name before it rebuilds the table, so a rebuild makes none of them again ([ADR 0002](./0002-a-stale-object-replaces-the-whole-declaration.md)).

[ADR 0002](./0002-a-stale-object-replaces-the-whole-declaration.md) lets `apply` replace every object of a stale declaration, and the rows are gone. Six callers in other repositories must keep their rows. Each one has its own code that makes a stored table fit its declaration and keeps the rows. Three of these copies have bugs. One copy deletes the rows of child tables through an `ON DELETE CASCADE`. Thus `new Declaration(statements, { rows })` takes `rows: 'keep'`, and `apply` then rebuilds each stale table. `rows` has no default, so no caller loses rows because it forgot an option.

SQLite cannot change a CHECK, a type or a constraint in place. "Making Other Kinds Of Table Schema Changes" on [the ALTER TABLE page](https://www.sqlite.org/lang_altertable.html) gives 12 steps: turn foreign keys off, start a transaction, make a new table `X_next`, copy the rows, drop `X`, rename `X_next` to `X`, make the indexes, triggers and views again, run `PRAGMA foreign_key_check`, commit, and turn foreign keys on.

We tested this order on SQLite 3.53.4 (in Node 26.10):

- `DROP TABLE X` fails while a view refers to `X`: `error in view …: no such table`.
- After the rename, `sqlite_schema` stores `CREATE TABLE "X" (…)`, with quotes. This text is not the declared text, so `drift` gives `stale` for all time ([ADR 0001](./0001-compare-the-text-that-sqlite-stores.md)).

Thus `apply` renames the old table away first:

1. It keeps the SQL of the indexes and triggers on `X` that the declaration does not name.
2. It turns `PRAGMA legacy_alter_table` on. With this pragma, the rename does not change the references to `X` in other tables, views and triggers.
3. It renames `X` to a name that cannot clash, and runs the declared CREATE text. SQLite stores the declared text exactly.
4. It copies the columns that both tables have, by name. A column that only the declaration has gets its default. A column that only the old table has is discarded.
   - When both tables have a rowid, it also copies the rowid. It reads and writes the rowid through the first name of `rowid`, `_rowid_` and `oid` that no column has. A `WITHOUT ROWID` table has no rowid. The rowid is first in the column list. When the list also has the `INTEGER PRIMARY KEY` column of the new table, SQLite uses the later value, so that column keeps its own values. A new `INTEGER PRIMARY KEY` column that the old table does not have gets the old rowids.
   - When the declared table has `AUTOINCREMENT`, it keeps the old row of `sqlite_sequence`. The rename moves that row to the old name. After the copy, the new table gets the old value. The copy gives no id larger than the old value.
5. It drops the old table, and runs the kept index and trigger SQL again. Then `apply` makes the declared objects that are missing.
6. It runs `PRAGMA foreign_key_check`. A row that it finds makes `apply` fail, and the transaction rolls back.

We tested more facts:

- With foreign keys off, the references in child tables stay on `X`, the rows are copied, `foreign_key_check` finds no row, and an `ON DELETE CASCADE` from `X` works after the rebuild.
- With foreign keys on, SQLite changes the references in child tables to the new name of the old table, also with `legacy_alter_table` on. The drop of the old table then deletes the rows of the children and of their children.
- `PRAGMA foreign_keys` does nothing in a transaction. `PRAGMA legacy_alter_table` changes in a transaction, and a rollback does not undo it. Thus `apply` sets the old value again in a `finally`.
- The indexes and triggers on `X` move with the rename, and the drop of the old table drops them. Thus `apply` makes them again.
- When a stored row does not fit the new table (NOT NULL, CHECK, a foreign key, STRICT), the copy fails with the error of SQLite, for example `NOT NULL constraint failed: runs.name`. The rollback restores the table and its rows.
- A copy of the columns gives new rowids, because `pragma_table_info` does not list the rowid. A table with no `INTEGER PRIMARY KEY` changed the rowids `2, 3` to `1, 2`, and an external-content FTS5 index that refers to the rowids then found the wrong rows.
- A copy of the columns does not copy `sqlite_sequence`. After the rebuild, an `AUTOINCREMENT` table gave the id of a deleted row again.
- A module keeps the data of a virtual table in its own way. An external-content FTS5 index keeps the rowids of its content table, and a `vec0` table keeps the vectors in chunks of a declared size. A copy of the rows cannot keep these safely. Thus `apply` does not rebuild a stale virtual table. It fails before it changes the database, and tells the caller to give the virtual table its own declaration with `rows: 'replace'`.

The foreign-key rule: when foreign keys are on, and a table (the stale table too) has a foreign key to a stale table, `apply` must turn foreign keys off. When `apply` owns the transaction, it turns them off before `BEGIN` and on again after the transaction. In a transaction of the caller, `apply` cannot turn them off, so it fails before it changes anything. When no table refers to the stale table, `apply` rebuilds it with foreign keys on, also in a transaction of the caller.

## Considered Options

- **The order of SQLite: make `X_next`, drop `X`, rename.** The drop fails while a view refers to `X`, and the stored text has quotes, so `drift` gives `stale` for all time.
- **`PRAGMA defer_foreign_keys` in place of foreign keys off.** We tested it. The drop of the old table still deletes the rows of the children.
- **Always own the transaction.** `apply` would fail in every transaction of a caller. A caller whose stale table no table refers to does not need foreign keys off, so it can rebuild in its own transaction.
- **`ALTER TABLE ADD COLUMN` when the change is only a new column.** SQLite then stores a text that can be different from the declared text, so `drift` can give `stale` after `apply`. `apply` always rebuilds.
- **A map of renamed columns, or SQL that fills values.** sqlite-utils `table.transform()` takes a rename map. No caller copy needs one, so `apply` has none (Rule of Three). A caller runs its own SQL before `apply`.
- **Rename the old table away with `legacy_alter_table` on.** This option was selected.

## Consequences

- With `rows: 'keep'`, a stale table keeps its rows, and the rows of the tables that refer to it stay.
- A kept row keeps its rowid, and an `AUTOINCREMENT` table does not give an old id again.
- With `rows: 'keep'`, a stale virtual table makes `apply` fail. The caller declares it alone with `rows: 'replace'`, and fills it again.
- `drift` gives `fits` after `apply`, because SQLite stores the declared text.
- A renamed column reads as one column dropped and one column added. The values of the old column are discarded.
- A stored row that does not fit the declaration makes `apply` fail with the error of SQLite. The caller changes or removes the row before `apply`.
- In a transaction of the caller, with foreign keys on, `apply` fails when a table refers to a stale table.
- SQLite does not examine the body of a trigger or a view at `CREATE`, so a rebuild can leave a trigger or a view that names a dropped column. `apply` compiles a `DELETE`, an `INSERT` and an `UPDATE` of each rebuilt table, and each view. When a trigger does not compile, or a view compiled before the rebuild and does not compile after it, `apply` fails and the transaction rolls back.
- A trigger can read a table that is not its own table, so a rebuild can break a trigger on another table. A replace with `rows: 'replace'` can break it too. Thus `apply` uses the rule of the views for the triggers of all tables, with each `rows` option. Before the change, it records which tables with triggers in `sqlite_schema` compile a `DELETE`, an `INSERT` and an `UPDATE`. After the change, it compiles them again. When a table compiled them before and does not compile them now, `apply` fails with the error of SQLite, and the transaction rolls back. `apply` does not read the text of a trigger to find the tables that it reads ([ADR 0001](./0001-compare-the-text-that-sqlite-stores.md)).
- `apply` with `rows: 'replace'` does what ADR 0002 tells.
