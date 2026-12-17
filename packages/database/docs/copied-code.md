# Code copied in this package

The Rule of Three counts places, not packages. Code that a second place needs is copied, and it is extracted only when a third place needs it. While copies exist, a fix in one copy goes into each copy, and the commit names each file.

## The database of a server engine

**`transaction`, `provision` and `#bound` of a database over a queryable of `@zukhruf/sql`: the transaction of the queryable gives its work a database bound to it that shares the root's provisions, and a provision builds the declaration of schema-drift with the database's `schema` as its ledger schema, then applies it (or only checks it) on the root queryable, outside any transaction.**

- Places: `src/postgres/postgres-database.ts` (`PostgresDatabase`, `Root`) and `src/sqlserver/sqlserver-database.ts` (`SqlServerDatabase`, `Root`).
- Same: every line but the names of the engine.
- Differs: the types of `@zukhruf/sql` and `@zukhruf/schema-drift` of each engine (`PostgresQueryable` and `SqlServerQueryable`, their isolation levels, `PostgresDeclaration` and `SqlServerDeclaration`), and the literal `engine`.
- Not counted: the provisions of one root database, which both and `src/sqlite/sqlite-database.ts` take from `src/provisions.ts`. `SqliteDatabase` runs its own synchronous `BEGIN IMMEDIATE` on one connection (node:sqlite is synchronous, so no lock is needed), refuses an async work, and forgets a provision that a rollback undid, so it is no copy.
- Rule: mirror every fix in both copies and name both files in the commit. Extract at a third server engine.
