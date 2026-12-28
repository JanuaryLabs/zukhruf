# @zukhruf/shutdown

A graceful shutdown for a Node.js program. When the user presses Ctrl-C, or Docker stops the container, the program does not end at once. Its work stops when the signal aborts, its cleanup runs, and then the process ends by the same termination signal. Thus the shell, Docker or Kubernetes sees an interrupted process, not a process that completed its work. The package has no dependencies.

The words in these documents have one meaning each. See the glossary in [CONTEXT.md](./CONTEXT.md).

## Use it

```sh
npm install @zukhruf/shutdown
```

## Stop the work at a termination signal

Make one `Shutdown` at the start of the entry point, before the first `await`. Then a termination signal during the start also stops the work. Give the signal to the work:

```ts
import { Shutdown } from '@zukhruf/shutdown';

using shutdown = new Shutdown();
using warehouse = new Warehouse('credits.sqlite');
await pipeline.run({ signal: shutdown.signal });
```

The user presses Ctrl-C while the pipeline runs. Then:

1. The signal aborts. Its reason is a `TerminationSignalReceived`: a `DOMException` with the name `AbortError`, the message `The process received SIGINT` and the `terminationSignal` `'SIGINT'`. The reason of a crash is not one: [Handle a crash](#handle-a-crash) shows how to tell the two causes apart.
2. The pipeline stops at its next check of the signal, and `run()` returns.
3. The `using` scopes end in reverse order: `warehouse` closes, then `shutdown`.
4. The event loop has no more work. Node.js emits `'exit'`.
5. The package removes each listener for SIGINT and sends SIGINT to its own process. The process dies by SIGINT.

SIGINT, SIGTERM and SIGHUP start a shutdown. SIGQUIT does not: Ctrl-\ keeps its default action, which ends the process and writes a core dump.

## Read what the parent sees

| Cause of the shutdown                          | Exit status                                          |
| ---------------------------------------------- | ---------------------------------------------------- |
| A termination signal                           | The process dies by that signal                      |
| A termination signal, and the process is PID 1 | Exit code 128 + the number of the signal (143)       |
| A crash                                        | Exit code 1, or the exit code the program set        |
| No stop request                                | The exit code of the program, as without the package |

As PID 1, a call that waits in the thread pool of Node.js does not delay this end. Elsewhere it delays the end after a crash: see [End a program that a library keeps alive](#end-a-program-that-a-library-keeps-alive).

An exit code of 130 is not the same as a death by SIGINT. A Bash script stops its loop only when the child died by SIGINT. In a terminal, `node app.js && next` runs `next` after Ctrl-C when `app.js` exits with 0. When `app.js` dies by SIGINT, zsh stops the whole line. A parent that calls `waitpid()` sees the difference too: Node.js gives `signal: 'SIGINT'`, not `code: 130`.

## Handle a second stop request

The first stop request removes the termination signal listeners of the package. Thus a second termination signal gets the default action, and the process ends at once. As PID 1 of a container it does not: the kernel applies no default action there, so the second signal does nothing, and the deadline of the supervisor ends a cleanup that does not end ([Run in a container](#run-in-a-container)). Use the second signal when the cleanup does not end. For example, a read from a pipe that no program writes waits in the thread pool of Node.js, and no signal can stop it. The second Ctrl-C ends the process.

The package has no timer. The supervisor owns the deadline of a shutdown:

| Supervisor | Deadline                                             |
| ---------- | ---------------------------------------------------- |
| A terminal | The user presses Ctrl-C again                        |
| Docker     | 10 s, then SIGKILL (`stop_grace_period` in Compose)  |
| Kubernetes | 30 s, then SIGKILL (`terminationGracePeriodSeconds`) |
| systemd    | 90 s, then SIGKILL (`TimeoutStopSec`)                |
| Nx         | 5 s, then SIGKILL (`NX_PROCESS_KILL_GRACE_PERIOD`)   |

## End a program that a library keeps alive

A library can leave a timer or a socket open. Then the event loop always has more work, and the process does not end after the cleanup. Call `process.exit()` after the cleanup:

```ts
const shutdown = new Shutdown();
const server = await startServer();
if (!shutdown.signal.aborted) await once(shutdown.signal, 'abort');
await server.close();
process.exit();
```

Give `process.exit()` no exit code. Node.js emits `'exit'`, and there the package gives the exit status of the cause: death by the signal after a termination signal, or exit code 1 after a crash. To give a different failure code after a crash, set `process.exitCode` before the call.

A command-line program whose work only reads the signal does not need this call: its event loop has no more work after the cleanup.

`process.exit()` waits for each call in the thread pool of Node.js, with no limit. A read from a pipe that no program writes never returns, so this wait can have no end. The cause and the process decide if the exit waits:

| Cause of the shutdown | PID 1                                               | Not PID 1                                                  |
| --------------------- | --------------------------------------------------- | ---------------------------------------------------------- |
| A termination signal  | No wait: the package ends the process with `execve` | No wait: the process dies by the signal at `'exit'`        |
| A crash               | No wait: the package ends the process with `execve` | The exit waits. A termination signal then ends the process |

As PID 1, the package calls `process.execve()` at `'exit'`. It replaces the program with `/bin/sh`, which exits with the status. The package does this only as PID 1, because `execve` also skips the work that Node.js does for the terminal and the shared pipes at its exit. A command-line program needs that work. PID 1 of a container usually has no terminal and no parent shell ([ADR 0005](./docs/adr/0005-as-pid-1-the-package-ends-the-process-with-execve-so-that-the-exit-does-not-wait-for-the-thread-pool.md)).

Know these effects as PID 1, after a stop request:

- An `'exit'` listener that the program adds before the `Shutdown` runs. One that it adds after the `Shutdown` does not run.
- Node.js writes no coverage file and no profile file.
- The exit still waits when the process cannot run `/bin/sh`: the image has none, the user of the process may not run it, or the permission model of Node.js runs with no `--allow-child-process`.

## Handle a crash

A crash is an exception that no code catches, or a rejection that no code handles. Without the package, Node.js writes the error and ends the process at once. With the package, a crash is a stop request:

1. The package writes the error to standard error.
2. The signal aborts. Its reason is the error of the crash, not a `TerminationSignalReceived`.
3. The work stops, and the cleanup runs, as for a termination signal.
4. The process exits with code 1.

To tell a crash from a termination signal, check the class of the reason before the scope of the `Shutdown` ends. For example, log only a crash as an error:

```ts
const { aborted, reason } = shutdown.signal;
if (aborted && !(reason instanceof TerminationSignalReceived)) {
  logger.error('The program crashed', { error: reason });
}
```

Do not compare the name or the message of the reason. A rejection that no code handles can have an `AbortError` as its reason too, and it is a crash ([ADR 0004](./docs/adr/0004-the-reason-of-a-termination-signal-is-a-public-class.md)).

A second crash gets the default of Node.js: it writes the error and ends the process at once. As PID 1, the package does the same itself, with exit code 1. A termination signal after the crash also ends the process at once, but not as PID 1, where it does nothing ([Handle a second stop request](#handle-a-second-stop-request)).

The exit status always follows the cause. A crash during the cleanup of a SIGINT shutdown ends the process at once, and the process dies by SIGINT. For this case the package keeps its crash listeners after a termination signal: it writes the error, and then it sends SIGINT to its own process. The default of Node.js cannot do it, because Node.js emits `'exit'` before it writes the error of a crash.

## Stop at the end of a scope

When the `using` scope of a `Shutdown` ends, the package removes its listeners and aborts the signal. Its reason is a `DOMException` with the name `AbortError` and the message `The shutdown scope ended`. This is not a stop request: the process does not die by a termination signal. After this, a termination signal gets the default action, and a crash gets the default of Node.js.

A stop request that came before the end of the scope stays. Then the end of the scope removes no listener, and the process still ends by its cause.

Write `const shutdown = new Shutdown();` when the work goes on after the end of the module, as a server does that the program starts and does not wait for. With `using`, the end of the module aborts the signal, so the server stops at once and the process ends with exit code 0. With `const`, the scope does not end: the signal aborts only at a stop request, and the process ends by its cause. The listeners do not keep the process alive, so a program with no more work still ends.

## Run in a container

When the image starts the program with `CMD ["node", "main.js"]`, Node.js is PID 1. The kernel does not apply the default action of a signal to PID 1, so the process cannot die by the termination signal. Then the package ends the process with the exit code 128 + the number of the signal. Docker reports `Exited (143)` for SIGTERM.

As PID 1, the package ends the process with `/bin/sh` of the image, so a call in the thread pool that never returns does not hold a `docker stop` or a crash. In an image with no `/bin/sh`, the exit code is the same, but the exit waits for that call. Then Docker can end the process with SIGKILL first: `Exited (137)`.

Give the container an init process to make the process die by the signal:

```yaml
services:
  app:
    image: app
    init: true
    stop_grace_period: 10s
```

With `init: true`, tini is PID 1. The program dies by the signal, and tini gives that exit status to Docker. But the program is not PID 1, so after a crash its exit waits for the thread pool. While a call there never returns, the container stays alive, and Docker does not start it again.

## Stop an HTTP server

The package does not stop a server: the program does. Put the server and the cleanup in one `AsyncDisposableStack`. At the stop, two property writes make each connection close when its request ends:

```ts
import { once } from 'node:events';
import { createServer } from 'node:http';

import { Shutdown } from '@zukhruf/shutdown';

const shutdown = new Shutdown();

await using cleanup = new AsyncDisposableStack();
cleanup.defer(() => database.close());
const server = cleanup.use(createServer(handler));
server.listen(port);

if (!shutdown.signal.aborted) await once(shutdown.signal, 'abort');

// From here a connection closes when its request ends, and after 1 s in any case.
server.keepAliveTimeout = 1;
server.keepAliveTimeoutBuffer = 0;
setTimeout(() => server.closeAllConnections(), 1_000).unref();
```

The end of the scope closes the server first, because the stack runs its last line first. It takes no new connection, closes each idle one, and waits for the rest. Then `database` closes. Node.js reads the two properties at the end of each response (`lib/internal/http/server.js:1257-1267`, v26.15.0). Write 1 and not 0 for `keepAliveTimeout`: 0 sets no timer.

`HttpServer` of [`@zukhruf/net/http`](../net/README.md#serve-http) is the other way, for a server that the program does not make with `listen()` of `node:http`: its `shutdown(signal)` does the same drain.

When a library keeps the process alive after this, put the stack in a block and call `process.exit()` after the block: see [End a program that a library keeps alive](#end-a-program-that-a-library-keeps-alive).

Check `signal.aborted` before the wait. A signal that aborted before the call emits no `'abort'` event again, so `events.once(signal, 'abort')` alone waits forever.

Do not wait with `util.aborted(signal, resource)` on a resource that nothing else holds. `util.aborted()` holds its resource weakly: when a garbage collection takes the resource before the signal aborts, the promise never settles ([Node.js docs](https://nodejs.org/api/util.html#utilabortedsignal-resource)). In #3929, the websets app of context-compiler waited with `util.aborted(ends, collections)`, and after a garbage collection took the array, the process stayed alive until a second SIGINT. The fix waits on the signal itself (context-compiler commit `2d8c016`). The recipe [Stop an HTTP server at a termination signal](./docs/recipes/stop-an-http-server-at-a-termination-signal.md) shows a full program with `HttpServer`.

Three probes compared the ways to stop a server. `stoppable` is what `@godaddy/terminus` uses, and `await using server` calls the `close()` of Node.js:

| Case                             | `stoppable` (grace 1000 ms) | `await using server` | With `closeAllConnections()` after 1 s | `HttpServer` of `@zukhruf/net/http` (limit 1000 ms) | The program above |
| -------------------------------- | --------------------------- | -------------------- | -------------------------------------- | --------------------------------------------------- | ----------------- |
| Node.js                          | 26.10.0                     | 26.10.0              | 26.10.0                                | 26.15.0                                             | 26.15.0           |
| An idle keep-alive connection    | 0 ms                        | 0 ms                 | 0 ms                                   | 21 ms                                               | 32 ms             |
| A request that answers in 300 ms | 251 ms                      | 6254 ms              | 1001 ms                                | 257 ms                                              | 301 ms            |
| A request that does not answer   | 1001 ms                     | open after 3000 ms   | 1001 ms                                | 1005 ms                                             | 1049 ms           |
| A new client after the stop      | refused                     | refused              | refused                                | refused                                             | refused           |

The last two columns are the time from SIGTERM to the exit of the process, each from its own probe. In the probe of `HttpServer` (`@zukhruf/net` 0.8.858), terminus took 21 ms, 257 ms and 1005 ms. In the probe of the last column, where `serve()` of `@hono/node-server` made the server, terminus took 24 ms, 283 ms and 1030 ms.

Without the two property writes, Node.js keeps a connection that becomes idle after the call to `close()` until `keepAliveTimeout` (5000 ms). Without the cut after 1 s, a request that does not answer keeps the server open: `close()` stops the check of `requestTimeout`, so Node.js sets no limit.

## What the package does not do

- Stop an HTTP server, or make a health check answer 503 during a shutdown. The program stops the server, and a route of the program answers the health check. See [Stop an HTTP server](#stop-an-http-server).
- Run cleanup hooks. `using`, `await using` and `AsyncDisposableStack` run the cleanup, in reverse order.
- Stop the work for other causes. `AbortSignal.any([shutdown.signal, failed.signal])` gives a signal that also aborts when the program stops itself.
- Set a deadline. The supervisor sets it.
- End a crashed process that is not PID 1 while a call in the thread pool never returns. A termination signal ends it ([ADR 0005](./docs/adr/0005-as-pid-1-the-package-ends-the-process-with-execve-so-that-the-exit-does-not-wait-for-the-thread-pool.md)).
- Stop child processes. `@zukhruf/process` stops them.
- A choice of termination signals. A program that must live on after its terminal closes runs under a supervisor or in tmux, not under `nohup`: a listener for SIGHUP replaces the ignore of `nohup`.
- Windows. Windows has no POSIX signals.

## Who uses it

Each consumer below is an entry point that makes one `Shutdown`. The package itself is backlog #3579.

| Consumer                                                                                    | How                                                                                                                                                                                                                                                                                                                                      | Record                                   |
| ------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| context-compiler: logful (`apps/logful/src/main.ts`)                                        | `pipeline.run({ signal: shutdown.signal })`. It replaced an `AbortController` for the termination signals that exited with code 0.                                                                                                                                                                                                       | #3580, context-compiler commit `9ea2c89` |
| context-compiler: startup-credits                                                           | `AbortSignal.any([shutdown.signal, failed.signal])` is the signal of its loops. It throws the failure when only `failed` aborted. It replaced the same `AbortController`.                                                                                                                                                                | #3580, context-compiler commit `9ea2c89` |
| context-compiler: what-is-going-on                                                          | `await aborted(shutdown.signal, server)`, then `server.close()`. It replaced the same `AbortController`.                                                                                                                                                                                                                                 | #3580, context-compiler commit `9ea2c89` |
| context-compiler: the MCP server of the Codex plugin                                        | `new Shutdown()` for the life of the process, with no dispose. A listener for `'abort'` on `shutdown.signal` calls `mcpServer.close()`. It replaced the same `AbortController`.                                                                                                                                                          | #3580, context-compiler commit `9ea2c89` |
| context-compiler: websets                                                                   | `AbortSignal.any([shutdown.signal, failed.signal])` is the signal of its queue jobs and its loops. `await aborted(watching, server)`, then `server.close()`.                                                                                                                                                                             | context-compiler commit `e9350c6`, #3929 |
| context-compiler: ipay                                                                      | `pipeline.watch({ signal: shutdown.signal })`.                                                                                                                                                                                                                                                                                           | context-compiler commit `e30e754`        |
| elt: the proactive app                                                                      | `pipeline.run({ signal: shutdown.signal })` and `automations.run(shutdown.signal)`. Its `await using` stack closes the Postgres clients before the process dies by the signal. It replaced an `AbortController`.                                                                                                                         | #3581, elt commit `aed72903`             |
| capricious: the bin (`packages/cli/src`)                                                    | `using shutdown = new Shutdown()` twice: in the `staged` kind of command (`command.ts`, since 88a3002), whose body gets its `signal`, and in the `prune` command (`commands.ts`, since 9f01d83), whose signal goes to `Root.prune`. The first one replaced an `AbortController` that exited 130 on the first SIGINT.                     | #8630, capricious commit `9148485`       |
| capricious: the `capricious-datasets` bin (`packages/datasets/src/command/cli.ts`)          | `using shutdown = new Shutdown()` in `main`. Its `build` command gets the `signal`, for the load, the refresh and the loop over the datasets, its `stage` command (capricious b2fb846) for the start of the trial server and each upload, and its `publish` command (capricious d2548a9) for the reads of the repository and the upload. | #11186, capricious commit `59f3684`      |
| `@zukhruf/nx`: the `src/server.ts` that [`node-app`](../nx/README.md#stop-a-backend) writes | `const shutdown = new Shutdown()` for the life of the process. After the signal aborts, it logs the cause by `instanceof TerminationSignalReceived`, and one `AsyncDisposableStack` closes the server and runs the cleanup. Then `process.exit()` ends the process. It replaced `@godaddy/terminus`.                                     | #11692                                   |

## The same concepts in other systems

| Concept                                  | Other systems                                                                                                                                                                                                                                                          |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Termination signals that cancel the work | `signal.NotifyContext` of [Go](https://pkg.go.dev/os/signal#NotifyContext); `CancellationToken` and `ctrl_c` of [tokio](https://tokio.rs/tokio/topics/shutdown); `ApplicationStopping` of the .NET Generic Host                                                        |
| Death by the signal after the cleanup    | [Proper handling of SIGINT/SIGQUIT](https://www.cons.org/cracauer/sigint.html) (Cracauer); [Termination in Handler](https://sourceware.org/glibc/manual/latest/html_node/Termination-in-Handler.html) of the GNU C Library; `signal-exit`; `exitAsInterrupted()` of Nx |
| The default action for a second signal   | `stop()` of Go's `NotifyContext`; the SIGINT watcher of Playwright                                                                                                                                                                                                     |
| An exit that skips the thread pool       | `quick_exit()` in [Bun](https://raw.githubusercontent.com/oven-sh/bun/bun-v1.5.0/src/bun_core/Global.rs); `std::_Exit()` for `--process-timeout` of Node.js (`src/node_watchdog.cc:131-142`, v26.15.0)                                                                 |
| A crash that starts a graceful shutdown  | `close-with-grace`, which the `eject` server templates of fastify-cli use                                                                                                                                                                                              |
| An init process in a container           | `docker run --init` and tini                                                                                                                                                                                                                                           |

## API

```ts
export class Shutdown implements Disposable {
  /** Listens for SIGINT, SIGTERM, SIGHUP, uncaught exceptions and unhandled rejections. */
  constructor();

  /** Aborts at the first stop request. Its reason is the cause. */
  readonly signal: AbortSignal;

  /** Removes the listeners and aborts the signal. A stop request that came before stays. */
  [Symbol.dispose](): void;
}

export type TerminationSignal = 'SIGINT' | 'SIGTERM' | 'SIGHUP';

/** The reason of the signal when a termination signal is the cause. After a crash, the reason is the error. */
export class TerminationSignalReceived extends DOMException {
  constructor(terminationSignal: TerminationSignal);
  readonly terminationSignal: TerminationSignal;
}
```

| Call or event                                        | What the package does                                                                                                                                                                                                                                                   |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `new Shutdown()`                                     | `process.on()` for SIGINT, SIGTERM, SIGHUP, `'uncaughtException'`, `'unhandledRejection'` and `'exit'`                                                                                                                                                                  |
| The first termination signal                         | `process.off()` for each termination signal listener of the package, then `AbortController.abort()` with a `TerminationSignalReceived`                                                                                                                                  |
| The first crash                                      | `console.error()` of the error, `process.off()` for each termination signal and crash listener of the package, then `abort()` with the error. As PID 1, before `abort()`: `process.on()` for `'uncaughtException'` and `'unhandledRejection'`, for a second crash       |
| A crash after a termination signal                   | `console.error()` of the error, then `process.exit()`. The `'exit'` listener then ends the process by the signal                                                                                                                                                        |
| A crash after a crash, as PID 1                      | `console.error()` of the error, then `process.exit(1)`                                                                                                                                                                                                                  |
| `'exit'` after a termination signal                  | `process.removeAllListeners()` for that termination signal, then `process.kill(process.pid, signal)`. When the process still runs: `process.exitCode = 128 + n` (`util.convertProcessSignalToExitCode()`). As PID 1, then `process.execve('/bin/sh', …)` with that code |
| `'exit'` after a crash                               | `process.exitCode \|\|= 1`: exit code 1, unless the program set a failure code. As PID 1, then `process.execve('/bin/sh', …)` with that code                                                                                                                            |
| `process.exit()` by the program after a stop request | Nothing at the call. Node.js emits `'exit'`, and the row above for the cause applies                                                                                                                                                                                    |
| `[Symbol.dispose]()`                                 | With no stop request: `process.off()` for each listener of the package, `'exit'` too, then `abort()`. After a stop request: nothing                                                                                                                                     |

## Documentation

**Recipes**

1. [Stop an HTTP server at a termination signal](./docs/recipes/stop-an-http-server-at-a-termination-signal.md)
2. [Stop the work at a termination signal or at a failure of the program](./docs/recipes/stop-the-work-when-the-program-fails-too.md)

**Decisions**

- [ADR 0001](./docs/adr/0001-the-process-dies-by-its-termination-signal-after-the-cleanup.md): the process dies by its termination signal after the cleanup.
- [ADR 0002](./docs/adr/0002-only-the-first-stop-request-starts-a-shutdown.md): only the first stop request starts a shutdown.
- [ADR 0003](./docs/adr/0003-a-crash-starts-a-shutdown.md): a crash starts a shutdown.
- [ADR 0004](./docs/adr/0004-the-reason-of-a-termination-signal-is-a-public-class.md): the reason of a termination signal is a public class.
- [ADR 0005](./docs/adr/0005-as-pid-1-the-package-ends-the-process-with-execve-so-that-the-exit-does-not-wait-for-the-thread-pool.md): as PID 1 the package ends the process with execve, so that the exit does not wait for the thread pool.
