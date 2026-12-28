export const instrumentationTs = `import { RuntimeNodeInstrumentation } from '@opentelemetry/instrumentation-runtime-node';
import { startNodeSdk } from '@opentelemetry/sdk-node';
import { timeout, untilAborted } from '@zukhruf/async';

import { lastExportMs, log, resourceAttributes } from './logging.ts';

const sdk =
  process.env.OTEL_EXPORTER_OTLP_ENDPOINT === undefined
    ? undefined
    : startNodeSdk({
        resourceAttributes,
        // Add each library to trace, such as new PgInstrumentation().
        instrumentations: [new RuntimeNodeInstrumentation()],
        // evlog sends the logs.
        logRecordProcessors: [],
      });

/** Sends the spans still batched. Lost spans never make a clean stop a crash. */
export async function shutdownTelemetry(): Promise<void> {
  if (sdk === undefined) return;
  using limit = timeout(lastExportMs, { clock: globalThis });
  try {
    await untilAborted(sdk.shutdown(), limit.signal);
  } catch (error) {
    log.warn({ event: 'telemetry.shutdown.failed', error });
  }
}
`;
