# Code copied in this package

The Rule of Three counts places, not packages. Code that a second place needs is copied, and it is extracted only when a third place needs it. While copies exist, a fix in one copy goes into each copy, and the commit names each file.

## The states of a lent Postgres connection

**The lent, ended and busy states of a connection that `reserve()` lends: a call after `release()` or `destroy()` rejects with the reason of the abort that they make, `ended` aborts only for an end that the borrower did not ask for, and a `release()` with a statement running or a transaction open destroys ([ADR 0019](./adr/0019-a-data-source-lends-one-connection-with-reserve-which-the-borrower-releases-or-destroys.md)).**

- Places: `src/pg/node-postgres-queryable.ts` (`NodePostgresConnection`) and `src/postgres-js/postgres-js-queryable.ts` (`PostgresJsConnection`).
- Extraction: backlog #9302, at a third place.
- Same: the controllers `#ended` and `#returned`, the signal `#lent` that joins them, the check of `#lent` before a call, the race of each call with `#lent`, and the order of `release()`: nothing after a release or destroy, destroy when busy, then give back.
- Differs: how each learns of the end and how it ends a connection. pg emits `end` and `error` on its client, counts its running statements in `Borrowed`, and destroys through pg-pool and `pg_terminate_backend` from another client. postgres.js 4.3.0 has no event for one connection, so `ended` aborts at the first call that finds it closed; it counts its running calls itself and destroys by a cancel and `pg_terminate_backend(pg_backend_pid())`.
- Rule: mirror every fix of the states in both classes and name both files in the commit. Extract at a third Postgres connection.

## A statement that knows whether the work read its outcome

**The promise of a statement of a transaction, whose `then` marks it read, so that a failure that nobody read rolls the transaction back, rejects it, and is no unhandled rejection ([ADR 0021](./adr/0021-one-class-owns-the-end-of-a-postgres-transaction-and-commit-is-judged-by-its-command-tag.md)).**

- Places: `src/postgres/open-transaction.ts` (the source) and `src/mssql/sqlserver-transaction.ts` (the copy): the class `StatementCall`, the end of the work, and the refusal of a call after it, in the class `OpenTransaction` of each.
- Extraction: backlog #10631, at a third engine whose driver has transactions of this kind.
- Same: `reading` and `then`, the text of the refusal, the signal's reason before the refusal, and the late call after an abort that is no unhandled rejection.
- Only in the source: a call that has not settled when the work resolves counts as unread, and a call that is refused before COMMIT rejects the transaction ([ADR 0022](./adr/0022-a-postgres-transaction-whose-work-lost-a-part-of-itself-rejects.md); zukhruf #10575, open for SQL Server). A call beside a running inner transaction, or on one that ended, is refused, and a refused inner `transaction()` is a `StatementCall` too, so the class has a type parameter ([ADR 0024](./adr/0024-of-a-postgres-transaction-and-its-inner-ones-only-the-innermost-that-runs-takes-a-call.md); zukhruf #11485, open for SQL Server). An inner `transaction()` that is refused for its `isolationLevel` is such a refused call too, so one that nobody reads rejects the transaction, and the level is checked last, after the aborted signal, the ended transaction and the running inner one; the copy still throws the `TypeError` of the level before every other check, and an unread one lets the transaction commit ([ADR 0025](./adr/0025-every-call-that-a-postgres-transaction-refuses-ends-the-same-way-and-the-checks-have-one-order.md); zukhruf #11485).
- Differs: which failure ends the transaction. Postgres aborts a transaction at any failed statement and says so only in the command tag of COMMIT, so its class keeps the failures. SQL Server says so by mssql's `rollback` event while the statement runs, and only for some failures, so its class keeps the one that doomed the transaction. SQL Server's calls run one at a time and the commit waits for them, so its class waits for the outcome of each unread statement, where the Postgres class records the outcomes in the order sent.
- Rule: mirror every fix in both files and name both in the commit.

## The line of the calls on one SQL Server connection

**The line that runs the calls of one tedious connection one at a time, in call order, and holds until mssql ends the request, also after an abort rejected the caller; and the reader state that makes a call while a stream is open a `TypeError`.**

- Places: `src/mssql/sqlserver-transaction.ts` (`OpenTransaction`) and `src/mssql/sqlserver-connection.ts` (`MssqlConnection`).
- Extraction: backlog #9302, at a third place.
- Same: `#line` (`Lock`), `query` in `#line.run`, `stream` that holds the line until `statement.ended`, and the `STREAMING` reader with its `TypeError`.
- Differs: the transaction dooms itself after XACT_ABORT rolled it back; the connection has no doom, its transaction holds the line and makes a call meanwhile a `TypeError`, and its `batch` runs in the line too.
- Rule: mirror every fix of the line in both classes and name both files in the commit. Extract at a third place that runs calls one at a time on one SQL Server connection.
