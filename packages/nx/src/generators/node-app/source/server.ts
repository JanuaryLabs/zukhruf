import { serveHeader } from '../node-app.ts';
import { preloadArguments } from '../start-command.ts';

/** The line of server.ts that reads the port. env.ts gives PORT its default. */
export const portTs = 'const port = Number.parseInt(process.env.PORT, 10);';

/** The lines of server.ts that own the cleanup. A step that a generator adds goes after them, so it runs before these. */
export const cleanupStack = `  // The cleanup, last line first. Each step runs, also after one that throws.
  await using cleanup = new AsyncDisposableStack();
  cleanup.defer(flushLogs);
  // Before the logs: it logs a failed export.
  cleanup.defer(shutdownTelemetry);
`;

/** The step that prisma adds after `cleanupStack`. */
export const prismaCleanup = '  cleanup.defer(() => prisma.$disconnect());\n';

/**
 * The entry of the backend. Its first line starts the server as a program on
 * the host: Node runs the TypeScript itself (#9834).
 */
export const serverTs = `#!/usr/bin/env -S node ${preloadArguments('src', 'ts').join(' ')}
${serveHeader}
import './startup.ts';

import { once } from 'node:events';
import { Server } from 'node:http';

import { serve } from '@hono/node-server';
import { Shutdown, TerminationSignalReceived } from '@zukhruf/shutdown';

import app from './app.ts';
import { shutdownTelemetry } from './instrumentation.ts';
import { flushLogs, log } from './logging.ts';

// A const: its scope never ends, so the process ends by its cause, a
// termination signal or a crash.
const shutdown = new Shutdown();

${portTs}
// HOST is required (env.ts). .env binds 127.0.0.1: the dual-stack wildcard
// leaves the IPv4 address free for a stray local server to capture proxy
// traffic. The image binds 0.0.0.0.
const hostname = process.env.HOST;

try {
${cleanupStack}  const server = cleanup.use(
    serve(
      {
        fetch: app.fetch,
        port,
        hostname,
        // Above the 90 s that Traefik keeps an idle connection to a backend,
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
