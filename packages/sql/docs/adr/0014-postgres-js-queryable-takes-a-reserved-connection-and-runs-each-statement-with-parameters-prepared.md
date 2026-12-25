# PostgresJsQueryable takes a reserved connection, and runs each statement with parameters prepared

Superseded in part on 2026-12-18 (#9192) by [ADR 0019](./0019-a-data-source-lends-one-connection-with-reserve-which-the-borrower-releases-or-destroys.md) for the constructor: `PostgresJsQueryable` takes the pool `Sql` only and lends a connection with `reserve`, and a connection that the host reserved goes to `PostgresJsReservedQueryable`, which runs the path below over a `ReservedSql` and lends none. The option "a second class over `ReservedSql`", rejected below, is taken: the two classes now differ in what they can do. The BEGIN and COMMIT of a transaction over a reserved connection, the prepared statements and the rest stand, and the connection that `reserve` gives runs the same path.

Amended on 2026-12-25 (#10511, #10512) by [ADR 0021](./0021-one-class-owns-the-end-of-a-postgres-transaction-and-commit-is-judged-by-its-command-tag.md), in two points. The rule below, the first failure in the order sent in place of a later 25P02 and else `PostgresError` 25P02, now holds for each Postgres transaction, on pg and over the pool of postgres.js too. And the command tag of COMMIT decides before the failures do: a transaction that Postgres committed resolves, also after a failure that its work undid with `ROLLBACK TO SAVEPOINT`. Before, it rejected with that failure although its rows were stored.

Status: Accepted 2026-12-11 (elt #7827).

Decision-makers: Ezz, on 2026-12-11. He ruled "gaps first" on elt #7827: the package fills the two gaps that kept elt's Postgres destination on its own adapters. The shape below follows the leaders' source.

[ADR 0012](./0012-the-postgres-subpath-gives-the-postgres-port-its-error-classes-and-adapters-for-postgres-js-and-pg.md) counts elt's `checkpointSession(sql, transaction)`, "a reserved postgres.js connection", among the 5 places that the adapters replace. `PostgresJsQueryable` shipped for the pool `Sql` only, so elt could not move onto it (report of elt #7827):

1. **A pinned connection, or session affinity: work that must run on one given connection.** elt's load reserves one connection (`sql.reserve()`). Its TEMP stages, its session locks and its commit numbering live in that session. The checkpoint store's merge must run on it. The constructor took `postgres.Sql`, and postgres.js's `ReservedSql` is not one: it has no `begin` and no `reserve` (`postgres/types/index.d.ts:968`; `postgres/src/index.js:187-196` builds it with `Sql(handler)`, which sets no `begin`). `sql.begin` leases another connection from the pool (`index.js:243-256`), which does not see the TEMP stages.
2. **The round trips of a transaction.** elt's `PostgresLoad.transaction` (`elt packages/destinations/postgresql/src/postgres-load.ts:87-106`) sends BEGIN without waiting, so it goes out with the first statements of the work, and the COMMIT goes out with the statements that the work left unawaited. postgres.js's `sql.begin` waits for its BEGIN (`index.js:256`): the same work takes 3 flights there and 2 in elt. A flight is what the client sends between two moments when the server has answered all it got; each flight after the first waits for the server.
3. **Prepared statements.** The adapter sent `sql.unsafe(text, parameters)`, and `unsafe` sets `prepare: false` (`index.js:130`). elt sends its checkpoint texts prepared (`fixedText`, `{ prepare: true }`).

## Decision

- `PostgresJsQueryable`'s constructor takes `postgres.Sql | postgres.ReservedSql`. The type picks the path: the pool `Sql` has `reserve`, a `ReservedSql` has not (`'reserve' in sql` narrows the union). No flag or option says which.
- Over a `ReservedSql`, every `query` and every `transaction` runs on that connection. The host reserves it, releases it and ends the pool; the adapter never does.
- A transaction over a `ReservedSql` sends its own BEGIN and COMMIT on the connection:
  - BEGIN, with the isolation level if one was asked, goes out with the first statement of the work, in one write. Npgsql does the same: `NpgsqlTransaction.Init` prepends BEGIN to the next command and sets the status `Pending` (`src/Npgsql/NpgsqlTransaction.cs:98-109`, `:139`, npgsql `dee1c6f3`). Work that sends nothing sends BEGIN with the COMMIT, as Npgsql's commit of a pending transaction does.
  - COMMIT goes out when the work resolves, right after the statements that it left unawaited. postgres.js writes what it got in one tick together (`connection.js:113-119`, `schedule` on `nextTick`), and the server answers in order, so they share a flight.
  - Postgres runs the statements in the order sent. Once one fails, each later one fails with 25P02 and COMMIT ends in ROLLBACK. So the transaction rejects with the first failure in that order, not with a later 25P02 that the work awaited. When the work throws its own error, that error stays. postgres.js does the same for `sql.begin` (`index.js:311`, `uncaught`).
  - A COMMIT that Postgres answers with ROLLBACK rejects with `PostgresError` of SQLSTATE 25P02, `in_failed_sql_transaction`, the state that the answer reports. A failed statement that the transaction did not send causes it: a call of the queryable itself, which runs on the same connection, inside the transaction. postgres.js raises `TRANSACTION_ROLLED_BACK` for the same answer (`index.js:330`), and elt's load raises too (`postgres-load.ts:99`).
  - When the work throws, ROLLBACK goes out once BEGIN went out, and the transaction rejects when the ROLLBACK ended. An abort rejects with the reason at that moment too, not at once: the host's next call on the connection must not run inside the aborted transaction. postgres.js cancels the running statement on the server (`.signal()`), so the wait is the cancel's.
  - A nested transaction joins the outer one, as on the pool ([ADR 0012](./0012-the-postgres-subpath-gives-the-postgres-port-its-error-classes-and-adapters-for-postgres-js-and-pg.md)).
- A transaction over the pool `Sql` stays in `sql.begin`.
- Each statement with parameters runs as a named prepared statement (`unsafe(text, parameters, { prepare: true })`), on both paths. A later run of the same text on the connection sends Bind and Execute, with no Parse.
  - A text built for each call does not fill the server without bound. postgres.js keeps at most 1000 prepared statements on a connection, and closes the oldest on the server with a Close message (`connection.js:14`, `register` at `:236-250`). The pool forgets its own record of a statement past 2000 (`pool.js:889`, `:999`). postgres.js's README says that each would stay prepared (`README.md:764`); its source closes them, and the source wins.
  - A statement with no parameters goes in the simple protocol, which prepares nothing (`pool.js:95`). A text with its literals inlined usually has none.
  - A host that sets `prepare: false` on its pool, as for PgBouncer in transaction mode without prepared statements, keeps every statement unnamed: postgres.js prepares only when both the pool and the query allow it (`pool.js:105`).
- `NodePostgresQueryable` keeps unnamed statements. pg sends Parse, Bind, Describe, Execute and Sync of an unnamed statement in one write, with each value as text that the server types (`pg/lib/query.js:213-250`), so no statement of pg waits for a Describe. And pg keeps a named statement on the server for the life of the client with no bound (`connection.parsedStatements`, `pg/lib/client.js:510`), so a text built for each call would fill the server's statement cache. A bound needs a cache of our own that sends `DEALLOCATE`, which pg does not have.

The report of elt #7827 said that an unnamed statement of postgres.js waits for a Describe on each run. A probe on postgres.js 4.3.0 shows it does not: the pool learns the parameter types of a text once (`README.md:1454`), and a later run sends Parse, Describe, Bind, Execute and Sync in one flight. The test `a statement that runs again on a warm connection waits for no Describe` passes on both adapters before and after this change. What `prepare: true` removes is the Parse, and the server's parse and plan of each run.

## Considered Options

- **The constructor takes the union.** Chosen. One port, one class, and the type routes. JDBC's `java.sql.Connection` and Npgsql's `NpgsqlConnection` are one session that runs each statement and each transaction; a reserved postgres.js connection is that object here.
- **A second class over `ReservedSql`.** It adds a public name for the same port and the same `query`.
- **A transaction over the pool that reserves a connection and runs the same code.** It saves the pool path one flight, but it moves the late lease after an abort (`Leasing.signal` and `withdraw`) into the adapter, which `sql.begin` owns now. No consumer asks for it.
- **The host's own BEGIN and COMMIT, given as a callback.** elt's `checkpointSession` took one. It leaks the host's transaction into the port; the port's `transaction` already says when the work commits.
- **A savepoint for a nested transaction.** The package joins, as on SQL Server and the pool path.

## Consequences

- elt's `postgresSession(sql)` and `checkpointSession(sql, transaction)` become `new PostgresJsQueryable(sql)` and `new PostgresJsQueryable(load.sql)`, with the load's reserved connection. elt's checkpoint store then commits in the adapter's transaction on that connection, with the flights of `PostgresLoad.transaction`.
- A host must not run two transactions at once on one reserved connection, nor a call of the queryable while its transaction runs unless it means to join it: they share the session, as two threads on one JDBC `Connection` do.
- A prepared statement keeps the parameter types it was prepared with. After a column changes type, postgres.js prepares again on its own, but not in a transaction or on a reserved connection, where the statement fails once and the next run prepares again (`README.md:1558`). A host that changes column types while it runs sets `prepare: false`.

## Confirmation

- The tests in `src/postgres/postgres-queryable.test.ts`, suite `PostgresJsQueryable over a reserved connection`: the TEMP table that the connection made is seen by its calls and its transactions, a nested one too; a transaction sends BEGIN with its first statement and COMMIT with the statements that its work left unawaited, 2 flights where `sql.begin` takes 3; the isolation level; a rollback with the work's error; the first failure in send order, not a later 25P02; a COMMIT answered with ROLLBACK rejects with `PostgresError` 25P02.
- `PostgresJsQueryable runs a statement again on a warm connection as the statement that it prepared, with no Parse`: red before the change (two Parses), green after.
- The flights are counted by a TCP proxy in the test file that reads the frontend protocol, copied from elt's `round-trips.test.ts`, with its copy ledger beside it.
