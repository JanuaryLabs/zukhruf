# The error text of a span is removed by a span processor of this package

Status: Accepted 2026-12-28 (backlog #11901).

Decision-makers: Ezz, on the move from semantic-layer to this package ("Move, then delete", 2026-12-28); the semantic-layer session of 2026-12-28 on the shape, from the source of the OpenTelemetry SDK.

An instrumentation records the text of an error on its span. `@hono/otel` 1.4.1 records the message and the stack of the error of a 5xx (`dist/index.mjs:139-143`). `@opentelemetry/instrumentation-tedious` 0.46.0 puts the message of SQL Server on the span status (`dist/instrumentation.mjs:128`). Such a message can quote a value of the data, and it leaves the server with the span. The redaction of this package reads wide events only.

## Decision

`removeErrorText()` of `@zukhruf/evlog/opentelemetry` is a span processor that removes the text of errors from each span before a processor exports it. In `onEnding`, it sets the status again with its code only, and deletes `exception.message` and `exception.stacktrace` from each event. The status code, `exception.type`, the event and all other attributes stay.

- It lives in this package because the redaction of what leaves a server is already the job of this package for logs.
- This is an early extraction, by Ezz's decision. The Rule of Three asks for three places, and there is one: `apps/server/src/instrumentation.ts` of semantic-layer. Ezz also decided that the node-app template of `@zukhruf/nx` gets it (#11901).
- `@opentelemetry/sdk-trace` is an optional peer, and only its types are imported, so `traceContext()` runs without it. `@opentelemetry/semantic-conventions` is a dependency, because the module imports the attribute names at run time.

## Considered Options

- **An option of OpenTelemetry.** There is none in `sdk-trace` 3.2.0: `SpanLimits` limits the count and the length of attributes and not which ones, and neither `recordException` nor `setStatus` has a switch for the text (`dist/Span.mjs`).
- **Remove the text in `onEnd`.** Not selected. The span has ended there, so `setStatus` does nothing (`dist/Span.mjs`, `_isSpanEnded`), and the result would depend on the order of the processors.
- **Remove the text in a collector.** Not selected. The text has then already left the server.

## Consequences

- `onEnding` is optional in `SpanProcessor` and marked `@experimental` (`dist/SpanProcessor.d.mts:24`). The processor is an object literal with the return type `SpanProcessor`, so the package stops compiling if the hook leaves the interface.
- Text that an instrumentation puts in another attribute stays.

## Confirmation

- `src/opentelemetry/remove-error-text.test.ts`: a real `TracerProvider` exports a span with a recorded exception and an error status. The exported span holds the message nowhere, and keeps its status code and `exception.type`. The test failed on each of six breaks made in memory: an empty `onEnding`, each of its three removals left out, the status code lost, and the event dropped.
- With `onEnding` taken out of `SpanProcessor` in memory, the compiler gives an error on the `onEnding` line of `remove-error-text.ts`.
- `dist/MultiSpanProcessor.mjs:21-26` and `dist/Span.mjs:188-191` of `sdk-trace` 3.2.0: each `onEnding` runs before the first `onEnd`, so the place of `removeErrorText()` in the list does not matter to an exporting processor.
