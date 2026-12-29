# A first-come lock store counts the callers that wait behind the holder of a key

Tests changed on 2026-12-29 (#11961): in `queue-length.test.ts` stay a waiter that gives up or gets the key (`SocketStore`, `TicketQueueFileStore`) and a waiter whose process is killed (`IpcStore`, `TicketQueueFileStore`). `wire-compatibility.test.ts` no longer spells out the count.

Status: Accepted 2026-12-04 (backlog #7195).

Decision-makers: Ezz chose the public count of waiters on the first-come lock stores ("option A") over events of `node:diagnostics_channel` and a check of the ticket file only. The zukhruf session of #7195 chose the names, the protocol message and the place of the call in `Mutex` and `Semaphore` from the leaders below.

A program that uses a lock store cannot see how many callers wait for a key. It can only see whether the key has a holder ([ADR 0015](./0015-a-holder-check-never-acquires-the-key.md)). A status view or a metric needs the length of the line, as Java and Curator give it. The test of the order of a semaphore across processes needs it too. That test made each waiter ask only after a fixed time (`windowFor`), and it assumed that the waiter before it was then in the line. On a loaded CI runner, the child's ticket came after the ticket of the next waiter of the parent, and the order was `['first', 'second', 'fourth', 'third']` (CI run 47227630220, 1 of 27 saved runs). A delay of 1.5 s before the child's ticket made the same order every time, and a delay at the start of `RemoteLockClient.acquire` broke `IpcStore` and `SocketStore` the same way. The queue of `IpcStore` and `SocketStore` is in the private `MemoryStore` of their coordinator, so no public fact showed a waiter.

The leading systems:

| System                                                        | The count                                                                                                                                       | Source                                                                                                 |
| ------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Java `ReentrantLock`                                          | `getQueueLength()`: "an estimate of the number of threads waiting to acquire this lock"; `hasQueuedThreads()`. "Designed for use in monitoring" | `java/util/concurrent/locks/ReentrantLock.java`, `getQueueLength`                                      |
| Java `Semaphore`                                              | `getQueueLength()`, with the same words                                                                                                         | `java/util/concurrent/Semaphore.java`, `getQueueLength`                                                |
| Apache Curator `InterProcessMutex`, `InterProcessSemaphoreV2` | `getParticipantNodes()`: the nodes of the holder and of each waiter                                                                             | `InterProcessMutex.java`, `getParticipantNodes`; `InterProcessSemaphoreV2.java`, `getParticipantNodes` |

Each leader gives the count on the lock or the semaphore, and says that the count can change before the caller reads it.

## Decision

Each `FifoLockStore` counts the callers that wait for a key behind its holder:

```ts
interface FifoLockStore extends LockStore {
  readonly order: 'first-come';
  waiting(key: string): Promise<number>; // 0 when the key is free or nobody waits
}
class Mutex<out S extends LockStore = LockStore> {
  waiting(this: Mutex<FifoLockStore>, key: string): Promise<number>;
}
class Semaphore {
  waiting(): Promise<number>; // the callers in the line, and the one at its head while it takes its permits
}
```

The count never joins the line, and it mints no fencing token. The line can change before the answer arrives: show the answer, or wait until it is a number, but never acquire a key because of it.

Only a first-come store has a line that it can count, so the call is on `FifoLockStore`, not on `LockStore`. Only `Mutex` and the acquire modes call a lock store, so `Mutex` gives the count, as it gives `isHeld`. It compiles only on a mutex over a first-come store. `Semaphore` gives the count as Java's `Semaphore` does. A caller that waits for a permit is in the line of the key `<name>/line`, or holds that key while it takes its permits ([ADR 0038](./0038-a-semaphore-holds-a-line-key-and-one-key-for-each-permit-through-the-mutex.md), [ADR 0040](./0040-a-weighted-acquire-takes-its-permits-at-the-head-of-the-line.md)). Thus `Semaphore.waiting()` is the count of the line key, plus 1 while the line key has a holder.

Each store:

| Lock store                                    | The count                                                                                                                                                                                                                             |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MemoryStore`                                 | The callers of the key's line, less the holder.                                                                                                                                                                                       |
| `ThreadLockCoordinator`, `IpcLockCoordinator` | The count of the coordinator's `MemoryStore`. During the recovery of a new leader, waiters do not join a line, so the count waits for the recovery to end, as `isHeld` does.                                                          |
| `ThreadStore`, `IpcStore`, `SocketStore`      | The request `{"op":"waiting","id":…,"key":…}` to the coordinator, which answers `{"op":"waiters","id":…,"count":…}`. A request that a lost connection cut off is sent again, as a look is.                                            |
| `TicketQueueFileStore`                        | The tickets of the key's queue file whose caller still runs, less one: the first of them holds the key or gets it next. A waiter that gave up keeps its ticket until it is evicted, but its presence has ended, so it is not counted. |

A coordinator now takes a peer's waiting acquire out of the line when the peer sends `cancel` or its connection ends. Before, the acquire stayed in the line until its turn came, and the grant was then given back at once. The count would then include a caller that waits for nothing.

`waiting` is a new request, so `PROTOCOL_VERSION` becomes 4 ([ADR 0014](./0014-a-process-says-its-protocol-version-before-its-first-request.md)). A process of protocol version 3 and a process of version 4 refuse each other in one directory with `ProtocolVersionError`. On an IPC channel or a worker port, the coordinator and its children or workers run one package version, as before.

## Considered Options

- **Events of `node:diagnostics_channel` when a caller joins or leaves a line.** A subscriber sees only the events of its own process. The line of `IpcStore` and `SocketStore` is in another process, and the line of `TicketQueueFileStore` is in a file. A count needs one place that knows the whole line.
- **Only the test reads the ticket file of `TicketQueueFileStore`.** The test then knows the file format of one store, and it does not fix `IpcStore` and `SocketStore`, which had the same race.
- **`waiting` on `LockStore`.** The other stores have no line that they can count: a freed key goes to whichever waiter tries first (`LockFileStore`, `SqliteStore`, `DockerEngineStore`), or the server keeps the queue (the database stores). A count that they cannot give would be a guess.
- **The list of the waiters, as Curator `getParticipantNodes()` gives it.** A list names callers of other processes, and no caller of this package needs their names. The count is enough for a status view and for a test.
- **`waiting` on `Key`.** `Key` takes a `Mutex` of any lock store, so the call would need a type parameter of its own. `mutex.waiting(key.name)` gives the same count.

## Consequences

- A status view can show how many callers wait for a key, or for the permits of a semaphore.
- A test waits until the store counts a waiter, under `t.signal`, in place of a fixed time. The order test of `src/lock-stores/semaphore.test.ts` does this, and its todo mark `#7195` is removed.
- A lock store of your own that declares `order: 'first-come'` must count its waiters ([write your own lock store](../recipes/write-your-own-lock-store.md)).
- Processes of this package version and of earlier versions cannot share a `SocketStore` directory.
- The count is a read, so it costs a read of the queue file, or a message to the coordinator and its answer.

## Confirmation

- `src/lock-stores/queue-length.test.ts` runs the claims of the count for `IpcStore`, `MemoryStore`, `SocketStore`, `ThreadStore` and `TicketQueueFileStore`: a free key and a held key with nobody behind its holder count 0; each waiter counts, for its own key only; a waiter that gives up and the waiter that gets the key leave the count; a child process and a worker thread read the count of their host; a waiter in a child that is killed leaves the count, and so does a waiter in a child that gives up while its process runs.
- `src/lock-stores/socket/wire-compatibility.test.ts` spells out the bytes of the request and its answer, and the hello of protocol version 4.
- `src/lock-stores/semaphore.test.ts`, `Semaphore order across processes`: green with the 1.5 s delay before the child's ticket and with the delay at the start of `RemoteLockClient.acquire`, the two mutants that reproduced the CI order before this change.
- Mutation proof (2026-12-04, in memory, `~/.claude/scratch/7195/impl/prover/`): each of these breaks fails a test: the count includes the holder, an undercount or an overcount, another key's line, a dropped or renamed `waiting` request or `waiters` answer, a count off by one on the wire, `PROTOCOL_VERSION` 5, a `Peer` that keeps a cancelled acquire in the line, a `Peer` that keeps the acquires of an ended connection, a `TicketQueueFileStore` that counts the tickets of gone callers, a `Semaphore.waiting` without the head, and a `TicketQueueFileStore` that serves the last ticket first. The wire test does not pin the key order of the `waiting` request, because it reads the request as JSON, as it does each other request.
