# The thread form takes the path, and builds its database inside its thread

Status: Accepted 2026-12-18 (backlog #9371).

Decision-makers: Ezz, who gave his go on 2026-12-18 in session a9043e99 ("Go, as shown"), in the frame of root ADR 0016. The researcher of that session drafted the design. The paper is [docs/paper/README.md](../paper/README.md).

`SqliteJobQueueThread` runs the engine in a worker thread ([ADR 0008](./0008-the-engine-runs-in-a-thread-of-its-own-and-the-handlers-stay-on-the-host.md)). A `DatabaseSync` cannot cross a thread, so the thread takes a `path`, and builds `new SqliteJobQueue({ path })` on its side (`QueueThread.open` of `src/thread/queue-thread.ts`, `EngineOptions` of `src/thread/protocol.ts`). Today the host must also open a connection of its own just to run `install` (`Store.open` of `packages/pool/src/store.ts`; README "Install the tables").

## Decision

1. **`new SqliteJobQueueThread({ path, resourceLimits?, …SqliteJobQueueOptions })`, unchanged for the host.**
2. **In the thread, `open` builds the engine's database.** It runs `open(path, { journal: new WriteAheadLog({ synchronous: 'full' }) })` ([ADR 0005](./0005-the-queue-keeps-the-durability-of-pg-boss.md)), then `PRAGMA busy_timeout = 0` ([ADR 0009](./0009-a-write-that-meets-the-lock-of-another-process-waits-for-it-off-the-thread-until-stop.md), after the open, as sqlite-open ADR 0009 asks), then `new SqliteDatabase(connection)` and `new SqliteJobQueue(database, options)`. The thread closes the connection when it ends.
3. **The first call of the engine provisions inside the thread** ([ADR 0012](./0012-the-queue-takes-a-sqlite-database-that-the-host-built-and-provisions-its-tables-at-its-first-operation.md)). A host makes no connection for the tables.
4. **The thread has no `migrate` option; its database is built with `migrate` at its default.** No caller needs a check-only thread. A host that must only check builds `SqliteJobQueue` over its own `SqliteDatabase` with `migrate: false`.

## Considered Options

- **The thread takes a `SqliteDatabase` and reads `connection.location()` to open the file again in the thread.** The host would build a connection that does nothing, and the route would depend on a fact of the data (a file, not memory), not on the type.
- **The host keeps installing before the thread starts.** That needs an exported install, which root ADR 0016 removes.
- **A `migrate?: boolean` beside `path`.** A per-store switch that database ADR 0002 rejected for a database the host builds; on SQLite the right to write a file is also the right to change its tables.

## Consequences

- pool's `Store.open` drops its install block. `new NotificationsThread({ path })` provisions notify's tables in its own thread (sqlite-notify ADR 0016).
- A thread that starts again on a file that was lost makes the tables again at its first call. The `SchemaDriftError` of [ADR 0010](./0010-the-host-installs-the-tables-and-start-only-checks-them.md), Consequences goes.
