# An endpoint takes the socket options that exist only from the accept

Changed in part on 2026-12-28 (#11692), decision 3: `HttpServer` sets `noDelay` (default true), `keepAlive` and `keepAliveInitialDelay` on each accepted socket. `highWaterMark` and `allowHalfOpen: true` still have no effect ([ADR 0009](./0009-the-http-view-starts-nodes-check-of-the-timeouts-and-sets-the-socket-options-of-http-createserver.md)).

Status: Accepted 2026-11-30 (backlog #6078).

Decision-makers: Ezz, on 2026-11-30, gave his go on `pauseOnConnect` as an option of `Server` (decision 156 on #6078), and then on `highWaterMark` beside it (decision 157). On the same day he ruled that `HttpServer` stays as it is (decision 158). The zukhruf session of #6078 measured each gap below.

`Server` set its one option, `allowHalfOpen`, on each socket after the accept, because `Endpoint#listen(handler)` took no options (README, "Decided in the review", item 3). Two options of `net.createServer` cannot be set that way:

- **`pauseOnConnect`.** A socket that `net.Server` accepts starts to read at once. A handler that gives the socket to a child process as its stdin, after an async step, loses the client's first bytes to the parent. The `sshd.ts` of ssh does this: `Command.start({ stdin: socket, stdout: socket })` of `@zukhruf/process` is async. A probe on Node.js 26.13.1 (`~/.claude/scratch/6078-pause/probe-async.mjs`) sends `banner\n` to a server that starts `head -c 7` with the socket as its stdin 20 ms after the accept. The child read `''` 5 times of 5 by default, `''` 5 times of 5 with `socket.pause()` in the handler, and `'banner\n'` 5 times of 5 only with `createServer({ pauseOnConnect: true })`. Node's documentation gives the option this purpose: "This allows connections to be passed between processes without any data being read by the original process" ([net.createServer](https://nodejs.org/api/net.html#netcreateserveroptions-connectionlistener)).
- **`highWaterMark`.** A stream has its high-water marks from its construction. `net.Server` gives its `highWaterMark` to each `net.Socket` that it makes at the accept, and no setter changes `readableHighWaterMark` later.

`HttpServer` of `./http` gives each socket of its `Server` to an `http.Server` with `emit('connection')`. `http.Server` gives its own `net.Server` `allowHalfOpen: true`, `noDelay: options.noDelay ?? true`, `keepAlive`, `keepAliveInitialDelay` and `highWaterMark` (Node.js `lib/_http_server.js`, the `Server` constructor), and `net.Server` applies them at each accept. A socket that comes by `emit('connection')` gets none of them. A probe of main on Node.js 26.13.1 (`~/.claude/scratch/6078-pause/http-options.mts`) serves one handler with `{ highWaterMark: 1, keepAlive: true }`. The socket of `node:http` has `readableHighWaterMark` 1, `allowHalfOpen` true, `noDelay` true and `keepAlive` true. The socket of `HttpServer` has 65536, false, false and false.

## Decision

1. `Endpoint<A>.listen(handler, options?)` takes `ListenOptions { pauseOnConnect?, highWaterMark? }`, the options of `net.createServer` that a socket has from its creation. `TcpEndpoint` gives both to `net.createServer`. `PipeEndpoint` of `@zukhruf/pipes` does the same with its own `PipeListenOptions`, since pipes does not depend on net and meets `Endpoint` by its shape (ADR 0003, decision 6). The options are optional, so a direct caller of an endpoint keeps Node's defaults.
2. `ServerOptions` extends `ListenOptions`. `Server#serve` gives `pauseOnConnect` and `highWaterMark` to `endpoint.listen`, and keeps setting `allowHalfOpen` on each socket, which works after the accept. Each default is Node's: `pauseOnConnect` false, and the default high-water mark of a stream.
3. `HttpServer` does not change (Ezz, decision 158). Its sockets keep the defaults of the endpoint's `net.createServer`, so the options of `http.createServer` that `net.Server` applies at the accept (`highWaterMark`, `noDelay`, `keepAlive`, `keepAliveInitialDelay`, and `allowHalfOpen: true`) have no effect on them. The README says so.

## Considered Options

- **`socket.pause()` in the handler.** It runs after the accept, when the socket already reads. The probe above: the child read `''` 5 times of 5.
- **An option of `TcpEndpoint` only.** A `PipeEndpoint` would then need its own, and a server could not ask each endpoint for the same accept. The option says how a socket is accepted, which each endpoint does.
- **No option, as Go.** Go's `net.Conn` reads nothing until its caller calls `Read`, and .NET's `Socket` the same, so a connection given to another process loses no bytes and neither needs the option. A Node.js socket reads from its creation unless `pauseOnConnect` stops it, so Node needs it.

- **`HttpServer` gives each socket what `http.Server` gives its own `net.Server`** (`allowHalfOpen: true`, `highWaterMark`, `noDelay`, keep-alive), so its sockets are as those of `node:http`. Ezz ruled against it on 2026-11-30 (decision 158).

## Consequences

- The `sshd.ts` of ssh moves onto `Server` with `pauseOnConnect: true` next (ADR 0007).
- docker's fake engine keeps its own `createServer({ highWaterMark: 1 })`, since an `HttpServer` does not give its sockets that mark (decision 3, net ADR 0007).

## Confirmation

- `packages/net/src/server.test.ts`: "with pauseOnConnect, a child process that gets the socket after an async step reads the first bytes of the client" and "highWaterMark is the readable and writable high-water mark of each accepted socket", on a `TcpEndpoint`. Mutations in memory (write-test `mutate.mjs`, 2026-11-30): `TcpEndpoint` drops `pauseOnConnect` CAUGHT (`'' !== 'banner\n'`), `Server` drops it CAUGHT, `TcpEndpoint` drops `highWaterMark` CAUGHT (`[65536, 65536]`), `Server` drops it CAUGHT.
- `packages/pipes/src/listen.test.ts`, "the options of listen": the same two claims on `PipeEndpoint.listen`. `PipeEndpoint` drops `pauseOnConnect` CAUGHT, drops `highWaterMark` CAUGHT.
