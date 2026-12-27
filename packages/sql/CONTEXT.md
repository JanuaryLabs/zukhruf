# SQL

A client for SQL Server built on mssql, and the ports that the stores of zukhruf call to run SQL on SQL Server and Postgres. The words are Go's `database/sql` and .NET's `System.Data.Common` where they have one, and the TDS protocol's where they have none. The words below have one meaning each in the documents of this package.

## Language

### The objects

**Data source**:
The object that keeps open connections to one database and lends them out: the ports `SqlServerDataSource` and `PostgresDataSource`, which name no driver. `MssqlDataSource`, which holds an mssql `ConnectionPool` and knows how to log in, implements the first; `PostgresJsQueryable` and `NodePostgresQueryable` implement the second. Each lends one connection with `reserve()` ([ADR 0019](./docs/adr/0019-a-data-source-lends-one-connection-with-reserve-which-the-borrower-releases-or-destroys.md)). .NET's `DbDataSource` and Npgsql's `NpgsqlDataSource`; Go's `sql.DB` ("a database handle representing a pool of zero or more underlying connections", [database/sql](https://pkg.go.dev/database/sql)).
_Avoid_: Pool (the mechanism, not the role), client, database, driver

**Transaction**:
The work that runs between `BEGIN TRANSACTION` and `COMMIT` or `ROLLBACK` on one connection: on SQL Server `MssqlTransaction`, over an mssql `Transaction`, which implements the port `SqlServerTransaction` (`SqlServerQueryable` and `stream`) that the work of a transaction of a **Connection** gets. It commits when the work resolves, and rolls back when the work throws. It is over when its work settles: a later call rejects with `PostgresTransactionAlreadyClosedError` or `SqlServerTransactionAlreadyClosedError`. On Postgres it resolves only when Postgres answers COMMIT with the tag `COMMIT` ([ADR 0021](./docs/adr/0021-one-class-owns-the-end-of-a-postgres-transaction-and-commit-is-judged-by-its-command-tag.md)), and only when the transaction that the call began is still open at the end: else `transaction()` itself rejects with `PostgresTransactionAlreadyClosedError`. It also rejects when a helper that the work did not wait for lost a statement ([ADR 0022](./docs/adr/0022-a-postgres-transaction-whose-work-lost-a-part-of-itself-rejects.md)). A `transaction()` call inside a transaction joins it: an inner transaction. On Postgres a connection runs one transaction at a time, and a transaction one inner transaction at a time: a second one beside it is a `TypeError` ([ADR 0023](./docs/adr/0023-a-postgres-connection-runs-one-transaction-at-a-time-and-refuses-a-second-one.md)), and so is a statement of the outer one. An inner transaction is over when its call settles, and a later call on it rejects with `PostgresTransactionAlreadyClosedError` ([ADR 0024](./docs/adr/0024-of-a-postgres-transaction-and-its-inner-ones-only-the-innermost-that-runs-takes-a-call.md)). It runs several calls on one session until it ends; a **Connection** does so until it is released. Go's `sql.Tx`; .NET's `DbTransaction`.
_Avoid_: Unit of work, trx, tx, nested transaction (SQL Server has no real nested transaction: an inner `COMMIT` only counts down `@@TRANCOUNT`), savepoint (an inner `transaction()` makes none; on Postgres the package sends `SAVEPOINT zukhruf_end` before its `COMMIT`, and `SAVEPOINT zukhruf_begun` before a statement that goes out ahead of the answer to `BEGIN`, only to learn whether a transaction is open: ADR 0022), pinned connection (a connection that `reserve()` lends is a **Connection**)

