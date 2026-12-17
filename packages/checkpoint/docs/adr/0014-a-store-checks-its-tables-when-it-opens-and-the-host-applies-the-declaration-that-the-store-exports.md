# A store checks its tables when it opens, and the host applies the declaration that the store exports

Status: Accepted 2026-12-01 (backlog #2625).

Superseded for this package on 2026-12-17 (#9064) by [ADR 0021](./0021-the-store-provisions-its-two-tables-at-its-first-operation-and-keeps-their-rows.md): the store exports no declaration, and its first operation provisions its two tables with rows `'keep'`, through the database that the host built.

Superseded on 2026-12-17 for the stores by [root ADR 0016](../../../../docs/adr/0016-a-store-is-one-class-for-each-concept-over-a-database-that-the-host-builds-once.md): a store is one class for each concept, its constructor takes a database that the host builds once, and the database applies or checks the store's tables on its first operation, with one `migrate` or `check` policy for the whole database. The host no longer applies a store's declaration or gives its `rows`.

Decision-makers: Ezz, with the session ab798a6e. Ezz ruled on 2026-12-01 (#2625 triage): the package declares its tables and exports the declaration, the host applies it, and the open of a store only checks and throws a named error. This ruling replaces his ruling of 2026-11-27, "Async open() creates them" ([ADR 0011](./0011-the-package-has-a-memory-store-and-stores-for-sqlite-postgres-and-sql-server-and-a-host-can-write-its-own.md)). The build of step S3 (session ab798a6e) chose the shape of the static members and the tests below.

Each SQL store keeps two tables, `zukhruf_checkpoints` and `zukhruf_checkpoint_states`. Up to this decision, the store made them when it opened. The SQLite constructor applied a `SqliteDeclaration` with rows `keep`. `PostgresCheckpointStore.open` and `SqlServerCheckpointStore.open` ran `CREATE TABLE IF NOT EXISTS` (SQL Server: `IF OBJECT_ID(…) IS NULL CREATE TABLE`) under an advisory lock or an application lock. This has three costs:

- The role of the host needs the DDL permission each time a store opens, also in production.
- Two processes that open at the same time race on the DDL, so the store needed its own lock.
- `IF NOT EXISTS` checks only the name. A table of an older shape stays, and the first query on it fails with an error that names a column, not the cause. elt #2625 found this in elt-postgresql's tables, and ADR 0011 (#6505) told the host to drop the tables of the store by hand after the change of their key.

The leaders split the work. The host makes the tables at a time that it chooses, and the library checks them: Spring Batch (`spring.batch.jdbc.initialize-schema=never`), Django (`manage.py migrate`), Hangfire SQL Server storage (`PrepareSchemaIfNecessary = false`), pg-boss (`migrate: false`), and Temporal (the server checks the version of its schema when it starts, and `temporal-sql-tool` applies it). [schema-drift ADR 0007](../../../schema-drift/docs/adr/0007-the-package-declares-its-objects-the-host-applies-them-and-the-package-only-checks-when-it-opens.md) gives this survey and makes the rule for each package of zukhruf.

## Decision

Each SQL store exports the declaration of its two tables. The host applies it. The store checks it when it opens, and runs no DDL.

1. `SqliteCheckpointStore.declaration` is a `SqliteDeclaration`. `PostgresCheckpointStore.declaration(schema = 'public')` gives a `PostgresDeclaration`, and `SqlServerCheckpointStore.declaration(schema = 'dbo')` gives a `SqlServerDeclaration`. Their statements name the schema, and the ledger of schema-drift is in the same schema (`ledgerSchema`). The declaration does not declare the schema: the schema belongs to the host.
2. The statements are the shapes that the stores made before this decision, without `IF NOT EXISTS`, which schema-drift refuses.
3. `new SqliteCheckpointStore({ database })` calls `check(database)`. `PostgresCheckpointStore.open` and `SqlServerCheckpointStore.open` call `check(session)`. A missing or stale table throws `SchemaDriftError` of `@zukhruf/schema-drift`, which names each table. The package does not re-export it.
4. The host calls `apply(database or session, { rows })` before the first store opens, and chooses `rows`. The README recommends `'keep'`: a checkpoint is progress, and a host that loses it reads its streams again.
5. `open` keeps its `signal`, and gives it to `check(session, { signal })` of schema-drift, which gives it to each query of the check.

## Considered Options

- **The store applies when it opens.** This is the shape that ADR 0011 had. The open needs the DDL permission and a lock, and a new version of the package changes the database of each host when the host only upgrades a dependency.
- **The store makes missing tables and checks the others.** A missing table is made with no notice, and a stale one still fails. Two rules for one fact.
- **The store exports a constant declaration for Postgres and SQL Server.** The statements of a declaration name their schema, and a host keeps the tables in a schema of its choice (elt: its warehouse schema; the proactive app of elt: `proactive`). A function of the schema gives the declaration of each schema.
- **The host applies, and the store checks.** This option was selected.

## Consequences

- Each host applies the declaration before the first store opens: the destinations of elt (SQLite, Postgres, SQL Server), the proactive app of elt, and Ambient and the connectors of context-compiler. A host that forgets gets `SchemaDriftError` with the names of the tables, not an error of a column. Each host moves in the release window of this change (plan S3 hosts, #2625).
- Tables that an earlier version of the package made have no ledger row on Postgres and SQL Server, so `check` names both as stale. One `apply` with `rows: 'keep'` writes the ledger rows and keeps the checkpoints.
- The store has no lock and no DDL. The race of two first opens is now a race of two applies, which schema-drift serializes under a lock that its transaction owns ([schema-drift ADR 0014](../../../schema-drift/docs/adr/0014-apply-takes-a-lock-that-its-transaction-owns-and-reads-the-ledger-again-inside-it.md)). The tests "eight first opens of one database at once each give a store" went away with the lock.

## Confirmation

- Tests on each store: `src/sqlite/sqlite-checkpoint-store.test.ts` ("a store over a database with no tables throws SchemaDriftError that names both tables as missing, and makes no table", "a store over a table of an older shape throws SchemaDriftError that names it as stale"), and in `src/postgres/postgres-checkpoint-store.contract.test.ts` and `src/sqlserver/sqlserver-checkpoint-store.contract.test.ts`: "open on a database with no tables …", "open on the tables that the earlier version made throws SchemaDriftError that names both as stale, and gives a store after the host applies with rows keep", "the declaration of a schema makes the tables in that schema, and open with that schema keeps checkpoints there", and "open gives its signal to the queries of its check, so a driver that honors the signal stops it".
- Mutation proof (write-test `mutate.mjs`, mutants in memory, 2026-12-02): 21 of 21 mutants caught across the 10 new tests. The constructor or `open` that applies in place of `check`, or that skips `check`; a declaration with no `ledgerSchema`; a statement or a check that names another schema; and an `open` that drops its signal.
- The contract of each store arranges its database with `apply(…, { rows: 'keep' })`, and stays green.
- Ezz's ruling: memory `package-declares-host-applies-schema` (2026-12-01).
