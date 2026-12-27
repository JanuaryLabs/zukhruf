# Of a Postgres transaction and its inner ones, only the innermost that runs takes a call

Superseded in part on 2026-12-27 (#11570) for the exception of an inner `transaction()` that is refused for its `isolationLevel`, and for the place of that check, which came before the check of the caller. That refusal now ends as each other refused call does: when nobody reads it, the outer transaction rolls back and rejects with it. Its check now comes last, after the aborted signal, the ended transaction and the running inner one ([ADR 0025](./0025-every-call-that-a-postgres-transaction-refuses-ends-the-same-way-and-the-checks-have-one-order.md)).

Status: Accepted 2026-12-27 (backlog #11570).

Decision-makers: Ezz, on 2026-12-27, for who refuses a statement beside an inner transaction. Asked "A plain statement on a transaction while an inner transaction of it runs: who refuses it?", he chose "@zukhruf/sql refuses". What a caller gets for a statement beside an inner transaction, and for one on an inner transaction that ended, was in the question. The main session of the item decided the rest from the records of this package: a `transaction()` on an inner transaction that ended, and how a refused `transaction()` ends when nobody reads it.

An inner `transaction()` joins the outer one ([ADR 0013](./0013-the-sql-server-client-is-built-on-mssql-and-the-package-owns-only-what-mssql-lacks.md)), so its statements and those of the outer one run in one transaction of Postgres. [ADR 0023](./0023-a-postgres-connection-runs-one-transaction-at-a-time-and-refuses-a-second-one.md) refused a second inner transaction beside a running one, and left two calls open. A probe on Postgres showed both on each of the five paths:

1. **A statement on a transaction while an inner transaction of it runs.** It ran between two statements of the inner one. Two updates that each add 1 to a counter ended at 1: the inner one read 0, the statement stored 1, and the inner one stored 1. ADR 0023 allowed it, because "each one is a unit of its own". That holds for statements beside each other, and not beside an inner transaction, which reads and then writes.
2. **A statement on an inner transaction that ended, while the outer one is open.** It ran in the outer transaction, and its rows were committed with it, also after an inner work that threw.

## Decision

Of a transaction and its inner ones, only the innermost that runs takes a call. Each other `query` or `transaction()` is refused: it rejects at once, runs no work and sends nothing, and the transaction that runs goes on.

- **A call beside a running inner transaction** rejects with a `TypeError`: "An inner transaction of the transaction runs: wait for its end, or run the call on the transaction that its work gets." This is the error that ADR 0023 gives a second inner transaction. At any depth, the work of the innermost one makes its calls on the transaction that it gets.
- **A call on an inner transaction that ended** rejects with `PostgresTransactionAlreadyClosedError`, as on a finished transaction. This covers a `transaction()` too: an inner work opened there would send the same statements. It comes before the `TypeError`: an ended inner transaction beside another running one has no end to wait for.
- **A signal that already aborted** gives its reason first. So a statement on an inner transaction whose own signal aborted rejects with that reason, as on a finished transaction.
- **A refused call counts as a statement that failed,** for a `query` and for a `transaction()` alike ([ADR 0022](./0022-a-postgres-transaction-whose-work-lost-a-part-of-itself-rejects.md)). When the work reads the refusal and goes on, the transaction commits. When nobody reads it, the transaction rolls back and rejects with it, and there is no unhandled rejection. Postgres never saw the call, so a refusal is never the cause of a COMMIT that Postgres answers with ROLLBACK.
- **A `transaction()` after the work of the outermost one settled** ends as a late `query` does ([ADR 0021](./0021-one-class-owns-the-end-of-a-postgres-transaction-and-commit-is-judged-by-its-command-tag.md)). Before COMMIT went out, and after an abort, the transaction rejects, and a late call that nobody reads is no unhandled rejection. After the end it is one, since nothing else reports it.
- **Statements at once, with no inner transaction running,** run in the order sent, as before. So does a statement that was sent before an inner transaction began.

## Considered Options

- **The package refuses.** Chosen. Every host gets it, and the package already knows which inner transaction runs.
- **The host keeps a workaround of its own.** deepagents had built one: an empty inner transaction before each plain statement, which the check of ADR 0023 refuses beside a running one. Each other host would have to find the lost update first and then build the same.
- **The statement stays allowed, as ADR 0023 said.** Then an update can be lost with no error.
- **Every inner `transaction()` that nobody reads fails the outer one, also when its own work threw.** Not built. ADR 0021 says that such a call is an unhandled rejection, and that the rest commits when Postgres did not see the failure; SQL Server does the same. A trial that tracked each inner transaction as a statement changed that, and lost an error: an inner work that failed after a timer, once the outer one had committed, was reported by nobody, where ADR 0022 leaves it an unhandled rejection. A statement has its outcome before COMMIT has one, and an inner work does not.

What the leaders do, read or run on 2026-12-27:

- **A statement beside an inner transaction.** Only Prisma 8.0.1 refuses it (`RUNTIME.TRANSACTION_SUSPENDED`, `runtime-transaction.ts`), and so with the check that refuses a second savepoint. pgx, Knex, Slonik, Drizzle, the savepoints of Kysely, and postgres.js run it. So this rule does not rest on a majority. It rests on the reason of ADR 0023: no lock separates two units of one transaction.
- **A statement on an ended inner transaction.** Prisma 8.0.1 (`RUNTIME.TRANSACTION_CLOSED`), pgx (`ErrTxClosed`), Knex ("Transaction query already complete") and Slonik ("Cannot run a query, because its transaction has ended.") refuse it. postgres.js 4.4.0 refuses it only after an inner work that threw. Drizzle and the savepoints of Kysely run it.

## Consequences

- What a caller sees change:

  | The call                                                                                       | Before                                                                  | Now                                                                                    |
  | ---------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
  | A `query` on a transaction while an inner one of it runs                                       | It ran between the statements of the inner one                          | `TypeError`, and nothing is sent                                                       |
  | A `query` on the outer transaction from the work of an inner one                               | It ran                                                                  | `TypeError`: call it on the transaction that the work gets                             |
  | A `query` on an inner transaction that ended, while the outer one is open                      | It ran in the outer one, and its rows were committed                    | `PostgresTransactionAlreadyClosedError`                                                |
  | A `transaction()` on an inner transaction that ended, while the outer one is open              | It ran, or `TypeError` beside another one that ran                      | `PostgresTransactionAlreadyClosedError`                                                |
  | A second inner `transaction()` beside a running one, which nobody reads                        | The outer one committed, and the `TypeError` was an unhandled rejection | The outer one rolls back and rejects with the `TypeError`, with no unhandled rejection |
  | A `transaction()` after the work settled, which nobody reads: before COMMIT, or after an abort | The outer one rejected, and there was an unhandled rejection too        | The outer one rejects, with no unhandled rejection                                     |
  | Several `query` at once with no inner transaction running, or before an inner one begins       | They ran                                                                | They run                                                                               |

- The order in a `Promise.all` counts. `[tx.query(…), tx.transaction(…)]` runs, and `[tx.transaction(…), tx.query(…)]` rejects, and with it the outer transaction when its work does not catch it.
- An inner work that uses the outer transaction from its closure is refused, also when it makes one call after another, where the result was right. The text names the transaction to use.
- A read beside an inner transaction that would do no harm is refused too: the package does not read the SQL, so it cannot tell a read from a write.
- A caller who comes from pgx, Knex or Drizzle expects a statement beside an inner transaction to run.
- An inner `transaction()` that runs, or that gives an `isolationLevel`, keeps its own promise. When it fails and nobody reads it, that is an unhandled rejection, and the rest commits unless Postgres saw the failure.
- SQL Server does not change (#11485). There a statement beside an inner transaction still runs, so a `Promise.all` of an inner transaction and a statement, in this order, does not behave the same on both engines, which ADR 0013 wanted for a `Promise.all` in a transaction.
- A `query` on the lent connection itself while its transaction runs is not covered: it still runs, as ADR 0023 says.

## Confirmation

- `src/postgres/open-transaction.test.ts`: a statement and a second inner transaction in four places beside a running one; both on an inner one that resolved, one that rejected, and one beside another that runs; a statement on one whose own signal aborted; statements at once on a transaction and on an inner one; and an aborted signal. For each of the two calls, beside a running inner one and on an ended one: a refusal that nobody reads rejects the transaction with no unhandled rejection, a refusal that the work caught lets it commit, and it is not the cause of a later ROLLBACK. Also an inner transaction that a helper opens after the work resolved, after an abort, and after the end.
- `src/postgres/postgres-queryable.test.ts`, against Postgres on the five paths: a counter equals the number of accepted updates, and the refused statement changes no other row; a late statement stores no row; and a late inner transaction that nobody reads rolls the outer one back.
- On the code before, 34 of these tests fail. Those of the counter fail there with 1 for 2 accepted updates.
- 20 mutants of the shipped lines ran, and the tests catch each. Among them: no check of the calling transaction, an inner transaction that never counts as ended, a refused statement that is sent all the same, a refusal that is recorded as the cause of a rollback, and a refused `transaction()` whose promise is a plain one.
