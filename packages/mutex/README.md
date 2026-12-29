# @zukhruf/mutex

A mutex for Node.js with interchangeable lock stores. You select who shares the locks: one object, the threads of one process, a parent process and its children, all processes on one host, or all machines that reach one server: a Postgres, SQL Server, MySQL or MariaDB database, or a Docker engine. The code that uses the mutex stays the same. Each lease has a fencing token, so a resource can refuse the late writes of a holder that lost its key.

The words in these documents have one meaning each. See the glossary in [CONTEXT.md](./CONTEXT.md).

## Use it

This project is an experiment.

```sh
npm install @zukhruf/mutex
```

`@zukhruf/mutex/sqlserver` takes a `SqlServerDatabase` of `@zukhruf/database` and imports no driver; the host builds that database over an `MssqlDataSource` of `@zukhruf/sql/mssql`, which needs `mssql` installed beside it.

```ts
import { Mutex } from '@zukhruf/mutex';
import { SqliteStore } from '@zukhruf/mutex/sqlite';
```

The root `@zukhruf/mutex` gives the core, with `MutexElection`. Each family of lock stores has its own import path: `@zukhruf/mutex/memory`, `/thread`, `/ipc`, `/file-system`, `/sqlite`, `/socket`, `/postgres`, `/sqlserver`, `/mysql`, `/mariadb` and `/docker`. The table in [Select a lock store](#select-a-lock-store) gives the path of each lock store.

## Let one holder at a time run code for a key

Two requests ask for the last item at the same time. Each request reads the stock, waits for the database, and then writes the stock. Both requests read `1`, so both sell the item.

```ts
if (stock > 0) {
  // both requests see 1
  await saveReservation(); // the other request runs here
  stock -= 1; // both requests write
}
```

A mutex lets one holder at a time run this code for a key:

```ts
import { Mutex } from '@zukhruf/mutex';
import { MemoryStore } from '@zukhruf/mutex/memory';

const mutex = new Mutex(new MemoryStore());

const reserved = await mutex.acquire('product:42', async () => {
  if (stock === 0) return false;
  await saveReservation();
  stock -= 1;
  return true;
});
```

The full program is in the recipe [Stop two requests from selling the last item](./docs/recipes/reserve-the-last-item.md).

## Select a lock store

First find who writes to the resource. Then select the lock store with that [reach](./docs/concepts/reach.md). Each family of lock stores has its own import path. The root `@zukhruf/mutex` gives only the core ([ADR 0020](./docs/adr/0020-each-store-family-has-its-own-import-path.md)):

- **Values:** `Mutex`, `Key`, `MutexElection`, `Semaphore`, the acquire modes `Modes`, `WaitMode` and `SkipIfBusyMode`, `leaseFor`, `MutexWarning` and `LeaseLostError`.
- **Types only:** `LockStore`, `FifoLockStore`, `AcquireOptions`, `LockHandle`, `KeyAttempt`, `MutexElectionOptions`, `Permit`, `SemaphoreOptions`, `SemaphoreAcquireOptions`, `SemaphoreTryAcquireOptions`, `AcquireMode`, `SkipIfBusyOptions`, `Acquired`, `NotAcquired`, `Outcome`, `ModeResult` and `OutcomeResults`.

| Lock store                                                       | Import                       | Reach                                        | Order                                   | A holder stops                                | Needs                                                                                                                                                                                          |
| ---------------------------------------------------------------- | ---------------------------- | -------------------------------------------- | --------------------------------------- | --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [MemoryStore](./docs/stores/memory-store.md)                     | `@zukhruf/mutex/memory`      | One object                                   | First come, first served                | The locks stop with the process               | Nothing                                                                                                                                                                                        |
| [ThreadStore](./docs/stores/thread-store.md)                     | `@zukhruf/mutex/thread`      | One process (threads)                        | First come, first served                | Released when the worker exits                | `adopt(worker)`                                                                                                                                                                                |
| [IpcStore](./docs/stores/ipc-store.md)                           | `@zukhruf/mutex/ipc`         | Parent and its children                      | First come, first served                | Released in approximately 2 ms                | `fork()` and `adopt(child)`                                                                                                                                                                    |
| [TicketQueueFileStore](./docs/stores/ticket-queue-file-store.md) | `@zukhruf/mutex/file-system` | One host                                     | First come, first served                | Released after a waiter finds that it stopped | A shared directory                                                                                                                                                                             |
| [LockFileStore](./docs/stores/lock-file-store.md)                | `@zukhruf/mutex/file-system` | One host                                     | No order                                | Released after a waiter finds that it stopped | A shared directory                                                                                                                                                                             |
| [SqliteStore](./docs/stores/sqlite-store.md)                     | `@zukhruf/mutex/sqlite`      | One host                                     | First come, first served in one process | Released by the kernel                        | A shared directory                                                                                                                                                                             |
| [SocketStore](./docs/stores/socket-store.md)                     | `@zukhruf/mutex/socket`      | One host                                     | First come, first served                | Released in approximately 2 ms                | A shared directory                                                                                                                                                                             |
| [PostgresStore](./docs/stores/postgres-store.md)                 | `@zukhruf/mutex/postgres`    | Every machine that reaches the database      | Postgres' lock queue                    | Released when its session ends                | A `PostgresDatabase` of `@zukhruf/database` over a pool of its own, with one client for each key held or waited for at once, plus one ([pool size](./docs/stores/postgres-store.md#pool-size)) |
| [SqlServerStore](./docs/stores/sqlserver-store.md)               | `@zukhruf/mutex/sqlserver`   | Every machine that reaches the database      | First come, first served in one process | Released when its lease ends                  | A `SqlServerDatabase` of `@zukhruf/database`                                                                                                                                                   |
| [MysqlStore](./docs/stores/mysql-store.md)                       | `@zukhruf/mutex/mysql`       | Every machine that reaches the database      | No order between sessions               | Released when its session ends                | A MySQL database and a `connect` function                                                                                                                                                      |
| [MariadbStore](./docs/stores/mariadb-store.md)                   | `@zukhruf/mutex/mariadb`     | Every machine that reaches the database      | No order between sessions               | Released when its session ends                | A MariaDB database and a `connect` function                                                                                                                                                    |
| [DockerEngineStore](./docs/stores/docker-engine-store.md)        | `@zukhruf/mutex/docker`      | Every machine that reaches the Docker engine | No order between processes              | Released when its connection ends             | A Docker engine, an image with `sh`, `cat`, `head`, `timeout` and `mkfifo`, `@zukhruf/docker` and `@zukhruf/docker-lease`                                                                      |

If you are not sure:

- **One process:** use `MemoryStore`.
- **Several processes on one host:** use `SqliteStore`.
- **Many machines that already use Postgres:** use `PostgresStore`.
- **Many machines that already use SQL Server:** use `SqlServerStore`.
- **Many machines that already use MySQL:** use `MysqlStore`.
- **Many machines that already use MariaDB:** use `MariadbStore`.
- **Many machines that already use one Docker engine, with no database:** use `DockerEngineStore`.

## Wait or skip while a key is busy

A key is exclusive for every caller. The acquire mode decides only what one caller does while the key is busy: wait (the default), or skip.

```ts
import { Modes } from '@zukhruf/mutex';

const report = mutex.key('report:daily', { mode: Modes.skipIfBusy() });

const tick = await report.run(buildReport); // a cron tick skips if a report runs
if (!tick.acquired) return;

const fresh = await report.run(buildReport, { mode: Modes.wait() }); // an admin waits, then runs
await mutex.acquire('product:42', reserve, {
  mode: Modes.skipIfBusy({ waitAtMost: 500, clock: globalThis }),
});
```

A mode that can skip returns `{ acquired: true, value } | { acquired: false }`, and TypeScript makes you check `acquired`.

To stop a wait, give a signal to the call: `mutex.acquire(key, task, { signal })`. When the signal aborts, the call rejects with `signal.reason`, and the task does not run. See [Acquire modes](./docs/concepts/acquire-modes.md).

## Check if a key has a holder

A status view must show if a task runs, but it must not make the key busy. `isHeld` tells if a key has a holder now, and it never acquires the key:

```ts
const running = await report.isHeld(); // or: await mutex.isHeld('report:daily')
```

A caller that skips if busy is never refused because of a holder check. The holder can change before the answer arrives, so show the answer, but do not acquire a key because of it: an acquire mode decides that. See [ADR 0015](./docs/adr/0015-a-holder-check-never-acquires-the-key.md).

## Count the callers that wait for a key

A status view or a metric can show how many callers wait for a key. A first-come lock store counts the callers that wait behind the holder, and the count never joins the line ([ADR 0045](./docs/adr/0045-a-first-come-lock-store-counts-the-callers-that-wait-behind-the-holder-of-a-key.md)):

```ts
const behind = await mutex.waiting('report:daily'); // 0 when the key is free or nobody waits
const queued = await tests.waiting(); // a Semaphore: the callers in its line, and the one at its head
```

`mutex.waiting` compiles only on a `Mutex` of a `FifoLockStore`. The line can change before the answer arrives, so show the answer, or wait until it is a number, but do not acquire a key because of it. Java's `ReentrantLock.getQueueLength()` and Curator's `getParticipantNodes()` give the same count.

## Let a number of holders work at once

See [ADR 0038](./docs/adr/0038-a-semaphore-holds-a-line-key-and-one-key-for-each-permit-through-the-mutex.md), [ADR 0039](./docs/adr/0039-a-permit-is-a-handle-that-its-holder-gives-back.md), [ADR 0040](./docs/adr/0040-a-weighted-acquire-takes-its-permits-at-the-head-of-the-line.md), [ADR 0041](./docs/adr/0041-a-semaphore-takes-only-a-mutex-over-a-lock-store-that-grants-in-first-come-order.md).

Some work may run in parallel, but too much of it at once harms the machine or a server: test processes on one host, connections to one database. A `Semaphore` lets at most `permits` holders work at once. It runs over a `Mutex`, so its reach is the reach of the mutex's lock store, and a permit comes back when its holder dies, as a key does. Callers get permits in the order in which they called, in every process of that reach.

A semaphore takes only a mutex over a `FifoLockStore`: a lock store that gives a busy key to its waiters in the order in which they asked, across its whole reach ([ADR 0041](./docs/adr/0041-a-semaphore-takes-only-a-mutex-over-a-lock-store-that-grants-in-first-come-order.md)). The lock stores of this kind are `MemoryStore`, `ThreadStore` and `ThreadLockCoordinator`, `IpcStore` and `IpcLockCoordinator`, `SocketStore`, and `TicketQueueFileStore`. A mutex over another lock store does not compile as the `mutex` of a semaphore. In those stores, a waiter can pass a waiter that asked before it (#6941 plans a queue of their own for each).

```ts
import { Mutex, Semaphore } from '@zukhruf/mutex';
import { SocketStore } from '@zukhruf/mutex/socket';

const tests = new Semaphore({
  mutex: new Mutex(new SocketStore(…)),
  name: 'tests',
  permits: 14,
});

await using permit = await tests.acquire({ signal }); // the 15th holder of the host waits here
await runTest(permit.signal); // a Permit is a Lease: its signal aborts with LeaseLostError when the store loses a key

await using heavy = await tests.acquire({ signal, weight: 4 }); // takes 4 of the 14
```

| Call                                  | What happens underneath                                                                                                                                                                                                                                                                                  |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `acquire({ signal, weight })`         | Waits in the line of the key `tests/line`, after every caller that called before it. At the head of the line, holds free keys of `tests/permit/0` to `tests/permit/13` until it holds `weight` of them (1 by default), and waits for the rest while it keeps the line, so no caller behind it passes it. |
| `tryAcquire({ weight })`              | Holds the line key only if nobody waits in it, then `weight` free permit keys, or none of them and `undefined`. It never passes a caller that waits.                                                                                                                                                     |
| `await permit[Symbol.asyncDispose]()` | Releases every permit key of the permit; the head of the line gets them. A second dispose does nothing.                                                                                                                                                                                                  |
| `holders()`                           | Counts the permit keys that have a holder now, with `isHeld`. It never acquires a key.                                                                                                                                                                                                                   |
| `waiting()`                           | Counts the callers that wait for a permit: the count of the line key, plus 1 while the line key has a holder. It never joins the line.                                                                                                                                                                   |

Each `acquire` says its `signal`. Give `signal: undefined` to wait until the permits free; a call without the key does not compile, as for `@zukhruf/async`'s `SemaphoreSlim`, Go's `Acquire(ctx, n)` and etcd's `Lock(ctx)`. `tryAcquire` never waits, so it takes no signal.

Every user of one semaphore name must give the same `permits`. A `permits` that is not a positive integer throws a `RangeError` in the constructor. A `weight` that is not a positive integer, or that is larger than `permits`, throws a `RangeError` at once.

| Now                                                                                                                                      | Later                                                                                       | Never                                                                                                                         |
| ---------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `Semaphore` over a `Mutex` of a `FifoLockStore`; `acquire` and `tryAcquire` with a `weight`; `holders`; `waiting`; `Permit` as a `Lease` | A count of permits that changes while the semaphore is in use (Curator `SharedCountReader`) | A release that is not tied to a holder (.NET `Release(n)`, POSIX `sem_post`): a permit of a dead holder would never come back |
| `@zukhruf/async`'s semaphore of one process is `SemaphoreSlim`; it stays in the base layer with `Lock` (root ADR 0001, #6848)            | A semaphore over each other lock store, once it has a first-come queue of its own (#6941)   | A permit given back in part (Go `Release(n)` of a part): a permit goes back whole                                             |

## Refuse the writes of a stale holder

A holder can lose its key and not know it, for example when its process freezes. Each lease has a fencing token that increases with each grant. Send the token with each write, and let the resource refuse lower tokens:

```ts
await mutex.acquire('product:42', async (lease) => {
  await database.run(
    `UPDATE stock SET quantity = quantity - 1, fence = ?
		 WHERE product = ? AND fence <= ? AND quantity > 0`,
    [lease.token.value, 'product:42', lease.token.value],
  );
});
```

Sometimes the lock store sees the loss, for example after a failover of `SocketStore`. Then the signal of the lease aborts with `LeaseLostError`, and the task can stop before its next write. When the task ends, the call rejects with `LeaseLostError`:

```ts
await mutex.acquire('product:42', async (lease) => {
  for (const order of orders) {
    lease.signal.throwIfAborted();
    await ship(order, lease.token);
  }
});
```

The signal is a warning. A frozen holder can write before its lock store sees the loss, so the fencing token is still the protection.

The lease is a `FencedLease` of [`@zukhruf/fencing`](../fencing/README.md). Import `FencingToken` and the token sources from `@zukhruf/fencing`. `LeaseLostError` is from [`@zukhruf/lease`](../lease/README.md), and this package also exports it, because its calls reject with it.

See [Fencing tokens](./docs/concepts/fencing-tokens.md) and the recipe [Protect a database from stale holders](./docs/recipes/fence-a-database.md).

## Elect a leader with a key

`MutexElection` makes a key a backend of `LeaderElection` of [`@zukhruf/election`](../election/README.md): the holder of the key leads. To run a task each time this process leads, and to wait for the key again after each term, start a `LeaderSelector` of `@zukhruf/election` over it. A Spring `LockRegistryLeaderInitiator` leads over a lock of a `LockRegistry` in the same way ([ADR 0036](./docs/adr/0036-a-key-is-a-backend-of-leader-election.md)).

```ts title="leader.ts"
import { setTimeout as delay } from 'node:timers/promises';

import { Backoff } from '@zukhruf/async';
import { LeaderSelector, type LeaderSelectorListener } from '@zukhruf/election';
import { Mutex, MutexElection } from '@zukhruf/mutex';
import { MemoryStore } from '@zukhruf/mutex/memory';

const mutex = new Mutex(new MemoryStore());
const election = () =>
  new MutexElection({ key: mutex.key('warehouse-writer'), clock: globalThis });
const autoRequeue = {
  backoff: new Backoff({
    initial: 1_000,
    multiplier: 2,
    max: 60_000,
    jitter: { kind: 'full' },
  }),
  clock: globalThis,
};
const writer = (name: string): LeaderSelectorListener => ({
  takeLeadership: async (term, signal) => {
    console.log(`${name} leads at epoch ${term.epoch}`);
    // Write until the selector stops the task: a dispose, an interrupt or a loss.
    while (!signal.aborted) await delay(100);
    console.log(`${name} gives the key up`);
  },
});

const first = LeaderSelector.start(election(), writer('first'), {
  autoRequeue,
});
const second = LeaderSelector.start(election(), writer('second'), {
  autoRequeue,
});
await delay(150);
await first[Symbol.asyncDispose](); // The standby leads at once.
await delay(150);
await second[Symbol.asyncDispose]();
```

Output:

```
first leads at epoch 1
first gives the key up
second leads at epoch 2
second gives the key up
```

What the selector does after each round, and its errors, are in the README of `@zukhruf/election` ([Run a task each time this process leads](../election/README.md#run-a-task-each-time-this-process-leads)). The election over a key:

- **The election picks the acquire mode of each step.** A campaign tries the key once, as `Modes.skipIfBusy()` does, and then waits in the line of the key, as `Modes.wait()` does, until its time is up. The mode of the key itself does not count, so `campaign({ timeout: 0 })` never waits.
- **The epoch of a term is the fencing token of its grant** ([ADR 0003](./docs/adr/0003-a-fencing-token-on-every-lease.md)). It is higher than each token that the lock store gave before, also to a holder that is not a candidate. On a `SocketStore`, a token is `epoch << 32 | sequence`, so it can be 2^32 or more: give it to a resource as a fence, not to `EpochTokenSource`.
- **`afterCleanShutdown` is always false.** A key keeps no state but its lock, so `resign({ clean: true })` records nothing, and each next leader recovers.
- **A lost lease ends the term.** The signal of the term aborts with a `LeaseLostError` whose `cause` is the loss of the lease ([ADR 0013](./docs/adr/0013-a-lost-lease-aborts-the-signal-of-the-lease.md)), for example when a `SqlServerStore` cannot renew its key ([ADR 0035](./docs/adr/0035-a-sql-server-key-is-a-lease-that-ends-unless-its-holder-renews-it.md)).
- **The name of the election is the name of the key.** A `LeaderSelectorWarning` of a failed campaign has the detail `election: <key>`. Two keys with one name on two lock stores are two elections.
- **A release that fails rejects the resign.** A loss that comes while the term resigns is no failure. After a loss, a release that fails is a `TermWarning` of `@zukhruf/election`.

## Errors

| Error                         | When                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `LeaseLostError`              | Another holder may have the key now. The signal of the lease aborts with it while the task runs, and the call rejects with it when the task ends. The signal of a `Permit` aborts with it when the lock store may grant one of the permit's keys to another holder. Its `subject` is the key. It is the class of `@zukhruf/lease`, and `@zukhruf/mutex` exports it too ([ADR 0013](./docs/adr/0013-a-lost-lease-aborts-the-signal-of-the-lease.md)).                                                                                                                          |
| `CoordinatorUnavailableError` | No coordinator is left that can grant the key, for example after the parent of an `IpcStore` stops. The request did not run. Its `key` is the key. `@zukhruf/mutex/thread`, `/ipc` and `/socket` export it ([ADR 0004](./docs/adr/0004-parent-stops-held-keys-stay.md)).                                                                                                                                                                                                                                                                                                      |
| `GrantFailedError`            | The coordinator could not mint a fencing token for the key. The request did not run, and the key is not held. Its `key` is the key, and its `cause` is an `Error` with the message of the token source's error. `@zukhruf/mutex/thread`, `/ipc` and `/socket` export it ([ADR 0019](./docs/adr/0019-a-failed-token-mint-answers-the-request-and-an-exhausted-epoch-ends-the-term.md)).                                                                                                                                                                                        |
| `ProtocolVersionError`        | The leader of a `SocketStore` speaks another protocol version. The request did not run. `ours` is the protocol version of this process, and `theirs` is the protocol version of the leader. `@zukhruf/mutex/socket` exports it ([ADR 0014](./docs/adr/0014-a-process-says-its-protocol-version-before-its-first-request.md)).                                                                                                                                                                                                                                                 |
| `NetworkDirectoryError`       | The lock directory of a `TicketQueueFileStore`, `LockFileStore`, `SqliteStore` or `SocketStore` is on a network file system. `directory` and `fileSystem` name it. It is the class of `@zukhruf/fs`, and `@zukhruf/mutex/file-system`, `/sqlite` and `/socket` export it (`src/lock-stores/on-disk.test.ts`).                                                                                                                                                                                                                                                                 |
| `RangeError`                  | A `Semaphore` gets a `permits` that is not a positive integer, or `acquire` or `tryAcquire` gets a `weight` that is not a positive integer or that is larger than `permits`. Nothing was taken from the lock store ([ADR 0040](./docs/adr/0040-a-weighted-acquire-takes-its-permits-at-the-head-of-the-line.md)). Or `acquire`, `tryAcquire`, `isHeld` or `waiting` over a `SocketStore` gets a key whose line of JSON is longer than V8's longest string (about 512 MB). For `acquire` and `tryAcquire`, that is the longer line that sends the key again after a reconnect. |
| `SchemaDriftError`            | The first operation of a `PostgresStore` or a `SqlServerStore` over a database built with `migrate: false` found an object of the store missing or stale. `objects` names each one. Provision the store at deploy over a database that may migrate. It is the class of `@zukhruf/schema-drift`, and the mutex does not export it ([ADR 0048](./docs/adr/0048-a-database-lock-store-takes-a-database-that-the-host-built-and-provisions-its-objects-at-its-first-operation.md)).                                                                                               |
| `NameTakenError`              | A container that is no lease has the name of the claim of a `DockerEngineStore`, for example the claim of an older version of the store. The store does not touch that container, and no wait frees the name. `takenName` and `container` tell which. It is the class of `@zukhruf/docker-lease`, and the mutex does not export it ([DockerEngineStore](./docs/stores/docker-engine-store.md#a-name-that-is-no-claim)).                                                                                                                                                       |
| `signal.reason`               | A call rejects with it when its signal aborts while it waits for the key. The task does not run ([ADR 0008](./docs/adr/0008-a-caller-cancels-an-acquire-mode-gives-up.md)).                                                                                                                                                                                                                                                                                                                                                                                                   |

The message of `GrantFailedError` says only which key was not granted, and its `cause` tells why ([ADR 0053](./docs/adr/0053-a-failed-grant-has-its-own-words-and-the-error-of-the-token-source-is-its-cause.md)). To log the reason, print the error with `report` of [`@zukhruf/errors`](../errors/README.md) or with `console.error`, not only its `message`. `report` prints this when the token source threw `new Error('The token file could not be written.')` (the lines of the stack are left out here):

```
GrantFailedError: The lock coordinator could not grant "product:42"
Caused by: Error: The token file could not be written.
    (no readable stack)
```

The error of the token source stays with the coordinator, and only its message crosses to the worker or the child. So the `cause` is a new `Error` with that `message`. It does not have the class, the `name`, the `code` or the stack of the original error.

A key can have any size, so read it from the error, not from the message: from `key` of `GrantFailedError` and `CoordinatorUnavailableError`, and from `subject` of `LeaseLostError`. A message keeps the first 128 characters of a longer key, and `...` after the closing quote says that it is cut.

A failure that no caller waits for is a process warning, in the shape of [root ADR 0010](../../docs/adr/0010-a-package-warning-names-its-type-code-and-subject-and-keeps-the-failure-as-its-cause.md). A `'warning'` listener reads its type as `name`, its `code`, and its subject in `detail`, one `<term>: <value>` line each. Its `cause` is the failure, and its message ends with the failure's message. `--disable-warning=<code or type>` stops the print. Each type is a class that the package exports: `MutexWarning` from `@zukhruf/mutex`, `DockerEngineStoreWarning` from `@zukhruf/mutex/docker`, and `LockServerWarning` from `@zukhruf/mutex/socket`, so a listener can test `warning instanceof` the class ([root ADR 0011](../../docs/adr/0011-a-package-warning-is-an-instance-of-its-own-class-which-the-package-exports.md)). With two installed copies of the package, `instanceof` fails across the copies, so compare `code`.

| Warning                    | Code                                              | Detail                             | When                                                                                                                                                |
| -------------------------- | ------------------------------------------------- | ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MutexWarning`             | `ZUKHRUF_MUTEX_GIVE_BACK_FAILED`                  | `key: <key>`                       | A caller cancelled, the acquire then got a lease, and its give-back fails.                                                                          |
| `DockerEngineStoreWarning` | `ZUKHRUF_MUTEX_DOCKER_CLAIM_REMOVE_FAILED`        | `key: <key>` and `container: <id>` | The removal of a lost claim fails for a reason other than an engine out of reach. The claim ends with the connection of its holder.                 |
| `LockServerWarning`        | `ZUKHRUF_MUTEX_LOCK_SERVER_RECOVERY_CHECK_FAILED` | `session: <id>`                    | The leader of a socket store fails to check the presence of a recovering session. It ends its term, and the next leader recovers the same sessions. |

## Who uses it

| Consumer                                    | How                                                                                                                                                                                                                                                                                                  | Record                |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------- |
| `@eltjs/source-google-search-console` (elt) | `SearchConsoleScan` keeps a `Mutex` of `MemoryStore`, and its inspection streams of one property run one at a time with `acquire(siteUrl, …)`, so no URL is inspected twice.                                                                                                                         | elt 000da177          |
| `@sdk-it/vite` (sdk-it)                     | `OutputFolder` holds a key of `SqliteStore` for each output folder, so a dev server and a build on one host never write the folder at the same time.                                                                                                                                                 | sdk-it 09a5f9a3       |
| `@deepagents/experimental` (deepagents)     | The Claude and ChatGPT credential refresh holds the key `'claude'` or `'chatgpt'` of `SqliteStore` in `<home>/.deepagents-locks`. The conversation status projector serializes its steps for each key with a `Mutex` of `MemoryStore`. It replaces `proper-lockfile` and `createKeyedQueue`.         | deepagents e561e551   |
| `@workspace/backend` (text2sql)             | One index run at a time for each data source: `indexing.acquire(dataSourceId, …)` on a `Mutex` of `MemoryStore`. It replaces `SpaceIndexLock`.                                                                                                                                                       | text2sql ef8bbfb7     |
| agent-plugin `packages/google-tasks-cache`  | `IndexLock` (`src/search/index-lock.ts`) holds one key of a `SqliteStore` for each search index, so one process at a time refreshes it. A search by words acquires with `Modes.skipIfBusy()` and, when a sync holds the key, reads the index as it is; every other command waits, for 120 s at most. | agent-plugin 18ca4796 |

## API

The root `@zukhruf/mutex`. `FencedLease` and `TokenSource` are types of `@zukhruf/fencing`, `Clock` is of `@zukhruf/async`, and `LeaderElection` is of `@zukhruf/election`.

```ts
class Mutex<out S extends LockStore = LockStore> {
  constructor(store: S);
  acquire<T>(
    key: string,
    task: (lease: FencedLease) => Promise<T>,
    options?: AcquireOptions & { mode?: undefined },
  ): Promise<T>;
  acquire<T, O extends Outcome>(
    key: string,
    task: (lease: FencedLease) => Promise<T>,
    options: AcquireOptions & { mode: AcquireMode<O> },
  ): Promise<OutcomeResults<T>[O]>;
  isHeld(key: string): Promise<boolean>;
  waiting(this: Mutex<FifoLockStore>, key: string): Promise<number>; // never joins the line (ADR 0045)
  key(name: string, options?: { mode?: undefined }): Key<'always'>;
  key<O extends Outcome>(
    name: string,
    options: { mode: AcquireMode<O> },
  ): Key<O>;
}

class Key<O extends Outcome> {
  readonly name: string;
  constructor(mutex: Mutex, name: string, mode: AcquireMode<O>);
  isHeld(): Promise<boolean>;
  run<T>(
    task: (lease: FencedLease) => Promise<T>,
    options?: AcquireOptions & { mode?: undefined },
  ): Promise<OutcomeResults<T>[O]>;
  run<T, P extends Outcome>(
    task: (lease: FencedLease) => Promise<T>,
    options: AcquireOptions & { mode: AcquireMode<P> },
  ): Promise<OutcomeResults<T>[P]>;
}

interface AcquireOptions {
  signal?: AbortSignal | undefined; // the call rejects with signal.reason
}

// Acquire modes
type Outcome = 'always' | 'maybe';

interface AcquireMode<O extends Outcome = Outcome> {
  readonly outcome: O;
  acquire(
    store: LockStore,
    key: string,
    options: AcquireOptions,
  ): Promise<LockHandle | undefined>; // undefined: this caller gives up
}

interface Acquired<T> {
  readonly acquired: true;
  readonly value: T;
}
interface NotAcquired {
  readonly acquired: false;
}
interface OutcomeResults<T> {
  always: T;
  maybe: Acquired<T> | NotAcquired;
}
type ModeResult<M extends AcquireMode, T> = OutcomeResults<T>[M['outcome']];

const Modes: {
  wait: () => WaitMode;
  skipIfBusy: (options?: SkipIfBusyOptions) => SkipIfBusyMode;
};
class WaitMode implements AcquireMode<'always'> {}
class SkipIfBusyMode implements AcquireMode<'maybe'> {
  constructor(options?: SkipIfBusyOptions); // no options: one attempt only
}
interface SkipIfBusyOptions {
  waitAtMost: number; // milliseconds, from the answer that the key is busy
  clock: Clock;
}

// Leader election over a key
interface MutexElectionOptions {
  key: Key<Outcome>; // its holder leads; the election picks the acquire mode of each step
  clock: Clock; // times the deadline of a campaign
}
// KeyAttempt: one attempt of a candidate over the key; exported as a type only
class MutexElection extends LeaderElection<KeyAttempt> {
  constructor(options: MutexElectionOptions); // name: key.name; epoch: the fencing token of the grant
}

// A number of holders at once (ADR 0038, 0039, 0040, 0041)
interface SemaphoreOptions {
  mutex: Mutex<FifoLockStore>; // the semaphore has the reach and the order of its lock store
  name: string; // owns the keys <name>/line and <name>/permit/<i>
  permits: number; // every user of one name gives the same number
}
interface SemaphoreTryAcquireOptions {
  weight?: number | undefined; // 1 when no weight is given
}
interface SemaphoreAcquireOptions extends SemaphoreTryAcquireOptions {
  signal: AbortSignal | undefined; // required; undefined waits until the permits free
}
interface Permit extends Lease, AsyncDisposable {} // Lease of @zukhruf/lease: its signal aborts with LeaseLostError when the lock store may grant one of its keys to another holder
class Semaphore {
  constructor(options: SemaphoreOptions);
  acquire(options: SemaphoreAcquireOptions): Promise<Permit>;
  tryAcquire(options?: SemaphoreTryAcquireOptions): Promise<Permit | undefined>;
  holders(): Promise<number>; // never acquires a key
  waiting(): Promise<number>; // the callers in the line, and the one at its head (ADR 0045)
}

// A lock store of your own
interface LockStore {
  acquire(key: string, options?: AcquireOptions): Promise<LockHandle>;
  tryAcquire(key: string): Promise<LockHandle | undefined>;
  isHeld(key: string): Promise<boolean>; // never acquires the key
}
interface FifoLockStore extends LockStore {
  readonly order: 'first-come'; // gives a busy key to its waiters in the order they asked, across its whole reach (ADR 0041)
  waiting(key: string): Promise<number>; // the callers behind the holder; never joins the line (ADR 0045)
}
interface LockHandle extends FencedLease, AsyncDisposable {}
function leaseFor(
  key: string,
  held: AsyncDisposable,
  tokens: TokenSource,
): Promise<LockHandle>; // mints the token, and releases `held` if the mint fails

// from @zukhruf/lease
class LeaseLostError extends Error {
  readonly subject: string; // the key
  constructor(subject: string, options?: ErrorOptions);
}

class MutexWarning extends Error {
  readonly code: 'ZUKHRUF_MUTEX_GIVE_BACK_FAILED';
  readonly detail: string; // key: <key>
  constructor(failure: unknown, subject: { key: string });
}

// Each lock store entry also exports, as types only, every type of
// @zukhruf/mutex that its own declarations use, so a host that imports one
// entry can name each type it gets: AcquireOptions, LockHandle and LockStore
// from every entry, and FifoLockStore from the entries of the first-come
// stores (/memory, /thread, /ipc, /file-system and /socket). These entries
// also export the base class of their store and its types:
//   /thread, /ipc      DelegatingLockStore, FifoOperations
//   /sqlite            FileLockStore; import the class from /file-system
//   /mysql, /mariadb   SessionLockStore, SessionLockStoreOptions,
//                      SessionLockStoreDialect, SessionLockDialect,
//                      SessionLock, GetLockSession

// @zukhruf/mutex/docker
class DockerEngineStoreWarning extends Error {
  readonly code: 'ZUKHRUF_MUTEX_DOCKER_CLAIM_REMOVE_FAILED';
  readonly detail: string; // key: <key>, then container: <id>
  constructor(failure: unknown, subject: { key: string; container: string });
}

// @zukhruf/mutex/socket
class LockServerWarning extends Error {
  readonly code: 'ZUKHRUF_MUTEX_LOCK_SERVER_RECOVERY_CHECK_FAILED';
  readonly detail: string; // session: <id>
  constructor(failure: unknown, subject: { session: string });
}
```

## Documentation

**Concepts**

- [Reach](./docs/concepts/reach.md): who can share a lock, and how to select it.
- [Acquire modes](./docs/concepts/acquire-modes.md): wait or skip while a key is busy, and cancel a wait.
- [Fencing tokens](./docs/concepts/fencing-tokens.md): how a resource refuses a stale holder.
- [Leader election](../election/docs/concepts/leader-election.md): how `SocketStore` selects its coordinator, with `SqliteElection` of `@zukhruf/election`.
- [Failure modes](./docs/concepts/failure-modes.md): what each lock store does when something stops.

**Lock stores**: one page for each lock store, with What, Why, When, When not, How it works, Acquire modes, Holder check, Failure modes, Options, and Evidence. The `SocketStore` page also has Protocol version. See the table above.

**Recipes**: one use case each, with a full program that you can run.

1. [Stop two requests from selling the last item](./docs/recipes/reserve-the-last-item.md)
2. [Several app instances on one host](./docs/recipes/several-instances-on-one-host.md)
3. [A worker pool that you start](./docs/recipes/worker-pool.md)
4. [Worker threads that share a lock](./docs/recipes/worker-threads.md)
5. [Protect a database from stale holders](./docs/recipes/fence-a-database.md)
6. [Survive a crashed holder](./docs/recipes/survive-a-crashed-holder.md)
7. [Run a job in only one process](../election/docs/recipes/run-a-job-in-only-one-process.md), a recipe of `@zukhruf/election`
8. [Write your own lock store](./docs/recipes/write-your-own-lock-store.md)
9. [Skip a job that is already running](./docs/recipes/skip-a-job-that-is-already-running.md)
10. [Compute a value once and share it](./docs/recipes/compute-once-and-share-it.md)
11. [Hold several keys for one run, or skip the run](./docs/recipes/hold-several-keys-or-none.md)
12. [Let a number of processes work at once](./docs/recipes/let-a-number-of-processes-work-at-once.md)

**Decisions**: the [architecture decision records](./docs/adr) tell why the design is as it is.

- [ADR 0001](./docs/adr/0001-every-process-is-a-candidate.md): every process is a candidate.
- [ADR 0002](./docs/adr/0002-election-is-not-part-of-the-mutex.md): leader election is not part of the mutex (superseded by `@zukhruf/election` ADR 0001).
- [ADR 0003](./docs/adr/0003-a-fencing-token-on-every-lease.md): a fencing token on every lease.
- [ADR 0004](./docs/adr/0004-parent-stops-held-keys-stay.md): when the parent stops, held keys stay held.
- [ADR 0005](./docs/adr/0005-threads-use-a-coordinator-not-web-locks.md): threads use a coordinator, not Web Locks.
- [ADR 0006](./docs/adr/0006-acquire-modes-are-strategies-over-two-store-operations.md): acquire modes are strategies over two lock store operations.
- [ADR 0007](./docs/adr/0007-the-connection-is-separate-from-the-lock-requests.md): the connection to a coordinator is separate from the lock requests.
- [ADR 0008](./docs/adr/0008-a-caller-cancels-an-acquire-mode-gives-up.md): a caller cancels with a signal; an acquire mode gives up.
- [ADR 0009](./docs/adr/0009-a-phase-is-a-state-object-a-latch-or-an-event.md): a phase is a state object, a latch, or an event.
- [ADR 0010](./docs/adr/0010-the-time-limit-of-skip-if-busy-counts-only-the-wait-for-a-holder.md): the time limit of skip if busy counts only the wait for a holder.
- [ADR 0011](./docs/adr/0011-a-windows-refusal-of-a-lock-file-is-tried-again-for-a-limited-time.md): a Windows refusal of a lock file is tried again for a limited time.
- [ADR 0012](./docs/adr/0012-a-file-store-holder-is-judged-by-its-presence.md): a file store holder is judged by its presence.
- [ADR 0013](./docs/adr/0013-a-lost-lease-aborts-the-signal-of-the-lease.md): a lost lease aborts the signal of the lease.
- [ADR 0014](./docs/adr/0014-a-process-says-its-protocol-version-before-its-first-request.md): a process says its protocol version before its first request (superseded in part by ADR 0033).
- [ADR 0015](./docs/adr/0015-a-holder-check-never-acquires-the-key.md): a holder check never acquires the key.
- [ADR 0016](./docs/adr/0016-a-leader-lists-the-requests-that-it-added.md): a leader lists the requests that it added (superseded by ADR 0014).
- [ADR 0017](./docs/adr/0017-a-connection-closes-only-when-its-framing-breaks.md): a connection closes only when its framing breaks.
- [ADR 0018](./docs/adr/0018-the-next-leader-skips-the-grace-window-after-a-clean-shutdown.md): the next leader skips the grace window after a clean shutdown (superseded in part by ADR 0033).
- [ADR 0019](./docs/adr/0019-a-failed-token-mint-answers-the-request-and-an-exhausted-epoch-ends-the-term.md): a failed token mint answers the request, and an exhausted epoch ends the term (amended by ADR 0053).
- [ADR 0020](./docs/adr/0020-each-store-family-has-its-own-import-path.md): each family of lock stores has its own import path.
- [ADR 0021](./docs/adr/0021-a-lock-store-can-reach-every-machine-that-reaches-one-server.md): a lock store can reach every machine that reaches one server.
- [ADR 0022](./docs/adr/0022-a-database-lock-store-takes-its-session-from-the-caller.md): a database lock store takes its session from the caller (superseded in part by ADRs 0043, 0049 and 0050).
- [ADR 0023](./docs/adr/0023-a-postgres-waiter-is-cancelled-by-closing-its-session.md): a Postgres waiter is cancelled by closing its session.
- [ADR 0024](./docs/adr/0024-a-sql-server-holder-check-reads-the-lock-view.md): a SQL Server holder check reads the lock view (superseded by ADR 0035).
- [ADR 0025](./docs/adr/0025-a-mysql-family-lock-belongs-to-one-database.md): a MySQL-family lock belongs to one database.
- [ADR 0026](./docs/adr/0026-a-docker-engine-key-is-a-named-container-that-lives-while-its-holder-attaches.md): a Docker engine key is a named container that lives while its holder attaches (superseded in part: the container is a lease of `@zukhruf/docker-lease`, which the holder holds by an exec).
- [ADR 0027](./docs/adr/0027-docker-engine-tokens-come-from-a-ladder-of-named-volumes.md): Docker engine tokens come from a ladder of named volumes (superseded in part by ADR 0028).
- [ADR 0028](./docs/adr/0028-a-docker-engine-token-is-the-higher-of-the-engine-time-and-the-ladder.md): a Docker engine token is the higher of the engine time and the ladder.
- [ADR 0029](./docs/adr/0029-a-docker-engine-store-marks-its-claims-and-rungs-with-the-labels-of-the-caller.md): a Docker engine store marks its claims and rungs with the labels of the caller.
- [ADR 0030](./docs/adr/0030-each-lock-store-runs-the-lock-store-contract-from-its-own-tests-and-a-capability-is-a-typed-parameter.md): each lock store runs the lock-store contract from its own tests, and a capability is a typed parameter.
- [ADR 0031](./docs/adr/0031-a-follower-observes-the-leader-so-a-frozen-leader-is-ended.md): a follower observes the leader, so a frozen leader is ended (superseded in part by ADR 0033).
- [ADR 0032](./docs/adr/0032-a-cancelled-waiter-of-the-memory-store-leaves-the-line.md): a cancelled waiter of the memory store leaves the line.
- [ADR 0033](./docs/adr/0033-a-new-leader-grants-nothing-until-each-recorded-session-reasserted-its-keys-stopped-or-missed-its-lease.md): a new leader grants nothing until each recorded session reasserted its keys, stopped, or missed its lease.
- [ADR 0034](./docs/adr/0034-a-leader-selector-of-the-mutex-runs-a-task-each-time-it-leads-and-requeues-as-apache-curator-does.md): a leader selector of the mutex runs a task each time it leads, and requeues as Apache Curator does (superseded by `@zukhruf/election` ADR 0011).
- [ADR 0035](./docs/adr/0035-a-sql-server-key-is-a-lease-that-ends-unless-its-holder-renews-it.md): a SQL Server key is a lease that ends unless its holder renews it (superseded in part by ADR 0042, ADR 0043 and ADR 0047).
- [ADR 0036](./docs/adr/0036-a-key-is-a-backend-of-leader-election.md): a key is a backend of leader election.
- [ADR 0038](./docs/adr/0038-a-semaphore-holds-a-line-key-and-one-key-for-each-permit-through-the-mutex.md): a semaphore holds a line key and one key for each permit, through the mutex.
- [ADR 0039](./docs/adr/0039-a-permit-is-a-handle-that-its-holder-gives-back.md): a permit is a handle that its holder gives back.
- [ADR 0040](./docs/adr/0040-a-weighted-acquire-takes-its-permits-at-the-head-of-the-line.md): a weighted acquire takes its permits at the head of the line.
- [ADR 0041](./docs/adr/0041-a-semaphore-takes-only-a-mutex-over-a-lock-store-that-grants-in-first-come-order.md): a semaphore takes only a mutex over a lock store that grants in first-come order.
- [ADR 0042](./docs/adr/0042-a-sql-server-holder-stops-when-its-lease-can-end-not-two-heartbeat-intervals-after-its-last-renewal.md): a SQL Server holder stops when its lease can end, not two heartbeat intervals after its last renewal (superseded in part by ADR 0044).
- [ADR 0043](./docs/adr/0043-a-database-lock-store-checks-its-objects-when-it-opens-and-the-host-installs-them.md): a database lock store checks its objects when it opens, and the host installs them (superseded in part by ADR 0048).
- [ADR 0044](./docs/adr/0044-a-sql-server-holder-tries-a-failed-renewal-again-until-its-lease-can-end.md): a SQL Server holder tries a failed renewal again until its lease can end.
- [ADR 0045](./docs/adr/0045-a-first-come-lock-store-counts-the-callers-that-wait-behind-the-holder-of-a-key.md): a first-come lock store counts the callers that wait behind the holder of a key.
- [ADR 0046](./docs/adr/0046-the-socket-of-a-directory-is-a-plain-pipe-named-by-a-hash-of-the-folder.md): the socket of a directory is a plain pipe named by a hash of the folder.
- [ADR 0047](./docs/adr/0047-a-sql-server-session-may-log-in-at-its-first-statement-and-the-lease-then-ends-on-the-holder-first.md): a SQL Server session may log in at its first statement, and the lease then ends on the holder first (amended by ADR 0050).
- [ADR 0048](./docs/adr/0048-a-database-lock-store-takes-a-database-that-the-host-built-and-provisions-its-objects-at-its-first-operation.md): a database lock store takes a database that the host built, and provisions its objects at its first operation (built, #9184: [the paper](./docs/paper/README.md)).
- [ADR 0049](./docs/adr/0049-a-postgres-lock-store-takes-the-session-of-each-key-from-its-database.md): a Postgres lock store takes the session of each key from its database (built, #9184).
- [ADR 0050](./docs/adr/0050-a-sql-server-lock-store-runs-each-statement-on-the-queryable-of-its-database.md): a SQL Server lock store runs each statement on the queryable of its database (built, #9184).
- [ADR 0051](./docs/adr/0051-mysqlstore-mariadbstore-and-sqlitestore-stay-outside-zukhruf-database.md): `MysqlStore`, `MariadbStore` and `SqliteStore` stay outside `@zukhruf/database`.
- [ADR 0052](./docs/adr/0052-hosts-move-with-a-migration-of-zukhruf-nx-that-rewrites-each-call-it-can-prove-and-logs-the-rest.md): hosts move with a migration of `@zukhruf/nx` that rewrites each call it can prove, and logs the rest (built, #9184: the migration `move-mutex-database-stores-to-database` of `@zukhruf/nx` 0.8.670).
- [ADR 0053](./docs/adr/0053-a-failed-grant-has-its-own-words-and-the-error-of-the-token-source-is-its-cause.md): a failed grant has its own words, and the error of the token source is its cause.

**Copied code**: [Code that is in two places](./docs/copied-code.md) records each copy of code in this package, as the Rule of Three asks.

## Development

This package is part of the [zukhruf](../../README.md) workspace. Run the commands from the workspace root.

```sh
npm install
npx nx run mutex:test        # builds, then runs the tests in src/
npx nx run mutex:typecheck   # formats, lints, then type checks
npx nx run mutex:build       # compiles src/ to dist/
```

The tests run from `src/`, not from `dist/`: they start workers and child processes from `.ts` files.

```
src/
  mutex/             Mutex, Key, acquire modes, LockHandle, LockStore
  mutex-election/    MutexElection: a key as a backend of LeaderElection
  lock-stores/       one folder for each lock store
    remote/          the coordinator and client that ThreadStore, IpcStore and SocketStore share
  shared/            a record check (key file names, file writes and file locks are in @zukhruf/fs)
  testing/           test helpers, the lock-store contract and the subject of each lock store (not published)
docs/
  concepts/  stores/  recipes/  adr/
```

The tests run each lock store through the same scenarios: single process, many threads, many processes, a killed holder, and a failover. Mutation tests broke the mechanisms on purpose, and a test found each break.
