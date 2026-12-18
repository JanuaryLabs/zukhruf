# Glossary of @zukhruf/database

- **Database:** the object that the host builds once for one database, over the connection it built: `SqliteDatabase`, `PostgresDatabase` or `SqlServerDatabase`. In EF Core, `DatabaseFacade`; in River, a driver.
- **Database transaction:** what the work of `database.transaction(work)` gets: `SqliteDatabaseTransaction`, `PostgresDatabaseTransaction` or `SqlServerDatabaseTransaction`, under the union `DatabaseTransaction`. Its statements run in the transaction; it has no `transaction`, `provision` or `reserve`, and no store takes it (ADR 0004). Prisma's `TransactionClient`, Go's `*sql.Tx`.
- **Reserve:** lend one connection of a data source to one caller, whose session keeps its state until it releases or destroys the connection; only a Postgres or SQL Server database over a data source has it (ADR 0004, sql ADR 0019). Go's `DB.Conn`, .NET's `DbDataSource.OpenConnection`.
- **Engine:** SQLite, Postgres or SQL Server; the `engine` field of a database.
- **Store:** a class of a concept package that keeps the rows of one concept in a database, such as `ModelCacheStore`. One class for each concept, never one for each engine.
- **Driver:** the code of a store for one engine: its declaration and its SQL. Inside the concept package. River and Quartz.NET use the same word or "delegate".
- **Declaration:** the name and the `CREATE` statements of a store's tables. The database makes a `SqliteDeclaration`, `PostgresDeclaration` or `SqlServerDeclaration` of `@zukhruf/schema-drift` from them, with its `schema` as the ledger schema.
- **Provision:** make a declaration fit, once: apply it (`migrate`) or check it (`migrate: false`). Quartz.NET calls this schema provisioning.
- **Rows:** what applying a stale table does with its rows: `keep` or `replace` (schema-drift). The store's fact, not the host's.
