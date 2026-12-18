# A store is one class for each concept, over a database that the host builds once

Status: Accepted 2026-12-17.

Amended on 2026-12-18 by [database ADR 0004](../../packages/database/docs/adr/0004-a-database-over-a-data-source-reserves-a-connection-and-a-transaction-gives-its-work-a-database-of-its-own-type.md) (#9192, Ezz's go): a transaction gives its work a database of its own type, a `PostgresDatabaseTransaction`, `SqlServerDatabaseTransaction` or `SqliteDatabaseTransaction` that has no `transaction`, `provision` or `reserve` and that no store takes; so a checkpoint `write` gets that transaction database, and on SQLite nothing opens a transaction inside the work. A database over a data source lends one connection with `reserve()`. The amendments below that speak of a database bound to a transaction read this way.

Amended on 2026-12-17 by checkpoint ADRs 0018 and 0020 (#9064, Ezz's ruling Q1): the store is `new CheckpointStore(database)` with no options, keyed by the engine name; no store has `in` — a checkpoint commit keeps its `write`, which gets the database bound to the commit's transaction (points 2 and 5 are read with this).

Amended on 2026-12-17 by the accepted paper of `@zukhruf/database` ([ADR 0001](../../packages/database/docs/adr/0001-each-engine-is-a-class-on-its-own-subpath-and-takes-the-connection-that-the-host-built.md) to [ADR 0003](../../packages/database/docs/adr/0003-a-transaction-gives-its-work-a-database-bound-to-it-and-a-store-joins-it-with-in.md)): `SqliteDatabase` takes a `DatabaseSync` that the host built, not a path (so an in-memory database is `new SqliteDatabase(new DatabaseSync(':memory:'))`); the switch is `migrate: false` (only check) beside the default, not a `check` policy; a store calls `database.provision(declaration, { rows })` at its first operation; the model cache class is `ModelCacheStore`, not `ModelCache`; and a nested transaction joins the open one, as sql ADR 0013 rules for Postgres and SQL Server (it rejected savepoints), not a savepoint as point 1 says. A transaction now gives back the value of its work, as @zukhruf/sql [ADR 0017](../../packages/sql/docs/adr/0017-a-transaction-gives-the-value-of-its-work-once-it-commits.md) rules. On SQLite the transaction is synchronous, as node:sqlite is: `work` returns its value, an async `work` does not compile, and a bound transaction joins the open one (database ADR 0003, second amendment; Ezz 2026-12-17: follow the nature of the engine).

Decision-makers: Ezz, with the session a9043e99. On 2026-12-17 Ezz rejected the shape `SqliteModelCacheStore.declaration(T).apply(database, { rows: 'keep' })` ("I hate this declaration thing … it made all code ugly"), then rejected four reshapes of the call site (a store that applies on open, module functions `openXStore()`, a schema object, a ready token) with "think bigger" and "rethink the whole store API". He accepted this design ("Go") and the new package `@zukhruf/database` the same day.

A store keeps the rows of one concept in a database: a checkpoint, a model cache, a lock lease, a context of messages. Today each concept is one class for each engine (`SqliteCheckpointStore`, `PostgresCheckpointStore`, `SqlServerCheckpointStore`). Each class writes its own DDL, its own static `declaration()`, `install()` or `open()`, and the host applies each declaration with a `rows` value before it opens the store ([schema-drift ADR 0007](../../packages/schema-drift/docs/adr/0007-the-package-declares-its-objects-the-host-applies-them-and-the-package-only-checks-when-it-opens.md)). This has these costs, measured on 2026-12-17 (reports `store-api-concept-vs-engine-map.md`, `adr-0007-still-holds-internal.md` and `store-api-concept-over-engine-leaders.md` in `~/.claude/scratch/research/`):

- **The concept is copied for each engine, and the copies drift.** In checkpoint, the model cache and the deepagents context store, SQL text is 9 to 30 % of the code lines, and 26 to 67 % of the lines are the same as a line of a sibling engine's file. The copies already differ: checkpoint `list` pages only in SQLite; the context store's chain limit is 100000 in SQLite and 10000 in Postgres and SQL Server; `listBranches` is N+1 queries outside SQLite.
- **The host carries the package's knowledge.** About 899 call sites in Ezz's repos pass `rows`, and each store's `rows` value is the same at every site. A host that forgot to apply broke five times (#6996, #7001, #7011, #7085, #7974) and once in production (datahub, 2026-12-02).
- **The reasons of ADR 0007 are gone or belong to the database.** `apply` already takes its own lock (schema-drift ADR 0014, and `BEGIN IMMEDIATE` on SQLite). No host opens a store with a login that may not make tables. The one real case for "the host decides", datahub's staging slot that reads production, is a fact of the whole database, not of one store.
- **The statics break [eslint ADR 0020](../../packages/eslint/docs/adr/0020-no-static-method-is-a-warning-until-the-packages-move-off-their-statics.md).** `no-static-method` stays a warning while they remain (#7931, #7935, #7937, #7945, #8841).

The leaders that run one concept on several SQL engines split the concept from the engine. River (Postgres, SQLite), Temporal (MySQL, Postgres, SQLite) and Quartz.NET (six dialects, SQL Server among them) each have one concept class that names no engine; the host builds one object for the database and passes it in; the SQL of each engine is in a driver behind a port of domain verbs; and one contract suite runs against each engine. Quartz's form is the cheapest: a portable base and small overrides (607 lines for six dialects). For several libraries in one database, Rails, Django and Ecto have one runner and one check-only switch for each database. `@zukhruf/mutex` (`SessionLockStore` and `SessionLockDialect`) and `@zukhruf/retrieval` (`SqlDialect`) already have this shape.

## Decision

1. **The host builds one database object for each database.** `@zukhruf/database` gives `SqliteDatabase`, `PostgresDatabase` and `SqlServerDatabase`. Each takes the connection of `@zukhruf/sql` (or a SQLite path) and owns the transactions (in the shape of [sql ADR 0006](../../packages/sql/docs/adr/0006-a-transaction-is-a-callback-that-commits-or-rolls-back-and-a-nested-transaction-is-a-savepoint.md): a callback that gives `Promise<void>`, and a nested transaction is a savepoint), the dialect, and the schema: the ledger and the lock of `@zukhruf/schema-drift`, and one policy for the whole database, `migrate` (the default) or `check`.
2. **A store is one class for each concept, and its constructor takes the database.** `new ModelCache(database, { table })`, `new CheckpointStore(database, { name })`. The constructor runs no query and has no static partner. The engine is named only where the host builds the database.
3. **A store registers its tables with the database, and its first operation waits for them.** The database applies the declaration (policy `migrate`) or checks it (policy `check`) once for each declaration, and every later operation reuses that result. A missing or stale object fails with `SchemaDriftError`, which names it. The `rows` value of a declaration is the store's: the host gives it only for data that the host owns, such as elt's warehouse.
4. **The code of a concept is in its package once.** The SQL that differs is in one driver for each engine inside the package, picked by the database's engine, a discriminated union. A concept package imports no driver library: `mssql`, `pg` and `postgres` load only where the host builds that database (#8919).
5. **A store can join a transaction of its database.** `store.in(transaction)` gives the store bound to that transaction, in place of `bind(tx)`, the `SqliteAdmissionGate` proxy and the write callback of checkpoint.
6. **Each concept has one contract suite, which runs against each database.** A concept whose rows fit a table tests with `new SqliteDatabase(':memory:')` and has no memory class.

`@zukhruf/database` depends on `@zukhruf/sql` and `@zukhruf/schema-drift`, and the concept packages depend on it. `@zukhruf/sql` stays the port to each engine, and `@zukhruf/schema-drift` stays the engine that finds and fixes drift.

This supersedes schema-drift ADR 0007 and checkpoint ADR 0014 for the stores. A package that is SQLite only, such as `@zukhruf/sqlite-queue`, takes `SqliteDatabase` and keeps its synchronous inside.

## Considered Options

- **Keep ADR 0007, and give each store an `install()` with a fixed `rows`.** The host still writes one line for each store and can forget it, and `install` is a static.
- **The store applies on open, with exported functions `openSqlServerCheckpointStore({ migrate })`.** Ezz rejected module functions as statics in another place (2026-12-17; design rules, 2026-11-14 `@zukhruf/pipes`). The class for each engine and its copied concept stay.
- **One schema object for each database, and a typed ready token that each store's constructor takes.** It removes the order of build, migrate and use by type, but each store still exists once for each engine, and the host writes a `…Tables` object and a token for each store.
- **The host declares every table in its own migration tool (Better Auth).** It fits tables that are the host's data, which the host joins, renames and extends. No host does that with a cache, a checkpoint or a lease, and meddit keeps Zukhruf's tables out of Prisma on purpose.
- **A small generic port (create, findMany, update) with a schema of abstract types (Better Auth, Keyv).** Atomic operations become retries, and the lease, lock and queue concepts need engine SQL such as `UPDLOCK` and `FOR UPDATE`.
- **Drizzle as the shared query layer.** Drizzle 0.45.4 has no SQL Server core, and the stores must run on SQL Server 2025 and Azure SQL.
- **The database object in `@zukhruf/sql` or in `@zukhruf/schema-drift`.** schema-drift depends on sql, so sql cannot own the schema without a cycle, and a store would take an object of a package named for drift.

## Consequences

- Each concept moves on its own: first the model cache (two methods; it gets a Postgres store from the move), then checkpoint (it has a contract suite), then the stores of deepagents (filed in that repo), then elt's destinations (filed in elt). The host repos get one item each when the package they use has moved.
- `SqliteDatabase` makes a store's operations async, as River's SQLite driver is. The SQLite inside of a store stays synchronous.
- The pipelining and the batches of checkpoint (checkpoint ADRs 0015 and 0016) stay in its Postgres and SQL Server drivers.
- `@zukhruf/mutex` keeps its session ports for the locks that a session owns; it takes a session from the database for them.
- `island/no-runtime-ddl` allows a store to apply its own declaration through the database, and loses the `install` exemption.
- `no-static-method` can become an error in `base` when the moves are done.

## Confirmation

- `store-api-concept-vs-engine-map.md`: the line counts and the drift above, with file and line.
- `store-api-concept-over-engine-leaders.md`: River `riverdriver/river_driver_interface.go` (v0.51.2), Quartz.NET `StdAdoDelegate.cs` and the six dialect delegates (v4.10.0), Temporal `sqlplugin/interfaces.go` (v1.32.3).
- `compose-library-schemas-one-database.md`: one runner and one switch for each database in Rails (`hash_config.rb:197`), Django (`allow_migrate`) and Ecto (`migrator.ex:84`).
- `adr-0007-still-holds-internal.md`: the breakages and the call-site counts.
