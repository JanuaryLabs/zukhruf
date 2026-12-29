# A lost connection names why, and a call lost with it has that reason as its cause

Tests changed on 2026-12-29 (#11961): the `socket-connection.test.ts` of `@zukhruf/mutex` is deleted. The one of `@zukhruf/single-flight` stays.

Status: Accepted 2026-11-29 (backlog #6431).

Decision-makers: the zukhruf session of #6431, with Ezz's go ("Go after #6358", 2026-11-28) on the proposal.

Five sqlite-queue threads ended in one whole-tree gate, and the log named no trigger. Each call in flight rejected with a `ConnectionLostError` that had no `cause`. A `Worker` emits the error that ended the thread on `'error'`, before `'exit'`, but only the host's own `'error'` listener heard it, and no part of rpc kept the exit code. A thread whose module failed to load and a thread that ran out of memory both gave a `ConnectionLostError` with `cause` undefined (the probes of #6421, `repro-launch.out` and `repro-oom.out`).

## Decision

- `Connection`'s `close` event carries `reason?: unknown`: why the peer is gone, when the channel tells. It is `unknown`, because a thread can throw any value: `throw 42` gives `'error'` with `42`.
- `ConnectionSupervisor`'s `disconnected` event carries the reason of the loss: the reason of the connection's `close`, or the rejection of a send to it, whichever came first.
- `PendingCalls.interrupt(reason)` takes it, and an `atLoss` policy gets it as `atLoss(call, reason)`. `Client` rejects a call that was in flight with `new ConnectionLostError({ cause: reason })`, and with no `cause` when the reason is `undefined`.

Each adapter gives the reason that its channel has:

| Adapter                                        | `close` reason                                                                                           |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `WorkerConnection`                             | The error that nothing in the thread caught, or else an `Error`: "The worker thread exited with code N." |
| `ChildProcessConnection`                       | None.                                                                                                    |
| `ProcessChannelConnection`                     | None.                                                                                                    |
| `ParentPortConnection`                         | Never closes (its thread ends with its parent).                                                          |
| mutex's and single-flight's `SocketConnection` | The socket's `errored`, such as `ECONNRESET` or `EPIPE`; none when the socket ended cleanly.             |

`WorkerConnection` reports the loss at the first of the two events. An uncaught error always ends the thread, so the loss is known at `'error'`, as Piscina and workerpool reject the tasks of the worker there. It listens with `events.errorMonitor`, which hears the error without handling it. So the error still goes to the host's own `'error'` listener, and a host with no listener still ends with the error, as it did before.

A child gives no reason. In 25 of 25 runs (a clean end, `process.exit(3)`, an uncaught error, `SIGKILL`, and a child that only calls `process.disconnect()`), `'disconnect'` came before `'exit'`, and `child.exitCode` and `child.signalCode` were `null` at `'disconnect'`. A child that only disconnects goes on running, so waiting for its `'exit'` would hold the loss. Its uncaught error is printed to its stderr and never reaches the parent. The owner of the child reads its end from the child's `'exit'` (or `ended` of `@zukhruf/process`). A send that meets the dead child first gives the supervisor its `ConnectionClosedError` with `EPIPE` as the cause (1 of 20 runs of a call followed by an immediate `SIGKILL`), and that becomes the call's `cause`.

The leaders do this:

- Piscina rejects each task of a worker that emitted `'error'` with that error, and on an `'exit'` with no error before it, with ``new Error(`worker exited with code: ${code}`)`` (`src/index.ts`, `onWorkerError`, `onWorkerExit`, `_onError`).
- workerpool rejects each task of the worker with one `TerminateError`: at `'error'` its `cause` is the worker's error, and at `'exit'` its message names `exitCode` and `signalCode` (`src/WorkerHandler.js`, `onError`).
- birpc's `$close(error)` rejects each pending call with that error (`main.ts:355-366`).
- StreamJsonRpc 2.27 keeps the reason on the disconnect: `JsonRpcDisconnectedEventArgs` has a `Description`, a `DisconnectedReason` and an `Exception` (`JsonRpc.cs:3056-3104`), and `Completion` faults with the exception (`JsonRpc.cs:3022-3025`). Its pending calls get `new ConnectionLostException()` with no inner exception (`FaultPendingRequests`, `JsonRpc.cs:3347-3358`, and `JsonRpc.cs:2389`). The `disconnected` reason follows its event arguments. The `cause` of a call follows Piscina and workerpool, because their callers, like rpc's, get only the rejected promise.
- Node keeps the error of a stream on `stream.errored`, and a socket emits `'error'` before `'close'` (probe: `errored.code` is `ECONNRESET` at the `'close'` of a reset socket, and `null` after a clean end or this side's `destroy()`).

## Considered Options

- **A reason object of rpc's own, such as `{ error } | { exitCode } | { signal }`.** Every reader would have to turn it into an error before it could be a `cause`, and no leader in JavaScript gives one.
- **An error class for a thread's exit, with an `exitCode` field.** Its name would be coined. Piscina gives a plain `Error` that names the code, and a thread that exits by itself is rare next to one that throws. `@zukhruf/process`'s `ExitError` is for a process, and rpc does not depend on that package.
- **The loss at `'exit'`, with the error that came before it kept in a field.** It reports later than the leaders, and it needs a field for one value.
- **The worker's error through `on('error')`.** It would handle the error, so a host with no listener would go on with a dead thread and never hear why.
- **The child's exit code, by waiting for `'exit'` after `'disconnect'`.** A child that only disconnects never exits, so its loss would never be reported.
- **No `cause`, as StreamJsonRpc's pending calls have none.** The caller of a rejected promise has no other place to read the reason, which is the bug.

## Consequences

A caller of a call that was lost reads why from its `cause`: `ERR_WORKER_OUT_OF_MEMORY`, `ERR_MODULE_NOT_FOUND`, the thread's own error, the exit code, or a socket's error. A listener of `disconnected` gets the same reason. A call that waited in the queue and is rejected at `unavailable`, and a call made after the link is closed or unavailable, still reject with no `cause`: the connector, not a connection, said that there is no peer. A `Connection` of a consumer passes the error that its channel reports to `close`, and `undefined` when the channel reports none.

mutex's `RemoteLockClient` and single-flight's `FlightClient` pass the reason of `disconnected` to `interrupt(reason)`, but nothing reads it there today. Both add their calls with `'resend'`, and `'resend'` queues a call again without looking at the reason. So no test can see the reason in those two packages. `interrupt` takes `reason` as a required parameter on purpose: each owner of `PendingCalls` decides what it passes, and an owner that later adds an `atLoss` policy gets the reason with no change to rpc.

The error that a `Worker` emits is a copy that Node's serializer made in the host. It has `Error.prototype`, its message, its stack and its `code`, so `instanceof Error` is true. But `Error.isError` is false, because the copy lacks the slot that `Error.isError` reads (probe: a thrown `Error` and a failed `import()`, Node 26). A `structuredClone` of it is a plain object. So a consumer that turns a cause into an error with `Error.isError(cause) ? cause : new Error(String(cause))` replaces the thread's error with a new `Error` and loses its `code`. Read the cause of a lost call as it is, or test it with `instanceof Error`.

## Confirmation

- `src/call/client.test.ts`, "A call whose connection is lost": a call over a `WorkerConnection` has as its cause the error of a thread that throws (`E_BOOM`) and of a thread that cannot load a module (`ERR_MODULE_NOT_FOUND`), the same object that the thread's own `'error'` listener hears; an `Error` that names exit code 3 for a thread that calls `process.exit(3)`; no cause for a child that is killed after the call reached it; no cause, and a `disconnected` with no reason, in a child over `ProcessChannelConnection` whose parent disconnects the IPC channel; the rejection of a send as the cause, the same object that `disconnected` hears, for a connection that never emits `close`; and a host with no `'error'` listener of its thread still ends with the thread's error.
- The forwards of `RemoteLockClient` and `FlightClient` have no test, because `'resend'` reads no reason (see Consequences).
- `@zukhruf/sqlite-queue`, `src/thread/sqlite-job-queue-thread.test.ts`, "when its thread runs out of memory": the call in flight has `cause.code` `ERR_WORKER_OUT_OF_MEMORY`.
- `@zukhruf/sqlite-notify`, `src/thread/notifications-thread.test.ts`, "when its thread ends": the call in flight on a thread that `terminate()` ended has the cause "The worker thread exited with code 1."
- `@zukhruf/mutex` and `@zukhruf/single-flight`, `socket-connection.test.ts`: a peer that dies while this side writes gives `close` the socket's `errored` as its reason.
