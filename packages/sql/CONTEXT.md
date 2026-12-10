# SQL

A client for SQL Server, and the ports that the stores of zukhruf call to run SQL on SQL Server and Postgres. The words are Go's `database/sql` and .NET's `System.Data.Common` where they have one, and the TDS protocol's where they have none. The words below have one meaning each in the documents of this package.

## Language

### The objects

**Data source**:
The object that keeps open connections to one database and lends them out: `SqlServerDataSource`. It is a pool, and it knows how to log in. .NET's `DbDataSource` and Npgsql's `NpgsqlDataSource`; Go's `sql.DB` ("a database handle representing a pool of zero or more underlying connections", [database/sql](https://pkg.go.dev/database/sql)).
_Avoid_: Pool (the mechanism, not the role), client, database, driver

**Connection**:
One borrowed login session on the server, pinned to the caller until the caller disposes of it: `SqlServerConnection`. `#temp` tables, `SET` options, session applocks and an open transaction stay between its calls. Go's `sql.Conn` ("Queries run on the same Conn will be run in the same database session"); SqlClient's `SqlConnection` ("represents a unique session to a SQL Server data source").
_Avoid_: Session (zukhruf's old name for the port), pinned session, reserved connection, client

**Transaction**:
The work that runs between `BEGIN TRANSACTION` and `COMMIT` or `ROLLBACK` on one connection: `SqlServerTransaction`. It commits when the work resolves, and rolls back when the work throws. Go's `sql.Tx`; .NET's `DbTransaction`.
_Avoid_: Unit of work, trx, tx

**Savepoint**:
A mark inside a transaction that a `ROLLBACK TRANSACTION <name>` goes back to, and the transaction stays open. A `transaction()` call inside a transaction makes one with `SAVE TRANSACTION`. SqlClient's `SqlTransaction.Save(name)`; Npgsql's `NpgsqlTransaction.Save`.
_Avoid_: Nested transaction (SQL Server has no real nested transaction: an inner `COMMIT` only counts down `@@TRANCOUNT`)

**Queryable**:
The port that a store calls: `query` and `transaction`. A data source, a connection and a transaction each implement it. Prisma's `SqlQueryable`; sqlc's `DBTX` in Go. `SqlServerQueryable` and `PostgresQueryable`.
_Avoid_: Session (zukhruf's own word, which Go uses only for the state on the server), executor, runner, handle

### The session on the server

**Reset**:
The wipe of a connection's session state when it goes back to the data source: `#temp` tables, `SET` options, an open transaction and session applocks. tedious `Connection.reset()` sets the TDS RESETCONNECTION flag on the next request. Login settings stay. Go's `driver.SessionResetter`; SqlClient runs `sp_reset_connection` on reuse.
_Avoid_: Clear, clean, recycle, validate (a validation asks whether a connection works; a reset changes it)

**Attention**:
The TDS packet that asks the server to stop the running batch. The server stops it and acknowledges. When the acknowledgement does not come in 5 seconds, tedious ends the connection. tedious `Connection.cancel()`; go-mssqldb sends one on `ctx.Done()`.
_Avoid_: Kill (`KILL` ends the whole session), abort (the caller's signal), cancel request (Postgres's mechanism)

**XACT_ABORT**:
A session setting of SQL Server. When it is `ON`, a run-time error rolls back the whole transaction on the server, not only the failed statement. Every connection of this package runs with it `ON`: tedious sets it at login with `abortTransactionOnError: true`, and a reset keeps it.
_Avoid_: Abort on error, auto rollback

**Connection closed**:
The state of a connection whose session the server or the network ended (`KILL`, a dropped socket). Its next call rejects with `SqlServerConnectionClosedError`, and it never logs in again. Prisma's `ConnectionClosed` kind; Go's `driver.ErrBadConn`; SqlClient's `ConnectionState.Broken`.
_Avoid_: Connection lost, disconnected, reconnect, disposed (the caller disposes; a closed connection was ended by the other side)

### Values and errors

**Parameter**:
A named value of a query, written `@name` in the SQL text: `SqlServerParameter`. Its type comes from its JavaScript type, or from a typed value. Go's `sql.NamedArg`; .NET's `SqlParameter`.
_Avoid_: Binding, argument, variable, input

**Typed value**:
A parameter that names its SQL Server type: `{ type, value }`, with a type from a closed list of SQL Server type names. Go's typed values of go-mssqldb (`mssql.VarChar`); .NET's `SqlDbType`.
_Avoid_: Cast, hint, typed parameter

**SQL Server error**:
An error that SQL Server sent: `SqlServerError`, with the server's error `number`, `state` and `severity`. It is the base class of every error kind. Go's `mssql.Error{Number}`; .NET's `SqlException.Number`.
_Avoid_: Request error, database error, driver error, code (Postgres says SQLSTATE; SQL Server says number)

**Error kind**:
A subclass of `SqlServerError` or `PostgresError` for the numbers that need the same next step, such as `SqlServerUniqueConstraintViolationError` for 2601, 2627 and 1505. The kind names are Prisma's `MappedError` kinds. `SqlServerLockTimeoutError` and `SqlServerPermissionDeniedError` are our own words: Prisma has no kind for them. A number with no kind gives the base class.
_Avoid_: Error code, error type, category

**Transient**:
A SQL Server error that can succeed when the caller runs the same work again, such as a deadlock (1205) or a database that is not available yet (40613). `isTransient` reads EF Core's list of 177 numbers (`SqlServerTransientExceptionDetector`). .NET's `DbException.IsTransient`. The caller decides on a retry.
_Avoid_: Retryable (the package does not retry), temporary, recoverable

**Quote identifier**:
To make a name safe as one identifier in SQL text: `[` + the name with each `]` doubled + `]`. T-SQL's `QUOTENAME`; SqlClient's `SqlCommandBuilder.QuoteIdentifier`.
_Avoid_: Escape (an escape changes a value, not a name), sanitize, bracket
