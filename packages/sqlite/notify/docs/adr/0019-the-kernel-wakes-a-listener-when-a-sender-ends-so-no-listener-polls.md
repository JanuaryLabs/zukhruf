# The kernel wakes a listener when a sender ends, so no listener polls

Status: Accepted 2026-12-24 (backlog #10042).

Decision-makers: Ezz, on the direction ("Kernel wake", 2026-12-24); the session that built #10042, from the probes and the sources below, for the rest.

A listener read `PRAGMA data_version` each second, and read the queue when it changed. This backstop found a row whose wake was lost ([ADR 0002](./0002-the-queue-is-the-truth-and-the-wake-is-a-hint.md)). Its reasons were a sender that died between its commit and its wake, and a caller's transaction that stayed open across an `await` ([ADR 0004](./0004-the-wake-goes-out-after-the-synchronous-transaction.md)). The backstop also wrote the listener's position. Each idle listener paid for it, and a position write that failed on a full disk gave the same `error` each second, although no notification was lost: 10 errors in 10 s.

Postgres has no such poll. A sender signals each listening backend after its commit, the signal sets the latch of an idle backend, and the backend then reads the queue (`src/backend/commands/async.c` at `REL_18_1`, `:78-108`, `SignalBackends` at `:1581`). A backend that crashes between the commit and the signal makes the server restart, which ends every listening session, so Postgres has no lost signal to find. Here a sender can die alone. But all the programs run on one computer, and its kernel closes the sockets of a process that ends, however it ends. The other side then reads the end of the connection. The end is an event, not a poll.

## Decision

**A sender connects to each listener inside its transaction, and the connection that comes, a byte on it, and its end are each a wake.** No part of the package reads on a period.

- `notify` reads the addresses in the transaction, after the insert, and connects to each listener that it has no connection to. On macOS and Linux, a connect to a Unix socket is complete in the kernel when `net.connect` returns, before the event loop turns. So the connection is there before the commit, also when the listener has not accepted it. When the sender ends after the commit, the listener reads the row. When it ends before the commit, the listener finds nothing.
- The byte is the wake of a sender that lives. It goes out when the transaction ends.

**The wakes go out inside the call that ends the transaction.** A sender can work on for seconds after its commit, with no turn of its event loop. A wake on the next microtask waited for all of that work: 5 s of work made the notification 5 s late, where the backstop found it in one second at most.

- `node:sqlite` has no commit hook, but Node.js publishes on the `sqlite.db.query` diagnostics channel after each statement that a connection finished, inside the call that ran it. `notify` subscribes in the transaction. At each message the sender reads `isTransaction`. When the transaction ended, by a commit, a rollback or an error, the sender unsubscribes and writes the wakes. This is one rule for a transaction of `notify`'s own, for a caller's, and for one that stays open across an `await`. Outside such a transaction there is no subscriber, and Node.js then publishes nothing.
- The kernel has the byte when `socket.write` returns, but Node.js writes only on a connection whose connect it has reported, on a turn of the event loop. Until then, the sender closes the connection and makes a new one, and the kernel gives the listener both events at once. So the first notification of a sender makes two connects to each listener, and each later one in the same turn makes one.
- A wake is written each time, with no wake in flight and no owed wake ([ADR 0003](./0003-no-hub-each-listener-serves-its-own-socket.md)): an owed wake waited for the sender's event loop.
- When the kernel takes no more bytes, one byte waits in Node.js for the next turn of the event loop. The listener can read all its wakes before that turn, and sleep. So each wake until then is a new connection, which the sender ends at once. The listener reads when it comes, and a hung listener holds no bytes for it.
- The listener of the sending instance still reads on the next microtask. Its caller is inside `notify` or its own `COMMIT` until then.

**A connect that a full listen queue refused is tried once more, after the commit.** macOS gives `ECONNREFUSED` for a live listener with 128 connections in its queue, and Linux gives `EAGAIN` with 512 ([ADR 0011](./0011-a-refused-connect-removes-a-listener-only-when-its-presence-is-free.md)).

- A refusal after the commit is as good as a wake. A connection that waits in the queue is taken after that moment, and the listener reads when it takes one.
- A refusal before the commit proves nothing: the listener can empty its queue and read before the commit. The new connect at the end of the transaction covers it.
- Thus a full queue is no failure, and nothing goes to `error` for it.

**A listener writes its position in the read of a wake.** It writes when its last write was 1 second ago or more, or when a sender requests it.

- A `notify` that finds the queue full throws `QueueFullError`, and sends a position request to the listeners at the lowest position. The request is a byte with another value than the wake. The listener reads, then writes its position at once, so a later `notify` finds room. Without the request, a queue that filled inside one second would stay full: no notification commits, so nothing wakes the listener.
- The request goes out when a connection takes it. For a connection that Node.js has not reported yet, that is a turn of the sender's event loop later. No notification waits for it. A sender that ends before that turn sends none, and the next refused `notify` requests again.
- The trim needs no request: it runs at most once a second, and its wakes come with a new row ([ADR 0010](./0010-the-trim-wakes-the-laggard-and-a-dead-listener-is-forgotten-once-its-rows-are-gone.md)).
- A write that fails is not tried again on a period. The next wake tries.
- The trim stays in the sender's transaction, at most once a second on `clock.performance.now()`. It never ran on the backstop, and it arms no timer.

**The event says whether a notification can be missing.**

- `error`: a listener can have a notification that it does not know of. A read of the queue failed, a listener of `notification` threw, or a connect to a live listener failed twice. The host reads its state again.
- `warning`: no notification is missing. A position write failed, a socket file or a presence file could not be removed or read, or the check of a removal failed. A position write that finds the file busy gives nothing, as before.

**A connection that a live listener closes does not remove its rows.** A program with no free file descriptor accepts a connection and closes it at once (libuv, `src/unix/stream.c`, `uv__emfile_trick`). The sender counted it as dead and removed its rows. The backstop hid that; without it, the listener would hear nothing more. So the sender asks the presence at a close, as it does at a refused connect.

## Considered Options

- **Keep the backstop, or make its period longer.** pg-boss and DBOS keep a poll beside `NOTIFY`, because their listener is on another computer, where a lost connection can stay silent. On one computer the kernel tells.
- **A position write at each wake.** A listener that wrote at each wake took the write lock from the senders: 535 sends a second in place of 6448 with 12 listeners, and 1135 in place of 5582 to 8337 with one, on macOS; 912 in place of 3788 with 12 on Linux. The selected rule cost nothing that the runs could tell from noise.
- **A position write only once a second, with no request.** A queue that filled inside that second stays full for the next `notify` too, however much later it comes.
- **A position write at each wake that brought no row, as the sign of a sender that waits.** This change had it first. But a listener often reads a row before the wake of that row comes, and that wake then brings none. A new sender that called `notify` 500 times in one turn with 12 listeners caused about 5980 position writes and was blocked for 837 to 874 ms on macOS. With the request there are 12 writes, in 211 to 250 ms. To leave out only the wakes at the end of a connection changed nothing (5943 to 5960 writes). To end the old connection after the new one gave about 70 writes, but up to 1662 in a burst of 2000 on a busy computer.
- **A byte that waits in Node.js as the wake.** This change had it first, on the claim that the listener still had wakes to read. The notification then waited for as long as the sender was busy (Confirmation).
- **A new connection in place of the full one.** A hung listener would then hold a full socket for each connection in its listen queue, 512 on Linux.
- **The wakes on the next microtask, and once more at the end of a transaction that is still open then.** This change had it first. A sender that is busy after its commit delays the notification for as long as it is busy, with no bound.
- **An abort of the first connection alone, with no new connect.** The abort is a wake too, but a full listen queue can have refused that connection, and then its end is no event.
- **`database.setAuthorizer` to see the `COMMIT`.** It is called when a statement is prepared, not when it ran, and a connection has one authorizer, which belongs to the host.
- **Wait for the write lock of the file to learn that a transaction ended.** SQLite waits for a lock with sleeps, so this is a poll under another name.
- **A file that `fs.watch` watches.** It lost wakes on macOS ([ADR 0002](./0002-the-queue-is-the-truth-and-the-wake-is-a-hint.md)).
- **One `error` event, with a class for each failure that loses nothing.** Each host must then know the classes. A host that reads its state again at each `error` is right with no check when the two are two events, as `warning` and `error` are in pg-boss.

## Consequences

- An idle listener holds no timer and does nothing until a wake.
- A listener reads up to three times for a sender's first notification: at the first connection, at its end, and at the second one. A read that finds nothing costs one indexed `SELECT`.
- The wakes are a part of the time of the `notify` or the `COMMIT`: 0.090 ms in place of 0.061 at the median with 12 listeners.
- Each statement that a caller runs after a `notify` in the same transaction costs about 0.45 µs more, because Node.js publishes it: 40 ms in place of 17 for 50,000 inserts.
- A new sender that calls `notify` many times in one turn makes one connect to each listener for each call. With 12 listeners, 500 calls take 211 to 250 ms in place of 36 to 40 with the release before, and 2000 calls take 693 to 724 ms in place of 106 to 136. With one listener, 2000 calls take 165 to 200 ms in place of 108 to 162. The next turn has the connections, and each `notify` then writes one byte. This cost is the connects: against listeners of the release before, the 500 calls take 199 ms.
- Each of these connects also keeps about 9 KB in the sender until its event loop turns, so the memory of a burst in one turn has no limit. An `await` of code that does no real I/O does not turn the loop. A burst in one transaction avoids both the time and the memory, because it wakes each listener once. A turn of the event loop after the first call avoids them only while each listener keeps up (Confirmation). The package sets no limit, because a connect that it does not make is a late wake.
- A listener that is hung, or that was busy until its socket was full, takes these connects from a sender with a known connection too, until the sender's next turn, also after the listener has read everything. The turn after the first call does not help there. The one transaction does.
- A hung listener holds at most what its socket takes, 8192 unread wakes on macOS and 278 on Linux, and the connections of its listen queue, which are empty.
- A lost wake no longer has a bound of one second. These cases remain, and in each one the notification waits in the queue for the next wake of that listener:
  - The queue refused the connect inside the transaction, the listener then emptied its queue and read before the commit, and the sender was killed after the commit and before its second connect, which the same `COMMIT` call makes.
  - The sender's program cannot open a socket, for example with no free file descriptor. `error` tells the sender.
  - The listener's program has no free file descriptor when the wake comes. Nobody is told.
  - The host disposes the `Notifications` inside a transaction that it commits later. Dispose after the transaction ended.
- A live listener whose socket file another program deleted loses its rows at the next send, as before. It then hears nothing, because no sender can reach it. The backstop still read for it before. The cleaner of `/tmp` on macOS deletes only regular files (`/usr/libexec/tmp_cleaner`, `find … -type f`), so it keeps a socket.
- Windows is not run. A connect to a named pipe can wait for a free instance there, so the connection can come after the commit.
- `sqlite.db.query` is a part of Node.js that this package now needs for every wake. It was run on Node 26.13.1 and 26.15.1.

## Confirmation

Probes on the built package, with real processes and files, on 2026-12-24: macOS 27.2 with Node 26.13.1, and Linux (`node:26-alpine`) with Node 26.15.1.

- **A sender killed with `SIGKILL` inside its `COMMIT`, before its wake**: 40 of 40 notifications heard on each system, 10 for each of a new and a known connection, in a transaction of `notify`'s own and in a caller's. Without the connect inside the transaction, 0 of 10 are heard from a new sender.
- **A sender that works for 2 s after each of three commits, with no turn of its event loop**: each notification heard at most 2.8 ms after its commit on macOS and 1.1 ms on Linux, for a new and a known connection, in a transaction of `notify`'s own and in a caller's. With 5 s of work, the wake on the microtask took 5003 to 5009 ms, and the release before 744 to 950 ms.
- **A full listen queue** (128 connections on macOS, 512 on Linux): 10 `notify` calls made 20 connects, then 3 s with 0.07 ms of CPU on macOS and 0.55 ms on Linux. After `SIGCONT` the listener heard all 10. When the queue refused the connect and was emptied before the commit, the listener heard the notification 0.20 ms after the commit on macOS and 1.90 ms on Linux. No `error` and no `warning`.
- **A transaction held for 300 ms across an `await`**: nothing before the commit; after it, 0.71 ms to another program and 0.67 ms to the same instance on macOS, 3.13 and 3.92 ms on Linux. No subscriber stays on the channel.
- **A listener that starts while a sender is in its transaction**: its registration waits for the write lock, so it is before or after the whole transaction. A deferred transaction that read before the registration fails its `notify` with `SQLITE_BUSY_SNAPSHOT`. 25 listeners that started during 421 transactions had 0 gaps.
- **A full disk**: the release before gave 10 `error` events in 10 s. Now 2 `warning` events come with the wakes of the one notification, and none after.
- **An idle listener for 30 s**: `process.getActiveResourcesInfo()` names no `Timeout`. It used 0.20 ms of CPU, and the thread form 0.34 ms. A Node process that listens to nothing used 0.20 ms.
- **A listener with no free file descriptor**: the sender's connection closed, the listener kept its row, and it heard all 3 notifications at the first wake after it had descriptors again, on both systems.
- **A listener that falls behind in a burst**: a sender with a known connection commits 2000 notifications in one turn, the listener works for 100 ms on the first one, and the sender then works on for 3 s. On Linux, where the socket is full at 278 wakes, the listener heard the last one at its commit in 8 of 8 runs. When a byte that waited in Node.js was the wake, it came 3014 to 3019 ms late in 6 of 8 runs, with up to 1716 of the 2000. The release before took 565 ms at most. On macOS, a listener that was stopped with 9000 unread wakes, read them, and slept, heard the next one after 1 ms at most; before, after 3001 to 3006 ms. A connection that ended before the listener accepted it also woke it: 0.3 to 2.9 ms after `SIGCONT` in 6 of 6 runs, 3 on each system.
- **A full notification queue** (5 rows, and 9000 with a stopped listener whose socket was full too): after one `QueueFullError`, the `notify` 50 ms later found room, for a new and a known sender, on both systems.
- **The senders' rate**, one `notify` a turn, against the release before. With one listener: 16029 and 17010 sends a second before, 16004 and 16450 after. With 12: 9270 and 8196 before, 8948 and 8969 after.
- **The memory of a burst in one turn**, on macOS on 2026-12-25, as the resident memory of the sender:
  - A new sender with 12 listeners reached 4.6 GB at 45,000 calls, and Node.js then ended with "JavaScript heap out of memory". The release before made 50,000 calls with 102 MB.
  - With one listener, 100,000 calls took 1014 MB in place of 102. With 4 listeners and an `await` of an `async` function that only calls `notify`, 20,000 calls took 820 MB in place of 89.
  - A sender with a known connection to one stopped listener took 580 MB for 60,000 calls, in place of 91.
  - The two ways around it, with 12 listeners that kept up and 50,000 calls: 186 MB when the event loop turned once after the first call, and 111 MB in one transaction.
  - The same two ways, with one live listener that was busy for 1000 ms at the first notification of the burst, and 60,000 calls: 579 MB with the turn, and 96 MB in one transaction. The listener heard all 60,001 notifications each time.

Tests: "a sender program killed before its wake: the end of its connection wakes the listener", on both forms with a clock that never moves, and "a transaction held open across an await gets its wake after the commit" (`src/contract.test.ts`). The sender program of the first kills itself inside its `COMMIT`, before the package hears of it.
