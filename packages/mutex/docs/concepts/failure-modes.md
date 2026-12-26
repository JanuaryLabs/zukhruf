# Failure modes

A lock store must also work when something stops. This page tells you what each lock store does when a holder or a coordinator stops or freezes, and when the session of a network lock store ends.

## Four kinds of failure

- **A holder stops.** Its process or thread ends before it releases the key, for example after a crash or `SIGKILL`.
- **A holder freezes.** Its process stays alive but does not run, for example during `SIGSTOP` or a long pause. To other processes, a frozen holder looks the same as a slow holder.
- **A coordinator stops.** This applies only to the lock stores that use a coordinator: `ThreadStore`, `IpcStore`, and `SocketStore`. For `ThreadStore`, the coordinator's thread stops only together with the workers that it started, so no holder or waiter is left.
- **A session ends.** This applies only to a network lock store: `PostgresStore`. The server releases the key of a session that ends, also when its holder still runs.

## What each lock store does

| Lock store             | A holder process stops                                                                      | A holder thread stops                        | A holder freezes                                                                                                                          |
| ---------------------- | ------------------------------------------------------------------------------------------- | -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `MemoryStore`          | The lock stops with the process.                                                            | — (one instance cannot be shared by threads) | Waiters wait.                                                                                                                             |
| `ThreadStore`          | The lock stops with the process.                                                            | Released when the worker emits `exit`.       | Waiters wait.                                                                                                                             |
| `IpcStore`             | Released in approximately 2 ms. The parent sees the connection close.                       | —                                            | Waiters wait.                                                                                                                             |
| `TicketQueueFileStore` | Released. The kernel ends the presence of the holder, and a waiter removes its ticket.      | Released.                                    | Waiters wait.                                                                                                                             |
| `LockFileStore`        | Released. The kernel ends the presence of the holder, and a waiter removes its lock file.   | Released.                                    | Waiters wait.                                                                                                                             |
| `SqliteStore`          | Released. The kernel removes the file lock.                                                 | Released.                                    | Waiters wait.                                                                                                                             |
| `SocketStore`          | Released in approximately 2 ms. The leader sees the connection close.                       | Released.                                    | Waiters wait. After a failover, the holder gets a lost lease, and the signal of its lease aborts.                                         |
| `PostgresStore`        | Released when its session ends. The kernel of the holder closes the connection.             | Released when its session ends.              | Waiters wait. If the server ends the session, another holder can get the key, and the frozen holder gets a lost lease when it runs again. |
| `SqlServerStore`       | Released when its lease ends, `leaseDuration` after its last renewal on the server's clock. | Released when its lease ends.                | Its renewals stop. When its lease ends, another holder can get the key, and the frozen holder gets a lost lease at its next renewal.      |

The file lock stores identify a holder by its [presence](../adr/0012-a-file-store-holder-is-judged-by-its-presence.md), not by its process ID. The kernel ends the presence when the process or the thread stops. This is also true for a zombie process, and for containers that share one lock directory on one machine.

**No lock store can release the key of a frozen holder safely.** A frozen holder can continue at any time. Only a [fenced resource](./fencing-tokens.md) can refuse its late writes.

## When a coordinator stops or a campaign fails

| Lock store                         | Waiters                                                                                                                        | Holders                                                                                                                      |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| `IpcStore` (the parent stops)      | Get `CoordinatorUnavailableError`. On Windows, Node.js stops the children too, unless they were started with `detached: true`. | Keep the key. No coordinator is left to grant it to another holder ([ADR 0004](../adr/0004-parent-stops-held-keys-stay.md)). |
| `SocketStore` (the leader stops)   | Send their request to the new leader.                                                                                          | Reassert during the recovery of the new leader, within their `leaseDuration`. A refused reassert gives a lost lease.         |
| `SocketStore` (the leader freezes) | After the `leaseDuration` of the leader, a follower ends the leader's process. Then they send their request to the new leader. | Reassert during the recovery of the new leader, within their `leaseDuration`. A refused reassert gives a lost lease.         |
| `SocketStore` (a campaign fails)   | Get the error of the campaign, for example a disk error. The next request connects again.                                      | The signal of their lease aborts with `LeaseLostError`. No leader got their reassert, so another holder may have the key.    |

## When the session of a network lock store ends

A network lock store holds each key through a session with its server. The server releases the key when the session ends. The holder can still run at that time. `SqlServerStore` is the exception: it keeps each key in a lease row, not on a session, so the end of a session changes nothing, and a vanished holder loses its key when its lease ends ([ADR 0035](../adr/0035-a-sql-server-key-is-a-lease-that-ends-unless-its-holder-renews-it.md)).

