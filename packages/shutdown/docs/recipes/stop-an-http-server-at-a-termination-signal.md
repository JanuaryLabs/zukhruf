# Recipe: Stop an HTTP server at a termination signal

**Use case.** A program serves HTTP until a supervisor stops it. At the termination signal, the server must stop new connections, answer the requests in flight, and close within a limit. Then the cleanup must run, and the process must die by the signal. The package does not stop the server: the program waits for the signal, and then it shuts the server down. A wait that never ends keeps the process alive until a second Ctrl-C. This happened in the websets app of context-compiler (#3929).

**What you need.** A `Shutdown`, and an `HttpServer` of [`@zukhruf/net/http`](../../../net/README.md#serve-http).

## The steps

1. Make one `Shutdown` at the start of the entry point, before the first `await`.
2. Serve on an `HttpServer`.
3. Wait on the signal itself: `if (!shutdown.signal.aborted) await once(shutdown.signal, 'abort')`.
4. Call `serving.shutdown(limit)` with `AbortSignal.timeout(1_000)` as the limit, and catch the reason of the limit.
5. Let the module end. The process dies by the termination signal.

## The program

The program runs twice. As the supervisor, it starts itself as the server, sends one request, and sends SIGINT to the server while the request is in flight. As the server, it answers each request after 300 ms and waits for the signal.

```ts title="stop-a-server.ts"
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';

import { TcpEndpoint } from '@zukhruf/net';
import { HttpServer } from '@zukhruf/net/http';
import { Shutdown } from '@zukhruf/shutdown';

const {
  positionals: [role],
} = parseArgs({ allowPositionals: true });

if (role === 'server') {
  // The server: make the Shutdown first, so that a termination signal during
  // the start also stops the program.
  const shutdown = new Shutdown();
  const serving = await new HttpServer(async (_request, response) => {
    console.log('request received');
    await delay(300);
    response.end('hello\n');
  }).serve(new TcpEndpoint());
  console.log(`listening on ${serving.address.port}`);

  // Wait on the signal itself. once() does not settle for a signal that
  // aborted before the call, so check it first.
  if (!shutdown.signal.aborted) await once(shutdown.signal, 'abort');
  console.log(`stopping: ${(shutdown.signal.reason as Error).message}`);

  // A request in flight gets 1 s to answer; then its connection is cut.
  const limit = AbortSignal.timeout(1_000);
  try {
    await serving.shutdown(limit);
  } catch (error) {
    if (error !== limit.reason) throw error;
    console.log('a connection was cut');
  }
  console.log('server closed');
} else {
  // The supervisor: start the server, send it a request, then SIGINT while
  // the request is in flight.
  const child = spawn(
    process.execPath,
    [...process.execArgv, import.meta.filename, 'server'],
    { stdio: ['ignore', 'pipe', 'inherit'] },
  );
  const exited = once(child, 'exit');
  const lines = createInterface({ input: child.stdout });
  lines.on('line', (line) => console.log(`server: ${line}`));
  const [first] = (await once(lines, 'line')) as [string];
  const port = first.split(' ').at(-1);

  const received = once(lines, 'line');
  const answer = fetch(`http://127.0.0.1:${port}/`);
  await received;
  child.kill('SIGINT');

  const response = await answer;
  console.log(`response: ${response.status} ${(await response.text()).trim()}`);
  const [code, signal] = await exited;
  console.log(`exit status: code ${code}, signal ${signal}`);
}
```

Output on Node.js 26.15.0 (the port changes from run to run):

```
server: listening on 39189
server: request received
server: stopping: The process received SIGINT
response: 200 hello
server: server closed
exit status: code null, signal SIGINT
```

## Why it works

- At SIGINT, the signal aborts with the cause `The process received SIGINT`, and the wait ends.
- `serving.shutdown(limit)` takes no new connection and waits for the request in flight. The client gets its answer after the SIGINT, and then the server closes the connection.
- The event loop has no more work, and Node.js emits `'exit'`. The package re-raises SIGINT, so the supervisor gets `signal SIGINT` and no exit code ([ADR 0001](../adr/0001-the-process-dies-by-its-termination-signal-after-the-cleanup.md)).

## Things to know

- **Do not wait with `util.aborted(shutdown.signal, resource)` on a resource that nothing else holds.** `util.aborted()` holds its resource weakly. When a garbage collection takes the resource before the signal aborts, the promise never settles ([Node.js docs](https://nodejs.org/api/util.html#utilabortedsignal-resource)). In #3929, websets waited with `util.aborted(ends, collections)`, the wait never ended after a garbage collection took the array, and the queue's timers kept the process alive. The fix waits on the signal itself (context-compiler commit `2d8c016`).
- **`once(signal, 'abort')` needs the check of `signal.aborted`.** A signal that aborted before the call emits no `'abort'` event again, so `once()` alone waits forever. See [Stop an HTTP server](../../README.md#stop-an-http-server).
- **A request that does not answer in 1 s loses its connection.** `shutdown(limit)` then rejects with `limit.reason`. Without the `catch`, the program crashes and skips the rest of its code.
- **The `close()` of Node.js waits longer.** It keeps a connection that becomes idle after the call until `keepAliveTimeout`, and it sets no limit for a request that does not answer. The [README](../../README.md#stop-an-http-server) gives the measured times, and a program that stops a server of `node:http` as fast.
- **A second termination signal ends the process at once, but not as PID 1 of a container.** There the kernel applies no default action of a signal, so the second signal does nothing, and the deadline of the supervisor ends the cleanup. Elsewhere, use it when the cleanup does not end ([ADR 0002](../adr/0002-only-the-first-stop-request-starts-a-shutdown.md)).
- **In a container without an init process, the server exits with code 143 for SIGTERM.** See [Run in a container](../../README.md#run-in-a-container).
