# The end of the loop over requests() refuses each forward that still waits for it

Status: Accepted 2026-12-26 (backlog #4596).

Decision-makers: the main session of the debt and defect sweep of 2026-12-25, from the sources of the leaders and the runs below. The owner ruled "follow the leaders" on 2026-12-26.

`serverConn.requests()` gives the forwarding requests of a client to one loop of the host ([ADR 0011](./0011-the-package-has-a-server-as-go-and-rust-do.md)). A request can wait for the loop when the host leaves it: the client asked for two forwards, and the host took one. A request that came after the end of the loop was refused, but one that still waited never got an answer.

The silence costs the client more than the forward. The answers go out in the order of the requests (RFC 4254 §4), so it also holds back the answer to each later request. A client with keepalives then ends the connection.

What the leaders do with a forward that no one takes:

- **Go** gives the host a function for this. `ssh.DiscardRequests` refuses each request (`connection.go:90`), and the host starts it. A host that does not call it leaves the client with no answer (a probe on x/crypto v0.62.0). `NewServerConn` says that the requests "must be serviced, or the connection will hang" (`server.go:355`).
- **ssh2** refuses a forward when nothing listens for `'request'` (`server.js:1161`, `:1202` of 1.17.0).
- **gliderlabs/ssh, russh, Apache MINA, paramiko and asyncssh** have no loop that a host can leave. The return of a handler is the answer.

The lines of Go are those of golang/crypto 9fdfd382d.

## Decision

The end of the loop over `requests()` refuses each forward that still waits for the loop, as it refuses each later one. This is true for a `break`, for an error in the body, and for a `return()` before the first `next()`.

The result is the one of Go's `DiscardRequests`. That the server does it without a call is the choice of this package: the end of a `for await` loop is a fact that the server sees, and the end of a loop over a Go channel is not.

A forward that the loop took keeps its place: the host can answer it after the loop ended.

A client that left gets no answer. ssh2 would throw `Invalid Zlib instance` for a client with compression (`zlib.js:70-73`), and the end of a loop must not fail for a client that is gone. The host's own late `reject()` of a forward does nothing then either, where it threw. This decision leaves `accept()` as it was.

## Considered Options

- **Keep the silence.** A client with keepalives loses its connection, and a client with none believes that its forward works.
- **A function such as `DiscardRequests`, which the host calls.** A host that forgets it keeps the silence. No host leaves its loop and wants the client to wait.
- **The same rule for `channels()` and for `requests()` of a session.** They are silent in the same way. This decision is about the forwards of #4596; the two others are outside it.

## Consequences

A client that asked to exit when a forward fails now exits. The numbers are exit codes of `ssh` (OpenSSH 10.6p2).

| Client and host                                                                                | Before        | Now          |
| ---------------------------------------------------------------------------------------------- | ------------- | ------------ |
| Two `-R`, keepalives; the host takes one and leaves its loop                                   | 255           | 0, a warning |
| The same with no keepalives                                                                    | 0, no warning | 0, a warning |
| The same with no keepalives and `ExitOnForwardFailure=yes`                                     | 0, no warning | 255          |
| One `-R`, no keepalives, `ExitOnForwardFailure=yes`; the host ends its loop before it takes it | 0, no warning | 255          |

The two rows that go from 0 to 255 are the price. The forward was dead in both before, and the user asked `ssh` to exit in this case.

A host that never starts a loop still gives no answer: `ssh -R` with keepalives to such a host exits with 255, as before.

## Confirmation

- `src/server-channel-close.test.ts`: the end of a loop with forwards that wait, a `return()` before the first request, a forward that is answered after the loop ended, and a loop that outlives its client.
- `src/server.test.ts`: the end of a loop after a client of `ssh -C` left.
- 7 mutants of the new code, in memory, each turned a test red.
- The table comes from 27 runs of the real `ssh` on the code before this change and on this change. The other 23 rows are equal.
