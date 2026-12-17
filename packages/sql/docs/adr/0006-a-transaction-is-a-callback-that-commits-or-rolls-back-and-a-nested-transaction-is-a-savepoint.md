# A transaction is a callback that commits or rolls back, and a nested transaction is a savepoint

Superseded in part on 2026-12-17 by [ADR 0017](./0017-a-transaction-gives-the-value-of-its-work-once-it-commits.md) for what `transaction` gives back: `transaction<T>` gives the value of the work once it commits, and a caller no longer writes what the work reads to a variable of its own.

Superseded in part on 2026-12-10 by [ADR 0013](./0013-the-sql-server-client-is-built-on-mssql-and-the-package-owns-only-what-mssql-lacks.md): a `transaction()` inside a transaction joins the outer transaction and makes no savepoint. A transaction runs on mssql's `Transaction`, at mssql's `READ COMMITTED` when the caller gives no level, and mssql's `EABORT` replaces the `@@TRANCOUNT` check.

Status: Accepted 2026-12-10 (backlog #6882, #6634).

Decision-makers: Ezz, on 2026-12-10. He ruled on four forks: one port `SqlServerQueryable`, a class per error kind, `XACT_ABORT ON` in every session, and the name `SqlServerDataSource`. The other decisions follow the survey of the leaders (`~/.claude/scratch/research/sqlserver-2026-12-10/`), and were shown to him in chat before he ruled.

Each host adapter writes its own `transaction`. 4 of 6 adapters roll back only while `@@TRANCOUNT > 0`, because `XACT_ABORT` already rolled back on the server and a second `ROLLBACK` fails. 2 adapters do not: `packages/checkpoint/src/sqlserver/sqlserver-checkpoint-store.contract.test.ts:44` and `packages/embedding-cache/src/sqlserver.test.ts:64` (report `sqlserver-knowledge-copies.md`, table 1). Savepoints were ruled "later" in #6634.

## Decision

- `transaction(work, { signal, isolationLevel })` runs `work` in a transaction. It commits when `work` resolves, and rolls back when `work` throws. It rolls back only while `@@TRANCOUNT > 0`.
- `work` gets a `SqlServerTransaction`, which implements `SqlServerQueryable`.
- `transaction()` on a `SqlServerTransaction` makes a savepoint with `SAVE TRANSACTION <name>`. When the inner `work` throws, `ROLLBACK TRANSACTION <name>` undoes it, and the outer transaction stays open.
- On the data source, `transaction` borrows a connection for the length of the transaction. On a connection, it runs on that connection.
- `transaction` gives nothing back (`Promise<void>`), as the port of `@zukhruf/checkpoint` does today: zukhruf's lint rule `island/no-generic-port` refuses a generic method on a port (checkpoint ADR 0011). The work writes what it reads to a variable of its caller. Kysely, Knex and postgres.js return the work's value; that choice needs a generic port.
- The isolation levels are the five of SQL Server, in Kysely's spelling: `read uncommitted`, `read committed`, `repeatable read`, `snapshot` and `serializable`. When `isolationLevel` is not given, the session's level applies.

## Considered Options

- **A callback.** Chosen. Kysely (`transaction().execute(cb)`, `kysely/dist/kysely.d.ts:208`), Knex (`knex.transaction(cb)`), tedious (`transaction(cb)`, `tedious/lib/connection.js:2234`) and postgres.js (`sql.begin(cb)`, `postgres/src/index.js:212`) give one. The callback cannot forget a commit or a rollback.
- **Objects: `begin()`, then `commit()` or `rollback()`.** Go (`Tx.Commit/Rollback`), SqlClient (`BeginTransaction`), Npgsql, node-mssql and Prisma (`startTransaction`) do this. The drivers ship objects, and the JavaScript layers above them add the callback (report `sqlserver-client-name-and-leaders.md`, table 3f). A store calls the port, so the safer form wins.
- **No savepoints, as Go's `database/sql`.** 7 of 8 leaders nest with savepoints: SqlClient `SqlTransaction.Save(name)` (`sqlclient-ref.cs:2486`), Npgsql `Save`, tedious `saveTransaction` (`:1686`), Kysely `savepoint`, Knex `SAVE TRANSACTION [id]` (`lib/dialects/mssql/transaction.js:47`), Prisma `createSavepoint` (`@prisma/adapter-mssql` 7.10.1 `dist/index.mjs:735`) and postgres.js `sql.savepoint`.
- **`ROLLBACK` with no check of `@@TRANCOUNT`.** It fails when `XACT_ABORT` already rolled back (the 2 adapters above).

## Consequences

- Change 4 that callers see: `transaction(work)` becomes `transaction(work, { signal, isolationLevel })`, and `work` gets a `SqlServerTransaction`.
- #6634 (savepoints) is done by this decision.
- An abort of the signal rolls the transaction back ([ADR 0008](./0008-every-call-and-every-borrow-takes-a-signal-and-no-request-has-a-time-limit.md)), as Go's `BeginTx(ctx)`: "If the context is canceled, the sql package will roll back".

## Confirmation

- The tests to write: work that throws leaves no row; work that resolves commits; an error under `XACT_ABORT` rejects with the server's error, not a second rollback error; an inner `transaction` that throws keeps the outer rows.
- The leaders: report `sqlserver-client-name-and-leaders.md`, table 3f, with the file and line of each.
