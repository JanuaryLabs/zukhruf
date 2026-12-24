# SQLite notify

A program sends a notification on a channel, in its transaction. Each program that listens on that channel, on the same SQLite file and the same computer, gets it after the commit. This package gives Postgres's `LISTEN` and `NOTIFY` for one SQLite file.

## Language

**Notification**:
One message that a sender sends on a channel: the channel, the payload and the process id. It is one row of the notification queue. Postgres's word, and the `Notification` type of `pg`.
_Avoid_: Event, message, signal (a signal is how Postgres wakes a session)

**Channel**:
The name that a sender sends on and a listener listens on. 1 to 63 bytes in UTF-8, as a Postgres identifier (`NAMEDATALEN` 64). Postgres's word.
_Avoid_: Topic, queue (the queue is the table), subject

**Payload**:
The text that a notification carries. Shorter than 8000 bytes; `''` when the sender gives none. Postgres's word.
_Avoid_: Data, body, content

**Process id**:
The `process.pid` of the program that sent a notification. Postgres gives the process id of the sender's server process; `pg` calls the field `processId`.
_Avoid_: Sender id, pid (the field is `processId`), session id

**Sender**:
A program that calls `notify`. It writes the row in its transaction, and the wakes after it.
_Avoid_: Publisher, producer, notifier

**Listener**:
One `Notifications` that listens on at least one channel. It serves one socket, has one row in the listener table, and reads the notification queue on its own connection. Postgres says "listening session"; `async.c` says listener.
_Avoid_: Subscriber, consumer, watcher

**Listener id**:
16 random bytes in hex that a first `listen` gives a new listener (`randomBytes(16)` in `src/listening.ts`). It is the key of the listener row and the name of the listener's socket. The next first `listen` gives a new listener id.
_Avoid_: Listener key, socket name, session id

**Notification queue**:
The table `zukhruf_notify_queue`. Each row is one notification, written in the sender's transaction. Postgres's name for its own queue (`async.c`). It is the truth: a listener gives its caller only what it read here.
_Avoid_: Log, outbox, board (a word of the research), messages table

**Registration**:
The `BEGIN IMMEDIATE` transaction of the first `listen`: it inserts the listener row with its address, reads the highest id as the position, and inserts the channel row. Postgres says register (`asyncQueueRegister`).
_Avoid_: Subscribe, join, connect

**Address**:
Where a listener serves its socket: a socket path on macOS and Linux, a pipe name on Windows. The listener table keeps it.
_Avoid_: Endpoint, port, URL

**Socket folder**:
The folder of the socket files of one user: `/tmp/zukhruf-sqlite-notify-<uid>`, mode `0700`. Ours, not an industry term; tmux has the same folder for its own sockets.
_Avoid_: Runtime directory (`XDG_RUNTIME_DIR` is another folder), socket directory, temp folder

**Wake**:
What makes a listener read the queue: a sender's connection that comes to its socket, one byte that a sender writes on it when its transaction ends, or the end of the connection, which the kernel gives when the sender ends in any way (ADR 0019). It carries nothing of the notification: it says "read the queue". Postgres's comments say a sender wakes a listener; Postgres sends a signal for it.
_Avoid_: Notification (a notification is a row), ping, message

**Position request**:
The byte that a sender writes to each laggard when it finds the notification queue full. It is a wake that also asks: the listener reads, then writes its position at once (ADR 0019). Ours: Postgres's listener advances its position at each read, so its sender never asks.
_Avoid_: Flush, acknowledgement, ping

**Full listen queue**:
The kernel's queue of connections that a listener's socket has not accepted, when it holds no more: 128 on macOS, 512 on Linux. A connect is then refused, although the listener lives. The listener reads when it accepts a connection of the queue, so a connect refused after the commit loses nothing (ADR 0019). listen(2) calls its size the backlog.
_Avoid_: Full queue (that is the notification queue), busy listener

**Error**:
The event after which a listener can have a notification that it does not know of. The host then reads its state again (ADR 0019).
_Avoid_: Failure event

**Warning**:
The event of a failure that keeps no notification from a listener, for example a position write on a full disk (ADR 0019). pg-boss has the same two events.
_Avoid_: Soft error, notice

**Highest id**:
The highest id that the notification queue ever gave a row: the `seq` of `zukhruf_notify_queue` in `sqlite_sequence` (`HIGHEST_ID` in `src/schema.ts`). It stays right when the trim removed every row, because `AUTOINCREMENT` never gives an id again. The registration reads it as the position, and a channel delivers only the rows above the highest id at the commit of its `listen`.
_Avoid_: Max id (`max(id)` falls when the trim removes the last rows), tail, head

