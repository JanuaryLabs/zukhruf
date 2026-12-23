# Errors reach a Sentry-protocol tracker through evlog's own sender, given the errors only

Status: Accepted 2026-12-24 (semantic-layer #9836).

Decision-makers: Ezz on the removal ("remove as much handrolled code that packages we use already maintains", 2026-12-24); the semantic-layer session of 2026-12-24 on the shape, from evlog's source and the probes below.

ADR 0011 built `createSentryIssuesDrain()` on `@sentry/core`, because evlog's Sentry adapter also sends each event that it gets as a log, with no option to stop it. It did not consider giving the adapter fewer events. Then only the errors are stored twice, and evlog keeps the DSN, the envelope, the rate limits and the client-error rule.

evlog's docs name a `minLevel` option of a drain for this (`createSentryDrain({ minLevel: 'error' })`, extend/drain-pipeline). No drain reads it: not in 2.41.0, not in 3.0.0-beta.6 and not on `main` (2026-12-23).

## Decision

The package has no Sentry drain and no `@sentry/core`. A host builds the drain from evlog's exports, inside a `RemoteSink`: `defineDrain` whose `send` calls `sendBatchToSentry(events.filter(isErrorWideEvent), config)`, with `issues: true`, `metrics: false` and `retries: 0`, as the sink's pipeline retries. `isErrorWideEvent` is new in evlog 2.41.0.

## Considered Options

- **Keep `createSentryIssuesDrain()`.** No error is stored twice, and a refused issue is a `LogsDroppedWarning`. It costs 150 lines, 300 lines of tests, a dependency, and a rule mirrored from each evlog release.
- **`createSentryDrain({ issues: true })` with no filter.** Each log is stored twice (ADR 0011).
- **A `filter` option of `RemoteSink`.** One host needs it, and evlog's `defineDrain` already gives it.

## Consequences

- Each error is also a log in the tracker's own table.
- evlog sends the issues after the logs and treats them as best effort. An issue that the tracker refuses is a line that evlog writes on stderr (`console.error`), which is not JSON, and the sink reports no drop. The error is still in the log store.
- A log envelope that fails holds back the issues of its batch until the pipeline's retry sends it.
- The request to evlog of ADR 0011 (`logs: false`) stays valid. With it, the filter goes.

## Confirmation

- semantic-layer's `logging.ts` before and after the change, with the same traffic, against a local receiver: the same two issues with the same environment, release, tags and transaction. After it, also one log for each of the three error events, and nothing for an info event, a warning or a 404 request.
- The same traffic to a Better Stack application, deleted since (2026-12-24): both issues, and the three logs.
- evlog 2.41.0 `dist/adapters/sentry.mjs` (`sendBatchToSentry`) and `dist/audit-*.mjs` (`isErrorWideEvent`).
