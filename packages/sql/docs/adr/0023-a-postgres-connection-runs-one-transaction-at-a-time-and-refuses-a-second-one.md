# A Postgres connection runs one transaction at a time, and refuses a second one

Superseded in part on 2026-12-27 (#11570) for "Statements at once on one transaction stay allowed" beside a running inner transaction, and for what a call on an inner transaction that ended gives. A statement beside a running inner transaction is now refused with the `TypeError` of a second inner transaction, and a call on an inner transaction that ended rejects with `PostgresTransactionAlreadyClosedError` ([ADR 0024](./0024-of-a-postgres-transaction-and-its-inner-ones-only-the-innermost-that-runs-takes-a-call.md)).

Status: Accepted 2026-12-27 (backlog #11395).

Decision-makers: Ezz, on 2026-12-27, for what a caller gets. Asked whether a second `transaction()` on one lent connection, while the first runs, is refused or waits for the first, he chose "Refuse at once (Recommended)", and the answer covers a second one on one transaction too. The class and the text of the error follow the SQL Server path of this package.

Postgres has one transaction for each connection, and no unit inside it that can run beside another. Two calls of the package went past that:

1. **Two `transaction()` calls at once on one lent connection.** They shared one server transaction, and the first end closed both. [ADR 0014](./0014-postgres-js-queryable-takes-a-reserved-connection-and-runs-each-statement-with-parameters-prepared.md) left it to the host not to do that. With three calls an outcome was false: A inserts and waits, B commits, which stores the row of A, and C begins. A then throws: it rejects with its own error although its row is stored, and its ROLLBACK undoes the row of C.
2. **Two inner `transaction()` calls at once on one transaction.** Each joins the outer one ([ADR 0013](./0013-the-sql-server-client-is-built-on-mssql-and-the-package-owns-only-what-mssql-lacks.md)), so their statements mix. No lock separates them, because a transaction never waits for its own lock: `SELECT … FOR UPDATE` in both gives both the same row. A probe on Postgres through the stores of deepagents showed it: two updates that each add 1 to a counter ended at 1, and two readers of a mailbox with one mail both got it.

## Decision

A `transaction()` that would run beside another one rejects at once with a `TypeError`, runs no work and sends nothing. The one that runs goes on.

- **On a lent connection:** the connection of `NodePostgresQueryable.reserve()`, that of `PostgresJsQueryable.reserve()`, and one that the host reserved, under `PostgresJsReservedQueryable`. The connection is taken until the call that took it settles, which is once the connection is out of the transaction ([ADR 0022](./0022-a-postgres-transaction-whose-work-lost-a-part-of-itself-rejects.md)). The package keeps this for the connection that the driver lent and not for the queryable, so two `PostgresJsReservedQueryable` over one `ReservedSql` refuse each other too.
- **In one transaction, on each of the five paths:** while an inner transaction runs, only its own work can open another, on the transaction that it gets. An inner transaction runs until its call settles. One after another, and one inside another, run as before.
- **On the two pools** there is nothing to refuse: each `transaction()` takes a connection of its own.
- **A signal that already aborted** gives its reason in place of the `TypeError`, as it does for a call after the end of a transaction. Such a call does not take the connection and sends nothing, so the next call runs.
- **The texts** say what to do. On a connection it is the text of the SQL Server path, "A transaction of the connection runs: run the call on the transaction that its work gets." (`src/mssql/sqlserver-connection.ts`). In a transaction: "An inner transaction of the transaction runs: wait for its end, or run the call on the transaction that its work gets."
- **Statements at once on one transaction stay allowed.** Each one is a unit of its own, and Postgres runs them in the order sent.

The error is a `TypeError` and no new class: it is a mistake in the code of the host, which no caller handles at run time, and the package already gives a `TypeError` for the same mistake on SQL Server and for an inner `isolationLevel`.

## Considered Options

- **Refuse at once.** Chosen. Npgsql does so (`NpgsqlConnection.BeginTransaction`: "A transaction is already in progress; nested/concurrent transactions aren't supported."), and SqlClient too (`ADP_ParallelTransactionsNotSupported`: "{0} does not support parallel transactions."). Kysely refuses each `transaction()` on a transaction.
- **A queue: the second call waits for the first.** Knex does it for two transactions in one outer transaction (`lib/execution/transaction.js`, `_previousSibling`). It hides the mistake. And a work that awaits a call on the outer transaction or on the connection waits for a call that waits for that work: it never ends.
- **A savepoint for each inner transaction.** It undoes a part of a transaction, but does not separate two parts that run at once: the locks still belong to one transaction, and `ROLLBACK TO SAVEPOINT` of one undoes the later statements of the other.
- **A flag in each queryable.** Two queryables over one `ReservedSql` would each see their own flag, and share the server transaction again.
- **`AsyncLocalStorage`, to tell a call of the inner work on the outer transaction from a call beside it.** The first is refused too, as the SQL Server connection does. The text names the transaction to use, so the package needs no hidden state.

## Consequences

- What a caller sees change:

  | The call                                                                                                                        | Before                                                                                                                                       | Now                                                        |
  | ------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
  | A second `transaction()` on a lent connection while one runs                                                                    | It ran in the transaction of the first, and the first end closed both                                                                        | `TypeError`, and nothing is sent                           |
  | The first one, after that                                                                                                       | `PostgresTransactionAlreadyClosedError`, also when its row was stored, or with a third call an error of its work although its row was stored | Its own outcome                                            |
  | A second inner `transaction()` of a transaction while one runs                                                                  | Both ran, and their statements mixed                                                                                                         | `TypeError`, and nothing is sent                           |
  | A `transaction()` on the outer transaction from the work of an inner one, or on the connection from the work of its transaction | It ran                                                                                                                                       | `TypeError`: call it on the transaction that the work gets |
  | One after another, one inside another, and statements at once                                                                   | They ran                                                                                                                                     | They run                                                   |

- `Promise.all` of two inner transactions now rejects the outer one, which rolls back, when its work does not catch the `TypeError`.
- The rest of ADR 0022 on three overlapping calls on one lent connection is closed.
- A call of `query` on the lent connection itself still runs inside its transaction, which SQL Server refuses. A `COMMIT` or `ROLLBACK` sent that way still ends it (ADR 0022).
- SQL Server does not change: two inner transactions at once on one `MssqlTransaction` still mix their statements.

## Confirmation

- `src/postgres/open-transaction.test.ts`: a second inner transaction in five places, among them on an inner transaction that ended, and beside one that an ended inner transaction did not wait for; and the five shapes that run. `src/postgres/postgres-queryable.test.ts`, against Postgres: the counter on the five paths; the second and the third call on the three lent connections, while the first one commits, rolls back or aborts; two queryables over one reserved connection; and two transactions at once on each pool.
- On the code before, 21 of the new tests fail. Three mutants ran, and the tests catch each: no check of the connection, no check of the inner transaction, and an inner transaction that never counts as ended.
- The matrix of ADR 0022 (a probe, not a test), its parts with overlapping calls, 3 times each, before and now: of the 12 cells with three calls, 9 gave the reason or an error of the work for a row that was stored, and none does now. In the 24 cells with two calls the first one got `PostgresTransactionAlreadyClosedError` each time; now it gets its own outcome.
- Leaders, read on 2026-12-27: Npgsql `src/Npgsql/NpgsqlConnection.cs`, SqlClient `Resources/Strings.resx`, Knex `lib/execution/transaction.js`, and Kysely `dist/kysely.js` ("calling the transaction method for a Transaction is not supported").
