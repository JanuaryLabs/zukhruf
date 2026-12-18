# `NotificationsThread` is built with `new`, and its first call spawns the thread

Status: Accepted 2026-12-18 (backlog #9372).

Decision-makers: Ezz, who gave his go on 2026-12-18 in session a9043e99 ("Go, as shown"); the researcher of that session drafted the design. Root ADR 0016 rules out static factories; `NotificationsThread.create` is one (#7937). The paper is [docs/paper/README.md](../paper/README.md).

A `DatabaseSync` cannot cross a thread, so the thread form cannot take the host's `SqliteDatabase` ([ADR 0012](./0012-the-notifications-run-in-a-thread-of-their-own.md)). Today `create` attaches the clock, spawns the thread and waits for its first open; a host first opens a connection of its own to run `install` ([ADR 0014](./0014-the-host-installs-the-tables-and-the-constructor-only-checks-them.md), Consequences).

## Decision

1. `new NotificationsThread({ path, clock, maxQueuedNotifications? })`. The constructor runs nothing: no thread, no clock attach.
2. The first `listen`, `unlisten` or `notify` attaches a clock that has `attach`, spawns the thread, and waits for it. A failure rejects that call; the next call tries again, as a restart does today.
3. The thread builds `new SqliteDatabase(open(path, { journal: new WriteAheadLog({ synchronous: 'full' }) }))`, and a `Notifications` over it, which provisions at its first operation ([ADR 0015](./0015-notifications-takes-a-sqlite-database-that-the-host-built-and-provisions-its-tables-at-its-first-listen-or-notify.md)). It closes the connection at its dispose.
4. The thread has no `migrate` option (paper, Decided 3). A host that must only check uses `Notifications` over its own `SqliteDatabase` with `migrate: false`.

## Considered Options

- **A `connect()` that the host awaits, as `pg`'s `Client.connect`.** It adds a phase in which `listen` is illegal, which the type cannot rule out.
- **Spawn in the constructor.** A failure would reject a promise that nobody awaits, the reason database ADR 0002 gives against provisioning in a constructor.
- **An exported function `openNotificationsThread()`.** Ezz rejected module functions as statics in disguise (root ADR 0016, Considered Options).

## Consequences

- A host writes no `install` for the thread; the pool's `Store.open` loses its `using database = open(…)` block (with the queue's move, #9371).
- A failed spawn rejects the first `listen` of `Pool` and `PoolWorkers`, not `Store.open`.
- `SqliteJobQueueThread` has the same shape: its constructor runs nothing, and `start` spawns.
- This supersedes the `create` of ADR 0012 and the moment of the attach in [ADR 0013](./0013-a-clock-that-has-attach-waits-for-the-thread.md): the clock attaches at the first call, before the first thread opens.
