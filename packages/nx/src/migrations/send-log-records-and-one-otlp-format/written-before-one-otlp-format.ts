/** src/instrumentation.ts as node-app wrote it before #12026 and #12029: it lost each log record of an instrumentation, and a variable picked the format of the spans. */
export const instrumentationTsWithProtocolChoice = `import { OTLPTraceExporter as JsonTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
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

/** The variables in src/env.ts that picked the format of the spans and the logs, as node-app wrote them before #12029. */
export const protocolVariables = `  // The SDK also takes grpc, over which evlog sends no log.
  OTEL_EXPORTER_OTLP_PROTOCOL: z
    .enum(['http/json', 'http/protobuf'])
    .optional(),
  OTEL_EXPORTER_OTLP_LOGS_PROTOCOL: z
    .enum(['http/json', 'http/protobuf'])
    .optional(),
`;

/** The end of the options of createOTLPDrain in src/logging.ts, as node-app wrote it before #12029. */
export const drainOptions = `    semanticConventions: true,
    resourceAttributes,
`;
