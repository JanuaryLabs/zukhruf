import { SeverityNumber } from '@opentelemetry/api';
import type { LogRecordProcessor } from '@opentelemetry/sdk-logs';
import {
  ATTR_EXCEPTION_MESSAGE,
  ATTR_EXCEPTION_STACKTRACE,
  ATTR_EXCEPTION_TYPE,
} from '@opentelemetry/semantic-conventions';
import { log } from 'evlog';

type Level = 'debug' | 'info' | 'warn' | 'error';

function evlogLevel(severity: SeverityNumber | undefined): Level {
  if (severity === undefined || severity === SeverityNumber.UNSPECIFIED) {
    return 'info';
  }
  if (severity >= SeverityNumber.ERROR) return 'error';
  if (severity >= SeverityNumber.WARN) return 'warn';
  if (severity >= SeverityNumber.INFO) return 'info';
  return 'debug';
}

export function sendLogRecordsToEvlog(): LogRecordProcessor {
  return {
    onEmit(record) {
      const {
        [ATTR_EXCEPTION_TYPE]: name,
        [ATTR_EXCEPTION_MESSAGE]: message,
        [ATTR_EXCEPTION_STACKTRACE]: stack,
        ...attributes
      } = record.attributes;
      const event: Record<string, unknown> = {
        ...attributes,
        event: record.eventName ?? record.instrumentationScope.name,
      };
      if (typeof record.body === 'string') event.message = record.body;
      else if (record.body !== undefined) event.body = record.body;
      if (name !== undefined || message !== undefined || stack !== undefined) {
        // evlog masks a secret in the text of an error only when its name and
        // its message are both strings (isErrorShaped).
        event.error = { name: name ?? 'Error', message: message ?? '', stack };
      }
      // evlog runs no enricher on an event of `log`, so traceContext() does not
      // reach it.
      if (record.spanContext !== undefined) {
        event.traceId = record.spanContext.traceId;
        event.spanId = record.spanContext.spanId;
      }
      log[evlogLevel(record.severityNumber)](event);
    },
    async forceFlush() {},
    async shutdown() {},
  };
}
