# The queue takes a SqliteDatabase that the host built, and provisions its tables at its first operation

Status: Accepted 2026-12-18 (backlog #9371).

Decision-makers: Ezz, who gave his go on 2026-12-18 in session a9043e99 ("Go, as shown"); the researcher of that session drafted the design. Ezz set the frame on 2026-12-17 in [root ADR 0016](../../../../../docs/adr/0016-a-store-is-one-class-for-each-concept-over-a-database-that-the-host-builds-once.md). That ADR names this package: a SQLite-only package takes `SqliteDatabase` and keeps its synchronous inside (the paragraph after its points). The paper is [docs/paper/README.md](../paper/README.md).

Today a host first runs `SqliteJobQueue.install(database, { rows })`, a static that calls `Contractor.install` and `Notifications.install` ([ADR 0010](./0010-the-host-installs-the-tables-and-start-only-checks-them.md)). It then builds `new SqliteJobQueue({ path })`, whose `start()` opens the file and whose `stop()` closes it, or `new SqliteJobQueue({ database })` over its own connection. `start()` only checks. The static keeps `no-static-method` a warning (#7931, eslint ADR 0020), and `island/no-runtime-ddl` keeps an `install` exemption for it (#9184). Every caller passes rows `'keep'` (`Store.open` of `packages/pool/src/store.ts`, `sender` of `packages/pool/src/pool-workers.test.ts`).

## Decision

1. **`new SqliteJobQueue(database, options?)`.** `database` is a `SqliteDatabase` of `@zukhruf/database/sqlite`. `options` is `SqliteJobQueueOptions`, the pg-boss options that `SqliteJobQueueSettings` holds today, under the `<Class>Options` name. The constructor runs no query. The overloads `(path)`, `({ path })` and `({ database: DatabaseSync })` go, and so do the refusal of `':memory:'` and the state "Database not opened".
2. **`static install`, `Contractor` and the host's `rows` go.** The declaration becomes a plain `{ name, statements }` in `src/schema.ts`, as other stores declare theirs (`declaration` of `packages/checkpoint/src/drivers/sqlite-checkpoint-driver.ts`). It keeps the name `'@zukhruf/sqlite-queue/schema'` and the 0.8.x statements, except that `pgboss_version` loses `version` ([ADR 0013](./0013-the-file-records-no-release-and-one-release-of-the-package-works-on-a-file.md)). A file that 0.8.x installed then fits with nothing to run, apart from the one rebuild of `pgboss_version`, which keeps `cron_on`.
3. **Every verb, `start()` included, first calls `database.provision(declaration, { rows: 'keep' })`, and every later verb reuses that result.** The call runs inside `LockWait.run` with a plan `'provision'` that joins `lockedPlans`. A provision that meets another process's write lock therefore waits up to 30 s off the thread while the queue starts or runs, as pg-boss runs its `create` plan in `locked()` (`dist/plans.js` of pg-boss). A provision that rejects is not kept, and the next verb runs it again ([database ADR 0002](../../../../database/docs/adr/0002-a-database-provisions-each-declaration-once-at-the-first-operation-of-a-store-and-migrate-false-only-checks.md)).
4. **The rows are `'keep'`, fixed by the store** ([ADR 0004](./0004-the-schema-is-a-declaration-and-keeps-the-jobs.md); root ADR 0016, point 3): the jobs and schedules survive a release that changes a table. The host has no `rows` option.
5. **The queue sets no foreign-key pragma.** `SqliteDeclaration.apply` of `@zukhruf/schema-drift` (`packages/schema-drift/src/sqlite/sqlite-declaration.ts`) turns foreign keys off for a keep rebuild of a referenced table, back on in `finally`, and refuses inside a transaction ([schema-drift ADR 0003](../../../../schema-drift/docs/adr/0003-keep-rows-rebuilds-a-table-and-keeps-its-references.md)).
6. **The cron claim upserts its row** (`INSERT … ON CONFLICT (singleton) DO UPDATE SET cron_on = excluded.cron_on`, in `Timekeeper.#trySetCronTime` of `src/timekeeper.ts`), because no install inserts it any more.
7. **`start()` builds the notifier over the same database** (`new Notifications(database, …)` of sqlite-notify, its ADR 0015). The queue no longer makes notify's tables: notify provisions its own.
8. **`stop()` closes nothing.** The host owns the connection, as pg-boss's `stop()` closes only the pool it made itself, `_pgbdb` (`dist/index.js` of pg-boss).

## Considered Options

- **Keep `install` as a static, with rows fixed.** The host still writes a line it can forget, and the static remains (root ADR 0016, Considered Options).
- **Keep the `path` form beside the database.** Two sources of one connection would mean a closed/open state and an ownership union (`Source`, `Connection` in `src/index.ts`), and root ADR 0016 rules that the host builds the connection. The thread form keeps a path for a reason of its own ([ADR 0014](./0014-the-thread-form-takes-the-path-and-builds-its-database-inside-its-thread.md)).
- **Provision in `start()` only, as pg-boss migrates in `start()`.** A `send` before `start()` would then run on a file with no tables. Root ADR 0016, point 3 says the first operation.
- **Keep the queue's own foreign-key handling.** It existed only for the transaction that wrapped the release read (`Contractor.install` of `src/contractor.ts`), which goes. Probed: provision keeps the jobs and schedules of a stale `pgboss_queue` with foreign keys ON, and leaves them ON.

## Consequences

- A host on the main thread opens the file as `{ database }` hosts do today (README, "The rules"): `open(path, { journal: new WriteAheadLog({ synchronous: 'full' }) })` ([ADR 0005](./0005-the-queue-keeps-the-durability-of-pg-boss.md)), then `PRAGMA busy_timeout = 0` ([ADR 0009](./0009-a-write-that-meets-the-lock-of-another-process-waits-for-it-off-the-thread-until-stop.md)). It also closes the connection itself.
- A queue in memory is `new SqliteJobQueue(new SqliteDatabase(open(':memory:')))`, which provisions itself.
- `SchemaDriftError` comes from the first verb on a database built with `migrate: false`. The "no release row" case of ADR 0010, point 3 goes.
- A provision called while the host holds a transaction open on the connection, with `pgboss_queue` stale, fails with schema-drift's message before it changes the file, as ADR 0004 says.
- This removes 5 of #7931's 157 sites: the four statics of `Contractor` (`install`, `check`, `#settled`, `#installed` of `src/contractor.ts`) and `SqliteJobQueue.install`.
- This supersedes ADR 0010. It amends ADR 0004 (`start()`/`install` read as "the first verb"; the foreign-key bullet is schema-drift's), ADR 0005 (the `path` bullet goes), ADR 0007 (notify provisions its own tables) and ADR 0009 (the `create` plan returns as `'provision'`).

## Confirmation

- A probe in `~/.claude/scratch/research/sqlite-queue-store-paper/probe/probe.mjs` (2026-12-18) on `@zukhruf/database` and the queue's dist at 0.8.70:
  - case 1: an earlier `pgboss_queue` with foreign keys ON gets its column, keeps 1 job and 1 schedule, and leaves `foreign_key_check` empty;
  - case 3: a file that `Contractor.install` made is unchanged by the provision;
  - case 4: dropping `version` keeps `cron_on`.
- Tests at the first verb: on `migrate: false`, a file with no tables throws `SchemaDriftError` naming each object; the default makes them; `'keep'` keeps the jobs of a stale job table; a provision held by another process's lock waits and then runs.

## Amendment (2026-12-18, #9371)

The built form differs from point 3 and from the last Consequences bullet in two ways.

- **The plan is `'create'`, not a new `'provision'`.** `src/plan.ts` lists only the names of pg-boss's own plans, and `src/plan.test.ts` checks each name and its lock wait against pg-boss, which is the parity oracle. pg-boss has no plan named `provision`; its `create` plan, which it runs in `locked()`, is the one that makes the tables. So the queue's provision waits as `'create'` does: up to 30 s. ADR 0009's `create` plan returns under its own name.
- **Not every verb provisions in a `LockWait` of its own.** Each verb provisions at its first statement, through the same getter. What it waits depends on where that statement runs:
  - `start()` runs the queue's provision first, in `LockWait.run` with plan `'create'`.
  - `start()` with `useListenNotify` on a file runs its listen in `LockWait.run` with plan `'create'` as well. The first listen provisions the tables of sqlite-notify, so when another process holds the write lock, the listen waits for it. Before this, the listen met the lock on a connection with `busy_timeout` 0 and failed at once. The queue then warned `listen_notify_unavailable` and polled for the rest of its life. `held-write-lock.test.ts` proves the wait for `SqliteJobQueue` and `SqliteJobQueueThread`.
  - A write verb (`send`, `createQueue`, `fetch`, `complete` and the others) provisions inside the `LockWait` of its own plan, and waits as that plan waits. A send that notifies also makes the tables of sqlite-notify there, in its transaction of the database.
  - A read verb (`getQueues`, `findJobs`, the cache read of `getQueueStats`) provisions outside any `LockWait`. On a file whose tables do not fit yet, a connection with `busy_timeout` 0 (ADR 0009) makes it fail with `SQLITE_BUSY` at once when another process holds the write lock.
  - Before `start()` and after `stop()`, no verb waits: a write that meets the lock fails with its `SQLITE_BUSY` (ADR 0009).
