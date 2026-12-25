# One class owns the end of a Postgres transaction, and COMMIT is judged by its command tag

Status: Accepted 2026-12-25 (backlog #10511, #10512).

Decision-makers: the main session of #10511 and #10512, on 2026-12-25, from the probes and the leaders in the triage of both items. Ezz has not ruled on it. The error of a rolled back COMMIT follows [ADR 0014](./0014-postgres-js-queryable-takes-a-reserved-connection-and-runs-each-statement-with-parameters-prepared.md).

Two defects lost a write in silence. Probes ran the real `pg` 8.23.1 and `postgres` 4.3.0 against PGlite over TCP:

1. **A transaction resolved although Postgres rolled it back (#10511).** After a statement fails, Postgres refuses each later one with 25P02 and ends the COMMIT in a ROLLBACK, "including the command tag output" ([COMMIT](https://www.postgresql.org/docs/current/sql-commit.html)). It sends no error. pg gives the tag in `result.command`, and `NodePostgresQueryable` dropped it. So a work that caught the failure and returned got its value back, and the table was empty.
2. **A transaction still sent after its end (#10512).** The object that the work got kept its connection. On pg, and on a reserved postgres.js connection, a late statement ran on a client that was back in the pool: it committed by itself, or ran inside the transaction of another caller. The usual cause is a `Promise.all` in the work: one call fails, ROLLBACK runs, and a sibling goes on. On a reserved postgres.js connection, after a work that sent nothing, the late statement also opened a transaction that nobody ended.

A third case was the opposite. On a reserved postgres.js connection, a failure that the work undid with `ROLLBACK TO SAVEPOINT` was committed, and the transaction rejected all the same, because the failure was read before the tag.

Each path had its own copy of the work's view of a transaction, three in all, and each copy differed at the end of the transaction.

## Decision

- `OpenTransaction` (`src/postgres/open-transaction.ts`) owns the end of a transaction for each Postgres path, as the class of the same name does for SQL Server. It holds one view for the work, in place of the three copies. An adapter gives it one function that sends a statement and settles with the server's outcome. The adapter keeps BEGIN, COMMIT and ROLLBACK, since each driver sends them its own way.
- **The transaction is over when its work settles, or its signal aborts,** before COMMIT or ROLLBACK goes out. A statement after that rejects with `PostgresTransactionAlreadyClosedError` and sends nothing. An inner `transaction()` rejects with it before its work runs. A signal that already aborted still rejects with its reason first.
- **The command tag of COMMIT decides.** `COMMIT` is success. Any other tag rejects with the cause of the rollback, or, when no statement of the transaction failed, with `PostgresError` 25P02.
- **The cause is the first failure that Postgres sent and that is not a 25P02,** in the order sent. A driver can fail a statement that the server never saw, so such a failure is the cause only when Postgres sent none: postgres.js makes the server refuse a statement that it cannot build, and rejects the call with its own error.
- **A success clears the causes before it.** Postgres refuses each statement of an aborted transaction until a `ROLLBACK TO SAVEPOINT`, so the failures before a success were undone, or never aborted the transaction. pgjdbc clears its `transactionFailCause` for the same reason. The exception is an empty statement, which Postgres answers in an aborted transaction too: after one the cause is unknown, and the transaction rejects with 25P02.
- **An error that the work throws reaches the caller unchanged,** with one exception: a `PostgresError` 25P02 names no cause, so the transaction rejects with the cause in its place (ADR 0014).
- **No write is lost in silence.** When the work resolves, and a statement failed whose promise nobody read, the transaction rolls back and rejects with that failure. This is the rule of postgres.js's `sql.begin` (`uncaught`, `postgres/src/index.js:301-302`). It also holds for a failure that aborts nothing on the server, after which COMMIT would succeed: a value that pg cannot serialize, or a statement whose own signal aborted before it was sent. The promise of a statement marks itself read when something calls its `then`, as `await`, `catch` and `Promise.all` do. Only a statement that nobody read counts. A helper or an inner `transaction` that awaits the statement and is itself not awaited rejects as an unhandled rejection, and when Postgres did not see the failure the rest commits, except on a `PostgresJsQueryable` over the pool: `sql.begin` counts a failed statement that was read too (`q.watch`, `postgres/src/index.js:282`). It never gets a statement whose signal had aborted before the call, so after that failure the rest commits there too. A failure that the work read is the work's to handle, so a caught one does not fail a transaction that Postgres commits, with the same exception for that pool. When the work throws, its own error goes out and an unread failure is not reported beside it: nothing is stored.
- **What is judged, and when.** pg runs its statements one by one, so the adapter waits for all of them and then decides: COMMIT would wait for them anyway. On postgres.js COMMIT goes out with the last statements, so only a failure known when the work resolves decides, and an aborted signal of a statement still running counts as one. A later failure on the server shows in the command tag. One case is left: a statement still in the queue of the connection, which its own signal withdraws after the decision. The other rows are stored, so the transaction resolves, and the failure is an unhandled rejection when nobody reads it.
- **A late statement that nobody reads is an unhandled rejection,** since nothing else reports it. After an abort of the transaction it is not, since the transaction rejected with the same abort. An inner `transaction()` that nobody reads is an unhandled rejection too: its promise is a plain one.
- `PostgresTransactionAlreadyClosedError` extends `Error`, not `PostgresError`: the server sent nothing, so it has no SQLSTATE. Its name is the twin of `SqlServerTransactionAlreadyClosedError`, from Prisma's kind `TransactionAlreadyClosed`. Its text is that of Go's `sql.ErrTxDone`.
- A transaction over the pool of postgres.js stays in `sql.begin` (ADR 0014). The adapter reads postgres.js's `TRANSACTION_ROLLED_BACK` as a COMMIT answered with ROLLBACK. Its `UNSAFE_TRANSACTION` for a late statement no longer comes up, since `OpenTransaction` refuses the statement first.

## Considered Options

- **One class for all Postgres paths, with the tag read from COMMIT's own reply.** Chosen. It costs no round trip.
- **A check in each adapter.** Three copies of the view are how the paths came to differ.
- **The error of its own for a rolled back COMMIT,** as Kysely's `AbortedTransactionError` and pgx's `ErrTxCommitRollback`. The failed statement names the cause, postgres.js gives it too, and ADR 0014 had ruled so.
- **`client.getTransactionStatus()` of pg before COMMIT.** Only pg has it, and it lags behind the statements in its queue.
- **Any failure rejects the transaction, also one that the work caught,** as `sql.begin` does. A work that catches a failure has heard of it, and on pg and on a reserved connection the server can still commit.
- **An unread failure stays an unhandled rejection, and COMMIT goes out.** The write is lost, the others are stored, and by default Node ends the process.
- **Resolve, as pg, Drizzle, Knex, Prisma, Npgsql and pgjdbc do.** None of them documents it as wanted. pgjdbc raised an error in 42.2.11 and took it back in 42.2.12 as a breaking change; this package keeps no such compatibility.

## Consequences

- Change that callers see: a work that catches a failed statement and returns now rejects on pg, where it resolved with nothing stored. This includes a work that only reads: use a savepoint, or read outside the transaction. A late statement rejects, where it was stored. A failure that nobody read rolls the transaction back, where pg stored the other rows. A work that wants to go on after a failure sends its own savepoint, on pg or on a reserved connection.
- On postgres.js's pool, a savepoint that the work sends does not save the transaction: `sql.begin` rolls back once any statement failed (`postgres/src/index.js:301`).
- A work that sends its own `COMMIT` or `ROLLBACK` as text is not caught. The COMMIT after it is answered `COMMIT`, with a warning, so the transaction resolves. Npgsql and lib/pq catch it through the transaction status that the server sends with each reply.

## Confirmation

- `src/postgres/open-transaction.test.ts` runs the rules over a function in memory.
- `src/postgres/postgres-queryable.test.ts` runs them against Postgres. One table holds the five paths: each adapter over its pool and over a connection of `reserve()`, and postgres.js over a connection that the host reserved. Its cases are a caught failure, an unread failure on the server, in the driver and by a signal, a late statement after a commit and after a rollback, a sibling of a `Promise.all`, and a failure undone by `ROLLBACK TO SAVEPOINT` on the four paths that allow it. The suite of the reserved postgres.js connection adds a refused BEGIN and no transaction left open.
