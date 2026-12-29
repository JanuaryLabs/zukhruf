# The level of a request follows its HTTP status

Amended on 2026-12-29 (#11950): a 4xx event has no stack on the causes of its error either.

Amended on 2026-12-17 (#6717) after the review of the package: any 4xx event at `error` becomes `warn`, thrown or returned, as Meddit's rule and the OpenTelemetry HTTP conventions say. An enricher cannot tell a thrown 4xx from a returned 4xx after a logged error: evlog's Hono middleware logs the error that `onError` handled with the same `log.error()` call. A 5xx raises the level to `error` and keeps a `fatal` event at `fatal`. A unit of work of `withWideEvent()` (method `INTERNAL`) is outside the rule: it answers no client, so a throw stays at `error` whatever status its error has (ADR 0005). The Decision below reads with these changes.

Amended on 2026-12-21 by [ADR 0010](./0010-an-error-keeps-its-own-scalar-fields-and-those-of-its-causes.md): on every 4xx the error keeps its own scalar fields and those of its causes, not only its name, message, status and cause; the stack is still removed.

Status: Accepted 2026-12-17 (backlog #6717).

Decision-makers: the zukhruf session of 2026-12-17, from the OpenTelemetry HTTP conventions and Meddit's rule; Ezz on the change for text2sql ("Accept the breaks", 2026-12-17).

evlog sets the level of a wide event from the log calls, not from the response: its Hono middleware logs every error that `onError` handled at `error` (`dist/hono/index.mjs:55`), and a handler that returns a 5xx logs at `info`. evlog has no rule that reads the status (no `>= 400` or `>= 500` test in its dist, 2026-12-17). The nine copies disagree: factory, whatisgoingon, datahub and gi-backend log a thrown 4xx at `error`; blackboard logs a returned 4xx at `warn`; text2sql removes the error of a 4xx and logs its own warning.

## Decision

The plugin `level-from-status` of `serverPreset()` sets:

- a 5xx, returned or thrown: `error`;
- a thrown 4xx: `warn`;
- a returned 4xx: the level of its log calls;
- on every 4xx, the error keeps its name, message, status and cause, without the stack.

A 4xx is the client's error, so no line of the server is at fault, and the stack has no value. The OpenTelemetry HTTP semantic conventions leave the status of a server span unset for a 4xx and set it to error for a 5xx. This is Meddit's rule (`apps/backend/src/logging.ts:178-190`).

The rule is an enricher, so it runs only inside evlog's request pipeline and inside `withWideEvent()`.

## Considered Options

- **`warn` for every 4xx (blackboard).** A returned 4xx, such as a 404 for a missing record, is a normal answer.
- **`error` for a thrown 4xx (factory, datahub).** It pages on-call for a client's mistake.
- **Remove the error of a 4xx (text2sql `hono.ts:90-92`).** The event loses the cause that tells which check refused the request.

## Consequences

- text2sql's ClickStack views see a 4xx with its error and without the stack. Ezz accepted this on 2026-12-17.
- An app that alerts on `error` rows gets fewer alerts for 4xx.

## Confirmation

- evlog 2.40.1 `dist/hono/index.mjs:45-56`.
- Meddit `apps/backend/src/logging.ts:171-190`; Serilog.AspNetCore `RequestLoggingOptions.GetLevel` (the same idea in .NET).
