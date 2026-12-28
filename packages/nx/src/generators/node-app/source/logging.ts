/** The record shape of the logs, two options of createOTLPDrain. */
export const recordShapeTs = `          // The defaults of evlog 3: evlog 2.41 without them sends its old shape.
          recordShape: 'compact',
          semanticConventions: true,
`;

export function loggingTs(name: string): string {
  return `import { setImmediate } from 'node:timers/promises';

import {
  ATTR_DEPLOYMENT_ENVIRONMENT_NAME,
  ATTR_SERVICE_NAME,
  ATTR_SERVICE_VERSION,
} from '@opentelemetry/semantic-conventions';
import { timeout, untilAborted } from '@zukhruf/async';
import { LogsDroppedWarning, RemoteSink, serverPreset } from '@zukhruf/evlog';
import { traceContext } from '@zukhruf/evlog/opentelemetry';
import { defineEvlog, initLogger, log, toLoggerConfig } from 'evlog';
import { createOTLPDrain } from 'evlog/otlp';

// This module is imported by env.ts (to report validation failures), so it
// runs before the environment is validated and reads the raw variables.
export const service = '${name}';

// With no value, evlog takes the Node environment, production in every setup.
const environment =
  'DEPLOYMENT_ENVIRONMENT' in process.env
    ? process.env.DEPLOYMENT_ENVIRONMENT
    : 'unknown';

// The resource of the logs, and in instrumentation.ts of the spans.
export const resourceAttributes = {
  [ATTR_SERVICE_NAME]: service,
  [ATTR_DEPLOYMENT_ENVIRONMENT_NAME]: environment,
  ...(process.env.BUILD_SHA !== undefined && {
    [ATTR_SERVICE_VERSION]: process.env.BUILD_SHA,
  }),
};

const otlp =
  process.env.OTEL_EXPORTER_OTLP_ENDPOINT === undefined
    ? undefined
    : new RemoteSink(
        'otlp',
        createOTLPDrain({
${recordShapeTs}          resourceAttributes,
        }),
      );

// serverPreset() sets the level from the status and redacts secrets.
export const config = defineEvlog({
  extends: serverPreset(),
  service,
  env: {
    environment,
    commitHash: process.env.BUILD_SHA,
    // evlog gives it to an error tracker as the release.
    version: process.env.BUILD_SHA,
  },
  // Readable logs when LOG_PRETTY is true, JSON lines otherwise.
  pretty: process.env.LOG_PRETTY === 'true',
  plugins: [traceContext(), ...(otlp === undefined ? [] : [otlp.plugin()])],
  // evlog globs: \`*\` stops at \`/\`, \`**\` crosses it.
  exclude: ['/api/healthz', '/assets/**'],
});

initLogger(toLoggerConfig(config));

// Not through log: the sink would lose that event too, and warn without end.
function reportLostLogs(event: string, { message, cause }: Error): void {
  console.error(
    JSON.stringify({
      timestamp: new Date().toISOString(),
      level: 'warn',
      service,
      event,
      message,
      cause: Error.isError(cause) ? cause.message : undefined,
    }),
  );
}

// A warning of Node or of a package, such as the logs that a sink dropped.
// NODE_NO_WARNINGS=1, in serve and in the image, stops Node's own line on
// stderr, which is not JSON.
process.on('warning', (warning) => {
  if (warning instanceof LogsDroppedWarning) {
    reportLostLogs('process.warning', warning);
    return;
  }
  log.warn({ event: 'process.warning', error: warning });
});

// The spans and then the logs each get this time: Docker kills a stop after 10 s.
export const lastExportMs = 3000;

export async function flushLogs(): Promise<void> {
  if (otlp === undefined) return;
  using limit = timeout(lastExportMs, { clock: globalThis });
  try {
    await untilAborted(otlp.flush(), limit.signal);
  } catch (cause) {
    reportLostLogs(
      'logs.flush.failed',
      new Error(
        'The last logs did not all reach the collector. Their number is unknown',
        { cause },
      ),
    );
  }
  // Node gives a warning to its listener on a later tick, and the caller exits.
  await setImmediate();
}

export { log } from 'evlog';
`;
}
