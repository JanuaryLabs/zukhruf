import type { SpanProcessor } from '@opentelemetry/sdk-trace';
import { getLogger } from 'evlog/hono';

/** Copies these attributes of each span of a request to the log event of the request, as the span starts. */
export function logSpanAttributes(names: readonly string[]): SpanProcessor {
  return {
    onStart(span) {
      const found = names.flatMap((name) => {
        const value = span.attributes[name];
        return value === undefined ? [] : [[name, value] as const];
      });
      if (found.length > 0) getLogger()?.set(Object.fromEntries(found));
    },
    onEnd() {},
    async forceFlush() {},
    async shutdown() {},
  };
}