**Queryable**:
The port that a store calls: `query` and `transaction`. A data source and a transaction each implement it. Prisma's `SqlQueryable`; sqlc's `DBTX` in Go. `SqlServerQueryable` and `PostgresQueryable`.
_Avoid_: Session (zukhruf's own word, which Go uses only for the state on the server), executor, runner, handle

**Stream**:
The rows of one statement as the server sends them: `stream(sql, parameters, { signal })` of `MssqlDataSource`, of a `SqlServerTransaction` and of a SQL Server **Connection**, an async generator of the rows of the first result set. The server sends rows only as fast as the reader takes them (back pressure), so a read holds a few rows in memory. A reader that leaves the loop early, or an abort, cancels the statement with an attention; in a transaction the cancel rolls the transaction back. A session that ends while the reader reads rejects the stream with `SqlServerConnectionClosedError`. It is not on `SqlServerQueryable` ([ADR 0015](./docs/adr/0015-a-stream-gives-the-rows-of-the-first-result-set-as-the-server-sends-them-and-a-data-source-takes-a-connection-string.md)). Go's `sql.Rows`; .NET's `DbDataReader`; postgres.js's `cursor()`; mssql's `request.toReadableStream()`.
_Avoid_: Cursor (a T-SQL cursor is an object on the server, which the package does not open), reader, iterator, batch

**Connection string**:
The ADO.NET text of `key=value` pairs that names a server and a login, such as `Server=host,1433;Database=app;User Id=app;Password=…`. `MssqlDataSource` takes one as `{ connectionString, pool }` in place of its options, as node-postgres takes `connectionString` inside its config; mssql's `ConnectionPool.parseConnectionString` reads it. A string holds no idle time, so the pool settings go beside it and win over its `Max Pool Size` and `Min Pool Size`, and the settings that the package forces win over both ([ADR 0015](./docs/adr/0015-a-stream-gives-the-rows-of-the-first-result-set-as-the-server-sends-them-and-a-data-source-takes-a-connection-string.md)). .NET's `SqlConnectionStringBuilder`.
_Avoid_: DSN, URL, connection URI

**Adapter**:
The class that implements a port over the host's own Postgres driver: `PostgresJsQueryable` over a postgres.js `Sql` and `NodePostgresQueryable` over a pg `Pool` implement `PostgresDataSource`; `PostgresJsReservedQueryable` over a reserved connection implements `PostgresQueryable`. The host owns the driver and its pool; the adapter imports only the driver's types ([ADR 0012](./docs/adr/0012-the-postgres-subpath-gives-the-postgres-port-its-error-classes-and-adapters-for-postgres-js-and-pg.md)). Drizzle's `drizzle-orm/node-postgres` and `drizzle-orm/postgres-js`.
_Avoid_: Driver (postgres.js and pg are the drivers), client, wrapper

**Connection**:
One connection of a data source's pool that `reserve()` lends to one caller until it calls `release()` or `destroy()`: the ports `PostgresConnection` and `SqlServerConnection`, which name no driver; a SQL Server one also sends an ad hoc `batch`. Each call and each transaction of it runs on its session. `ended` aborts when the server or the network ends it. A Postgres `release()` gives it back as it is; a SQL Server `release()` resets the session first; each destroys a connection with a call running or a transaction open ([ADR 0019](./docs/adr/0019-a-data-source-lends-one-connection-with-reserve-which-the-borrower-releases-or-destroys.md)). Go's `sql.Conn`; .NET's `DbConnection` of `DbDataSource.OpenConnection`.
_Avoid_: Session (the state on the server), lease, pinned connection

**Reserved connection**:
One connection of a postgres.js pool that the host holds for itself with `sql.reserve()`: a `ReservedSql`. Over it, every call and every transaction of `PostgresJsReservedQueryable` runs on that one connection, so each sees the session's TEMP tables, settings and session locks. The host reserves it and releases it. Its transaction sends BEGIN with its first statement and COMMIT with its last ones ([ADR 0014](./docs/adr/0014-postgres-js-queryable-takes-a-reserved-connection-and-runs-each-statement-with-parameters-prepared.md)). JDBC's `java.sql.Connection`; Npgsql's `NpgsqlConnection`. The general term is session affinity.
_Avoid_: Pinned connection (the SQL Server documents use it for what the package does not do), session, lease

**mssql**:
The npm package (node-mssql) that the SQL Server client is built on. It owns the pool, the borrow check, the transaction and the parameter types, and it runs over tedious, the TDS driver. The package forces four of its settings: `validateConnection: 'socket'`, `requestTimeout: 0`, `pool.acquireTimeoutMillis` and `options.abortTransactionOnError: true` ([ADR 0013](./docs/adr/0013-the-sql-server-client-is-built-on-mssql-and-the-package-owns-only-what-mssql-lacks.md)). No host imports it.
_Avoid_: Driver (tedious is the driver), node-mssql (the repository's name, not the npm name)

### The session on the server

**sp_executesql**:
The system procedure of SQL Server that runs one statement text with its parameters. Each `query` runs inside it: mssql's `request.query` calls tedious `execSql`, which sends `sp_executesql`. A `SET` option or a `#temp` table that the statement makes ends when the statement ends, so the next borrower does not see it ([sp_executesql](https://learn.microsoft.com/en-us/sql/relational-databases/system-stored-procedures/sp-executesql-transact-sql)).
_Avoid_: Batch (a batch is a statement text that runs with no `sp_executesql` around it: only `batch` of a reserved SQL Server connection sends one), prepared statement

**Attention**:
The TDS packet that asks the server to stop the running batch. The server stops it and acknowledges. When the acknowledgement does not come in 5 seconds, tedious ends the connection. mssql's `request.cancel()` sends it through tedious `Connection.cancel()`; go-mssqldb sends one on `ctx.Done()`.
_Avoid_: Kill (`KILL` ends the whole session), abort (the caller's signal), cancel request (Postgres's mechanism)

**XACT_ABORT**:
A session setting of SQL Server. When it is `ON`, a run-time error rolls back the whole transaction on the server, not only the failed statement. Every connection of this package runs with it `ON`: the package forces mssql's `options.abortTransactionOnError: true`, and tedious sets it at login.
_Avoid_: Abort on error, auto rollback

**Prepared statement**:
A statement text that the server parsed once on a connection, under a name, so that a later run of it sends only Bind and Execute. `PostgresJsQueryable` runs each statement with parameters as one (postgres.js `prepare: true`); postgres.js keeps at most 1000 on a connection and closes the oldest. `NodePostgresQueryable` runs unnamed statements: pg keeps a named one with no bound ([ADR 0014](./docs/adr/0014-postgres-js-queryable-takes-a-reserved-connection-and-runs-each-statement-with-parameters-prepared.md)). On SQL Server the package prepares nothing. .NET's `DbCommand.Prepare`; JDBC's `PreparedStatement`.
_Avoid_: Cached query, plan cache (the server's own cache of plans)

**Flight**:
What a client sends from a moment when the server has answered all that it got until the next such moment. Each flight after the first waits for the server, so the flights of a transaction count its round trips. A Describe that the client waits for before its Bind costs one flight.
_Avoid_: Batch (a SQL Server word for a statement text), pipeline (the protocol's own mode), request

**Connection closed**:
The state of a connection whose session the server or the network ended (`KILL`, a dropped socket). The call on it rejects with `SqlServerConnectionClosedError`, from mssql's `ESOCKET`, `ECONNCLOSED`, `ECONNRESET`, `ECLOSE` or `EINVALIDSTATE`, or from the server's 596, "the session is in the kill state". The package does not borrow again. A connection that got an error of severity 20 or more, as 596 (severity 21), is doomed: it never goes back to the pool, so only the call that got the error rejects (SqlClient's doomed connection). On Postgres it is `PostgresConnectionClosedError`, from pg's `ECONNRESET` or postgres.js's `CONNECTION_CLOSED`. The same class is the error of a call after the host ended its client: postgres.js's `CONNECTION_ENDED` or `CONNECTION_DESTROYED`, and pg-pool's "Cannot use a pool after calling end on the pool". Prisma's `ConnectionClosed` kind; Go's `driver.ErrBadConn`; SqlClient's `ConnectionState.Broken`.
_Avoid_: Connection lost, disconnected, reconnect, disposed (the caller disposes; a closed connection was ended by the other side)

### Values and errors

**Parameter**:
A named value of a query, written `@name` in the SQL text: `SqlServerParameter`, one of `string`, `number`, `boolean`, `Date`, `Buffer` and `null`. Its SQL Server type is the one that mssql's `getTypeByValue` gives, except a `Date`, which goes as `DateTime2(7)`. Go's `sql.NamedArg`; .NET's `SqlParameter`.
_Avoid_: Binding, argument, variable, input, typed value (the package takes none)

**SQL Server error**:
An error that SQL Server sent: `SqlServerError`, with the server's error `number`, `state` and `severity`, or an **Error kind** that extends `Error`, with the driver's error as its `cause`. `SqlServerError` is the base class of every other SQL Server error kind. The package makes it from mssql's `RequestError`, or from the error that mssql's `TransactionError` or `ConnectionError` wraps. Go's `mssql.Error{Number}`; .NET's `SqlException.Number`.
_Avoid_: Request error (mssql's class, which never leaves the package), database error, driver error, code (Postgres says SQLSTATE; SQL Server says number)

**Postgres error**:
An error that Postgres sent: `PostgresError`, with its five-character `sqlState`. It is the base class of every Postgres error kind but those that extend `Error` (see **Error kind**). An adapter makes it from postgres.js's `PostgresError` or pg's `DatabaseError`. Npgsql's `PostgresException.SqlState`.
_Avoid_: Code (the drivers' field name; Postgres says SQLSTATE), database error

**Error kind**:
A class for the errors that need the same next step. Most are a subclass of `SqlServerError` or `PostgresError` for some numbers or SQLSTATEs, such as `SqlServerUniqueConstraintViolationError` for 2601, 2627 and 1505. A kind whose error can come with no number or SQLSTATE from the server extends `Error`: the transaction already closed and the **Connection closed** of each engine, and `SqlServerDatabaseNotReachableError`. The kind names are Prisma's `MappedError` kinds. `SqlServerLockTimeoutError`, `SqlServerPermissionDeniedError` and `SqlServerCheckConstraintViolationError` are our own words: Prisma has no kind for them. `SqlServerAuthenticationFailedError` takes Prisma's 18456 and the numbers of a refused login that name the reason: 18470, 18486, 18487 and 18488. A number with no kind gives the base class.
_Avoid_: Error code, error type, category

**Transient**:
A SQL Server error that can succeed when the caller runs the same work again, such as a deadlock (1205) or a database that is not available yet (40613). `isTransient` reads EF Core's list (`SqlServerTransientExceptionDetector`): 175 numbers, without 203, which EF Core counts only with a Win32Exception inside. On Postgres it reads Npgsql's list (`PostgresException.IsTransient`): 22 SQLSTATEs, such as 40001 and 40P01. .NET's `DbException.IsTransient`. The caller decides on a retry.
_Avoid_: Retryable (the package does not retry), temporary, recoverable

**Quote identifier**:
To make a name safe as one identifier in SQL text. On SQL Server: `[` + the name with each `]` doubled + `]`, and a name over 128 characters is refused; T-SQL's `QUOTENAME`, SqlClient's `SqlCommandBuilder.QuoteIdentifier`. On Postgres: `"` + the name with each `"` doubled + `"`, and a name over 63 bytes in UTF-8 is refused, because Postgres cuts a longer one short; pg's `escapeIdentifier`. On SQLite: the same `"` quoting, and a name that holds a NUL is refused, because SQLite ends the SQL text at a NUL (https://sqlite.org/lang_keywords.html).
_Avoid_: Escape (an escape changes a value, not a name), sanitize, bracket
