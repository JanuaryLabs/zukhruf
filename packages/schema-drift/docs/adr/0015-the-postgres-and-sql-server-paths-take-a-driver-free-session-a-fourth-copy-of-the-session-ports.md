# The Postgres and SQL Server paths take a driver-free session, a fourth copy of the session ports

Amended on 2026-12-16: agent-backlog's CLI took a noun–verb grammar, so `show <id>` is now `items inspect <id>`. The citation `agent-backlog show 6882` below is kept as written; the item prints with `agent-backlog items inspect 6882`.

Superseded on 2026-12-10 (#6882): the copy goes. The Postgres and SQL Server paths take `PostgresQueryable` and `SqlServerQueryable` of `@zukhruf/sql`; `drift` and `check` take `Pick<…, 'query'>` of them. A failed read of the ledger is caught by the error classes of the port: `PostgresTableDoesNotExistError` and `PostgresColumnNotFoundError` on Postgres, `SqlServerTableDoesNotExistError` and `SqlServerColumnNotFoundError` on SQL Server. The Postgres path still imports no driver. The SQL Server path loads mssql through those classes, about 80 ms once (measured 76-99 ms), and a process that reaches a server has loaded mssql already; a host's own adapter throws them with `mapDriverError` of `@zukhruf/sql/sqlserver`. The arrays of the Postgres path go as Postgres arrays (`text[]`), which the port takes.

Amended on 2026-12-10 (#7841): the exported `SignalOption` type, the last copy that `docs/copied-session-ports.md` listed, goes. `drift`, `check` and `apply` write `{ readonly signal?: AbortSignal }` inline, as Node's APIs and the ports of `@zukhruf/sql` do, and the ledger file is deleted. The text below keeps the decision as it was taken.

> **Design accepted 2026-12-01.** Built on Postgres and SQL Server.

Status: Accepted 2026-12-01 (backlog #2625, #6882).

Amended on 2026-12-02 (#6874): `drift` and `check` take `Pick<PostgresSession, 'query'>` and `Pick<SqlServerSession, 'query'>`, as the context above says they need. Only `apply` takes the whole session. A store that only checks, such as `SqlServerEmbeddingCacheStore.open` of `@zukhruf/embedding-cache`, then asks its host for `query` alone.

Decision-makers: Ezz, with the session ab798a6e. Ezz chose to copy the session ports a fourth time, with a copy ledger and a backlog item for the extraction (2026-12-01).

`@zukhruf/retrieval`, `@zukhruf/embedding-cache` and `@zukhruf/checkpoint` each take a session that the host writes over its own driver, so they import no driver. `@zukhruf/checkpoint`'s `PostgresSession` and `SqlServerSession` have `query(sql, parameters, options?)` and `transaction(work)` ([checkpoint ADR 0011](../../../checkpoint/docs/adr/0011-the-package-has-a-memory-store-and-stores-for-sqlite-postgres-and-sql-server-and-a-host-can-write-its-own.md)). `apply` needs one connection for its lock and its DDL, so it needs `transaction`. `drift` and `check` need only `query`.

The Rule of Three says to extract at the third copy. The ports are now at their fourth place. The extraction moves the type of three packages, and changes the imports of their hosts.

## Decision

1. `@zukhruf/schema-drift/postgres` exports `PostgresSession`, and `@zukhruf/schema-drift/sqlserver` exports `SqlServerSession`, each a copy of the type of `@zukhruf/checkpoint`, with `query` and `transaction`.
2. `docs/copied-session-ports.md` of this package records the copies: source, copy, and what changed.
3. Backlog #6882 tracks the extraction of the ports into one zukhruf package. Until then, a change to one copy is made in each copy, and the commit names each file.
4. A host that already has a checkpoint session passes the same object: the types have the same shape.

## Considered Options

- **Import the type from `@zukhruf/checkpoint`.** The package would depend on a package of another concept for one type.
- **Extract the ports now.** It changes three released packages and their hosts in the same step as a new package. Ezz chose to copy and to track the extraction.
- **A port with `query` only, and a lock outside the transaction.** The lock and the DDL must share one connection and one transaction ([ADR 0014](./0014-apply-takes-a-lock-that-its-transaction-owns-and-reads-the-ledger-again-inside-it.md)).
- **Copy, record, and track.** This option was selected.

## Consequences

- The package imports no Postgres or SQL Server driver.
- `tools/copy-check` reads `docs/copied-session-ports.md`.
- The extraction (#6882) changes the import of these types in this package too.

## Confirmation

- `packages/checkpoint/src/postgres/postgres-checkpoint-store.ts:23-30` and `packages/checkpoint/src/sqlserver/sqlserver-checkpoint-store.ts:23-32`: the source types.
- `packages/retrieval/src/postgres/postgres-session.ts`, `packages/retrieval/src/sqlserver/sqlserver-session.ts`: the ports with `query` only.
- `agent-backlog show 6882`.
