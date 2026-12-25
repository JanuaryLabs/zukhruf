# Each driver has its own subpath, and the engine subpaths name no driver type

Amended on 2026-12-25 (#10138): each driver subpath also exports, as types only, the port types of its engine, so a consumer of a driver subpath can name them from that subpath. `./mssql` exports every port type of `./sqlserver` (`SqlServerQueryable`, `SqlServerDataSource`, `SqlServerConnection`, `SqlServerTransaction`, and the isolation level, parameter and row types), and the types `SqlServerPoolOptions`, `MssqlModule` and `OpenTransaction`. `./pg` and `./postgres-js` export every port type of `./postgres` (`PostgresQueryable`, `PostgresDataSource`, `PostgresConnection`, and the isolation level, parameter and row types). So "the engine subpath for everything else" below holds for values: `quoteIdentifier`, `mapDriverError` and the error classes come only from the engine subpaths.

Status: Accepted 2026-12-18 (backlog #9214).

Amended on 2026-12-18 (#9192 step 2b), with Ezz's go ("Go: ports + Mssql* classes"): the classes of `./mssql` take the name of their driver, as those of `./pg` and `./postgres-js` do. `SqlServerDataSource` becomes `MssqlDataSource` and `SqlServerTransaction` becomes `MssqlTransaction`; the names `SqlServerDataSource`, `SqlServerConnection` and `SqlServerTransaction` are now ports on `./sqlserver` that name no driver ([ADR 0019](./0019-a-data-source-lends-one-connection-with-reserve-which-the-borrower-releases-or-destroys.md), amendment). So the last point of the Decision changes: `SqlServerConnection` goes to `./sqlserver`, as `PostgresConnection` goes to `./postgres`, and `./mssql` gives `MssqlDataSource`, `MssqlTransaction`, `SqlServerDataSourceOptions` and `SqlServerConnectionStringOptions`. `src/declarations-without-drivers.test.ts` names each port of `./sqlserver` and `./postgres` in its host. The `@zukhruf/nx` migration `rename-mssql-classes` renames the imports and the uses in the hosts.

Decision-makers: Ezz, who gave his go on 2026-12-18 ("Go, as shown") for per-driver subpaths `@zukhruf/sql/mssql`, `/pg` and `/postgres-js`, driver-free ports, and an `@zukhruf/nx` migration of the import sites. He rejected the first proposal, a package-owned copy of each driver type that the classes take: "no handrolled code if we can; make proper use of ts".

`mssql`, `pg` and `postgres` are optional peers ([ADR 0016](./0016-the-sqlite-subpath-gives-quoteidentifier-which-refuses-a-nul-and-mssql-becomes-an-optional-peer-as-pg-and-postgres-are.md)), and since [ADR 0018](./0018-the-sqlserver-entry-loads-mssql-at-the-first-connection-not-at-import.md) `./sqlserver` loads no `mssql` at run time. Its declarations still imported `mssql` (`SqlServerDataSourceOptions`, the constructor of `SqlServerDatabaseNotReachableError`, the module that `SqlServerTransaction`'s constructor reaches), and `./postgres`'s imported `pg` and `postgres` (the constructors of `NodePostgresQueryable` and `PostgresJsQueryable`). TypeScript loads each file that a re-export of an entry names, so a host that types only `SqlServerQueryable` loaded them too. A host that type-checks with `skipLibCheck` false then needs every driver's types: context-compiler, which uses no SQL Server, failed `tsc --build` with TS2307 "Cannot find module 'mssql'" through `@zukhruf/checkpoint` → `@zukhruf/database/sqlserver` → `@zukhruf/sql/sqlserver` (#9214).

## Decision

- `./sqlserver` and `./postgres` are the engine subpaths: the ports (`SqlServerQueryable`, `PostgresQueryable`), the isolation levels, the parameter and row types, the error classes with `mapDriverError`, and `quoteIdentifier`. No declaration that they reach imports a driver.
- Each class over a driver moves to a subpath of its own, named after the driver, whose declarations name that driver's own types:
  - `./mssql`: `SqlServerDataSource`, `SqlServerTransaction`, `SqlServerDataSourceOptions` and `SqlServerConnectionStringOptions`. The internal code over mssql moves with them: the statement and transaction code, the `beforeConnect` hooks and the map of a failed connect to an error class.
  - `./pg`: `NodePostgresQueryable`.
  - `./postgres-js`: `PostgresJsQueryable`.
- `SqlServerDatabaseNotReachableError` takes a message and the standard `ErrorOptions` with its `cause`, as `Error` does, in place of mssql's `ConnectionError`. Its message and its `cause` are those of mssql's error, as before.
- The server's message of a refused login, which the mssql hook keeps and `mapDriverError` reads, stays in a map of the engine subpath that names no mssql type.
- The old subpaths keep no re-export of a moved class. An `@zukhruf/nx` migration moves the imports of the other repositories.
- The classes that [ADR 0019](./0019-a-data-source-lends-one-connection-with-reserve-which-the-borrower-releases-or-destroys.md) adds follow the same split: the ports `PostgresDataSource` and `PostgresConnection` go to `./postgres`, `PostgresJsReservedQueryable` to `./postgres-js` and `SqlServerConnection` to `./mssql`.

## Considered Options

- **A subpath for each driver.** Chosen. Drizzle ORM 0.45.4 does the same: `drizzle-orm/pg-core` has the dialect, and none of its declarations imports a driver (0 files); `drizzle-orm/node-postgres` (`node-postgres/driver.d.ts:1`, `import { type Pool, type PoolConfig } from 'pg'`) and `drizzle-orm/postgres-js` (`postgres-js/driver.d.ts:1`, `import { type Options, type PostgresType, type Sql } from 'postgres'`) each name their driver's own types, and `pg` and `postgres` are optional peers. A host that installs a driver imports that driver's subpath, and its type-check needs that driver's types alone, which it already installs.
- **The package declares its own shape of each driver type it takes** (Kysely 0.29.9, `dialect/mssql/mssql-dialect-config.d.ts`, which declares `Tedious`, `TediousConnection` and `Tarn` itself). Rejected by Ezz: a hand-written copy of a driver's types that drifts from the driver, where TypeScript can name the driver's own.
- **Keep the classes in the engine subpaths and tell hosts to set `skipLibCheck`.** Rejected: it hides every error of the declarations a host installs, and an optional peer stays required for a host that checks them.
- **A static import of the driver, as `@prisma/adapter-mssql` 7.10.1 does** (`dist/index.d.mts:3`, `import sql from 'mssql'`, with mssql as a dependency). A package of one driver; this package serves three, each an optional peer.

This decision supersedes in part [ADR 0018](./0018-the-sqlserver-entry-loads-mssql-at-the-first-connection-not-at-import.md): its sentence that the declarations of the entry still name mssql's types no longer holds, and the data source that loads mssql at its first call is now on `./mssql`. ADR 0018 rejected a driver-free subpath for `quoteIdentifier` and the error classes because a host would pick a subpath by whether it loads a driver at run time. The split here follows the API: a host imports `./mssql` when it builds a data source over mssql, the class that names mssql, and the engine subpath for everything else.

## Consequences

- A host that types a port, quotes a name or maps an error type-checks with no driver and no driver types installed, through `@zukhruf/checkpoint`, `@zukhruf/database` and the other stores too.
- A host that builds `SqlServerDataSource` imports it from `@zukhruf/sql/mssql`, `NodePostgresQueryable` from `@zukhruf/sql/pg` and `PostgresJsQueryable` from `@zukhruf/sql/postgres-js`; a change that callers see, which the `@zukhruf/nx` migration makes in their code.
- `./mssql` still loads `mssql` at the first call of a data source, not at import (ADR 0018).
- A host that constructs `SqlServerDatabaseNotReachableError` passes a message and `{ cause }`; no host constructs it today.

## Confirmation

- `src/declarations-without-drivers.test.ts`: a host whose `node_modules` has no `mssql`, `tedious`, `@types/mssql`, or no `pg`, `postgres`, `@types/pg`, type-checks `./sqlserver` and `./postgres` with `skipLibCheck` false and no error; a host with the drivers installed type-checks `./mssql`, `./pg` and `./postgres-js`. Before this change, `./sqlserver` gave TS2307 for `mssql` in four declaration files and `./postgres` for `pg` and `postgres` in two.
- `src/mssql/driver-load.test.ts`: under a resolve hook that refuses `mssql`, `./sqlserver` and `./mssql` import, and only the first query of a data source loads it (ADR 0018).
