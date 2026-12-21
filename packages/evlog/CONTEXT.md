# evlog for Node servers

How a Node server that uses Hono writes its logs with evlog: one wide event for each request or unit of work, its level, its redaction, and the sinks that take it. The words are evlog's where it has one, and OpenTelemetry's for HTTP. The words below have one meaning each in the documents of this package.

## Language

### The event

**Wide event**:
One structured record for one request or one unit of work, with every field that the work collected. evlog's term (evlog README: "wide events").
_Avoid_: Log line, log entry (a wide event is not one line of text), canonical log line

**Unit of work**:
Work outside a request that gets its own wide event: a boot phase, a job, a shutdown. `withWideEvent()` writes it.
_Avoid_: Operation (OpenTelemetry uses it for a span name), task

**Bare event**:
An event of `log.info()`, `log.warn()` or `log.error()` outside a request and outside a unit of work. evlog runs no plugin on it (`audit-*.mjs:872-913`).
_Avoid_: Plain log

**Route template**:
The route that answered a request, such as `/patients/:id`, set as the `route` field. OpenTelemetry's `http.route`. A request that no route answered (Hono's `notFound`) has none.
_Avoid_: Path (the path holds the ids), log path

**Client closed request**:
A request whose client left before the response. Its status is 499, as nginx names it.
_Avoid_: Aborted request, cancelled request

### The rules

**Level from status**:
The rule that sets the level of a request's wide event from its HTTP status: a 5xx raises it to `error` (a `fatal` event stays `fatal`), and a 4xx event at `error` becomes `warn`, thrown or returned. A `withWideEvent()` event (method `INTERNAL`) is outside the rule. ADR 0002.
_Avoid_: Severity promotion, promote server errors

**Server preset**:
The evlog config that every server `extends`: redaction, the level rule, the default enrichers and the error fields: the own scalar fields of a logged or thrown error and of its causes. `serverPreset()`.
_Avoid_: Base config, event policy

**Redaction**:
Masking a secret in an event before any output or sink sees it. evlog's `redact`: built-in maskers, paths and patterns.
_Avoid_: Scrubbing, sanitizing

**Enricher**:
A plugin hook that adds fields to a wide event after it is emitted and before the sinks get it. evlog's `enrich`.
_Avoid_: Decorator, middleware

**Event fields**:
The fields that an app puts on each request event and each `withWideEvent()` event, such as `component`. The enricher plugin `eventFields()`. A bare event does not get them until evlog fixes it (backlog #9041). ADR 0009.
_Avoid_: Base fields (pino's word), global fields

### The sinks

**Sink**:
A destination of wide events: a file, an OTLP collector, Better Stack, Sentry, Cloud Logging. Each sink is one evlog drain plugin: `FileSink` for the file on the machine, `RemoteSink` for an evlog adapter. evlog calls the function a drain.
_Avoid_: Transport (pino's word), exporter (OpenTelemetry's word for traces)

**Remote sink**:
A sink that sends events off the machine. `RemoteSink`. It can take `AllowedFields`.
_Avoid_: Cloud sink

**Allowed fields**:
The dotted keys of a wide event that may leave the machine through one remote sink. `AllowedFields`, the `allowedFields` option of `RemoteSink`.
_Avoid_: Allow-list, keep keys (the collector's word for the same list)

**Issue**:
An `error` or `fatal` wide event without a 4xx status, sent to a Sentry-protocol error tracker as one Sentry error event, which the tracker groups with the same errors. `createSentryIssuesDrain()` sends issues and nothing else. Sentry's term. ADR 0011.
_Avoid_: Error log (the event is not a log line), exception (Sentry's word for the error inside the event)

**Dropped batch**:
A batch of events that a sink's pipeline did not deliver: the store refused it, or the buffer was full. Each sink reports its own with `LogsDroppedWarning`. A `RemoteSink` with `recordDropsIn` also writes it into a `FileSink` (`recordDrop()`).
_Avoid_: Lost logs, undelivered

### The places

**Context storage**:
Hono's `contextStorage()` of `hono/context-storage`: the request's `Context` through `getContext()` and `tryGetContext()`, in any function that the request calls. Every app registers it.
_Avoid_: Request scope, async context (the Node mechanism under it)

**Client log**:
An event that a browser page of the app sends to the server through `clientLogs()`. It has `source: 'client'`. evlog's term (`onClientLog`).
_Avoid_: Renderer log (text2sql's word), browser telemetry
