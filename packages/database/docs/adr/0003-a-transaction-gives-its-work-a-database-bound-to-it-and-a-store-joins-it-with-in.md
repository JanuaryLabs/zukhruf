# A transaction gives its work a database bound to it, and a store joins it with `in`

Superseded in part on 2026-12-18 (#9192) by [ADR 0004](./0004-a-database-over-a-data-source-reserves-a-connection-and-a-transaction-gives-its-work-a-database-of-its-own-type.md): `work` gets a `PostgresDatabaseTransaction`, `SqlServerDatabaseTransaction` or `SqliteDatabaseTransaction`, a type of its own with `engine`, `schema` and `queryable` (`connection` on SQLite), which has no `transaction`, `provision` or `reserve` and which no store's constructor takes. So point 1's "a database of the same class", with its join of a bound database's transaction, and point 3, a provision from a bound database, go. A nested unit joins with `transaction.queryable.transaction(…)` (sql ADR 0013). A checkpoint commit's `write` gets that type. The rest of this record stands.

Status: Accepted 2026-12-17 (#9063).

Amended 2026-12-17 (#9064, Ezz's ruling on checkpoint ADR 0020): no store has `in`. A store that writes in a transaction takes it through its own API: a checkpoint commit's `write` gets the database bound to the commit's transaction. The rest of this record stands.

Amended 2026-12-17: a transaction gives back the value of its work, as @zukhruf/sql [ADR 0017](../../../sql/docs/adr/0017-a-transaction-gives-the-value-of-its-work-once-it-commits.md) rules: `transaction<T>(work: (transaction) => Promise<T>)` commits, then resolves with the value of `work`, not `Promise<void>` as point 1 says; a throw still rolls back and rejects, and a transaction of a bound database resolves with the value of its own work (#9102).

Amended 2026-12-17: on SQLite a transaction is synchronous, as node:sqlite is (Ezz 2026-12-17: "follow the nature of the engine; the design pattern must let us use every bit of the engine's native functionality"). `SqliteDatabase.transaction<T>(work: (transaction: SqliteDatabase) => T): T` runs `BEGIN IMMEDIATE`, then `work`, then `COMMIT`, and returns the value of `work`; a throw rolls back (only while SQLite still holds the transaction, sqlite-transaction ADR 0001) and is rethrown. A `work` that returns a promise is refused with a `TypeError` and rolled back: its awaits would let other statements of the connection run inside the transaction. The lock that made the transactions of one connection run one at a time is gone: a synchronous transaction cannot interleave with another on its connection. A transaction of a bound database still joins the open one, and a provision made in a transaction that rolls back is still forgotten. Postgres and SQL Server keep the async form of sql ADR 0017.

Decision-makers: the session a9043e99, for Ezz's review.

Two stores of one database must sometimes write in one transaction: deepagents admits a message and records it in its outbox; elt commits its output with its checkpoint. Today each place does this its own way: `bind(tx)` on each Postgres store of deepagents, a `Proxy` in `SqliteAdmissionGate`, and a write callback in `@zukhruf/checkpoint`.

## Decision

1. `database.transaction(work)` runs `work` in a transaction: a callback that gives `Promise<void>` (sql ADR 0006). A transaction of a bound database joins the one that is open, on every engine, as sql ADR 0013 rules for Postgres and SQL Server (it rejected savepoints); a SQLite database does the same over its one connection. `work` gets a database of the same class, bound to the transaction, which shares the provisions of its root.
2. A store has `in(transaction)`, which gives a view of the same store whose statements run on that database.
3. On Postgres and SQL Server the view provisions on the root queryable, outside the transaction: SQL Server full-text DDL cannot run inside one (schema-drift ADR 0019). On SQLite one connection is one session, so a provision from a bound database runs inside the open transaction, and a rollback of that transaction drops the provision, so the next operation runs it again. A statement that a store runs on the root `SqliteDatabase` while a transaction of the same connection is open runs inside that transaction too; one connection cannot keep them apart.

## Considered Options

- **Each store method takes an optional transaction.** Every method of every store gets one more parameter, as River's `InsertTx` doubles each verb.
- **An ambient transaction in `AsyncLocalStorage`.** A statement runs in a transaction that its code does not name.
