# A backend stops through Shutdown and Node's own HTTP server, and terminus leaves

Changed in part on 2026-12-28 (#11766) for the consequence about the thread pool of Node.js: a generated backend is PID 1 of its container, and there `Shutdown` now ends the process with `execve`, which does not wait for the thread pool. So a stop gives exit code 143 and a crash gives exit code 1 at once, also while a call waits in the thread pool ([ADR 0005](../../../shutdown/docs/adr/0005-as-pid-1-the-package-ends-the-process-with-execve-so-that-the-exit-does-not-wait-for-the-thread-pool.md) of `@zukhruf/shutdown`). A backend that is not PID 1, such as one behind an init process, still has that wait after a crash.

Corrected on 2026-12-28 for the consequence about a second termination signal: it ends the process at once only where the process is not PID 1. A generated backend is PID 1 of its container, and the kernel does not apply the default action of a signal to PID 1. A probe in `node:lts-alpine` sent SIGTERM twice, 0.5 s apart, to a program with a `Shutdown` whose cleanup takes 3 s: as PID 1 the cleanup ended and the exit code was 143 after 4.7 s; behind an init process the second signal ended the program after 1.5 s, with no end of the cleanup. So in the image a second termination signal does nothing, as with terminus, and the grace time of Docker is the limit.

Status: Accepted 2026-12-28 (backlog #11692).

Decision-makers: Ezz, on 2026-12-28, on three splits. In a dialog he picked "@zukhruf/shutdown (Recommended)" over "Keep terminus" and "Probe first". In the kickoff dialog of #11692 he picked the scope "All five (Recommended)": the exit code 143, no `/healthz`, one crash event, the export of `@zukhruf/shutdown` and the new dependencies. For the keep-alive time he picked "130 s (Recommended)". Then he asked for the remove-code skill on this change: "remove as much hand maitinade code as possiple". The zukhruf session of #11692 then chose Node's own server with two property writes, from the probe below. This decision reverses a ruling of Ezz of 2026-11-18: in the session that set Meddit up, a dialog asked "Should the zukhruf node-app generator switch?" to `@zukhruf/shutdown`, and he answered "Keep terminus", with no reason on record; that dialog named no defect of terminus. The first dialog of 2026-12-28 did not show him that ruling. When the session found it, after the push, he read the old dialog and answered "It stands (Recommended)" over "Back to terminus".

`node-app` gave the server of a backend to `@godaddy/terminus`. Three facts spoke against it:

- terminus runs the cleanup in a chain of callbacks of its own, and then it re-raises the termination signal. It does not wait for an `await using` cleanup of the program ([shutdown ADR 0001](../../../shutdown/docs/adr/0001-the-process-dies-by-its-termination-signal-after-the-cleanup.md)).
- With `useExit0: true`, terminus exits 0 after a crash ([shutdown ADR 0003](../../../shutdown/docs/adr/0003-a-crash-starts-a-shutdown.md)). So from 0.8.680 the template had a workaround: an `AbortController` with the name `crashed`, two crash handlers that sent SIGTERM to their own process, and an `onShutdown` that threw the crash.
- A backend had two health routes: `/healthz` of terminus, which the `HEALTHCHECK` of the image read, and `/api/healthz` of the app, which the deploy reads.

[ADR 0010](./0010-the-app-generators-move-here-and-call-the-generators-of-nx.md) decision 5 kept terminus, because Ezz declined `@zukhruf/shutdown` then (#3338). This record changes that.

## Decision

A backend that `node-app` writes stops through `Shutdown` of `@zukhruf/shutdown`, and it keeps Node's own HTTP server. `@godaddy/terminus` leaves the template.

1. **`src/server.ts` serves with `serve()` of `@hono/node-server`**, and then waits for the signal of its `Shutdown`.
2. **One `AsyncDisposableStack` holds the cleanup and the server** (`cleanup.use(serve(…))`). It runs the last line first: the server, the Prisma client when the backend has one, the last spans and metrics, and then the last logs. Each step runs, also after one that throws.
3. **At the stop, two property writes make each connection close when its request ends**: `server.keepAliveTimeout = 1` and `server.keepAliveTimeoutBuffer = 0`. Node.js reads both at the end of each response, and closes the connection after their sum (`lib/internal/http/server.js:1257-1267`, v26.15.0). The value is 1 and not 0, because 0 sets no timer.
4. **After 1 s, `server.closeAllConnections()` cuts what is left.** terminus gave the same time by default. The timer has `unref()`, so it does not keep the process alive.
5. **The process ends by its cause.** After SIGTERM it dies by SIGTERM, and as PID 1 it exits 143. After a crash it exits 1. `process.exit()`, in a `finally` after the cleanup, ends the process, and `Shutdown` gives the exit status. The workaround of 0.8.680 is gone.
6. **While it serves, the keep-alive time is 130 s** (`serverOptions: { keepAliveTimeout: 130_000 }`).
7. **The `HEALTHCHECK` of the image reads `/api/healthz`**, the one health route.
8. **The events of a stop are one set.** `server.crashed` replaces `server.uncaught-exception` and `server.unhandled-rejection`. `server.shutdown.started` has the field `signal`, the name of the termination signal. The server tells the two causes apart by the class `TerminationSignalReceived` ([shutdown ADR 0004](../../../shutdown/docs/adr/0004-the-reason-of-a-termination-signal-is-a-public-class.md)).
9. **The migration `stop-backends-with-shutdown` moves the backends that exist**, as [ADR 0017](./0017-nx-migrations-bring-a-change-of-generated-output-to-the-repos-that-ran-the-generator-before.md) decides. It rewrites a `src/server.ts` only when it can prove the whole shape. An `onSignal` that a person wrote stays word for word, in one `cleanup.defer(async () => { … })`. Each other file that imports `@godaddy/terminus`, a `Dockerfile` with another health check, and each reader of `/healthz` without `/api` get a next step with the file and the line.

## Considered Options

The times are from SIGTERM to the exit of the process, on Node.js 26.15.0. Bun 1.5.0 gave the same picture. The two runs were on the same day, and terminus was in both, so compare each option with terminus of its own run.

| Run | Option                                                        | An idle keep-alive connection | A request that answers in 300 ms | A request that never answers |
| --- | ------------------------------------------------------------- | ----------------------------- | -------------------------------- | ---------------------------- |
| 1   | terminus                                                      | 21 ms                         | 257 ms                           | 1005 ms                      |
| 1   | `server.close()`                                              | 21 ms                         | 6274 ms                          | open after 8 s               |
| 1   | `server.close()`, with `closeAllConnections()` after 1 s      | 21 ms                         | 1005 ms                          | 1005 ms                      |
| 1   | `HttpServer.shutdown(signal)` of `@zukhruf/net/http`          | 21 ms                         | 257 ms                           | 1005 ms                      |
| 2   | terminus                                                      | 24 ms                         | 283 ms                           | 1030 ms                      |
| 2   | Node's server with the two property writes and the cut at 1 s | 32 ms                         | 301 ms                           | 1049 ms                      |

- **Keep terminus.** It stops as fast, but it exits 0 after SIGTERM, and a crash needs the workaround.
- **`server.close()` alone.** Node.js keeps a connection that becomes idle after the call until its keep-alive timer ends, so a fast request holds the stop for 6 s with the default of 5 s. A request that never answers still held it after 8 s.
- **`server.close()` with `closeAllConnections()` at the limit.** Each stop with a request in flight takes the whole second, also when the answer is ready after 300 ms.
- **`HttpServer.shutdown(signal)` of `@zukhruf/net/http`.** It drains as fast, but it is more code for the same result: a second server class, a dependency, and a `catch` for the reason of the limit. On that day `HttpServer` also lacked two things that Node's own server has: the check of slow clients (`headersTimeout`, `requestTimeout`) and `noDelay`.
- **Node's server with the two property writes.** This option was selected. It gives the drain of terminus with what Node.js has, and it keeps Node's check of slow clients and `noDelay`.

## Consequences

- A SIGTERM stop of a container exits 143, not 0. A supervisor, a script or an alert that reads 0 as the only clean stop must change.
- `/healthz` is gone. A probe that reads it must read `/api/healthz`.
- A query or an alert on `server.uncaught-exception` or `server.unhandled-rejection` must read `server.crashed`. A port in use is a crash too: the server logs `server.crashed` and exits 1.
- The template logs no event when it cuts a connection after 1 s.
- A backend depends on `@zukhruf/shutdown`, and not on `@godaddy/terminus`.
- The server keeps an idle keep-alive connection for 130 s. Before, it was the 5 s of Node.js, because terminus sets no time. Traefik keeps an idle connection to a backend for 90 s (`idleConnTimeout`), and a server that closes first lets the proxy send a request on a closing connection. The leaders differ: Kestrel has 130 s, nginx 75 s, Fastify 72 s, Bun 10 s, Node.js 5 s, and Go no limit. No limit was refused: after one request, a client then holds a socket for free until the next stop.
- The stop needs `process.exit()`. A probe on Node.js 26.15.0 and Bun 1.5.0 gave the server one stray timer that nothing clears. Without `process.exit()`, the server ran its cleanup after SIGTERM and after a crash, and then it stayed alive (killed after 5 s). A crashed server that neither serves nor ends is not started again. terminus and `close-with-grace` call `process.exit()` after the cleanup for the same reason.
- `process.exit()` waits for the thread pool of Node.js. So a crash while a call waits in the thread pool keeps the process alive until that call returns (#11766). A backend with terminus had the same wait.
- After a crash, `Shutdown` writes the error to standard error ([shutdown ADR 0003](../../../shutdown/docs/adr/0003-a-crash-starts-a-shutdown.md)), and the template logs the same error as the JSON event `server.crashed`. So a crash gives one block in the log that is not JSON, where the comment of the Dockerfile says that every line is JSON. Backlog #10422 holds the print of `Shutdown`.
- A second termination signal during the stop ends the process at once, with no cleanup ([shutdown ADR 0002](../../../shutdown/docs/adr/0002-only-the-first-stop-request-starts-a-shutdown.md)).
- A server that must answer 503 on a health route while it drains is not covered. A load balancer can read such an answer. A host that needs it writes it. The template did not have it before either: 20 ms after SIGTERM, terminus refused a new connection, also one to `/healthz`.

## Confirmation

- Probes of 2026-12-28 on Node.js 26.15.0 and Bun 1.5.0, with terminus 4.12.1 and `@hono/node-server` 2.2.0: the table above gives the times on Node.js. In each design, a new client was refused 20 ms after SIGTERM.
- A prototype of the new `src/server.ts` ran each path on both runtimes. SIGTERM and SIGINT ended the process by the signal, after the cleanup. A request in flight got 200. An uncaught exception, an unhandled rejection with an `AbortError` and a port in use each gave `server.crashed` and exit code 1. With a stray timer, the process still ended.
- `packages/nx/src/generators/node-app/source/server-start.test.ts` starts the generated server and holds these paths, and an idle connection that stays open for 130 s. `packages/nx/src/e2e/image.ts` asserts exit code 143 after `docker stop`, where the server is PID 1.
