# The log records of OpenTelemetry go through evlog

Status: Accepted 2026-12-30 (semantic-layer backlog #12019).

Decision-makers: the semantic-layer session of 2026-12-30, from the source of evlog and of the OpenTelemetry SDK.

A server that sends its logs with evlog starts OpenTelemetry with `logRecordProcessors: []`. An instrumentation that emits log records, such as `@eltjs/elt-opentelemetry`, then has no reader: a probe with the empty list received no record. The host wrote the same events again by hand.

## Decision

`sendLogRecordsToEvlog()` of `@zukhruf/evlog/opentelemetry` is a log record processor that writes each record as one event of evlog's `log`.

- The level follows the ranges of OpenTelemetry's `severityNumber`. Fatal (21-24) is `error`, and a record with no severity is `info`.
- `event` is the event name of the record, or the name of its instrumentation scope. A text body is `message`, and any other body is `body`. The attributes are fields.
- `exception.type`, `exception.message` and `exception.stacktrace` become `error` and are not repeated as attributes, so a sink for an error tracker makes an issue from it.
- `traceId` and `spanId` come from the record's own span context. evlog runs no enricher on an event of `log`, so `traceContext()` does not give them.
- `forceFlush` and `shutdown` do nothing, because each sink of evlog has its own flush.
- `@opentelemetry/sdk-logs` is an optional peer, and only its types are imported, as with `@opentelemetry/sdk-trace` in [ADR 0014](./0014-the-error-text-of-a-span-is-removed-by-a-span-processor-of-this-package.md).
- This is an early extraction. The Rule of Three asks for three places, and one host needed it on that day. The node-app template of `@zukhruf/nx` writes it for each new backend too (#12026).

## Considered Options

- **OpenTelemetry's OTLP log exporter in `logRecordProcessors`.** Not selected. Its records do not pass through evlog, so they get no redaction, reach no error tracker sink and do not show on the console. The server would also have a second path for its logs, with its own settings.
- **Write the events again in each host.** Not selected. It repeats what the instrumentation already emits, once for each event.

## Consequences

- The event has the time at which evlog writes it, not the `timestamp` of the record. The two differ only when an instrumentation sets a `timestamp` of its own.
- An event of `log` goes through evlog's level filter, sampling and redaction, and no enricher or level rule of `serverPreset()` runs on it.

## Confirmation

- `src/opentelemetry/send-log-records-to-evlog.test.ts`: a real `LoggerProvider` and evlog's own drain. An error record emitted while another span is active has the ids of its own span, and a password and an email in the body and in the exception's message leave masked.
