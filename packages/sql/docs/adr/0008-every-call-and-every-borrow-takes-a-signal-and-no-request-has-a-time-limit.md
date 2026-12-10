# Every call and every borrow takes a signal, and no request has a time limit

Superseded in part on 2026-12-10 by [ADR 0013](./0013-the-sql-server-client-is-built-on-mssql-and-the-package-owns-only-what-mssql-lacks.md): mssql takes no signal, so on an abort the package calls `request.cancel()` and rejects at once, and `connect` goes. The package forces mssql's `requestTimeout: 0` and `pool.acquireTimeoutMillis: 2_147_483_647`, and the login limit is mssql's `connectionTimeout`.

Status: Accepted 2026-12-10 (backlog #6882).

Decision-makers: Ezz, on 2026-12-10. He ruled on four forks: one port `SqlServerQueryable`, a class per error kind, `XACT_ABORT ON` in every session, and the name `SqlServerDataSource`. The other decisions follow the survey of the leaders (`~/.claude/scratch/research/sqlserver-2026-12-10/`), and were shown to him in chat before he ruled.

Ezz's repos have 5 cancel paths and 9 timeout settings for SQL Server (report `sqlserver-driver-runtime-root-cause.md`, G2 and G3). Each path that forgot the signal let queries run on (#4201, #5383, #4206). A borrow from mssql waits for tarn and a `SELECT 1`, and neither takes a signal (elt #5434). mssql cuts each request at 15 s (`mssql/lib/tedious/connection-pool.js:42-43`), and a correct statement under load passes 15 s (deepagents #5074, zukhruf #7321).

## Decision

- Every `query`, every `transaction` and every `connect` takes `{ signal }`.
- An abort while the call waits for a borrow rejects at once: the data source calls `abort()` on tarn's pending acquire.
- An abort while a statement runs sends a TDS attention with tedious `cancel()`.
- The call rejects with `signal.reason`, as [retrieval ADR 0017](../../../retrieval/docs/adr/0017-every-async-port-takes-an-optional-abort-signal-and-a-composite-rejects-at-once-when-it-aborts.md) decides for every async port.
- No request has a time limit: tedious `requestTimeout: 0`. The caller's signal bounds the work, as Go's context and pg do.
- A login has a limit of 15 s, which `connectTimeout` changes ([ADR 0003](./0003-a-data-source-pools-tedious-connections-over-tarn-and-pins-one-with-connect.md)).
- tedious's 5 s cancel limit stays: when the server does not acknowledge an attention in 5 s, tedious ends the connection. go-mssqldb drains for 5 s the same way.

## Considered Options

- **A signal on the borrow and on the statement.** Chosen. Go (`DB.Conn(ctx)`, `QueryContext`), SqlClient (`OpenAsync(token)`), Npgsql (`OpenAsync(token)`, a cancel request) and Kysely 0.29 (`acquireConnection({signal})`, `executeQuery(q, {signal})`) do both (report `sqlserver-client-name-and-leaders.md`, table 3d).
- **A request time limit of 15 s or 30 s, as tedious, mssql, Knex (15 s), SqlClient and Npgsql (30 s) do.** A hidden limit that each host must remember to turn off. Go and pg set none and leave it to the context (table 3e).
- **node-mssql's `request.cancel()` only.** No `AbortSignal` in `mssql/lib/base/request.js` or `connection-pool.js` (probed: 0 hits).
- **No login limit.** A login to a host that does not answer would wait for the TCP timeout. Go's dial, SqlClient, Npgsql and tedious use 15 s.

## Consequences

- Change 6 that callers see: there is no 15 s request limit. A host that relied on mssql's limit passes `AbortSignal.timeout(ms)`.
- tarn's acquire limit cannot be 0 (`tarn/dist/Pool.js:72` OR-s it with 30000). The data source sets `2_147_483_647` ms, the largest delay that `setTimeout` takes, so the caller's signal ends a wait first.
- An attention that the server does not acknowledge in 5 s ends the session. A pinned connection then rejects its next call with `SqlServerConnectionClosedError` ([ADR 0005](./0005-a-connection-is-one-session-and-when-the-server-ends-it-the-next-call-rejects-and-it-never-logs-in-again.md)).

## Confirmation

- The npm survey's probes of Kysely 0.29.9: an abort of a borrow while the only connection was held rejected 1 ms after the abort; a `WAITFOR DELAY '00:00:30'` with `'cancel query'` left 0 rows in `sys.dm_exec_requests` 500 ms after the abort (report `sqlserver-client-npm-verdict.md`, R2 and R3).
- go-mssqldb `token.go:118` (`cancelDrainTimeout = 5 * time.Second`); tedious `lib/connection.js:59`, `:63` (request 15 s, cancel 5 s).
- The tests to write: an abort while the only connection is held rejects at once with the reason; an abort of `WAITFOR DELAY` leaves no row in `sys.dm_exec_requests` for the SPID.
