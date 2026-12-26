import { serveHeader } from '../node-app.ts';
import { preloadArguments } from '../start-command.ts';

/**
 * The lines of server.ts that record a crash, above createTerminus. The
 * generator writes them, and a migration adds them to a server.ts that has
 * none.
 */
export const crashRecord = `// A crash ends the process through the drain of SIGTERM. useExit0 makes
// terminus exit 0 after the drain, which a supervisor reads as a clean stop,
// so onShutdown throws the crash and terminus exits 1. useExit0 stays: the
// image runs node as PID 1, which ignores a SIGTERM that terminus re-raises.
const crashed = new AbortController();
`;

/** The terminus option that turns a recorded crash into exit 1. */
export const onShutdownOption = `async onShutdown() {
    crashed.signal.throwIfAborted();
  },
`;

/** The line of server.ts that reads the port. env.ts gives PORT its default. */
export const portTs = 'const port = Number.parseInt(process.env.PORT, 10);';

/**
 * The entry of the backend. Its header names the serve target that
 * @nx/js/node infers, `node --watch --import … src/server.ts`: Node runs the
 * TypeScript itself, so serve needs no tsx (#9834).
 */
export const serverTs = `#!/usr/bin/env -S node ${preloadArguments('src', 'ts').join(' ')}
${serveHeader}
import './startup.ts';

import { createTerminus } from '@godaddy/terminus';
import { serve } from '@hono/node-server';

import app from './app.ts';
import { shutdownTelemetry } from './instrumentation.ts';
import { flushLogs, log } from './logging.ts';

${portTs}
// HOST is required (env.ts). .env binds 127.0.0.1: the dual-stack wildcard
// leaves the IPv4 address free for a stray local server to capture proxy
// traffic. The image binds 0.0.0.0.
const hostname = process.env.HOST;

const server = serve({ fetch: app.fetch, port, hostname }, (info) => {
  log.info({
    event: 'server.started',
    port: info.port,
    address: info.address,
  });
});

${crashRecord}
// terminus answers /healthz before Hono sees the request and turns SIGTERM
// into a drained shutdown.
createTerminus(server, {
  healthChecks: { '/healthz': async () => ({ status: 'ok' }) },
  async onSignal() {
    log.info({ event: 'server.shutdown.started' });
    await flushLogs();
    // After the logs: a collector that is down holds this line for seconds.
    await shutdownTelemetry();
  },
  ${onShutdownOption}  useExit0: true,
});

process.on('uncaughtException', (error) => {
  log.error({ event: 'server.uncaught-exception', error });
  crashed.abort(error);
  process.kill(process.pid, 'SIGTERM');
});

process.on('unhandledRejection', (reason) => {
  log.error({ event: 'server.unhandled-rejection', error: reason });
  crashed.abort(reason);
  process.kill(process.pid, 'SIGTERM');
});
`;
