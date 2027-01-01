import type { Writable } from 'node:stream';

import type { LogLevel, WideEvent } from 'evlog';
import { type DrainFn, defineDrain, formatEventSummary } from 'evlog/toolkit';

// Cloud Logging's LogSeverity names (google.logging.type.LogSeverity); fatal is
// CRITICAL, as Google maps OpenTelemetry's FATAL.
const SEVERITY: Record<LogLevel, string> = {
  trace: 'DEBUG',
  debug: 'DEBUG',
  info: 'INFO',
  warn: 'WARNING',
  error: 'ERROR',
  fatal: 'CRITICAL',
};

// A bare log.info() event has a message or a name, and no request. Copied in
// opentelemetry/send-events-to-opentelemetry.ts (docs/copied-code.md).
function summaryOfBareEvent(event: WideEvent): string {
  if (typeof event.message === 'string') return event.message;
  return typeof event.event === 'string' ? event.event : event.service;
}

// The special fields of Cloud Logging's structured logging: the agent moves
// them out of jsonPayload into the LogEntry. A trace links to Cloud Trace only
// as its resource name, projects/<id>/traces/<trace id>, so the drain takes
// the project id. The agent reads the time of the entry from an RFC 3339
// `time`, or from a `timestamp` only as an object of seconds and nanos
// (https://cloud.google.com/logging/docs/structured-logging); evlog's ISO
// string `timestamp` would be left in the payload, and the entry would get the
// time the agent read the line, so a batch would lose its order.
function toLogEntry(projectId: string, event: WideEvent): string {
  const { level, traceId, spanId, timestamp, ...payload } = event;
  return JSON.stringify({
    ...payload,
    time: timestamp,
    severity: SEVERITY[level],
    message: formatEventSummary(event) || summaryOfBareEvent(event),
    ...(typeof traceId === 'string' && {
      'logging.googleapis.com/trace': `projects/${projectId}/traces/${traceId}`,
    }),
    ...(typeof spanId === 'string' && {
      'logging.googleapis.com/spanId': spanId,
    }),
  });
}

// evlog has no Cloud Logging adapter (ADR 0006): this one writes one
// structured JSON line for each event to stdout, which the Cloud Run and GKE
// logging agents read. The stream is an input, as pino's destination and Go's
// slog.NewJSONHandler(w) take theirs.
export function createCloudLoggingDrain(options: {
  projectId: string;
  stream?: Writable;
}): DrainFn {
  const { projectId, stream = process.stdout } = options;
  return defineDrain({
    name: 'google-cloud',
    resolve: () => ({}),
    send: (events) => {
      const lines = events.map((event) => toLogEntry(projectId, event));
      stream.write(`${lines.join('\n')}\n`);
      return Promise.resolve();
    },
  });
}
