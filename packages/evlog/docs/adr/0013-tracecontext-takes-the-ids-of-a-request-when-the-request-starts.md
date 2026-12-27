# traceContext() takes the ids of a request when the request starts

Status: Accepted 2026-12-27 (backlog #11634).

Decision-makers: Ezz, on the fix in this package (2026-12-27); the semantic-layer session of 2026-12-27 on the shape, from evlog's source and the probes below.

[ADR 0007](./0007-evlogs-default-enrichers-are-on-in-every-app.md) had `traceContext()` read `trace.getActiveSpan()` in an enricher, which runs when the event is emitted. evlog emits the event of a streamed answer (`text/event-stream`) only when its body ends (`shouldDeferEmitForResponse` and `finishWithResponse`, evlog 2.41.0). When a chunk of the body is buffered before the consumer reads it, the consumer's read drives the last pull, and the emit runs in the reader's context: with no span the event has no ids, and inside another span it has that span's ids. In semantic-layer, 38 of 53 request events of an MCP server had no `traceId` (its #11614).

## Decision

`traceContext()` is a plugin with two hooks. `onRequestStart` puts the ids of the active span on the request's logger. The enricher sets the ids of the span that is active at the emit only on an event that has no `spanId` yet.

- `onRequestStart` runs inside evlog's middleware while the request is in its context, so the middleware that starts the server span is mounted before `requestLogging()`.
- evlog calls no `onRequestStart` for an event of `log.fork()` or for a client's event, so the enricher still serves each event that has no `spanId`.
- The enricher reads `spanId` and not `traceId`: evlog's own trace enricher gives a `traceId` from a `traceparent` header and no `spanId`, and it keeps a `traceId` that is already set (`dist/enrichers.mjs:172`). So the active span's ids still win over the header's, as ADR 0007 decided.

## Considered Options

- **Take the ids in `requestLogging()`.** Not selected. evlog's `onRequestStart` is the extension point for exactly this, and it also serves an app that mounts evlog's middleware itself.
- **Keep the enricher and overwrite at the emit.** REJECTED: a body that is read inside another span would give the event that span's ids.

## Consequences

- An event that arrives with a `spanId` of its own keeps it. Before, the span that was active at the emit overwrote it.

## Confirmation

- `src/opentelemetry/trace-context.test.ts`: a streamed answer whose body ends after the span, one with a `traceparent` header, and one whose body is read inside another span, each with the ids of the request's span. Each failed before the change, the first with `traceId: undefined`.
- A probe on the old code over HTTP with `@hono/node-server`: a body with a chunk written before the reader asks loses the ids, and one whose reader already waits keeps them.
- `@hono/otel` 1.4.1 calls `next()` inside `startActiveSpan` (`dist/index.mjs:175-186`, read, not run here).
