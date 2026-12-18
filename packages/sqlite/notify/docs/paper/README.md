# `Notifications` over a `SqliteDatabase` that the host built

> **Design, accepted 2026-12-18 (#9372), and built on 2026-12-18 with #9371; the README and ADRs 0015 to 0018 describe the built package.** This paper applies [root ADR 0016](../../../../../docs/adr/0016-a-store-is-one-class-for-each-concept-over-a-database-that-the-host-builds-once.md) to `@zukhruf/sqlite-notify`. Its decisions are ADRs 0015 to 0018, which Ezz accepted on 2026-12-18 in session a9043e99 ("Go, as shown"); the section [Decided](#decided) has his rulings.

`Notifications` takes a `SqliteDatabase` of [`@zukhruf/database`](../../../../database/README.md) that the host built once. Its constructor runs no query. The first `listen` or `notify` provisions the three tables with rows `'keep'`. `NotificationsThread` is built with `new`, and its first call spawns the thread, which builds its own `SqliteDatabase` over the path. `Notifications.install`, `NotificationsThread.create`, the `path` form of the constructor and the table `zukhruf_notify_version` go.

```ts
import { SqliteDatabase } from '@zukhruf/database/sqlite';
import { Notifications } from '@zukhruf/sqlite-notify';
import { WriteAheadLog, open } from '@zukhruf/sqlite-open';

// The host builds the connection and the database; it closes the connection.
using connection = open('app.sqlite', {
  journal: new WriteAheadLog({ synchronous: 'full' }),
});
const database = new SqliteDatabase(connection);
await using notifications = new Notifications(database, { clock: globalThis });
notifications.on('error', (error) => console.error(error));
notifications.on('notification', ({ channel, payload }) => {
  console.log(channel, payload);
});

await notifications.listen('jobs'); // makes the three tables, then registers
database.transaction(() => {
  database.connection.prepare('INSERT INTO job (name) VALUES (?)').run('mail');
  notifications.notify('jobs', 'mail'); // joins the open transaction
}); // the wake goes out after the commit (ADR 0004)
```

```ts
import { NotificationsThread } from '@zukhruf/sqlite-notify/thread';

await using notifications = new NotificationsThread({
  path: 'app.sqlite',
  clock: globalThis,
});
notifications.on('error', (error) => console.error(error));
await notifications.listen('jobs'); // spawns the thread; the thread makes the tables, then registers
```

## Decisions

- [ADR 0015](../adr/0015-notifications-takes-a-sqlite-database-that-the-host-built-and-provisions-its-tables-at-its-first-listen-or-notify.md): `Notifications` takes a `SqliteDatabase` that the host built, and provisions its tables at its first `listen` or `notify`, with rows `'keep'`; `install`, the `path` form and the version table go. Supersedes ADR 0014.
- [ADR 0016](../adr/0016-notificationsthread-is-built-with-new-and-its-first-call-spawns-the-thread.md): `NotificationsThread` is built with `new`, and its first call spawns the thread, which builds its own `SqliteDatabase` over the path. Amends ADRs 0012 and 0013.
- [ADR 0017](../adr/0017-the-file-records-no-release-and-one-release-of-the-package-works-on-a-file.md): the file records no release, and one release of the package works on a file. Supersedes ADR 0009.
- [ADR 0018](../adr/0018-hosts-move-with-a-migration-of-zukhruf-nx-that-rewrites-each-call-it-can-prove-and-logs-the-rest.md): hosts move with a migration of `@zukhruf/nx` that rewrites each call it can prove, and logs the rest.

| Decision                                                                           | Precedent                                                                                                                                                                                                                                                          | Whose                                                   |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------- |
| The store takes the host's `SqliteDatabase`                                        | Root ADR 0016 ("a package that is SQLite only takes `SqliteDatabase`"); `Collection` of `@zukhruf/embeddings` (`src/collection.ts`)                                                                                                                                | Ezz                                                     |
| Provision at the first `listen` or `notify`, synchronously                         | Database ADR 0002 and its amendment (SQLite `provision` is synchronous); `Collection` provisions at each operation                                                                                                                                                 | Ezz (rule); the session (which verbs)                   |
| Rows `'keep'`, not an option                                                       | Checkpoint ADR 0021, point 2 (an option with one correct value is an illegal state); every host passes `'keep'` today                                                                                                                                              | Ezz (the store owns rows); the session (the value)      |
| The host owns and closes the connection                                            | Root ADR 0016, point 1; `ConnectionOptions` today ("The caller closes it", README "The rules")                                                                                                                                                                     | Ezz                                                     |
| `NotificationsThread` with `new`, spawn at the first call                          | `SqliteJobQueueThread` of `@zukhruf/sqlite-queue` (constructor runs nothing, `start` spawns); database ADR 0002, point 3 (a failure rejects an operation the host awaits)                                                                                          | The session                                             |
| No release order                                                                   | Ezz's ruling #7567 (mixed versions are the backward compatibility he excludes). Against it: pg-boss 12.43.0 `contractor.js` `start()` and `check()`; Hangfire.SqlServer `Install.sql`; Flyway `ignoreMigrationPatterns` default `*:future`; graphile-worker 0.18.1 | Ezz, 2026-12-18 (Decided, 1)                            |
| One migration, with sqlite-queue's, that rewrites what the syntax proves, and logs | `@zukhruf/nx` `move-checkpoint-stores-to-database`, `move-mutex-database-stores-to-database` (`src/migrations/typescript-rewrite`)                                                                                                                                 | Ezz asked for one migration; the scope is the session's |

## Signatures

```ts
// @zukhruf/sqlite-notify
import type { Clock } from '@zukhruf/async';
import type { SqliteDatabase } from '@zukhruf/database/sqlite';

export class Notifications
  extends EventEmitter<{ notification: [Notification]; error: [unknown] }>
  implements AsyncDisposable
{
  /**
   * Runs no query. Throws TypeError for a database in memory, which no other
   * program can open (its connection's location() is null).
   */
  constructor(
    database: SqliteDatabase,
    options: {
      readonly clock: Clock;
      /** Rows above the lowest listener position; default 1_048_576 (ADR 0005). */
      readonly maxQueuedNotifications?: number;
    },
  );
  /** First provisions the tables (ADR 0015); then registers on the listener's own connection. */
  listen(channel: string): Promise<void>;
  unlisten(channel: string): Promise<void>;
  /** First provisions the tables, synchronously; then inserts in the open transaction or in its own. */
  notify(channel: string, payload?: string): void;
  /** Ends the listener; leaves the host's connection open. */
  [Symbol.asyncDispose](): Promise<void>;
}

// Unchanged: Notification, DisposedError, QueueFullError, and the re-exports
// DeniedError, MissingError, UnavailableError, UnsafeFolderError.
// Removed: Notifications.install, NotificationsOptions, FileOptions,
// ConnectionOptions; the path form of the constructor.
```

```ts
// @zukhruf/sqlite-notify/thread
import type { Clock } from '@zukhruf/async';

export class NotificationsThread
  extends EventEmitter<{ notification: [Notification]; error: [unknown] }>
  implements AsyncDisposable
{
  /**
   * Runs nothing. The first listen, unlisten or notify attaches the clock
   * (a clock that has attach) and spawns the thread; the thread opens the
   * file with synchronous FULL and builds a SqliteDatabase over it.
   */
  constructor(options: {
    readonly path: string;
    readonly clock: Clock;
    readonly maxQueuedNotifications?: number;
  });
  listen(channel: string): Promise<void>;
  unlisten(channel: string): Promise<void>;
  notify(channel: string, payload?: string): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}

// Removed: NotificationsThread.create.
```

Inside the package, not exported:

```ts
// src/schema.ts: a plain declaration, as provision takes it. The name and the
// text of the three tables stay those of 0.8.x, so the ledger rows of a file
// that install made match.
export const notifyDeclaration = {
  name: '@zukhruf/sqlite-notify/schema',
  statements: [
    /* zukhruf_notify_queue, zukhruf_notify_listener and its index, zukhruf_notify_channel */
  ],
} as const;
```

`Tables` (`src/tables.ts`) and `Release` (`src/release.ts`) go (Decided, 1).

## What each call does

| Call                                      | What happens underneath                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `new Notifications(database, options)`    | Reads `database.connection.location()` (no query): `null` throws `TypeError`, as today. Prepares no statement: a `prepare` on a missing table throws "no such table", so the statements are prepared after the first provision. Nothing else runs.                                                                                                                                                                                                                                                                                                                                      |
| the first `listen` or `notify`            | `database.provision(notifyDeclaration, { rows: 'keep' })`, synchronous. With `migrate` (the default), `SqliteDeclaration.apply` reads the drift with no lock, returns when the file fits, and else opens `BEGIN IMMEDIATE` and reads the objects and the ledger again inside it before it changes anything (`apply` of `packages/schema-drift/src/sqlite/sqlite-declaration.ts`). With `migrate: false`, `check` throws `SchemaDriftError`. A file whose tables 0.8.x made and whose version table is gone fits, and nothing runs but the read. Then the statements are prepared, once. |
| a later `listen` or `notify`              | The provision is settled: `provision` returns at its `#provisioned` check (`SqliteDatabase.provision` of `packages/database/src/sqlite/sqlite-database.ts`), no query.                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `notify` inside `database.transaction`    | The same connection: the provision (the first time) and the insert run inside the host's transaction. A rollback drops both, and the database forgets the provision (`#inTransaction` of `SqliteDatabase`), so the next operation runs it again. The insert uses a `SAVEPOINT` of `@zukhruf/sqlite-transaction`, as today. The wakes go out on the next microtask (ADR 0004).                                                                                                                                                                                                           |
| `listen(channel)` (first)                 | As today: opens the listener's own connection by the path of `database.connection.location()`, takes its presence, serves a socket, and inserts the listener and channel rows in `BEGIN IMMEDIATE`. The listener needs a connection of its own: `PRAGMA data_version` changes only for commits of other connections (README "The rules"; CONTEXT.md "Backstop").                                                                                                                                                                                                                        |
| `[Symbol.asyncDispose]()`                 | As today, but never closes `database.connection`: the host built it, and closes it after the dispose.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `new NotificationsThread(options)`        | Nothing runs: no thread, no clock attach.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| the first call of a `NotificationsThread` | Attaches a clock that has `attach`, spawns the thread, and the thread runs `new Notifications(new SqliteDatabase(open(path, { journal: new WriteAheadLog({ synchronous: 'full' }) })), { clock, maxQueuedNotifications })`; then the call. The thread's first call provisions there. A failed spawn or a `SchemaDriftError` rejects that call; the next call tries again, as a restart does today (`#attempt` of `src/thread/notifications-thread.ts`). The thread closes its connection at its dispose.                                                                                |

## The objects, and when they come

| Object                                                         | When                                                                               | Rows                                                                                                                                                                                                                                                                                                                         |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `zukhruf_notify_queue`                                         | the first `listen` or `notify` of each `SqliteDatabase`, once per declaration name | `'keep'`. The queue is the truth and the wake a hint (ADR 0002): a row is a notification that a listener has not read. A `'keep'` rebuild keeps `sqlite_sequence`; a `'replace'` rebuild restarts the ids at 1, and a listener whose last id is higher reads no new row (probe below; `schema.ts` comment, research 20b T2). |
| `zukhruf_notify_listener`, its index, `zukhruf_notify_channel` | the same                                                                           | `'keep'`. The rows are the registrations of live programs on the computer; the store cannot make them again, and a program registers only at its own `listen`.                                                                                                                                                               |
| the ledger `zukhruf_schema_drift`                              | the same (the database's, through schema-drift)                                    | Records that `@zukhruf/sqlite-notify/schema` owns the four objects.                                                                                                                                                                                                                                                          |
| `zukhruf_notify_version`                                       | no longer declared                                                                 | On a file of 0.8.x it holds one row, and `'keep'` refuses to drop it: the host drops it once (Decided, 2).                                                                                                                                                                                                                   |

Probe (2026-12-18, node 26.14.0, `packages/schema-drift/dist/sqlite.js`): a queue table at next id 6, rebuilt for an added column. `'keep'`: next id 6, with every row trimmed or with two left. `'replace'`: next id 1 in both cases.

## Errors

| Error                                              | When                                                                                                                                                                           | Change                                                                                                        |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| `SchemaDriftError` of `@zukhruf/schema-drift`      | The first `listen` or `notify`, on a database with `migrate: false` whose tables are missing or stale; or on a 0.8.x file that still has `zukhruf_notify_version` (Decided, 2) | From the constructor (and from `create`) to the first `listen` or `notify`; `notify` throws it synchronously. |
| `TypeError`                                        | `new Notifications` over a database in memory                                                                                                                                  | None.                                                                                                         |
| `TypeError` of `@zukhruf/database`                 | Another store gives the name `@zukhruf/sqlite-notify/schema` with other statements                                                                                             | New, and cannot happen: the statements are constants.                                                         |
| `QueueFullError`, `DisposedError`, the open errors | As today                                                                                                                                                                       | None. A failed spawn of a `NotificationsThread` now rejects its first call, not `create`.                     |

## Before and after

### zukhruf

| Site                                                                                                                                                                                                                                                                                              | Before                                                                                        | After                                                                                                                                                                                                                                                                                                                           |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Store.open` of `packages/pool/src/store.ts` (the `using database = open(file.path)` block)                                                                                                                                                                                                       | `SqliteJobQueue.install(database, { rows: 'keep' })`, which also runs `Notifications.install` | The block goes with the queue's move (#9371). Notify needs nothing there.                                                                                                                                                                                                                                                       |
| `Store.open` of `packages/pool/src/store.ts`                                                                                                                                                                                                                                                      | `const notifications = await NotificationsThread.create({ path: file.path, clock })`          | `const notifications = new NotificationsThread({ path: file.path, clock })`. A failed spawn rejects the first `listen` in `Pool` (`src/pool.ts`) and `PoolWorkers` (`src/pool-workers.ts`). Migration rewrites; the change of where it fails is logged.                                                                         |
| `SqliteJobQueue.install` of `packages/sqlite/queue/src/index.ts`                                                                                                                                                                                                                                  | `Notifications.install(database, options)`                                                    | Removed, with the queue's own `install` (#9371).                                                                                                                                                                                                                                                                                |
| `#openNotifyRoute` of `packages/sqlite/queue/src/index.ts`                                                                                                                                                                                                                                        | `new Notifications({ database: this.db, clock: { … } })`                                      | `new Notifications(<the queue's SqliteDatabase>, { clock: { … } })`: the queue takes a `SqliteDatabase` under #9371, and passes the same object. By hand, in the queue's build, which lands after this one.                                                                                                                     |
| the notify-route test of `packages/sqlite/queue/src/index.test.ts`                                                                                                                                                                                                                                | `new Notifications({ path, clock: globalThis })`                                              | `new Notifications(new SqliteDatabase(open(path)), { clock: globalThis })`, and the test closes the connection. Migration rewrites, and logs the close.                                                                                                                                                                         |
| notify's own tests (`src/install.test.ts`, `src/releases.test.ts`, about 30 `Notifications.install` calls in `src/thread/notifications-thread.test.ts`, `src/contract.test.ts`, `src/queue.test.ts`, `src/failures.test.ts`, `src/testing/program.ts`)                                            | `Notifications.install(database, { rows: 'keep' })` before each construction                  | The installs go, and `src/releases.test.ts` goes (ADR 0017). `install.test.ts` becomes the provision tests: "the first notify on a database with `migrate: false` and no tables throws `SchemaDriftError` and makes none", "the first listen makes the tables", "a second store on the same database provisions once". By hand. |
| `packages/sqlite/notify/README.md` ("Use it", "Run the notifications in a thread", "The API", "The rules", "What each call does", "The tables", "Errors"), `CONTEXT.md` ("Release", "Install"), `etc/sqlite-notify.api.md`, `etc/sqlite-notify.thread.api.md`, `docs/copied-from-sqlite-queue.md` | `install`, `create`, the version table                                                        | The new calls, in the same change. The README gets the one line of ADR 0017 (one version for each file, and a long-running process restarts after an upgrade) and the one-time `DROP TABLE zukhruf_notify_version` for a 0.8.x file, or the file deleted.                                                                       |
| `packages/schema-drift/README.md` (the consumers table, the row of `@zukhruf/sqlite-queue`, `@zukhruf/sqlite-notify`)                                                                                                                                                                             | "Export … `Notifications.install(database, { rows })`"                                        | "takes a `SqliteDatabase` and provisions at its first `listen` or `notify`, rows `keep`". By hand.                                                                                                                                                                                                                              |
| `packages/sqlite/queue/docs/adr/0010-…`, `packages/pool/docs/adr/0028-…`                                                                                                                                                                                                                          | name `Notifications.install` and `create`                                                     | The queue's ADR 0010 has its status paragraph; pool's ADR 0028 gets one with the build.                                                                                                                                                                                                                                         |
| `packages/eslint/docs/adr/0016-no-runtime-ddl-…`                                                                                                                                                                                                                                                  | names `Tables.install` of this package among the four installs                                | Unchanged (a record); `no-runtime-ddl` loses the install exemption in #9184 step (C), which this move unblocks for notify.                                                                                                                                                                                                      |

### Other repos

No file in `~/Desktop/experiments`, `~/Desktop/January` or `~/Desktop/mo` outside zukhruf imports `@zukhruf/sqlite-notify`. Two reach it through other packages:

- **elt** (`packages/sources/apple/{mail,messages,macos}`, `packages/sdks/macos/speech-models`, `packages/transcription-local`) imports `@zukhruf/pool`. `Store` is internal to the pool (`src/index.ts` exports `computerStore`, not `Store`), so elt's code does not change. Its store files on disk meet Decided, 2.
- **text2sql** (`apps/desktop/backend/src/core/background/chat-queue.ts`) builds a `SqliteJobQueue` with `useListenNotify: true` and locks `@zukhruf/sqlite-queue` and `@zukhruf/sqlite-notify` at 0.8.134 (`package-lock.json`). Its move belongs to the queue's map (#9371).

## The map of the migration

`move-sqlite-queue-and-notify-to-database`, the one migration of `@zukhruf/nx` for this package and `@zukhruf/sqlite-queue` (ADR 0018; the queue's half is in [its paper](../../../queue/docs/paper/README.md#the-map-of-the-migration)), on `rewriteTypeScript` of `src/migrations/typescript-rewrite` (with `ImportAdder`, `SqliteDatabaseWraps` and `addDependencies`). It reads each `.ts`, `.mts` and `.tsx` file that imports `@zukhruf/sqlite-notify` or `@zukhruf/sqlite-notify/thread`.

| Form in the host's code                                                   | Rewritten to                                                                                                                                       | Imports it adds                                                       |
| ------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| The statement `Notifications.install(E, { rows: R });`                    | Removed                                                                                                                                            | —                                                                     |
| `new Notifications({ database: E, clock: C, maxQueuedNotifications: M })` | `new Notifications(new SqliteDatabase(E), { clock: C, maxQueuedNotifications: M })`                                                                | `SqliteDatabase` from `@zukhruf/database/sqlite`                      |
| `new Notifications({ path: P, clock: C, maxQueuedNotifications: M })`     | `new Notifications(new SqliteDatabase(open(P, { journal: new WriteAheadLog({ synchronous: 'full' }) })), { clock: C, maxQueuedNotifications: M })` | `SqliteDatabase`; `open`, `WriteAheadLog` from `@zukhruf/sqlite-open` |
| `await NotificationsThread.create(O)` (with or without `await`)           | `new NotificationsThread(O)`                                                                                                                       | —                                                                     |
| An import of a removed type that is left with no use                      | Removed                                                                                                                                            | —                                                                     |

It logs, with the file and the line, and does not change:

- each rewritten `path` form: the connection is now the host's, and nothing closes it; add `using` or a close after the dispose;
- each rewritten `create` inside a `try` or a `.catch`: a failed spawn now rejects the first call;
- a use of the types `NotificationsOptions`, `FileOptions` or `ConnectionOptions`;
- an options object that is not a literal, or a spread (`new Notifications(options)`): the form is not provable;
- a file that wraps the same expression in `new SqliteDatabase(…)` more than once (`SqliteDatabaseWraps`): one connection takes one `SqliteDatabase`, which a queue on the same file should share.

It adds `@zukhruf/database` (and `@zukhruf/sqlite-open` when it adds `open`), at the range of the host's `@zukhruf/sqlite-notify`, to the `dependencies` of each project whose files it rewrites, and runs `formatFiles` once. Today it rewrites only zukhruf's own sites (pool, the queue test); its value is for hosts that pin 0.8.x and install later. Its log also names the one-time `DROP TABLE zukhruf_notify_version` (Decided, 2).

## Statics of #7937

#7937 lists 11 `no-static-method` sites. This move removes 6: `Notifications.install` (`src/notifications.ts`), `Tables.install`, `Tables.check`, `Tables.#settled`, `Tables.#installed` (`src/tables.ts`, the class goes), and `NotificationsThread.create` (`src/thread/notifications-thread.ts`). Five stay for #7937, all internal and unexported: `Listening.register` (`src/listening.ts`), and `ListenerPresence.#pathOf`, `take`, `lives`, `removeIfEnded` (`src/listener-presence.ts`). `Release.current` (`src/release.ts`) is a static property the rule does not list; it goes with the release file (Decided, 1).

## Decided

Ezz gave his go on 2026-12-18 in session a9043e99 ("Go, as shown"). Each question of the paper took its recommendation, except the first, which his #7567 ruling settles; they were ruled so:

1. **The release order of `zukhruf_notify_version` is dropped, and nothing replaces it ([ADR 0017](../adr/0017-the-file-records-no-release-and-one-release-of-the-package-works-on-a-file.md)).** The research recommended an order kept by `@zukhruf/database` and schema-drift's `apply`, as pg-boss, Hangfire, Flyway and graphile-worker keep one. Ezz's #7567 ruling (2026-12-07) closed support for mixed versions as the backward compatibility he excludes: one release of the package works on a file, and a long-running process restarts after an upgrade, which the README says in one line. With the version table gone, the first operation of an older release on a file that a newer release changed sees the tables as stale and rebuilds them to its own shape, dropping the newer columns (#4388). `Release` and `src/releases.test.ts` go, and #4393 closes as won't-do with the queue's twin (sqlite-queue ADR 0013). The tables of this package have kept one shape since 456f3c94 (the version table and the declaration name are the only changes of `src/schema.ts`).
2. **A file of 0.8.x needs `zukhruf_notify_version` dropped once, by the host ([ADR 0017](../adr/0017-the-file-records-no-release-and-one-release-of-the-package-works-on-a-file.md), point 4).** The declaration stops naming `zukhruf_notify_version`. The ledger says the name owns it, so `apply` removes it; with rows `'keep'` it refuses a removed table that has rows, and the table has its one row. Probed: `SchemaDriftError` "zukhruf_notify_version (table) is removed and has 1 rows. Move the rows, or apply with rows: 'replace'". With `'replace'` it drops only that table and keeps the three that fit, but `'replace'` is the wrong value for the store's next change (the ids restart). Ezz ruled on 2026-12-17 (checkpoint ADR 0021) that the data that exists never decides a design and schema-drift gets no step to move a table's ownership. So the code gets no step: the first `listen` or `notify` on a 0.8.x file throws that error, and the README, the release notes and the migration's log say: drop the table once (`DROP TABLE zukhruf_notify_version`), or delete the file. The files are the pool's store files of the machines that run elt's sources (Ezz's), and text2sql's queue file when it moves. The queue's `pgboss_version` keeps its table, with `cron_on` and without `version` (sqlite-queue ADR 0013).
3. **`NotificationsThread` has no `migrate` option ([ADR 0016](../adr/0016-notificationsthread-is-built-with-new-and-its-first-call-spawns-the-thread.md), point 4).** The thread builds its own `SqliteDatabase` inside the worker, so a check-only thread would need `migrate?: boolean` in its options, a per-store switch that database ADR 0002 rejected for a database the host builds. On SQLite the right to write a file is also the right to change its tables, and a program that notifies always writes rows, so there is no login that may write and may not make tables. A host that must only check uses `Notifications` over its own `SqliteDatabase` with `migrate: false`.
4. **The class names stay `Notifications` and `NotificationsThread`.** Postgres's `pg` client emits `notification`, and the package's words are those of `LISTEN` and `NOTIFY`; root ADR 0016 asks for one class per concept, which this is, and does not ask for a `Store` suffix. A rename (`NotificationsStore`) has no leader behind it.
5. **Rows `'keep'` are fixed by the store ([ADR 0015](../adr/0015-notifications-takes-a-sqlite-database-that-the-host-built-and-provisions-its-tables-at-its-first-listen-or-notify.md), point 4), and hosts move with one migration shared with sqlite-queue ([ADR 0018](../adr/0018-hosts-move-with-a-migration-of-zukhruf-nx-that-rewrites-each-call-it-can-prove-and-logs-the-rest.md)).**

## Built

Built on 2026-12-18 with #9371, in the order below. `Notification` is exported from `./thread`, each `prepare` runs behind the first provision, and the thread's codec carries `SchemaDriftError`. The pool's `Store.open` went too: the store is a class whose constructor runs nothing and whose first call opens it (pool ADR 0028, amendment of 2026-12-18). A provision inside a raw transaction that rolls back is #9381.

## Open

- **The build order** of #9372 and #9371: the papers, then this package's build, then the queue's, then the migration, then #9184 step C, then the release.
- **The thread entry's API report** warns that `Notification` and `FileOptions` are forgotten exports (`etc/sqlite-notify.thread.api.md`). With the options inline, `FileOptions` leaves the report; `Notification` should be exported from `./thread` too.
- **The prepared statements** move from the constructor to after the first provision. A store that prepares in its constructor fails with "no such table" on a new file; the build must keep each `prepare` behind the provision.
- **The pool's `Store.open`** (a static of `@zukhruf/pool`) stays; it is another package's item.
- **ADRs 0001, 0009, 0012, 0013 and 0014 have status paragraphs** that name the parts ADRs 0015 to 0017 supersede; ADR 0012's "the thread opens the file" stays true.
