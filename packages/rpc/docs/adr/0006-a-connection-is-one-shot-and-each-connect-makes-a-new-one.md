# A connection is one-shot, and each connect makes a new one

Amended on 2026-12-30 (#11989): the mutex's `IpcStore` no longer keeps its connector. It gives its channel to `new ConnectionSupervisor(connection)`, as `ThreadStore` does. When the channel closed before the first call, the first send fails, the supervisor is `unavailable`, and the caller gets the same `CoordinatorUnavailableError`.

Status: Accepted 2026-11-28 (backlog #6358).

Decision-makers: the zukhruf session of #6358, with Ezz's go ("Follow the leaders.", 2026-11-28) on the design and on its name.

The contract never said whether a connection could come back. Thirteen connectors handed out the same adapter on every `connect`, and the adapters did not agree on what `close()` meant. `ChildProcessConnection` and `WorkerConnection` listened only in their constructor, so after `close()` they heard nothing for good while their `send` still delivered; `ParentPortConnection` and `ProcessChannelConnection` listened again on the next `ref()`. After a real loss, a connector that handed back the same adapter left the link `connected` on a dead channel: every call rejected with `ConnectionLostError`, and the link never became `unavailable` (probe S3 of #6358). A loss of an IPC or worker adapter means that the channel is dead (Node sets `channel = null` and the `Worker` is gone), so listening again listens to nothing.

## Decision

- A `Connection` is one-shot. It lasts from its making to its loss or to its `close()`. After `close()`, `send` rejects with `ConnectionClosedError`, no message is emitted, and `ref()` does nothing, in each of the four adapters. A send after a loss rejects with `ConnectionClosedError` too, with the transport's error as its cause (ADR 0005).
- A `Connector` makes connections: each `connect` gives a new one. `ConnectionSupervisor` refuses a connection that it had before: the attempt is `failed` with a `TypeError` that names the rule, and the next `open` tries again. It is `failed`, not `unavailable`, so a connector's bug is not hidden as "the peer is gone".
- A link over one connection takes the connection itself: `new ConnectionSupervisor(connection)`. It connects to it once; after its loss the supervisor is `unavailable`. The constructor's one parameter is a `Connector` or a `Connection`, and the supervisor tells them apart by `connect`, which only a connector has. No two options can disagree, and the form has no name of its own.

The leaders keep one object per transport, and make a new one for the next:

- StreamJsonRpc's constructor takes the one transport, `JsonRpc(Stream)` (`JsonRpc.cs:202`, `:220`, `:239`), and `JsonRpc.Attach(stream)` is that constructor and `StartListening()` (`:906-918`). `StartListening` refuses a second start (`InvalidAfterListenHasStarted`, `:1199`) and a disposed object (`:1200`). A `JsonRpc` never reconnects.
- vscode-jsonrpc's `createMessageConnection(reader, writer)` binds one reader and one writer for the connection's life (`connection.ts:608`); once it is closed, every send throws `ConnectionError(Closed)` (`connection.ts:1188-1190`). Its Node entry takes a reader or a stream in one parameter and tells them apart by what the value has (`node-main.ts:290-306`), and an options parameter that is a strategy or options, told apart by one function (`ConnectionStrategy.is`, `connection.ts:347-350`).
- grpc-js's `Subchannel` takes a `SubchannelConnector` (`subchannel.ts:135`), whose `connect` gives a new `Transport` on each call (`transport.ts:690-697`, `subchannel.ts:261`); a transport reports its disconnect once.
- reconnecting-websocket makes a new `WebSocket` on each `_connect` (`:369`, `:381-386`). Node's IPC channel and `Worker` are final once closed, and `MessagePort.close()` stops sending.

## Considered Options

- **An adapter that listens again on reuse.** It listens to a channel that Node has already let go, and the link stays `connected` on it. No leader reuses a closed transport.
- **A function that makes a connector of one connection.** Six hand-made copies existed. No leader has such a function, so its name would be coined, and a grpc-js connector always makes a new transport.
- **A static `ConnectionSupervisor.attach(connection)`, after `JsonRpc.Attach`.** C# has it as a static for want of free functions and union parameters. `JsonRpc`'s constructor already takes the stream, and that part holds in TypeScript.
- **Options `{ connector } | { connection }`.** One value too, but every site would say again what the type says, and no leader wraps its transport in a key.

## Consequences

A connector that hands back a connection the supervisor had before gets `failed` with a `TypeError`, where it got `connected` on a dead channel and `ConnectionLostError` on each call. A caller that closes an adapter and sends on it gets `ConnectionClosedError`, where the message was delivered. A consumer with one channel writes `new ConnectionSupervisor(connection)` in place of a connector; `@zukhruf/sqlite-queue` and `@zukhruf/sqlite-notify` do so in their threads and their hosts, and the mutex's `ThreadStore` does. `IpcStore` keeps its connector, because it checks `process.connected` before it gives the channel.

A `Connection` of a consumer must be one-shot too: once it is closed, its `send` rejects with `ConnectionClosedError` and it emits nothing.

## Confirmation

The tests of #6358, each through the public classes of the package:

- `src/connection/connection-supervisor.test.ts`, "A connector that gives a connection it gave before", one test for each of two adapters. The connector gives the same adapter on every `connect`. After a `WorkerConnection` loses its thread to `terminate()`, or a `ChildProcessConnection` loses its child to `SIGKILL`, the supervisor's events are `connected`, `disconnected`, `failed: TypeError`, in that order, and its status is `idle`.
- `src/connection/connection-supervisor.test.ts`, "A supervisor of one connection" › "is unavailable once that connection is lost, and connects to it no more". The supervisor takes a `WorkerConnection` itself. After its thread is terminated, the events are `connected`, `disconnected`, `unavailable`, and its status is `unavailable`.
- `src/channel/closed.test.ts`, "after close(), a send rejects with ConnectionClosedError and reaches nobody, and the peer's next message is not emitted, even after ref()", one test for each of the four adapters. After `close()`, a send rejects with `ConnectionClosedError`, the peer hears none of the adapter's messages, and after a `ref()` the adapter emits none of the peer's.
- `src/channel/lost-peer.test.ts`, "ProcessChannelConnection: a ref() after the IPC channel of its process disconnected adds no listener to the process and keeps no pipe open". After the loss, a `ref()` leaves the child's counts of `message` and `disconnect` listeners and its `process.getActiveResourcesInfo()` as they were.

The send after a loss is ADR 0005's: the other tests of `src/channel/lost-peer.test.ts` show that it rejects with `ConnectionClosedError`, with the channel's error as its cause.
