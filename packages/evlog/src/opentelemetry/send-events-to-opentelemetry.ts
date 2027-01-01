import {
  type Logger,
  ROOT_CONTEXT,
  SeverityNumber,
  TraceFlags,
  context,
  trace,
} from '@opentelemetry/api';
import {
  type EvlogPlugin,
  type LogLevel,
  type WideEvent,
  drainPlugin,
} from 'evlog';
import { formatEventSummary, isPlainObject } from 'evlog/toolkit';

const SEVERITY: Record<LogLevel, SeverityNumber> = {
  trace: SeverityNumber.TRACE,
  debug: SeverityNumber.DEBUG,
  info: SeverityNumber.INFO,
  warn: SeverityNumber.WARN,
  error: SeverityNumber.ERROR,
  fatal: SeverityNumber.FATAL,
};

// A bare log.info() event has a message or a name, and no request. Copied in
// google-cloud/cloud-logging-drain.ts (docs/copied-code.md).
function summaryOfBareEvent(event: WideEvent): string | undefined {
  if (typeof event.message === 'string') return event.message;
  return typeof event.event === 'string' ? event.event : undefined;
}

function contextOfEvent({ traceId, spanId }: WideEvent) {
  if (typeof traceId !== 'string' || typeof spanId !== 'string')
    return context.active();
  return trace.setSpanContext(ROOT_CONTEXT, {
    traceId,
    spanId,
    traceFlags: TraceFlags.NONE,
  });
}

// The resource of the logger's provider names the service, so the event's own
// service and build fields are left to it.
export function sendEventsToOpenTelemetry(logger: Logger): EvlogPlugin {
  return drainPlugin('opentelemetry', ({ event }) => {
    const {
      timestamp,
      level,
      service,
      environment,
      version,
      commitHash,
      region,
      traceId,
      spanId,
      ...fields
    } = event;
    const record = {
      timestamp: new Date(timestamp),
      severityNumber: SEVERITY[level],
      severityText: level.toUpperCase(),
      ...(typeof event.event === 'string' && { eventName: event.event }),
      body: formatEventSummary(event) || summaryOfBareEvent(event),
      context: contextOfEvent(event),
    };
    if (!isPlainObject(fields.error)) {
      logger.emit({ ...record, attributes: fields });
      return;
    }
    // The SDK takes the code of an exception for its type, so the code stays
    // with the error's own fields.
    const { name, message, stack, ...error } = fields.error;
    logger.emit({
      ...record,
      attributes: { ...fields, error },
      exception: { name, message, stack },
    });
  });
}
