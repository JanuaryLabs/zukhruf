/** The lines of src/server.ts that read the address, as node-app wrote them up to 0.8.867. */
export const addressConstants = `const port = Number.parseInt(process.env.PORT, 10);
// HOST is required (env.ts). .env binds 127.0.0.1: the dual-stack wildcard
// leaves the IPv4 address free for a stray local server to capture proxy
// traffic. The image binds 0.0.0.0.
const hostname = process.env.HOST;
`;

/** The options of serve() that take `addressConstants`, as node-app wrote them from 0.8.860 to 0.8.867. */
export const addressOptions = `        port,
        hostname,
`;

/** The import of src/server.ts, as node-app wrote it from 0.8.817 to 0.8.867. */
export const namedImport =
  "import { shutdownTelemetry } from './instrumentation.ts';\n";

/** The line of src/instrumentation.ts that `namedImport` needs, as node-app wrote it from 0.8.817 to 0.8.867. */
export const namedExport =
  'export async function shutdownTelemetry(): Promise<void> {\n';

/** src/server.ts as node-app wrote it from 0.8.860 to 0.8.867. */
export const serverTsWithConstants = `#!/usr/bin/env -S node --import ./src/env.ts --import ./src/instrumentation.ts
// @nx-target-name: serve
import './startup.ts';

import { once } from 'node:events';
import { Server } from 'node:http';

import { serve } from '@hono/node-server';
import { Shutdown, TerminationSignalReceived } from '@zukhruf/shutdown';

import app from './app.ts';
${namedImport}import { flushLogs, log } from './logging.ts';

// A const: its scope never ends, so the process ends by its cause, a
// termination signal or a crash.
const shutdown = new Shutdown();

${addressConstants}
try {
  // The cleanup, last line first. Each step runs, also after one that throws.
  await using cleanup = new AsyncDisposableStack();
  cleanup.defer(flushLogs);
  // Before the logs: it logs a failed export.
  cleanup.defer(shutdownTelemetry);
  const server = cleanup.use(
    serve(
      {
        fetch: app.fetch,
${addressOptions}        // Above the 90 s that Traefik keeps an idle connection to a backend,
        // so the proxy closes first and never sends a request on a closing one.
        serverOptions: { keepAliveTimeout: 130_000 },
      },
      (info) => {
        log.info({
          event: 'server.started',
          port: info.port,
          address: info.address,
        });
      },
    ),
  );
  // The type of serve() also has the HTTP/2 servers, which have no keep-alive.
  if (!(server instanceof Server)) throw new TypeError('Not an HTTP/1 server');

  if (!shutdown.signal.aborted) await once(shutdown.signal, 'abort');
  const cause: unknown = shutdown.signal.reason;
  if (cause instanceof TerminationSignalReceived) {
    log.info({
      event: 'server.shutdown.started',
      signal: cause.terminationSignal,
    });
  } else {
    log.error({ event: 'server.crashed', error: cause });
  }

  // From here a connection closes when its request ends, and after 1 s in
  // any case. The end of this scope closes the server and waits for them.
  server.keepAliveTimeout = 1;
  server.keepAliveTimeoutBuffer = 0;
  setTimeout(() => server.closeAllConnections(), 1_000).unref();
} catch (error) {
  // A cleanup step failed.
  console.error(error);
} finally {
  // A library can leave a timer or a socket open, and then the process never
  // ends by itself. The stop is over: end it. Shutdown gives the exit status
  // of its cause at 'exit'.
  process.exit();
}
`;
