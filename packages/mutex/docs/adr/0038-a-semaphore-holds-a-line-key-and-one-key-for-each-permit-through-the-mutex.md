# A semaphore holds a line key and one key for each permit, through the mutex

Status: Proposed 2026-12-01 (backlog #6848). Design for review: no code exists yet.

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

- **A line key and one key for each permit, through the mutex (chosen).** It needs no change to `LockStore`, so every lock store of the package gives a semaphore at once, with the reach, the order and the release after death that its keys already have. Its cost: P + 1 keys for each semaphore, and P waits at once for the head of the line only.
- **A count of holders in each lock store (Redisson's counter, Curator's count of lease nodes).** Each of the twelve lock stores would need a new operation that holds N holders on one key, with its own release after death and its own contract tests. It breaks ADR 0006's two store operations, and a store whose resource has no count (a lock file, a named container) needs a design of its own. Rejected: the same bound, twelve times the code.
- **One key for each permit, with no line key.** Each caller waits on all P keys. Every waiter then has P places in P lines, and two waiters can each take a different free key in an order that no line decides. Rejected: P times the waits, and no order.
- **A named kernel semaphore (POSIX `sem_open`).** Node has no binding. A dead holder's permit never comes back. Rejected.

## Consequences

- The semaphore has each lock store's reach: one process (`MemoryStore`), one host (`SocketStore`, `SqliteStore`, the file stores), every machine that reaches one server (the database stores, `DockerEngineStore`).
- An acquire on a free semaphore costs 2 + k mutex calls (line, k tries, line release); the speed probe of #6848 measures it on `MemoryStore` and `SocketStore` before `@zukhruf/async`'s `Semaphore` moves here.
- A semaphore name owns the keys `n/line` and `n/permit/*`. A key of the caller with one of those names shares their lines.

## Confirmation

The lock store contract ([ADR 0037](./0037-the-lock-store-contract-is-a-test-file-for-each-group-of-claims-whose-rows-are-the-stores-that-keep-it.md)) gets a group of claims for the semaphore, with a row for each lock store: never more than P holders at once; a waiter gets a permit when a holder disposes one; a caller that tries never passes a caller that waits; the permit of a killed holder process comes back; a cancelled waiter takes no permit and leaves no key held.
