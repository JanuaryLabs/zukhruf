# A store checks its table when it opens, and the host applies the declaration that the store exports

Superseded on 2026-12-17 (#9063) by root [ADR 0016](../../../../docs/adr/0016-a-store-is-one-class-for-each-concept-over-a-database-that-the-host-builds-once.md): the store's first operation waits for the database to provision its table with `rows: 'keep'`; with `migrate: false` the database only checks it. The host applies no declaration, and the store has no static `declaration` or `open`.

Amended on 2026-12-13 (#8012): the stores are `SqliteModelCacheStore` and `SqlServerModelCacheStore`, the column is `value`, and the schema-drift name is `@zukhruf/model-middleware/<engine>:<table>`. A new name is a new owner, so a host takes a new table, `model_cache`, and drops the old one with its own SQL ([ADR 0008](./0008-one-store-of-bytes-serves-every-middleware-and-the-key-is-the-sha256-of-the-kind-the-format-the-model-and-the-input.md)). The text below keeps the names of its day.

Amended on 2026-12-10 (#6882): the package's own `SqlServerSession` is gone. `open` takes `queryable`, `Pick<SqlServerQueryable, 'query'>` of `@zukhruf/sql/sqlserver`, and the host applies the declaration through a queryable with `transaction`, such as `SqlServerDataSource`. The text below keeps the names of its day.

Status: Accepted 2026-12-02 (backlog #6874).

Decision-makers: Ezz, with the session of rollout R1. Ezz ruled on 2026-12-01 (#2625 triage): a package declares its tables and exports the declaration, the host applies it, and the open of a store only checks and throws a named error. On 2026-12-02 he gave the shape for this package: `declaration(table)` on each SQL store, a check in the SQLite constructor, a static `open` on the SQL Server store, and no lazy create. The build of step R1a chose the table names below and the tests.

Each SQL store keeps one table. Up to this decision, a store made it when a read or write found none ([ADR 0005](./0005-a-store-has-get-and-set-and-three-stores-ship.md)): SQLite ran `CREATE TABLE IF NOT EXISTS` after `no such table:`, and SQL Server ran `CREATE TABLE` after error 208 and took 2714 as done. This has three costs:

- The role of the host needs the DDL permission each time a store runs, also in production.
- `IF NOT EXISTS` and error 208 look only at the name. A table of another shape stays, and the first read or write on it fails with an error that names a column, not the cause.
- The store reads the error numbers of the driver, so the session of a host must reject with the error of the driver and its `number`.

The leaders split the work. The host makes the tables at a time that it chooses, and the library checks them: Spring Batch (`spring.batch.jdbc.initialize-schema=never`), Hangfire SQL Server storage (`PrepareSchemaIfNecessary = false`), pg-boss (`migrate: false`), and Temporal. [schema-drift ADR 0007](../../../schema-drift/docs/adr/0007-the-package-declares-its-objects-the-host-applies-them-and-the-package-only-checks-when-it-opens.md) gives this survey and makes the rule for each package of zukhruf. [checkpoint ADR 0014](../../../checkpoint/docs/adr/0014-a-store-checks-its-tables-when-it-opens-and-the-host-applies-the-declaration-that-the-store-exports.md) applied it first.

## Decision

Each SQL store exports the declaration of its table. The host applies it. The store checks it when it opens, and runs no DDL.

1. `SqliteEmbeddingCacheStore.declaration(table)` gives a `SqliteDeclaration` of `CREATE TABLE "<table>" (key TEXT PRIMARY KEY, vector BLOB NOT NULL)`. `new SqliteEmbeddingCacheStore({ database, table })` calls `check(database)`.
2. `SqlServerEmbeddingCacheStore.declaration(table)` gives a `SqlServerDeclaration` of `CREATE TABLE [<schema>].[<name>] ([key] VARCHAR(64) NOT NULL PRIMARY KEY, vector VARBINARY(MAX) NOT NULL)`, with the ledger of schema-drift in the schema of the table (`ledgerSchema`). `SqlServerEmbeddingCacheStore.open({ session, table, signal })` calls `check(session, { signal })` and gives the store. The constructor is private.
3. The statements are the shapes that the stores made before this decision, without `IF NOT EXISTS`, which schema-drift refuses.
4. A missing or stale table throws `SchemaDriftError` of `@zukhruf/schema-drift`, which names the table. The package does not re-export it.
5. The SQLite table name is one identifier, with no schema: the declaration reads its table from the main database, and a blank database has no attached schema. The SQL Server table name is a schema and a name: a declared statement names its schema, and the ledger goes in that schema.
6. `SqlServerSession` has only `query(sql, parameters, options?)`, the shape of the SQL Server port of `@zukhruf/retrieval`. The store and the check of the declaration send only queries: `check` takes `Pick<SqlServerSession, 'query'>` of `@zukhruf/schema-drift`. `open` gives its signal to each query of its check. `apply` needs `transaction` for its lock and its DDL, so the host applies through its own session of schema-drift, which has `transaction` too, and gives the same object to `open` ([schema-drift ADR 0015](../../../schema-drift/docs/adr/0015-the-postgres-and-sql-server-paths-take-a-driver-free-session-a-fourth-copy-of-the-session-ports.md)).
7. The lazy create goes: the store reads no error number of the driver.

## Considered Options

- **The store applies when it opens.** The open needs the DDL permission, and a new version of the package changes the database of each host when the host only upgrades a dependency.
- **The store keeps the lazy create and checks a table that exists.** A missing table is made with no notice, and a stale one still fails. Two rules for one fact.
- **A default schema `dbo` for a SQL Server name with no schema.** An unqualified name resolves to the default schema of the user, which is not always `dbo`, so the store and the declaration could name two tables. The name states its schema.
- **The host applies, and the store checks.** This option was selected.

## Consequences

- Each host applies the declaration before the first store opens: `@zukhruf/vector-decisions` exports `DecisionService.declaration`, the table `embedding_cache`, and its hosts apply it before `load`. `@zukhruf/embeddings` exports `Collection.cacheDeclaration`, the table `embedding_cache`, and its hosts apply it with rows `'keep'` beside `Collection.declaration` (embeddings ADR 0008).
- A SQLite table that an earlier version of the store made fits the declaration: SQLite stores the text of `CREATE TABLE IF NOT EXISTS "embedding_cache" (…)` as `CREATE TABLE "embedding_cache" (…)`. Apply with `rows: 'keep'` is then a no-op.
- A SQL Server table that an earlier version made has no ledger row, so `open` names it as stale. One `apply` with `rows: 'keep'` writes the ledger row and keeps the vectors.
- A table with a column of the host (ADR 0005 allowed one) is stale on SQLite. The host keeps its own data in its own table.
- The race of two first writes to a missing table is gone with the lazy create. Two first applies are serialized by schema-drift ([schema-drift ADR 0014](../../../schema-drift/docs/adr/0014-apply-takes-a-lock-that-its-transaction-owns-and-reads-the-ledger-again-inside-it.md)). The test "two SQL Server stores that write at once to a missing table both succeed" went away with it.
- The store reads no error number, so the session of a host need not reject with the `number` of the driver. A host that applies writes the session of schema-drift, with `transaction`; the store takes the same object.

## Confirmation

- `src/sqlite.test.ts`: "a store over a database with no table throws SchemaDriftError that names it as missing, and makes no table", "a store over a table of another shape throws SchemaDriftError that names it as stale", "a table that an earlier version of the store made fits the declaration, and a store over it reads its entries", "the declaration that the host applies makes the table that the store reads and writes", "the declaration and the store refuse a table name that is not one identifier".
- `src/sqlserver.test.ts`: "open on a database with no table throws SchemaDriftError that names it as missing, and makes no table", "open on the table that an earlier version made throws SchemaDriftError that names it as stale, and keeps its entries after the host applies with rows keep", "the declaration of a table in another schema makes the table and the ledger in that schema, and the store reads and writes it there", "open gives its signal to the queries of its check, so a driver that honors the signal stops it", "the declaration and open refuse a table name that is not a schema and a name, and send no SQL".
- Mutation proof (write-test `mutate.mjs`, mutants in memory, 2026-12-02): 9 of 9 caught. The constructor or `open` that applies in place of `check`, or that skips `check`; a SQLite statement of another shape; a SQLite name with a schema; a declaration with no `ledgerSchema`; an `open` that drops its signal; a SQL Server name with no schema.
- The other tests of each store arrange their database with `apply(…, { rows: 'keep' })`, and stay green.
- Ezz's ruling: memory `package-declares-host-applies-schema` (2026-12-01).
