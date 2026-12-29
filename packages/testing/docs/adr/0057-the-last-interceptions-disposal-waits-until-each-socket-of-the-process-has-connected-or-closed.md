# The last interception's disposal waits until each socket of the process has connected or closed

Tests changed on 2026-12-29 (#11961): the test of a request of `http.get` is deleted. The one of `fetch` and the other tests that the Confirmation names stay.

Status: Accepted 2026-12-21 (backlog #9476).

Decision-makers: Ezz chose on 2026-12-21 to fix the hang in this package, not upstream, or else to hold msw at the last version that works: "I don't want to fix upstream. unless we can fix it here then we hold at latest working version". The zukhruf session 0cac9727 found the wait with a probe, and its implementer wrote this record from the probe and the tests below.

The disposal of the last open interception disables the one msw network of the process ([ADR 0010](./0010-the-msw-area-is-always-strict-and-records-each-request.md)). The disable disposes the socket interceptor of `@mswjs/interceptors`. Since 0.45.13 (upstream pull request #902, "close connections pending at the interceptor disposal", a fix of upstream issue #880), that dispose destroys each socket that still waits for its `connection` event, with `socket.destroy()` and no error (`lib/node/net-BmBnrKDZ.js:1511-1520` of 0.45.16: `pendingSockets`, which `interceptConnection` empties in its `process.nextTick`). A socket with no error tells its client nothing:

- `fetch` (undici) waits for `connect` or `error`, so its promise never settles.
- `http.get` gets `ECONNRESET` (`socket hang up`) from the `close`.

msw 3.0.13 needs `@mswjs/interceptors` `^0.45.15`. Standalone probes with msw 3.0.13 that changed only the version of the interceptors (`~/.claude/scratch/msw-interceptors-0.45.13-hang/`: `repro.mjs`, `repro2.mjs`) gave these results for a request that starts before the disable:

| Request                                    | 0.45.12                       | 0.45.13 to 0.45.16                           |
| ------------------------------------------ | ----------------------------- | -------------------------------------------- |
| `fetch` to the blocked address `192.0.2.2` | rejects with `ERR_IP_BLOCKED` | never settles (0.45.13, 0.45.15 and 0.45.16) |
| `fetch` to a closed port of `127.0.0.1`    | rejects with `ECONNREFUSED`   | never settles (0.45.16)                      |
| `http.get` to a closed port of `127.0.0.1` | fails with `ECONNREFUSED`     | fails with `ECONNRESET` (0.45.16)            |

With 0.45.16, 20 runs for each case (`probe-connect20.mjs`): a `fetch` to a live loopback server, started in the same turn as the disable, never settled in 20 of 20 runs, and an `http.get` to it failed with `ECONNRESET` in 20 of 20 runs. The old pair is not free of the defect: with msw 3.0.8 and `@mswjs/interceptors` 0.45.12, a same-turn `http.get` to a loopback server hung in 2 of 5 runs.

The tests of a file run at the same time ([ADR 0026 of @zukhruf/nx](../../../nx/docs/adr/0026-the-test-runner-starts-every-file-at-once-and-runs-the-tests-of-a-file-at-the-same-time.md)). When one test closes the last open interception, a request of another test that is connecting at that moment hangs until the test timeout of 300 s. `src/msw/msw.integration.test.ts`, "a connection to an address that is not a loopback address, started in the same turn as the disposal or after it, fails with ERR_IP_BLOCKED", failed in 5 of 5 runs with msw 3.0.13.

## Decision

Before the disposal of the last open interception disables the network, it waits until no socket of the process is connecting. A socket is connecting when `socket.connecting` is true and the socket is not destroyed. The interceptions record each socket of the process from the `net.client.socket` diagnostics channel, as the guard of [ADR 0028](./0028-an-interceptions-disposal-waits-until-the-client-has-closed-each-connection-that-the-server-closed.md) already does, until the socket emits `close`. The disposal waits for the `connect` or the `close` event of each connecting socket, and then checks again, because a socket can start to connect during the wait. When it finds none, it disables the network in the same turn, with no `await` between the check and the disable. When an interception opens during the wait, the disposal does not disable the network. When two disposals wait at the same time, only the first one disables it.

The wait has no time limit of its own, as the wait of ADR 0028 has none: a connect always ends by itself, with `connect` or with an error and `close`.

## Considered Options

- **Hold msw at 3.0.8 and pin `@mswjs/interceptors` to 0.45.12.** The package stays off the latest release of its driver, and the old pair also hangs a same-turn `http.get` in 2 of 5 runs.
- **Wait only until each socket has left the pending window of the interceptor** (its `process.nextTick` in `interceptConnection`). A same-turn `fetch` to a live loopback server still hung in 20 of 20 runs: the disable then cuts a connection that the interceptor still decides.
- **Fix the interceptor upstream, or open an upstream issue.** Ezz said no on 2026-12-21.
- **Wait until each socket of the process has connected or closed (chosen).** The same 20 runs for each case: the blocked `fetch` rejects with `ERR_IP_BLOCKED`, and the `fetch` and the `http.get` to a live loopback server get the answer, in 20 of 20 runs each. With msw 3.0.8 and 0.45.12, the same-turn `http.get` got the answer in 5 of 5 runs.

## Consequences

- The disposal of the last open interception can wait for a connect in progress. On a loopback address this takes milliseconds. A connect to a port that a testbed of the process published, or to the SSH endpoint of its engine, can take longer.
- The wait reads only the state of the sockets, not the version of `@mswjs/interceptors`. Thus the peer ranges stay `msw ^3.0.7` and `@mswjs/interceptors ^0.45.12`.
- A socket of the process that never connects and never closes holds the disposal. Node gives each connect an end: `connect`, or an error followed by `close`.

## Confirmation

With msw 3.0.13 and `@mswjs/interceptors` 0.45.16, the tests of `src/msw/msw.integration.test.ts` run in a child process:

- "a connection to an address that is not a loopback address, started in the same turn as the disposal or after it, fails with ERR_IP_BLOCKED" was red before the change (`unsettled top-level await` at `await sent`) and is green after it.
- "a request of fetch to a loopback server, started in the same turn as the disposal of the last open interception, gets the answer of the server" was red before the change (the child did not end in 20 s) and is green after it.
- "a request of http.get to a loopback server, …" was red before the change (`ECONNRESET`, `socket hang up`) and is green after it.
- "a request started while the disposal of the last open interception waits for a connect gets the answer of the server", "an interception opened while the disposal of the last one waits for a connect keeps the network intercepted, so its handler answers" and "two disposals that wait for the same connect both settle, and the request gets the answer of the server" prove the parts of the wait.

The mutation script of the write-test skill broke `Interceptions.remove` in memory, one mutation at a time, and each one was caught: no wait (6 of 6 tests failed), no second check of the sockets after a wait (the request started during the wait never settled), no second check that no interception is open (the handler of the new interception did not answer: `fetch failed`), and no check that the network is still enabled (`Failed to call "disable" on the network: already disabled`). The whole file passed 3 of 3 runs, 48 tests passed and 2 were skipped.
