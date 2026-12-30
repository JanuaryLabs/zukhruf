# A GET or HEAD whose kept connection closes before the answer goes once more on a new connection

Tests changed on 2026-12-29 (#11961): "a GET on a new connection does not go again" and "a connection that the engine closes before its answer" were deleted. Both are back since 2026-12-30 (#11966), so each test that the Confirmation names exists.

Status: Accepted 2026-12-17 (backlog #9127).

Decision-makers: the zukhruf session of #9127 (2026-12-17), from Node's documentation of `request.reusedSocket`, the retry rule of Go's `net/http` (the transport of the Docker CLI and of the Go client of Moby), and the tests in Confirmation.

The client sends its requests over a keep-alive agent: after an answer, the connection stays open for the next request. Node documents a race on such a connection: "If the server closes the connection at the same time that the agent reuses it, the request may encounter an ECONNRESET error", and its example sends the request again when `req.reusedSocket` is true and the code is `ECONNRESET` ([`request.reusedSocket`](https://nodejs.org/api/http.html#requestreusedsocket)). The package did not: the request failed at once with a `ConnectionFailedError` ("Error during the connection to the engine at …", case (b) of [ADR 0011](./0011-only-a-failure-before-the-answer-is-a-connection-failure.md)). The `@deepagents/providers` tests failed on CI in about half of the runs of 2026-12-17 with exactly this error, `socket hang up` from Node's `socketCloseListener` (deepagents #9010).

A request that failed this way may have reached the engine: the client cannot tell a connection that the engine closed before it read the request from one that it closed after. Only a request that the engine may get twice with no change can go again.

## Decision

A request goes once more when each of these holds:

1. Its method is `GET` or `HEAD`, and its body is absent or a buffer, not a stream. These are the methods of the Engine API that Go's `net/http` sends again (`isReplayable` also has `OPTIONS` and `TRACE`, which the Engine API does not use).
2. The agent gave it a kept connection (`request.reusedSocket`).
3. It failed with `ECONNRESET` before any answer came.
4. Neither the caller's signal nor the disposal of the client aborted it. Node fails a request that the client destroys with `ECONNRESET` too, so without this rule an abort would send the request again.

The second request goes on a new connection of the dialer, from an agent that keeps no connection (`Transport.requestOnNewConnection`). It is never a kept connection, so it never goes a third time: its failure is the `ConnectionFailedError`, as before. A `POST`, a `PUT` and a `DELETE` never go again, and an attach or the start of an exec is a `POST`.

## Considered Options

- **Fail at once, as before.** A caller then sees a failure for a race of the transport that the engine never saw, and each caller would retry by itself, also the ones that must not.
- **Every method in RFC 9110's idempotent set (`PUT` and `DELETE` too).** Go's `net/http` does not send them again, and a second `DELETE` of a container that the first one removed answers 404, which the caller would read as a failure that did not happen.
- **Retry as Go does, as long as the connection was kept.** Go's `roundTrip` loops: each retry takes the connection that `getConn` gives, which can be another kept one. Each try then costs one more request when the engine closed all the idle connections at once. One try on a new connection reaches the same end, a new connection's failure is final, with at most one more request.
- **Retry each method when no byte of the request went out**, as Go does for its `nothingWrittenError`. Node writes the request to the socket at once and does not say whether the engine read any of it.

## Consequences

- A `GET` or `HEAD` that meets the race resolves with the answer of the new connection. The engine may get it twice.
- The first `GET` or `HEAD` of a client, such as the ping of `Docker.connect`, opens its connection, so it never goes again.
- A request that went again and failed again is a `ConnectionFailedError` with the `ECONNRESET` of the second connection.
- This supersedes in part the sentence of [ADR 0018](./0018-a-connect-to-a-unix-socket-whose-queue-is-full-connects-again-for-at-most-a-quarter-second.md) that "a request must never go twice": a `GET` or `HEAD` may, after a kept connection closed before its answer.
- Not covered: which of two causes closed the connection on CI (an idle close by the engine, or `@mswjs/interceptors` destroying the idle sockets of the process when its last interception closed) stays unproven (deepagents #9010). This rule serves both.

## Confirmation

- `src/connection.test.ts`, "a kept connection that the engine closes before its answer (the keep-alive race of Node)", on the fake engine of `src/testing/fake-engine.ts`, which closes the connection that the ping left idle when the first request comes on it:
  - "a GET goes again once, on a new connection, and resolves with the answer of that connection": failed before the change with `ConnectionFailedError` (`ECONNRESET`, from Node's `socketOnEnd`); passes after it, with `/info` twice on two connections.
  - "a POST does not go again": `volumes.create()` rejects with `ConnectionFailedError`, and the engine got one `POST /volumes/create` though it would answer a second one.
  - "a GET that the signal aborts on a kept connection does not go again": with rule 4 removed, Node created a second request (2 !== 1); with it, one.
  - "a GET on a new connection does not go again": a ping that the engine closes fails after one connection.
  - "a connection that the engine closes before its answer" now shows the `GET /info` twice, as each of its connections closes.
- A probe on Node 26.14.0: `request.destroy()` of a request on a kept connection, before the answer, emits `ECONNRESET` "socket hang up" with `reusedSocket` true.
- Go 1.26.10, `src/net/http/request.go:1534-1548` (`isReplayable`: `GET`, `HEAD`, `OPTIONS`, `TRACE` with no body or a `GetBody`) and `src/net/http/transport.go:818-863` (`shouldRetryRequest`: only on a reused connection; a request that is not replayable fails).
