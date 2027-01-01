# Three gaps of evlog are worked around here until evlog fixes them

Superseded in part on 2027-01-01 (#12169): one more gap of evlog 2.41.0, still in 2.42.0 and 3.0.0-beta.7, is worked around. Over OTLP, a record that is no request has the name of the service as its text. `createOTLPDrain()` of `@zukhruf/evlog/otlp` wraps evlog's own drain: each event leaves with its text in `service`, the one field that evlog reads for it, and the required `serviceName` names the service. An own sender of OTLP was refused, as evlog owns the encoding, the headers and the retries.

Superseded in part on 2026-12-29 (#11950): three more gaps of evlog 2.41.0 are worked around. It writes an event with `JSON.stringify`, which throws on a `bigint`, so `serverPreset()` writes each one as its decimal string in `redact.transform`. It redacts an event before it enriches it, so the preset redacts what the default enrichers add. It gives a `log.fork()` event to the plugins only when the middleware options have an `enrich` or a `drain`, so `requestLogging()` gives them an `enrich` that does nothing when the config has none ([ADR 0004](./0004-request-logging-is-one-middleware-that-reads-the-request-through-hono-context-storage.md)). Ezz ruled on the same day that no pull request or issue goes to evlog: the package uses evlog as it is designed, documents each workaround, and removes it when evlog has the fix (backlog #9041).

Superseded in part on 2026-12-24 (#9836) for the fourth gap, evlog's Sentry adapter. The package no longer works around it ([ADR 0012](./0012-errors-reach-a-sentry-protocol-tracker-through-evlogs-own-sender-given-the-errors-only.md)).

Superseded in part on 2026-12-21 for a fourth gap. evlog's Sentry adapter cannot send issues without sending every event as a log too, so `createSentryIssuesDrain()` of `@zukhruf/evlog/sentry` sends them alone ([ADR 0011](./0011-errors-go-to-a-sentry-protocol-tracker-as-issues-only-until-evlog-has-the-option.md)).

Superseded in part on 2026-12-21 (#9489) for gap 2. The plugin `error-fields` copies each own scalar field of any error and of its causes, not a list of Node keys, on request events and `withWideEvent()` events; a bare event still loses them ([ADR 0010](./0010-an-error-keeps-its-own-scalar-fields-and-those-of-its-causes.md)).

Superseded in part on 2026-12-17 (#6717) for gap 1. `eventFields()` sets the fields on request events and `withWideEvent()` events. No workaround gives them to a bare event: it waits for backlog #9041 ([ADR 0009](./0009-each-sink-is-its-own-drain-plugin-and-the-fields-of-every-event-are-their-own-plugin.md)).

Superseded in part on 2026-12-17 (#6717) for the home of the fields. The fields on every event are an option of `LogSinks`, not of `serverPreset()` ([ADR 0008](./0008-the-fields-on-every-event-live-on-log-sinks.md)).

Status: Accepted 2026-12-17 (backlog #6717).

Decision-makers: Ezz ("Inside our package and document that this is till the upstream work is merged", 2026-12-17).

evlog 2.40.1 has no extension point for three needs of the servers:

1. **Fields on every event.** `initLogger` keeps only 5 `env` fields (`service`, `environment`, `version`, `commitHash`, `region`; `audit-*.mjs:769-780`), and a bare event runs no plugin (`audit-*.mjs:872-913`). text2sql needs a `component` field on every event (`packages/logging/src/index.ts:260-274`). pino has `base` for this (`pino.d.ts:635`).
2. **The keys of a Node error.** The serializer keeps a fixed list of keys (`serialize-error-*.mjs:5-16`), so `errno`, `syscall`, `path`, `exitCode`, `signalName`, `command` and the members of an `AggregateError` are lost. An enricher never sees the original error (`EnrichContext`, `audit-*.d.mts:382-396`). text2sql keeps them with its own code (`index.ts:125-168`). pino-std-serializers copies each own key (`lib/err.js:24-37`).
3. **Google Cloud Logging.** evlog has no adapter for it. A host writes its own.

## Decision

The package works around each gap until evlog merges a fix:

1. `serverPreset({ fields })` adds the fields in an enricher, for request events and `withWideEvent()` events. `LogSinks` adds them to each event that it delivers, so a bare event also has them in each sink, but not in evlog's own console output.
2. `serverPreset()` holds an `extendLogger` plugin that copies the Node keys into the event before evlog serializes the error, as text2sql does (`index.ts:81-92`). A bare `log.error()` still loses them.
3. `createCloudLoggingDrain()` of `@zukhruf/evlog/google-cloud` writes Cloud Logging's structured JSON lines to stdout.

Each workaround is listed in the README with its evidence. When evlog ships a fix, the package removes the workaround and keeps its own API, so no app changes.

## Considered Options

- **Pull requests to evlog first, and wait for them.** The servers would wait for an outside release.
- **Leave the gaps.** The fields, the error keys and the Cloud Logging sink would stay copied in the apps.

## Consequences

- Each workaround is code that evlog should own. Each evlog release is read for a fix that lets the package drop one.

## Confirmation

- The evlog 2.40.1 lines above, read on 2026-12-17.
