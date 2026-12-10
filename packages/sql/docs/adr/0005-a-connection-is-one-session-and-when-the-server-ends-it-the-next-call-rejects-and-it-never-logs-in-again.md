# A connection is one session, and when the server ends it, the next call rejects and it never logs in again

Superseded on 2026-12-10 by [ADR 0013](./0013-the-sql-server-client-is-built-on-mssql-and-the-package-owns-only-what-mssql-lacks.md): there is no pinned connection. Work that needs one session runs in `transaction()`, and a dead connection rejects the call with `SqlServerConnectionClosedError`.

Status: Accepted 2026-12-10 (backlog #6882).

Decision-makers: Ezz, on 2026-12-10. He ruled on four forks: one port `SqlServerQueryable`, a class per error kind, `XACT_ABORT ON` in every session, and the name `SqlServerDataSource`. The other decisions follow the survey of the leaders (`~/.claude/scratch/research/sqlserver-2026-12-10/`), and were shown to him in chat before he ruled.

elt's load stages rows in a `#temp` table on a pinned session. That session was an mssql pool of one connection. When the server ended the session, tarn logged in a new connection without telling the caller, and the next statement failed with 208 on the `#temp` table, which was gone (elt #7707, 9 of 10 probe rounds; elt #7665). The npm survey found that Kysely does not log in again, but loses the pool slot: after `KILL`, the next borrow failed after tarn's 30 s and `db.destroy()` hung (report `sqlserver-client-npm-verdict.md`, Kysely R5).

## Decision

- `SqlServerConnection` is one login session. It implements `SqlServerQueryable`: `query` and `transaction`.
- `[Symbol.asyncDispose]` resets the connection and gives it back to the data source ([ADR 0004](./0004-a-connection-goes-back-to-the-data-source-reset-and-no-query-validates-a-borrow.md)).
- When the server or the network ends the session (`KILL`, a dropped socket), the next call rejects with `SqlServerConnectionClosedError`. The connection frees its slot in the data source at once.
- It never logs in again. A new login is a new session, and the caller asks for it with `connect()`.

## Considered Options

- **Reject the next call and free the slot.** Chosen. Go's `driver.ErrBadConn` makes `database/sql` drop the connection; a `Conn` call returns the error to the caller ([driver](https://pkg.go.dev/database/sql/driver)). SqlClient marks the connection `ConnectionState.Broken` ([SqlConnection](https://learn.microsoft.com/en-us/dotnet/api/microsoft.data.sqlclient.sqlconnection)).
- **Log in again, as an mssql pool of one does.** The caller's `#temp` tables, `SET` options and applock are gone, and nothing tells the caller (elt #7707).
- **Reject, and keep the slot until the caller disposes, as Kysely 0.29.9 does.** Kysely's `releaseConnection` awaits `reset()` before `pool.release()`, and the reset rejects on a dead connection, so the slot never comes back (`kysely/dist/dialect/mssql/mssql-driver.js:54`).

## Consequences

- A caller that loses its session starts its work again from its own record. The package never retries ([ADR 0010](./0010-a-sql-server-error-is-a-class-per-kind-under-one-base-class-that-carries-the-server-number.md)).
- `[Symbol.asyncDispose]` of a closed connection resolves and does nothing more: the slot is already free.
- elt #7707 option B (one owned tedious connection) becomes `dataSource.connect()`.

## Confirmation

- The tests to write: `KILL` the SPID of a pinned connection from a second connection; the next `query` rejects with `SqlServerConnectionClosedError`; a `connect()` with `maxConnections: 1` then succeeds at once; the server shows one login for the first session only.
- Go [database/sql](https://pkg.go.dev/database/sql) and [driver](https://pkg.go.dev/database/sql/driver) (`ErrBadConn`).
- Report `sqlserver-client-npm-verdict.md`, Kysely R5: `nextBorrow err: operation timed out, logins 1`.
