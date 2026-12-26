# A store has `get` and `set`, and three stores ship

Amended on 2026-12-26 (#10982, #10972) for the table name, the last point of the Decision: its length has the limit of the engine. `ModelCacheStore` takes at most 63 characters on Postgres and 128 on SQL Server. Its constructor refuses a longer name with the `RangeError` of `quoteIdentifier` of `@zukhruf/sql`, and sends no query. SQLite sets no limit on it. Before, a SQLite table name of 368 letters failed at the first `get` or `set`, because `@zukhruf/schema-drift` applied the size of a SQL Server column to the declaration name on every engine ([schema-drift ADR 0002](../../../schema-drift/docs/adr/0002-a-stale-object-replaces-the-whole-declaration.md)).

Superseded on 2026-12-17 (#9063) by root [ADR 0016](../../../../docs/adr/0016-a-store-is-one-class-for-each-concept-over-a-database-that-the-host-builds-once.md): one class, `ModelCacheStore(database, { table })`, keeps the cache in SQLite, Postgres or SQL Server over a database of `@zukhruf/database`. The memory store and the interface are gone: a store is a table, and a test uses a SQLite database in memory.

Superseded in part on 2026-12-13 (#8012) for the values and the options of a store. `ModelCacheStore` keeps a `Uint8Array` under each key, the column is `value`, and `get` and `set` take an optional signal ([ADR 0008](./0008-one-store-of-bytes-serves-every-middleware-and-the-key-is-the-sha256-of-the-kind-the-format-the-model-and-the-input.md)). The text below keeps the names of its day.

Amended on 2026-12-10 (#6882): `SqlServerEmbeddingCacheStore` takes its port as `queryable`, `Pick<SqlServerQueryable, 'query'>` of `@zukhruf/sql/sqlserver`, in place of the `session` option and the package's own `SqlServerSession`. The text below keeps the names of its day.

Superseded in part on 2026-12-02 (#6874) for the create of the table, the options of `query`, and the table names. Each SQL store exports the declaration of its table (`SqliteEmbeddingCacheStore.declaration(table)`, `SqlServerEmbeddingCacheStore.declaration(table)`), the host applies it, and the SQLite constructor or `SqlServerEmbeddingCacheStore.open` only checks it and throws `SchemaDriftError` of `@zukhruf/schema-drift`. The store creates no table and reads no error number. The SQL Server session has `query` with a signal option, and the store reads no error number. A SQLite name has no schema, and a SQL Server name has one ([ADR 0006](./0006-a-store-checks-its-table-when-it-opens-and-the-host-applies-the-declaration-that-the-store-exports.md)).

Status: accepted by Ezz on 2026-11-19 ("Accept (Recommended)").

.NET's `IDistributedCache` has `Get` and `Set` of bytes; LangChain's byte store has `mget` and `mset`. `vector-decisions` and `@zukhruf/embeddings` keep vectors in SQLite; datahub keeps its data in SQL Server.

## Decision

- `EmbeddingCacheStore` has `get(keys)`, which gives a map of the keys it holds, and `set(entries)`. Both are async. A store needs nothing more, so a host can write one over its own table.
- `MemoryEmbeddingCacheStore` keeps a `Map` in the process.
- `SqliteEmbeddingCacheStore({ database, table })` takes a `DatabaseSync` of `node:sqlite` and reads and writes `key TEXT PRIMARY KEY, vector BLOB`.
- `SqlServerEmbeddingCacheStore({ session, table })` takes a session with the one method it calls, `query(sql, parameters)`, as `@zukhruf/mutex`'s `SqlServerSession` does; the package imports no driver. It reads and writes `[key] VARCHAR(64) PRIMARY KEY, vector VARBINARY(MAX)`. Changed while building, 2026-11-19: `CHAR(64)` padded a shorter key, so a host that calls the store with its own keys got each key back padded and missed it; `VARCHAR(64)` keeps a key as it is, and a key over 64 characters fails on its write.
- Each SQL store runs its read or write first and creates its table only when that statement finds none, then runs it once more. On SQLite only an error whose message starts with `no such table:` leads to `CREATE TABLE IF NOT EXISTS`. On SQL Server only error 208 (invalid object name) leads to `CREATE TABLE`; a create that fails with 2714 (the object exists: a concurrent store made it) counts as done. Any other error reaches the caller, so the SQL Server session must reject with the driver's error and its `number`. The store keeps no phase flag and no promise of a first call, and a table dropped later comes back. Ezz, 2026-11-19, on a check in each call or p-memoize: "either accept it or find a different way than p-memoize"; this is that way, after the EAFP rule (try the operation, handle its failure).
- Each store quotes its table name in the SQL (`"schema"."name"` on SQLite, `[schema].[name]` on SQL Server), and takes only letters, digits and underscores, with an optional schema before a dot.

## Consequences

- No store drops entries by itself; a host that needs eviction deletes rows or writes its own store.
- The tests run the SQLite store in process and the SQL Server store against `@zukhruf/testing`'s SQL Server.
