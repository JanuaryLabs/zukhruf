# One connection for one caller, and a transaction's database of its own type

> **Design, accepted 2026-12-18 (#9192, #8850).** The `@zukhruf/sql` part is built (2026-12-18, #9192 step 2; [sql ADR 0019, Built](../adr/0019-a-data-source-lends-one-connection-with-reserve-which-the-borrower-releases-or-destroys.md#built)). Amended on 2026-12-18 (#9192 step 2b, Ezz's go "Go: ports + Mssql* classes"): SQL Server has the shape of Postgres, with the ports `SqlServerDataSource`, `SqlServerConnection` and `SqlServerTransaction` on `@zukhruf/sql/sqlserver` and the classes `MssqlDataSource` and `MssqlTransaction` on `@zukhruf/sql/mssql`; the signatures below are the amended ones; the `@zukhruf/database` part is built too (#9192 step 3: `reserve()` on both engines and the `…DatabaseTransaction` types). This paper spans [`@zukhruf/sql`](../../README.md) and [`@zukhruf/database`](../../../database/README.md). Its decisions are [sql ADR 0019](../adr/0019-a-data-source-lends-one-connection-with-reserve-which-the-borrower-releases-or-destroys.md) and [database ADR 0004](../../../database/docs/adr/0004-a-database-over-a-data-source-reserves-a-connection-and-a-transaction-gives-its-work-a-database-of-its-own-type.md). Ezz decided both parts in principle on 2026-12-18 (go on the mutex paper, #9184), and accepted the design on 2026-12-18 in session a9043e99 ("Go, as shown"); #8850 joined it the same day. The section [Decided](#decided) has his rulings.

Two gaps, one paper:

1. **No caller can hold one connection.** `PostgresQueryable` has `query` and `transaction` only (`PostgresQueryable` of `packages/sql/src/postgres/postgres-queryable.ts`), `PostgresDatabase` gives only that queryable, and `SqlServerDataSource` has no pinned connection outside a transaction (sql ADR 0013; README "Decided: the package exposes no `batch`"). The mutex `PostgresStore` needs one session per held key (mutex ADR 0022, 0049), and deepagents' text2sql plan check needs one SQL Server session that keeps `EXECUTE AS … WITH NO REVERT` and `SET SHOWPLAN_XML ON` (#8850, deepagents #7829).
2. **A transaction's database has the root's type.** `PostgresDatabase#bound`, `SqlServerDatabase#bound` and `SqliteDatabase#bound` build the same class over the transaction, so `new CheckpointStore(transaction)` compiles, and so would `new PostgresStore(transaction)`: its grants would commit with the host's transaction.

```ts
import pg from 'pg';

import { PostgresDatabase } from '@zukhruf/database/postgres';
import { NodePostgresQueryable } from '@zukhruf/sql/pg';

const database = new PostgresDatabase(
  new NodePostgresQueryable(new pg.Pool({ connectionString })),
  { schema: 'public' },
);

// One connection, for this caller alone, until the block ends.
{
  await using connection = await database.reserve({ signal });
  await connection.query('SELECT pg_advisory_lock($1::bigint)', [lock]);
  // … on a cancel, or when its state is unknown: connection.destroy()
} // released: back to the pool

await database.transaction(async (transaction) => {
  // transaction: PostgresDatabaseTransaction — schema and queryable, nothing else
  await transaction.queryable.query('UPDATE …', []);
  new CheckpointStore(transaction); // does not compile
});
```

```ts
import { MssqlDataSource } from '@zukhruf/sql/mssql';

await using source = new MssqlDataSource({ connectionString });
{
  await using connection = await source.reserve({ signal });
  await connection.batch(`EXECUTE AS USER = N'reader' WITH NO REVERT`);
  await connection.batch('SET SHOWPLAN_XML ON');
  const [plans] = await connection.batch(sql); // one result set per statement
} // release: sp_reset_connection; a session the server cannot reset ends (error 596)
```

## Decisions

| Decision                                                                                                                                                                                                            | Precedent (source, version)                                                                                                                                                                                                                                                                                                                                              | Whose                                                                           |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------- |
| `reserve()` lends one connection; one verb on both engines and on both databases                                                                                                                                    | postgres.js `sql.reserve()` (4.3.0, `src/index.js` `reserve`); pg `Pool#connect` (pg-pool 3.14.0); Go `DB.Conn` (go1.25.0 `database/sql/sql.go`); .NET `DbDataSource.OpenConnection` (Npgsql v11.0.0); Kysely `db.connection()` on every dialect (0.29.10)                                                                                                               | Ezz (verb, 2026-12-18); one verb on both engines: the session, from the leaders |
| The connection gives `release()` and `destroy()`; `await using` releases                                                                                                                                            | pg `release(err)` destroys (pg-pool 3.14.0 `_release` → `_remove` → `client.end()`); pgxpool `Conn.Release` destroys a busy connection or one in a transaction (pgx v5.11.0 `pgxpool/conn.go`); postgres.js `ReservedSql[Symbol.asyncDispose]` = `release`                                                                                                               | session; mutex ADR 0023 needs destroy                                           |
| Postgres `release()` gives back as is; it destroys a connection with a statement running or a transaction open                                                                                                      | pg, postgres.js 4.3.0 (`pool.js` `release`: not idle → `c.close()`), pgxpool, Go `Conn.Close`                                                                                                                                                                                                                                                                            | session; Npgsql resets (outlier): Decided, point 3                              |
| SQL Server `release()` resets the session (RESETCONNECTION, tedious `reset()`), then gives it back                                                                                                                  | SqlClient resets every pooled connection; tedious 20.4.4 `Connection#reset` "can be useful for connection pool implementations"; Kysely's mssql driver `resetConnectionsOnRelease` (opt-in)                                                                                                                                                                              | session; probed                                                                 |
| `batch(sql)` on a reserved SQL Server connection only                                                                                                                                                               | mssql `Request#batch`; #8850 (EXECUTE AS … NO REVERT works only at the ad hoc level, error 15590)                                                                                                                                                                                                                                                                        | session; Decided, point 6                                                       |
| The adapters that can lend implement a port with `reserve`; the one over a host's reserved postgres.js connection does not                                                                                          | type routing of sql ADR 0014, taken one step further                                                                                                                                                                                                                                                                                                                     | session; supersedes ADR 0014's "a second class over ReservedSql" rejection      |
| `PostgresDatabase<Q>` and `SqlServerDatabase<Q>` are generic over their queryable; `reserve` has a `this` type that needs a data source                                                                             | — (TypeScript `this` parameters)                                                                                                                                                                                                                                                                                                                                         | session; probed with tsc 7.0.2                                                  |
| A transaction's work gets `PostgresDatabaseTransaction` (`SqlServerDatabaseTransaction`, `SqliteDatabaseTransaction`): engine, schema, queryable (connection on SQLite); no `reserve`, `transaction` or `provision` | Prisma `TransactionClient = Omit<PrismaClient, …>` (7.10.1, a separate type a `PrismaClient` parameter refuses); Go `*sql.Tx` vs `*sql.DB`; Npgsql `NpgsqlTransaction` vs `NpgsqlDataSource`. Kysely `Transaction extends Kysely` with `transaction(): never` and Drizzle `PgTransaction extends PgDatabase` let a transaction pass where the database is due (outliers) | Ezz (own type, 2026-12-18); members and name: session                           |

## Signatures

### `@zukhruf/sql/postgres`

```ts
// unchanged
export interface PostgresQueryable {
  query(
    sql: string,
    parameters: readonly PostgresParameter[],
    options?: { readonly signal?: AbortSignal },
  ): Promise<readonly PostgresRow[]>;
  transaction<T>(
    work: (transaction: PostgresQueryable) => Promise<T>,
    options?: {
      readonly signal?: AbortSignal;
      readonly isolationLevel?: PostgresIsolationLevel;
    },
  ): Promise<T>;
}

/** A pool: runs a statement on any of its connections, and lends one connection to one caller. */
export interface PostgresDataSource extends PostgresQueryable {
  /**
   * Waits for a connection of the pool and gives it to the caller alone. An abort
   * while it waits rejects with the reason; a connection that comes later goes
   * back to the pool.
   */
  reserve(options?: {
    readonly signal?: AbortSignal;
  }): Promise<PostgresConnection>;
}

/** One connection of a pool, for its borrower alone: its session keeps its settings, TEMP tables and session locks between calls. */
export interface PostgresConnection extends PostgresQueryable, AsyncDisposable {
  /** Aborts, with a PostgresConnectionClosedError, when the connection ends. */
  readonly ended: AbortSignal;
  /**
   * Gives the connection back to its pool as it is: call it only when the
   * session holds nothing. A connection with a statement running or a
   * transaction open is destroyed instead. Once; later calls do nothing.
   */
  release(): void;
  /** Ends the connection, also while a statement runs: the server then drops its locks and settings. Once; after release, nothing. */
  destroy(): void;
  /** release() */
  [Symbol.asyncDispose](): Promise<void>;
}
```

The ports name no driver type ([sql ADR 0020](../adr/0020-each-driver-has-its-own-subpath-and-the-engine-subpaths-name-no-driver-type.md)); each adapter is on the entry of its driver.

### `@zukhruf/sql/pg`

```ts
export class NodePostgresQueryable implements PostgresDataSource {
  constructor(pool: pg.Pool); // reserve: pool.connect(); destroy: client.release(true)
}
```

### `@zukhruf/sql/postgres-js`

```ts
export class PostgresJsQueryable implements PostgresDataSource {
  constructor(sql: postgres.Sql); // was postgres.Sql | postgres.ReservedSql; reserve: sql.reserve()
}
/** A connection that the host reserved, released and owns (ADR 0014): it runs calls, and lends none. */
export class PostgresJsReservedQueryable implements PostgresQueryable {
  constructor(sql: postgres.ReservedSql);
}
```

What each implementation does underneath:

| Member                 | pg 8.23.1 (`NodePostgresQueryable`)                                                                                                                                                                                                                                                  | postgres.js 4.3.0 (`PostgresJsQueryable`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `reserve({ signal })`  | `pool.connect()` through today's `borrow`, which gives a late client back after an abort                                                                                                                                                                                             | `sql.reserve().signal(signal)` (postgres.js withdraws a waiting lease)                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `query`, `transaction` | on the client (today's `Borrowed`); a transaction runs BEGIN/COMMIT on it                                                                                                                                                                                                            | on the reserved connection (today's `onReserved` path)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `ended`                | the client's `end` and `error` events                                                                                                                                                                                                                                                | **No event for one reserved connection in postgres.js 4.3.0** (only a pool-wide `onclose(connectionId)` option the adapter cannot reach): aborts at the first call that finds the connection closed (`CONNECTION_CLOSED`). Decided, point 8                                                                                                                                                                                                                                                                                                      |
| `release()`            | `client.release()`; `client.release(true)` when a statement runs or a transaction is open                                                                                                                                                                                            | `reserved.release()`, which closes a connection that is not idle itself (`pool.js` `release`: `c.status === 'I' ? onready(c) : c.close()`). Built: postgres.js gives back a connection whose statement ends after the release (`pool.js:635-642`), so the adapter counts its running calls and destroys instead                                                                                                                                                                                                                                  |
| `destroy()`            | `client.release(true)`: pg-pool removes it and calls `client.end()`; the running query rejects at once (mutex ADR 0023's probe). Built: a backend that runs a statement reads that end only after it, so a busy one also gets `pg_terminate_backend` from another client of the pool | **postgres.js 4.3.0 has no public destroy.** Abort the connection's running calls (postgres.js sends a CancelRequest on a socket of its own, no pool slot), then `SELECT pg_terminate_backend(pg_backend_pid())` on the connection (again while it rejects with 57014, the cancel's late hit), then `release()`. Probed: 4-5 ms, the backend ends, its lock is gone (Decided, point 7). Built: Postgres refuses the statement with 25P02 in a transaction that a failure aborted, so it then runs again behind a `ROLLBACK` (2026-12-27, #11395) |

### `@zukhruf/sql/sqlserver`

```ts
// unchanged: SqlServerQueryable (query, transaction whose work gets a SqlServerQueryable)

/** A pool: runs a statement on any of its connections, and lends one connection to one caller. */
export interface SqlServerDataSource extends SqlServerQueryable {
  /** Waits for a connection of the pool and gives it to the caller alone; an abort while it waits rejects with the reason, and withdraws the wait. */
  reserve(options?: {
    readonly signal?: AbortSignal;
  }): Promise<SqlServerConnection>;
}

/** One connection of the pool for its borrower alone: a SET option, a #temp table made by batch, and EXECUTE AS stay until release. */
export interface SqlServerConnection
  extends SqlServerQueryable, AsyncDisposable {
  // query runs in sp_executesql, as on the data source; stream and transaction run on this connection
  stream(
    sql: string,
    parameters: SqlServerParameters,
    options?: { readonly signal?: AbortSignal },
  ): AsyncGenerator<SqlServerRow, void, undefined>;
  transaction<T>(
    work: (transaction: SqlServerTransaction) => Promise<T>,
    options?: {
      readonly signal?: AbortSignal;
      readonly isolationLevel?: SqlServerIsolationLevel;
    },
  ): Promise<T>;
  /** Sends one ad hoc batch (no parameters, not sp_executesql), and gives the rows of each result set. */
  batch(
    sql: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<readonly (readonly SqlServerRow[])[]>;
  /** Aborts, with a SqlServerConnectionClosedError, when the server or the network ends the session. */
  readonly ended: AbortSignal;
  /**
   * Resets the session (sp_reset_connection, which applies the login
   * settings, XACT_ABORT ON, again), then gives the connection back. A
   * session that the server cannot reset (EXECUTE AS … WITH NO REVERT) is
   * destroyed, not given back: mssql's pool would lend it again (probed).
   * Once; later calls do nothing.
   */
  release(): Promise<void>;
  /** Closes the connection; the pool drops it. Once; after release, nothing. */
  destroy(): void;
  /** release() */
  [Symbol.asyncDispose](): Promise<void>;
}

/** The work's view of a transaction of a connection: the port, and a stream on the session of the transaction. An inner transaction joins it. */
export interface SqlServerTransaction extends SqlServerQueryable {
  stream(
    sql: string,
    parameters: SqlServerParameters,
    options?: { readonly signal?: AbortSignal },
  ): AsyncGenerator<SqlServerRow, void, undefined>;
  transaction<T>(
    work: (transaction: SqlServerTransaction) => Promise<T>,
    options?: {
      readonly signal?: AbortSignal;
      readonly isolationLevel?: SqlServerIsolationLevel;
    },
  ): Promise<T>;
}
```

### `@zukhruf/sql/mssql`

```ts
export class MssqlDataSource implements SqlServerDataSource, AsyncDisposable {
  // was SqlServerDataSource; query, stream, [Symbol.asyncDispose]: unchanged
  transaction<T>(
    work: (transaction: MssqlTransaction) => Promise<T>,
    options?,
  ): Promise<T>;
  /** Takes one connection of the pool for the caller alone; an abort while it waits rejects with the reason. */
  reserve(options?: {
    readonly signal?: AbortSignal;
  }): Promise<SqlServerConnection>;
}

/** Was SqlServerTransaction. A host never makes one: transaction() gives it. */
export class MssqlTransaction implements SqlServerTransaction {}
```

Underneath: the tarn pool of mssql's `ConnectionPool` (`pool.pool`, typed by `@types/mssql`) gives a tedious connection, and an abort withdraws the wait (`PendingOperation.abort`); a pin with mssql's parent contract (`acquire(requester, callback)`, `release()`, `config`, `connected`), as mssql's own `Transaction` implements it (`lib/base/transaction.js` `acquire`), lets today's `send`, `stream` and `OpenTransaction` run unchanged on that one connection. The pin is a subclass of mssql's `ConnectionPool` that never connects, since `@types/mssql` types the parent of a `Request` and a `Transaction` as one. `release()` calls tedious `reset`, then gives the connection back to tarn; it destroys a connection with a call running or a transaction open, or whose reset fails. A call while a transaction of the connection runs is a `TypeError`, as one while a stream is open. This leans on an mssql internal contract (Decided, point 5).

### `@zukhruf/database/postgres`, `/sqlserver`, `/sqlite`, and the root entry

```ts
export class PostgresDatabase<Q extends PostgresQueryable = PostgresQueryable> {
  readonly engine = 'postgres';
  readonly schema: string;
  readonly queryable: Q;
  constructor(
    queryable: Q,
    options: { readonly schema: string; readonly migrate?: boolean },
  );
  transaction<T>(
    work: (transaction: PostgresDatabaseTransaction) => Promise<T>,
    options?: {
      readonly signal?: AbortSignal;
      readonly isolationLevel?: PostgresIsolationLevel;
    },
  ): Promise<T>;
  provision(
    declaration: {
      readonly name: string;
      readonly statements: readonly string[];
    },
    options: { readonly rows: Rows; readonly signal?: AbortSignal },
  ): Promise<void>;
  /** A connection of the pool for the caller alone (sql ADR 0019). Compiles only on a database over a data source. */
  reserve(
    this: PostgresDatabase<PostgresDataSource>,
    options?: { readonly signal?: AbortSignal },
  ): Promise<PostgresConnection>;
}

/** The database that a transaction's work gets: the statements run in the transaction. No store takes it. */
export class PostgresDatabaseTransaction {
  readonly engine = 'postgres';
  readonly schema: string;
  readonly queryable: PostgresQueryable; // the transaction
  constructor(
    transaction: PostgresQueryable,
    options: { readonly schema: string },
  );
}

export class SqlServerDatabase<
  Q extends SqlServerQueryable = SqlServerQueryable,
> {
  // engine, schema, queryable: Q, constructor, provision: as Postgres
  transaction<T>(
    work: (transaction: SqlServerDatabaseTransaction) => Promise<T>,
    options?,
  ): Promise<T>;
  reserve(
    this: SqlServerDatabase<SqlServerDataSource>,
    options?: { readonly signal?: AbortSignal },
  ): Promise<SqlServerConnection>;
}
export class SqlServerDatabaseTransaction {
  readonly engine = 'sqlserver';
  readonly schema: string;
  readonly queryable: SqlServerQueryable;
  constructor(
    transaction: SqlServerQueryable,
    options: { readonly schema: string },
  );
}

export class SqliteDatabase {
  // engine, connection, constructor, provision: unchanged; no reserve (one connection is one session)
  transaction<T>(
    work: (
      transaction: SqliteDatabaseTransaction,
    ) => T extends PromiseLike<unknown> ? never : T,
  ): T;
}
export class SqliteDatabaseTransaction {
  readonly engine = 'sqlite';
  readonly connection: DatabaseSync; // statements run inside the open transaction
}

// root entry
export type Database = SqliteDatabase | PostgresDatabase | SqlServerDatabase;
export type DatabaseTransaction =
  | SqliteDatabaseTransaction
  | PostgresDatabaseTransaction
  | SqlServerDatabaseTransaction;

// Removed: #bound of the three classes; a transaction of a bound database (it joined, database ADR 0003 point 1);
// provision from a bound database (ADR 0003 point 3).
```

Why a store cannot take a transaction's database, with no change to its constructor: each database class has ECMAScript private fields (`#provisions` and `#migrate`; `#provisioned` and kin on SQLite), so TypeScript compares it by its declaration, not by its members. A `PostgresDatabaseTransaction` lacks it, and lacks `transaction`, `provision` and `reserve`. Probed (tsc 7.0.2, models of these types, `~/.claude/scratch/research/sql-database-reserve-probe/types/probe.ts`): `new CheckpointStore(transaction)`, `new ModelCacheStore(transaction, …)`, `new PostgresStore(transaction, …)`, `transaction.reserve()`, `new PostgresStore(databaseOverReservedConnection)`, `databaseOverReservedConnection.reserve()` and an object with the same members but no `#root` are each refused; `new CheckpointStore(new PostgresDatabase(new NodePostgresQueryable(pool), …))` and the same over `PostgresJsReservedQueryable` compile (the class is covariant in `Q`).

## What a reserved connection over a reserved postgres.js connection does

It cannot be asked for. elt builds a `PostgresDatabase` over a connection it reserved itself (`postgres-load.ts` `new PostgresJsQueryable(sql)` over `session.sql.reserve()`). After the split that is `new PostgresDatabase(new PostgresJsReservedQueryable(sql), …)`: a `PostgresDatabase<PostgresJsReservedQueryable>`, on which `reserve` does not compile and which `PostgresStore` does not take. A `PostgresConnection` has no `reserve` either (Go's `Conn` has no `Conn`; Kysely's `Transaction.connection(): never`). Lending the one connection again would put a second borrower's session locks into the load's session, and a holder of one key that waits for another would deadlock (mutex ADR 0049, considered options).

## SQL Server: does the mutex need it?

No. Mutex ADR 0050 runs each lease statement on `database.queryable` (a key is a lease row since mutex ADR 0035, and a statement needs no session of its own). `SqlServerDatabase.reserve` exists for #8850 (deepagents' plan check, which runs no store) and for the concept itself: every leader that lends a connection does it on every engine.

## Errors

| Error                                                                                                                                       | When                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `signal.reason`                                                                                                                             | `reserve` aborted while it waited; the late connection goes back to the pool                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `PostgresConnectionClosedError` / `SqlServerConnectionClosedError`                                                                          | the pool was ended before `reserve`; a call after `release()` or `destroy()` (Go: `ErrConnDone`); the server or the network ended the connection (also `ended.reason`)                                                                                                                                                                                                                                                                                                                                                                                                             |
| the mapped connect errors (`PostgresAuthenticationFailedError`, `PostgresTooManyConnectionsError`, `SqlServerAuthenticationFailedError`, …) | the pool opened a connection for `reserve` and the login failed                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `TypeError`                                                                                                                                 | a second call on a SQL Server connection while a `stream` loop reads (as in a transaction today), or while a transaction of it runs (built); a second `transaction()` on a Postgres connection while one runs, or a second inner one on a Postgres transaction (built 2026-12-27, #11395, [sql ADR 0023](../adr/0023-a-postgres-connection-runs-one-transaction-at-a-time-and-refuses-a-second-one.md)), or a statement beside a running inner one (#11570, [sql ADR 0024](../adr/0024-of-a-postgres-transaction-and-its-inner-ones-only-the-innermost-that-runs-takes-a-call.md)) |
| none                                                                                                                                        | `release()` or `destroy()` twice, or one after the other (pgxpool and postgres.js ignore a second release; pg-pool throws, the adapter does not pass it on)                                                                                                                                                                                                                                                                                                                                                                                                                        |

## Before and after

### zukhruf

| Site                                                                                                                                                                                                                                                           | Before                                                                 | After                                                                                                                                                                                                                                                                                                  |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `packages/sql/src/postgres-js/postgres-js-queryable.ts` (`PostgresJsQueryable`, `inPool`, `onReserved`)                                                                                                                                                        | one class over `Sql \| ReservedSql`, `'reserve' in sql` picks the path | `PostgresJsQueryable(sql: Sql)` with `reserve`; `PostgresJsReservedQueryable(sql: ReservedSql)` with the `onReserved` path; the connection that `reserve` gives reuses `onReserved`                                                                                                                    |
| `packages/sql/src/pg/node-postgres-queryable.ts` (`Borrowed`)                                                                                                                                                                                                  | each call borrows; no lend                                             | `reserve` wraps one `Borrowed` that stays checked out                                                                                                                                                                                                                                                  |
| `packages/sql/src/mssql/sqlserver-data-source.ts`                                                                                                                                                                                                              | no pinned connection; README "no `batch`"                              | `reserve`; `SqlServerConnection` with `batch`; README's decision is narrowed to the data source and its transactions                                                                                                                                                                                   |
| `packages/database/src/{postgres,sqlserver,sqlite}/*-database.ts` (`#bound`)                                                                                                                                                                                   | `#bound` gives the same class                                          | `transaction` builds the `…DatabaseTransaction` class; `PostgresDatabase<Q>`, `SqlServerDatabase<Q>`, `reserve`                                                                                                                                                                                        |
| `packages/checkpoint/src/engines.ts` (`Write`)                                                                                                                                                                                                                 | `Write<E> = (transaction: Engines[E]) => …`                            | a `Transactions` map (`postgres: PostgresDatabaseTransaction`, …); `Write<E> = (transaction: Transactions[E]) => …`; the driver's `transaction`, `fence`, `write` and `save` take `Transactions[E]` (`CheckpointDriver` of `drivers/checkpoint-driver.ts`). `CheckpointStore`'s constructor: no change |
| `ModelCacheStore` (`packages/model-middleware/src/store.ts`), `Collection` (`packages/embeddings/src/collection.ts`), `EventDetector` and `Templates` (`packages/information-filtering/event-detection/src/`), `DecisionService` (`packages/vector-decisions`) | take `Database`, `SqliteDatabase`                                      | no change (they name the root class; probed above). None of them calls `transaction` or `provision` on a transaction's database (`git grep "\.provision\("` and `"\.transaction\("` in their `src`: every call is on the root)                                                                         |
| mutex `PostgresStore` (#9184, ADR 0049)                                                                                                                                                                                                                        | own `PostgresSession` port, `connect()`                                | `PostgresDatabase<PostgresDataSource>`; `reserve({ signal })` per key; `destroy()` after a cancel, a failed release or a lost lease; `release()` after unlock and RESET; `ended` loses the lease                                                                                                       |
| mutex test subject `src/testing/subjects/postgres.ts` (`sessionControl.silentlyReconnecting`)                                                                                                                                                                  | a `PostgresSession` that reconnects by itself                          | a test `PostgresDataSource` whose `reserve` gives that connection                                                                                                                                                                                                                                      |
| mutex `SqlServerStore` (#9184, ADR 0050)                                                                                                                                                                                                                       | —                                                                      | uses no `reserve`                                                                                                                                                                                                                                                                                      |
| sql and database README, `etc/*.api.md`; the status notes of sql ADRs 0002, 0012, 0013 and 0014 and database ADRs 0001, 0002 and 0003 (landed with this paper)                                                                                                 | —                                                                      | in the same change                                                                                                                                                                                                                                                                                     |

### elt (at f2037ca3)

| Site                                                                                                                                                                                                                                                  | Before                                                       | After                                                                                                                                |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------ |
| `PostgresLoad`'s constructor in `packages/destinations/postgresql/src/postgres-load.ts`                                                                                                                                                               | `new PostgresJsQueryable(sql)` over the load's `ReservedSql` | `new PostgresJsReservedQueryable(sql)` (a migration can prove it only from the type: logged when the argument's type is not visible) |
| `postgresSession` of `packages/destinations/postgresql/src/postgres-checkpoint-session.ts`                                                                                                                                                            | `new PostgresJsQueryable(sql)` over `postgres.Sql`           | no change                                                                                                                            |
| `PostgresDestination.load` and `PostgresDestination.checkpoints` of `postgres-destination.ts`, `ComputedDataset.refresh` of `computed-dataset.ts`; sqlserver and sqlite destinations; `Automations.run` of `apps/proactive/src/engine/automations.ts` | `new CheckpointStore(new …Database(…))`                      | no change                                                                                                                            |
| the writes of a commit (the two `checkpoint` writes of `SqlServerWriter.prepare` in `sql-server-writer.ts` destructure `{ queryable }`; the Postgres and SQLite writes ignore the argument)                                                           | get the root's type                                          | get `…DatabaseTransaction`, which has `queryable` and `connection`: no source change                                                 |

### deepagents (at b13517c3)

| Site                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Before                                                                                           | After                                                                                                                                                                                                                                                                      |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/text2sql/src/lib/adapters/sqlserver/sqlserver-plan.ts` (`SqlServerSession`, `SqlServerPrincipal.session()`, `SqlServerPlan#compile`; #8850, #7829)                                                                                                                                                                                                                                                                                           | its own session port over mssql (the last mssql import, in `sqlserver-plan.integration.test.ts`) | `principal.session()` gives `dataSource.reserve()`; `session.batch(sql)` becomes `connection.batch(sql)` and reads `.flat()`; `await using` releases, and the reset ends the NO REVERT session (probed: error 596, the connection ends). #8850 and #7829's last step close |
| mutex sites `host` of `packages/eve/src/channel/deepagents-channel.ts`, `SessionMirror.open` of `eve/src/mirror/session-mirror.ts`, `PostgresAccountStore.open` of `providers/src/postgres-account-store.ts`                                                                                                                                                                                                                                           | `connect: () => pool.connect()`                                                                  | #9184's paper (no direct use of `reserve`)                                                                                                                                                                                                                                 |
| `NodePostgresQueryable` sites (11 in `packages/*`, 7 demos)                                                                                                                                                                                                                                                                                                                                                                                            | over `pg.Pool`                                                                                   | no change                                                                                                                                                                                                                                                                  |
| LISTEN connections `SessionMirror.subscribe` of `packages/eve/src/mirror/session-mirror.ts`, `waitForMailbox` of `eveTeamControl` in `eve/src/team/eve-team-control.ts`, `PostgresNotifyChangeSource#openListener` of `context/src/lib/stream/postgres-notify-change-source.ts`; BEGIN/COMMIT helpers `transaction` of `eve/src/schedules/postgres-schedule-provider.ts`, `PostgresFs#useTransaction` of `text2sql/src/lib/fs/postgres/postgres-fs.ts` | `pool.connect()` by hand                                                                         | not in scope: LISTEN needs notification events the port does not have; the two helpers are `queryable.transaction` already. One line in Open                                                                                                                               |

datahub, semantic-layer: no `@zukhruf/database` or `@zukhruf/sql/postgres` use besides the mutex sites of #9184 (the mutex paper's caller list). No other repo under `~/Desktop/experiments` or `~/Desktop/January` uses `@zukhruf/database`, `NodePostgresQueryable` or `PostgresJsQueryable` (`git grep -l` per repo: elt 24 files, zukhruf 60, deepagents 41, others 0).

## Migration (`@zukhruf/nx`, deterministic part)

- `new PostgresJsQueryable(x)` where the checker types `x` as `postgres.ReservedSql` → `new PostgresJsReservedQueryable(x)`, import added. Any other `x` with a reserved type: logged.
- A type annotation `PostgresDatabase` / `SqlServerDatabase` / `SqliteDatabase` on the parameter of a `transaction(work)` callback or of a `Write<…>` → the `…DatabaseTransaction` type. Logged otherwise.
- Whether elt and deepagents have `@zukhruf/nx`: **unverified** (deepagents had the checkpoint migration; elt not checked).

## Decided

Ezz gave his go on 2026-12-18 in session a9043e99 ("Go, as shown"). Each of the ten open points takes the paper's recommendation:

1. **The names are `PostgresDataSource`, `PostgresConnection` and `SqlServerConnection` ([sql ADR 0019](../adr/0019-a-data-source-lends-one-connection-with-reserve-which-the-borrower-releases-or-destroys.md), points 1 and 4).** They follow .NET, where `DbDataSource.OpenConnection` gives a `DbConnection` (Npgsql's `NpgsqlDataSource`), and the sibling class `SqlServerDataSource`. "Session" stays out of the names: it is zukhruf's own word (sql ADR 0002), and the mutex paper's sketch `PostgresPool` + `PostgresSession` is not taken.
2. **A transaction's database is `PostgresDatabaseTransaction`, `SqlServerDatabaseTransaction` or `SqliteDatabaseTransaction`, under the union `DatabaseTransaction` ([database ADR 0004](../../../database/docs/adr/0004-a-database-over-a-data-source-reserves-a-connection-and-a-transaction-gives-its-work-a-database-of-its-own-type.md), point 2).** The name is the role plus the thing, as Prisma's `TransactionClient`; Kysely's and Drizzle's shorter `Transaction` would clash with the class `SqlServerTransaction` of `@zukhruf/sql/mssql`.
3. **A Postgres `release()` gives the connection back as it is (sql ADR 0019, point 3).** pg, postgres.js 4.3.0, pgxpool v5.11.0 and Go do the same, and destroy a connection that is busy or in a transaction; the borrower that changed the session destroys it. Npgsql's reset is not taken: pg and postgres.js cannot prepend it to the next use, so it would cost a round trip per release, and `DISCARD ALL` would drop postgres.js's prepared statements.
4. **A SQL Server `release()` resets the session (sql ADR 0019, point 4).** The protocol has a reset (tedious `reset`), SqlClient resets every pooled connection, and mssql resets nothing, so a `SET` from `batch` would reach the next borrower (probed). The reset is not opt-in, as Kysely's `resetConnectionsOnRelease` is.
5. **The SQL Server pin runs on mssql's internal parent contract (sql ADR 0019, point 4 and Consequences),** as mssql's own `Transaction` does, with a test that pins it to the mssql range of the peer dependency (probed on mssql 12.8.5: requests and a `Transaction` run on the pinned SPID). Tedious requests on the pinned connection are not taken: they would double `send`, `stream` and the type table.
6. **`batch` exists only on a reserved SQL Server connection (sql ADR 0019, point 6).** The README's reason for "no `batch`", a `#temp` table from a batch that reaches the next borrower, does not hold for a connection that resets at release. It gives one array of rows per result set, as mssql's `recordsets`.
7. **postgres.js destroys by `pg_terminate_backend(pg_backend_pid())` (sql ADR 0019, point 3),** as the paper recommends (probed: no extra pool slot, 4-5 ms, lock and backend gone, also when the grant came just before the cancel). It needs the role to signal its own backend, which Postgres allows a role on its own backends (probed 2026-12-18 on postgres:18-alpine: a LOGIN role with NOSUPERUSER, NOINHERIT and no pg_signal_backend ran `pg_advisory_lock(42); pg_terminate_backend(pg_backend_pid())`; its connection ended and no advisory lock and no session of the role remained). Behind PgBouncer in transaction mode a session lock does not hold anyway.
8. **On postgres.js, `ended` aborts only at the next call that finds the connection closed (sql ADR 0019, Consequences).** postgres.js 4.3.0 gives no event for one reserved connection; the mutex heartbeat then loses the lease within one interval. A `closed` promise on `ReservedSql` would be an upstream ask, mentioned here once and not filed.
9. **A transaction's database has no `transaction` and no `provision` (database ADR 0004, points 2 and 5).** No caller uses either (the grep of the table above). A nested unit joins with `transaction.queryable.transaction(…)`, which sql ADR 0013 defines; Kysely types `Transaction.transaction()` as `never`.
10. **`PostgresJsQueryable` splits into `PostgresJsQueryable` over the pool and `PostgresJsReservedQueryable` over a reserved connection (sql ADR 0019, point 2),** against [sql ADR 0014](../adr/0014-postgres-js-queryable-takes-a-reserved-connection-and-runs-each-statement-with-parameters-prepared.md)'s rejected "second class over `ReservedSql`": the two classes now differ in what they can do (one lends), which ADR 0014 did not have to weigh.

## Open

- LISTEN on a reserved connection (deepagents' three listener sites destroy their connection because "a pooled connection must not keep listening"): a notification port is a separate concept; not in this paper.
- The vanished-holder case on Postgres (mutex paper, Open) is unchanged.
- **Probed 2026-12-18 (SQL Server 2025, mssql 12.8.5, pool max 1, validateConnection 'socket'):** after `EXECUTE AS LOGIN = 'probe' WITH NO REVERT` (an ad hoc batch), tedious's `reset` failed with "Cannot continue the execution because the session is in the kill state" while the connection stayed `LoggedIn` and not closed; after `pool.release`, the next request got the same dead connection and failed with "socket hang up". So mssql's pool does not drop it: `release()` destroys a connection whose reset fails.
