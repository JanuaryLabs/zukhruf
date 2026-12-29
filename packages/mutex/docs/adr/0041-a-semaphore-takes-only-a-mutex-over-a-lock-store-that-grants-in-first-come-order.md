# A semaphore takes only a mutex over a lock store that grants in first-come order

Tests changed on 2026-12-29 (#11961): `Semaphore types` is deleted. The compiler still refuses a store of the other kind at each call, but no test pins that. `Semaphore order across processes` has the rows `SocketStore` and `TicketQueueFileStore`; `IpcStore` uses the coordinator of `SocketStore`.

Status: Accepted 2026-12-02 (backlog #6940).

Decision-makers: Ezz ruled on the three splits that the evidence left open, after the leader survey of #6848 (`~/.claude/scratch/6848/redesign/leaders.md`): the order must be the strictest that the leaders give ("Follow the top leaders, the more strict the better"), a type marks the lock stores that give it ("FifoLockStore type"), and which stores it admits now. The zukhruf session of #6940 chose the TypeScript shape below, and proved the order of each admitted store and the lack of it in `PostgresStore`.

A `Semaphore` gives permits to the holder of its line key ([ADR 0038](./0038-a-semaphore-holds-a-line-key-and-one-key-for-each-permit-through-the-mutex.md)). Thus callers get permits in the order in which the lock store gives the line key. The first build took a mutex over any lock store. Its order was then the order of that store: first come on some stores, no order on `LockFileStore` and `DockerEngineStore`, and the server's lock queue on the database stores. A caller could not tell from the type which order it got.

The leading systems:

| System                                   | Order of the waiters                                                                                                                         | How the order is made                                                            | Source                                                                         |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Go `x/sync/semaphore.Weighted`           | Strict first in, first out. A large head blocks smaller waiters. `TryAcquire` never passes a waiter.                                         | One list in the process                                                          | `semaphore/semaphore.go`:58, 75-77, 122, 154-164                               |
| Tokio `Semaphore`                        | Strict first in, first out, also for weights. Freed permits go to the waiter at the front of the queue.                                      | An intrusive list                                                                | `tokio/src/sync/semaphore.rs`:19-24; `batch_semaphore.rs`:4-17                 |
| Kotlin `Semaphore`                       | "Semaphore is fair and maintains a FIFO order of acquirers"                                                                                  | A segment queue                                                                  | `kotlinx-coroutines-core/common/src/sync/Semaphore.kt`:16, 29                  |
| etcd `concurrency.Mutex`                 | Strict first in, first out by create revision                                                                                                | The server's revision counter                                                    | `client/v3/concurrency/mutex.go`:89; `key.go`:47-50                            |
| Hazelcast `ISemaphore` (CP)              | First in, first out for one permit; a waiter for one permit can pass a waiter for more                                                       | A queue in the Raft-replicated state                                             | `hazelcast/.../cp/ISemaphore.java`:40-46, 50-53                                |
| Apache Curator `InterProcessSemaphoreV2` | "Mostly fair": the order of its `InterProcessMutex`                                                                                          | ZooKeeper's sequence numbers                                                     | `InterProcessSemaphoreV2.java`:54-56; `StandardLockInternalsDriver.java`:35-39 |
| Java `java.util.concurrent.Semaphore`    | First in, first out only when it is built fair; `tryAcquire()` still passes waiters                                                          | `FairSync` beside `NonfairSync`, chosen in the constructor                       | `Semaphore.java`:118-141, 285-286, 356-361                                     |
| Redisson `RSemaphore` and `RFairLock`    | `RSemaphore`: "order of acquiring is unpredictable". `RFairLock`, a type of its own beside `RLock`: "guarantees an acquire order by threads" | `RFairLock` keeps its own queue in Redis, because the lock of Redis has no order | `api/RSemaphore.java`:24; `RedissonFairLock.java`:37-48, 62-135                |
| .NET `SemaphoreSlim`, Python `threading` | No order                                                                                                                                     | None                                                                             | learn.microsoft.com `SemaphoreSlim`; `Lib/threading.py`:484-487                |

Each strict leader gets its order from one point that numbers or queues the waiters. When the lock of a backend has no order, a leader ships a separate type with a queue of its own (Redisson `RFairLock`, Java `FairSync`). None fakes an order above an unordered backend, and none decides at run time from the store.

## Decision

`Semaphore` takes only a mutex over a lock store that gives a busy key to its waiters in the order in which they asked, across its whole reach. The type of the mutex says it:

```ts
interface FifoLockStore extends LockStore {
  readonly order: 'first-come';
}
class Mutex<out S extends LockStore = LockStore> {
  constructor(store: S);
}
interface SemaphoreOptions {
  mutex: Mutex<FifoLockStore>;
  name: string;
  permits: number;
}
```

A mutex over a store without `order: 'first-come'` does not compile as the `mutex` of a semaphore. `Mutex` without a type argument is `Mutex<LockStore>`, which the semaphore refuses too.

The lock stores of this kind now, each with the place in its code that makes the order:

| Lock store                             | Where the order is made                                                                                                                                                                                                                                                                        |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MemoryStore`                          | `#join` adds the caller to the line of its key in the turn of the call (`src/lock-stores/memory/memory-store.ts`, `#join`), on a `Lock` of `@zukhruf/async`.                                                                                                                                   |
| `ThreadLockCoordinator`, `ThreadStore` | The coordinator's `Peer` calls `acquire` of its `LockCoordinator` when the message arrives, and the coordinator grants through one `MemoryStore` (`src/lock-stores/remote/lock-coordinator.ts`, `Peer#handle` case `'acquire'`, `Granting.acquire`).                                           |
| `IpcLockCoordinator`, `IpcStore`       | The same `LockCoordinator`, over the IPC channel of each child.                                                                                                                                                                                                                                |
| `SocketStore`                          | The leader's `LockServer` serves the same `LockCoordinator` (`src/lock-stores/socket/lock-server.ts`). After a failover, the waiters ask the next leader again, so their order there is the order in which their requests reach it.                                                            |
| `TicketQueueFileStore`                 | Each waiter appends its ticket to the queue file (`O_APPEND`) and holds the key once its ticket is first (`src/lock-stores/file-system/ticket-queue-file-store.ts`, `lock` and `#attempt`). A rewrite can drop a ticket appended at the same moment; that waiter appends it again, at the end. |

The other stores are not of this kind:

| Lock store          | Why a waiter can pass one that asked before it                                                                                                                                                                                                                                                                                                               |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `LockFileStore`     | Each waiter polls the lock file; the first poll after a release takes it.                                                                                                                                                                                                                                                                                    |
| `SqliteStore`       | Callers of one process line up in memory (`InProcessTurns`); between processes, each head polls. The new contract test gave first, second, fourth, third.                                                                                                                                                                                                    |
| `SqlServerStore`    | Callers of one process line up in memory; between processes, each head tries again each heartbeat interval ("The server keeps no queue", `docs/stores/sqlserver-store.md`).                                                                                                                                                                                  |
| `DockerEngineStore` | The first create of the claim after a release gets the key.                                                                                                                                                                                                                                                                                                  |
| `MysqlStore`        | The MySQL manual: "the order in which they acquire it is undefined" (dev.mysql.com, Locking Functions).                                                                                                                                                                                                                                                      |
| `MariadbStore`      | MariaDB's `GET_LOCK` page states no order of waiters.                                                                                                                                                                                                                                                                                                        |
| `PostgresStore`     | Postgres grants conflicting lock requests in the order of arrival (`src/backend/storage/lmgr/README`), but only the first caller of each process waits in that queue: the others wait in memory, in `InProcessTurns` (`src/lock-stores/shared/in-process-turns.ts`). Thus a waiter of another process that asks later passes the second waiter of a process. |

`Semaphore.acquire` requires the `signal` key, as `@zukhruf/async`'s `SemaphoreSlim`, Go's `Acquire(ctx, n)` and etcd's `Lock(ctx)` do: `signal: undefined` waits until the permits free. `Mutex`'s own `AcquireOptions` stays as it is.

**The shape of the type.** `order: 'first-come'` is a readonly member with a literal type, and each store of this kind sets it: `readonly order = 'first-come'`.

- It makes the illegal state unrepresentable: a semaphore over an unordered store is a compile error, not a run-time check or a comment. A capability is a typed parameter ([ADR 0030](./0030-each-lock-store-runs-the-lock-store-contract-from-its-own-tests-and-a-capability-is-a-typed-parameter.md)).
- It is a promise that a store makes about itself, as `implements LockStore` is. A lock store of your own makes it by setting the member, so the type is not closed to this package. A brand with an unexported symbol would close it.
- It is true at run time too: a reader of the store sees `order`. A phantom type would be only in the declarations.
- `Mutex` is generic over its store with `out S`, so `Mutex<MemoryStore>` is a `Mutex<FifoLockStore>`, and every `Mutex<S>` is still a `Mutex`. `MutexElection`, `Key` and every host that writes `Mutex` keep compiling. The `out` annotation states that `S` only comes out of a mutex, so the check does not depend on how the compiler measures the variance of a private field.

## Considered Options

- **A type that refuses stores without first-come order (chosen).** Go, Tokio, Kotlin and etcd give a strict order always; Java and Redisson keep the strict order in a separate type. Its cost: a semaphore over `LockFileStore`, `SqliteStore`, `SqlServerStore`, `MysqlStore`, `MariadbStore`, `PostgresStore` or `DockerEngineStore` does not compile, so no semaphore has a network reach now.
- **A first-come queue in each unordered store (Redisson `RFairLock`, this package's `TicketQueueFileStore`).** Each store would join `FifoLockStore` when its order test passes, and its mutex would get the order too. Its cost is a queue for each store, each with the removal of dead waiters: Redisson's needs a timeout set, a set of live waiters, a watchdog and about 80 lines of Lua (`RedissonFairLock.java`:62-135). Not rejected: it is the road map of the other stores (#6941). It widens the chosen option, one store at a time.
- **A ticket queue above the mutex, in the semaphore.** A shared sequence and a key for each ticket, each waiter waiting for the ticket before it (the watch-the-predecessor recipe of etcd and Curator). That recipe needs a listing of the live tickets: Curator reads the sorted children again after each watch (`LockInternals.java`:231-244), and etcd uses `WithMaxCreateRev` (`key.go`:50). Without it, a cancelled predecessor lets its successor jump the queue. `LockStore` has no listing. Only `Mutex` and the acquire modes call a store ([ADR 0006](./0006-acquire-modes-are-strategies-over-two-store-operations.md)), and nothing decides from `isHeld` ([ADR 0015](./0015-a-holder-check-never-acquires-the-key.md)). Rejected: it breaks both, and no leader builds an order above its own lock.
- **Keep the order of each store, and write it in each row (the first build).** This is Curator's "mostly fair" on the ordered stores and Redisson's "unpredictable" on the others. Rejected: it is the weakest option, and Ezz asked for the strictest.

## Consequences

- A semaphore has one of these reaches: one object (`MemoryStore`), one process (`ThreadLockCoordinator`), a process tree (`IpcLockCoordinator`), or one host (`SocketStore`, `TicketQueueFileStore`). A semaphore for many machines waits for #6941.
- `Mutex` has a type parameter. A host that writes `Mutex` gets `Mutex<LockStore>`, as before.
- The semaphore contract (`src/lock-stores/semaphore.test.ts`) keeps only the stores of this kind as rows. The rows of the other stores, and the groups of lease loss over a database or a Docker engine, are gone with them. `SocketStore` is the one store of this kind that loses a key of a holder that still runs, so the proof that a permit's signal aborts with `LeaseLostError` is on it.
- A store that joins later sets `order`, and gets a row in each order group of the contract. `PostgresStore` joins only when its waiters of one process also wait in the server's queue, or when it gets a queue of its own (#6941).

## Confirmation

- `Semaphore types` in `src/lock-stores/semaphore.test.ts` is read by the compiler: a semaphore over a mutex of each store of this kind compiles, and over a mutex of each other store, or of `Mutex` alone, it does not (`@ts-expect-error` on each line). An acquire without the `signal` key does not compile. Before the change, the type check failed with an unused `@ts-expect-error` on each refused line.
- `Semaphore order across processes` (new): this process holds the one permit; two waiters of this process ask, then a waiter of a child, then one more of this process, each once the one before it waits. The rows `IpcStore`, `SocketStore` and `TicketQueueFileStore` give first, second, third, fourth. Run once with more rows before they were removed (#6940): `SqliteStore` gave first, second, fourth, third, and `PostgresStore` on Postgres over Docker gave first, third, second, fourth. `LockFileStore` gave the right order in that one run, by chance: it has no order.
- `Semaphore order`: three waiters of one process get permits in the order of their calls, on each store of this kind.
- `Semaphore lease loss with SocketStore`: a holder process frozen past its lease duration while the leader fails over has its reassert refused, and its permit's signal aborts with `LeaseLostError`.
