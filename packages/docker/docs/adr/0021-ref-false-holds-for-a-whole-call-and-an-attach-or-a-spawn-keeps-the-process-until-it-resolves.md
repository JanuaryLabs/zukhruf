# ref: false holds for a whole call, and an attach or a spawn keeps the process until it resolves

Tests changed on 2026-12-29 (#11961, #9631): two tests of `src/ref.test.ts` stay: `container.remove({ ref: false })`, and a call without `ref` on the kept connection of a call with `ref: false`. The tests of `attach({ ref: false })` and `spawn({ ref: false })` are now in `packages/docker-tests/src/attach.test.ts`.

Status: Accepted 2026-12-22 (backlog #9633, #9158).

Decision-makers: Ezz (2026-12-22) for `ref: false` on every call. The rule for the time before an `attach()` or a `spawn()` resolves is what these calls did before, and comes from the tests in Confirmation.

A request in flight keeps a Node process running. For most calls that is right: the caller waits for the answer. But a client also sends requests that nobody waits for, such as the removal of a container in the background. When the engine stops answering, such a request holds a process that has nothing else to do, and the process never exits (#9633). In a probe of #9158, a proxy delayed the answer to a background `DELETE` of @zukhruf/testing by 12 s, and the test process ran for 11.9 s after its last test.

Only `attach()` and `spawn()` had `ref: false`. It took effect at the answer, so an engine that gave no answer held the process there too, and so did the inspect of the exit code of a `spawn()`.

## Decision

1. Each call that sends requests takes `RequestOptions`: `CancelOptions` with `ref?: boolean`. `CancelOptions` stays for a wait that is not a request, and for `Docker.connect()`.
2. With `ref: false`, no request of the call keeps the process running, from its send to the end of its answer: also the later requests, such as the inspect after a 409, and the timers between two inspects.
3. The client applies it in one place, at the `'socket'` event of the request. The agent of Node refs a kept connection before that event, so the unref holds on a new and on a kept connection. The agent refs the connection again for its next request, so a later call without `ref` keeps the process running.
4. `attach()` and `spawn()` give a container process that outlives the call, and their `ref` is for that process. The call keeps the process running until it resolves. After that, neither the connection, nor the wait of the attach, nor the inspects of the exit code of the exec do.
5. `exec()` and `run()` end with their command, so rule 2 holds for all of their requests.

## Considered Options

- **`ref` only on `remove()`.** It serves the one call of #9158. The same process also sends creates, inspects and starts in the background, and each of them can wait for the same engine.
- **An option on the client.** One client sends requests that its caller waits for and requests that nobody waits for. Two clients would then need two connections, and for an `ssh://` engine two SSH connections.
- **A workaround in the host that reaches into the sockets**, through `node:diagnostics_channel`. Each host would depend on the agent and on the dialers of this package, and an SSH channel is not a socket of Node.
- **Rule 2 for `attach()` and `spawn()` too.** A process that waits only for `await container.attach({ ref: false })` then exits with code 13 before the attach stands. The README has that code, @zukhruf/docker-lease takes each lease with it, and four tests of this package run it.

The precedent is `ref: false` of [`node:timers/promises`](https://nodejs.org/api/timers.html#timerspromisessettimeoutdelay-value-options): an option of the one call, with the ref as the default.

## Consequences

- A process can exit during an `await` of a call with `ref: false`, and the engine can still do what the request asked.
- `containers.run()` with `ref: false` can leave its container: the process can exit before the removal.
- Not covered: an `attach()` or a `spawn()` whose engine stops answering before the call resolves keeps the process running. A `signal` ends that wait.
- Not covered: the open of a connection. A Unix socket opens at once or fails within a quarter second ([ADR 0018](./0018-a-connect-to-a-unix-socket-whose-queue-is-full-connects-again-for-at-most-a-quarter-second.md)). An SSH channel keeps the process running until the SSH server answers its open. The connect to a named pipe of Windows that is busy can wait up to 30 s.

## Confirmation

- `src/ref.test.ts` runs each case in its own Node process, on the fake engine of `src/testing/fake-engine.ts`, which stops answering at one request. The 23 tests of `ref: false` hung before the change, until a limit of 12 s. They name 17 calls. For the others the compiler decides: each request inside the package must state `ref`, so a call that drops the option of its caller does not compile. The two tests of a call without `ref` passed before and after it.
- The tests of `attach({ ref: false })` and `spawn({ ref: false })` in `src/attach.test.ts` pass with no change.
- A probe on the source before the change, with an unref at the `'socket'` event of the inspect, the wait and the attach of `attach({ ref: false })`: the process exits with code 13, "unsettled top-level await". Without that unref, it attaches and starts the container.
