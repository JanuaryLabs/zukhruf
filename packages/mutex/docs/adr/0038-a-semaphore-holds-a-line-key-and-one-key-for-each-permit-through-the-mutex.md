# A semaphore holds a line key and one key for each permit, through the mutex

Status 2026-12-02 (#6940): the lock store must give the line key in first-come order. A `Semaphore` takes only a `Mutex<FifoLockStore>` ([ADR 0041](./0041-a-semaphore-takes-only-a-mutex-over-a-lock-store-that-grants-in-first-come-order.md)): a lock store that gives a busy key to its waiters in the order in which they asked, across its whole reach. The stores of this kind are `MemoryStore`, `ThreadLockCoordinator` and `ThreadStore`, `IpcLockCoordinator` and `IpcStore`, `SocketStore`, and `TicketQueueFileStore`. What changed against the first build: the first build took a mutex over any lock store, and the order of its line was the order of that store (the Decision below lists it). A semaphore over `LockFileStore`, `SqliteStore`, `SqlServerStore`, `MysqlStore`, `MariadbStore`, `PostgresStore` or `DockerEngineStore` no longer compiles; #6941 gives each a queue of its own. So the network reach under Consequences waits for #6941, and in the table of a permit that comes back, the lock store that loses a key of a running holder is now `SocketStore` (a reassert that the next leader refuses), not a SQL Server lease. `acquire` requires the `signal` key.

Status: Accepted 2026-12-01 (backlog #6848). Built 2026-12-01 in `src/semaphore/semaphore.ts` (ef47e5ad). Ezz left the choice between the two constructions to the session's judgement on design alone ("I don't care about blast radius of changes. what I care about properly designed software. on this should be your judgement"); the session chose the recipe over the mutex for the reasons under Considered Options, not for the size of the change. A weighted acquire is in the first release ([ADR 0040](./0040-a-weighted-acquire-takes-its-permits-at-the-head-of-the-line.md)).

Status 2026-12-01, built: in `src/semaphore/semaphore.ts`, over `KeyHold` (`src/mutex/key-hold.ts`, moved from `src/mutex-election/` for its second user), and proved by the contract group `src/lock-stores/semaphore.test.ts`. The test runner of `@zukhruf/nx` (#6828), named below as the first consumer, is no longer one: Ezz rejected its hook design (ADR 0039 status). The decision stands on its own.

Status 2026-12-31: that runner takes a weighted acquire ([ADR 0040](./0040-a-weighted-acquire-takes-its-permits-at-the-head-of-the-line.md)): on Linux it lends a test file as many permits as the file uses cores (320f4b6f7, packages/nx ADR 0030).

Status 2026-12-05: the test runner of `@zukhruf/nx` is the first consumer again (112e9c04, packages/nx ADR 0030). It does not take a permit in a test hook: each runner holds a `Semaphore` over a `SocketStore` and lends one permit to each test file process over a pipe, before the file declares a test.

Status 2026-12-02: `@zukhruf/async`'s `Semaphore` does not move here, as the Consequences below planned. It stays in the base layer as `SemaphoreSlim`, beside `Lock`, because base packages import `Lock` and a base package never imports this domain package (root ADR 0001); the speed probe showed it is about 8 times faster than a `Mutex` over `MemoryStore` (0.40 µs against 3.1 µs per acquire, #6848).

Status 2026-12-01, first: Proposed.

Decision-makers: Ezz decided the home ("keep mutex package"), the convergence of `@zukhruf/async`'s `Lock` and `Semaphore` into this package after a speed probe, and that the semaphore follows the leading systems. The zukhruf session 550d4ce3 proposes the construction below; Ezz rules on it on paper.

## Context

A semaphore lets at most N holders at the same time do work on one resource. This package has only the exclusive `Mutex`: one holder for each key. `@zukhruf/async` has a `Semaphore`, but in one process only. The first consumer, the test runner of `@zukhruf/nx` (#6828), needs N holders across every process of one host, and a permit that comes back when its holder dies.

Two rules of this package set the shape. Only `Mutex` and the acquire modes call a lock store ([ADR 0006](./0006-acquire-modes-are-strategies-over-two-store-operations.md)). Each lock store frees the key of a holder that dies, at its own reach and speed ([README, Select a lock store](../../README.md#select-a-lock-store)).

The leading systems:

| System                                             | Construction                                                                                                                                                                                                                         | Order of the waiters                                                                        | A dead holder's permit                                                                     | Source                                                   |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | -------------------------------------------------------- |
| Apache Curator `InterProcessSemaphoreV2`           | An `InterProcessMutex` on `<path>/locks` is the line: only its holder waits for a free lease. A lease is an ephemeral sequential znode under `<path>/leases`; a lease is granted while the count of children is at most `maxLeases`. | The order of the mutex ("mostly fair"; `acquire(qty)` leaves the line between leases)       | ZooKeeper deletes the ephemeral node when the session ends, and the watch wakes the waiter | `curator-recipes/.../locks/InterProcessSemaphoreV2.java` |
| Redisson `RSemaphore`, `RPermitExpirableSemaphore` | A counter in Redis; the expirable form gives each permit an id and a lease time                                                                                                                                                      | Pub/sub wake-ups, no strict order                                                           | Only the expirable form: the permit expires                                                | redisson.org docs                                        |
| Go `x/sync/semaphore.Weighted`                     | A counter and a list of waiters, one process                                                                                                                                                                                         | First in, first out; a large waiter blocks smaller ones; a new caller never passes a waiter | Not applicable                                                                             | `semaphore/semaphore.go`                                 |
| .NET `System.Threading.Semaphore` (named)          | A kernel object shared by name                                                                                                                                                                                                       | Not guaranteed                                                                              | Not returned: `Release` is not tied to a holder                                            | learn.microsoft.com, `Semaphore`                         |
| POSIX `sem_open`                                   | A kernel object shared by name                                                                                                                                                                                                       | Not guaranteed                                                                              | Not returned when the process dies                                                         | `sem_open(3)`                                            |
| GNU make jobserver                                 | Tokens in a pipe; each job takes a token                                                                                                                                                                                             | Not guaranteed                                                                              | Lost with the job                                                                          | GNU make manual, "Job Slots"                             |

## Decision

`Semaphore` is built over a `Mutex`, as Curator's is built over its `InterProcessMutex`. It never calls a lock store. A semaphore named `n` with `permits` P uses P + 1 keys of the mutex:

- **The line key `n/line`.** Only the holder of this key looks for a free permit. The other callers wait in the line of this key, so they get permits in the order that the lock store gives the line key: first come, first served on `MemoryStore`, `SocketStore`, `IpcStore` and `TicketQueueFileStore`; no order on `LockFileStore`.
- **The permit keys `n/permit/0` to `n/permit/P-1`.** A holder of a permit holds one of these keys, in the task of `Key.run`. The task waits on a latch until the holder gives the permit back, as `MutexElection` holds its key ([ADR 0036](./0036-a-key-is-a-backend-of-leader-election.md)).

An acquire:

1. Holds the line key with `WaitMode`, under the caller's signal.
2. Tries each permit key once with `SkipIfBusyMode`, in order. The first grant is the permit.
3. When no permit key is free, waits in the line of every permit key at once, each wait under its own signal. The first grant is the permit; the other waits abort, and a grant that comes after its abort goes back (as `Mutex` gives back a late lease, `src/mutex/mutex.ts`).
4. Releases the line key, so the next caller looks.

`tryAcquire` holds the line key with `SkipIfBusyMode` and does step 2 only. Thus a caller that tries never passes a caller that waits, as in Go's `Weighted` and in `@zukhruf/async`'s `Semaphore`.

`holders()` asks `isHeld` of each permit key and counts the answers. It never acquires a key ([ADR 0015](./0015-a-holder-check-never-acquires-the-key.md)).

A permit comes back in each of these cases, by the lock store's own rule for a key:

| Case                                                   | What frees the permit                                                                                                |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| The holder disposes the permit                         | The latch opens, the task of the key ends, the mutex releases the key                                                |
| The holder's process dies                              | The lock store frees the key at its reach and speed (for example `SocketStore` in approximately 2 ms)                |
| The lock store loses the key (a SQL Server lease ends) | The permit's signal aborts with `LeaseLostError` ([ADR 0013](./0013-a-lost-lease-aborts-the-signal-of-the-lease.md)) |

Every user of one semaphore name must give the same `permits`. The keys do not record P. A user with a larger P uses more permit keys, so the bound becomes the larger P. Curator has the same rule: "all users of a path must agree on `maxLeases`".

## Considered Options

- **A line key and one key for each permit, through the mutex (chosen).** The lock store keeps one primitive: an exclusive key with a line, freed when its holder dies. `Mutex`, `MutexElection` and `Semaphore` are recipes over it, as Curator's mutex, semaphore and leader election are recipes over ZooKeeper's nodes. The rules of a semaphore (the line, the count, the weight) live in one class, and each lock store's reach, order and release after death hold for the semaphore by construction. Its runtime cost: P + 1 keys for each semaphore, and P waits at once for the head of the line only.
- **A count of holders in each lock store (Redisson's counter).** Redisson can count in the store because Redis has a general primitive, atomic scripts, on which any count is one call. The lock stores of this package have no such primitive: a lock file, a named container, a MySQL `GET_LOCK` name and a Postgres advisory lock each hold one holder, so those stores would count with one resource for each permit inside the store. The rules of a semaphore would then live in each lock store, once for each store, and each copy could differ in its line, its count and its weight. Rejected: the knowledge of a semaphore belongs to one class, not to every store.
- **One key for each permit, with no line key.** Each caller waits on all P keys. Every waiter then has P places in P lines, and two waiters can each take a different free key in an order that no line decides. Rejected: P times the waits, and no order.
- **A named kernel semaphore (POSIX `sem_open`).** Node has no binding. A dead holder's permit never comes back. Rejected.

## Consequences

- The semaphore has each lock store's reach: one process (`MemoryStore`), one host (`SocketStore`, `SqliteStore`, the file stores), every machine that reaches one server (the database stores, `DockerEngineStore`).
- An acquire on a free semaphore costs 2 + k mutex calls (line, k tries, line release); the speed probe of #6848 measures it on `MemoryStore` and `SocketStore` before `@zukhruf/async`'s `Semaphore` moves here.
- A semaphore name owns the keys `n/line` and `n/permit/*`. A key of the caller with one of those names shares their lines.

## Confirmation

The lock store contract ([ADR 0037](./0037-the-lock-store-contract-is-a-test-file-for-each-group-of-claims-whose-rows-are-the-stores-that-keep-it.md)) gets a group of claims for the semaphore, with a row for each lock store: never more than P holders at once; a waiter gets a permit when a holder disposes one; a caller that tries never passes a caller that waits; the permit of a killed holder process comes back; a cancelled waiter takes no permit and leaves no key held.
