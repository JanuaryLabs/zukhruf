import type { SpanProcessor } from '@opentelemetry/sdk-trace';
import {
  ATTR_EXCEPTION_MESSAGE,
  ATTR_EXCEPTION_STACKTRACE,
} from '@opentelemetry/semantic-conventions';

export function removeErrorText(): SpanProcessor {
  // Returned as a literal, so it stops compiling if the experimental onEnding
  // leaves SpanProcessor.
  return {
    onStart() {},
    onEnding(span) {
      span.setStatus({ code: span.status.code });
      for (const { attributes } of span.events) {
        delete attributes?.[ATTR_EXCEPTION_MESSAGE];
        delete attributes?.[ATTR_EXCEPTION_STACKTRACE];
      }
    },
    onEnd() {},
    async forceFlush() {},
    async shutdown() {},
  };
}
