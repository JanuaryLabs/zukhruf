# Events leave over OTLP through the OpenTelemetry SDK

Status: Accepted 2027-01-01 (#12169).

Decision-makers: Ezz ("zoom out, and even if there's a chance for log refactoring where we have less functionality we maintain ourselves, would be better", and "no backward compatibility"); the session of that day on the rest, from the source of evlog 2.41.0, 2.42.0 and 3.0.0-beta.7 and of the OpenTelemetry SDK 3.2.0.

An app sent its events with a `RemoteSink` over evlog's `createOTLPDrain()`, beside the OpenTelemetry SDK that sends its spans and metrics. It had two senders to one store, each with its own batches, retries and stop. evlog's sender gives an event outside a request the name of the service as its text, so a list of production logs read `server` on each line, and it has no option for another text.

## Decision

`sendEventsToOpenTelemetry(logger)` of `@zukhruf/evlog/opentelemetry` is an evlog drain plugin that gives each event to a logger of OpenTelemetry's Logs API. The specification gives that API to logging libraries for this use (https://opentelemetry.io/docs/specs/otel/logs/api/). The SDK batches, retries and sends. The README names no other way to send over OTLP.

- evlog still makes, levels and redacts each event, and prints it. The plugin gets what every drain gets.
- The app gives the plugin a `LoggerProvider` of its own. Thus events leave before the tracing starts and after it stops, and no event meets `sendLogRecordsToEvlog()` ([ADR 0016](./0016-the-log-records-of-opentelemetry-go-through-evlog.md)), which would send it around without end.
- An error is the `exception` of the record. Its `code` stays under `error`, as the SDK would take it for the type of the exception.

## Considered Options

- **A wrapper around evlog's `createOTLPDrain()` that carries the text in `service`.** Built first (507455f75) and never released. It kept the second sender, and used a field for what it is not.
- **An own OTLP sender.** Not selected. The encoding, the headers and the retries belong to OpenTelemetry.

## Consequences

- An attribute keeps its nesting: a query reads `exception.message`, and no longer `error.message`.
- The `http.*` attributes that evlog's sender added are on the span of the request only.
- A batch that the store refuses is reported to OpenTelemetry's `diag` logger with its cause, and no longer as a `LogsDroppedWarning` with a count.
- `RemoteSink` stays for the stores that evlog has an adapter for, such as Sentry.

## Confirmation

- `src/opentelemetry/send-events-to-opentelemetry.test.ts`: a real `LoggerProvider` and evlog's own request middleware.
- On the day of the decision, events went through an OpenTelemetry Collector 0.167.0 with a `shutdown()` right after the last one, and all arrived.
