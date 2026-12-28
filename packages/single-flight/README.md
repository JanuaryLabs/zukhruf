# @zukhruf/single-flight

Callers of one key share the flight in progress, in one process or across all the processes that use one directory. A caller that comes while a flight runs does not start a second flight and does not fail with a "busy" error. It joins the flight and gets its outcome. This pattern is also known as single-flight or request coalescing, as in Go's `golang.org/x/sync/singleflight`.

The words in these documents have one meaning each. See the glossary in [CONTEXT.md](./CONTEXT.md).

## Use it

This project is an experiment.

```sh
npm install @zukhruf/single-flight
```

The lease that the work gets comes from `@zukhruf/lease`, and its token comes from `@zukhruf/fencing`. Both are dependencies of this package, so you install nothing more.

A user runs `sync`. A second `sync` starts while the first one runs. The mutex of `@zukhruf/mutex` gives two choices, and the user wants neither:

- In the acquire mode skip if busy, the second `sync` fails with a "busy" error.
- In the acquire mode wait, the second `sync` waits for the first one, and then runs a second sync.

The user wanted a sync to happen. Thus the second `sync` must tell the user that a sync runs, wait for it, and report its outcome. That is a join:

```ts
import { setTimeout as delay } from 'node:timers/promises';

import { SingleFlight } from '@zukhruf/single-flight';
import { MemoryStore } from '@zukhruf/single-flight/memory';

const flights = new SingleFlight<string>(new MemoryStore());
let builds = 0;

async function buildReport() {
  builds += 1;
  await delay(100); // Building the report takes time.
  return `report ${builds}`;
}

const calls = [1, 2, 3].map(() =>
  flights.run('report:daily', buildReport, {
    onJoin: () => console.log('A report is being built. Waiting for it…'),
  }),
);
console.log(await Promise.all(calls), { builds });
```

Output:

```
A report is being built. Waiting for it…
A report is being built. Waiting for it…
[
  { value: 'report 1', joined: false },
  { value: 'report 1', joined: true },
  { value: 'report 1', joined: true }
] { builds: 1 }
```

The first caller is the leader: its call runs the work of the flight. The other two callers join it. `onJoin` runs once for each joiner, before it waits. A call after the flight ended starts a new flight: a flight is not a cache. To keep a value after its flight, see the mutex recipe [Compute a value once and share it](../mutex/docs/recipes/compute-once-and-share-it.md).

## Select a flight store

A `SingleFlight` takes a flight store, as a `Mutex` of `@zukhruf/mutex` takes a lock store. The store decides where the callers of a key meet. [ADR 0013](./docs/adr/0013-a-single-flight-takes-a-flight-store.md) tells why.

| Store            | Import                          | Callers that share a flight                        | A joiner gets                                                   | Needs                                   |
| ---------------- | ------------------------------- | -------------------------------------------------- | --------------------------------------------------------------- | --------------------------------------- |
| `MemoryStore<T>` | `@zukhruf/single-flight/memory` | The callers of one store object, in one process    | The leader's own value object, or the leader's own error object | Nothing                                 |
| `SocketStore<T>` | `@zukhruf/single-flight/socket` | Every process on one host that names the directory | `decode(encode(value))`, or `FlightFailedError`                 | A local directory, a `codec`, a `clock` |

If you are not sure, use `MemoryStore` for one process, and `SocketStore` for several processes or worker threads on one host.

The root `@zukhruf/single-flight` gives only the core: `SingleFlight`, the store interface `FlightStore` and its types, and `LeaseLostError`. Each store's path gives the store and the errors only it throws, so `/memory` loads no election, pipe or socket client.

