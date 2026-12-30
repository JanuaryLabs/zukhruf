# A SQL Server lock store runs each statement on the queryable of its database

Tests changed on 2026-12-29 (#11961): the vanished-holder test is deleted (see ADR 0035).

Amended on 2026-12-30 (#11989): the `sent` callback of decision 2 is gone. The store reads the clock right before it calls `query`, in the same synchronous step. A renewal counts from the time that it read for its deadline, just before it makes the timer of its limit, so the holder never counts from a later time than before. The safety argument stands.

Status: Accepted 2026-12-18 (backlog #9184).

Decision-makers: Ezz, who gave his go on 2026-12-18 in session a9043e99 ("Go, as proposed"); the researcher of that session drafted the design. The paper is [docs/paper/README.md](../paper/README.md).

`SqlServerStore` keeps a lease row for each key ([ADR 0035](./0035-a-sql-server-key-is-a-lease-that-ends-unless-its-holder-renews-it.md)). It gets a session from the host's `connect()` for each statement, runs that one statement, and closes the session. Its `SqlServerSession` type (`query(text, Record<string, string>)`, `on('error')`, `close()`) is a port of the mutex beside the `SqlServerQueryable` of `@zukhruf/sql`, which the sql recipe says every zukhruf SQL Server store takes (#8196). Every host already gives it a pool: datahub and semantic-layer pass a session whose `query` calls `SqlServerDataSource.query` and whose `on` and `close` do nothing (the `connect` of `WriterLockStore` in datahub `apps/backend/src/server.ts` and in semantic-layer `apps/server/src/warehouse/writer.ts`), and the mutex's own test subject does the same (`Sessions` of `src/testing/subjects/sqlserver.ts`).

[ADR 0047](./0047-a-sql-server-session-may-log-in-at-its-first-statement-and-the-lease-then-ends-on-the-holder-first.md) already allows this: a session may log in at its first statement, and the login counts in the lease, so the holder stops before the server ends the lease.

## Decision

1. **The store runs each statement with `database.queryable.query(statement, parameters)`.** It keeps the four statements of ADR 0035 and sends each parameter as a string, which each statement converts (`CONVERT(binary(16), @name, 2)`, `CAST(@duration AS int)`), so the plans do not change.
2. **`sent` is set right before the call to `query`.** The pool's borrow and a login then count in the lease: the holder starts its count earlier than the server, which writes `renewed = SYSUTCDATETIME()` when the statement runs, so its lease still ends on the holder first (ADR 0047's argument).
3. **`SqlServerSession` and the option `connect` go.** The store adds no `error` listener: the data source handles the errors of its pool (sql ADR 0013).

## Considered Options

- **Keep the store's session port, and the host's adapter (#8196, option 2).** Each host writes the same three-line adapter, and the recipe of `@zukhruf/sql` needs an exception.
- **A session of its own for each key, as on Postgres.** A lease row needs none: ADR 0035 left the session lock because a holder that vanished kept its key.

## Consequences

- #8196 closes: the store takes `SqlServerQueryable`, through the database, and datahub's adapter goes.
- A failed statement reaches the caller as an error class of `@zukhruf/sql` (`SqlServerError` and its kinds, `SqlServerConnectionClosedError`), as the data source maps it.
- The test subject loses its `Sessions` wrapper; its closed phase becomes a data source that refuses each call, so a late statement logs in to no dropped database (#6760).
- ADR 0022 is superseded for SQL Server; ADR 0047's "the moment the store has the session" reads "the moment the store calls `query`".

## Confirmation

- `SqlServerSession`, `SqlServerStoreOptions.connect` and `#run` of `src/lock-stores/sqlserver/sqlserver-store.ts`; `Sessions` of `src/testing/subjects/sqlserver.ts`.
- `SqlServerQueryable` of `packages/sql/src/sqlserver/sqlserver-queryable.ts`; `SqlServerDatabase.queryable` of `packages/database/src/sqlserver/sqlserver-database.ts`.
- Leaders that run each statement of a lease table on the host's pool: ShedLock `JdbcTemplateLockProvider(DataSource)` (7.12.0), pglock `New(db *sql.DB)` (v1.18.0), River's leader election `LeaderAttemptElect` and `LeaderAttemptReelect` with a TTL on its executor (`riverdriver/river_driver_interface.go`, v0.51.3).
- To prove when built: "a holder whose first session comes later than two heartbeat intervals keeps its lease" and the vanished-holder test pass over `SqlServerDatabase(new SqlServerDataSource(…))`.
