/** src/instrumentation.ts as node-app wrote it before #11901, with the span processors that the SDK builds itself. */
export const instrumentationTsWithSdkProcessors = `import { RuntimeNodeInstrumentation } from '@opentelemetry/instrumentation-runtime-node';
import { startNodeSdk } from '@opentelemetry/sdk-node';
import { timeout, untilAborted } from '@zukhruf/async';

import { lastExportMs, log, resourceAttributes } from './logging.ts';

const sdk = startNodeSdk({
  resourceAttributes,
  // Add each library to trace, such as new PgInstrumentation().
  instrumentations: [new RuntimeNodeInstrumentation()],
  // evlog sends the logs.
  logRecordProcessors: [],
});

/** Sends the spans still batched. Lost spans never make a clean stop a crash. */
export default async function shutdownTelemetry(): Promise<void> {
  using limit = timeout(lastExportMs, { clock: globalThis });
  try {
    await untilAborted(sdk.shutdown(), limit.signal);
  } catch (error) {
    log.warn({ event: 'telemetry.shutdown.failed', error });
  }
}
`;
