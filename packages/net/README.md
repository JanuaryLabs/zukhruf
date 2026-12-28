# @zukhruf/net

> **In build (backlog #6078).** The API on paper was approved on 2026-11-28, and it is built as the paper shows. It is on npm, and the test files of sdk-it, text2sql, finetuning, mteb, deepagents, offers-evals, elt and context-compiler moved onto it, so `@zukhruf/testing/http` is gone; the other consumers move next (see [Who uses it](#who-uses-it)). Each decision is an accepted ADR, and each detail that the review decided is in [Decided in the review](#decided-in-the-review).

A server of this program that accepts connections, and that ends each one at its end. A `Server` says what to do with each connection. `server.serve(endpoint)` listens on a TCP port of the loopback address or on a pipe, and gives a `Serving`. The serving keeps each socket that it accepted. Its `close()` destroys each one and waits for its close, and its `shutdown(signal)` waits until each one ends by itself and closes the rest at the abort. `@zukhruf/net/http` is the same server for HTTP.

A test needs this server most: when the package began, 48 test files of 9 repositories had their own copy of it, and 13 files had their own `portOf` ([ADR 0001](./docs/adr/0001-a-base-package-above-pipes-owns-the-connections-that-a-server-accepts-and-testings-httpserver-converges-into-it.md)). It is a base package, so shipped code can use it too.

The words in these documents have one meaning each. See the glossary in [CONTEXT.md](./CONTEXT.md).

## Use it

```sh
npm install @zukhruf/net
```

```ts
import { Server, TcpEndpoint } from '@zukhruf/net';

const echo = new Server((socket) => socket.pipe(socket));
await using serving = await echo.serve(new TcpEndpoint());
console.log(serving.address.port); // a free port of 127.0.0.1
```

## Listen on a free port

`new TcpEndpoint({ host, port })` says where to listen. The defaults are `host: '127.0.0.1'` and `port: 0`, a free port that the system chooses. `serving.address` is a `net.SocketAddress` with the port that the serving got ([ADR 0003](./docs/adr/0003-an-endpoint-listens-and-gives-a-listener-that-never-ends-an-accepted-socket.md)).

```ts
await using serving = await server.serve(new TcpEndpoint());
const client = connect(serving.address.port, serving.address.address);
```

- `host` is an IP address. The endpoint does not look up a host name.
- To listen again on the same port, give it: `server.serve(new TcpEndpoint({ port: serving.address.port }))`.

## Listen on a pipe

A `PipeEndpoint` of `@zukhruf/pipes` is an endpoint too: a Unix socket on macOS and Linux, a named pipe on Windows. `serving.address` is then its `PipeAddress`, and it has no port.

```ts
import { Server } from '@zukhruf/net';
import { PipeEndpoint } from '@zukhruf/pipes';

await using serving = await new Server(onPeer).serve(
  new PipeEndpoint(socketPath, { prefix: 'mutex' }),
);
const peer = await serving.address.connect();
```

## Say what to do with each connection

`new Server(handler, options)` holds the handler and listens on nothing. `handler(socket)` gets each accepted `net.Socket`. A server can serve more than once, also on two endpoints at once ([ADR 0004](./docs/adr/0004-a-server-is-a-value-and-serve-gives-a-serving-that-owns-each-socket-that-it-accepted.md)).

| Option           | What it does                                                                                                                                                                            |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `allowHalfOpen`  | Set on each accepted socket before the handler gets it, so the handler can answer after the client's end. Default false, as `node:net`.                                                 |
| `pauseOnConnect` | The endpoint accepts each socket paused, so a handler that gives it to a child process, also after an async step, loses none of the client's first bytes. Default false, as `node:net`. |
| `highWaterMark`  | The readable and writable high-water mark of each accepted socket. Default Node's.                                                                                                      |

`pauseOnConnect` and `highWaterMark` go to the endpoint's `listen(handler, options)`, because a socket has them from its creation ([ADR 0008](./docs/adr/0008-an-endpoint-takes-the-socket-options-that-exist-only-from-the-accept.md)).

```ts
const sshd = new Server(
  (socket) => {
    void inetd.start({ stdin: socket, stdout: socket });
  },
  { pauseOnConnect: true },
);
```

| A copy in the tests                                               | With the package                                               |
| ----------------------------------------------------------------- | -------------------------------------------------------------- |
| ssh `startSilentServer()` and docker's copy, gone                 | `new Server(() => {}).serve(new TcpEndpoint())`                |
| mutex and single-flight `standInServer(path, onPeer)`, gone       | `new Server(onPeer).serve(new PipeEndpoint(path, { prefix }))` |
| ssh `listen(path, accepted, { allowHalfOpen })`, gone in 3c65b386 | `new Server(accepted, { allowHalfOpen }).serve(endpoint)`      |
| `portOf(server)`                                                  | `serving.address.port`                                         |

## End a serving

| Call                               | What happens underneath                                                                                                                                                                                              |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `await serving.close()`            | The listener stops its accepts. Each accepted socket gets `destroy()`. It resolves when the listener has closed and each socket has emitted `close`.                                                                 |
| `await using serving = ...`        | `close()` at the end of the scope.                                                                                                                                                                                   |
| `await serving.shutdown(signal)`   | The listener stops its accepts. It waits until each accepted socket has closed by itself, and resolves. When `signal` aborts first, it destroys the rest, waits for their `close`, and rejects with `signal.reason`. |
| a second `close()` or `shutdown()` | It waits for the end of the first call and resolves.                                                                                                                                                                 |

The listener's own close never ends an accepted socket, as Go's `net.Listener` does not. Only the serving ends them ([ADR 0005](./docs/adr/0005-close-ends-each-accepted-socket-and-waits-for-its-close-and-shutdown-waits-for-the-sockets-until-its-signal-aborts.md)).

## Serve HTTP

`new HttpServer(handler, options)` of `@zukhruf/net/http` is a server whose handler gives each accepted socket to its own `http.Server`. `handler` is a request listener of `node:http`. On a TCP endpoint, the serving has `origin` ([ADR 0006](./docs/adr/0006-the-http-view-is-a-server-whose-handler-gives-each-socket-to-an-http-server.md)).

```ts
import { TcpEndpoint } from '@zukhruf/net';
import { HttpServer } from '@zukhruf/net/http';

await using site = await new HttpServer((request, response) => {
  response.end('hello');
}).serve(new TcpEndpoint());
const answer = await fetch(`${site.origin}/`);
```

- The close destroys each accepted socket, also a socket that an `upgrade` took. Then it destroys each client socket of this process that belonged to a destroyed connection, and waits for its `close`, so the timers of `fetch` are cleared before the next test (testing ADR 0030).
- `shutdown(signal)` ends each idle connection at once, and each other connection after its response, as Go's `Shutdown`.
- When `signal` aborts and a connection is still open, `shutdown(signal)` destroys it and rejects with `signal.reason`. Catch that one reason, and let each other error go:

  ```ts
  const drained = AbortSignal.timeout(1_000);
  try {
    await serving.shutdown(drained);
  } catch (error) {
    if (error !== drained.reason) throw error;
  }
  ```

- `options` are those of `http.createServer` (`keepAliveTimeout`, ...) and `upgrade`, a listener of the `upgrade` event.
- An idle connection stays open until the close or the shutdown, as with Go's `http.Server` without an `IdleTimeout`: `keepAliveTimeout` is `0` unless `options` set it. Node's own timer (5 s plus a 1 s buffer) destroys an idle connection, and when the event loop stalls past it, a request that a client has already sent on that connection fails with `ECONNRESET` (#7431).
- `headersTimeout` and `requestTimeout` are enforced, with Node's defaults (60 s and 300 s): the connection of a client that does not finish its request closes, with 408 when the response has not begun. A client that connects and sends nothing counts too. The check runs each 30 s (`connectionsCheckingInterval`) until the serving has ended, also during a shutdown ([ADR 0009](./docs/adr/0009-the-http-view-starts-nodes-check-of-the-timeouts-and-sets-the-socket-options-of-http-createserver.md)).
- The endpoint accepts each socket, and the `http.Server` gets it by `emit('connection')`. The HTTP view sets `noDelay` (default true, as `http.createServer`), `keepAlive` and `keepAliveInitialDelay` on it (ADR 0009). `highWaterMark` and `allowHalfOpen` have no effect here: each socket keeps Node's default `highWaterMark`, and `allowHalfOpen` false ([ADR 0008](./docs/adr/0008-an-endpoint-takes-the-socket-options-that-exist-only-from-the-accept.md), decision 3).

| `@zukhruf/testing/http`, removed (#6078)     | `@zukhruf/net/http`                                        |
| -------------------------------------------- | ---------------------------------------------------------- |
| `await new HttpServer().start(handler)`      | `await new HttpServer(handler).serve(new TcpEndpoint())`   |
| `handle.origin`                              | `serving.origin`                                           |
| `await handle.cleanup()`                     | `await serving.close()`                                    |
| `handle.server.close()`, then `listen(port)` | `serving.close()`, then `serve(new TcpEndpoint({ port }))` |
| `HttpServerHandle`                           | `HttpServing`                                              |

## Errors

The package has no error class of its own. A caller does not do a different next step for an error of this package.

| Error                            | When                                                                                                      |
| -------------------------------- | --------------------------------------------------------------------------------------------------------- |
| the error of `net.Server.listen` | `serve()` rejects with it: `EADDRINUSE` for a port in use, `EACCES`, `EADDRNOTAVAIL`.                     |
| the errors of `@zukhruf/pipes`   | `serve()` on a `PipeEndpoint` rejects with them: `UnsafeFolderError`, a `RangeError` for a long path.     |
| `signal.reason`                  | `shutdown(signal)` rejects with it when the signal aborted and it destroyed a socket that was still open. |

## What the package does not do

- **Faults.** Latency, a partition, a reset or a stall are in the tool package `@zukhruf/chaos`, which uses this one.
- **Look up a host name.** `TcpEndpoint` takes an IP address, as `net.SocketAddress` does.
- **Tell a raw handler that a shutdown began.** Kestrel does it with `ConnectionClosedRequested`. It is on the map as later.
- **TLS.** A host can write a TLS endpoint: an `Endpoint` is an interface.
- **Later, on the map:** `unref()` and the five shipped servers (mutex, election, single-flight, ssh twice), testing's `EngineProxy` ([ADR 0007](./docs/adr/0007-the-tests-move-first-and-each-shipped-server-moves-when-close-or-shutdown-is-its-kind-of-end.md)).

## Who uses it

| Consumer                                                                                                                                                        | How                                                                                                                                                                                                                                                 | Record                            |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| 106 test files of elt (49), text2sql (20), sdk-it (18), finetuning (8), mteb (6), deepagents (2), context-compiler (1), offers-evals (1) and semantic-layer (1) | `HttpServer` on a `TcpEndpoint`                                                                                                                                                                                                                     | backlog #6078                     |
| ssh's `client`, `config-dial-route` and `config-dial` tests, and docker's `ssh-engine.test.ts`                                                                  | `Server` whose handler only notes the accept, in place of ssh's `startSilentServer` and docker's copy of it                                                                                                                                         | backlog #6078                     |
| mutex and single-flight test files                                                                                                                              | `Server` on a `PipeEndpoint` (the plain name of a directory's socket from each package's `src/testing/directory-socket.ts`, or a rooted name where a test gives its own address), in place of the `standInServer` copies of mutex and single-flight | backlog #6078                     |
| ssh `control.test.ts`, `owner-death.test.ts` and `channels.test.ts`                                                                                             | `Server` on a `TcpEndpoint` or a `PipeEndpoint`, with `allowHalfOpen` where the test answers after the end, in place of `listen`                                                                                                                    | backlog #6078                     |
| ssh `client-ref.test.ts`, `src/testing/reports.ts` and `src/testing/ssh-client.ts`                                                                              | `Server` on a `TcpEndpoint`; `ssh-client.ts` ends with `shutdown(signal)`                                                                                                                                                                           | backlog #6078                     |
| 9 files of ssh, and tools/eslint-rules `repoint.test.ts`                                                                                                        | `serving.address.port`, in place of `portOf`                                                                                                                                                                                                        | backlog #5947                     |
| the `sshd.ts` of ssh, docker and testing                                                                                                                        | `Server` with `pauseOnConnect` on a `TcpEndpoint`, which hands each socket to an `sshd -i`, and `serving.address.port` in place of `portOf`; the disposal ends with `shutdown(signal)`                                                              | backlog #6078                     |
| tokenshare `packages/cli/src/tokenshare.test.ts` and lab `apps/lab/src/faults.ts`                                                                               | `Server` on a `TcpEndpoint` that serves a `Proxy` of `@zukhruf/chaos` in front of the broker's NATS port                                                                                                                                            | theagentlabdev/tokenshare 6ddc195 |
| elt `derived-outage.test.ts` (postgresql destination)                                                                                                           | `Server` with `allowHalfOpen` on a `TcpEndpoint` that serves a `Proxy` of `@zukhruf/chaos` in front of the warehouse                                                                                                                                | elt ADR 0043                      |
| `@zukhruf/chaos`                                                                                                                                                | `Proxy` is a handler that a `Server` serves                                                                                                                                                                                                         | backlog #6078                     |

## The same concepts in other systems

| Concept                                | Other systems                                                                                                                                                                                                                                                                  |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| An endpoint                            | .NET `EndPoint`, `IPEndPoint`, `UnixDomainSocketEndPoint`; Go x/net [`nettest.NewLocalListener`](https://pkg.go.dev/golang.org/x/net/nettest#NewLocalListener)                                                                                                                 |
| A listener that leaves its connections | Go [`net.Listener`](https://pkg.go.dev/net#Listener), .NET `IConnectionListener`, Node.js [`net.Server.close`](https://nodejs.org/api/net.html#serverclosecallback), `@zukhruf/pipes` `PipeServer`                                                                             |
| A close that ends the connections      | Go [`http.Server.Close`](https://pkg.go.dev/net/http#Server.Close), [`httptest.Server.Close`](https://pkg.go.dev/net/http/httptest#Server.Close), Kestrel `AbortAllConnectionsAsync`                                                                                           |
| A shutdown with a limit                | Go [`http.Server.Shutdown(ctx)`](https://pkg.go.dev/net/http#Server.Shutdown), Kestrel [`CloseAllConnectionsAsync` then `AbortAllConnectionsAsync`](https://github.com/dotnet/aspnetcore/blob/v9.0.0/src/Servers/Kestrel/Core/src/Internal/Infrastructure/TransportManager.cs) |
| HTTP over a listener                   | Go [`http.Server.Serve(l)`](https://pkg.go.dev/net/http#Server.Serve), Node.js [`emit('connection')`](https://nodejs.org/api/http.html#event-connection)                                                                                                                       |
| The origin of a test server            | Go httptest [`Server.URL`](https://pkg.go.dev/net/http/httptest#Server)                                                                                                                                                                                                        |

## Why not a package of npm

The leaders' standard libraries split listener and server, and Node.js 26 gives every part but the tracking of accepted sockets on a `net.Server`: `net.Server` has no `closeAllConnections` (probe of 2026-11-28). The package adds that one part. No npm package does that part (probe of 2026-11-28 on Node.js 26). `stoppable` 1.1.0 (last release 2018) ends and destroys the sockets of a raw `net.Server`, but its grace is a fixed time with no abort signal, and with sockets that `emit('connection')` gave an `http.Server` it calls back before their close. `http-terminator` 3.2.0 (last release 2022) skips the sockets of a raw `net.Server` and polls every 10 ms. Both lean on `server.close()`, so neither waits for sockets that the server did not accept itself.

## API

```ts
import type {
  IncomingMessage,
  ServerOptions as NodeHttpServerOptions,
  ServerResponse,
} from 'node:http';
import type { Socket, SocketAddress } from 'node:net';
import type { Duplex } from 'node:stream';

/** Gets each accepted socket. */
export type Handler = (socket: Socket) => void;

/** Accepts connections and gives each one to a handler. Its close leaves each accepted socket open. Go's net.Listener. */
export interface Listener<A> extends AsyncDisposable {
  readonly address: A;
  close(): Promise<void>;
}

/** Where a server listens. PipeEndpoint of @zukhruf/pipes is one. */
export interface Endpoint<A> {
  listen(handler: Handler, options?: ListenOptions): Promise<Listener<A>>;
}

/** How the listener accepts each socket, as the options of net.createServer. */
export interface ListenOptions {
  /** Each accepted socket reads nothing until resumed. Default false, as node:net. */
  readonly pauseOnConnect?: boolean;
  /** The readable and writable high-water mark of each accepted socket. Default node's. */
  readonly highWaterMark?: number;
}

export interface TcpEndpointOptions {
  /** An IP address. Default '127.0.0.1'. */
  readonly host?: string;
  /** Default 0: a free port that the system chooses. */
  readonly port?: number;
}

export class TcpEndpoint implements Endpoint<SocketAddress> {
  constructor(options?: TcpEndpointOptions);
  listen(
    handler: Handler,
    options?: ListenOptions,
  ): Promise<Listener<SocketAddress>>;
}

/** pauseOnConnect and highWaterMark go to the endpoint's listen. */
export interface ServerOptions extends ListenOptions {
  /** Set on each accepted socket before the handler gets it. Default false, as node:net. */
  readonly allowHalfOpen?: boolean;
}

/** What to do with each connection. It listens on nothing until serve(). */
export class Server {
  constructor(handler: Handler, options?: ServerOptions);
  serve<A>(endpoint: Endpoint<A>): Promise<Serving<A>>;
}

/** A server while it listens on one endpoint. Only serve() makes one. */
export interface Serving<A> extends AsyncDisposable {
  readonly address: A;
  /** The accepted sockets that are open now. */
  readonly connections: number;
  /** Stops the accepts, destroys each accepted socket, waits for each close. */
  close(): Promise<void>;
  /** Stops the accepts, waits until each accepted socket has closed; at the abort of signal, closes the rest and rejects with signal.reason. */
  shutdown(signal: AbortSignal): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}
```

```ts
// @zukhruf/net/http, which also exports the types Endpoint, Handler, Listener,
// ListenOptions and Serving
/** A request listener of node:http. A rejection stays unhandled and fails the process. */
export type HttpHandler = (
  request: IncomingMessage,
  response: ServerResponse,
) => unknown;

export interface HttpServerOptions extends NodeHttpServerOptions {
  /** A listener of the upgrade event. The serving destroys its socket at the close. */
  readonly upgrade?: (
    request: IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ) => void;
}

export class HttpServer {
  constructor(handler: HttpHandler, options?: HttpServerOptions);
  serve(endpoint: Endpoint<SocketAddress>): Promise<HttpServing<SocketAddress>>;
  serve<A>(endpoint: Endpoint<A>): Promise<HttpServing<A>>;
}

/** An HTTP serving. Only an endpoint with a SocketAddress gives it an origin. */
export type HttpServing<A> = Serving<A> &
  (A extends SocketAddress ? { readonly origin: string } : unknown);
```

## Decided in the review

Each item is a detail that a caller sees. Ezz approved each proposal on 2026-11-28 ("Approve as written"; item 2, `address` on `PipeServer`: "Add address"), and each follows the leader that it names. The npm candidates are probed before the build.

1. **The type of `serving.address`.** The record says `net.SocketAddress`. It cannot hold a pipe's path. Proposal: `Endpoint<A>` and `Serving<A>`, so the address is a `net.SocketAddress` for TCP and a `PipeAddress` for a pipe (.NET's `IConnectionListener.EndPoint`, typed by the endpoint) ([ADR 0003](./docs/adr/0003-an-endpoint-listens-and-gives-a-listener-that-never-ends-an-accepted-socket.md)).
2. **`address` on `PipeServer`.** Ezz: "Add address". `PipeServer.address` is the address of its endpoint, after Go's `Listener.Addr()`, since 663e84b0, so a `PipeEndpoint` meets `Endpoint`.
3. **`allowHalfOpen` is an option of `Server`, not of `TcpEndpoint`.** `Endpoint#listen(handler)` takes no options, so the serving sets `socket.allowHalfOpen = true` on each accepted socket before the handler (probe of 2026-11-28: a server that sets it after the accept answers after the client's end). Node.js has it as an option of `net.createServer`. ssh's `listen` and testing's `slowProxy` use it.
   Amended 2026-11-30 (#6078, decisions 156 and 157): `Endpoint#listen(handler, options?)` takes `pauseOnConnect` and `highWaterMark`, which a socket has only from its creation; `allowHalfOpen` stays on the socket ([ADR 0008](./docs/adr/0008-an-endpoint-takes-the-socket-options-that-exist-only-from-the-accept.md)).
4. **The serving ignores the `error` event of each accepted socket.** Each copy adds `socket.on('error', () => {})`, because a reset of the peer is normal in a test and an `error` with no listener ends the process. The handler still sees each error in its reads and writes, as a Go `Read` and `Write` return it. Proposal: yes.
5. **`serving.connections`.** docker's `fakeEngine` has `openConnections`, and `slowProxy` has `connections()`, which 3 database tests of testing read. Proposal: `connections`, the accepted sockets that are open now. Go httptest and Kestrel expose no count; Toxiproxy lists the connections of a proxy.
6. **docker's `allConnectionsClosed`.** It waits until each connection has closed, and the engine still listens. Proposal: no member; those tests call `shutdown(t.signal)`, which waits for the same thing and stops the accepts.
   Amended 2026-11-30 (#6078, decision 158): `shutdown(t.signal)` of an `HttpServing` ends each idle connection first, so it is not the same wait. docker's fake engine stays on its own `createServer`, with its `allConnectionsClosed`, since its tests need sockets with a high-water mark of one byte, which an `HttpServer` does not give (ADR 0008, decision 3).
7. **What `shutdown(signal)` gives after an abort.** Go's `Shutdown` returns the error of the context. Proposal: it closes the rest, then rejects with `signal.reason`, so a caller knows that the end was not graceful; this is also how `Command#run` of `@zukhruf/process` rejects at the abort of its signal.
8. **No fallback to `[::1]`.** httptest and nettest try `[::1]:0` when `127.0.0.1:0` fails. Proposal: no fallback; the default host is a ruling, and a caller gives `host: '::1'`.
9. **The type of `Handler`.** Proposal: `(socket: Socket) => void`, as the `connectionListener` of `net.createServer` and of `PipeEndpoint#listen`.
10. **`origin` only on TCP.** Proposal: `HttpServing<A>` has `origin` only when `A` is a `net.SocketAddress`, so a serving on a pipe has no URL to misuse (httptest's `URL`).
11. **`HttpServer` options.** Proposal: the options of `http.createServer` and `upgrade`. Go's `http.Server` has its fields; Node's `http.createServer(options)` has these.
12. **The call of the 106 importers changes.** The record of 2026-11-27 says "change one import, no alias"; the composable shape of 2026-11-28 changes the call too (see the table in [Serve HTTP](#serve-http)). Proposal: the later ruling, with no `start()` kept.
13. **npm candidates.** Probed on 2026-11-28: `stoppable` and `http-terminator` do part of the job and fail at the rest (see [Why not a package of npm](#why-not-a-package-of-npm) above), so the package tracks its sockets itself.

## Documentation

**Recipes**

- [Stand in for an HTTP API with a local server](./docs/recipes/stand-in-for-an-http-api.md)

**Decisions**

- [ADR 0001](./docs/adr/0001-a-base-package-above-pipes-owns-the-connections-that-a-server-accepts-and-testings-httpserver-converges-into-it.md): a base package above pipes owns the connections that a server accepts, and testing's HttpServer converges into it.
- [ADR 0002](./docs/adr/0002-the-name-is-net-after-go-net-and-node-net.md): the name is net, after Go net and Node net.
- [ADR 0003](./docs/adr/0003-an-endpoint-listens-and-gives-a-listener-that-never-ends-an-accepted-socket.md): an endpoint listens and gives a listener that never ends an accepted socket.
- [ADR 0004](./docs/adr/0004-a-server-is-a-value-and-serve-gives-a-serving-that-owns-each-socket-that-it-accepted.md): a server is a value, and serve gives a serving that owns each socket that it accepted.
- [ADR 0005](./docs/adr/0005-close-ends-each-accepted-socket-and-waits-for-its-close-and-shutdown-waits-for-the-sockets-until-its-signal-aborts.md): close ends each accepted socket and waits for its close, and shutdown waits for the sockets until its signal aborts.
- [ADR 0006](./docs/adr/0006-the-http-view-is-a-server-whose-handler-gives-each-socket-to-an-http-server.md): the HTTP view is a server whose handler gives each socket to an http.Server.
- [ADR 0007](./docs/adr/0007-the-tests-move-first-and-each-shipped-server-moves-when-close-or-shutdown-is-its-kind-of-end.md): the tests move first, and each shipped server moves when close or shutdown is its kind of end.
- [ADR 0008](./docs/adr/0008-an-endpoint-takes-the-socket-options-that-exist-only-from-the-accept.md): an endpoint takes the socket options that exist only from the accept.
- [ADR 0009](./docs/adr/0009-the-http-view-starts-nodes-check-of-the-timeouts-and-sets-the-socket-options-of-http-createserver.md): the HTTP view starts Node's check of the timeouts and sets the socket options of http.createServer.
