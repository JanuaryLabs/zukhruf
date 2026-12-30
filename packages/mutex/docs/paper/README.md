# The database lock stores over a database that the host built

> **Design, accepted 2026-12-18 (#9184); built on 2026-12-18 in 1e9bd939, with ADR 0052's migration `move-mutex-database-stores-to-database` of `@zukhruf/nx` 0.8.670.** This paper applies [root ADR 0016](../../../../docs/adr/0016-a-store-is-one-class-for-each-concept-over-a-database-that-the-host-builds-once.md) to the two lock stores of `@zukhruf/mutex` that keep objects in a database: `PostgresStore` and `SqlServerStore`. Its decisions are ADRs 0048 to 0052, which Ezz accepted on 2026-12-18 in session a9043e99 ("Go, as proposed"); the section [Decided](#decided) has his rulings.

Each store takes a `PostgresDatabase` or a `SqlServerDatabase` of [`@zukhruf/database`](../../../database/README.md) that the host built once, and two or three numbers. The constructor runs no query. The first `acquire`, `tryAcquire` or `isHeld` provisions the store's sequence (and on SQL Server its lease table) with rows `'keep'`. `install`, `open`, `connect`, `schema` and the session types of the store go.

```ts
import pg from 'pg';

import { PostgresDatabase } from '@zukhruf/database/postgres';
import { Mutex } from '@zukhruf/mutex';
import { PostgresStore } from '@zukhruf/mutex/postgres';
import { NodePostgresQueryable } from '@zukhruf/sql/pg';

const pool = new pg.Pool({ connectionString, keepAlive: true });
const database = new PostgresDatabase(new NodePostgresQueryable(pool), {
  schema: 'public',
});
const mutex = new Mutex(
  new PostgresStore(database, { heartbeatInterval: 5_000, clock: globalThis }),
);

// The first acquire makes public.zukhruf_mutex_tokens (or only checks it with
// migrate: false), takes a session of the pool for the key, and waits.
await mutex.acquire('nightly-report', async (lease) => {
  await writeReport(lease.token);
});
```

```ts
import { SqlServerDatabase } from '@zukhruf/database/sqlserver';
import { SqlServerStore } from '@zukhruf/mutex/sqlserver';
import { MssqlDataSource } from '@zukhruf/sql/mssql';

await using source = new MssqlDataSource({ connectionString });
const database = new SqlServerDatabase(source, { schema: 'dbo' });
const store = new SqlServerStore(database, {
  heartbeatInterval: 10_000,
  clock: globalThis,
}); // leaseDuration: 30,000 by default
```

## Decisions

- [ADR 0048](../adr/0048-a-database-lock-store-takes-a-database-that-the-host-built-and-provisions-its-objects-at-its-first-operation.md): a database lock store takes a database that the host built, and provisions its objects at its first operation.
- [ADR 0049](../adr/0049-a-postgres-lock-store-takes-the-session-of-each-key-from-its-database.md): a Postgres lock store takes the session of each key from its database. It needs `PostgresDatabase.reserve()`: `@zukhruf/sql` has `reserve()` since 7288ebfb, and `@zukhruf/database` has `PostgresDatabase<Q>.reserve(this: PostgresDatabase<PostgresDataSource>)` and `SqlServerDatabase`'s since 75811d69 (#9192).
- [ADR 0050](../adr/0050-a-sql-server-lock-store-runs-each-statement-on-the-queryable-of-its-database.md): a SQL Server lock store runs each statement on the queryable of its database. Its session port goes, as #8196 asks.
- [ADR 0051](../adr/0051-mysqlstore-mariadbstore-and-sqlitestore-stay-outside-zukhruf-database.md): `MysqlStore`, `MariadbStore` and `SqliteStore` stay outside `@zukhruf/database`.
- [ADR 0052](../adr/0052-hosts-move-with-a-migration-of-zukhruf-nx-that-rewrites-each-call-it-can-prove-and-logs-the-rest.md): hosts move with a migration of `@zukhruf/nx` that rewrites each call it can prove, and logs the rest.

| Decision                                                        | Precedent                                                                                                                                                                             | Whose                                                     |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| The store takes the host's database object, not a connect       | DistributedLock `new PostgresDistributedLock(key, DbDataSource)`; pglock `New(db *sql.DB)`; ShedLock `new JdbcTemplateLockProvider(DataSource)`; River `riverpgxv5.New(pool)`         | Ezz (root ADR 0016)                                       |
| The objects come at the first operation, rows `'keep'`          | Root ADR 0016, point 3; database ADR 0002                                                                                                                                             | Ezz                                                       |
| Postgres keeps a session-level advisory lock on its own session | golang-migrate takes `db.Conn(ctx)` from the host's `*sql.DB` for `pg_advisory_lock`; DistributedLock opens one connection of the data source per lock (session scope is its default) | The session; mutex ADR 0022 stands                        |
| The database gives the session                                  | Go `DB.Conn`, postgres.js `sql.reserve()`, pg `pool.connect()`, .NET `DbDataSource`                                                                                                   | Root ADR 0016, Consequences; Ezz, 2026-12-18 (Decided, 2) |
| SQL Server runs each lease statement on any connection          | ShedLock, pglock and River's leader table run each lease statement on the host's pool                                                                                                 | The session; mutex ADR 0047 already allows it             |
| Two classes named by engine, one for each mechanism             | DistributedLock names its locks by engine (`PostgresDistributedLock`, `SqlDistributedLock`); ShedLock has one class for every engine, because it has one mechanism                    | Ezz, 2026-12-18 (Decided, 1)                              |
| A migration that rewrites what the syntax proves                | `@zukhruf/nx` `move-vite-hmr-options-to-ws`; checkpoint ADR 0022                                                                                                                      | Ezz asked for a migration; the scope is the session's     |

## Today

| Store            | How a host gets one                                                                                                                                           | Objects (declaration name)                                                                                                                              | Sessions                                                                                                                                                       |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PostgresStore`  | `await PostgresStore.install(queryable, { schema })` at deploy, then `await PostgresStore.open({ connect, schema, heartbeatInterval, clock, signal })`        | `<schema>.zukhruf_mutex_tokens` (`CREATE SEQUENCE … AS bigint CACHE 1`), `'@zukhruf/mutex/postgres-store'`, ledger in `<schema>`                        | `connect()` gives a `PostgresSession` (a pg `PoolClient` fits): one for each held or waited key, one for each `isHeld`, one for the check of `open` (ADR 0022) |
| `SqlServerStore` | `await SqlServerStore.install(queryable, { schema })`, then `await SqlServerStore.open({ connect, schema, heartbeatInterval, leaseDuration, clock, signal })` | `<schema>.zukhruf_mutex_leases` (5 columns, ADR 0035) and `<schema>.zukhruf_mutex_tokens` (`START WITH 1 NO CACHE`), `'@zukhruf/mutex/sqlserver-store'` | `connect()` gives a `SqlServerSession` for each statement, which the store closes after it (ADR 0035, 0047)                                                    |

Code: `PostgresStore.install` and `PostgresStore.open` of `src/lock-stores/postgres/postgres-store.ts`; `SqlServerStore.install`, `SqlServerStore.open` and `#run` of `src/lock-stores/sqlserver/sqlserver-store.ts`; `SessionLockStore` of `src/lock-stores/session/session-lock-store.ts`.

Three facts shape the design:

1. **A Postgres key needs a session of its own while it is held or waited for.** A session-level advisory lock ends with its session, and Postgres grants a lock again to a session that already holds it (ADR 0022). A cancel destroys the waiting session (ADR 0023). `@zukhruf/sql`'s `PostgresQueryable` has only `query` and `transaction`, and `PostgresDatabase` gives only that queryable: neither can give a session for the caller alone (`postgres-queryable.ts`, `postgres-database.ts` of their packages).
2. **A SQL Server key needs no session.** Since ADR 0035 a key is a lease row, and each statement runs on a session that the store closes right after. Every host of the store already hands it a pool: datahub, semantic-layer and mutex's own test subject wrap `MssqlDataSource.query` in a session whose `on` and `close` do nothing (the `connect` of `WriterLockStore` in datahub `apps/backend/src/server.ts` and in semantic-layer `apps/server/src/warehouse/writer.ts`, `Sessions` of `src/testing/subjects/sqlserver.ts`).
3. **A host wraps the store because `open` is async.** datahub and semantic-layer each write a `WriterLockStore` that runs `install` and `open` in a `pMemoize` at the first acquire, so that a warehouse that cannot be reached at start fails an acquire, which the leader selector tries again. deepagents' channel does the same with `pMemoize` (`host` of `packages/eve/src/channel/deepagents-channel.ts`). A constructor that runs no query, and a provision that is not kept when it rejects, remove all three.

## Signatures

```ts
// @zukhruf/mutex/postgres
import type { Clock } from '@zukhruf/async';
import type { PostgresDatabase } from '@zukhruf/database/postgres';

export class PostgresStore implements LockStore {
  /** Runs no query. */
  constructor(
    database: PostgresDatabase,
    options: {
      /**
       * Milliseconds between two heartbeats of a holder, and the time limit of
       * each heartbeat: the longest time that a holder can work after its
       * session ended, before its signal aborts.
       */
      readonly heartbeatInterval: number;
      readonly clock: Clock;
    },
  );
  // Each verb first provisions the sequence, with rows 'keep' (ADR 0048).
  acquire(key: string, options?: AcquireOptions): Promise<LockHandle>;
  tryAcquire(key: string): Promise<LockHandle | undefined>;
  isHeld(key: string): Promise<boolean>;
}
```

```ts
// @zukhruf/mutex/sqlserver
import type { Clock } from '@zukhruf/async';
import type { SqlServerDatabase } from '@zukhruf/database/sqlserver';

export class SqlServerStore implements LockStore {
  /**
   * Runs no query. Throws RangeError when leaseDuration is not larger than two
   * heartbeat intervals.
   */
  constructor(
    database: SqlServerDatabase,
    options: {
      /** Milliseconds between two renewals of a holder, and between two tries of a waiter. */
      readonly heartbeatInterval: number;
      /** Milliseconds after its last renewal, on the server's clock, at which a lease ends. Default: 30,000. */
      readonly leaseDuration?: number;
      readonly clock: Clock;
    },
  );
  acquire(key: string, options?: AcquireOptions): Promise<LockHandle>;
  tryAcquire(key: string): Promise<LockHandle | undefined>;
  isHeld(key: string): Promise<boolean>;
}

// Removed: PostgresStore.install, PostgresStore.open, SqlServerStore.install,
// SqlServerStore.open, PostgresSession, PostgresStoreOptions,
// SqlServerSession, SqlServerStoreOptions, and the options connect, schema
// and signal. PostgresStore no longer extends SessionLockStore in its public
// type: it implements LockStore, and builds a SessionLockStore inside.
// Unchanged: MysqlStore, MariadbStore, SqliteStore (ADR 0051).
```

What ADR 0049 needs from `@zukhruf/sql` and `@zukhruf/database` is decided in sql ADR 0019 and database ADR 0004 (#9192; [their paper](../../../sql/docs/paper/README.md)): a `PostgresDataSource` lends a `PostgresConnection` with `reserve({ signal })` (`ended`, `release()`, `destroy()`), and `PostgresDatabase<Q>.reserve` compiles only on a `PostgresDatabase<PostgresDataSource>`. A transaction's work gets a `PostgresDatabaseTransaction`, which has no `reserve` and which no store takes. So the store's database is a `PostgresDatabase<PostgresDataSource>`.

## What each call does

| Call                                          | What happens underneath                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `new PostgresStore(database, options)`        | Nothing runs. The store writes its statements with `database.schema`: `nextval('"<schema>".zukhruf_mutex_tokens'::regclass)`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `new SqlServerStore(database, options)`       | Nothing runs. A `leaseDuration` that is not larger than `2 × heartbeatInterval` throws `RangeError` here, as `open` threw it before it connected. The four statements get `[<schema>].zukhruf_mutex_leases` and `[<schema>].zukhruf_mutex_tokens`.                                                                                                                                                                                                                                                                                                                                                                         |
| the first `acquire`, `tryAcquire` or `isHeld` | `await database.provision({ name: '@zukhruf/mutex/postgres-store', statements }, { rows: 'keep', signal })` (or `…/sqlserver-store`). The name and the statement text are those of 0.8.x, so a database where `install` ran has the same ledger rows and nothing runs but the check. With `migrate` (the default), schema-drift's `apply` makes or repairs the objects under its lock and keeps the sequence's value; with `migrate: false`, `check` throws `SchemaDriftError`. A rejected provision is not kept: the next operation runs it again. `tryAcquire` and `isHeld` take no signal, so their provision has none. |
| a later verb                                  | The provision is settled: no query.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `PostgresStore#acquire(key)`                  | The callers of `key` in this process line up in memory (as now). The first takes `await database.reserve({ signal })`, sets `statement_timeout = 0; lock_timeout = 0`, waits in `pg_advisory_lock`, mints `nextval`, and holds: a heartbeat asks `pg_locks` each interval, and `session.ended` loses the lease at once. A cancel destroys the waiting session (ADR 0023). A release unlocks, resets the timeouts, and releases the session to the pool.                                                                                                                                                                    |
| `PostgresStore#isHeld(key)`                   | One `query` on `database.queryable`: any session reads `pg_locks` (the query filters by the database, not by the session). Today it takes a session of its own from `connect`, so the pool needed one more slot (ADR 0022, Consequences).                                                                                                                                                                                                                                                                                                                                                                                  |
| `SqlServerStore#acquire(key)`                 | The grant statement on `database.queryable.query`, each `heartbeatInterval` until it grants. The clock is read right before the call, so the borrow of a pooled connection, and a login, count in the lease: the holder stops before the server ends the lease (ADR 0047's argument, unchanged). A renewal that succeeds counts from the time that it read for its deadline, just before its own call.                                                                                                                                                                                                                     |
| `SqlServerStore#isHeld(key)`                  | The held statement on `database.queryable`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |

## The objects, and when they come

| Engine     | Objects                                                                                      | When                                                                | Rows                                                                                           |
| ---------- | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Postgres   | `<schema>.zukhruf_mutex_tokens`; the ledger `<schema>.zukhruf_schema_drift` (the database's) | the store's first verb, once for each declaration name per database | `'keep'`: a stale sequence is rebuilt with its value, so a token never goes back (ADR 0043, 3) |
| SQL Server | `<schema>.zukhruf_mutex_leases`, `<schema>.zukhruf_mutex_tokens`; the ledger                 | the same                                                            | `'keep'`                                                                                       |

The role of the app needs, at the first verb, what `install` needed at deploy (`CREATE` on the schema) unless the host builds the database with `migrate: false`. Root ADR 0016 measured that no host opens a store with a login that may not make tables. A host that keeps DDL at deploy builds a database over an admin connection there and runs one `isHeld`; its app builds its database with `migrate: false`.

## Errors

| Error                                                                                                    | When                                                                                         | Change                                                                                                                    |
| -------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `SchemaDriftError` of `@zukhruf/schema-drift`                                                            | The first verb, on a database built with `migrate: false` whose objects are missing or stale | From `open` to the first verb. A `Mutex`, a `LeaderSelector` or an election sees it as a failed acquire, and tries again. |
| `RangeError`                                                                                             | `new SqlServerStore` with `leaseDuration ≤ 2 × heartbeatInterval`                            | From `open` to the constructor, synchronous                                                                               |
| `LeaseLostError` (`lease.signal.reason`)                                                                 | A lost session (Postgres) or no renewal within the lease (SQL Server)                        | None                                                                                                                      |
| The error classes of `@zukhruf/sql` (`PostgresConnectionClosedError`, `SqlServerError` and its kinds, …) | A connection or a statement failed                                                           | Was the raw driver error on Postgres (the store calls `pg` through its own port). Now the adapters map it. Part of #4905. |
| `TypeError` of `@zukhruf/database`                                                                       | Two stores give one declaration name with other statements                                   | New, and cannot happen: the statements depend only on `database.schema`, which is one per database.                       |

## Before and after

### zukhruf

| Site                                                                                                                                                                                                                                                | Before                                                                                                               | After                                                                                                                                                                                   |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `installAt`, `storeOn` of `src/testing/subjects/postgres.ts`                                                                                                                                                                                        | `PostgresStore.install(new NodePostgresQueryable(pool))`; `PostgresStore.open({ connect: () => pool.connect(), … })` | The install goes; `new PostgresStore(new PostgresDatabase(new NodePostgresQueryable(pool), { schema: 'public' }), { heartbeatInterval, clock })`. By hand.                              |
| `sessionControl.silentlyReconnecting` of `postgres.ts`                                                                                                                                                                                              | Hands `open` a `PostgresSession` that reconnects by itself                                                           | A `PostgresDataSource` of the test whose `reserve` gives that `PostgresConnection`. By hand.                                                                                            |
| `poolControl.pooled` of `postgres.ts`                                                                                                                                                                                                               | `max: size` pool; `connect` from it                                                                                  | The same pool under the database. `isHeld` no longer takes a slot of its own, so the pool tests count one fewer.                                                                        |
| `Sessions`, `installOn` of `src/testing/subjects/sqlserver.ts`                                                                                                                                                                                      | A `SqlServerSession` over `MssqlDataSource.query` with no-op `on` and `close`; `SqlServerStore.install(source)`      | `new SqlServerStore(new SqlServerDatabase(source, { schema: 'dbo' }), …)`; the session wrapper goes; the closed phase becomes a data source that refuses (#6760). By hand.              |
| `src/lock-stores/{postgres,sqlserver}/*.test.ts`                                                                                                                                                                                                    | The `install`/`open` tests of ADR 0043                                                                               | The same claims at the first verb: "the first acquire on a database built with `migrate: false` where nothing was made throws `SchemaDriftError` …".                                    |
| `packages/eslint/src/island/no-runtime-ddl.ts` (`isInstall`, `isInInstall`) and its test                                                                                                                                                            | The `install` exemption                                                                                              | Removed in de8811d7 (root ADR 0016, Consequences). The rule still reports every former `install` shape, `PostgresStore.install` included; its test of them went on 2026-12-30 (#11984). |
| `packages/eslint/src/class-shape/no-static-method.test.ts`                                                                                                                                                                                          | A sample `export class PostgresStore { static async open … }`                                                        | No change: a sample text.                                                                                                                                                               |
| mutex `README.md`, `CONTEXT.md` (Install, Lease row, Session), `docs/stores/postgres-store.md`, `sqlserver-store.md`, `docs/concepts/*.md`, `etc/mutex.{postgres,sqlserver}.api.md`; `packages/schema-drift/README.md`, `packages/eslint/README.md` | `install` and `open`                                                                                                 | The new calls, in the same change.                                                                                                                                                      |

### deepagents (at b13517c3)

| Site                                                                                                            | Before                                                                                                                                                                                | After                                                                                                                                                                                                                           |
| --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PostgresStore.open` in `host` of `packages/eve/src/channel/deepagents-channel.ts`                              | `PostgresStore.open({ connect: () => options.pool.connect(), schema: options.schema ?? 'public', heartbeatInterval: 5_000, clock: globalThis })` in a `Promise.all` inside `pMemoize` | `new PostgresStore(new PostgresDatabase(new NodePostgresQueryable(options.pool), { schema: options.schema ?? 'public' }), { heartbeatInterval: 5_000, clock: globalThis })`. The `pMemoize` stays for the mirror.               |
| `PostgresStore.open` in `SessionMirror.open` of `packages/eve/src/mirror/session-mirror.ts`                     | `await PostgresStore.open({ connect: () => pool.connect(), schema, … })`                                                                                                              | `new PostgresStore(new PostgresDatabase(new NodePostgresQueryable(pool), { schema }), { … })`. The doc comments of `SessionMirror.declaration` and of `DeepagentsChannelOptions.pool` (`deepagents-channel.ts`) change by hand. |
| `PostgresStore.install` in `PostgresAccountStore.install` of `packages/providers/src/postgres-account-store.ts` | `await PostgresStore.install(queryable, { schema })` in the account store's own `install`                                                                                             | Removed.                                                                                                                                                                                                                        |
| `PostgresStore.open` in `PostgresAccountStore.open` of `postgres-account-store.ts`                              | `await PostgresStore.open({ connect: () => pool.connect(), schema: database.schema, … })`                                                                                             | `new PostgresStore(new PostgresDatabase(new NodePostgresQueryable(pool), { schema: database.schema }), { … })`. `database` there is deepagents' own `PostgresStoreDatabase`, not `@zukhruf/database`'s (logged).                |
| `mirrorPool` of `packages/eve/test/mirror-host.ts`, and `setup.ts` of the 7 demos `demo/zukhruf-*/`             | `await PostgresStore.install(queryable)`                                                                                                                                              | Removed. The import goes when nothing else uses it.                                                                                                                                                                             |
| `packages/eve/README.md` (`SessionMirror.declaration` and the channel's `pool`); eve ADR 0006                   | "runs `PostgresStore.install`"                                                                                                                                                        | By hand, with deepagents' own move to `@zukhruf/database` (#9065).                                                                                                                                                              |

### datahub (at 3e7e97e1)

| Site                                              | Before                                                                                                                                                                                                                                                                                                               | After                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `WriterLockStore` of `apps/backend/src/server.ts` | `class WriterLockStore implements LockStore` with `pMemoize(async () => { await SqlServerStore.install(writerDataSource); return SqlServerStore.open({ connect: async () => ({ query: …writerDataSource.query…, on: () => undefined, close: () => undefined }), heartbeatInterval: 10_000, clock: globalThis }); })` | `new Mutex(new SqlServerStore(new SqlServerDatabase(writerDataSource, { schema: 'dbo' }), { heartbeatInterval: 10_000, clock: globalThis }))`; the wrapper class goes. The file already binds `SqlServerDatabase` from `@eltjs/sdk-microsoft-sql-server`, so the import is aliased. The migration rewrites the `install`/`open`; the wrapper goes by hand (logged). datahub has no `@zukhruf/nx`, so a datahub backlog item covers this site (#9193; Decided, 4). |

### semantic-layer (at 679fb1c)

| Site                                                       | Before                                                                                                                                     | After                                                                                                                                                                                           |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `WriterLockStore` of `apps/server/src/warehouse/writer.ts` | The same `WriterLockStore` as datahub's, over `this.#dataSource`                                                                           | `new SqlServerStore(new SqlServerDatabase(dataSource, { schema: 'dbo' }), { … })`; the wrapper goes by hand (logged).                                                                           |
| `writerLeaseHeld` of `apps/server/src/server.test.ts`      | `SqlServerStore.open({ connect: … admin.query … })` and `catch (SchemaDriftError) → undefined` ("undefined until the lock table is there") | `new SqlServerStore(new SqlServerDatabase(admin, { schema: 'dbo', migrate: false }), …).isHeld(…)` in the same `try`. Without `migrate: false` the read would make the table. By hand (logged). |

### Not callers

`SqliteStore` of `@zukhruf/mutex/sqlite` (`BacklogSearch` of agent-backlog `packages/search/src/backlog-search.ts`, `OutputFolder` of sdk-it `packages/vite/src/output-folder.ts`, deepagents `packages/providers/src/{claude,codex}/local-credentials.ts`) does not change (ADR 0051). No repo outside zukhruf imports `MysqlStore` or `MariadbStore`. elt names `@zukhruf/mutex/sqlserver` only in a considered option of its sqlserver destination ADR 0009. `packages/single-flight` and `apps/reservation-app` use `SocketStore` and `TicketQueueFileStore`.

## The map of the migration

`move-mutex-database-stores-to-database`, a migration of `@zukhruf/nx` 0.8.670 (ADR 0052). It reads each `.ts`, `.mts` and `.tsx` file that git does not ignore, outside `node_modules` and `dist`, that imports `@zukhruf/mutex/postgres` or `@zukhruf/mutex/sqlserver`, with the TypeScript compiler API, and rewrites with `applyChangesToString` (`moveMutexDatabaseStoresToDatabase` of `packages/nx/src/migrations/update-0-8-670/move-mutex-database-stores-to-database.ts`, on `rewriteTypeScript` of `typescript-rewrite/rewrite-typescript.ts`).

It rewrites an `open` only where its promise settles: the `open` is awaited, returned from an async function, or in the array of a `Promise.all` that is awaited or returned from an async function (`settled` of the migration). Each `open` row below takes no other option than the ones it names.

| Form in the host's code                                                                                                                                                                                                                         | Rewritten to                                                                                                                                                          | Imports it adds                                                                                      |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| The statement `await PostgresStore.install(…);` or `await SqlServerStore.install(…);`, whose arguments run no call                                                                                                                              | Removed                                                                                                                                                               | —                                                                                                    |
| `PostgresStore.open({ connect: () => P.connect(), schema: S, heartbeatInterval: H, clock: C })`, awaited or returned as above                                                                                                                   | `new PostgresStore(new PostgresDatabase(new NodePostgresQueryable(P), { schema: S }), { heartbeatInterval: H, clock: C })`; no `schema`: `'public'`; the `await` goes | `PostgresDatabase` from `@zukhruf/database/postgres`; `NodePostgresQueryable` from `@zukhruf/sql/pg` |
| `SqlServerStore.open({ connect: async () => ({ query: async (t, p) => [...(await D.query(t, p))], on: () => undefined, close: () => undefined }), schema: S, heartbeatInterval: H, leaseDuration: L, clock: C })`, awaited or returned as above | `new SqlServerStore(new SqlServerDatabase(D, { schema: S }), { heartbeatInterval: H, leaseDuration: L, clock: C })`; no `schema`: `'dbo'`; the `await` goes           | `SqlServerDatabase` from `@zukhruf/database/sqlserver`                                               |
| A name that the file already binds (datahub's `SqlServerDatabase`)                                                                                                                                                                              | The import is aliased (`SqlServerDatabase as ZukhrufSqlServerDatabase`)                                                                                               | —                                                                                                    |
| An import of `PostgresStore` or `SqlServerStore` that is left with no use                                                                                                                                                                       | Removed                                                                                                                                                               | —                                                                                                    |

It logs, with the file, the line and the step to take by hand, and does not change:

- an `install` that is the body of an `if`, a loop or a label, that is not a statement of its own, or that takes an argument that runs a call or an `await`;
- an `open` that is not awaited, returned from an async function or in an awaited `Promise.all`;
- an `open` with a `signal`: the constructor runs no query, so the signal goes to each `acquire` by hand;
- an `open` whose `connect` has any other form (a session the host built, a wrapper of its own, an adapter whose `close` does something), or whose options are other than those of its row (options from a variable, too);
- an `open` in a `try` whose `catch` reads `SchemaDriftError` (semantic-layer's test): the error now comes from the first verb, and a check-only read needs `migrate: false`;
- a read of `install` or `open` that is no call;
- a use or a re-export of the types `PostgresSession`, `PostgresStoreOptions`, `SqlServerSession` or `SqlServerStoreOptions`;
- a namespace import or an `import()` of `@zukhruf/mutex/postgres` or `@zukhruf/mutex/sqlserver`.

It rewrites, and logs the step to take by hand:

- an `open` in a function that another call takes, such as a lazy start in `pMemoize` (datahub's `WriterLockStore`): the store is synchronous now, so when the wrapper is there only for the store, it can go;
- an `open` that builds a database that the file now builds twice over one source and schema (a database the file built already counts): one database is enough, and two provision twice.

Each file that it changes gets `@zukhruf/database`, and `@zukhruf/sql` when its new code imports `NodePostgresQueryable`, in the nearest `package.json` up from it that declares `@zukhruf/mutex`, at that range and in the same section (`dependencies` or `devDependencies`) as `@zukhruf/mutex` (`addDependencies` of `typescript-rewrite/manifest-dependencies.ts`). A file that no `package.json` up from it declares is logged. It runs `formatFiles` once.

## Decided

Ezz gave his go on 2026-12-18 in session a9043e99 ("Go, as proposed"). The four open points were ruled so:

1. **The classes keep their engine names, `PostgresStore` and `SqlServerStore` ([ADR 0048](../adr/0048-a-database-lock-store-takes-a-database-that-the-host-built-and-provisions-its-objects-at-its-first-operation.md), point 5).** Each engine has its own mechanism: a session-level advisory lock on Postgres ([ADR 0022](../adr/0022-a-database-lock-store-takes-its-session-from-the-caller.md)) and a lease row on SQL Server ([ADR 0035](../adr/0035-a-sql-server-key-is-a-lease-that-ends-unless-its-holder-renews-it.md)). Root ADR 0016's rule "the engine is named only where the host builds the database" covers a concept that each engine copies, and these two share no SQL. The leaders name such locks by engine: DistributedLock's `PostgresDistributedLock` and `SqlDistributedLock`. The mechanism names (`SessionLockStore`, `LeaseStore`) and one `DatabaseLockStore` that picks its mechanism by `database.engine` are rejected.
2. **The session verb: `@zukhruf/sql` and `@zukhruf/database` add a `reserve()` that lends one Postgres connection to one caller ([ADR 0049](../adr/0049-a-postgres-lock-store-takes-the-session-of-each-key-from-its-database.md)),** as postgres.js's `sql.reserve()` and pg's `pool.connect()` do. Transaction-scoped advisory locks are rejected: they keep a transaction open for the whole critical section, and their effect on the xmin horizon is unproven. The verb is a gap in those two packages, so it is built there first, in the @zukhruf/sql and @zukhruf/database reserve item (#9192). elt's database over one reserved connection cannot lend a second session, so the store's parameter type rules it out.
3. **A database bound to a transaction gets a type of its own, which no store constructor takes ([ADR 0048](../adr/0048-a-database-lock-store-takes-a-database-that-the-host-built-and-provisions-its-objects-at-its-first-operation.md), point 6).** Before 75811d69, `PostgresDatabase#bound` and `SqlServerDatabase#bound` built the root's class, so a host could pass the `transaction` of `database.transaction(work)` to `new SqlServerStore(…)`: its grants would commit with the host's transaction, and its renewals would fail when the transaction ends. Since 75811d69 (#9192), `#bound` is gone, and a transaction's work gets a `PostgresDatabaseTransaction` or a `SqlServerDatabaseTransaction`, which no store takes, so that call does not compile. It applies to `CheckpointStore` and `ModelCacheStore` too.
4. **datahub, which has no `@zukhruf/nx`, moves its one site from a datahub backlog item (#9193; [ADR 0052](../adr/0052-hosts-move-with-a-migration-of-zukhruf-nx-that-rewrites-each-call-it-can-prove-and-logs-the-rest.md), point 5).**

## Open

- **#4904** (one session per held key, the pool must be sized for it) stays true under ADR 0049: the store reserves one session for each key that it holds or waits for. `isHeld` and the provision take no session of their own: each runs one statement on the database's queryable, which borrows a client of the same pool for that statement (`isHeld` of `src/lock-stores/postgres/postgres-store.ts`). The section "Sessions and the pool" of `docs/stores/postgres-store.md` says so.
- **#4905** (typed store-unavailable error): the `@zukhruf/sql` error classes replace the raw `pg` errors of connects and mints. Whether that closes the item is a reading for that item.
- **#8196** closes with ADR 0050: the store takes `SqlServerQueryable` through the database, and datahub's adapter goes.
- **The removal of the opt-out `max-warnings: -1` from mutex's lint target** ([root ADR 0017](../../../../docs/adr/0017-lint-fails-on-any-warning-unless-the-project-says-that-it-still-has-some.md)) waits for #9368. The `install` exemption of `island/no-runtime-ddl` went in de8811d7, after #9371 and #9372.
- **The vanished-holder case of ADR 0035 on Postgres** was not examined here: a Postgres holder whose machine vanished keeps its advisory lock until the server's TCP keepalive ends the session. Not in scope.
- **`SqliteStore`'s name**: it keeps no rows in a database; its locks are file locks of one SQLite file per key. A rename is out of scope.
- **ADRs 0022, 0035, 0043 and 0047 get status paragraphs** that name the parts that ADRs 0048 to 0050 supersede.
