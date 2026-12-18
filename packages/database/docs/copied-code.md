# Code copied in this package

The Rule of Three counts places, not packages. Code that a second place needs is copied, and it is extracted only when a third place needs it. While copies exist, a fix in one copy goes into each copy, and the commit names each file.

## The database of a server engine

**`transaction`, `provision` and `reserve` of a database over a queryable of `@zukhruf/sql`, and the class of its transaction's database: the transaction of the queryable gives its work a database of its own type over the transaction (ADR 0004); a provision builds the declaration of schema-drift with the database's `schema` as its ledger schema, then applies it (or only checks it) on the database's queryable, outside any transaction; `reserve`, which compiles only over a data source, lends one connection of it.**

- Places: `src/postgres/postgres-database.ts` (`PostgresDatabase`) with `src/postgres/postgres-database-transaction.ts` (`PostgresDatabaseTransaction`), and `src/sqlserver/sqlserver-database.ts` (`SqlServerDatabase`) with `src/sqlserver/sqlserver-database-transaction.ts` (`SqlServerDatabaseTransaction`).
- Same: every line but the names of the engine.
- Differs: the types of `@zukhruf/sql` and `@zukhruf/schema-drift` of each engine (`PostgresQueryable` and `SqlServerQueryable`, `PostgresDataSource` and `SqlServerDataSource`, `PostgresConnection` and `SqlServerConnection`, their isolation levels, `PostgresDeclaration` and `SqlServerDeclaration`), and the literal `engine`.
- Not counted: the provisions of one database, which both and `src/sqlite/sqlite-database.ts` take from `src/provisions.ts`. `SqliteDatabase` runs its own synchronous `BEGIN IMMEDIATE` on one connection (node:sqlite is synchronous, so no lock is needed), refuses an async work, forgets a provision that a rollback undid, and lends no connection, so it is no copy; nor is `SqliteDatabaseTransaction`, which has a connection and no schema.
- Rule: mirror every fix in both copies and name both files in the commit. Extract at a third server engine.

## A host that installs no driver

**`host` of `src/declarations-without-drivers.test.ts`: a temporary project that links every package of the workspace's `node_modules` but the withheld ones, with a tsconfig that checks the declarations it imports (`skipLibCheck` false, `preserveSymlinks`), so `tsc` proves that an entry's declarations reach no withheld driver.**

- Places: `packages/sql/src/declarations-without-drivers.test.ts` (source) and `src/declarations-without-drivers.test.ts` (copy, #9192 step 3).
- Same: `host`, the lookup of `tsc` and the test body.
- Extraction: backlog #9359, at a third place.
- Differs: the folder prefix (`database-declarations-`), the entries (the four entries of this package, each with every driver withheld) and the names of the exports each test reads.
- Why copied: `@zukhruf/sql` cannot import `@zukhruf/database` in its test (database depends on sql, so the graph would have a cycle), and two places are strike 2.
- Rule: mirror every fix in both copies and name both files in the commit. Extract at a third package whose declarations must load without a driver.
