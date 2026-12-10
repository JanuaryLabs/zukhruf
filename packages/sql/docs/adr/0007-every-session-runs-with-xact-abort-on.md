# Every session runs with XACT_ABORT ON

Superseded in part on 2026-12-10 by [ADR 0013](./0013-the-sql-server-client-is-built-on-mssql-and-the-package-owns-only-what-mssql-lacks.md): mssql's `options.abortTransactionOnError: true` sets it at login. There is no reset.

Status: Accepted 2026-12-10 (backlog #6882).

Decision-makers: Ezz, on 2026-12-10. He ruled on four forks: one port `SqlServerQueryable`, a class per error kind, `XACT_ABORT ON` in every session, and the name `SqlServerDataSource`. The other decisions follow the survey of the leaders (`~/.claude/scratch/research/sqlserver-2026-12-10/`), and were shown to him in chat before he ruled.

When `XACT_ABORT` is `OFF`, a run-time error inside a transaction rolls back only the failed statement in many cases. The transaction stays open, and a commit keeps the statements that ran. When it is `ON`, a run-time error rolls back the whole transaction. 4 of the 6 adapters in Ezz's repos already depend on `ON`: they check `@@TRANCOUNT` before a rollback, because the server rolled back already (`schema-drift/.../sqlserver-declaration.test.ts:22-25`, deepagents `sqlserver.store.ts:184-200`, mutex `installSession`, elt `destinations/sqlserver/src/sql-server-connection.ts:43`). The 2 that do not are the bug (report `sqlserver-knowledge-copies.md`, table 1).

## Decision

- Every connection logs in with tedious `abortTransactionOnError: true`, which sets `XACT_ABORT ON` for the session.
- A reset keeps login settings, so a borrowed connection always has it ([ADR 0004](./0004-a-connection-goes-back-to-the-data-source-reset-and-no-query-validates-a-borrow.md)).
- It is not an option.

## Considered Options

- **`ON` at login.** Chosen. tedious offers it (`abortTransactionOnError`, default `false`, `tedious/lib/connection.js:469`). The stores' transactions then fail as one unit.
- **The server default (`OFF`), as every leader does.** Go, SqlClient, Kysely, Knex and Prisma do not set it (grep `XACT_ABORT` over kysely/dist, the Prisma mssql dist and the Knex mssql dialect: 0 hits). node-mssql detects it and raises `EABORT`, and never sets it (`mssql/lib/base/transaction.js:220`). A store would then have to send `SET XACT_ABORT ON` itself in each transaction.
- **An option, off by default, as tedious.** A store cannot know how the host set it.

## Consequences

- Change 7 that callers see: every session runs `XACT_ABORT ON`. A host that relied on a statement-level rollback inside a transaction sees the whole transaction roll back.
- `transaction` rolls back only while `@@TRANCOUNT > 0` ([ADR 0006](./0006-a-transaction-is-a-callback-that-commits-or-rolls-back-and-a-nested-transaction-is-a-savepoint.md)).
- With `ON`, an error inside a savepoint dooms the whole transaction, so a savepoint rollback cannot keep the outer transaction alive after a run-time error. Only an error that `work` throws itself, with no server error, leaves the outer transaction open.
  Microsoft documents it: with `XACT_ABORT ON`, a run-time error terminates and rolls back the entire transaction ([SET XACT_ABORT](https://learn.microsoft.com/en-us/sql/t-sql/statements/set-xact-abort-transact-sql)). The tests of the client prove it on SQL Server 2025 CU11.

## Confirmation

- tedious 20.4.1 `node_modules/tedious/lib/connection.js:469` (`abortTransactionOnError`).
- The adapters with and without the rule: report `sqlserver-knowledge-copies.md`, table 1, row "the fix XACT_ABORT already rolled back".
- The leaders: report `sqlserver-client-name-and-leaders.md`, table 3f.
- The test to write: after a reset, `SELECT @@OPTIONS & 16384` gives 16384 on a borrowed connection.
