export const instrumentationTs = `import { startNodeSdk } from '@opentelemetry/sdk-node';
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
