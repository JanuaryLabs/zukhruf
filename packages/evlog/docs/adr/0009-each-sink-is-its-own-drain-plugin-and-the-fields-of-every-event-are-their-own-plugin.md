# Each sink is its own drain plugin, and the fields of every event are their own plugin

Amended on 2026-12-29 (#11950, #11659): a `LogsDroppedWarning` counts the lost events, not the batch that evlog gives to `onDropped`, and a full buffer gives one warning at once and one with the rest, where it gave one for each lost event. The counts come from `stats()` of evlog's pipeline.

Superseded in part on 2026-12-27 (#11645) for the file sink: `FileSink`, its `recordDrop()` and the option `recordDropsIn` of `RemoteSink` left the package, as a backend sends its logs by OTLP and writes no log file ([ADR 0043](../../../nx/docs/adr/0043-one-compose-file-is-the-stack-of-a-workspace-and-an-environment-is-a-configuration-of-it.md) of `@zukhruf/nx`, decision 9). `RemoteSink` is the one sink class. A dropped batch is reported only as a `LogsDroppedWarning`, and no flush has an order. The rest stays true.

Changed in part on 2026-12-28 (#11692) for the flush in a server: the node-app template of `@zukhruf/nx` has no terminus and no `onSignal` any more. Its `src/server.ts` makes the flush a step of its cleanup stack, `cleanup.defer(flushLogs)`, which runs after the server has closed ([ADR 0045](../../../nx/docs/adr/0045-a-backend-stops-through-shutdown-on-the-server-of-node-and-terminus-leaves.md) of `@zukhruf/nx`).

Status: Accepted 2026-12-17 (backlog #6717).

Decision-makers: Ezz on the split of `LogSinks` ("Split", 2026-12-17) and on the home of the fields ("eventFields() plugin", 2026-12-17); the zukhruf session of 2026-12-17 on the rest, from evlog's plugin model.

ADR 0003 and ADR 0008 gave one class, `LogSinks`, six jobs:

1. A `createDrainPipeline` and a `drainPlugin` for each adapter.
2. The projection of an event to the `AllowedFields` of a remote sink.
3. The file sink's folder with mode 0700.
4. A `LogsDroppedWarning` for each dropped batch.
5. The record of a remote drop in the file sink, and the order of the flush: the remote sinks first, the file sink last.
6. The fields on every event, in an enricher and on each event that it delivers.

Ezz asked on 2026-12-17: "what is logsink? are you making god object and not aware of yourself?" The six jobs change for different reasons. A new store changes jobs 1 and 2. A new field changes job 6. Job 6 also made a sink read the content of each event, so a sink knew more than its destination. evlog's own unit is one drain plugin for each destination (`drainPlugin(name, drain)`), and the enrichment of an event is a different plugin (`enricherPlugin`).

## Decision

One class for each kind of destination, and one function for the fields:

- `new FileSink({ directory, maxFiles, maxBytesPerFile })` creates its folder with mode 0700. `plugin()` gives `drainPlugin('file')` over `createDrainPipeline` and evlog's `createFsDrain`. `recordDrop(drop)` writes a dropped batch of another sink as an event into the file.
- `new RemoteSink(name, send, { allowedFields, recordDropsIn })` takes an evlog adapter. `plugin()` gives `drainPlugin(name)` over `createDrainPipeline(send)`, and gives the adapter the event projected to `allowedFields`, when it has them.
- Each sink reports its own dropped batches with `process.emitWarning(new LogsDroppedWarning(...))`. A `RemoteSink` with `recordDropsIn` also calls `file.recordDrop(...)`.
- Each sink has `flush()` and `[Symbol.asyncDispose]()`. No class orders the flush of two sinks. In a scope that ends (a CLI, a job, a test), the app declares `await using file` before `await using otlp`, and explicit resource management disposes the remote sink first. In a server, the shutdown hook calls `await otlp.flush()` and then `await file.flush()` (the `onSignal` of terminus in the preset). A server never uses `await using` at the top level of a module: the resource is disposed when the module finishes its evaluation.
- `eventFields(fields)` is the enricher plugin `event-fields`. It sets the fields on each request event and each `withWideEvent()` event. A bare `log.info()` event does not get them until evlog fixes the gap upstream (backlog #9041). No sink adds the fields, because a sink must not know the content of an event.

Each job of `LogSinks` now has its own home: jobs 1 and 4 are in each sink class, job 2 is in `RemoteSink`, job 3 is in `FileSink`, job 5 is `recordDropsIn` and the order of the app's declarations or calls, and job 6 is `eventFields()`.

## Considered Options

- **Keep `LogSinks`.** One class keeps six jobs that change for different reasons, and an app that has one sink configures a coordinator for it.
- **Each sink stamps the fields on each event that it delivers.** A bare event would get the fields in each sink. But each sink would read the content of the event, and that coupling is the reason for the split. The fields would also be given to each sink, so the copies could differ.

## Consequences

- A bare `log.info()` event has no event fields in any output until backlog #9041 is fixed in evlog. ADR 0008 gave them to a bare event in each sink.
- The flush order is the app's: the order of its `await using` declarations, or of the calls in its shutdown hook.
- `FileSink`, `RemoteSink` and `eventFields()` are each one entry of the config's `plugins`. An app that has only a file sink writes no remote option.

## Confirmation

- evlog 2.40.1 `dist/audit-*.d.mts:75, 77` (`drainPlugin(name, drain)`, `enricherPlugin(name, enrich)`), `dist/pipeline.d.mts` (`createDrainPipeline`), `dist/adapters/fs.d.mts:40` (`createFsDrain`) and `:5-11` (no folder mode).
- TC39 explicit resource management: an `AsyncDisposableStack` and the `await using` declarations of a block dispose in the reverse order of their declarations.
