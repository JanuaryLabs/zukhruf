# A store takes a queryable port of query and transaction, and a store that only reads picks query

Amended on 2026-12-18 (#9192) by [ADR 0019](./0019-a-data-source-lends-one-connection-with-reserve-which-the-borrower-releases-or-destroys.md): the port stays `query` and `transaction`, and a store that runs statements still takes it. A data source that can lend one connection implements more: `PostgresDataSource` (the port and `reserve`) and `SqlServerDataSource.reserve`. The connection it lends implements the port too, with `ended`, `release` and `destroy`, and `batch` on SQL Server, so the note below that there is no connection type no longer holds.

Superseded in part on 2026-12-10 by [ADR 0013](./0013-the-sql-server-client-is-built-on-mssql-and-the-package-owns-only-what-mssql-lacks.md): a data source and a transaction implement `SqlServerQueryable`. There is no connection type.

Status: Accepted 2026-12-10 (backlog #6882).

Decision-makers: Ezz, on 2026-12-10. He ruled on four forks: one port `SqlServerQueryable`, a class per error kind, `XACT_ABORT ON` in every session, and the name `SqlServerDataSource`. The other decisions follow the survey of the leaders (`~/.claude/scratch/research/sqlserver-2026-12-10/`), and were shown to him in chat before he ruled.

Four packages declare a type named `SqlServerSession`, and the name means two shapes:

- checkpoint and schema-drift: `query` and `transaction` (`packages/checkpoint/src/sqlserver/sqlserver-checkpoint-store.ts:25`, `packages/schema-drift/src/sqlserver/sqlserver-declaration.ts:27`).
- retrieval and embedding-cache: `query` only (`packages/retrieval/src/sqlserver/sqlserver-session.ts:11`, `packages/embedding-cache/src/sqlserver.ts:14`).

The Postgres side has the same split (`PostgresSession` in checkpoint, retrieval and schema-drift). mutex has a different type with the same name `PostgresSession`, a pg `PoolClient` shape (`packages/mutex/src/lock-stores/postgres/postgres-store.ts:17`). "Session" is zukhruf's own word: Go uses it only for the state of a `Conn` on the server ([database/sql](https://pkg.go.dev/database/sql)).

## Decision

- The port is `SqlServerQueryable`: `query` and `transaction`. A data source, a connection and a transaction each implement it.
- A store that only reads takes `Pick<SqlServerQueryable, 'query'>`. The amendment of [schema-drift ADR 0015](../../../schema-drift/docs/adr/0015-the-postgres-and-sql-server-paths-take-a-driver-free-session-a-fourth-copy-of-the-session-ports.md) already does this.
- `PostgresQueryable` has the same shape for Postgres ([ADR 0012](./0012-the-postgres-subpath-gives-the-postgres-port-its-error-classes-and-adapters-for-postgres-js-and-pg.md)).
- The name `Session` goes from every port.

## Considered Options

- **One port, with `Pick` for a reader.** Chosen. Prisma's `SqlQueryable` is the parent of both `SqlDriverAdapter` and `Transaction` (`@prisma/driver-adapter-utils` 7.10.1 `dist/index.d.ts:357`). sqlc generates one `DBTX` interface that `*sql.DB`, `*sql.Conn` and `*sql.Tx` all satisfy (grep.app `type DBTX interface {`). A reader's parameter is the narrowest type that does its job, and the host passes the same object.
- **Two ports: one for a reader, and one with `transaction`.** It names the reader role. No leader ships a separate reader type for this, and the second name only means `Pick` of the first.
- **Keep the name `SqlServerSession`.** It is zukhruf's own word, and today it means two shapes.
- **Drizzle's `PgSession`.** The closest TypeScript match, but Drizzle's session is an internal class of the ORM, not a port.

## Consequences

- Change 1 that callers see: `import type { SqlServerSession } from '@zukhruf/checkpoint/sqlserver'` becomes `import type { SqlServerQueryable } from '@zukhruf/sql/sqlserver'`, in all 4 stores.
- The 4 SQL Server and 3 Postgres port copies go, and their ledger rows go with them.
- mutex's own `PostgresSession` (a `PoolClient` shape with `release`) is a different port for a lease, and it stays ([mutex ADR 0035](../../../mutex/docs/adr/0035-a-sql-server-key-is-a-lease-that-ends-unless-its-holder-renews-it.md)).

## Confirmation

- Prisma `@prisma/driver-adapter-utils` 7.10.1 `dist/index.d.ts:357` (`SqlQueryable`), `:382` (`Transaction`).
- sqlc's `DBTX` (grep.app `type DBTX interface {`: sqlc-dev/sqlc examples, grafana's `dbtx`).
- The copies: report `sqlserver-knowledge-copies.md`, table 1, row "Session port type"; report `sqlserver-client-name-and-leaders.md`, section 4, "Port type copies".
