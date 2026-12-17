# A unit of work outside a request is one wide event on evlog's toolkit

Status: Accepted 2026-12-17 (backlog #6717).

Decision-makers: Ezz on the name ("withWideEvent", 2026-12-17); the zukhruf session of 2026-12-17 on the rest.

education and cold-ambulance write one wide event for each boot phase, listen and shutdown (`withOperationLogger`, education `apps/backend/src/core/logging.ts:146-181`); claude-pool builds one for each of its requests with `createRequestLogger` (`tools/claude-pool/pool.ts:1034-1067`). A bare `log.info()` runs no plugin, so its event misses the level rule, the fields and the trace ids (`audit-*.mjs:872-913`). evlog has `withEvlog` only for Workers (`dist/workers.d.mts:107`). Its toolkit exports `createMiddlewareLogger`, whose `finish({ status, error })` runs the enrichers and the drains of every plugin, and `createLoggerStorage` (`dist/toolkit.d.mts:14`).

## Decision

`withWideEvent(name, work)` runs `work` with a logger from `createMiddlewareLogger`, inside the storage of `createLoggerStorage`, so `useLogger()` works inside the work. It finishes the event with the outcome. A throw logs the error at `error` and throws it again. Every plugin runs on the event.

## Considered Options

- **`withOperation`.** OpenTelemetry uses "operation" for a span name. Ezz chose `withWideEvent`, evlog's own term.
- **Bare `log.info()` for each phase (factory, Meddit).** It runs no plugin.

## Consequences

- The `@zukhruf/nx` preset logs its boot and shutdown with `withWideEvent()`.

## Confirmation

- evlog 2.40.1 `dist/toolkit.d.mts:14`, `dist/middleware-*.d.mts:42-80`.
- OpenTelemetry `tracer.startActiveSpan(name, fn)`; .NET `ILogger.BeginScope`.
