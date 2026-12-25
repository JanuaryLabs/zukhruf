# Code that is in two places

This repository follows the Rule of Three, and it counts places, not packages. This note records the code that is in two places inside this package, the read that it copied from `@zukhruf/errors`, and the test helpers that it copied. While both places exist, a fix to one place goes into the other place too, and the commit names both files.

The paths are in `packages/rpc/src`.

## In two places

**Listeners only while the connection is referenced.** Moved from the mutex with the adapters (#4984).

- Places: `ref` and `unref` of `ParentPortConnection` (`channel/parent-port-connection.ts`) and of `ProcessChannelConnection` (`channel/process-channel-connection.ts`).
- Same: `ref` calls `stopListening` and then `listen`, so a second `ref` does not listen twice. `unref` calls `stopListening`.
- Differs: only the events that tell that the peer is gone. The process channel gives `disconnect` to `SharedChannelConnection` (`channel/shared-channel-connection.ts`). The port gives no event, because the thread that started the worker cannot stop while its workers run.

**Listeners from the start until `close`.** Moved from the mutex with the adapters (#4984).

- Places: the constructor, `ref` and `unref` of `WorkerConnection` (`channel/worker-connection.ts`) and of `ChildProcessConnection` (`channel/child-process-connection.ts`).
- Same: the constructor calls `listen`. `ref` and `unref` do nothing, because the peer keeps this process alive while it runs.
- Differs: the events that tell that the peer is gone, and the reason each gives (ADR 0007): the worker's error (heard through `errorMonitor`) or its `exit`, with the exit code; or `disconnect` of the child, with no reason.

`close` is in one place, `SharedChannelConnection` (`channel/shared-channel-connection.ts`), for the four adapters: it is final, so `send` rejects with `ConnectionClosedError` after it, and `listen` does nothing after a close or a loss (ADR 0006).

**The send of an IPC channel.** Written in both adapters by #6336 (ADR 0005).

- Places: `deliver` of `ChildProcessConnection` (`channel/child-process-connection.ts`) and of `ProcessChannelConnection` (`channel/process-channel-connection.ts`).
- Same: `deliver` calls the channel's `send` in its callback form, so a message that the channel refuses throws there, and an error of the callback rejects the promise with `ConnectionClosedError`, with that error as its `cause`.
- Differs: only the call. The child's `send(message, callback)` takes the callback second; the process's `send(message, sendHandle, options, callback)` takes it fourth.

**The loss of an IPC channel names no reason.** Written in both adapters by #6431 (ADR 0007).

- Places: the constructor of `ChildProcessConnection` (`channel/child-process-connection.ts`) and of `ProcessChannelConnection` (`channel/process-channel-connection.ts`).
- Same: each gives `SharedChannelConnection` the event `{ name: 'disconnect', reason: () => undefined }`. `disconnect` tells no reason, and the other end may still run: the exit of a child is not known yet when it comes, and a parent that disconnects goes on.
- Differs: nothing in the event. The channel is the child for one and `process` for the other.

**The read of a field that can throw.** Written a second time by #10111 (ADR 0008).

- Places: `read` in `packages/errors/src/index.ts` (the source) and `read` in `error/error-codec.ts` (the copy).
- Same: each gives the value of `Reflect.get(target, field)`, and a stand-in for it when the read throws, whatever it throws.
- Differs: the stand-in. The source gives `undefined`, because `report` prints a field that it cannot read as one that is not there. The copy gives the symbol `unread`, because the codec names a field that it cannot read, and not one that is `undefined`. The copy takes a `string` for the field, and the source a `PropertyKey`.

**`pipes` of a test.** Counts the `PipeWrap` entries of a list of `process.getActiveResourcesInfo()`, which tells whether an IPC channel is ref'd (#4984 step 1b).

- Places: `call/client.test.ts` and `connection/connection-supervisor.test.ts`.
- Same: the whole function. Differs: nothing.

**The event recorder of the supervisor's tests.** Written a second time by #6358.

- Places: `supervised()` and `record()` in `connection/connection-supervisor.test.ts`.
- Same: each listens to `connected`, `disconnected`, `unavailable` and `failed`, and pushes one string for each event, in order, into the array that it returns.
- Differs: `supervised()` makes its own supervisor over a scripted connector, records each `message` too, and writes a failure as `failed: ` and its `String(error)`. `record()` takes a supervisor that a test made over a real adapter, records no message, and writes a failure by its class, as `failed: TypeError`.

**The answer in the place of one that the channel refuses.** Written a second time by #10819, in another package.

- Places: `#answer` and `sendCarriable` in `call/server.ts` (the source) and `carriable` in `packages/single-flight/src/client/flight-client.ts` of `@zukhruf/single-flight` (the copy).
- Same and differs: [the ledger of the single flight](../../single-flight/docs/copied-code.md) tells it. A third place is the time to extract the rule (backlog #10866).

## In more than two places

**`isRecord`.** `shared/is-record.ts` is the third copy of `packages/mutex/src/shared/is-record.ts` and `packages/single-flight/src/shared/is-record.ts`. It stays a copy: one home would give this package a dependency that it does not have (root ADR 0001, rule 4).

## Test helpers copied

Test helpers in different packages stay copied (root ADR 0001, rule 2).

- `packages/mutex/src/testing/scripted-peer.ts` → `testing/scripted-peer.ts`: the import of `Connection` differs, and here `scriptedPeer` has no type of the incoming messages: `deliver` takes `unknown`, and the type of the peer is inferred. The stand-in tests of the supervisor moved here from the mutex, and the mutex's `remote-locking.test.ts` still uses its copy.
- `packages/mutex/src/testing/watch.ts` → `testing/watch.ts`: no change.

## Found when copy-check began to read shipped code (2026-12-16)

| Copy                                                                                                                                          | Source                                                    | What changed                                                 |
| --------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- | ------------------------------------------------------------ |
| `send`, `ref`, `unref`, `close`, `closes`, `scriptedPeer`, `ConnectCall`, `connect` and `scriptedConnector` in `src/testing/scripted-peer.ts` | The same in `packages/mutex/src/testing/scripted-peer.ts` | `scriptedPeer` has no `Incoming`: `deliver` takes `unknown`. |
