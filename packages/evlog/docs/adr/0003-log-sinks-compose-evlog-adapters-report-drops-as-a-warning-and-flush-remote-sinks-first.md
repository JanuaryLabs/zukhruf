# Log sinks compose evlog adapters, report drops as a warning, and flush remote sinks first

Superseded on 2026-12-17 (#6717) by [ADR 0009](./0009-each-sink-is-its-own-drain-plugin-and-the-fields-of-every-event-are-their-own-plugin.md): `LogSinks` is replaced by one class for each kind of destination, `FileSink` and `RemoteSink`, each one drain plugin. The composition of evlog adapters, the drop warning, the 0700 folder and the flush of a remote sink before the file sink stay true, now for each sink class.

The file sink itself left the package on 2026-12-27 (#11645; ADR 0009, its first paragraph).

Status: Accepted 2026-12-17 (backlog #6717).

Decision-makers: Ezz on the OTLP sink in the first release ("Join now", 2026-12-17); the zukhruf session of 2026-12-17 on the rest, from the host survey and evlog's adapters.

The servers send events to a file (Meddit, text2sql, the template, claude-pool), an OTLP collector (Meddit, text2sql), Better Stack (semantic-layer; datahub and gi-backend through Logtail), Sentry-protocol error trackers (semantic-layer, datahub, impact-hub) and Google Cloud Logging (virtual-care). evlog 2.40.1 ships adapters for all of them except Cloud Logging (`dist/adapters/`). Each app wraps its adapter in `createDrainPipeline` itself; some report a dropped batch and some drop it silently. Meddit writes a dropped OTLP batch into its file, and flushes OTLP before the file (`apps/backend/src/logging.ts:136-169, 270-274`). Meddit projects an event to an allow-list before it leaves, because a Postgres message can echo a patient's value (`logging.ts:86-126`).

## Decision

`LogSinks` takes a file sink and named remote sinks. A remote sink is an evlog adapter (`send`) and, optionally, its `AllowedFields`. For each sink, `LogSinks` wraps the adapter in `createDrainPipeline`, registers it as `drainPlugin(<name>)`, and reports a dropped batch as a `LogsDroppedWarning` through `process.emitWarning`. A remote drop is also written into the file sink as an event. The file sink creates its folder with mode 0700. `flush()` and `[Symbol.asyncDispose]()` flush the remote sinks first and the file sink last.

`LogSinks` owns resources over time, so it is a class with `[Symbol.asyncDispose]`. Adapter options (OTLP batch sizes, `resourceAttributes`, `protocol`, `retries`) stay the adapter's: the app passes them to the evlog factory.

## Considered Options

- **A fixed pair of file and OTLP sinks.** Better Stack and Sentry each have three users; a fixed pair leaves them out.
- **Our own adapters.** evlog has them, maintained upstream.
- **An `onDropped` callback option.** `process.emitWarning` is Node's own channel for this, and an app that wants another target listens to `'warning'`, as semantic-layer already does (`startup.ts:7-9`).

## Consequences

- claude-pool's drop report to its text log becomes a `'warning'` listener.
- The Cloud Logging sink is the one adapter of the package, until evlog has one (ADR 0006).

## Confirmation

- evlog 2.40.1 `dist/adapters/` (better-stack, sentry, otlp, fs and others), `dist/adapters/fs.d.mts:5-11` (no folder mode), `dist/pipeline.d.mts`.
- agent-plugin `tools/claude-pool/logging.ts:85-95` (a 0700 folder made by hand).