| Cause                                                            | Holders                                                                                                                                                                                               | Waiters                                                                                                                    |
| ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| The network drops the connection, or the server ends the session | The session emits `error` or `end`. The signal of the lease aborts with `LeaseLostError`.                                                                                                             | The wait rejects with the error of the session.                                                                            |
| The server restarts, or a standby is promoted                    | Each session ends, so each holder gets a lost lease. A promoted standby has none of the locks of the old server.                                                                                      | Each wait rejects with the error of its session.                                                                           |
| A silent partition: the network stops and sends no reset         | The heartbeat of the session fails or is late, and the signal of the lease aborts. Until then, only the fencing token protects the resource. For `PostgresStore`, `heartbeatInterval` sets this time. | The wait continues until TCP keep-alive finds the dead connection. For `PostgresStore`, set `keepAlive: true` on the pool. |
| The holder machine stops and sends no reset                      | —                                                                                                                                                                                                     | Waiters wait until the TCP keep-alive of the server ends the session.                                                      |

See [PostgresStore](../stores/postgres-store.md#failure-modes) and [ADR 0021](../adr/0021-a-lock-store-can-reach-every-machine-that-reaches-one-server.md).

## Errors

- **`LeaseLostError`** of `@zukhruf/lease`: another holder may have your key now. Its `subject` is the key. While the task runs, the signal of the lease aborts with this error. When the task ends, the call rejects with this error, also when the task returned a value. If the task threw a different error, that error is the `cause`. See [ADR 0013](../adr/0013-a-lost-lease-aborts-the-signal-of-the-lease.md).
- **`CoordinatorUnavailableError`**: no coordinator is left that can grant the key. The request did not run.
- **`GrantFailedError`**: the coordinator of a `ThreadStore` or an `IpcStore` could not make a fencing token for the key, for example because its token file could not be written. Its `key` is the key. Its message says only which key was not granted, and its `cause` is an `Error` with the message of the error of the token source ([ADR 0053](../adr/0053-a-failed-grant-has-its-own-words-and-the-error-of-the-token-source-is-its-cause.md)). The request did not run, and the key is not held. The connection and the other keys stay. See [ADR 0019](../adr/0019-a-failed-token-mint-answers-the-request-and-an-exhausted-epoch-ends-the-term.md).
- **`ProtocolVersionError`**: the leader of a `SocketStore` speaks another protocol version, so this process cannot use it. The request did not run. Run one protocol version in each directory. See [SocketStore](../stores/socket-store.md#protocol-version).
- **`NetworkDirectoryError`** of `@zukhruf/fs`: the lock directory of a `TicketQueueFileStore`, a `LockFileStore`, a `SqliteStore` or a `SocketStore` is on a network file system. Its `directory` is the directory, and its `fileSystem` is the network file system, for example `NFS`. The request did not run. Use a local directory, or a network lock store for callers on many machines. `@zukhruf/mutex/file-system`, `/sqlite` and `/socket` export it (`src/lock-stores/network-directory.test.ts`).

If the task throws an error and the release also throws, you get a `SuppressedError` that contains both errors. A lost key is not a release error: the release of a lost key does not throw.

The signal tells the task about a loss that the lock store saw. A holder that continues after a freeze can write before its lock store sees the loss. Thus the signal is a warning, and the fencing token is the protection.

## Known limits

- **Holders on other machines.** A presence is a kernel lock, so it works only between callers on one machine. On Linux and Windows, the file lock stores refuse a directory on a network file system. On macOS they cannot find the type of the file system, so do not share a lock directory between machines. For callers on many machines, use a network lock store, for example `PostgresStore`.
- **A lock record of an older version.** An older version of the file lock stores kept no presence. If a waiter finds a lock record without a presence file, the acquire fails with an error that gives the names of both files. Stop the processes that use the older version. Then delete the record.
- **A reclaim file of an older version.** An older version wrote `<key>.lock.reclaim` as JSON. The acquire fails with an error that gives the name of the file. Stop the processes that use the older version. Then delete the file.
- **An empty presence file.** A caller that stops between two steps of a release can leave a `.presence` file. The file has no lock, so it blocks no key. You can delete it.
- **A presence file that Windows refuses for longer than 1 second.** If another program keeps a presence file open, the release cannot delete the file. The key is free, but the release fails with an error that gives the name of the file.
- **A lock file that Windows refuses for longer than 1 second.** On Windows, another program can hold a lock file open with no sharing, for example a virus scanner. The file lock stores try again for up to 1 second. After that, the call fails with `EPERM`, `EACCES`, or `EBUSY`, because Windows gives the same error for a real permission denial. See [ADR 0011](../adr/0011-a-windows-refusal-of-a-lock-file-is-tried-again-for-a-limited-time.md).
- **Token sources in memory.** Their tokens start again at 1 when the process starts again. See [fencing tokens](./fencing-tokens.md#token-sources).