- **`MemoryStore`** is Go's `singleflight.Group`. It has no options and nothing to dispose. A joiner gets the object that the work returned, not a copy, so do not change it. A joiner of a flight whose work threw rejects with the work's own error. The work's lease is never lost: in one process, no other leader can take the flight.
- **`SocketStore`** shares flights across the processes of one directory. It takes the directory, a `codec` and a `clock`, and you dispose it: `await using store = new SocketStore(directory, { codec, clock: globalThis })`. The rest of this page, from [The directory](#the-directory) to [When a process stops](#when-a-process-stops), tells how it works.

`SingleFlight` owns nothing and has no dispose. A host that builds a `SocketStore` disposes the store.

## The directory

The directory is the local folder where the processes that share flights meet. Each process that uses a `SocketStore` keeps three files and a folder there: `flight.lock`, `flight.lock.leader`, `flight.epoch` and `execution-locks/`. A `SocketStore` makes the directory when you create it. The coordinator listens on a socket outside the directory: `/tmp/zukhruf-single-flight-<uid>/<hash>` on macOS and Linux, and the named pipe `\\.\pipe\zukhruf-single-flight-<hash>` on Windows. The hash is the first 32 hex digits of the SHA-256 of the real path of the directory, so each path to the directory names one group, also a path through a symlink, or in another case on a file system that ignores case ([ADR 0012](./docs/adr/0012-the-socket-of-a-directory-is-a-plain-pipe-named-by-a-hash-of-the-folder.md)). The leader writes its process id and the address of its pipe to `flight.lock.leader`. A term of a single flight resigns with no `clean` option, so it writes no `flight.lock.clean` (8aa4c656). The election of [`@zukhruf/election`](../election/README.md) claims `flight.lock` with a file lock, and records the epoch of the last term in `flight.epoch`. The folder `execution-locks/` has one file for each key that ever led: the key lock of that key, named by the SHA-256 of the key. The process that runs the work of a key holds a file lock on that file (see [When a process stops](#when-a-process-stops)). The files stay after the flights, so do not remove them while a process uses the directory. The journal of the claim is in memory, so a coordinator that stops leaves no `flight.lock-journal` file. All the processes that name the same directory are one group, and the callers of one key share a flight in that group only.

Each `SocketStore` also takes a `clock`: the clock of the waits of the group, for example the wait for a key lock. Give `globalThis` in production. A test gives a fake clock, for example `createClock()` of `@sinonjs/fake-timers` ([`@zukhruf/async`](../async/README.md#run-a-wait-on-a-clock)).

There is no default directory. One default would put each application on the host into one group, and unrelated applications that use the same key would join each other's flights. Give each group its own directory, for example a folder of your application's data.

- The directory must be on a local file system. On a network file system, a call rejects with `NetworkDirectoryError`.
- The directory can have any length. The socket is not in the directory, so the socket path limit of macOS and Linux does not apply to it.
- All the processes of a group must run as one user. The socket is in a folder of that user ([`@zukhruf/pipes`](../pipes/README.md)).
- All the processes of a group must use one package version. A version before ADR 0012 listens on `<directory>/flight.sock`. It and a later version never meet, so neither gets `ProtocolVersionError`, and the one that lost the claim waits until the coordinator stops (backlog #7567).
- A single flight and a socket lock store of `@zukhruf/mutex` can use one directory. They use different files, and they never meet.

## Run a flight

`flights.run(key, work, { onJoin, signal })` resolves with `{ value, joined }`. `joined` is `false` for the leader and `true` for each joiner.

Each call asks the store, in one step, to lead a new flight of the key or to join the flight in progress. When the work of the leader ends, the store gives the outcome to each joiner.

In a `SocketStore`, all the processes of the directory take part in one election. The winner is the coordinator. Each call asks the coordinator, and the coordinator pushes the outcome to each joiner. Callers in the same process go through the coordinator too, also in worker threads. [ADR 0003](./docs/adr/0003-a-caller-leads-or-joins-in-one-request-to-an-elected-coordinator.md) tells why.

The work gets the lease of the flight:

- `token`: a `FencingToken`. A `MemoryStore` counts its tokens from 1. In a `SocketStore`, the high 32 bits are the epoch of the coordinator's term, so a newer term always gives higher tokens.
- `signal`: it aborts with `LeaseLostError` when the flight is no longer the leader's, so its outcome reaches no joiner. The `subject` of the error is the key. A `MemoryStore` lease never aborts. In a `SocketStore`, this occurs when a new coordinator refuses the reassert of the leader, because it knows a newer flight of the key, or when this process cannot connect to a coordinator again.

`new SocketStore(directory, options)`:

| Argument        | What it does                                                                                                                                                                                  |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `directory`     | The local folder where the processes of one group meet. See [The directory](#the-directory).                                                                                                  |
| `codec`         | Turns the value of a flight into text for the joiners, and back. See [The codec](#the-codec).                                                                                                 |
| `clock`         | The clock of each wait of the group: `globalThis` in production, a fake clock in a test. It is required. See [The directory](#the-directory).                                                 |
| `leaseDuration` | The longest silence, in milliseconds, that the other processes accept from this process while it is the coordinator. See [When a process stops](#when-a-process-stops). The default is 15000. |

`store[Symbol.asyncDispose]()` waits until each landing of this process reached a coordinator, and then it disconnects. When this process is the coordinator, the other processes elect a new one. The work of a flight that this process leads continues, and this process keeps the key lock of that key until the work ends.

## The codec

Only a `SocketStore` takes a codec: in one process, a `MemoryStore` gives the value itself. The value of a `SocketStore` flight goes to the joiners as text. The codec has two functions: `encode` turns a value into text, and `decode` turns the text back into a value. The coordinator only carries the text. Thus the format is yours: JSON, or a format that keeps what JSON drops, such as `undefined` and `Map`. The leader gets `decode(encode(value))` too, so each caller gets the value in the same shape.

```ts
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SingleFlight } from '@zukhruf/single-flight';
import { type Codec, SocketStore } from '@zukhruf/single-flight/socket';

interface Sync {
  at: Date;
  files: number;
}

const syncs: Codec<Sync> = {
  encode: (sync) => JSON.stringify(sync),
  decode: (text) => {
    const { at, files } = JSON.parse(text);
    return { at: new Date(at), files };
  },
};

const directory = await mkdtemp(join(tmpdir(), 'syncs-'));
const store = new SocketStore(directory, { clock: globalThis, codec: syncs });
const flights = new SingleFlight(store); // Sync, from the codec
const { value } = await flights.run('sync', async () => ({
  at: new Date('2026-10-09T12:00:00Z'),
  files: 42,
}));
console.log(value.at instanceof Date, value.files);
await store[Symbol.asyncDispose]();
await rm(directory, { recursive: true, force: true });
```

Output:

```
true 42
```

A codec that cannot encode the value fails the flight for all callers: `encode` throws, or it gives a value that is not a string. For example, `JSON.stringify(undefined)` gives `undefined`, although its type says `string`. The leader rejects with the error of `encode`, or with a `TypeError` when `encode` gave no string. Each joiner rejects with `FlightFailedError`, which describes that error. After a lost lease, the leader rejects with `LeaseLostError`, and its `cause` is that error. A codec that cannot decode the text fails only the call that decodes it. On Node 26, `JSON.stringify(value)` ends the process when the value holds one text of 256 MiB or more ([nodejs/node#66489](https://github.com/nodejs/node/issues/66489)). In a codec for such values, write `JSON.stringify(value, null)`.

## Cancel a wait

Give a signal to stop the wait of one caller: `flights.run(key, work, { signal: AbortSignal.timeout(30_000) })`. The call rejects with the reason of the signal. The flight continues for the other callers. When the caller of the leader cancels, the work continues and lands for the joiners. The work continues also when every caller of its flight has left, in both stores: a later call of the key joins it. A call whose signal aborted before the call rejects at once: it never leads and never joins. [ADR 0004](./docs/adr/0004-a-cancel-withdraws-only-its-caller.md) tells why.

## When a process stops

This section is about the `SocketStore`. The callers of a `MemoryStore` are in one process, so they stop with it.

A leader keeps its flight while its process lives. Before its work starts, the leader takes a kernel lock on its key, the key lock. It frees the key lock only when its work settled and its flight needs nothing more from it: the coordinator acknowledged its landing, its lease was lost, or its `SocketStore` closed. The kernel keeps the key lock while the process lives, also while the process is frozen, and it frees the key lock when the process dies. Thus no other process starts the work of the key beside it. [ADR 0010](./docs/adr/0010-a-leader-holds-a-kernel-lock-on-its-key-until-its-outcome-is-handed-over.md) tells why.

- **The process of a leader stops.** The coordinator tells each joiner that the flight is interrupted, and each joiner rejects with `FlightInterruptedError` at once. No joiner runs the work again. The kernel frees the key lock, and the next call of the key leads a new flight.
- **A leader disposes its `SocketStore` while its work runs.** The coordinator interrupts the flight, because a disposed leader cannot send its outcome. Each joiner rejects with `FlightInterruptedError`. The work continues, and the leader keeps the key lock until the work ends. A call of the key in another process waits until then, and then it leads a new flight.
- **The coordinator stops or disposes.** The other processes elect a new coordinator, and it answers at once:
  - Each leader reasserts its flight, and sends its landing again when it has one.
  - Each joiner rejoins its flight by the flight's token, and it gets the outcome of that flight.
  - A new call of a key that no process holds leads or joins at once.
  - A new call or a rejoin of a key whose key lock another process holds, while the new coordinator knows no flight of the key, waits. When the leader reasserts its flight, the call or the rejoin joins it. When the key lock frees first, the call leads, and the rejoin gets `FlightInterruptedError`.
- **The coordinator is frozen or busy past its lease duration, for example stopped by a debugger or in a long synchronous step.** The coordinator sends a heartbeat on the pipe of its election. A process that hears no heartbeat for longer than the `leaseDuration` of the coordinator ends the process of the coordinator. Then the other processes elect a new coordinator, as when the coordinator stops. Set `leaseDuration` above the longest pause of your processes. [ADR 0011](./docs/adr/0011-a-follower-observes-the-coordinator-so-a-frozen-coordinator-is-ended.md) tells why.
- **A leader is frozen or busy, for example stopped by a debugger or in a long synchronous step.** When its process is not the coordinator, it keeps its flight and its key lock. When the coordinator stops in that time, the calls of the key wait. When the leader continues, it reasserts its flight, and the calls that waited join it. When its process dies instead, the kernel frees the key lock, the joiners get `FlightInterruptedError`, and the next call leads. When its process is the coordinator, a process ends it after the lease duration, as the item above tells, with the same result.
- **A leader loses its lease.** This occurs only when a new coordinator refuses its reassert, because it knows a newer flight of the key, or when this process cannot connect to a coordinator again. The signal of the lease aborts with `LeaseLostError`, and the call of the leader rejects with that error. When the work throws its own error after the loss, the call rejects with a new `LeaseLostError`, and the error of the work is its `cause`. Thus `LeaseLostError` tells the leader that its outcome reached no joiner. Its joiners get `FlightInterruptedError`. The leader keeps the key lock until its work ends, so the next flight of the key runs after it, not beside it. [ADR 0007](./docs/adr/0007-a-work-error-after-a-lost-lease-rejects-with-leaselosterror.md) tells why.
- **A joiner's leader and the coordinator stop together.** The joiner gets `FlightInterruptedError` from the new coordinator. It never runs the work again.

A call that was on its way to a coordinator that stopped joined nothing. It goes again to the next coordinator as a new call. [ADR 0005](./docs/adr/0005-a-joiner-rejoins-its-flight-by-its-token.md) tells why.

### How long a call waits

- A call of a key waits with no limit while a process that lives holds the key lock, for example a frozen leader, or a leader whose work does not end. To set a limit, give a `signal`. A call of another key does not wait for it.
- A leader frees the key lock only when it reads the acknowledgment of its landing. A new call of the same key in the process of the leader waits in that process until the key lock frees, and then goes to the coordinator. Thus two flights of one key in one process follow each other with no wait. A call of the key from another process that comes before the key lock frees waits for one more check of the key lock, about 10 ms.

## Move a program from 0.8.70 to this version

`SingleFlight` takes a store instead of its options (backlog #8285):

| 0.8.70                                                                   | This version                                                                                                                                         |
| ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `await using flights = new SingleFlight<T>({ directory, codec, clock })` | `await using store = new SocketStore<T>(directory, { codec, clock });` `const flights = new SingleFlight(store);`                                    |
| `flights[Symbol.asyncDispose]()`                                         | `store[Symbol.asyncDispose]()`: `SingleFlight` has no dispose                                                                                        |
| `import { FlightFailedError, … } from '@zukhruf/single-flight'`          | `FlightFailedError`, `FlightInterruptedError`, `ProtocolVersionError`, `NetworkDirectoryError` and `Codec` come from `@zukhruf/single-flight/socket` |
| `error.failure` of a `FlightFailedError`, and the type `Failure`         | `error.cause`, an `Error`. The message of the error no longer has the reason (#10937)                                                                |
| `SingleFlightOptions`                                                    | `SocketStoreOptions`, without the directory                                                                                                          |

`run` and its result are unchanged. A program in one process can use `new SingleFlight<T>(new MemoryStore())` instead, with no directory and no codec.

## Move a program from 0.3.x to 0.8.70

Version 0.3.13 to 0.3.15 had a pull design. These parts changed:

- `SharedFlight`, `FlightRecords` and `FileFlightRecords` are gone. Each `SingleFlight` now works across processes. Give it a `directory` and a `codec`.
- `parse` is gone. The `codec` replaces it.
- The records, `keepFor` and `pollInterval` are gone. The coordinator pushes each outcome, so nothing is kept and nothing is read again. `FlightOutcomeLostError` is gone too.
- A joiner in the leader's own process now gets `FlightFailedError`, not the original error of the work. Each caller goes through the coordinator.
- The signal that told the work that all its callers left is gone. The work gets the lease of the flight.
- A caller whose signal aborted before the call rejects at once.
- A joiner of an interrupted flight no longer continues with the next flight of the key. It gets `FlightInterruptedError`.

## Errors

| Error                                    | When                                                                                                                                                                                                                       |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The original error of the work           | The caller is the leader, and its work threw. In a `MemoryStore`, also a joiner whose leader's work threw: the same error object.                                                                                          |
| `FlightFailedError`                      | `SocketStore`: the caller is a joiner, and the work of its leader threw, or `encode` threw, gave no string, or gave a text that is too long to send, in the leader.                                                        |
| `FlightInterruptedError`                 | `SocketStore`: the caller is a joiner, and its flight is interrupted: the leader's process stopped, or the leader lost the lease.                                                                                          |
| `LeaseLostError`                         | The caller is the leader, and it lost the lease: the call rejects with the reason of the lease's signal. When its work then threw, the call rejects with a new `LeaseLostError`, and its `cause` is the error of the work. |
| The error of `encode`                    | The caller is the leader, and `encode` threw.                                                                                                                                                                              |
| `TypeError`                              | `SocketStore`: the caller is the leader, and `encode` gave a value that is not a string.                                                                                                                                   |
| `RangeError`                             | `SocketStore`: the caller's key, or the text of `encode` in the leader, is longer as one line of JSON than V8's longest string (about 512 MB). For the text, each joiner gets `FlightFailedError`, which describes it.     |
| The error of `decode`                    | The caller's own `decode` threw. Only that caller rejects.                                                                                                                                                                 |
| `ProtocolVersionError`                   | `SocketStore`, each caller: the coordinator speaks another protocol version.                                                                                                                                               |
| `NetworkDirectoryError`                  | `SocketStore`, each caller: the directory is on a network file system.                                                                                                                                                     |
| `Error('This single flight is closed.')` | `SocketStore`, each caller: the store is disposed.                                                                                                                                                                         |

In a `SocketStore`, a joiner in the leader's own process is a joiner too: it gets `FlightFailedError`, not the original error. The leader gets the thrown value itself, or `LeaseLostError` with that value as its `cause` after a lost lease.

The message of `FlightFailedError` says only which flight failed, and its `cause` is the error of the leader ([ADR 0014](./docs/adr/0014-the-error-of-a-joiner-has-its-own-words-and-the-failure-of-the-leader-is-its-cause.md)). To log the reason, print the error with `report` of [`@zukhruf/errors`](../errors/README.md) or with `console.error`, not only its `message`. `report` prints this for a work that threw `new TypeError('The disk is full')` (the lines of the stack are left out here):

```
FlightFailedError: The flight of "orders" failed
Caused by: TypeError: The disk is full
    (no readable stack)
```

A key can have any size, so read it from `key`, not from the message. The messages of `FlightFailedError` and `FlightInterruptedError` keep the first 128 characters of a longer key, and `...` after the closing quote says that it is cut.

The error object of the leader cannot cross a process, so the `cause` is a new error with the `name`, the `message` and the `code` of the leader's error:

- The `name` decides the class. `EvalError`, `RangeError`, `ReferenceError`, `SyntaxError`, `TypeError` and `URIError` each give an instance of that class. Any other name gives an `Error` that has that `name`, so test `error.cause.name`.
- The `cause` has no stack and no other field: its `stack` is `undefined`.
- The `code` is there only when it is a string or a finite number.
- An `undefined` `name` reads `Error`, and an `undefined` `message` reads as empty text, as in `Error.prototype.toString`. Another `name` or `message` that is not a string reads as `String` gives it.
- A thrown value that is not an error has the `name` `Error`, and its `message` is `String(value)`. A thrown string is the `message` as it is, and a plain object reads `[object Object]`, without its fields.
- When reading the `name`, the `message` or the `code` of an error throws, or `String` cannot convert a value, as for an object with no prototype, the `name` is `Error`, the `message` is `The thrown value cannot be read`, and there is no `code`.
- When the failure is longer as one line of JSON than V8's longest string (about 512 MB), the `name` is `Error`, the `message` is `The thrown value is too long to send`, and there is no `code`. The leader still gets the thrown value itself.

`LeaseLostError` is the class of [`@zukhruf/lease`](../lease/README.md). This package exports it too, because the call of a leader rejects with it.

## Who uses it

The first four consumers below use a `SocketStore`, because their callers are in several processes or worker threads. The first three move from the options object of 0.8.70 to `new SingleFlight(new SocketStore(…))` (backlog #8285): elt `apps/web` moved in elt 8436a7b7 and agent-plugin's memory-curator already builds a `SocketStore`; context-compiler moves when it takes this release.

| Consumer                                           | How                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Record                                           |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| context-compiler `packages/imports`                | A `SocketStore<readonly SyncLine[]>` on the import root, with `codec: { encode: JSON.stringify, decode: JSON.parse }`, in `src/imports.ts`. A `sync` runs the pass of each import in the flight whose key is the folder of the import. A second `sync` joins it and shows the lines of the joined pass. To remove a stale import, it leads the flight of the folder, and a call that joins gives up the wait at once (`onJoin` aborts its `signal`).                                                      | context-compiler d40b2e2                         |
| elt `apps/web`                                     | A `SocketStore<void>` in `src/flights.ts`, in the folder `flights` of the app's data. `POST /sync` runs the flight `'sync'` and `POST /clear` runs the flight `'clear'`. It replaced the `exclusive()` check that refused a second Sync or Clear with 409.                                                                                                                                                                                                                                                | elt 27845820, elt 8436a7b7 (`SocketStore`)       |
| agent-plugin `apps/personal/skills/memory-curator` | A `SocketStore<Refresh>` in the folder `flights-<hash>` beside the memory index, one for each declaration of the index, in `packages/memory-recall/src/memory-index.ts`. The key is the path of the index. A process that asks while another refreshes the same index gets that refresh's outcome, and runs the flight again when that process was stopped (`FlightInterruptedError`).                                                                                                                    | agent-plugin 16ce672, 18ca4796                   |
| agent-backlog `apps/eval/search`                   | A `SocketStore<IndexStatus>` in the folder `flights` beside the search indexes, in `src/indexing/collection-index.ts`, with a JSON codec parsed by zod. The key is the path of the index file. The worker threads of one capricious run build their systems at once, so the first one loads the index and the others join and get its status. A search by meaning that joined a load by words asks for the flight again until every vector is there, and each caller does so when the leader was stopped. | agent-backlog 0bb01fb, 88a1f1d (#10126), 876232e |
| `@zukhruf/model-middleware`                        | A `new SingleFlight(new MemoryStore())` for each model, in `src/coalescing.ts`, because the callers are in one process. `coalescingMiddleware`, `imageCoalescingMiddleware`, `speechCoalescingMiddleware` and `transcriptionCoalescingMiddleware` run an equal call to the model in the flight of its key. A call that comes while the flight runs joins it and gets its outcome.                                                                                                                         | zukhruf 9897a741                                 |

## API

```ts
// @zukhruf/single-flight
interface RunOptions {
  onJoin?: (() => void) | undefined; // once, when this caller joins
  signal?: AbortSignal | undefined; // cancels the wait of this caller only
}

interface FlightValue<T> {
  readonly value: T;
  readonly joined: boolean; // false for the leader, true for each joiner
}

class SingleFlight<T> {
  constructor(store: FlightStore<T>);
  run(
    key: string,
    work: (lease: FencedLease) => Promise<T>, // FencedLease of @zukhruf/fencing
    options?: RunOptions,
  ): Promise<FlightValue<T>>;
}

// The store SPI: only SingleFlight calls a store.
interface FlightStore<T> {
  join(key: string, options: RunOptions): Promise<Joined<T>>; // lead or join, in one step
}

type Joined<T> = { readonly led: FlightLead<T> } | { readonly value: T };

interface FlightLead<T> extends FencedLease, Disposable {
  land(value: T): T; // ends the flight with value, and gives the leader's own value
  fail(error: unknown): void; // ends the flight with the work's error
}

export { LeaseLostError } from '@zukhruf/lease';

// @zukhruf/single-flight/memory, which also exports the types FlightLead,
// FlightStore, Joined and RunOptions
class MemoryStore<T> implements FlightStore<T> {
  constructor();
}

// @zukhruf/single-flight/socket, which also exports the types FlightLead,
// FlightStore, Joined and RunOptions
interface Codec<T> {
  encode(value: T): string;
  decode(text: string): T;
}

interface SocketStoreOptions<T> {
  codec: Codec<T>;
  clock: Clock; // @zukhruf/async: globalThis in production, a fake clock in a test
  leaseDuration?: number; // default: 15000
}

class SocketStore<T> implements FlightStore<T>, AsyncDisposable {
  constructor(directory: string, options: SocketStoreOptions<T>); // a local folder; no default
  [Symbol.asyncDispose](): Promise<void>;
}

class FlightFailedError extends Error {
  constructor(key: string, cause: Error);
  readonly key: string;
  readonly cause: Error; // the leader's error, made again from its name, message and code
}

class FlightInterruptedError extends Error {
  constructor(key: string);
  readonly key: string;
}

class ProtocolVersionError extends Error {
  constructor(ours: number, theirs: number);
  readonly ours: number; // the protocol of this process
  readonly theirs: number; // the protocol of the coordinator
}

export { NetworkDirectoryError } from '@zukhruf/fs';
```

## Documentation

**Recipes**

- [Join a run that is still in flight](./docs/recipes/join-a-run-in-flight.md): three processes, one sync.
- [Run the work only when no flight of the key runs](./docs/recipes/run-the-work-only-when-no-flight-of-the-key-runs.md)

**Decisions**

- [ADR 0003](./docs/adr/0003-a-caller-leads-or-joins-in-one-request-to-an-elected-coordinator.md): a caller leads or joins in one request to an elected coordinator.
- [ADR 0004](./docs/adr/0004-a-cancel-withdraws-only-its-caller.md): a cancel withdraws only its caller.
- [ADR 0005](./docs/adr/0005-a-joiner-rejoins-its-flight-by-its-token.md): a joiner rejoins its flight by its token.
- [ADR 0006](./docs/adr/0006-the-election-and-the-connection-are-a-copy-of-the-mutex-code.md): the election and the connection are a copy of the mutex code.
- [ADR 0007](./docs/adr/0007-a-work-error-after-a-lost-lease-rejects-with-leaselosterror.md): a work error after a lost lease rejects with LeaseLostError.
- [ADR 0008](./docs/adr/0008-a-connection-closes-only-when-its-framing-breaks.md): a connection closes only when its framing breaks.
- [ADR 0010](./docs/adr/0010-a-leader-holds-a-kernel-lock-on-its-key-until-its-outcome-is-handed-over.md): a leader holds a kernel lock on its key until its outcome is handed over.
- [ADR 0011](./docs/adr/0011-a-follower-observes-the-coordinator-so-a-frozen-coordinator-is-ended.md): a follower observes the coordinator, so a frozen coordinator is ended.
- [ADR 0012](./docs/adr/0012-the-socket-of-a-directory-is-a-plain-pipe-named-by-a-hash-of-the-folder.md): the socket of a directory is a plain pipe named by a hash of the folder.
- [ADR 0013](./docs/adr/0013-a-single-flight-takes-a-flight-store.md): a single flight takes a flight store.
- [ADR 0014](./docs/adr/0014-the-error-of-a-joiner-has-its-own-words-and-the-failure-of-the-leader-is-its-cause.md): the error of a joiner has its own words, and the failure of the leader is its cause.
- Superseded: [ADR 0001](./docs/adr/0001-a-joiner-follows-its-flight-record-without-acquiring-the-key.md), [ADR 0002](./docs/adr/0002-a-flight-that-all-callers-left-is-abandoned.md) and [ADR 0009](./docs/adr/0009-the-next-coordinator-skips-the-grace-window-after-a-clean-shutdown.md).

**Copied code**: [Code copied into this package](./docs/copied-code.md): a rule that the single flight shares with `@zukhruf/rpc`. [Code copied from the mutex](./docs/copied-from-mutex.md): each copied file, what changed, and why; the rules that the single flight shares with the mutex; and the code that is in two places inside the single flight.

## Development

This package is part of the [zukhruf](../../README.md) workspace. Run the commands from the workspace root.

```sh
npm install
npx nx run single-flight:test        # builds, then runs the tests in src/
npx nx run single-flight:typecheck   # formats, lints, then type checks
npx nx run single-flight:build       # compiles src/ to dist/
```

The tests run from `src/`, not from `dist/`. The tests across processes start the script of `src/testing/caller.ts` in child processes. `src/import-paths.test.ts` reads `dist/`, so it needs the build that the test target runs first.

```
src/
  single-flight.ts      SingleFlight: each call leads or joins through its store
  flight-store.ts       the store SPI: FlightStore, FlightLead, Joined
  memory/               MemoryStore: the flights of one store object
  socket/               SocketStore: each call goes to the coordinator of the directory
  codec.ts              the Codec interface of the SocketStore
  errors.ts             FlightFailedError, FlightInterruptedError
  client/               the requests of one process: runs, leads, landings
  coordinator/          the coordinator of one term: flights, sessions, parked runs, its server
  key-lock/             the key locks: the kernel lock on each key that a leader holds
  protocol/             the messages between a process and its coordinator
  connection/           the socket and the handshake (copies of the mutex's), over the supervisor of @zukhruf/rpc; the election of the directory (@zukhruf/election)
  shared/               the record check (a copy); file writes and the network directory check are in @zukhruf/fs
  testing/              the caller process that the tests start
```
