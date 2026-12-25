# @zukhruf/chaos

> **In build (backlog #6078).** The API on paper was approved on 2026-11-28, and it is built as the paper shows, with `ToxicStub.signal` added on 2026-11-28 (named `Link` until 2026-12-13) ([ADR 0004](./docs/adr/0004-a-toxic-is-a-strategy-for-one-stream-of-each-connection-and-add-gives-a-disposable.md)); testing's database tests, mutex's fault hops and elt's two SQL Server tests moved onto it (#6078). Each decision is an accepted ADR, and each detail that the review decided is in [Decided in the review](#decided-in-the-review).

Put faults between a client of a test and a real server. A `Proxy` forwards each connection to its upstream, the real server. A `Server` of `@zukhruf/net` serves it on a free port, and the client connects to that port in place of the server's. `proxy.add(toxic)` puts a fault on one stream of each connection, also of each connection that is open: a latency, a partition, a reset, a stall after a count of bytes, a close after a count of bytes, a close held for a delay, a side that vanishes. The model is [Toxiproxy](https://github.com/Shopify/toxiproxy), in the process of the test ([ADR 0001](./docs/adr/0001-a-tool-package-on-net-holds-the-faults-that-a-proxy-injects-between-a-client-and-a-real-server.md)).

It is a tool package: only tests and tools import it.

The words in these documents have one meaning each. See the glossary in [CONTEXT.md](./CONTEXT.md).

## Use it

```sh
npm install --save-dev @zukhruf/chaos
```

```ts
import { Proxy, Timeout } from '@zukhruf/chaos';
import { Server, TcpEndpoint } from '@zukhruf/net';

await using proxy = new Proxy(
  { host: database.host, port: database.port },
  { clock: globalThis },
);
await using hop = await new Server(proxy.forward, {
  allowHalfOpen: true,
}).serve(new TcpEndpoint());
const client = connectTo({ host: hop.address.address, port: hop.address.port });

using _up = proxy.add(new Timeout({ stream: 'upstream', timeout: 0 }));
using _down = proxy.add(new Timeout({ stream: 'downstream', timeout: 0 }));
// The network is partitioned: no byte passes, and the proxy closes no socket.
```

Declare the proxy before the serving. `await using` then closes the serving first and disposes the proxy last ([ADR 0003](./docs/adr/0003-a-proxy-is-a-handler-that-a-server-serves-and-it-forwards-each-connection-to-its-upstream.md)).

## Forward to a real server

`new Proxy(upstream, { clock })` says where to forward. `proxy.forward` is the handler of a `Server`. For each accepted socket, the proxy connects to the upstream, and forwards each direction through a `pipeline` of `node:stream/promises`.

- When the connect to the upstream fails, the proxy destroys the accepted socket, as Toxiproxy closes the client.
- `allowHalfOpen: true` on the `Server` lets a client's end reach the upstream as an end.
- `clock` is required: the toxics wait on it (root ADR 0004). An app gives `globalThis`, and a test can give the clock of `@sinonjs/fake-timers`.
- The disposal of the proxy destroys each socket that it opened to the upstream and waits for its `close`.

## Add a fault and remove it

`proxy.add(toxic)` gives a `Disposable`. The toxic acts on its stream of each open connection and of each later one, until its disposal ([ADR 0004](./docs/adr/0004-a-toxic-is-a-strategy-for-one-stream-of-each-connection-and-add-gives-a-disposable.md)).

| Call                                               | What happens underneath                                                                                                     |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `using fault = proxy.add(toxic)`                   | Each connection gets a stage for the toxic on its `stream`, after the stages of the earlier adds.                           |
| `fault[Symbol.dispose]()`, or the end of the scope | The stage stops. What it holds goes on with no more delay. What it dropped stays dropped. Later chunks pass with no change. |
| two toxics on one stream                           | They act in the order of their adds.                                                                                        |
| a toxic on both streams                            | Two adds, one for each stream, as in Toxiproxy.                                                                             |

`upstream` is the stream from the client to the server. `downstream` is the stream from the server to the client.

## Choose a fault

| Fault                                   | Toxic                                                                                                                                                                                                     |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A slow network                          | `new Latency({ stream, latency })`: each chunk and the end arrive `latency` ms late.                                                                                                                      |
| A close in the middle of an answer      | `new LimitData({ stream, bytes })`: `bytes` bytes pass, and then the connection closes.                                                                                                                   |
| A partition                             | `new Timeout({ stream, timeout: 0 })` on both streams: chunks drop, and the proxy closes no socket.                                                                                                       |
| No answer, then a close                 | `new Timeout({ stream, timeout })`: chunks drop, and the connection closes after `timeout` ms.                                                                                                            |
| A reset                                 | `new ResetPeer({ stream, timeout })`: at the first chunk, after `timeout` ms, a TCP reset.                                                                                                                |
| Small reads                             | `new Slicer({ stream, averageSize, sizeVariation, delay })`: pieces of about `averageSize` bytes, `delay` microseconds apart.                                                                             |
| A close that comes late                 | `new SlowClose({ stream, delay })`: chunks pass, and the end arrives `delay` ms late.                                                                                                                     |
| A stall in the middle of an answer      | `new StallAfter({ stream: 'downstream', bytes })`: after `bytes` bytes, it holds all; `reached` settles then.                                                                                             |
| A machine that is gone                  | `new Vanish({ stream })` on both streams: no byte, no end and no reset reaches the other side while the toxic is in place; another error ends the connection. At the removal, a held end or reset passes. |
| A server that accepts and never answers | Not a toxic: `new Server(() => {}).serve(new TcpEndpoint())` of `@zukhruf/net`.                                                                                                                           |

`Latency`, `LimitData`, `Timeout`, `ResetPeer`, `Slicer` and `SlowClose` are Toxiproxy's toxics `latency`, `limit_data`, `timeout`, `reset_peer`, `slicer` and `slow_close`. `StallAfter` and `Vanish` are our own: `limit_data` closes the connection, and only a `timeout` of 0 and then a `slow_close` hold the close of a side, for the delay of the `slow_close` ([ADR 0005](./docs/adr/0005-the-toxics-are-latency-timeout-reset-peer-and-slicer-after-toxiproxy-and-stall-after-and-vanish-are-our-own.md)).

## Write a toxic

`Toxic` is an interface. A host writes its own toxic with `stream` and `async pipe(chunks, stub)`: `pipe` reads the chunks of one stream of one connection, and writes with `stub.write(chunk)` the chunks that reach the other side. A toxic that drops a chunk does not write it, as Toxiproxy's `Pipe(stub)` writes to `stub.Output` only what goes on ([ADR 0004](./docs/adr/0004-a-toxic-is-a-strategy-for-one-stream-of-each-connection-and-add-gives-a-disposable.md)).

```ts
import { once } from 'node:events';

import type { Toxic, ToxicStub } from '@zukhruf/chaos';

/** Drops every chunk after the first. */
class FirstChunkOnly implements Toxic {
  readonly stream = 'downstream';
  async pipe(chunks: AsyncIterable<Buffer>, { signal, write }: ToxicStub) {
    for await (const chunk of chunks) {
      await write(chunk);
      break;
    }
    if (!signal.aborted) await once(signal, 'abort');
  }
}
```

- The end of `chunks` goes to the other side when `pipe` returns, after the last chunk that it wrote, and so does the close when a close ended `chunks`. A `pipe` that never returns holds the end and the close.
- `stub.write(chunk)` resolves when the next toxic, or the socket that receives, takes the chunk, as Toxiproxy's `stub.WriteOutput`: a `pipe` that awaits it gets the back pressure of the stream. Await each write, or catch it, and stop at the first that rejects: after `stub.close()`, and once both sockets have closed, each write rejects at once, and a rejection that nothing handles ends a Node.js process.
- An error of the sending socket is a throw of `chunks`. A `pipe` that does not catch it ends the connection.
- `stub.clock` is the clock of the proxy. `stub.reset()` ends both sockets with a TCP reset, at once.
- `stub.close()` closes the connection behind the chunks written, as Toxiproxy's `stub.Close()`. The close passes each later toxic as an end does, so a toxic that holds the end holds the close. Once it reaches the socket that receives and that socket has flushed its chunks, both sockets are destroyed. A `stub.write` after it rejects ([ADR 0004](./docs/adr/0004-a-toxic-is-a-strategy-for-one-stream-of-each-connection-and-add-gives-a-disposable.md)) ([ADR 0006](./docs/adr/0006-stub-close-closes-the-connection-behind-the-chunks-written-as-toxiproxy-closes-a-stub.md)).
- `stub.signal` aborts at the removal of the toxic, as Toxiproxy's `stub.Interrupt`, at the disposal of the proxy, and when both sockets of the connection have closed. `chunks` then ends, and `pipe` writes what it holds at once and returns. Each chunk that `pipe` did not take goes on. Once both sockets have closed, nothing reaches a peer, and a later `stub.write` rejects, as after `stub.close()`. A toxic behind one that held a chunk or the end (a `Latency`, a `SlowClose`) then gets the end with `signal.aborted` true, and not the held chunk. Thus an aborted signal does not tell that the toxic was removed: a toxic behind such a one also sees it when the peer gave up. A `pipe` that ignores the signal holds its stream after the removal ([ADR 0004](./docs/adr/0004-a-toxic-is-a-strategy-for-one-stream-of-each-connection-and-add-gives-a-disposable.md)).

## Errors

The package has no error class of its own.

| Error                         | When                                                                        |
| ----------------------------- | --------------------------------------------------------------------------- |
| none: the client sees a close | The connect to the upstream failed. The proxy destroys the accepted socket. |
| `ECONNRESET` at the client    | A `ResetPeer`, or a reset of the upstream that no toxic catches.            |

## What the package does not do

- **Listen.** A `Server` of `@zukhruf/net` listens and keeps the accepted sockets.
- **HTTP faults** (a status, a body, a header). The faults are in the bytes. An HTTP fault is a handler of `@zukhruf/net/http`.
- **Random faults.** No toxic has a toxicity or a jitter now: a fault happens each time, so a test is stable.
- **A proxy in another process, with an HTTP API.** That is Toxiproxy.
- **Later, on the map:** `bandwidth`, `jitter`, an upstream on a pipe (testing's `EngineProxy`).

## Who uses it

| Consumer                                                             | How                                                                                                                                                                                        | Record                            |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------- |
| mutex subjects mariadb, mysql, postgres, sqlserver (`partitionable`) | `Timeout` with `timeout: 0` on both streams, in place of `proxyTo`                                                                                                                         | backlog #6078                     |
| testing database tests mariadb, mysql, postgres, sqlserver           | `Latency` on `upstream`, in place of `slowProxy`                                                                                                                                           | backlog #6078                     |
| mutex `sqlserver-store.vanished-holder.test.ts`                      | `Vanish` on both streams, in place of `vanishingHop`                                                                                                                                       | mutex ADR 0035                    |
| elt `sql-server-request.test.ts`, `sql-server-source.test.ts`        | `StallAfter` on `downstream`, in place of `relay`                                                                                                                                          | backlog #6078                     |
| elt `derived-outage.test.ts` (postgresql destination)                | `Proxy` with `ResetPeer` on `upstream`, a warehouse outage that resets each connection for a while                                                                                         | elt ADR 0043                      |
| tokenshare `packages/cli/src/tokenshare.test.ts`                     | `Proxy` with `Timeout`, `ResetPeer` and `StallAfter` on the lenders' NATS link                                                                                                             | theagentlabdev/tokenshare 6ddc195 |
| tokenshare lab `apps/lab/src/faults.ts`                              | `Proxy` with `Latency`, `Timeout`, `ResetPeer`, `LimitData` and `SlowClose` on the lenders' NATS link, and its own `ByteCount` written on the `Toxic` interface (`apps/lab/src/toxics.ts`) | theagentlabdev/tokenshare 9e69e4d |

## The same concepts in other systems

| Concept                  | Other systems                                                                                            |
| ------------------------ | -------------------------------------------------------------------------------------------------------- |
| A proxy with toxics      | [Toxiproxy](https://github.com/Shopify/toxiproxy#toxics): proxies, toxics, `stream`                      |
| Faults in a program      | [Polly Simmy](https://www.pollydocs.org/chaos/) chaos strategies of .NET                                 |
| A network fault in Linux | `tc qdisc ... netem delay` and `loss`, [netem(8)](https://man7.org/linux/man-pages/man8/tc-netem.8.html) |

## Why not a package of npm

No npm package does the job (probe of 2026-11-28 on Node.js 26). `toxy` 0.3.16 (archived) and `@fetchkit/chaos-proxy` 3.4.3, the successor of `chaos-proxy`, are HTTP proxies: a raw TCP `PING` through each came back as `HTTP/1.1 400 Bad Request`, so neither carries the protocol of a database driver. Neither has faults for one direction, a slicer or a stall after a count of bytes, and `@fetchkit/chaos-proxy` cannot listen on port 0.

## API

```ts
import type { Socket } from 'node:net';

import type { Clock } from '@zukhruf/async';
import type { Handler } from '@zukhruf/net';

export type Stream = 'upstream' | 'downstream';

/** What a toxic gets for one stream of one connection: Toxiproxy's `ToxicStub`. */
export interface ToxicStub {
  readonly clock: Clock;
  /**
   * Aborts at the removal of the toxic (Toxiproxy's `stub.Interrupt`), at the
   * disposal of the proxy, and when both sockets of the connection have closed:
   * `chunks` then ends, `pipe` writes what it holds at once and returns, and
   * each chunk that it did not take goes on. Once both sockets have closed,
   * nothing reaches a peer, and a later `write` rejects. A toxic behind one
   * that held a chunk or the end then gets the end with `aborted` true, and
   * not the held chunk.
   */
  readonly signal: AbortSignal;
  /** Sends the chunk to the other side; resolves when the next stage takes it, rejects after close, and once both sockets have closed, so await or catch each write, and stop at the first that rejects. */
  write(chunk: Buffer): Promise<void>;
  /** Ends both sockets with a TCP reset, at once. */
  reset(): void;
  /** Closes the connection behind the chunks written, through each later stage. */
  close(): void;
}

/** A fault on one stream of each connection of a proxy. */
export interface Toxic {
  readonly stream: Stream;
  /** Writes with stub.write the chunks that go on; its return sends the end, or the close that ended chunks, on. */
  pipe(chunks: AsyncIterable<Buffer>, stub: ToxicStub): Promise<void>;
}

export interface Upstream {
  /** A host name or an IP address. */
  readonly host: string;
  readonly port: number;
}

export class Proxy implements AsyncDisposable {
  constructor(upstream: Upstream, options: { readonly clock: Clock });
  /** The handler that a Server of @zukhruf/net serves. */
  readonly forward: Handler;
  /** Puts the toxic on its stream of each open and each later connection. */
  add(toxic: Toxic): Disposable;
  /** Destroys each socket to the upstream, and waits for each close. */
  [Symbol.asyncDispose](): Promise<void>;
}

export class Latency implements Toxic {
  constructor(options: { readonly stream: Stream; readonly latency: number });
}

export class LimitData implements Toxic {
  /** bytes: the bytes that pass on each connection before the close. */
  constructor(options: { readonly stream: Stream; readonly bytes: number });
}

export class Timeout implements Toxic {
  /** timeout 0: drop until the removal, and never close. */
  constructor(options: { readonly stream: Stream; readonly timeout: number });
}

export class ResetPeer implements Toxic {
  constructor(options: { readonly stream: Stream; readonly timeout: number });
}

export class Slicer implements Toxic {
  constructor(options: {
    readonly stream: Stream;
    /** Whole bytes; more than 0. */
    readonly averageSize: number;
    /** Whole bytes; from 0 to averageSize. */
    readonly sizeVariation: number;
    /** Whole microseconds between two pieces, as Toxiproxy's `delay`. */
    readonly delay: number;
  });
}

export class SlowClose implements Toxic {
  /** delay: milliseconds from the end of the stream to its close. */
  constructor(options: { readonly stream: Stream; readonly delay: number });
}

export class StallAfter implements Toxic {
  constructor(options: { readonly stream: Stream; readonly bytes: number });
  /** Settles when a connection has passed `bytes` bytes on the stream. */
  readonly reached: Promise<void>;
}

export class Vanish implements Toxic {
  constructor(options: { readonly stream: Stream });
}
```

## Decided in the review

Each item is a detail that a caller sees. Ezz approved each proposal on 2026-11-28 ("Approve as written"; item 12, the name `Proxy`: "Proxy"), and each follows the leader that it names. The npm candidates are probed before the build.

1. **The type of the upstream.** Proposal: `{ host, port }`, where `host` can be a host name, as Toxiproxy's `upstream` is `host:port`. A `net.SocketAddress` refuses a host name (`ERR_INVALID_ADDRESS` for `localhost`, Node 26.13.1), and a Docker host can be a name. An upstream on a pipe (a `PipeAddress`) is later, for `EngineProxy`.
2. **The clock is an option of `Proxy`, not of each toxic.** Proposal: one required `clock` for the proxy, given to each toxic through `stub.clock`, so a test gives it once (root ADR 0004). Toxiproxy's toxics read the time of Go.
3. **The name of the handler.** Proposal: `proxy.forward`, a field that holds a function, so `new Server(proxy.forward)` needs no `bind`. Toxiproxy has no such object: its proxy listens itself.
4. **`stream` is required, with no default.** Toxiproxy's default is `downstream`. Proposal: required, because the copies fault `upstream` (`slowProxy`), `downstream` (elt) and both (`proxyTo`, `vanishingHop`), and a silent default faults one half of a partition.
5. **The options of each toxic are one object, with Toxiproxy's attribute names in camel case.** Proposal: `{ stream, latency }`, `{ stream, timeout }`, `{ stream, averageSize, sizeVariation, delay }`, `{ stream, bytes }`. The record writes `Timeout (0 = partition)`, which could also read as `new Timeout(0)`.
6. **Milliseconds for each time.** Toxiproxy's `slicer` takes `delay` in microseconds, and its other toxics take milliseconds. Proposal: milliseconds for each, as `setTimeout` and the `Clock` of `@zukhruf/async`.
   Changed on 2026-12-13 by Ezz: the package uses Toxiproxy's words and units where it can, so `Slicer`'s `delay` is a whole number of microseconds, as Toxiproxy's `int`. The other toxics stay in milliseconds, as Toxiproxy's.
7. **No `jitter` and no `toxicity` now.** Toxiproxy has both. Proposal: later, when a consumer needs one; each takes a source of random numbers as an input then.
8. **What `StallAfter.reached` gives.** elt's `stallAfter` resolves with the bytes that the client had sent. Proposal: `Promise<void>`; a count of bytes is a fact of the connection, not of the toxic. elt's move decides it.
   Decided 2026-11-30 by elt's move (elt 8e50f20a): `Promise<void>` holds. The tests read the bytes of each connection from its accepted `net.Socket` (`bytesWritten`, `bytesRead`), which a recording handler keeps.
9. **The count of `StallAfter` is for each connection, and it acts on later connections too.** elt counts over all connections and lets a later connection pass. Proposal: Toxiproxy's model, one state for each stub; the move of elt's two tests proves it is enough, or names the gap.
   Decided 2026-11-30 by elt's move (elt 8e50f20a): the count for each connection is enough. A toxic added to an open connection counts from its add, so a test that must stall one later phase adds the toxic when the request it waits for arrives, and asserts the shape of the requests it measured.
10. **npm candidates.** Probed on 2026-11-28: `toxy` and `@fetchkit/chaos-proxy` are HTTP proxies and cannot carry raw TCP, so the package builds its own proxy.
11. **The `stub.reset()` side.** Toxiproxy's `reset_peer` closes its stub ([reset_peer.go](https://github.com/Shopify/toxiproxy/blob/main/toxics/reset_peer.go)). Proposal: `resetAndDestroy()` on both sockets, so the client and the server each see `ECONNRESET`.
12. **The class name `Proxy` hides the global `Proxy` of JavaScript** in each module that imports it. The record names it `class Proxy(upstream)`, after Toxiproxy's proxy. Proposal: keep the name, because a test file seldom uses the global `Proxy`; the other choice is `TcpProxy`, which names the transport as Go names `TCPConn`.

## Documentation

**Decisions**

- [ADR 0001](./docs/adr/0001-a-tool-package-on-net-holds-the-faults-that-a-proxy-injects-between-a-client-and-a-real-server.md): a tool package on net holds the faults that a proxy injects between a client and a real server.
- [ADR 0002](./docs/adr/0002-the-name-is-chaos.md): the name is chaos.
- [ADR 0003](./docs/adr/0003-a-proxy-is-a-handler-that-a-server-serves-and-it-forwards-each-connection-to-its-upstream.md): a proxy is a handler that a server serves, and it forwards each connection to its upstream.
- [ADR 0004](./docs/adr/0004-a-toxic-is-a-strategy-for-one-stream-of-each-connection-and-add-gives-a-disposable.md): a toxic is a strategy for one stream of each connection, and add gives a disposable. (superseded in part by ADR 0006; amended: the signal aborts at the end of the connection too)
- [ADR 0005](./docs/adr/0005-the-toxics-are-latency-timeout-reset-peer-and-slicer-after-toxiproxy-and-stall-after-and-vanish-are-our-own.md): the toxics are Latency, Timeout, ResetPeer and Slicer after Toxiproxy, and StallAfter and Vanish are our own (amended: SlowClose and LimitData too).
- [ADR 0006](./docs/adr/0006-stub-close-closes-the-connection-behind-the-chunks-written-as-toxiproxy-closes-a-stub.md): stub.close() closes the connection behind the chunks written, as Toxiproxy closes a stub.
