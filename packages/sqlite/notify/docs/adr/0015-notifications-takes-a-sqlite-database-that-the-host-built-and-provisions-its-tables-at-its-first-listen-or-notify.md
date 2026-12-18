# `Notifications` takes a `SqliteDatabase` that the host built, and provisions its tables at its first `listen` or `notify`

Status: Accepted 2026-12-18 (backlog #9372).

Decision-makers: Ezz, who gave his go on 2026-12-18 in session a9043e99 ("Go, as shown"). He ruled on 2026-12-17 that a store is one class over a database that the host builds once, and provisions its own tables at its first operation ([root ADR 0016](../../../../../docs/adr/0016-a-store-is-one-class-for-each-concept-over-a-database-that-the-host-builds-once.md); [database ADR 0002](../../../../database/docs/adr/0002-a-database-provisions-each-declaration-once-at-the-first-operation-of-a-store-and-migrate-false-only-checks.md)). The researcher of that session drafted the design. The paper is [docs/paper/README.md](../paper/README.md).

Today the host calls `Notifications.install(database, { rows })` before the first construction, and the constructor only checks the tables ([ADR 0014](./0014-the-host-installs-the-tables-and-the-constructor-only-checks-them.md)). The constructor takes either a `DatabaseSync` of the host or a `path`, from which it opens and later closes a connection of its own.

## Decision

1. `new Notifications(database: SqliteDatabase, { clock, maxQueuedNotifications? })`. The constructor runs no query. It reads `database.connection.location()` and throws `TypeError` for a database in memory, as today.
2. The `path` form goes. The host builds the connection and closes it after the dispose; the store never closes it.
3. The first `listen` and the first `notify` call `database.provision({ name: '@zukhruf/sqlite-notify/schema', statements }, { rows: 'keep' })`, synchronously, before any statement of the store. The statements are prepared after it, once.
4. `rows` is `'keep'`, fixed by the store; the host cannot change it. The queue rows are notifications that a listener has not read ([ADR 0002](./0002-the-queue-is-the-truth-and-the-wake-is-a-hint.md)); the listener and channel rows are the registrations of live programs; and a `'keep'` rebuild keeps `sqlite_sequence`, where a `'replace'` rebuild restarts the ids and a listener with a higher last id reads nothing new.
5. The declaration keeps its name and the text of its three tables, so the ledger rows of a file that `install` made match, and the first provision reads and changes nothing.
6. `Notifications.install`, `Tables`, the types `NotificationsOptions`, `FileOptions` and `ConnectionOptions`, and the table `zukhruf_notify_version` go ([ADR 0017](./0017-the-file-records-no-release-and-one-release-of-the-package-works-on-a-file.md)).

## Considered Options

- **Keep the `path` form beside the database form.** The store would build a database the host does not see, so two stores on one file would provision on two objects and the host could not set `migrate: false`. Root ADR 0016, point 1.
- **A `rows` option on the store.** An option with one correct value is an illegal state (checkpoint ADR 0021).
- **Provision in the constructor.** Database ADR 0002, point 3: a constructor runs no query, so the order of building stores does not matter.
- **Provision at `unlisten` and dispose too.** Neither touches a table unless a `listen` ran first, which provisioned.

## Consequences

- `SchemaDriftError` moves from the constructor to the first `listen` or `notify`; `notify` throws it synchronously.
- A `notify` inside `database.transaction` provisions inside the host's transaction the first time; a rollback drops the tables, and the database forgets the provision (database ADR 0002, amendment).
- The listener keeps its own connection, opened by the path of `database.connection.location()`: `PRAGMA data_version` sees only the commits of other connections.
- `SqliteJobQueue` passes its own `SqliteDatabase` (backlog #9371), so the queue and its notifications provision on one object.
- The package depends on `@zukhruf/database`, and no longer on `@zukhruf/schema-drift` directly.
- This supersedes ADR 0014, and the `{ path }` or `{ database }` form of [ADR 0001](./0001-postgres-listen-and-notify-on-one-sqlite-file.md).

## Confirmation

- Probe 2026-12-18 (node 26.14.0, `packages/schema-drift/dist/sqlite.js`): a queue table at next id 6 rebuilt for an added column keeps next id 6 with `'keep'`, and restarts at 1 with `'replace'`.
- Tests to write: the first `notify` over a database with `migrate: false` and no tables throws `SchemaDriftError` and makes none; the first `listen` makes the tables; two stores on one database provision once; a rolled-back first `notify` provisions again at the next one.
