# The HTTP view starts Node's check of the timeouts and sets the socket options of http.createServer

Status: Accepted 2026-12-28 (backlog #11692).

Decision-makers: Ezz, on 2026-12-28, for the three socket options: asked "Reverse your decision 158 (net ADR 0008) for noDelay, keepAlive and keepAliveInitialDelay on HttpServer's sockets?", he picked "Reverse it (Recommended)" over "Keep decision 158". The evidence he had: Node.js, Go and Kestrel turn Nagle's algorithm off for an HTTP server, and a probe on loopback measured no gain (40 small events arrived with a median delay of 0 ms and a maximum of 1 ms with and without `noDelay`). The zukhruf session of backlog #11692 decided the check of the timeouts, from the source of Node.js and the probe below, after Ezz wrote on the same day about the stop of a backend: "we need to keep in mind that we don't open space for hackers". Decision 158 of 2026-11-30 (`HttpServer` stays as it is) does not cover that check. Ezz also decided that the fix ships: asked on the same day whether the finished fix ships although no backend uses the package, he answered "if that is a bug then yes fix it if you already made the gix".

`HttpServerOptions` are the options of `http.createServer`. But `HttpServer` accepted `headersTimeout`, `requestTimeout`, `noDelay`, `keepAlive` and `keepAliveInitialDelay`, and they had no effect. Backlog #11692 found this while it planned a backend on the package. The backend then kept Node's own server ([nx ADR 0045](../../../nx/docs/adr/0045-a-backend-stops-through-shutdown-and-the-http-server-of-net-and-terminus-leaves.md)), and the defect stayed to be fixed.

A slow client can hold a connection of an HTTP server: it sends its request very slowly, or not at all. Node.js limits it with `headersTimeout` (60 s by default) and `requestTimeout` (300 s). A probe of 2026-12-28 (Node 26.15.0, `@zukhruf/net` 0.8.858) gave `{ headersTimeout: 1000, requestTimeout: 2000, connectionsCheckingInterval: 250 }` to both servers:

| The client sends          | `http.Server` that listens | `HttpServer` of `@zukhruf/net/http` |
| ------------------------- | -------------------------- | ----------------------------------- |
| headers that never finish | 408, closed after 1005 ms  | no answer, open after 4000 ms       |
| nothing                   | 408, closed after 1017 ms  | no answer, open after 4000 ms       |

Two facts of [`lib/internal/http/server.js`](https://github.com/nodejs/node/blob/v26.15.0/lib/internal/http/server.js) give the causes:

- **The check never starts.** `checkConnections` enforces both timeouts. `setupConnectionsTracking` (lines 631-642) makes the list of connections and starts the check as an interval. The constructor runs it only at the `listening` event: `this.on('listening', setupConnectionsTracking)` (line 680). The `http.Server` of the HTTP view gets each accepted socket by `emit('connection')` ([ADR 0006](./0006-the-http-view-is-a-server-whose-handler-gives-each-socket-to-an-http-server.md)), so it never listens.
- **The socket options have no effect.** The constructor gives `noDelay: options.noDelay ?? true`, `keepAlive` and `keepAliveInitialDelay` to its own `net.Server` (lines 663-668), which sets them at each accept. The endpoint accepts the sockets of the HTTP view, so they had Nagle's algorithm on. [ADR 0008](./0008-an-endpoint-takes-the-socket-options-that-exist-only-from-the-accept.md), decision 3, recorded this as a limit. It is a defect: with Nagle's algorithm on, the second small write of a response waited about 41 ms for the acknowledgement of the first (probe of 2026-12-28, Linux 6.18, loopback), and 0.1 ms with it off.

## Decision

1. The HTTP view emits `listening` on its `http.Server` before the endpoint listens. Node's own listener then starts the check. It must run before the first accepted socket, because the parser of a connection gets the list at the `connection` event (line 816), and a connection from before the list is never in it.
2. The HTTP view calls `close()` of its `http.Server` when the serving has ended: after `close()`, after `shutdown()`, after the disposal, and when `serve()` rejects. `http.Server.close()` clears the interval (lines 644-647 and 691-695), and it accepts a server that does not listen.
3. The check runs until the end of a shutdown, not until its start. A slow request thus cannot hold a shutdown longer than `requestTimeout`. A `http.Server` that listens stops its check at the start of its `close()`.
4. The HTTP view sets `noDelay` (default true, as `http.createServer`), `keepAlive` and `keepAliveInitialDelay` on each accepted socket, with `setNoDelay` and `setKeepAlive`. Both work after the accept, so `Endpoint` and `Server` do not change. A pipe has neither option, and Node.js ignores both calls on it.
5. `highWaterMark` and `allowHalfOpen: true` still have no effect, as ADR 0008, decision 3, says. `keepAliveTimeout` stays `0` unless the options set it (ADR 0006, #7431).

## Considered Options

- **Timers of our own for each accepted socket.** They would copy Node's check, and its parser knows when the headers and the request end. The copy would then drift from Node.js.
- **`http.Server.setTimeout()` or `socket.setTimeout()`.** Both are public, but they limit the time with no activity. A client that sends one byte before each limit holds its connection forever.
- **A `listen()` of the inner `http.Server`, on a port or a pipe that no client knows.** It is public and it emits `listening`, but it opens a second address only for a side effect.
- **A public function of Node.js that starts the check.** There is none in 26.15.0: `setupConnectionsTracking` is not exported, and its one caller is the `listening` event.
- **An `emit('listening')` on the inner `http.Server`.** This option was selected. ADR 0006 did not use it to get `closeAllConnections()`, because it is an event that did not happen. The HTTP view still ends its sockets itself. For the check there is no other way that uses Node's own code, and the serving does listen, through its endpoint.

## Consequences

- With Node's defaults, a client that does not finish its headers gets 408 after 60 s to 90 s, because the check runs each 30 s (`connectionsCheckingInterval`). This includes a client that connects and sends nothing.
- A connection that is idle after a request stays open, and so does an upgraded one: the check counts only a request that has begun, or a connection that has sent none yet.
- Node.js documents `emit('connection')` for its users, but not `emit('listening')`. When a Node.js release changes this wiring, the timeouts stop with no error. Only the tests below show it.

## Confirmation

- `packages/net/src/http/http-server.test.ts`, on Node 26.15.0. Each test ran against the code before the change, in memory (write-test `mutate.mjs`, 2026-12-28). These failed there: the three slow clients (headers, nothing, a body), "a shutdown resolves once requestTimeout passes for a request whose body never finishes", the second small write with the default options, and the keep-alive probe after 1 minute.
- The tests of the end of the check ("after a close, …", "after a shutdown, …", "after a serve that fails, …") pass before the change, because no check ran. They read the memory: Node's interval does not keep the process open, but it holds the `http.Server` and its handler. Mutations: each of the three calls of the end dropped, CAUGHT; the end of the check moved to the start of the shutdown, CAUGHT.
- Other mutations: `noDelay` always true CAUGHT, `keepAlive` always true CAUGHT, `keepAliveInitialDelay` dropped CAUGHT.
- The tests of the socket options read what Linux does (the delay of an acknowledgement, `/proc/net/tcp`), because Node.js has no public way to read these options. They skip on other systems.
- Probe of 2026-12-28 with `{ headersTimeout: 200, requestTimeout: 300, connectionsCheckingInterval: 50 }`: a connection that is idle after a request, and an upgraded one, were open after 2 s.
