# evlog's default enrichers are on in every app

Superseded in part on 2026-12-27 (#11634) for when `traceContext()` reads the active span. It reads the span of a request at the request's start, not after the default enrichers, because evlog emits the event of a streamed answer when its body ends, outside the request's span. The default trace enricher keeps a `traceId` that is already set (evlog 2.41.0 `dist/enrichers.mjs:172`), so the active span's ids still win over a `traceparent` header's. An event with no `spanId` at its emit still gets its ids after the default enrichers. ([ADR 0013](./0013-tracecontext-takes-the-ids-of-a-request-when-the-request-starts.md)).

Status: Accepted 2026-12-17 (backlog #6717).

Decision-makers: Ezz ("On everywhere", 2026-12-17).

evlog's `createDefaultEnrichers()` (`evlog/enrichers`) adds the user agent, the request and response sizes, the trace context of an incoming `traceparent` header, and geo data from platform headers. virtual-care, education and cold-ambulance turn them on (`app.ts:38-43` in the last two). Meddit holds health data, so the question was whether it gets the user agent and geo data too.

## Decision

`serverPreset()` registers them as the plugin `default-enrichers` in every app, Meddit included. They are a plugin and not the `enrich` option, because `toLoggerConfig()` keeps `plugins` and drops `enrich` (`define-*.mjs:93-112`). `traceContext()` of `./opentelemetry` runs after them and overwrites the trace ids with the active span's.

## Considered Options

- **Off, with each app turning them on.** Ezz chose on everywhere.

## Consequences

- Meddit's events carry the user agent and geo data of each request.

## Confirmation

- evlog 2.40.1 `dist/enrichers.d.mts:39-82`, `dist/define-*.mjs:93-112`.
