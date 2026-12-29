# The interceptions of a process share one msw network over the socket interceptor, and each connection to an address that is not a loopback address fails

Tests changed on 2026-12-29 (#11961): the tests of a request on a raw TCP socket, of a request of npm undici, of a Postgres database, and of a testbed server beside an interception of another test are deleted. The other tests that this record names stay.

Status: Accepted 2026-11-24 (backlog #4881, #5492).

Amended on 2026-12-05 (#7229) for the ports of the testbed. The guard also passes each `host:port` where a `DockerTestbed` of the process had the engine publish a server's port, since a test on an SSH engine reaches its database at the address of the engine host ([ADR 0049](./0049-on-an-ssh-engine-a-test-reaches-a-published-port-directly-at-the-address-of-the-engine-host-not-through-an-ssh-channel.md)). Each other port of that address, and each other address that is not a loopback address, still fails (amendment of 2026-12-05 below).

Amended on 2026-12-06 (#7333) for the requests of a test with no interception. A request from a context that opened no interception to such a `host:port` passes by the interceptions unrecorded, as a request to a loopback host does since #7116, so a test that opens no interception reaches the servers of its testbed on an SSH engine as on a local one (amendment of 2026-12-06 below).

Amended on 2026-12-06 (#7229 step c) for the engine's SSH endpoint. The guard also passes each `host:port` where the SSH connections of the process connect to the host of the SSH engine of a `DockerTestbed`: the address of the HostName and the Port that ssh -G gives (the first jump host for a ProxyJump), which the testbed records before its client connects (`engineEndpoints` beside `publishedPorts`). It is the traffic of the package's own engine, as the Engine API over the socket of a local engine, which is no TCP connection, or over the run's `docker.sock` before the global setup went (#5555): with each test process a run of its own, its Docker client and its `DockerHost` reach an SSH engine over SSH connections of their own (ADR 0050), and the guard refused them while an interception was open (`NetConnectNotAllowedError` for `100.117.62.64:22` on devbox). A host name with several addresses still fails, as for a published port: Node checks the block list before the first `connectionAttempt`.

Decision-makers: the zukhruf session mutex-07, which decided from the evidence; and Ezz, who chose on two splits: the design, one network and a block of each address that is not a loopback address ("Own network + block"), and what `requests` records when two interceptions are open ("Every open one records all").

An interception was an msw `setupServer` with `listen({ onUnhandledFrame: 'error' })` ([ADR 0010](./0010-the-msw-area-is-always-strict-and-records-each-request.md)). It promised to fail each request that no handler answers. On msw 3.0.7 and `@mswjs/interceptors` 0.45.12, measured on Node 26.13.0 on 2026-11-24, requests reached the network in these cases:

- `setupServer` uses `ClientRequestInterceptor`, `XMLHttpRequestInterceptor` and `FetchInterceptor`. A request of npm undici 7.30.2 (`undici.request`) and an HTTP request on a raw `node:net` socket do not go through them. They reached the real host, also with a handler for the URL, and `requests` did not record them (#4881).
- A raw socket that reads first, and a request that the interceptor cannot parse, pass through to the real host (#4881).
- A `fetch` that starts in the same turn as the disposal passes through (upstream `@mswjs/interceptors` #880).
- `setupServer` keeps its interceptors and its network source at module level (`msw/lib/node/index.js`, `defaultInterceptors`, `defaultNetworkOptions`). Each `listen()` takes the source from the server before it, so only the newest open interception asks its handlers. Each `close()` disposes the interceptors of every server, so the other open interceptions stop: their requests reach the network (#5492; upstream msw #1283).

deepagents met the first case in #3467: a test made 34 real TLS connections to `api.anthropic.com`.

## Decision

Two parts make each interception strict again:

1. **One msw network for the process, over the socket interceptor.** The first interception builds an msw network with `defineNetwork` of `msw/experimental`. Its source is an `InterceptorSource` over a new `HttpRequestInterceptor` of `@mswjs/interceptors/http` and the shared `WebSocketInterceptor` (`Interceptor.singleton`: a second instance fails with "Failed to replace a global value at "WebSocket": already replaced"). `HttpRequestInterceptor` patches `node:net`, so it sees `fetch`, `http.request`, undici and a raw socket. The network asks the handlers of each open interception, the newest interception first, and then fails the request with the `error` strategy. The network listens while one interception or more is open. The decision named a network for each interception. Two strict networks on one socket interceptor each fail what only the other handles: the first test of #5492 for two open interceptions failed with the msw error. Thus the interceptions share the one network, and each interception owns its handlers.
2. **A guard on each new socket.** The first interception subscribes to the `net.client.socket` channel of `node:diagnostics_channel`, for the life of the process. The subscriber sets `socket.blockList` to a `net.BlockList` of each address that is not a loopback address: IPv4 outside `127.0.0.0/8`, and IPv6 `2000::/3` and `fc00::/7`. (`::/0` also holds each IPv4 address.) Node then fails the connection with `ERR_IP_BLOCKED` before it calls `connect` (`lib/net.js`, `internalConnect`), so no byte leaves. The interception records each refused `address:port` from the `connectionAttempt` and `connectionAttemptFailed` events of the socket, and `cleanup()` rejects with `NetConnectNotAllowedError` (code `ENETUNREACH`, message `Disallowed net connect for "<address>:<port>"`), after it closed the interception. nock 15 has the same class name and code (nock 15.0.6, `dist/lib/handle-request.js:96-102`). Its message is not the same: it is `Nock: Disallowed net connect for "${host}${path}"`, with the prefix "Nock: " and the path of the request, and it names one host. The message of the interception names each refused `address:port`, with ", " between them.

`server` is the handlers and the events of the interception: `use`, `resetHandlers`, `restoreHandlers`, `listHandlers` and `events` of an msw network (type `MswServer`). It is no longer a `SetupServer`.

## Considered Options

- **A network for each interception, with no guard.** It fixes undici and raw sockets. A read-first socket, a parse error and a request in the same turn as the disposal still pass through.
- **The guard only.** It stops each connection to a real host. undici and raw sockets still skip the handlers, so a mock for them does not answer, and `requests` does not record them. #5492 stays.
- **An undici dispatcher with a lookup that always fails, as deepagents did for #3467.** It covers only `fetch` and undici, not `http.request` or a raw socket. It also needs the private `Symbol.for('undici.globalDispatcher.1')`.
- **`socket.destroy(err)` in the `net.client.socket` subscriber.** Measured: `fetch` and `net.connect` still connect.
- **A `connectionAttempt` listener that destroys the socket.** Node 26.13.0 then fails with a `TypeError` in `internalConnect` (`node:net:1449`).
- **A block of loopback addresses too.** The mock lookup of msw returns `127.0.0.1`, so each mock would fail.

## Consequences

- msw `^3.0.7` and `@mswjs/interceptors` `^0.45.12` are optional peer dependencies and development dependencies. `msw/experimental` is an experimental API of msw.
- From the first interception on, each connection of the process to an address that is not a loopback address fails, also after the disposal. A test that needs a real host runs in another process. node:test runs each test file in its own process. A mock for a URL with a public IP address as its host fails too. Loopback connections stay allowed, so a passthrough to a local server works. A test process of a run reaches an SSH engine through a Unix socket and a loopback forward ([ADR 0024](./0024-a-run-holds-one-ssh-connection-to-an-ssh-engine-and-its-test-processes-reach-the-engine-host-through-it.md)). A `DockerTestbed` outside a run opens its own SSH connection to the engine host, and that connection fails when an interception started before it in the same process.
- Node documents `blockList` only as an option of `new net.Socket()` and `net.connect()`. The guard sets the property after the constructor, as the constructor does.
- `HttpRequestInterceptor` also sees connections that are not HTTP, such as a database client. It passes them through, as the TCP and TLS tests of [ADR 0028](./0028-an-interceptions-disposal-waits-until-the-client-has-closed-each-connection-that-the-server-closed.md) show.
- A refused connection that starts in the same turn as the disposal fails, but the disposal does not name it: the interception is closed when the connection starts.
- Accepted 2026-11-24: each open interception records each request of the process in `requests`, in the order of arrival, and gets each event of the network in `server.events`. The reason is the event model of msw. An msw network has one `events` emitter, and it sends each event of each frame to that emitter (msw 3.0.7, `lib/_chunks/interceptor-source.js:207`, `:252-261`). The emitter calls each listener of the event (rettime 0.11.12, `build/index.mjs:146-164`). With one network for the process, each open interception is a listener of that network, so `requests` agrees with `server.events`. Before this record, only the newest open interception recorded a request. With one open interception, nothing changes.

## Confirmation

- Each leak of the context failed before commit c06d5833 and passes after it: a request of npm undici, an HTTP request on a raw `node:net` socket, a raw socket that reads first, a request that the interceptor cannot parse, a `fetch` in the same turn as the disposal, and the disposal of one interception that stopped the other open interceptions (#5492). The two #5492 tests failed in the tree. The other cases failed as probes of the same scenarios on the code before the commit.
- In the tests of the commit, a mutation of each claim made its test fail.
- The block is what the top HTTP mock libraries do. nock 15 has `disableNetConnect()`, and `enableNetConnect('127.0.0.1')` to allow only local connections (README of nock 15.0.6, lines 1131-1182). It fails such a request with `NetConnectNotAllowedError`, code `ENETUNREACH` (`dist/lib/handle-request.js:91-102`). The `MockAgent` of undici has `disableNetConnect()` and `enableNetConnect()` (undici 7.30.2, `lib/mock/mock-agent.js:107-123`). It fails such a request with `MockNotMatchedError` (`lib/mock/mock-utils.js:411`, `:416`).
- What `requests` records with two open interceptions follows the event model of msw. An msw network sends each event of each frame to its one `events` emitter (msw 3.0.7, `lib/_chunks/interceptor-source.js:207`, `:252-261`), and the emitter calls each listener of the event (rettime 0.11.12, `build/index.mjs:146-164`).

## Amendment, 2026-11-24 (backlog #5555)

Decision-makers: the zukhruf session mutex-07, which decided from the evidence; and Ezz, who chose on the split that no top performer settles, what to do with an HTTP request over a Unix socket ("Pass through localhost:80").

The socket interceptor also takes the IPC of the process. The Docker client of the fixtures sends HTTP to the engine over a Unix socket (desktop-linux: `docker.sock`; an SSH engine: `/tmp/zukhruf-testing-<run>/docker.sock`). With an interception open, the network failed that request with the strict error on `GET http://localhost/_ping`, so a test that opened an interception and then acquired a Postgres or SQL Server database failed. The facts, on `@mswjs/interceptors` 0.45.12 and msw 3.0.7:

- The socket interceptor patches path connections too (`lib/node/net-D5G58O2w.js:15-17`, the patch at `:1527-1650`). Its README says "every outgoing TCP and TLS connection" (`README.md:99`).
- It gives a path connection the URL `http://localhost/` (`connectionOptionsToUrl`, `source-CWx94f2E.js:155-165`).
- `HttpRequestInterceptor` takes no options, and its predicate is fixed (`lib/node/interceptors/http/index.js:11-25`). The ways to skip a connection are private: `kPatched` (`net-D5G58O2w.js:154`, `:1536`), `__MSW_INTERNAL_CONNECTION_CONTEXT` (`:1537`), and `runAsInternalConnection`, which the package does not export.
- nock 15.0.6 intercepts IPC too (`dist/lib/interceptors/builtin.js:6-10`, `dist/lib/handle-request.js:7-93`). No top performer leaves IPC out.
- 0.8.83 passed only by chance. `@zukhruf/docker` imports `request` as a named binding (`packages/docker/src/transport.ts:1-7`), and `ClientRequestInterceptor` never patched that binding (`interceptors/ClientRequest/index.js:27`, `:31-60`).

### Decision

The network has its own handler `http.all('http://localhost/*', () => passthrough())`, first in its list, before the handlers of the open interceptions. Thus each HTTP request to the origin `http://localhost` (port 80 only) passes through to its socket, and a handler of a test does not take it. The network does not send the events of a request to that origin to the open interceptions, so `requests` does not record it and `server.events` does not emit it. The design uses only the public API of msw.

### Considered Options

- **A `connection` listener placed before the listener of the HTTP source, which passes path connections through.** The test "an HTTP request on a raw TCP socket that no handler answers fails with the msw error" then hung: rettime awaits each listener in turn (rettime, `build/index.mjs:172-186`), and a write in the same turn as the connection is lost (`net-D5G58O2w.js:604-608`).
- **A wrapper around the listener of the HTTP source.** The listener is internal to `InterceptorSource`, so the wrapper depends on its order and shape.
- **Wait for upstream to leave IPC out, or to give the interceptor a predicate.** The fixtures stay broken until then, and nock shows that IPC interception is a choice, not a defect.
- **The private symbols (`kPatched`, `__MSW_INTERNAL_CONNECTION_CONTEXT`).** They can change in any release of `@mswjs/interceptors`.

### Consequences

- A request of a test to `http://localhost` on port 80 over TCP, which no handler answers, passes through and usually fails with `ECONNREFUSED`, not with the strict error. A local test server listens on a random port, and a request to another port of `localhost` still fails with the strict error.
- A handler of a test for `http://localhost/*` (port 80) gets no request.
- An HTTP request over a Windows named pipe gets the same URL, so it passes through too.

### Confirmation

- Red before the change, on the code of HEAD 82482fa9: "an HTTP request over a Unix socket or a Windows named pipe reaches its server, and requests does not record it, since the interception owns the network and not the IPC of the process" and "a Postgres database of the package is acquired and answers a query while an interception is open, so the engine requests of the fixtures pass by the interception" failed with `[MSW] Cannot bypass a request when using the "error" strategy` on `GET http://localhost/_ping`. Green after it, with each other test of `msw.integration.test.ts`, also the raw TCP test above.
- Mutations, each in memory with the `mutate.mjs` of write-test: no passthrough handler made the Unix socket test and the Postgres test fail; no filter of the events made the Unix socket test fail (`requests` held the request); a passthrough of each port of `localhost` made "a request to a localhost port that no handler answers still rejects with the msw error, since only the origin of the IPC requests passes through" fail. All three CAUGHT.
- With the handler and the filter, a Postgres fixture came up in about 8 s with an interception open. Without the filter, `requests` held 25 Docker requests.

## Amendment, 2026-12-01 (backlog #6881)

Since ADR 0026 of `@zukhruf/nx`, the test runner runs the tests of a file at the same time. Two tests that each open an interception then share the one network of this ADR: on 2026-12-01, test A's `fetch` got the answer of test B's handler, and the `requests` of each held both requests. agent-backlog's `openrouter-embedding-model.test.ts` failed 6 of 9 tests this way, and passed when its tests ran one at a time.

An interception now answers and records only the requests of the async context that opened it. `intercept()` adds the interception to an `AsyncLocalStorage` store with `enterWith`, so the rest of the test, and each context that the test starts after the call, carries it. A probe on Node 26.13.1 showed that msw runs the handlers and emits the events of a request in the async context of its `fetch`. The network then decides by the store of the request:

| Store of the request's context                                                                   | Answer and record                                                                        |
| ------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------- |
| None: the context was made before any interception, such as a server that the test started first | Each open interception, the newer one first, as before                                   |
| Interceptions of its own, some of them open                                                      | Only those open ones, the newer one first                                                |
| Interceptions of its own, all of them closed                                                     | None: the request passes through, as it does once no interception of the process is open |

Ezz's choice "Every open one records all" still holds for the interceptions that one test opens, such as the interception of a helper and the interception of the test. Ezz chose the change of scope on 2026-12-01 ("Fix Msw now"). The tests of `src/msw/msw.integration.test.ts` that start with "two tests that run at the same time" confirm it, with the tests of a closed neighbour and of a context made before the interception.

## Amendment, 2026-12-03 (backlog #7116)

Decision-makers: the elt session that found the failure, which Ezz gave #7116 on 2026-12-03; it chose the rule from the git grep below and the #6881 case.

The first row of the table above gave a request from a context with no store every open interception. A test that opens no interception has no store either. On 2026-12-03, in elt's `listing-reader.test.ts`, such a test requested its own `HttpServer` at `http://127.0.0.1:<port>` while a test beside it had an interception open. The network failed the request with the strict error ("Cannot bypass a request when using the "error" strategy"). The test then waited for its server forever, and the elt Linux CI job ran to GitHub's 6-hour limit (elt #6924). A wildcard handler of the other test, such as `http.get('*/robots.txt', ...)`, would also answer and record the request.

### Decision

A request from a context with no store, to a loopback host (`localhost`, `127.0.0.0/8` or `::1`), passes through before the handlers of every interception. No interception records it, and `server.events` does not emit it. The passthrough handler of the IPC origin now does both jobs: it passes each request that passes by the interceptions (`passesBy` in `src/msw/msw.ts`).

| Store of the request's context | Answer and record                                                                                    |
| ------------------------------ | ---------------------------------------------------------------------------------------------------- |
| None, to a loopback host       | None: the request passes through                                                                     |
| None, to any other host        | Each open interception, the newer one first, as before. A request to a real host fails by the guard. |

The two rows of a context with interceptions of its own do not change.

### Consequences

- A test that opens no interception reaches its own local server while other tests have interceptions open.
- A server that a test started before its interception, and that requests a loopback URL, reaches it without a handler. No interception records the request.
- The "context made before the interception" case of #6881 keeps working for each host that is not a loopback host.
- No msw handler for a `localhost` or `127.0.0.1` URL exists in zukhruf, elt or context-compiler (git grep, 2026-12-03), so no consumer loses an answer.

### Confirmation

- "a test that opens no interception gets the answer of its own local server while a test that runs beside it has an interception open, and the other test records nothing" passes. With the loopback rule removed in memory, it fails twice: the request got `intercepted`, the answer of the other test's handler, and the other test's `requests` held it.
- "a request from a context made before the interception, such as a client started earlier, gets the answer of the open interception, and requests records it" still passes.

## Amendment, 2026-12-05 (backlog #7229)

Decision-makers: Ezz, who chose the rule on 2026-12-05 ~23:45 ("also passes each exact host:port that this process's own testbed published"); the implementing session of #7229 chose the mechanism from Node's source.

Since [ADR 0049](./0049-on-an-ssh-engine-a-test-reaches-a-published-port-directly-at-the-address-of-the-engine-host-not-through-an-ssh-channel.md), a test on an SSH engine reaches its server at the address of the engine host, such as 100.117.62.64 for devbox, and not on a loopback forward. The guard refused that address: on devbox, "a Postgres database of the package is acquired and answers a query while an interception is open…" failed with `NetConnectNotAllowedError: Disallowed net connect for "100.117.62.64:32771"`, and so did elt's tests that open an interception and acquire a database.

### Decision

The docker area records each `host:port` where the engine published the port of a server of a testbed of the process (`src/docker/published-ports.ts`): a `DedicatedServer`'s from the read of its port, before its wait, until its removal; a `SharedServer`'s for the life of the process. The file imports nothing but `node:net`, so the msw area reads it without the Docker code. The guard's `connectionAttempt` listener lets a connection to such a `host:port` through: it removes the socket's block list. Node emits `connectionAttempt` for a connection to one address before it checks the block list (`lib/net.js`, `internalConnect`, Node 26.13.1); for a host name with several addresses it checks the block list first (`internalConnectMultiple`), so the port passes when the client names the address, as the testbed's `host` and each connection string do. Each other port of that address, and each port after the removal of its dedicated server, fails as before, and the disposal names it. No caller changes: the rule "the test servers of the process pass, the network fails" stays.

### Considered Options

- **A loopback forward of each port, as before ADR 0049.** It is the SSH channel that ADR 0049 removed.
- **Pass each port of the engine host's address.** Every other server on that host, such as a database of another project, would then pass. Ezz chose the exact `host:port`.
- **A `net.BlockList` without the address.** A block list holds addresses, not ports.

### Consequences

- A test that opens an interception and then acquires a database, or serves a container and connects to it, works on an SSH engine as on a local one.
- A request over HTTP to such a port from a context that opened no interception still goes to the handlers of the open interceptions, where a request to a loopback host passes by them (amendment of 2026-12-03): the guard passes the socket, the network does not see the address.
- A testbed of another copy of the package in the same process records its ports in its own copy of the file.

### Confirmation

- `src/msw/msw.integration.test.ts`, "while an interception is open, a connection to the host and port of a dedicated server of the testbed of the process gets through, also from its wait, and a connection to another port of that host, or to its port after its disposal, fails with ERR_IP_BLOCKED, and the disposal names both", and "a Postgres database of the package is acquired and answers a query while an interception is open…", green on devbox; on an engine that publishes on 127.0.0.1 the first is skipped, as the guard passes each loopback port.
- Mutations in memory (write-test `mutate.mjs`, DOCKER_CONTEXT=devbox), each CAUGHT: the guard passes no published port; the record keeps the address and not the port; a dedicated server's port stays after its removal; the testbed records the port after the wait; `reuse()` records no port.

## Amendment, 2026-12-06 (backlog #7333)

Decision-makers: the zukhruf session mutex-99, which chose parity with the loopback rule of #7116 and no new rule a caller sees.

On a local engine, the testbed publishes each server on 127.0.0.1, so a request over HTTP from a test that opened no interception passes by the interceptions of the tests beside it (amendment of 2026-12-03). On an SSH engine, the server answers at the address of the engine host (amendment of 2026-12-05), which is not a loopback address. Such a request then went to the handlers of every open interception, as its second consequence says: on devbox, a test that opened none and fetched `http://100.117.62.64:<port>/v2/` of its testbed's `registry:2` got the answer of the other test's `*/v2/` handler, and the other test's `requests` held the request. A test that passed on a local engine thus failed on an SSH engine.

### Decision

`passesBy` in `src/msw/msw.ts` treats a `host:port` of `src/docker/published-ports.ts` as it treats a loopback host: a request from a context with no store, whose URL names an IP address and a port that a testbed of this process published, passes through before the handlers of every interception, and no interception records it. A URL with no port does not match, since the testbed has the engine choose each published port. A host name that is not `localhost` never matches either: the record holds addresses, as the testbed names each server by its address.

| Store of the request's context                  | Answer and record                                                                                    |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| None, to a loopback host                        | None: the request passes through                                                                     |
| None, to a published `host:port` of the testbed | None: the request passes through                                                                     |
| None, to any other host                         | Each open interception, the newer one first, as before. A request to a real host fails by the guard. |

The rows of a context with interceptions of its own do not change: a test that opens an interception still needs a handler, such as a passthrough, for its testbed's server, on either engine.

### Consequences

- The second consequence of the amendment of 2026-12-05 no longer holds: a request over HTTP to a published port from a context that opened no interception passes by the interceptions.
- Another port of the engine host's address, and the port of a dedicated server after its removal, still go to the handlers of the open interceptions, and the guard still fails the connection.

### Confirmation

- `src/msw/msw.integration.test.ts`, "a test that opens no interception gets the answer of a server of its testbed at its published host and port while a test that runs beside it has an interception open, and that test gets the answer of its handler for the same URL and records only its own request, on an SSH engine as on a local one". Red on devbox on the code before the change (2026-12-06): the test without an interception got `{ intercepted: true }` from the other test's handler, and the other test's `requests` held both requests. Green after it, with the other 43 tests of the file on devbox.
- Mutations of `passesBy` on devbox, each CAUGHT by that test: no published-port rule; a published port that passes also from a context with interceptions of its own (the other test then got the registry's `{}`); the record asked for the port plus one. Without the check that the host is an IP address, the record throws `ERR_INVALID_ADDRESS` for a host name, and "a request from a context made before the interception…" fails.
