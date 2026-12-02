# Code copied in this package

The Rule of Three counts places, not packages. Code that a second place needs is copied, and it is extracted only when a third place needs it. While copies exist, a fix in one copy goes into each copy, and the commit names each file.

## Test helpers in two places

**`model`, the mock embedding model that gives the vector the test names for each text.**

- Places: `src/sqlite.test.ts` and `src/sqlserver.test.ts`.
- Same: the code. A text that the test names no vector for throws.

**`session`, the session that a host writes over mssql: queries on the pool, and a transaction of `mssql.Transaction`.**

- Places: `packages/embedding-cache/src/sqlserver.test.ts` and `packages/checkpoint/src/sqlserver/sqlserver-checkpoint-store.contract.test.ts`.
- Same: the body. The copy here is a function declaration, not an arrow function. Test helpers stay copied.

## The session port

**`SqlServerSession`, the port through which the SQL Server store and the check of its table send their SQL.**

- Places: `packages/embedding-cache/src/sqlserver.ts` and `packages/retrieval/src/sqlserver/sqlserver-session.ts`.
- Same: `query(sql, parameters, options?)` only, with the options type written inline. The check of the declaration takes `Pick<SqlServerSession, 'query'>` of `@zukhruf/schema-drift`. The host applies the declaration through its own session of schema-drift, which has `transaction` too ([ADR 0006](./adr/0006-a-store-checks-its-table-when-it-opens-and-the-host-applies-the-declaration-that-the-store-exports.md)).
- #6882 moves the ports into one package. The ledger of `@zukhruf/schema-drift` lists the other places ([copied-session-ports.md](../../schema-drift/docs/copied-session-ports.md)).
