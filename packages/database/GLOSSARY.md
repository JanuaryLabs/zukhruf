# Glossary of @zukhruf/database

- **Database:** the object that the host builds once for one database, over the connection it built: `SqliteDatabase`, `PostgresDatabase` or `SqlServerDatabase`. In EF Core, `DatabaseFacade`; in River, a driver.
- **Engine:** SQLite, Postgres or SQL Server; the `engine` field of a database.
- **Store:** a class of a concept package that keeps the rows of one concept in a database, such as `ModelCacheStore`. One class for each concept, never one for each engine.
- **Driver:** the code of a store for one engine: its declaration and its SQL. Inside the concept package. River and Quartz.NET use the same word or "delegate".
- **Declaration:** the name and the `CREATE` statements of a store's tables. The database makes a `SqliteDeclaration`, `PostgresDeclaration` or `SqlServerDeclaration` of `@zukhruf/schema-drift` from them, with its `schema` as the ledger schema.
- **Provision:** make a declaration fit, once: apply it (`migrate`) or check it (`migrate: false`). Quartz.NET calls this schema provisioning.
- **Rows:** what applying a stale table does with its rows: `keep` or `replace` (schema-drift). The store's fact, not the host's.
