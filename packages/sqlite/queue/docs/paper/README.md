# The job queue over a database that the host built

> **Design, accepted 2026-12-18 (#9371); built 2026-12-18 (#9371), as the section [Built](#built) says.** This paper applies [root ADR 0016](../../../../../docs/adr/0016-a-store-is-one-class-for-each-concept-over-a-database-that-the-host-builds-once.md) to `@zukhruf/sqlite-queue`. Its decisions are ADRs 0012 to 0015, which Ezz accepted on 2026-12-18 in session a9043e99 ("Go, as shown"); the section [Decided](#decided) has his rulings.

`SqliteJobQueue` takes a `SqliteDatabase` of [`@zukhruf/database`](../../../../database/README.md) that the host built, and the options of pg-boss. The constructor runs no query. The first call, whether `start()`, `send()` or any other, provisions the queue's tables with rows `'keep'`. The static `install`, the `path` and `database` options, the queue's own release ledger in `pgboss_version.version`, and the host's `rows` all go. `SqliteJobQueueThread` keeps its `path`, and builds its `SqliteDatabase` inside its thread.

```ts
import { SqliteDatabase } from '@zukhruf/database/sqlite';
import { WriteAheadLog, open } from '@zukhruf/sqlite-open';
import { type JobQueue, SqliteJobQueue } from '@zukhruf/sqlite-queue';

using connection = open('jobs.sqlite', {
  journal: new WriteAheadLog({ synchronous: 'full' }), // ADR 0005: a sent job survives a power loss
});
connection.exec('PRAGMA busy_timeout = 0'); // ADR 0009: a write waits for another process off the thread
const queue: JobQueue = new SqliteJobQueue(new SqliteDatabase(connection), {
  useListenNotify: true,
});
queue.on('error', (error) => console.error(error));
await queue.start(); // the first call makes the tables (or only checks them with migrate: false)
await queue.send('email', { to: 'ada@example.com' });
```

```ts
import { SqliteJobQueueThread } from '@zukhruf/sqlite-queue/thread';

// No install before it: the thread opens the file, and its first call provisions.
await using queue = new SqliteJobQueueThread({ path: 'jobs.sqlite' });
await queue.start();
```

## Decisions

- [ADR 0012](../adr/0012-the-queue-takes-a-sqlite-database-that-the-host-built-and-provisions-its-tables-at-its-first-operation.md): the queue takes a `SqliteDatabase` that the host built, and provisions its tables at its first operation with rows `'keep'`. Supersedes ADR 0010. Amends ADRs 0004, 0005, 0007 and 0009.
- [ADR 0013](../adr/0013-the-file-records-no-release-and-one-release-of-the-package-works-on-a-file.md): the file records no release, and one release of the package works on a file. Supersedes ADR 0006.
- [ADR 0014](../adr/0014-the-thread-form-takes-the-path-and-builds-its-database-inside-its-thread.md): the thread form takes the path, and builds its database inside its thread.
- [ADR 0015](../adr/0015-hosts-move-with-a-migration-of-zukhruf-nx-that-rewrites-each-call-it-can-prove-and-logs-the-rest.md): hosts move with a migration of `@zukhruf/nx` that rewrites each call it can prove, and logs the rest.

| Decision                                                                               | Precedent                                                                                                                                                                                                                          | Whose                                                                             |
| -------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| The queue takes the host's database object                                             | pg-boss `new PgBoss({ db })`, a `db` it never closes (its `stop()` in `dist/index.js` closes only its own `_pgbdb`); River `riverpgxv5.New(pool)`                                                                                  | Ezz (root ADR 0016; the ADR names this package in the paragraph after its points) |
| The tables come at the first operation, migrated by default                            | pg-boss `start()` runs `contractor.start()` when `migrate` is true, the default, and `check()` when false (`start()` of `dist/index.js`); graphile-worker migrates when it starts (`migrate` of `src/migrate.ts`)                  | Ezz (root ADR 0016, point 3; database ADR 0002)                                   |
| Rows `'keep'`, fixed by the store                                                      | Queue ADR 0004; pg-boss migrations keep the jobs; checkpoint ADR 0021 and mutex ADR 0048 keep theirs                                                                                                                               | The store (root ADR 0016, point 3); Ezz, 2026-12-18 (Decided, 3)                  |
| No release order                                                                       | Ezz's ruling #7567 / #2573 (mixed versions are the backward compatibility he excludes). Against it: pg-boss `start()` of `dist/contractor.js`, graphile-worker `migrate` of `src/migrate.ts`, River `migrateUp`, Flyway `*:future` | Ezz, 2026-12-18 (Decided, 1)                                                      |
| Foreign keys are schema-drift's job                                                    | `SqliteDeclaration.apply` turns them off and on for a keep rebuild (`packages/schema-drift/src/sqlite/sqlite-declaration.ts`; schema-drift ADR 0003)                                                                               | The session; probed; Ezz, 2026-12-18 (Decided, 2)                                 |
| Class names keep `Sqlite`                                                              | `PgBoss` is the other engine of the same `JobQueue`; mutex ADR 0048's engine names (mutex paper, Decided 1)                                                                                                                        | Ezz, 2026-12-18 (Decided, 4)                                                      |
| One migration that rewrites what the syntax proves, for this package and sqlite-notify | `move-checkpoint-stores-to-database`, `move-mutex-database-stores-to-database`                                                                                                                                                     | Ezz asked for one migration in #9371 and #9372; the scope is the session's        |

## Today

| Form                                                         | How a host gets one                                                                                                            | Tables                                                                                                                                                                                                                                                                                                                                | Connection                                                                                                                                                      |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `new SqliteJobQueue({ path })` or `new SqliteJobQueue(path)` | `{ using database = open(path); SqliteJobQueue.install(database, { rows: 'keep' }); }`, then `new SqliteJobQueue({ path, … })` | `install` → `Contractor.install` (`src/contractor.ts`) applies `queueSchema` (`src/schema.ts`, name `'@zukhruf/sqlite-queue/schema'`) under `BEGIN IMMEDIATE` and writes `pgboss_version.version`; then `Notifications.install` with the same `rows` (`src/index.ts`, `static install`). `start()` runs `Contractor.check` (ADR 0010) | `start()` opens the file with `WriteAheadLog({ synchronous: 'full' })` and `busy_timeout = 0`; `stop()` closes it. `':memory:'` and `''` throw `AssertionError` |
| `new SqliteJobQueue({ database })`                           | `SqliteJobQueue.install(database, { rows })`, then `new SqliteJobQueue({ database, … })`                                       | the same                                                                                                                                                                                                                                                                                                                              | the host's; it is never closed by the queue                                                                                                                     |
| `new SqliteJobQueueThread({ path })`                         | a host connection of its own for `install`, then the thread                                                                    | the same                                                                                                                                                                                                                                                                                                                              | the thread opens `path` in its own thread (`QueueThread.open` of `src/thread/queue-thread.ts`)                                                                  |

Four facts shape the design:

1. **`provision` already does what `install` does for a newer release.** `Contractor.install` is `queueSchema.apply(database, { rows })` plus a release record. `SqliteDatabase.provision` runs the same `apply` once per name (`packages/database/src/sqlite/sqlite-database.ts`). Probed: on a file whose `pgboss_queue` lacks a column, with foreign keys ON and a job and a schedule that refer to it, `provision` adds the column, keeps both rows, leaves `foreign_key_check` empty, and leaves foreign keys ON (`probe.mjs`, case 1). On a file that 0.8.x `install` made, provision with the same name and statements changes nothing (case 3).
2. **`provision` does not keep the release order.** An older declaration provisioned on a newer file drops the newer column (case 2). A newer process keeps its provision, so once an older process has rebuilt the file, the newer process's next write fails with `table pgboss_job has no column named newer_col` (`mixed.mjs`). The queue's version ledger exists for exactly this (ADR 0006, #4369). Under Ezz's #7567 ruling, this is mixed-version support (Decided, 1).
3. **The thread form cannot take a database.** A `DatabaseSync` does not cross a thread (`EngineOptions` of `src/thread/protocol.ts`), so the thread opens its own connection. Today that forces a second host connection just for `install` (pool `Store.open`, `packages/pool/src/store.ts`). With provisioning inside the thread, that connection goes.
4. **The singleton row of `pgboss_version` comes only from `install`.** `Contractor.install` upserts `(singleton, version)` (`src/contractor.ts`). The cron claim only reads and UPDATEs `cron_on` (`Timekeeper.#trySetCronTime` of `src/timekeeper.ts`). With no install, the claim upserts its row.

## Signatures

```ts
// @zukhruf/sqlite-queue
import type { SqliteDatabase } from '@zukhruf/database/sqlite';

export interface SqliteJobQueueOptions
  extends
    Pick<
      MaintenanceOptions,
      | 'supervise'
      | 'superviseIntervalSeconds'
      | 'monitorIntervalSeconds'
      | 'maintenanceIntervalSeconds'
      | 'queueCacheIntervalSeconds'
      | 'warningQueueSize'
    >,
    Pick<
      SchedulingOptions,
      | 'schedule'
      | 'cronMonitorIntervalSeconds'
      | 'cronWorkerIntervalSeconds'
      | 'clockMonitorIntervalSeconds'
    > {
  clock?: Clock;
  useListenNotify?: boolean;
} // was SqliteJobQueueSettings

export class SqliteJobQueue
  extends EventEmitter<
    Pick<PgBossEventMap, 'error' | 'warning' | 'wip' | 'stopped'>
  >
  implements JobQueue
{
  /** Runs no query. The host builds the database once for its connection, and closes the connection. */
  constructor(database: SqliteDatabase, options?: SqliteJobQueueOptions);
  // Every verb first provisions '@zukhruf/sqlite-queue/schema' with rows 'keep' (ADR 0012).
  start(options?: StartOptions): Promise<this>;
  stop(options?: StopOptions): Promise<void>; // no longer closes a connection
  // createQueue, updateQueue, deleteQueue, getQueues, send, fetch, work, offWork,
  // complete, fail, cancel, touch, findJobs, getQueueStats, schedule, unschedule:
  // unchanged.
}

// Removed: static install; the overloads (path: string) and ({ path }) and
// ({ database: DatabaseSync }); the union SqliteJobQueueOptions of today and the
// name SqliteJobQueueSettings; the AssertionError for ':memory:' and ''; the
// AssertionError 'Database not opened. Call start() …' (nothing is ever closed).
// Unchanged: JobQueue, FetchOptions, WorkOptions, StartOptions, FoundJob,
// ListedQueue, DatabaseError, UnsupportedStartAfterError, SqliteJobQueueWarning,
// TimekeeperWarning.
```

```ts
// @zukhruf/sqlite-queue/thread
export interface SqliteJobQueueThreadOptions extends SqliteJobQueueOptions {
  path: string;
  resourceLimits?: ResourceLimits;
}
export class SqliteJobQueueThread /* unchanged */ {
  constructor(options: SqliteJobQueueThreadOptions);
}
```

Inside the package, not exported:

```ts
// src/schema.ts: a plain declaration, as checkpoint's SQLite driver has
// (declaration of sqlite-checkpoint-driver.ts)
export const queueDeclaration = {
  name: '@zukhruf/sqlite-queue/schema', // the name of 0.8.x, so a file that install made fits
  statements: [
    /* the 0.8.x statements, with pgboss_version (singleton, cron_on): no version column */
  ],
};
```

## What each call does

| Call                                    | What happens underneath                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `new SqliteJobQueue(database, options)` | Nothing runs. The options are checked as now (`Attorney.applyOpsConfig` and so on).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| the first verb, `start()` or any other  | `LockWait.run(activity, waits, 'provision', () => database.provision(queueDeclaration, { rows: 'keep' }))`. With `migrate` (the default), schema-drift's `apply` reads the drift with no lock and returns when the file fits. Otherwise it rebuilds under `BEGIN IMMEDIATE`, keeps the rows, and handles foreign keys itself. With `migrate: false`, `check` throws `SchemaDriftError`. `'provision'` joins `lockedPlans`, so a provision that meets another process's write lock waits up to 30 s off the thread, as pg-boss's `create` plan runs in `locked()` (`dist/plans.js` of pg-boss). Outside `start()`/running, the wait is `LockWait.none`, as for every write (ADR 0009). A rejected provision is not kept: the next verb runs it again. |
| a later verb                            | The provision is settled: one `Set` lookup.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `start()`                               | The provision, then the notifier on a file: `new Notifications(database, { clock })` of `@zukhruf/sqlite-notify`, which provisions its own tables (#9372). It no longer runs `Contractor.check`. Then the timers, as now. In memory (`database.connection.location() === null`), the route stays in this instance (ADR 0007).                                                                                                                                                                                                                                                                                                                                                                                                                        |
| the cron pass                           | `INSERT INTO pgboss_version (singleton, cron_on) VALUES (1, ?) ON CONFLICT (singleton) DO UPDATE SET cron_on = excluded.cron_on` when it claims. A file with no row counts as never claimed, as now (`Timekeeper.#trySetCronTime` of `src/timekeeper.ts`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `stop()`                                | Stops the timers and workers, as now. It closes nothing: the host closes its connection. A later `start()` runs on the same database.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `new SqliteJobQueueThread({ path, … })` | Inside the thread: `open(path, { journal: new WriteAheadLog({ synchronous: 'full' }) })`, `PRAGMA busy_timeout = 0`, `new SqliteDatabase(connection)`, `new SqliteJobQueue(database, options)`. Its first call provisions in the thread. The thread closes the connection when it ends (ADR 0014).                                                                                                                                                                                                                                                                                                                                                                                                                                                   |

## The tables, and when they come

| Objects                                                                                                   | Declaration name                                                | When                                                | Rows                                                                                                                                                                                                          |
| --------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pgboss_queue`, `pgboss_job`, `pgboss_schedule`, `pgboss_version` (now `singleton`, `cron_on`), 9 indexes | `'@zukhruf/sqlite-queue/schema'`; ledger `zukhruf_schema_drift` | the queue's first verb, once per `SqliteDatabase`   | `'keep'`: jobs and schedules survive a release that changes a table (ADR 0004). The first provision after this release rebuilds `pgboss_version` without `version` and keeps `cron_on` (`probe.mjs`, case 4). |
| `zukhruf_notify_*`                                                                                        | notify's own (#9372)                                            | notify's first operation inside `start()` on a file | `'keep'`, notify's own (its ADR 0015)                                                                                                                                                                         |

A host that keeps DDL out of its app builds its app's database with `migrate: false`. Its deploy step builds one with the default and calls any verb, for example `getQueues()`.

## Errors

| Error                                                                                                           | When                                                                                                             | Change                                                                                                                                   |
| --------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `SchemaDriftError` of `@zukhruf/schema-drift`                                                                   | The first verb, on a database built with `migrate: false` whose tables are missing or stale                      | From `start()` to the first verb. The special case "tables with no release row name `pgboss_version` as stale" goes (ADR 0010, point 3). |
| The `node:sqlite` error of a kept row that does not fit (a NOT NULL column with no default)                     | The first verb after a release whose new column breaks ADR 0004's rule                                           | From `install` to the first verb. The file stays as it was.                                                                              |
| `Error: Keeping the rows of a table that other tables reference needs foreign keys off …`                       | The first verb runs while the host holds a transaction open on the connection, and `pgboss_queue` is stale       | The message of schema-drift replaces the queue's own failure ("the declaration fails before it changes the file").                       |
| `SQLITE_BUSY` (`DatabaseError` of the engine's codes)                                                           | A provision waited 30 s for another process, or a verb ran outside `start()` while another process held the lock | New for the provision; the same rule as every write (ADR 0009)                                                                           |
| `TypeError` of `@zukhruf/database`                                                                              | Two `SqliteJobQueue`s of two releases in one process share one `SqliteDatabase`                                  | New, and cannot happen with one copy of the package                                                                                      |
| `AssertionError` `A queue in memory takes the database of its host …` and `Database not opened. Call start() …` | —                                                                                                                | Removed: a queue in memory is `new SqliteJobQueue(new SqliteDatabase(open(':memory:')))`, and no state is closed.                        |

## Before and after

### zukhruf

| Site                                                                                                                                                                                                                                                                                                                               | Before                                                                                               | After                                                                                                                                                                                                                                                                                                              |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `Store.open` of `packages/pool/src/store.ts`                                                                                                                                                                                                                                                                                       | `{ using database = open(file.path); SqliteJobQueue.install(database, { rows: 'keep' }); }`          | The block goes; the `SqliteJobQueue` import and `open` go when unused. The doc comment of `Store.open` ("It installs the tables …") changes. The migration removes it; the comment changes by hand.                                                                                                                |
| `BossClock` of `packages/pool/src/store.ts`                                                                                                                                                                                                                                                                                        | `type BossClock = NonNullable<SqliteJobQueueOptions['clock']>`                                       | Unchanged: `clock` is in the renamed options.                                                                                                                                                                                                                                                                      |
| `sender` of `packages/pool/src/pool-workers.test.ts`                                                                                                                                                                                                                                                                               | install block, then `new SqliteJobQueue({ path: store, supervise: false, schedule: false, …clock })` | `const connection = open(store, { journal: new WriteAheadLog({ synchronous: 'full' }) }); connection.exec('PRAGMA busy_timeout = 0'); new SqliteJobQueue(new SqliteDatabase(connection), { supervise: false, … })`; the disposer stops the queue, then closes the connection. By hand (the `path` form is logged). |
| `packages/sqlite/queue/src/install.test.ts` (15 sites)                                                                                                                                                                                                                                                                             | The ADR 0010 claims                                                                                  | The claims at the first verb: on `migrate: false`, a file with no tables throws `SchemaDriftError` naming each object as missing; the default makes them; rows `'keep'` keeps the jobs of a stale job table. The release-row, later-release and `':memory:'` cases go.                                             |
| `src/releases.test.ts` (20)                                                                                                                                                                                                                                                                                                        | Two releases on one file (ADR 0006)                                                                  | Goes, except "a newer release … adds its column and keeps the jobs" and "differs only in its pg-boss citations … rebuilds no table", which move to the first-verb tests. ADR 0013's line takes the place of the rest.                                                                                              |
| `src/upgrade.test.ts` (18), `src/several-processes.test.ts` (12), `src/held-write-lock.test.ts` (14), `src/index.test.ts` (42), `src/parity/backends.ts` (5) and 7 parity tests, `src/thread/sqlite-job-queue-thread.test.ts` (31)                                                                                                 | `install` + `{ path }` or `{ database }`                                                             | `new SqliteJobQueue(new SqliteDatabase(connection), …)`, with the connection opened as the README says; installs go. A test of a lock held during the provision replaces "a start of a file with no schema yet waits while another process holds the write lock", which ADR 0010 deleted.                          |
| `src/contractor.ts`, `src/release.ts`                                                                                                                                                                                                                                                                                              | `Contractor`, `Release`                                                                              | Deleted (run `coding:remove-code`).                                                                                                                                                                                                                                                                                |
| `src/schema.ts`                                                                                                                                                                                                                                                                                                                    | `new SqliteDeclaration([...], { name })`                                                             | `{ name, statements }`; `pgboss_version` loses `version`.                                                                                                                                                                                                                                                          |
| `src/bundle.test.ts`                                                                                                                                                                                                                                                                                                               | Proves the bundle loads with no package.json beside it, because of `release.ts` (#4516)              | Keep it (pg-boss imports its own package.json too); its reason line changes.                                                                                                                                                                                                                                       |
| `QueueThread.open` and `#onHostClock` of `src/thread/queue-thread.ts`                                                                                                                                                                                                                                                              | `new SqliteJobQueue(options)` with `path`                                                            | Opens the connection, builds the `SqliteDatabase`, and closes it in `end()` (ADR 0014).                                                                                                                                                                                                                            |
| `packages/sqlite/queue/package.json`                                                                                                                                                                                                                                                                                               | depends on `@zukhruf/schema-drift` for `Rows` and `SqliteDeclaration`                                | Adds `@zukhruf/database`. `@zukhruf/schema-drift` moves to `devDependencies` if only tests import `SchemaDriftError`.                                                                                                                                                                                              |
| `packages/eslint/src/island/no-runtime-ddl.test.ts`                                                                                                                                                                                                                                                                                | A sample of `Contractor.install` and `SqliteJobQueue.install`                                        | Goes with the exemption (#9184 step C).                                                                                                                                                                                                                                                                            |
| Queue `README.md` (Use it, The rules, Install the tables, Notify queues, API, Errors), `CONTEXT.md` (Queue file; the _Avoid_ "Database" note), `etc/sqlite-queue.api.md`; `packages/schema-drift/README.md` (the consumers table); `packages/sqlite/notify/README.md` (The tables); `packages/eslint/README.md` (`no-runtime-ddl`) | `install`, `path`, the release order                                                                 | The new calls, in the same change. The queue's README gets the one line of ADR 0013: one version for each file, and a long-running process restarts after an upgrade.                                                                                                                                              |

### text2sql (at 50147e0e; installs 0.8.134, range ^0.8.129)

| Site                                                                         | Before                                                                                                                  | After                                                                                                                                                                                                                                                                                                                                                           |
| ---------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `createJobQueue` of `apps/desktop/backend/src/core/background/chat-queue.ts` | `new SqliteJobQueue({ path, schedule: true, useListenNotify: true })`, on a release from before ADR 0010, so no install | `new SqliteJobQueue(new SqliteDatabase(open(path, { journal: new WriteAheadLog({ synchronous: 'full' }) })), { schedule: true, useListenNotify: true })` plus `busy_timeout = 0`, and the connection closed where `services.ts` disposes the queue. The migration logs this `path` form. A text2sql item covers it (the repo is inactive: Ezz commits by hand). |

### Not callers

elt depends on `@zukhruf/pool` in 5 manifests (`packages/sdks/macos/speech-models`, `packages/sources/apple/{messages,mail,macos}`, `packages/transcription-local`) and imports nothing of the queue. Pool does not export `Store` (`packages/pool/src/index.ts`), so pool's API does not change. No file in ~/Desktop/mo names the package. agent-backlog's hit is a JSON eval judgment, not code.

## The map of the migration

`move-sqlite-queue-and-notify-to-database`, the one migration of `@zukhruf/nx` for this package and `@zukhruf/sqlite-notify` (ADR 0015; notify's half is in [its paper](../../../notify/docs/paper/README.md#the-map-of-the-migration)), built on `src/migrations/typescript-rewrite` (ad9b4545). It reads each `.ts`, `.mts` and `.tsx` file that imports `@zukhruf/sqlite-queue`.

| Form in the host's code                                                          | Rewritten to                                                                | Imports it adds                                  |
| -------------------------------------------------------------------------------- | --------------------------------------------------------------------------- | ------------------------------------------------ |
| The statement `SqliteJobQueue.install(D, { rows: R });`                          | Removed                                                                     | —                                                |
| A block `{ using X = open(…); }` left with only that declaration, and `X` unused | Removed                                                                     | —                                                |
| `new SqliteJobQueue({ database: E, ...S })`                                      | `new SqliteJobQueue(new SqliteDatabase(E), { ...S })`; no `S`: one argument | `SqliteDatabase` from `@zukhruf/database/sqlite` |
| The type name `SqliteJobQueueSettings`                                           | `SqliteJobQueueOptions`                                                     | —                                                |
| An import of `SqliteJobQueue` or `open` left with no use                         | Removed                                                                     | —                                                |

It logs, with the file and the line, and does not change:

- `new SqliteJobQueue({ path: P, … })` and `new SqliteJobQueue(P)`: the host now opens the file (synchronous FULL, `busy_timeout = 0`) and closes it, and the log gives that recipe;
- an `install` with `rows: 'replace'`: the queue now keeps the rows, so a host that wanted them gone deletes its file;
- an `install` inside a transaction of the host;
- a use of the type `SqliteJobQueueOptions` that reads `path` or `database`;
- a file that wraps the same expression in `new SqliteDatabase(…)` twice: one connection takes one `SqliteDatabase`.

It adds `@zukhruf/database`, at the range of the host's `@zukhruf/sqlite-queue`, to the `dependencies` of each project whose files it rewrites, and runs `formatFiles` once. `SqliteJobQueueThread` needs no rewrite.

## Decided

Ezz gave his go on 2026-12-18 in session a9043e99 ("Go, as shown"). Each question of the paper took its recommendation, ruled so:

1. **Nothing replaces the version ledger ([ADR 0013](../adr/0013-the-file-records-no-release-and-one-release-of-the-package-works-on-a-file.md)), and the release order is dropped.** Ezz's #7567 ruling (2026-12-07, after #2573) closed support for mixed versions as the backward compatibility he excludes: one release of the package works on a file, and a long-running process restarts after an upgrade, which the README says in one line. `pgboss_version` keeps `cron_on` and loses `version`. `provision` covers a newer release, with rows kept and foreign keys handled (probed). It does not cover an older release on a newer file: the older one rebuilds the file to its own shape, and a newer process then fails with "no such column" until it restarts (`mixed.mjs`). So the ledger, `Release`, `Contractor`, `releases.test.ts` and the strike-2 copy of #4393 go, and #4393 closes as won't-do, with sqlite-notify's twin (its ADR 0017). The cost is the pool's one file per computer (`computerStore` of `packages/pool/src/computer-store.ts`): every pool host on a computer must run one release. Every leader does the opposite: pg-boss (`start()` of `dist/contractor.js`), graphile-worker (warns, `migrate` of `src/migrate.ts`), River (`migrateUp` ignores newer versions) and Flyway (`*:future`). The research's draft of an order kept by `@zukhruf/database` (a database ADR 0005) is not taken.
2. **The queue drops its own foreign-key pragma ([ADR 0012](../adr/0012-the-queue-takes-a-sqlite-database-that-the-host-built-and-provisions-its-tables-at-its-first-operation.md), point 5).** `SqliteDeclaration.apply` turns foreign keys off for a keep rebuild of a referenced table, back on in `finally`, and refuses inside a transaction (`packages/schema-drift/src/sqlite/sqlite-declaration.ts`). The queue's pragma existed only because its own `IMMEDIATE` transaction wrapped the release read and the apply (`Contractor.install` of `src/contractor.ts`). Probed: foreign keys ON before and after, and the jobs kept.
3. **Rows `'keep'`, fixed by the store ([ADR 0012](../adr/0012-the-queue-takes-a-sqlite-database-that-the-host-built-and-provisions-its-tables-at-its-first-operation.md), point 4).** Every caller passes `'keep'` (`Store.open` of `packages/pool/src/store.ts`, `sender` of `packages/pool/src/pool-workers.test.ts`); only the queue's own test passes `'replace'`. A host that wants a fresh queue deletes its file.
4. **The class names stay `SqliteJobQueue` and `SqliteJobQueueThread`, with `(database, options?)`; `SqliteJobQueueSettings` becomes `SqliteJobQueueOptions`.** The other engine of this concept is pg-boss itself: `JobQueue` is the engine-free port, and `PgBoss` and `SqliteJobQueue` both implement it (README "A `PgBoss` is also a `JobQueue`"). So the engine in the name tells the twin apart, as mutex's `PostgresStore` and `SqlServerStore` do (mutex paper, Decided 1). The options take the name `SqliteJobQueueOptions`, as `<Class>Options`.
5. **The migration rewrites and logs as mapped above ([ADR 0015](../adr/0015-hosts-move-with-a-migration-of-zukhruf-nx-that-rewrites-each-call-it-can-prove-and-logs-the-rest.md)), as one migration with sqlite-notify's.** It rewrites `install` removal, the `{ database }` form and the type rename. It logs the `path` forms, because there the lifetime of the connection and its two pragmas move to the host, and the syntax cannot place the close.
6. **The thread form has no `migrate` option ([ADR 0014](../adr/0014-the-thread-form-takes-the-path-and-builds-its-database-inside-its-thread.md), point 4).** The thread builds its database, and no caller needs a check-only thread; a host that must only check builds `SqliteJobQueue` over its own `SqliteDatabase` with `migrate: false`.

## Open

- **#9372, sqlite-notify:** `start()` on a file builds `new Notifications(database, { clock })` over the same `SqliteDatabase`. The queue's build lands after notify's build (the order of #9371: papers, notify's build, the queue's build, the migration, #9184 step C). `Notifications.install` is no longer called by the queue.
- **Main-thread hosts carry two pragmas** (synchronous FULL, `busy_timeout = 0`), as the `{ database }` form does today (README, "The rules"). The path form that set them goes. The thread form keeps setting them itself.
- **#7931:** this move deletes 5 of its 157 sites (the four statics of `Contractor` in `src/contractor.ts`, and `SqliteJobQueue.install`). `Release.current` is a static field and goes too. The internal class `Database` (`src/database.ts`, its statics `isUniqueViolation`, `isForeignKeyViolation` and `notNullColumn`) stays for #7931, and its name now clashes with `@zukhruf/database`'s concept: rename it there.
- **#4369, #4388, #4393** get status notes: superseded by ADR 0013 and notify's ADR 0017.
- **ADRs 0004, 0005, 0006, 0007, 0009 and 0010 have status paragraphs** that name the parts that ADRs 0012 to 0014 supersede.

## Built

The build of 2026-12-18 follows the paper, with these differences and facts:

- **The plan of the provision is `'create'`, not `'provision'`.** `src/plan.ts` lists the plans of pg-boss whose SQL the writes port, and `plan.test.ts` checks the wait of each against pg-boss: `create` runs in `locked()` there (`plans.js:154`), so it joins `lockedPlans`.
- **Each statement provisions through the getter of the connection** (`db` of `src/index.ts`): the first one runs `database.provision(queueDeclaration, { rows: 'keep' })`, and a later one finds the name provisioned. `start()` runs its provision in `LockWait` with the `create` plan. Before `start()` and after `stop()` no write waits for a lock (ADR 0009), so there a provision fails at once with `SQLITE_BUSY`, as its wait would.
- **The writes that notify run in a transaction of the database.** `send`, the cron pass's insert and the scheduled sends call `database.transaction` when they own the transaction, so a rollback forgets a provision of notify's tables that ran inside it (`provision.test.ts`, "a send whose transaction rolls back"). In a transaction of the host they run in a savepoint, and a rollback of the host's own `BEGIN` after the first notify stays the gap of `@zukhruf/database` (#9381).
- **A file of 0.8.x**, made by `SqliteJobQueue.install` of 0.8.671, measured with this build: the queue's first call rebuilds `pgboss_version` without `version`, keeps `cron_on` and the job that waited, and the thread form starts on it too. The notifications of the file refuse it with `SchemaDriftError` (`zukhruf_notify_version`, `removed`, 1 row), at `listen`, at `notify` and at the queue's send to a notify queue. After `DROP TABLE zukhruf_notify_version`, listen and notify work, the ledger row of the table is gone, and the job still waits. The README of the queue and of the pool give that step.
- **The tests:** `install.test.ts` and `releases.test.ts` are gone. `provision.test.ts` holds the claims at the first call, the two cases of a newer release that the paper kept, the file of 0.8.x and the rollback; `held-write-lock.test.ts` holds a start on a new file under another process's lock.
