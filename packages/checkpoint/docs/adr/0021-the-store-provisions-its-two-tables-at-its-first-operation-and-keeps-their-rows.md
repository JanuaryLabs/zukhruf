# The store provisions its two tables at its first operation, and keeps their rows

Status: Accepted 2026-12-17 (backlog #9064). Proposed earlier that day; Ezz ruled its open question on 2026-12-17: no step of schema-drift keeps the rows of a table that another declaration owns, and the tables are rebuilt (Consequences).

Decision-makers: Ezz (the rulings), the session a9043e99 (the design). Ezz ruled on 2026-12-17 that a store owns its tables and its `rows` value, and that the host gives one `migrate` switch for each database (root ADR 0016, point 3; database ADR 0002).

Today the host applies the declaration of the store, and gives `rows`; the store only checks it ([ADR 0014](./0014-a-store-checks-its-tables-when-it-opens-and-the-host-applies-the-declaration-that-the-store-exports.md), superseded for the stores by root ADR 0016). Each host gives `rows: 'keep'`: the changefeed tests, the agent-plugin sweep and elt's proactive app apply `{ rows: 'keep' }`, and elt's warehouses compose the statements into their own declaration. Four places in elt compose them: `apps/proactive/src/engine/automations.ts:48`, `packages/destinations/postgresql/src/postgres-warehouse.ts:119`, `packages/destinations/sqlserver/src/sql-server-warehouse.ts:109` and `packages/destinations/sqlite/src/sqlite-warehouse.ts:215`.

## Decision

1. **Each driver gives one declaration: a `name` and its `statements`.** The names stay `@zukhruf/checkpoint/sqlite`, `@zukhruf/checkpoint/postgres` and `@zukhruf/checkpoint/sqlserver`, and the statements stay the text of today, with the schema of the database in place of the schema option. A database whose tables a host applied with today's declaration then has the same ledger rows, and its first provision changes nothing.
2. **Each of the seven verbs first calls `database.provision(declaration, { rows: 'keep', signal })`, and awaits it on Postgres and SQL Server.** The database applies the declaration once (or only checks it with `migrate: false`), and every later call reuses the result (database ADR 0002). `rows` is `'keep'` and the host cannot change it: a checkpoint is progress, and a store with no checkpoints reads each stream again from its start.
3. **On SQLite the provision is synchronous, and it runs before the store's statement, in the same call.** A drift throws `SchemaDriftError` from the verb.
4. **A commit provisions before it opens its transaction.** On Postgres and SQL Server the provision runs on the root queryable in any case (database ADR 0003, point 3). On SQLite, a provision inside the transaction would be dropped by a rollback of the commit and run again; before it, a failed write does not undo the tables.
5. **The signal of the verb goes to the provision.** It takes the place of the `signal` of `open`.
6. **The package exports no declaration.** A host that composed the statements into its own declaration removes them. The tables then belong to the store's declaration name (see Consequences).

## Considered Options

- **A `rows` option on the store.** Every host gives `'keep'` today, and root ADR 0016 makes `rows` the store's value. An option that has one correct value is an illegal state that the type allows.
- **Provision in the constructor.** It cannot be awaited on Postgres and SQL Server (database ADR 0002, Considered Options).
- **New declaration names, such as `@zukhruf/checkpoint` for every engine.** The ledger rows of every host name the engine names today, so `apply` would refuse: "An object of the declaration belongs to another declaration" (schema-drift README, "Own the objects"). The names stay.
- **Keep the exported declaration for hosts that compose it (elt's warehouse).** Two declaration names would then own the same tables in different hosts, and a host could compose the statements and also build a store, which refuses at the first operation. Root ADR 0016 ends the host's part.

## Consequences

- A host writes no DDL for checkpoints. The first `claim` on a new database makes the tables.
- **The tables of elt's warehouses and of the proactive app belong to elt's declaration names today** (`@eltjs/elt-postgresql/warehouse`, `@eltjs/proactive/cursors`, and the SQLite and SQL Server warehouses). When elt removes the statements, its `apply` with `rows: 'keep'` refuses before any change, because each table has rows: "Move the rows, or apply with rows: 'replace'." And while elt keeps them, the store's provision refuses, because another name owns them. Ezz ruled on 2026-12-17 (question 2 of the design) that no step of `@zukhruf/schema-drift` moves a table's ledger row from one name to another: the tables are rebuilt, and the data that exists never decides a design. elt drops the statements and applies its own declaration with `rows: 'replace'` once, and each copy of elt then reads each stream again from its start; the store's first provision makes its tables.
- `CREATE SCHEMA proactive` stays the host's: the declaration does not declare a schema (ADR 0014, point 1), and a `PostgresDatabase` does not make its schema.
- The README's "Apply the tables before a store opens" section, and the row of `SchemaDriftError` in "Errors", change: the error comes from the first operation of the store, and the host's next step is to let a process with `migrate` run, or to repair the tables.

## Confirmation

- The call sites above at elt 17d305b0, and `SqliteCheckpointStore.declaration.apply(…, { rows: 'keep' })` at agent-plugin `apps/coding/skills/optimize/scripts/sweep.ts:713` and zukhruf `packages/sqlite/changefeed/src/changefeed.test.ts:44`.
- schema-drift README, "Own the objects": `apply` refuses an object that another name owns, and with `rows: 'keep'` refuses to drop a table with rows.
- The SQLite tests "a new store over a new database of the same file keeps the checkpoints" and "with migrate false, the first claim over a database with no tables throws SchemaDriftError", and their Postgres and SQL Server cases; and on Postgres and SQL Server, "the first claim over the tables that an earlier version made with no ledger row makes them fit".
