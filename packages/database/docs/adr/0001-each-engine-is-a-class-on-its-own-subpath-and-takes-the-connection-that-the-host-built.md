# Each engine is a class on its own subpath, and takes the connection that the host built

Amended on 2026-12-25 (#10138): the root entry also exports, as types only, the classes of its two unions: `SqliteDatabase`, `PostgresDatabase` and `SqlServerDatabase` of `Database`, and `SqliteDatabaseTransaction`, `PostgresDatabaseTransaction` and `SqlServerDatabaseTransaction` of `DatabaseTransaction`. So a consumer that imports only the root entry and emits declarations can name them. The exports are type-only, so the root entry still imports no driver. A host builds a database with the class of the engine subpath, as before.

Amended on 2026-12-18 (#9192) by [ADR 0004](./0004-a-database-over-a-data-source-reserves-a-connection-and-a-transaction-gives-its-work-a-database-of-its-own-type.md): `PostgresDatabase` and `SqlServerDatabase` are generic over the queryable that the host gives, and the root entry exports the type `DatabaseTransaction` beside `Database`, the union of the three databases that a transaction gives its work. Neither imports a driver.

Status: Accepted 2026-12-17 (#9063).

Decision-makers: Ezz accepted the package and its name on 2026-12-17 (root ADR 0016). This record is the design of the session a9043e99, for his review.

A store must run on SQLite, Postgres and SQL Server, and a host must load only the driver library of the engine it uses: on 2026-12-17 meddit's production start failed because a root entry loaded `mssql` that it did not use (#8919).

## Decision

1. `@zukhruf/database/sqlite` exports `SqliteDatabase`, `@zukhruf/database/postgres` exports `PostgresDatabase`, and `@zukhruf/database/sqlserver` exports `SqlServerDatabase`. The root entry exports only the type `Database`, the union of the three, which imports no driver.
2. Each class takes the connection that the host built: a `DatabaseSync` of `node:sqlite`, a `PostgresQueryable` or a `SqlServerQueryable` of `@zukhruf/sql`. The host owns the connection and its end, as River's drivers take the host's `*pgxpool.Pool` and `*sql.DB`.
3. Each class has a literal `engine` field (`'sqlite'`, `'postgres'`, `'sqlserver'`). A store picks its driver with a `switch` on it, and TypeScript checks that each engine has a driver.
4. The Postgres and SQL Server classes take a required `schema`: the schema of every store's tables and of the schema-drift ledger. A host with stores in two schemas builds two databases on one connection.
5. No class has a static method, and the package exports no function (eslint ADR 0020; design rule of 2026-11-14 for a thing with a lifetime).

## Considered Options

- **One class `Database` with an engine option.** Its constructor would take a union of connections, and the subpath split that keeps drivers out would go.
- **A path or a connection string in place of a connection.** The database would open and close the connection, and a host that shares a pool with other code (meddit's `pg` pool, datahub's writer data source) could not.
- **A `schema` option on each store.** Each store would repeat it, and two stores could put the ledger of one database in two schemas.
