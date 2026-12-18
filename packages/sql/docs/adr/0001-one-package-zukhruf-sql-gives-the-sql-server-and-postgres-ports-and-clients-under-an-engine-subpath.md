# One package, @zukhruf/sql, gives the SQL Server and Postgres ports and clients under an engine subpath

Superseded in part on 2026-12-18 (#9214) by [ADR 0020](./0020-each-driver-has-its-own-subpath-and-the-engine-subpaths-name-no-driver-type.md) for where the clients live: the engine subpaths `./sqlserver` and `./postgres` give the ports, and each client over a driver has a subpath named after its driver, `./mssql`, `./pg` and `./postgres-js`.

Superseded in part on 2026-12-10 by [ADR 0013](./0013-the-sql-server-client-is-built-on-mssql-and-the-package-owns-only-what-mssql-lacks.md): the dependency is `mssql`, not `tedious` and `tarn`. zukhruf's `eslint.config.mjs` turns `no-mssql` off for this package, and `no-tedious` holds everywhere.

Amended on 2026-12-10 (1a04b038): `no-tedious` is off in zukhruf's `eslint.config.mjs` for two test files that drive tedious itself: this package's `src/sqlserver/sqlserver-data-source.test.ts`, which proves that `mapDriverError` reads tedious's own errors, and mutex's `src/testing/subjects/sqlserver.ts`, its lease session over a tedious `Connection`. The package's code still imports no tedious.

Status: Accepted 2026-12-10 (backlog #6882).

Decision-makers: Ezz, on 2026-12-10. He ruled on four forks: one port `SqlServerQueryable`, a class per error kind, `XACT_ABORT ON` in every session, and the name `SqlServerDataSource`. The other decisions follow the survey of the leaders (`~/.claude/scratch/research/sqlserver-2026-12-10/`), and were shown to him in chat before he ruled.

The stores of zukhruf (checkpoint, schema-drift, retrieval, embedding-cache, mutex) take a driver-free port, so they import no driver ([checkpoint ADR 0011](../../../checkpoint/docs/adr/0011-the-package-has-a-memory-store-and-stores-for-sqlite-postgres-and-sql-server-and-a-host-can-write-its-own.md), [schema-drift ADR 0015](../../../schema-drift/docs/adr/0015-the-postgres-and-sql-server-paths-take-a-driver-free-session-a-fourth-copy-of-the-session-ports.md)). Each host writes the code behind that port. Across 4 repos this gives 11 adapters over mssql, 12 pools, 9 timeout settings, 7 error classifiers and 5 cancel paths (report `sqlserver-driver-runtime-root-cause.md`, Q3). The port type is copied 4 times (#6882, strike 4). A fix reached some copies only: the XACT_ABORT rollback rule is in 4 adapters and missing from 2 (report `sqlserver-knowledge-copies.md`, table 1). The Postgres adapter is in 5 production places in 3 repos (report `sqlserver-client-name-and-leaders.md`, section 4).

## Decision

- One package, `@zukhruf/sql`, holds the ports, the errors and the clients.
- It has one subpath for each engine: `./sqlserver` and `./postgres`. It has no root export: no type is shared by both engines.
- It is in the base layer (`std:base`, [root ADR 0001](../../../../docs/adr/0001-zukhruf-is-a-layered-standard-library.md)): it imports Node and npm packages.
- `tedious` and `tarn` are dependencies. A host never imports them, nor `mssql`: the named rules `no-tedious` and `no-mssql` of `@zukhruf/eslint` refuse the import (`importBanRule`, as `no-nock` and `no-playwright-test`). zukhruf's own `eslint.config.mjs` turns `no-tedious` off for this package only.
- `postgres` (postgres.js) and `pg` are optional peer dependencies. The host owns its Postgres driver, so there is one copy of the driver and one identity of its classes.
- The name follows Go's `database/sql`.

## Considered Options

- **A port package and one package for each driver, as Go and Prisma do.** Go keeps `database/sql/driver` in the stdlib and each driver in its own module ([driver](https://pkg.go.dev/database/sql/driver)). Prisma ships `@prisma/driver-adapter-utils` and `@prisma/adapter-mssql`, `@prisma/adapter-pg` (npm pack 7.10.1). It lost: two packages for each engine, and the port and its client change together.
- **One package with an engine subpath, as Drizzle and Kysely do.** Chosen. Drizzle 0.45.4 has 36 driver subpaths among 60 exports and 29 optional peers (probe over its `package.json`). Kysely ships its `Dialect`, `Driver` and the dialects in one package (`kysely/dist/dialect/dialect.d.ts:17`). zukhruf's own stores already use `./sqlserver` and `./postgres` subpaths.
- **`@zukhruf/database` with `SqlServerDB`, `SqlServerConn`, `SqlServerTx`.** Go's names, but in TypeScript they read as abbreviations (report `sqlserver-client-name-and-leaders.md`, name proposal C).
- **`SqlServerPool` as the class name.** node-mssql `ConnectionPool`, pg `Pool`. It names the mechanism, not the role; .NET moved to `DbDataSource` in .NET 7 (name proposal B).
- **The client in elt's `@eltjs/sdk-microsoft-sql-server`.** Its description scopes it to reads, and the zukhruf stores cannot import a host package (report `sqlserver-knowledge-copies.md`, section 4).

## Consequences

- The 4 copies of `SqlServerSession` go, and #6882 closes ([ADR 0002](./0002-a-store-takes-a-queryable-port-of-query-and-transaction-and-a-store-that-only-reads-picks-query.md)).
- Each store imports its port type from `@zukhruf/sql/sqlserver` or `@zukhruf/sql/postgres`. The stores import only types and error classes, not the client.
- The copy ledgers `packages/schema-drift/docs/copied-session-ports.md`, `packages/embedding-cache/docs/copied-code.md` and `packages/retrieval/docs/copied-code.md` lose their port rows.
- A host that uses Postgres installs its own driver beside the package.

## Confirmation

- Go: [database/sql](https://pkg.go.dev/database/sql), [database/sql/driver](https://pkg.go.dev/database/sql/driver).
- Drizzle 0.45.4 exports, probed with `node -e` over its `package.json`.
- Kysely 0.29.9 `node_modules/kysely/dist/dialect/dialect.d.ts:17`, `mssql-dialect-config.d.ts:63`.
- The copy counts: reports `sqlserver-driver-runtime-root-cause.md` (Q3) and `sqlserver-knowledge-copies.md` (table 1).
