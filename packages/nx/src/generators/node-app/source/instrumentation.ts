export const instrumentationTs = `import { OTLPTraceExporter as JsonTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { OTLPTraceExporter as ProtobufTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto';
import { RuntimeNodeInstrumentation } from '@opentelemetry/instrumentation-runtime-node';
import { startNodeSdk } from '@opentelemetry/sdk-node';
import { BatchSpanProcessor } from '@opentelemetry/sdk-trace';
import { timeout, untilAborted } from '@zukhruf/async';
import { removeErrorText } from '@zukhruf/evlog/opentelemetry';

import { lastExportMs, log, resourceAttributes } from './logging.ts';

const sdk = startNodeSdk({
  resourceAttributes,
  // A list here replaces the SDK's own processors, so it must name the exporter too.
  spanProcessors: [
    removeErrorText(),
    new BatchSpanProcessor({
      exporter:
        process.env.OTEL_EXPORTER_OTLP_PROTOCOL === 'http/json'
          ? new JsonTraceExporter()
          : new ProtobufTraceExporter(),
    }),
  ],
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
