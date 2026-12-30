# A SQL Server session may log in at its first statement, and the lease then ends on the holder first

Amended on 2026-12-18 (#9184): the store runs each statement on the queryable of its database ([ADR 0050](./0050-a-sql-server-lock-store-runs-each-statement-on-the-queryable-of-its-database.md)), so "the moment the store has the session" below reads "the moment the store calls `query`". The safety argument stands.

Amended on 2026-12-30 (#11989): the `sent` callback that the decision below names is gone. The store reads the clock right before it calls `query`, and a renewal that succeeds sets `renewed = start` ([ADR 0050](./0050-a-sql-server-lock-store-runs-each-statement-on-the-queryable-of-its-database.md)). The safety argument stands.

Status: Accepted 2026-12-15 (backlog #8447).

Decision-makers: Ezz, on 2026-12-15. To the question "After the open() probe failed: drop open() and relax ADR 0035?" he answered "Drop open(), relax." The safety argument below is the evidence.

`SqlServerStore` gets a session from the caller's `connect` for each statement ([ADR 0022](./0022-a-database-lock-store-takes-its-session-from-the-caller.md)). Its docs said that the session must be connected when `connect` resolves. That rule came from #5973. A holder counted its lease from the start of the grant or of the renewal, so the connect was in the count. Over a link of about 80 ms a new session took 0.6 to 1.3 s, and the first renewal began more than two heartbeat intervals after the count started, so the holder lost its lease at once. f312e7f8 (2026-11-28) moved the start of the count to the moment the store has the session, right before its statement goes to the server, and wrote the rule into the docs: "a session that connects in its first query spends that connect from the lease". [ADR 0042](./0042-a-sql-server-holder-stops-when-its-lease-can-end-not-two-heartbeat-intervals-after-its-last-renewal.md) then let a renewal take until the lease can end, not one interval.

mutex's SQL Server test subject met the rule with a tedious `Connection`. That needed an exception to `zukhruf/no-tedious` in zukhruf's root config. Ezz ruled "no forgiveness" for such exceptions on 2026-12-07 (eslint ADR 0021). To run the subject over `@zukhruf/sql`, #8447 first tried an `open()` on `SqlServerDataSource` over mssql's `pool.connect()`. A probe showed that it cannot give a warm session. mssql logs in on a connection of its own to check the login and closes it when the pool is ready (`mssql/lib/base/connection-pool.js:552-557`). Through a TCP hop that counted the connections, there was 1 connection after `open()` and 2 after the first query. A pool `min` of 1 did not change that, because tarn never creates its `min` connections by itself (`tarn/dist/Pool.js:79`, `:160`). It also kept tarn's reaping timer alive (`:474`), so a child process that never disposed its pool still ran after 20 s.

## Decision

The session that `connect` gives need not be connected. A session may log in at its first statement, and that login counts in the lease.

This is safe. The holder starts its count when the store has the session: `sent` runs right before the query (`src/lock-stores/sqlserver/sqlserver-store.ts:298-303`), and a renewal that succeeds sets `renewed = sent` (`:447`). The server writes `renewed = SYSUTCDATETIME()` when it runs the statement, which is after the login. So the end of the lease on the holder, `leaseDuration` after the send, comes before its end on the server, `duration` after the statement ran. A login inside the lease makes the holder stop sooner. It never lets two holders hold the key at once. Being connected at `connect` only saves lease time. It does not make the lease correct.

## Considered Options

- **Drop the rule.** Chosen by Ezz's ruling.
- **Keep the rule, with `open()` on `SqlServerDataSource`.** mssql closes the connection of its check, so the first statement logs in anyway, and `open()` would be API with no effect on the lease.
- **Keep the rule, with a pool `min` of 1.** tarn creates no connection for `min`, and the pool keeps the process alive.
- **Keep the tedious session in the test subject.** It needs the `no-tedious` exception that eslint ADR 0021 removes.

## Consequences

- A host gives `connect` a session over its pool, as it gives one to any other store. With mssql's pool, most statements borrow a connection that is still open. A statement that finds no idle connection logs in, and that login counts in the lease.
- A grant or a renewal whose login takes longer than the lease left loses the lease on the holder. The key on the server stays held until its own end, so no other store takes it early.
- mutex's SQL Server test subject runs over `SqlServerDataSource` with no eager connect. Its idle connections close after 1 s, so a child or a worker thread exits. The `no-tedious` block for its file can go from zukhruf's root config.
- `refusedConnect` in `sqlserver-store.test.ts` takes the error of a session's first query to a closed port, since the session logs in there and not at `connect`.

## Confirmation

- The probe of 2026-12-15 on SQL Server 2025 CU11 of `@zukhruf/testing`, with mssql 12.8.4 and tarn 3.1.2. Pool `{ min: 0, idleTimeoutMillis: 1000 }`: 1, 2 and 3 connections after `open()`, the first query and a query 3 s later, and a child that never disposed exited after about 2.4 s. Pool `{ min: 1, idleTimeoutMillis: 1000 }`: 1, 2 and 2, and the child still ran after 20 s.
- The SQL Server store tests of `src/lock-stores/sqlserver/` and the SqlServerStore rows of the group test files pass over the subject with no eager connect. These include "a holder whose first session comes later than two heartbeat intervals keeps its lease".
