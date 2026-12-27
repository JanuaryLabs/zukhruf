/** src/logging.ts as node-app 0.8.840 wrote it, with the log file of LOG_DIR. */
export function loggingTsWithFile(name: string): string {
  return `import { FileSink, serverPreset } from '@zukhruf/evlog';
import { traceContext } from '@zukhruf/evlog/opentelemetry';
import { defineEvlog, initLogger, log, toLoggerConfig } from 'evlog';

// This module is imported by env.ts (to report validation failures), so it
// runs before the environment is validated and reads the raw variables. The
// log files go to LOG_DIR when it is set.
const logDir = process.env.LOG_DIR;
const file =
  logDir === undefined
    ? undefined
    : new FileSink({
        directory: logDir,
        maxFiles: 7,
        maxBytesPerFile: 10 * 1024 * 1024,
      });

export const service = '${name}';

// serverPreset() sets the level from the status and redacts secrets.
export const config = defineEvlog({
  extends: serverPreset(),
  service,
  env: {
    environment: process.env.DEPLOYMENT_ENVIRONMENT,
    commitHash: process.env.BUILD_SHA,
    // evlog gives it to an error tracker as the release.
    version: process.env.BUILD_SHA,
  },
  // Readable logs when LOG_PRETTY is true, JSON lines otherwise.
  pretty: process.env.LOG_PRETTY === 'true',
  plugins: [traceContext(), ...(file === undefined ? [] : [file.plugin()])],
  // evlog globs: \`*\` stops at \`/\`, \`**\` crosses it.
  exclude: ['/api/healthz', '/assets/**'],
});

initLogger(toLoggerConfig(config));

// A warning of Node or of a package, such as the logs that a sink dropped.
// NODE_NO_WARNINGS=1, in serve and in the image, stops Node's own line on
// stderr, which is not JSON.
process.on('warning', (warning) => {
  log.warn({ event: 'process.warning', error: warning });
});

export async function flushLogs(): Promise<void> {
  await file?.flush();
}

export { log } from 'evlog';
`;
}

/** src/instrumentation.ts as node-app 0.8.840 wrote it, with a resource of its own. */
export const instrumentationTsWithResource = `import { startNodeSdk } from '@opentelemetry/sdk-node';
import {
  ATTR_DEPLOYMENT_ENVIRONMENT_NAME,
  ATTR_SERVICE_NAME,
  ATTR_SERVICE_VERSION,
} from '@opentelemetry/semantic-conventions';

import { log, service } from './logging.ts';

const sdk =
  process.env.OTEL_EXPORTER_OTLP_ENDPOINT === undefined
    ? undefined
    : startNodeSdk({
        resourceAttributes: {
          [ATTR_SERVICE_NAME]: service,
          [ATTR_SERVICE_VERSION]: process.env.BUILD_SHA,
          [ATTR_DEPLOYMENT_ENVIRONMENT_NAME]:
            process.env.DEPLOYMENT_ENVIRONMENT,
        },
        // The libraries to trace, such as new PgInstrumentation().
        instrumentations: [],
        // Traces only: evlog sends the logs.
        metricReaders: [],
        logRecordProcessors: [],
      });

/** Sends the spans still batched. Lost spans never make a clean stop a crash. */
export async function shutdownTelemetry(): Promise<void> {
  try {
    await sdk?.shutdown();
  } catch (error) {
    log.warn({ event: 'telemetry.shutdown.failed', error });
  }
}
`;

/** The lines of src/env.ts that declared the variables of the log, from 0.8.639 to 0.8.840. */
export const logVariablesWithFile = `  // logging.ts reads these three, and BUILD_SHA, before this check runs. The
  // environment on each log event, which evlog would otherwise take from the
  // Node environment, production in every setup (ADR 0016). The folder of the
  // log files (unset: no file), and \`true\` for readable logs (unset: JSON
  // lines).
  DEPLOYMENT_ENVIRONMENT: z.enum(['local', 'test', 'production']),
  LOG_DIR: z.string().min(1).optional(),
`;

/** The lines of src/env.ts that declared the endpoint of the spans alone. */
export const endpointOfSpans = `  // The OTLP collector of the spans (unset: no tracing). instrumentation.ts
  // reads it, and so does the OpenTelemetry SDK, which reads each other OTEL_*
  // variable itself.
  OTEL_EXPORTER_OTLP_ENDPOINT: z.url().optional(),
`;

/** The lines of .env.example that named the endpoint of the spans alone. */
export const tracingEntry = `# The OTLP collector that gets the spans. Unset sends none.
# OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318
# The headers that it asks for, such as its token, as name=value,name=value.
# OTEL_EXPORTER_OTLP_HEADERS=
`;

/** The lines of .env.example that set the folder of the log files. */
export function logDirEntry(name: string): string {
  return `# The folder of the log files. Unset writes no log file.
LOG_DIR=.evlog/logs/${name}
`;
}

/** The end of the stop in src/server.ts as node-app wrote it from 0.8.817 to 0.8.840: the logs, and then the spans. */
export const stopWithLogsFirst = `    await flushLogs();
    // After the logs: a collector that is down holds this line for seconds.
    await shutdownTelemetry();
`;
