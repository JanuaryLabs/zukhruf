# A data source lends one connection with reserve, which the borrower releases or destroys

Status: Accepted 2026-12-18 (backlog #9192).

Decision-makers: Ezz, who gave his go on 2026-12-18 in session a9043e99 ("Go, as shown"), after he decided the verb `reserve()` the same day (go on the mutex paper, #9184); the researcher of that session drafted the design, and #8850 joined it. Each open point of the paper took the paper's recommendation. The paper is [docs/paper/README.md](../paper/README.md); not built yet.

Some work needs one session between calls: the mutex `PostgresStore` holds a session-level advisory lock for each key (mutex ADR 0022), and deepagents' plan check runs `EXECUTE AS … WITH NO REVERT` and `SET SHOWPLAN_XML ON`, which work only in ad hoc batches on one session (#8850). `PostgresQueryable` has only `query` and `transaction`; `SqlServerDataSource` pins a connection only inside a transaction ([ADR 0013](./0013-the-sql-server-client-is-built-on-mssql-and-the-package-owns-only-what-mssql-lacks.md)), and runs every call in `sp_executesql`.

## Decision

1. `@zukhruf/sql/postgres` adds `PostgresDataSource extends PostgresQueryable` with `reserve(options?: { signal })`, and `PostgresConnection extends PostgresQueryable, AsyncDisposable` with `ended: AbortSignal`, `release(): void`, `destroy(): void`; `[Symbol.asyncDispose]` releases.
2. `NodePostgresQueryable` (`pool.connect()`) and `PostgresJsQueryable` (`sql.reserve()`) implement `PostgresDataSource`. `PostgresJsQueryable` takes only `postgres.Sql`; a connection that the host reserved goes to `PostgresJsReservedQueryable`, which implements `PostgresQueryable` and lends nothing. This supersedes [ADR 0014](./0014-postgres-js-queryable-takes-a-reserved-connection-and-runs-each-statement-with-parameters-prepared.md)'s choice of one class over the union; its other decisions stand.
3. A Postgres `release()` gives the connection back as it is, and destroys one with a statement running or a transaction open (pgxpool `Conn.Release`, postgres.js 4.3.0 `release`). `destroy()` ends the connection at once: pg `release(true)`; on postgres.js, which has no destroy, an abort of its running calls (a CancelRequest) and then `pg_terminate_backend(pg_backend_pid())` on the connection, again while it fails with 57014, then `release()`.
4. `SqlServerDataSource` adds `reserve(options?: { signal })`, which gives a `SqlServerConnection`: `query`, `stream` and `transaction` on that one connection, `batch(sql)` (an ad hoc batch, rows per result set), `ended`, `release(): Promise<void>`, `destroy(): void`. `release()` resets the session with tedious's `reset` (sp_reset_connection, then the package's login settings again) and gives it back; a session the server cannot reset ends there. The connection comes from mssql's `pool.acquire`, and runs today's statement code through mssql's parent contract, as mssql's `Transaction` does.
5. A call after `release()` or `destroy()` rejects with `PostgresConnectionClosedError` or `SqlServerConnectionClosedError`; a second `release()` or `destroy()` does nothing.
6. The data source and its transactions keep no `batch` (README, ADR 0013): only a connection that resets at release has one.

## Considered Options

- **A `connect()` that gives the driver's own client (pg `PoolClient`, postgres.js `ReservedSql`).** Each store would type a second port per driver, as mutex's `PostgresSession` does today; the mapped errors and the signal of each call would be lost.
- **`reserve` on every queryable, refused at run time where it cannot lend.** An illegal state that the types rule out.
- **A Postgres release that resets (Npgsql v11.0.0, `NpgsqlConnector.Reset`).** pg and postgres.js cannot prepend it to the next use, so it costs a round trip per release, and `DISCARD ALL` drops postgres.js's prepared statements. The borrower that changed state destroys instead.
- **No reset on SQL Server (mssql, Kysely's default).** A `SET` from a batch reaches the next borrower (probed on SQL Server 2025 CU11 with mssql 12.8.5).
- **SQL Server statements on the raw tedious connection.** A second copy of `send`, `stream`, the transaction and the parameter types.
- **An mssql pool of one connection as the pin.** It logs in again without telling the caller (ADR 0003, elt #7707).

## Consequences

- `@zukhruf/database` exposes `reserve` on its Postgres and SQL Server classes ([database ADR 0004](../../../database/docs/adr/0004-a-database-over-a-data-source-reserves-a-connection-and-a-transaction-gives-its-work-a-database-of-its-own-type.md)).
- The SQL Server pin depends on an mssql internal contract (`acquire`, `release`, `config`, `connected`, `overrides`); a test pins it to the mssql range of the peer dependency.
- On postgres.js `ended` aborts only at the next call that finds the connection closed: postgres.js 4.3.0 gives no event for one reserved connection.
- elt's `new PostgresJsQueryable(reservedSql)` becomes `new PostgresJsReservedQueryable(reservedSql)` (an `@zukhruf/nx` migration).
- #8850 closes; deepagents #7829 can drop its last mssql import.

## Confirmation

- Probed 2026-12-18, postgres.js 4.3.0 on PostgreSQL 18.7: `release()` of an idle reserved connection that holds `pg_advisory_lock` gives it back with the lock held; cancel then `pg_terminate_backend(pg_backend_pid())` ends the backend in 4-5 ms and frees the lock, also when the grant came before the cancel (`~/.claude/scratch/research/sql-database-reserve-probe/live/pgjs-destroy*.mjs`).
- Probed 2026-12-18, mssql 12.8.5 and tedious 20.4.4 on SQL Server 2025 17.0.5075.4 CU11: requests and a `Transaction` over a pinned parent run on one SPID; `EXECUTE AS USER … WITH NO REVERT` and `SET SHOWPLAN_XML ON` by batch give a plan; `reset` clears `LOCK_TIMEOUT` and a `#temp` table and keeps `XACT_ABORT ON`; `reset` after NO REVERT fails with 596 and ends the connection (`live/mssql-pin.cjs`).
- To prove when built: the lock-store contract passes for `PostgresStore` over both Postgres adapters; text2sql's `sqlserver-plan.integration.test.ts` passes over `SqlServerDataSource.reserve()`.
