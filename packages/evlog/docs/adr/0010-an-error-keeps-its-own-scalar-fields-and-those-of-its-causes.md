# An error keeps its own scalar fields and those of its causes

Amended on 2026-12-29 (#11950): the last error of an event replaces the one before it, where evlog 2.41.0 merges the two and an event had the name of one error with the `errno` of another. evlog 3 replaces it too. The plugin also reads an `error` in the fields of `set()` and of each level method, not only `logger.error()`.

The file sink that this record names left the package on 2026-12-27 (#11645; [ADR 0009](./0009-each-sink-is-its-own-drain-plugin-and-the-fields-of-every-event-are-their-own-plugin.md), its first paragraph). The decision stays true.

Status: Accepted 2026-12-21 (backlog #9489).

Decision-makers: the zukhruf session of 2026-12-21 on #9489, from the error serializers of pino, winston and Sentry and from evlog's extension points.

ADR 0006 copied a list of six Node keys (`errno`, `syscall`, `path`, `exitCode`, `signalName`, `command`) and the members of an `AggregateError` into the event, because evlog 2.40.1 serializes an error through a fixed list of keys (`serialize-error-*.mjs:5-16`: `code`, `status`, `statusText`, `statusCode`, `statusMessage`, `data`, `internal`, `why`, `fix`, `link`). Every other library's error lost its fields. A probe on 2026-12-21 with semantic-layer's `logging.ts` (`serverPreset()` and a `FileSink`) logged a `SqlServerError` of `@zukhruf/sql`, whose own fields are `number`, `state`, `severity`, `procedure`, `lineNumber`, `isTransient` and `cause`, with a bare `log.error({ event, error })` and with `withWideEvent(name, () => { throw error })`. Both events kept only `name`, `message`, `stack` and `code`. A list of keys for each library cannot keep up with the libraries.

The leading loggers copy the error's own keys, whatever they are:

- pino-std-serializers 7.1.0 `err` copies each enumerable key, own or inherited, with its value as it is (`lib/err.js:28-39`), serializes an error-valued key again, and puts the members of an `AggregateError` in `aggregateErrors` (`lib/err.js:24-26`). It follows the causes only to join their messages and stacks (`lib/err-helpers.js:46-64`).
- winston's `errors` format (logform 2.7.0) copies each own enumerable key with `Object.assign` (`errors.js:30-35`), and the cause only when asked (`errors.js:39`).
- Sentry's `extraErrorData` (`@sentry/core` 10.78.0) copies each own enumerable key, `Object.keys`, except its native keys (`integrations/extraerrordata.js:45-63`), and one cause's keys (`:64-71`), then normalizes the result to a depth of 3 (`:11, :31`). Its `linkedErrors` follows at most 5 causes (`integrations/linkederrors.js:6`).

evlog's extension points: a plugin's `extendLogger` runs on a logger that `createMiddlewareLogger()` builds (`middleware-*.mjs:327`, `globalRegistry-*.mjs:37-45`), which a request and a `withWideEvent()` unit of work use, so it sees the live error before `logger.error()` serializes it and merges it into a plain-record `error` that the context already holds (`audit-*.mjs:1455-1466`). Redaction runs after, on the whole event, when it is emitted (`audit-*.mjs:897-898`). An enricher sees only the serialized event (ADR 0006).

## Decision

`serverPreset()` holds the plugin `error-fields` (`src/error-fields.ts`), which replaces `node-error-keys`. Its `extendLogger` copies, before evlog serializes the error:

- each own enumerable key of the error whose value is a data property holding a string, a number, a boolean, a bigint (as its decimal string) or an array of those. A getter is not run. A key that holds an object, a function, `null` or an array with any other item is not copied. `cause`, `data` and `internal` are left to evlog: it serializes `cause` itself, and keeps `data` and `internal` only when the error's own `toJSON` shows them (`serialize-error-*.mjs:23-28`).
- the members of an `AggregateError` as `errors`, each with its name, message and own scalar fields, as pino keeps them (`aggregateErrors`); `errors` is not enumerable, so it is read by name.
- the same fields of each `Error` in the `cause` chain, under `cause`, for at most 5 causes, as Sentry's `linkedErrors` follows them. The bound also ends a cyclic chain: evlog writes `[Circular]` where the cycle closes, over the deeper copies.

The copy is generic, as in pino, winston and Sentry, so no library's keys are named. It keeps scalars and arrays of scalars only, which is narrower than all three: the fields reach a remote sink only through `AllowedFields`, which lets a scalar or an array of scalars leave and nothing else (ADR 0009), and an object on an error is often a socket, a connection, a request or a driver's whole response, which is large and can hold a secret no path names.

Redaction is unchanged: the copied fields are in the event when evlog redacts it, so a path (`connectionString`), the `secrets` key rule (`accessToken`) and the patterns reach them, on the error and on each cause.

A bare `log.error()` or `log.info({ error })` event still loses the fields. evlog 2.40.1 serializes its error in `createLogMethod` (`audit-*.mjs:1322-1323`) and emits it without `extendLogger`; `redact.transform` runs on it (`audit-*.mjs:514-518`) but sees the serialized clone, not the error. evlog 2.41.0, the newest on npm on 2026-12-21, has the same serializer (byte-identical `serialize-error-*.mjs`) and the same path for a bare event (`audit-*.mjs:1756-1757`), and its `EvlogPlugin` has no new hook. The package does not patch evlog, so the gap waits upstream with backlog #9041.

## Considered Options

- **A list of keys for each library (`number`, `state`, … for SQL Server).** Each library would need a release of this package, and an app's own error classes would never be covered.
- **Every own key with its value as it is, as pino does.** An object field would put a socket, a request or a driver's response into the event and into the file sink, and the remote sink would drop it anyway.
- **Objects normalized to a depth, as Sentry does.** The same objects, cut to a depth; the remote sink still keeps only scalars.
- **The error's `toJSON`, as Sentry also reads.** evlog already reads `toJSON` for `data` and `internal`, and a `toJSON` shapes an HTTP response, not a log.
- **A follow of every cause.** A cyclic or a very long chain would build an unbounded copy before evlog cuts it.

## Consequences

- Each library's error keeps its own scalar fields on request events and `withWideEvent()` events, with no change in an app.
- An event can carry more fields. An app's `AllowedFields` still chooses what leaves for a remote store.
- A bare `log.error()` event keeps only evlog's fixed keys until evlog fixes it.

## Confirmation

- Tests through the package API: `src/server-preset.test.ts` ("a thrown SQL Server error keeps its own fields and its cause's", "a secret field of a logged error and of its cause is masked") and `src/with-wide-event.test.ts` ("a work that throws a SQL Server error logs its own fields and its cause's", "a field of a thrown error that holds an object, a function or a mixed array is not logged", "a cyclic cause chain is logged once around the cycle", "the own fields of a cause chain are logged for 5 causes"). The tests of the Node keys and of an `AggregateError` pass unchanged.
- The evlog 2.40.1 and 2.41.0 lines above, and pino-std-serializers 7.1.0, logform 2.7.0 and `@sentry/core` 10.78.0, read on 2026-12-21.
