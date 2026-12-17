import { isSpanContextValid, trace } from '@opentelemetry/api';
import { type EnrichContext, type EvlogPlugin, enricherPlugin } from 'evlog';

// evlog's own trace enricher reads only an incoming traceparent header, never
// the active OpenTelemetry context, so a request's server span and a job's span
// would not reach the event without this enricher. evlog runs enrichers in the
// order the plugins were registered (createPluginRunner in
// globalRegistry-*.mjs), so an app registers it after serverPreset()'s
// plugins, and the active span's ids overwrite the header's (ADR 0007). The
// read is @opentelemetry/instrumentation-pino's (instrumentation.mjs:80).
function setTraceIds({ event }: EnrichContext): void {
  const span = trace.getActiveSpan()?.spanContext();
  if (span === undefined || !isSpanContextValid(span)) return;
  event.traceId = span.traceId;
  event.spanId = span.spanId;
}

export function traceContext(): EvlogPlugin {
  return enricherPlugin('trace-context', setTraceIds);
}