**Position**:
The highest id that a listener has read, as the listener row keeps it. The listener writes it in the read of a wake, at most once a second, and at once at a position request, so it can be behind the listener's last id. Postgres's word (`QueuePosition`).
_Avoid_: Cursor, offset, checkpoint (a WAL checkpoint moves the WAL into the database)

**Last id**:
The highest id that a listener has read, in its memory. It is never behind the position.
_Avoid_: Position (the position is the stored one), watermark

**Trim**:
The delete of the rows below the lowest position, which a sender does in its transaction, at most once a second. Postgres calls it advancing the tail (`asyncQueueAdvanceTail`); the delete of rows is ours.
_Avoid_: Prune, vacuum, cleanup, truncate

**Full queue**:
A queue with `maxQueuedNotifications` rows above the lowest position. `notify` then throws `QueueFullError`, so its transaction does not commit. Postgres's rule and message: "too many notifications in the NOTIFY queue".
_Avoid_: Overflow, backpressure, limit reached

**Dead listener**:
A listener whose connect rejected with `NoServerError` of `@zukhruf/pipes` (cause `ECONNREFUSED`, `ENOENT`, `ENOTSOCK` or `ECONNRESET`), or that closed the sender's connection and whose presence is free. Outside Linux, an `ECONNREFUSED` makes it dead only when its presence is free or missing (ADR 0011). The sender removes its rows in its next transaction, and again in each later one until the removal is known to have committed: at once after a transaction of its own, or by a read on the next microtask after the caller's transaction. Then it removes the socket file, and sweeps the presence files of the listeners that ended (ADR 0010, ADR 0011).
_Avoid_: Stale listener, zombie, orphan

**Presence**:
A listener's membership, under its id, in the `PresenceGroup` of `@zukhruf/fs` of the database: the kernel lock on its file `<database>.listeners/<listener id>.presence`, held from before its row is inserted until after its row is removed. The kernel frees it when the listener's process stops. A sender reads it after a refused connect outside Linux, and after a listener closed the connection: locked, the listener lives; free or missing, it is dead (ADR 0011, ADR 0019).
_Avoid_: Heartbeat, lock file, pid file

**Laggard**:
A listener at the lowest position, when that position is below the highest id. The trim waits for it. At its trim, a sender wakes each laggard, whatever its channels, and when it finds the queue full, it sends each one a position request. Postgres's comment says a listener that is "far behind" (`SignalBackends`, `async.c`).
_Avoid_: Straggler, slow consumer, blocker

**Database**:
The `SqliteDatabase` of `@zukhruf/database` that the host builds once over its own connection to the file, and that `Notifications` takes (ADR 0015). The host opens the connection with `journal_mode = WAL` and `synchronous = FULL` (`open(path, { journal: new WriteAheadLog({ synchronous: 'full' }) })` of `@zukhruf/sqlite-open`), and closes it after the dispose; the package never closes it. Every store on that connection takes the same database. `NotificationsThread` builds its own in its thread, over the path.
_Avoid_: Connection (the `DatabaseSync` under it), store, pool

**Provision**:
What the first `listen` or `notify` of a `Notifications` does before any statement: `database.provision` of the declaration `@zukhruf/sqlite-notify/schema`, with rows `'keep'`, once for each database (ADR 0015). It makes or fixes the tables; with `migrate: false` it only checks them. The host writes no step for the tables.
_Avoid_: Install (the call of 0.8.x that it replaced), migrate, create

**Release**:
A published version of this package, by the `version` of its `package.json`. One release works on a file: the file records no release, and a newer release brings an older file's tables up to its shape at its first provision (ADR 0017). A file of 0.8.x keeps the table `zukhruf_notify_version`, which the provision refuses to drop; the host drops it once, or deletes the file.
_Avoid_: Schema version (no person keeps a schema number), migration, user_version

**Thread form**:
`NotificationsThread`, from `@zukhruf/sqlite-notify/thread`: a `Notifications` in a worker thread of its own, so its synchronous transactions never block the host. Its `notify` resolves after its own commit and cannot join a transaction of the caller (ADR 0012). `@zukhruf/sqlite-queue` names its thread form the same way.
_Avoid_: Worker (paper v2's name, `NotificationsWorker`), async notifications, off-thread notifications

**Host**:
The thread that made a `NotificationsThread`, where the `notification`, `error` and `warning` events are emitted.
_Avoid_: Main thread (a host can be a worker thread too), parent, client

**Host clock**:
The clock of a thread form that is not `globalThis`. The thread arms each of its timers on it and reads its time from the host (ADR 0012).
_Avoid_: Remote clock (the word of the paper), proxy clock, fake clock
