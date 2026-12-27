import {
  type SpanContext,
  isSpanContextValid,
  trace,
} from '@opentelemetry/api';
import { type EvlogPlugin, definePlugin } from 'evlog';

type TraceIds = Pick<SpanContext, 'traceId' | 'spanId'>;

function activeTraceIds(): TraceIds | undefined {
  const span = trace.getActiveSpan()?.spanContext();
  if (span === undefined || !isSpanContextValid(span)) return undefined;
  return { traceId: span.traceId, spanId: span.spanId };
}

export function traceContext(): EvlogPlugin {
  return definePlugin({
    name: 'trace-context',
    // evlog 2.41.0 emits the event of a streamed answer when its body ends,
    // where no span, or the reader's span, can be the active one.
    onRequestStart({ logger }) {
      const ids = activeTraceIds();
      if (ids !== undefined) logger.set(ids);
    },
    // evlog calls no onRequestStart for a log.fork() or a client's event. Only
    // spanId tells that the ids are set: a traceparent header gives a traceId.
    enrich({ event }) {
      if (event.spanId === undefined) Object.assign(event, activeTraceIds());
    },
  });
}
