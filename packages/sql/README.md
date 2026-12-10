# @zukhruf/sql

> **Not built yet.** This README, the glossary and the decision records are the accepted API on paper (Ezz, 2026-12-10, backlog #6882); the code follows them.

Each host wrote the mssql code behind the driver-free ports of the zukhruf stores: 11 adapters, 12 pools, 9 timeout settings, 7 error classifiers and 5 cancel paths in 4 repos. A fix reached some copies only, such as the rule that a rollback after `XACT_ABORT` checks `@@TRANCOUNT` first. mssql never resets a pooled session, cuts each request at 15 s, and runs a `SELECT 1` on each borrow that no signal stops. This package owns the ports and the client, so no host writes one.

`./sqlserver` gives a SQL Server client over tedious and tarn: a data source, a pinned connection and a transaction, each with the port that the stores call. `./postgres` gives the same port for Postgres, with adapters over the host's postgres.js or pg. The name follows Go's `database/sql`.

The words in these documents have one meaning each. See the glossary in [CONTEXT.md](./CONTEXT.md).

## Use it

```sh
npm install @zukhruf/sql
```

This program makes a data source and gives it to the checkpoint store. The store takes the port, `SqlServerQueryable`, and the data source implements it. `await using` closes every connection at the end of the block.

```ts title="checkpoints.ts"
import { SqlServerCheckpointStore } from '@zukhruf/checkpoint/sqlserver';
import { SqlServerDataSource } from '@zukhruf/sql/sqlserver';

await using dataSource = new SqlServerDataSource({
  server: 'localhost',
  database: 'app',
  authentication: {
    type: 'sql-login',
    userName: 'app',
    password: process.env.SQLSERVER_PASSWORD ?? '',
  },
});

const store = await SqlServerCheckpointStore.open({ queryable: dataSource });
```

A store takes the port as its `queryable` option. The stores rename their `session` option when they move to this port (plan step 3).

## Run a query

`query` sends one statement with named parameters, and gives the rows. On the data source, it borrows a connection for the statement and gives it back reset.

```ts
const rows = await dataSource.query(
  'SELECT id, name FROM dbo.customers WHERE region = @region AND active = @active',
  { region: 'EU', active: true },
);
```

A parameter takes its SQL Server type from its JavaScript type ([ADR 0009](./docs/adr/0009-parameters-are-named-and-take-their-sql-server-type-from-their-javascript-type-or-from-a-typed-value.md)):

| JavaScript value | SQL Server type  |
| ---------------- | ---------------- |
| `string`         | `NVarChar(max)`  |
| a safe integer   | `Int`            |
| another `number` | `Float`          |
| `bigint`         | `BigInt`         |
| `boolean`        | `Bit`            |
| `Date`           | `DateTime2(7)`   |
| `Uint8Array`     | `VarBinary(max)` |

To name the type, give a typed value:

```ts
await dataSource.query(
  'UPDATE dbo.prices SET amount = @amount WHERE sku = @sku',
  {
    amount: { type: 'Decimal', value: '19.99', precision: 10, scale: 2 },
    sku: { type: 'VarChar', value: 'A-100', length: 32 },
  },
);
```

An object or an array is a type error. Stringify JSON first.

## Pin a connection

`connect` borrows one connection and keeps it until you dispose of it. `#temp` tables, `SET` options and session applocks stay between its calls. When it goes back, the data source resets it ([ADR 0004](./docs/adr/0004-a-connection-goes-back-to-the-data-source-reset-and-no-query-validates-a-borrow.md)).

```ts
{
  await using connection = await dataSource.connect({ signal });
  await connection.query(
    'CREATE TABLE #stage (id int PRIMARY KEY)',
    {},
    { signal },
  );
  await connection.query(
    'INSERT INTO #stage (id) VALUES (@id)',
    { id: 1 },
    { signal },
  );
  await connection.query(
    'MERGE dbo.target AS t USING #stage AS s ON t.id = s.id WHEN NOT MATCHED THEN INSERT (id) VALUES (s.id);',
    {},
    { signal },
  );
}
```

When the server ends the session, the next call rejects with `SqlServerConnectionClosedError`. The connection never logs in again, because a new login would not have the `#temp` table ([ADR 0005](./docs/adr/0005-a-connection-is-one-session-and-when-the-server-ends-it-the-next-call-rejects-and-it-never-logs-in-again.md)).

## Run a transaction

`transaction` commits when the work resolves, and rolls back when it throws. The work gets a `SqlServerTransaction`, which has `query` and `transaction` too. A `transaction` inside it is a savepoint ([ADR 0006](./docs/adr/0006-a-transaction-is-a-callback-that-commits-or-rolls-back-and-a-nested-transaction-is-a-savepoint.md)).

```ts
await dataSource.transaction(
  async (transaction) => {
    await transaction.query(
      'UPDATE dbo.accounts SET balance = balance - @amount WHERE id = @from',
      { amount: 10, from: 1 },
    );
    await transaction.query(
      'UPDATE dbo.accounts SET balance = balance + @amount WHERE id = @to',
      { amount: 10, to: 2 },
    );
  },
  { signal, isolationLevel: 'serializable' },
);
```

Every session runs with `XACT_ABORT ON`, so a run-time error rolls back the whole transaction ([ADR 0007](./docs/adr/0007-every-session-runs-with-xact-abort-on.md)).

## Cancel with a signal

Each call takes `{ signal }`. An abort while the call waits for a connection rejects at once. An abort while a statement runs sends a TDS attention, and the server stops the statement. The call rejects with `signal.reason`.

No request has a time limit. To bound a call, give it a timeout signal ([ADR 0008](./docs/adr/0008-every-call-and-every-borrow-takes-a-signal-and-no-request-has-a-time-limit.md)):

```ts
await dataSource.query(
  'EXEC dbo.rebuild_marts',
  {},
  { signal: AbortSignal.timeout(60_000) },
);
```

A login has a limit of 15 s. The `connectTimeout` option changes it.

## Read an error

An error that SQL Server sent is a `SqlServerError`, or one of its kinds. Catch a kind with `instanceof`. Read `number` on the base class, and `isTransient` to decide whether to run the work again ([ADR 0010](./docs/adr/0010-a-sql-server-error-is-a-class-per-kind-under-one-base-class-that-carries-the-server-number.md)).

```ts
import {
  SqlServerError,
  SqlServerUniqueConstraintViolationError,
} from '@zukhruf/sql/sqlserver';

try {
  await dataSource.query('INSERT INTO dbo.users (email) VALUES (@email)', {
    email,
  });
} catch (error) {
  if (error instanceof SqlServerUniqueConstraintViolationError) {
    return 'taken';
  }
  if (error instanceof SqlServerError && error.isTransient) {
    return 'try again';
  }
  throw error;
}
```

The package never retries and never prints.

## Quote an identifier

SQL Server takes no name as a parameter. `quoteIdentifier` makes a name safe as one identifier, as `QUOTENAME` does ([ADR 0011](./docs/adr/0011-quote-identifier-doubles-each-closing-bracket-as-quotename-does-and-refuses-a-name-over-128-characters.md)).

```ts
import { quoteIdentifier } from '@zukhruf/sql/sqlserver';

const table = `${quoteIdentifier(schema)}.${quoteIdentifier('checkpoints')}`;
// quoteIdentifier('a]b') gives '[a]]b]'
```

## Use the Postgres ports

`./postgres` gives `PostgresQueryable`, the same port for Postgres, and two adapters over the host's own driver. The host installs `postgres` or `pg` ([ADR 0012](./docs/adr/0012-the-postgres-subpath-gives-the-postgres-port-its-error-classes-and-adapters-for-postgres-js-and-pg.md)).

```ts
import postgres from 'postgres';

import { PostgresCheckpointStore } from '@zukhruf/checkpoint/postgres';
import { PostgresJsQueryable } from '@zukhruf/sql/postgres';

const sql = postgres(process.env.DATABASE_URL ?? '');
const store = await PostgresCheckpointStore.open({
  queryable: new PostgresJsQueryable(sql),
});
```

With pg, use `new NodePostgresQueryable(pool)`. An error that Postgres sent is a `PostgresError`, or one of its kinds, with `sqlState` and `isTransient`.

## Errors

| Error                                                                       | When                                                                                                                                                                                                                                     |
| --------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SqlServerUniqueConstraintViolationError`                                   | A duplicate key: 2601, 2627, 1505.                                                                                                                                                                                                       |
| `SqlServerForeignKeyConstraintViolationError`                               | A foreign key refuses the change: 547.                                                                                                                                                                                                   |
| `SqlServerNullConstraintViolationError`                                     | A `NULL` in a `NOT NULL` column: 515.                                                                                                                                                                                                    |
| `SqlServerTableDoesNotExistError`                                           | The table or view is not there: 208.                                                                                                                                                                                                     |
| `SqlServerColumnNotFoundError`                                              | The column is not there: 207.                                                                                                                                                                                                            |
| `SqlServerTransactionWriteConflictError`                                    | The server chose this transaction as the deadlock victim: 1205.                                                                                                                                                                          |
| `SqlServerTransactionAlreadyClosedError`                                    | A commit or a rollback with no open transaction: 3902, 3903, 3971.                                                                                                                                                                       |
| `SqlServerAuthenticationFailedError`                                        | The login failed: 18456.                                                                                                                                                                                                                 |
| `SqlServerDatabaseDoesNotExistError`                                        | The database cannot be opened: 4060.                                                                                                                                                                                                     |
| `SqlServerDatabaseAlreadyExistsError`                                       | `CREATE DATABASE` of a name that exists: 1801.                                                                                                                                                                                           |
| `SqlServerTooManyConnectionsError`                                          | The server has no free connection: 5828.                                                                                                                                                                                                 |
| `SqlServerLengthMismatchError`                                              | A value is too long for its column: 2628.                                                                                                                                                                                                |
| `SqlServerInconsistentColumnDataError`                                      | A value cannot convert to `uniqueidentifier`: 8169.                                                                                                                                                                                      |
| `SqlServerValueOutOfRangeError`                                             | A value is out of range for its type, such as an arithmetic overflow: Prisma's 57 numbers, from 108 to 9839 ([ADR 0010](./docs/adr/0010-a-sql-server-error-is-a-class-per-kind-under-one-base-class-that-carries-the-server-number.md)). |
| `SqlServerLockTimeoutError`                                                 | The lock timeout of the session passed: 1222.                                                                                                                                                                                            |
| `SqlServerPermissionDeniedError`                                            | The login has no permission: 229, 230, 262.                                                                                                                                                                                              |
| `SqlServerError`                                                            | Any other number that SQL Server sent. The base class of the kinds above.                                                                                                                                                                |
| `SqlServerConnectionClosedError`                                            | The server or the network ended the session. A pinned connection never logs in again.                                                                                                                                                    |
| `signal.reason`                                                             | The caller's signal aborted the call.                                                                                                                                                                                                    |
| `RangeError`                                                                | `quoteIdentifier` got a name longer than 128 characters.                                                                                                                                                                                 |
| `PostgresError` and its kinds (`PostgresUniqueConstraintViolationError`, …) | An error that Postgres sent, by SQLSTATE ([ADR 0012](./docs/adr/0012-the-postgres-subpath-gives-the-postgres-port-its-error-classes-and-adapters-for-postgres-js-and-pg.md)).                                                            |

## What the package does not do

- **It does not retry.** The caller decides. SqlClient ships its retry off, and EF Core's execution strategy is above the driver ([ADR 0010](./docs/adr/0010-a-sql-server-error-is-a-class-per-kind-under-one-base-class-that-carries-the-server-number.md)).
- **It does not do Always Encrypted.** tedious does not support it.
- **It does not read CDC.** CDC is plain T-SQL over `cdc.fn_cdc_get_*`, which `query` runs.
- **It does not build queries and is not an ORM.** A store writes its SQL.
- **It does not bulk copy, take table-valued parameters, stream rows or give more than one result set yet.** Each waits for a consumer that asks first.
- **It does not set a request time limit.** The caller's signal bounds the work ([ADR 0008](./docs/adr/0008-every-call-and-every-borrow-takes-a-signal-and-no-request-has-a-time-limit.md)).

## Who uses it

| Consumer                   | How                                                                                                                                   | Record                                                                                                                                                                 |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@zukhruf/checkpoint`      | Takes `SqlServerQueryable` and `PostgresQueryable` in place of its own `SqlServerSession` and `PostgresSession`.                      | #6882; [checkpoint ADR 0011](../checkpoint/docs/adr/0011-the-package-has-a-memory-store-and-stores-for-sqlite-postgres-and-sql-server-and-a-host-can-write-its-own.md) |
| `@zukhruf/schema-drift`    | Takes the ports in place of its own session types; reads with `Pick<SqlServerQueryable, 'query'>`.                                    | #6882; [schema-drift ADR 0015](../schema-drift/docs/adr/0015-the-postgres-and-sql-server-paths-take-a-driver-free-session-a-fourth-copy-of-the-session-ports.md)       |
| `@zukhruf/retrieval`       | Takes `Pick<SqlServerQueryable, 'query'>` and `Pick<PostgresQueryable, 'query'>`; quotes names with `quoteIdentifier`.                | #6882                                                                                                                                                                  |
| `@zukhruf/embedding-cache` | Takes `Pick<SqlServerQueryable, 'query'>`.                                                                                            | #6882                                                                                                                                                                  |
| `@zukhruf/vectors`         | Its tests use `SqlServerDataSource` in place of mssql; it takes no port.                                                              | #6882                                                                                                                                                                  |
| `@zukhruf/mutex`           | Quotes names with `quoteIdentifier`; its Postgres store reads through `PostgresQueryable`. Its lease port stays its own.              | mutex ADR 0035                                                                                                                                                         |
| elt                        | `new SqlServerDataSource(…)` and `dataSource.connect()` in place of the SDK's mssql pools; `PostgresJsQueryable` for its destination. | elt #7707, #7665, #5434                                                                                                                                                |
| deepagents                 | `new SqlServerDataSource(…)` in place of `sqlServerSession(pool)`; `NodePostgresQueryable` for its pg store.                          | deepagents #7061, #5074                                                                                                                                                |
| datahub                    | `new SqlServerDataSource(…)` in place of its 3 mssql pool sites.                                                                      | datahub #2320                                                                                                                                                          |
| text2sql                   | `new SqlServerDataSource(…)` in place of its pool manager.                                                                            | text2sql #134, #552                                                                                                                                                    |

The changes that callers see:

| #   | Before                                                                  | After                                                                                        |
| --- | ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| 1   | `import type { SqlServerSession } from '@zukhruf/checkpoint/sqlserver'` | `import type { SqlServerQueryable } from '@zukhruf/sql/sqlserver'`, in all 4 stores          |
| 2   | A hand-written `sqlServerSession(pool)` over mssql                      | `new SqlServerDataSource({ … })`, passed to the store as it is                               |
| 3   | Parameters `Record<string, unknown>`                                    | `Record<string, SqlServerParameter>`; an object or an array is a type error (stringify JSON) |
| 4   | `transaction(work)`                                                     | `transaction(work, { signal, isolationLevel })`; the work gets a `SqlServerTransaction`      |
| 5   | `Object(error).number`, `mssql.RequestError`                            | `error instanceof SqlServerTableDoesNotExistError` (or another kind), `error.number`         |
| 6   | mssql's 15 s request limit                                              | No limit: pass `AbortSignal.timeout(ms)`                                                     |
| 7   | `XACT_ABORT` as the server default                                      | Every session runs `XACT_ABORT ON`                                                           |

## The same concepts in other systems

| Concept                 | Other systems                                                                                                                                                                                                                                                                              |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Data source             | Go `sql.DB` ([database/sql](https://pkg.go.dev/database/sql)); .NET `DbDataSource` ([docs](https://learn.microsoft.com/en-us/dotnet/api/system.data.common.dbdatasource)); Npgsql `NpgsqlDataSource` (`src/Npgsql/NpgsqlDataSource.cs:19`); pg `Pool`; Kysely `Driver` over a tarn `Pool`. |
| Connection              | Go `sql.Conn`; SqlClient `SqlConnection`; Kysely `DatabaseConnection` (`kysely/dist/driver/database-connection.d.ts:8`); postgres.js `sql.reserve()` (`postgres/src/index.js:183`); pg `PoolClient`.                                                                                       |
| Transaction             | Go `sql.Tx`; .NET `DbTransaction`; Kysely `Transaction`; Prisma `Transaction` (`@prisma/driver-adapter-utils` 7.10.1 `dist/index.d.ts:382`); postgres.js `sql.begin`.                                                                                                                      |
| Queryable               | Prisma `SqlQueryable` (`dist/index.d.ts:357`); sqlc `DBTX`; Drizzle `PgSession`.                                                                                                                                                                                                           |
| Savepoint               | SqlClient `SqlTransaction.Save`; Npgsql `NpgsqlTransaction.Save`; tedious `saveTransaction`; Kysely `savepoint`; Knex nested `trx`; Prisma `createSavepoint`; postgres.js `sql.savepoint`. Go has none.                                                                                    |
| Reset                   | Go `driver.SessionResetter` ([driver](https://pkg.go.dev/database/sql/driver)); SqlClient `sp_reset_connection`; Npgsql `No Reset On Close=false`; Kysely `resetConnectionsOnRelease` (off by default); tedious `reset()` (`tedious/lib/connection.js:2395`). mssql has none.              |
| No query on a borrow    | Go `driver.Validator.IsValid` (a flag); Knex `connection.connected`; SqlClient runs none. mssql (`connection-pool.js:78`) and Kysely (`mssql-driver.js:226`) run `SELECT 1`.                                                                                                               |
| Signal                  | Go `context.Context`; .NET `CancellationToken`; Kysely `{ signal }` (`kysely/dist/driver/driver.d.ts:20`); postgres.js `.signal()`. mssql takes none.                                                                                                                                      |
| Parameter, typed value  | Go `sql.Named`, go-mssqldb typed values; .NET `SqlParameter` with `SqlDbType`; Kysely and Knex infer from the JavaScript type; Prisma `ArgType`.                                                                                                                                           |
| SQL Server error, kinds | Prisma `MappedError` kinds (`@prisma/adapter-mssql` 7.10.1 `dist/index.mjs:468-585`); Go `mssql.Error{Number}`; .NET `SqlException.Number`; Npgsql `PostgresException.SqlState`; tedious `RequestError.number`.                                                                            |
| Transient               | .NET `DbException.IsTransient`; EF Core `SqlServerTransientExceptionDetector` (177 numbers); SqlClient `BaselineTransientErrors` (20, retry off by default); Npgsql `PostgresException.IsTransient`.                                                                                       |
| Quote identifier        | T-SQL `QUOTENAME`; SqlClient `SqlCommandBuilder.QuoteIdentifier`; Npgsql `NpgsqlCommandBuilder.QuoteIdentifier`; pg and postgres.js `escapeIdentifier`.                                                                                                                                    |

## Why no npm package

No npm package meets the seven requirements, so the package writes a thin client over tedious and tarn. The requirements: R1 a connection goes back reset; R2 a borrow takes a signal; R3 an abort cancels on the server; R4 no hidden time limit; R5 a pinned connection that keeps `#temp` tables and frees its slot when it dies; R6 no `SELECT 1` on a borrow; R7 the error keeps its number, and nothing prints. P is pass, F is fail, and — is not checked after a decisive fail. The survey of 2026-12-10 read each package's source from `npm pack`, and probed Kysely live against SQL Server 2025.

| Candidate                                  | R1  | R2  | R3  | R4                 | R5  | R6  | R7  | Verdict                        |
| ------------------------------------------ | --- | --- | --- | ------------------ | --- | --- | --- | ------------------------------ |
| mssql 12.8.4                               | F   | F   | —   | F (15 s)           | —   | F   | —   | reject                         |
| tedious 20.4.4                             | P   | F   | P   | P                  | n/a | n/a | P   | a building block, not a client |
| kysely 0.29.9 `MssqlDialect`               | P   | P   | P   | P                  | F   | P   | F   | reject, the closest            |
| @mikro-orm/mssql 7.2.13                    | F   | P   | P   | 60 s, can turn off | F   | P   | F   | reject                         |
| knex 3.3.0 mssql                           | F   | F   | F   | 15 s, can turn off | —   | P   | —   | reject                         |
| @prisma/adapter-mssql 7.10.1               | F   | —   | —   | F                  | —   | F   | —   | reject                         |
| drizzle-orm 1.0.0-rc.6 node-mssql          | F   | —   | —   | F                  | —   | F   | F   | reject                         |
| typeorm 1.1.4                              | F   | F   | —   | F                  | —   | F   | F   | reject                         |
| sequelize 6.37.8, @sequelize/mssql 7 alpha | F   | F   | F   | —                  | —   | —   | —   | reject                         |
| @effect/sql-mssql 4.2.1                    | F   | P   | P   | 15 s, can turn off | F   | P   | P   | reject                         |
| msnodesqlv8 6.3.0                          | F   | F   | —   | —                  | —   | F   | F   | reject                         |
| tedious-connection-pool2 2.1.0             | P   | F   | —   | —                  | —   | —   | —   | reject (no release since 2022) |

Kysely, set up with `resetConnectionsOnRelease: true`, `validateConnections: false` and `requestTimeout: 0`, passed R1, R2, R3, R4 and R6 live. It fails R7: it prints to `console.error` after an abort and on a connection error (`kysely/dist/util/abort.js:64`, `mssql-driver.js:119`). It fails R5: a dead pinned connection never gives back its pool slot, and every query runs through `sp_executesql`, so a `#temp` table ends with its statement. No `@stdlib` package for SQL exists, and Microsoft publishes no Node driver other than tedious ([driver feature matrix](https://learn.microsoft.com/en-us/sql/connect/driver-feature-matrix?view=sql-server-ver17)).

## API

```ts
// @zukhruf/sql/sqlserver

export type SqlServerParameter =
  | string
  | number
  | bigint
  | boolean
  | Date
  | Uint8Array
  | null
  | SqlServerTypedValue;

export type SqlServerTypedValue =
  | {
      type: 'Char' | 'NChar' | 'VarChar' | 'NVarChar';
      value: string | null;
      length?: number | 'max';
    }
  | {
      type: 'Binary' | 'VarBinary';
      value: Uint8Array | null;
      length?: number | 'max';
    }
  | {
      type: 'Decimal' | 'Numeric';
      value: string | number | null;
      precision: number;
      scale: number;
    }
  | { type: 'TinyInt' | 'SmallInt' | 'Int'; value: number | null }
  | { type: 'BigInt'; value: bigint | null }
  | { type: 'Real' | 'Float'; value: number | null }
  | { type: 'Bit'; value: boolean | null }
  | {
      type:
        | 'Date'
        | 'Time'
        | 'SmallDateTime'
        | 'DateTime'
        | 'DateTime2'
        | 'DateTimeOffset';
      value: Date | null;
    }
  | { type: 'UniqueIdentifier'; value: string | null }
  | { type: 'Xml'; value: string | null };

export type SqlServerParameters = Readonly<Record<string, SqlServerParameter>>;
export type SqlServerRow = Readonly<Record<string, unknown>>;

export type SqlServerIsolationLevel =
  | 'read uncommitted'
  | 'read committed'
  | 'repeatable read'
  | 'snapshot'
  | 'serializable';

export interface SqlServerQueryable {
  query(
    sql: string,
    parameters: SqlServerParameters,
    options?: { readonly signal?: AbortSignal },
  ): Promise<readonly SqlServerRow[]>;
  transaction(
    work: (transaction: SqlServerTransaction) => Promise<void>,
    options?: {
      readonly signal?: AbortSignal;
      readonly isolationLevel?: SqlServerIsolationLevel;
    },
  ): Promise<void>;
}

export type SqlServerAuthentication =
  | { type: 'sql-login'; userName: string; password: string }
  | { type: 'access-token'; token: (signal: AbortSignal) => Promise<string> };

export class SqlServerDataSource
  implements SqlServerQueryable, AsyncDisposable
{
  constructor(options: {
    readonly server: string;
    readonly port?: number; // 1433
    readonly database: string;
    readonly authentication: SqlServerAuthentication;
    readonly encrypt?: boolean; // true
    readonly trustServerCertificate?: boolean; // false
    readonly maxConnections?: number; // 10
    readonly connectTimeout?: number; // 15_000 ms
  });
  connect(options?: {
    readonly signal?: AbortSignal;
  }): Promise<SqlServerConnection>;
  query: SqlServerQueryable['query'];
  transaction: SqlServerQueryable['transaction'];
  [Symbol.asyncDispose](): Promise<void>;
}

export class SqlServerConnection
  implements SqlServerQueryable, AsyncDisposable
{
  query: SqlServerQueryable['query'];
  transaction: SqlServerQueryable['transaction'];
  [Symbol.asyncDispose](): Promise<void>; // reset, then back to the data source
}

export class SqlServerTransaction implements SqlServerQueryable {
  query: SqlServerQueryable['query'];
  transaction: SqlServerQueryable['transaction']; // SAVE TRANSACTION
}

export class SqlServerError extends Error {
  readonly number: number;
  readonly state: number;
  readonly severity: number;
  readonly procedure: string;
  readonly lineNumber: number;
  readonly isTransient: boolean; // EF Core's 177 numbers
  readonly cause: unknown;
}
export class SqlServerUniqueConstraintViolationError extends SqlServerError {} // 2601, 2627, 1505
export class SqlServerForeignKeyConstraintViolationError extends SqlServerError {} // 547
export class SqlServerNullConstraintViolationError extends SqlServerError {} // 515
export class SqlServerTableDoesNotExistError extends SqlServerError {} // 208
export class SqlServerColumnNotFoundError extends SqlServerError {} // 207
export class SqlServerTransactionWriteConflictError extends SqlServerError {} // 1205
export class SqlServerTransactionAlreadyClosedError extends SqlServerError {} // 3902, 3903, 3971
export class SqlServerAuthenticationFailedError extends SqlServerError {} // 18456
export class SqlServerDatabaseDoesNotExistError extends SqlServerError {} // 4060
export class SqlServerDatabaseAlreadyExistsError extends SqlServerError {} // 1801
export class SqlServerTooManyConnectionsError extends SqlServerError {} // 5828
export class SqlServerLengthMismatchError extends SqlServerError {} // 2628
export class SqlServerInconsistentColumnDataError extends SqlServerError {} // 8169
export class SqlServerValueOutOfRangeError extends SqlServerError {} // Prisma's 57 numbers, 108 to 9839
export class SqlServerLockTimeoutError extends SqlServerError {} // 1222
export class SqlServerPermissionDeniedError extends SqlServerError {} // 229, 230, 262

export class SqlServerConnectionClosedError extends Error {
  readonly cause: unknown;
}

export function quoteIdentifier(name: string): string; // RangeError over 128 characters
```

```ts
// @zukhruf/sql/postgres

export type PostgresParameter =
  string | number | bigint | boolean | Date | Uint8Array | null;
export type PostgresRow = Readonly<Record<string, unknown>>;

export interface PostgresQueryable {
  query(
    sql: string,
    parameters: readonly PostgresParameter[],
    options?: { readonly signal?: AbortSignal },
  ): Promise<readonly PostgresRow[]>;
  transaction(
    work: (transaction: PostgresQueryable) => Promise<void>,
    options?: {
      readonly signal?: AbortSignal;
      readonly isolationLevel?:
        'read committed' | 'repeatable read' | 'serializable';
    },
  ): Promise<void>;
}

export class PostgresJsQueryable implements PostgresQueryable {
  constructor(sql: import('postgres').Sql);
  query: PostgresQueryable['query'];
  transaction: PostgresQueryable['transaction'];
}

export class NodePostgresQueryable implements PostgresQueryable {
  constructor(client: import('pg').Pool | import('pg').PoolClient);
  query: PostgresQueryable['query'];
  transaction: PostgresQueryable['transaction'];
}

export class PostgresError extends Error {
  readonly sqlState: string;
  readonly isTransient: boolean; // Npgsql's list
  readonly cause: unknown;
}
export class PostgresLengthMismatchError extends PostgresError {} // 22001
export class PostgresValueOutOfRangeError extends PostgresError {} // 22003
export class PostgresInvalidInputValueError extends PostgresError {} // 22P02
export class PostgresUniqueConstraintViolationError extends PostgresError {} // 23505
export class PostgresNullConstraintViolationError extends PostgresError {} // 23502
export class PostgresForeignKeyConstraintViolationError extends PostgresError {} // 23503
export class PostgresRestrictViolationError extends PostgresError {} // 23001
export class PostgresDatabaseDoesNotExistError extends PostgresError {} // 3D000
export class PostgresDatabaseAccessDeniedError extends PostgresError {} // 28000
export class PostgresAuthenticationFailedError extends PostgresError {} // 28P01
export class PostgresTransactionWriteConflictError extends PostgresError {} // 40001, 40P01
export class PostgresTableDoesNotExistError extends PostgresError {} // 42P01
export class PostgresColumnNotFoundError extends PostgresError {} // 42703
export class PostgresDatabaseAlreadyExistsError extends PostgresError {} // 42P04
export class PostgresTooManyConnectionsError extends PostgresError {} // 53300
```

## Documentation

**Decisions**

- [ADR 0001](./docs/adr/0001-one-package-zukhruf-sql-gives-the-sql-server-and-postgres-ports-and-clients-under-an-engine-subpath.md): one package, @zukhruf/sql, gives the SQL Server and Postgres ports and clients under an engine subpath.
- [ADR 0002](./docs/adr/0002-a-store-takes-a-queryable-port-of-query-and-transaction-and-a-store-that-only-reads-picks-query.md): a store takes a queryable port of query and transaction, and a store that only reads picks query.
- [ADR 0003](./docs/adr/0003-a-data-source-pools-tedious-connections-over-tarn-and-pins-one-with-connect.md): a data source pools tedious connections over tarn, and pins one with connect.
- [ADR 0004](./docs/adr/0004-a-connection-goes-back-to-the-data-source-reset-and-no-query-validates-a-borrow.md): a connection goes back to the data source reset, and no query validates a borrow.
- [ADR 0005](./docs/adr/0005-a-connection-is-one-session-and-when-the-server-ends-it-the-next-call-rejects-and-it-never-logs-in-again.md): a connection is one session, and when the server ends it, the next call rejects and it never logs in again.
- [ADR 0006](./docs/adr/0006-a-transaction-is-a-callback-that-commits-or-rolls-back-and-a-nested-transaction-is-a-savepoint.md): a transaction is a callback that commits or rolls back, and a nested transaction is a savepoint.
- [ADR 0007](./docs/adr/0007-every-session-runs-with-xact-abort-on.md): every session runs with XACT_ABORT ON.
- [ADR 0008](./docs/adr/0008-every-call-and-every-borrow-takes-a-signal-and-no-request-has-a-time-limit.md): every call and every borrow takes a signal, and no request has a time limit.
- [ADR 0009](./docs/adr/0009-parameters-are-named-and-take-their-sql-server-type-from-their-javascript-type-or-from-a-typed-value.md): parameters are named, and take their SQL Server type from their JavaScript type or from a typed value.
- [ADR 0010](./docs/adr/0010-a-sql-server-error-is-a-class-per-kind-under-one-base-class-that-carries-the-server-number.md): a SQL Server error is a class per kind, under one base class that carries the server number.
- [ADR 0011](./docs/adr/0011-quote-identifier-doubles-each-closing-bracket-as-quotename-does-and-refuses-a-name-over-128-characters.md): quoteIdentifier doubles each closing bracket, as QUOTENAME does, and refuses a name over 128 characters.
- [ADR 0012](./docs/adr/0012-the-postgres-subpath-gives-the-postgres-port-its-error-classes-and-adapters-for-postgres-js-and-pg.md): the Postgres subpath gives the Postgres port, its error classes, and adapters for postgres.js and pg.

## Layers

```
hosts (elt, deepagents, datahub, text2sql)
  │
  ├──> stores (checkpoint, schema-drift, retrieval, embedding-cache, vectors, mutex)
  │       │
  │       └──> @zukhruf/sql/sqlserver: ports + errors
  │
  └──> @zukhruf/sql/sqlserver: SqlServerDataSource
          │
          └──> tedious, tarn
```

A store imports only the port types and the error classes. A host builds the data source and passes it to the store. Only this package imports tedious and tarn.
