# The sqlserver entry loads mssql at the first connection, not at import

Superseded in part on 2026-12-18 (#9214) by [ADR 0020](./0020-each-driver-has-its-own-subpath-and-the-engine-subpaths-name-no-driver-type.md): `SqlServerDataSource` and `SqlServerTransaction` are in `./mssql`, which loads mssql at the first call of a data source as this ADR decides, and no declaration of `./sqlserver` names mssql's types any more.

Status: Accepted 2026-12-17 (backlog #9096).

Decision-makers: the main session of #9096, on 2026-12-17: "the `./sqlserver` entry imports NO driver at load; `mssql` is loaded with a dynamic `import('mssql')` on the first connection of a `SqlServerDataSource`", with the public API kept as it is.

`./sqlserver` loaded `mssql` when the module loaded: four of its modules imported it as a value. A package that imports the entry only for `quoteIdentifier` or for the error classes then loads the SQL Server driver in every host, a SQLite or Postgres host too, and fails to load where `mssql` is not installed (ADR 0016 made it an optional peer). That is the outage class of #8919. To avoid it, two packages kept a ledgered copy of `quoteIdentifier`: model-middleware's SQL Server cache table and checkpoint's SQL Server driver (checkpoint ADR 0019), a third place of the same knowledge.

## Decision

- No module of `./sqlserver` imports a value of `mssql`. They import its types only (`import type`), so the emitted JavaScript has no `mssql` import.
- `SqlServerDataSource` keeps the connection options that its constructor gets. Its first call (`query`, `stream` or `transaction`) runs `import('mssql')`, parses a connection string with mssql's parser, builds the pool and connects. Every later call waits for that same load. A data source that no call used holds no pool, and its dispose does nothing.
- The code that needs mssql's classes and constants gets the module that the data source loaded, as an argument: `DateTime2` for a `Date` parameter, `ISOLATION_LEVEL`, `Transaction`, and the `instanceof` checks of `ConnectionError`, `RequestError` and `MSSQLError`.
- `mapDriverError` stays synchronous and takes no module. It found a refused login by `instanceof mssql.ConnectionError` and then looked up the tedious error that `keepLoginRefusal` kept. It now looks up that kept tedious error, the `originalError` of the error, directly. Only the pool's `beforeConnect` hook adds to that map, so only a login error of a data source is found. Any other ConnectionError carries no `number` and gives no server message, as before.

## Considered Options

- **A dynamic import at the first connection.** Chosen. TypeORM 1.1.4 loads `mssql` in the constructor of its `SqlServerDriver` (`driver/sqlserver/SqlServerDriver.js:213`, `loadDependencies()` at `:928-937`, `PlatformTools.load("mssql")`), not when its modules load. Knex loads `tedious` in `_driver()` (`lib/dialects/mssql/index.js:94-95`), which `initializeDriver()` calls only when a client is built with a connection (`lib/client.js:100-101`, `:218-226`). Kysely 0.29.9 imports no driver at all: the host passes `tedious` and `tarn` in the dialect's config (`dialect/mssql/mssql-dialect-config.d.ts:36`), each connection keeps that module and reads `ISOLATION_LEVEL` and `TYPES` from it (`dialect/mssql/mssql-driver.js:193`, `:334-348`), and its `RuntimeDriver` runs the driver's `init` at the first `acquireConnection` (`driver/runtime-driver.js:26-47`). This package goes one step later than TypeORM and Knex: its constructor already did not log in, so the load joins the login at the first call.
- **A driver-free subpath for `quoteIdentifier` and the error classes** (#9096's first option). Rejected: a host would pick a subpath by whether it loads a driver, a fact about the module graph and not about the API, and `./sqlserver` would still fail to load without `mssql` for a host that only maps an error of its own tedious adapter with `mapDriverError`.
- **The host passes the mssql module, as Kysely's dialect takes tedious.** Rejected: a host never imports `mssql` (ADR 0001, the `no-mssql` lint rule), and the constructor's signature would change for every host.
- **A static import, as `@prisma/adapter-mssql` 7.10.1 does** (`dist/index.mjs:7`, `import sql3 from "mssql"`). Prisma's adapter is a package of the driver alone; this entry also gives what a host needs without a connection.

## Consequences

- `import('@zukhruf/sql/sqlserver')` loads where `mssql` is not installed. A host that only quotes a name, maps an error or types a port installs no `mssql`; one that builds a `SqlServerDataSource` still lists it, as ADR 0016 says.
- A change that callers see: a connection string that mssql's parser refuses (a key whose number is not a number, named pipes) used to throw from the constructor; it now rejects the first call, and every later call rejects with the same error. A missing `mssql` rejects the first call with Node's `ERR_MODULE_NOT_FOUND`.
- The declarations of the entry still name mssql's types (`SqlServerDataSourceOptions` is mssql's `config` without the forced keys), so a host that type-checks them without `skipLibCheck` still needs `@types/mssql`.
- model-middleware deletes its copy of `quoteIdentifier` and imports it from `./sqlserver`. checkpoint deletes its copy in the same change (checkpoint ADR 0019).
- ADR 0016 is superseded in part: its sentence that `./sqlserver`'s index loads mssql when the module loads no longer holds.

## Confirmation

- `src/sqlserver/driver-load.test.ts`: under a resolve hook that refuses `mssql`, the entry, once from the build and once from the source, imports, quotes a name, builds and disposes an unused data source, and its first query rejects with `ERR_MODULE_NOT_FOUND`. With one module that imports `mssql` as a value again, both cases fail at the import with `Cannot find package 'mssql'` (2026-12-17); so did a host process that imported the entry before this change.
- model-middleware's `src/package.test.ts`: a host that installs no mssql keeps a value in a store over a SQLite database, through the root entry that now imports `quoteIdentifier` from `./sqlserver`.
- The SQL Server tests of `sqlserver-data-source.test.ts` and `sqlserver-stream.test.ts` run their queries, streams and transactions over the lazily loaded driver.
