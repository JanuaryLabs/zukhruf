export function loggingTs(name: string): string {
  return `import { OTLPLogExporter } from '@opentelemetry/exporter-logs-otlp-http';
import { resourceFromAttributes } from '@opentelemetry/resources';
import {
  BatchLogRecordProcessor,
  LoggerProvider,
} from '@opentelemetry/sdk-logs';
import {
  ATTR_DEPLOYMENT_ENVIRONMENT_NAME,
  ATTR_SERVICE_NAME,
  ATTR_SERVICE_VERSION,
} from '@opentelemetry/semantic-conventions';
import { timeout, untilAborted } from '@zukhruf/async';
import { serverPreset } from '@zukhruf/evlog';
import {
  sendEventsToOpenTelemetry,
  traceContext,
} from '@zukhruf/evlog/opentelemetry';
import { defineEvlog, initLogger, log, toLoggerConfig } from 'evlog';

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

// Never the provider of startNodeSdk(): sendLogRecordsToEvlog() makes an event
// of each record there, so each event would go around without end.
const logs = new LoggerProvider({
  resource: resourceFromAttributes(resourceAttributes),
  processors: [
    new BatchLogRecordProcessor({ exporter: new OTLPLogExporter() }),
  ],
});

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
  plugins: [traceContext(), sendEventsToOpenTelemetry(logs.getLogger('evlog'))],
  // evlog globs: \`*\` stops at \`/\`, \`**\` crosses it.
  exclude: ['/api/healthz', '/assets/**'],
});

initLogger(toLoggerConfig(config));

// A warning of Node or of a package. NODE_NO_WARNINGS=1, in serve and in the
// image, stops Node's own line on stderr, which is not JSON.
process.on('warning', (warning) => {
  log.warn({ event: 'process.warning', error: warning });
});

// The spans and then the logs each get this time: Docker kills a stop after 10 s.
export const lastExportMs = 3000;

export async function flushLogs(): Promise<void> {
  using limit = timeout(lastExportMs, { clock: globalThis });
  try {
    await untilAborted(logs.forceFlush(), limit.signal);
  } catch (error) {
    log.warn({ event: 'logs.flush.failed', error });
  }
}

export { log } from 'evlog';
`;
}
