# A connection goes back to the data source reset, and no query validates a borrow

Superseded in part on 2026-12-10 by [ADR 0013](./0013-the-sql-server-client-is-built-on-mssql-and-the-package-owns-only-what-mssql-lacks.md): the package does not reset a connection. Each statement runs inside `sp_executesql`, so a `SET` option or a `#temp` table ends with it. mssql's `validateConnection: 'socket'` replaces the flag check, and the rule that borrows again at most twice goes.

Status: Accepted 2026-12-10 (backlog #6882).

Decision-makers: Ezz, on 2026-12-10. He ruled on four forks: one port `SqlServerQueryable`, a class per error kind, `XACT_ABORT ON` in every session, and the name `SqlServerDataSource`. The other decisions follow the survey of the leaders (`~/.claude/scratch/research/sqlserver-2026-12-10/`), and were shown to him in chat before he ruled.

A pooled connection keeps its session state: `#temp` tables, `SET` options, an open transaction and a session applock. mssql never resets it: the word "reset" is not in `mssql/lib` (0 hits in elt and zukhruf). The probe of 2026-12-10 showed the leak: an mssql pool of 1 kept `SET LOCK_TIMEOUT` and a `#temp` table, and a later transaction on the same SPID 66 saw them. mssql also runs `SELECT 1` on each borrow (`validateConnection` defaults to `true`, `mssql/lib/base/connection-pool.js:78`), and no signal reaches that step (elt #5434).

## Decision

- When a connection goes back to the data source, the data source calls tedious `reset()`. It sets the TDS RESETCONNECTION flag, so the server wipes the session state before the next request. Login settings stay, `XACT_ABORT ON` included ([ADR 0007](./0007-every-session-runs-with-xact-abort-on.md)).
- No query validates a borrow. A connection whose socket errored or ended is destroyed, not lent again. This is a flag check, as Go's `driver.Validator.IsValid` and Knex's `connected`.

## Considered Options

- **Reset on reuse.** Chosen. Go calls the driver's `SessionResetter.ResetSession` "prior to executing a query on the connection if the connection has been used before", and go-mssqldb sets the RESETCONNECTION flag (`mssql_go110.go:15-19`). SqlClient resets on reuse. Npgsql resets on close by default (`No Reset On Close=false`, [Npgsql params](https://www.npgsql.org/doc/connection-string-parameters.html)).
- **No reset, as mssql 12.8, pg and postgres.js do.** It leaks session state to the next borrower (the probe above).
- **Reset as an option that is off, as Kysely's `resetConnectionsOnRelease`.** Kysely 0.29.9 defaults it to `false` (`kysely/dist/dialect/mssql/mssql-driver.js:54`). A store cannot know whether the host set it.
- **`SELECT 1` on each borrow, as mssql and Kysely do.** It costs a round trip on each borrow, and no signal reaches it. SqlClient runs no validation query: "that round trip removes much of the pooling benefit" ([SqlClient pooling](https://learn.microsoft.com/en-us/sql/connect/ado-net/sql-server-connection-pooling)).

## Consequences

- A store that needs `#temp` tables, `SET` options or a session applock across statements takes a pinned connection ([ADR 0005](./0005-a-connection-is-one-session-and-when-the-server-ends-it-the-next-call-rejects-and-it-never-logs-in-again.md)). Two `query` calls on the data source can run on two sessions.
- A dead connection that the flag does not show yet fails on its first request. When the request did not reach the server (the socket was closed before tedious wrote it), a data-source `query` or `transaction` destroys that connection and borrows another, at most twice, and then opens a new one. This is Go's `database/sql` rule for `driver.ErrBadConn` (`maxBadConnRetries = 2`, then `alwaysNewConn`), which a driver may return only when "the server might [not] have performed the operation". It is not a retry policy: the statement never ran. A pinned connection and a statement that reached the server never take another connection; they reject with `SqlServerConnectionClosedError` ([ADR 0010](./0010-a-sql-server-error-is-a-class-per-kind-under-one-base-class-that-carries-the-server-number.md)).

## Confirmation

- The probe of 2026-12-10 (SQL Server 2025 CU11 17.0.5075.4, tedious 20.4.1): tedious `connection.reset()` cleared `SET`, a `#temp` table, an open transaction and a session applock, on the same SPID 67.
- The npm survey: Kysely with `resetConnectionsOnRelease: true` showed `LOCK_TIMEOUT` -1, no `#t`, `@@TRANCOUNT` 0 and `NoLock` on the next borrow of SPID 82 (report `sqlserver-client-npm-verdict.md`, Findings).
- tedious 20.4.1 `node_modules/tedious/lib/connection.js:2395` (`reset`); Knex `lib/dialects/mssql/index.js:176` (`connection && connection.connected`).
