# Errors go to a Sentry-protocol tracker as issues only, until evlog has the option

Superseded on 2026-12-24 (semantic-layer #9836) by [ADR 0012](./0012-errors-reach-a-sentry-protocol-tracker-through-evlogs-own-sender-given-the-errors-only.md): the package has no Sentry drain; a host gives evlog's own sender only its errors.

Status: Proposed 2026-12-21.

Decision-makers: Ezz ("Go", 2026-12-21: a log source for the logs, a linked error tracking application, and an issues-only drain in this package); the semantic-layer session of 2026-12-21 on building the drain on `@sentry/core`.

A host sends its logs to a Better Stack log source through evlog's `evlog/better-stack` drain, and its errors to a Better Stack error tracking application, which speaks the Sentry protocol through a DSN. evlog's `createSentryDrain({ issues: true })` cannot send the errors alone:

- `sendBatchToSentry` sends every event as a Sentry log item first, then, with `issues`, each `error` or `fatal` event without a 4xx status as an error event (evlog 2.40.1 `dist/adapters/sentry.mjs:439-471`; 2.41.0, the newest, the same). No option stops the log items.
- Probed on 2026-12-21 against real Better Stack objects, deleted since: Better Stack stores those log items in the application's own table, even when the application was created with `correlate_with_source_id` of the log source. An application is not a log source (the sources API answers 404): it has no log retention setting and no live tail. So each log is stored twice, once in the source and once in the application.
- With `issues: true`, Better Stack made an issue of a failed `withWideEvent()` job and of a bare `log.error()`, grouped, with the event's environment and release, its status and the job's fields.
- `evlog/sentry` exports `toSentryErrorEvent(event, config)`. It does not export its DSN parser, its envelope builder, its client-error rule or its rate-limit state.

## Decision

`createSentryIssuesDrain({ dsn })` of `@zukhruf/evlog/sentry` is an evlog drain (`defineDrain`) that a `RemoteSink` wraps (ADR 0009). For each `error` or `fatal` event without a 4xx status it sends one envelope with one `event` item and nothing else. The event is evlog's own `toSentryErrorEvent()`, so an issue has the shape that evlog's adapter gives it.

The Sentry protocol is `@sentry/core`'s, the package under every Sentry JavaScript SDK: `makeDsn` parses the DSN, `getEnvelopeEndpointWithUrlEncodedAuth` gives the envelope endpoint with the public key in the query string, as Sentry's own transports send it, `createEventEnvelope` builds the envelope, and `createTransport` serializes it, sends it and keeps Sentry's rate limits. The request of the transport is evlog's `sendEncodedDrainRequest`, with its timeout and its `User-Agent`, and no retry. Only the client-error rule is copied from evlog's adapter (docs/copied-code.md).

An event is sent once, as `@sentry/core`'s transport sends it:

- A response with `X-Sentry-Rate-Limits`, else `Retry-After`, else a 429, limits its categories until then (`src/utils/ratelimit.ts`, `build/esm/chunks/fetch.js:394-432`). While the `error` category is limited, the transport sends no error event and answers `{}` (`src/transports/base.ts`, `fetch.js:450-454`).
- The transport does not send an envelope again: a 429, a 413 or another 4xx answer, and a request that fails, lose the envelope (`fetch.js:465-481`).

So the drain counts as lost each event whose answer is not a 2xx: a refusal, a 429, the transport's `{}` while a limit lasts, and a timeout or a failed connection. The batch rejects at its end with a `DrainDeliveryError` that is not retryable and whose `rejected` is that count, so evlog's pipeline drops only those events, and the sink reports them as a `LogsDroppedWarning` with the reason `rejected`. The pipeline does not hold a limited batch: an issue that waited for the limit to end would arrive late, and every other Sentry client drops it.

The drain takes no clock. It reads no time and waits on no timer itself. `@sentry/core` reads `Date.now()` for `sent_at` and for its rate limits (`safeDateNow`, `cacheOrigin.js:738-740`, `fetch.js:214, 367-394`), and evlog's `httpPost` its timeout's `setTimeout` (`http-*.mjs:135`); neither takes a clock, so a clock parameter would change nothing (root ADR 0004).

This is a workaround of ADR 0006: when evlog has an option to send issues alone, the package removes the drain and its `@sentry/core` dependency, and the hosts move to evlog's option.

## Considered Options

- **evlog's `createSentryDrain({ issues: true })`.** Each log is stored twice, in the source and in the application.
- **Copy evlog's DSN parser, envelope builder and rate-limit reading.** Three copies of protocol code that `@sentry/core` maintains and exports.
- **`@sentry/node` with its own client.** A second error pipeline beside evlog's, with its own event shape, its own integrations and its own global hub.
- **Hold a rate-limited batch in evlog's pipeline with `retryAfterMs`.** No Sentry client does it, and the issue would reach the tracker after the limit, out of its time.
- **A pull request to evlog first, and wait.** The hosts would wait for an outside release (ADR 0006).

## Consequences

- `@sentry/core` is a dependency of the package, for `./sentry` alone.
- The client-error rule is mirrored by hand from each evlog release until the drain is removed.
- The request below goes to evlog upstream; it is not posted yet.

## The request to evlog

Title: Sentry adapter: send issues without structured logs (`logs: false`)

> `createSentryDrain({ issues: true })` always sends every wide event as a Sentry log item, then sends `error`/`fatal` events (without a 4xx status) as error events (`src/adapters/sentry.ts`, `sendBatchToSentry`; 2.40.1 dist l.439-471, 2.41.0 the same). There is no way to send only the issues.
>
> Use case: logs go to a log store through another evlog drain (for example `evlog/better-stack` to a Better Stack log source), and errors go to a Sentry-protocol error tracker (Better Stack error tracking takes a Sentry DSN). With `issues: true` every log is also sent to the error tracker, which stores the log items in its own table. On Better Stack this holds even when the application is linked to the log source, so each log is stored twice.
>
> Proposal: a `logs` option, default `true`. With `logs: false`, `sendBatchToSentry` skips the log envelopes and the `log_item` rate-limit check, and sends only the error events. Then `createSentryDrain({ issues: true, logs: false })` is an issues-only drain.
>
> Workaround today: a custom drain on the exported `toSentryErrorEvent`, `@sentry/core`'s envelope and transport, and a copy of the unexported `isClientError`. Exporting `isClientError` (or an issues filter) would also help.

## Confirmation

- `createSentryIssuesDrain` tests (`src/sentry/sentry-issues-drain.test.ts`) against an in-process envelope endpoint: one `event` item and no `log` item for a failed `withWideEvent()` and a bare `log.error()`; no request for an `info` event or a 4xx error; the 429, `X-Sentry-Rate-Limits` and refusal cases above.
- evlog 2.40.1 `dist/adapters/sentry.mjs`, `dist/drain-*.mjs`, `dist/http-*.mjs`, `dist/pipeline.mjs`, and `@sentry/core` 11.29.0 `build/esm/chunks/fetch.js` and `cacheOrigin.js`, read on 2026-12-21.
