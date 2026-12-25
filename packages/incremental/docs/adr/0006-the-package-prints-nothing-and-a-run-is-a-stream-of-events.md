# The package prints nothing, and a run is a stream of events

Changed 2026-12-25 (#10871), by a subagent of the capricious session c106452a: a leave tells what went wrong in the package's own work, and nothing else. `Symbol.asyncDispose` now follows this rule too. Two sentences below are no longer true: that of #10704 on the `AggregateError` of `Symbol.asyncDispose`, and "Lost: `await using` in the host" of #10209.

- **The rule.** When the host leaves a run, by any way, it hears an error of the package's own work ([ADR 0014](./0014-a-run-keeps-going-past-a-failed-stage-only-when-the-host-asks.md), point 8), as that error itself, whether it came before the leave or after it. It does not hear a failed stage (`StageFailedError`, `StagesFailedError`), the reason of its own `signal`, or an abort that the leave caused. Those are ends of the run, and only a host that reads the run to its end hears them.
- **Why the line is there.** A failed stage has no record because it failed, and the next run meets it again. An error of the package's own work means that work which succeeded, and may have been paid for, has no record, and nobody but the leave can say so.
- **Before,** the answer of `Symbol.asyncDispose` depended on the order. Node's own member gives the stream an `AbortError` only when the stream is not destroyed yet, and rejects with every other error (`Readable.prototype[SymbolAsyncDispose]` in `lib/internal/streams/readable.js`, Node 26.15.0). So a stage that failed, or an abort of the host, was silent after the call and an error before it, and a lock that cannot be written came in an `AggregateError` after the call and alone before it. The member of the package calls Node's, waits for the same end of the stream, and then throws only the error of the package.
- **A host can hold a run with `await using`.** It is silent after a `break`, unless the package's own work failed. A second dispose of the same stream gives the same answer as the first.
- **Lost: `destroy()` and a wait for the close in place of Node's member.** The leaver hears the same, but a loop that reads the stream elsewhere ends with "Premature close" in place of the `AbortError`.
- **Some differences are the rule of the language or of Node, not of the package:**
  - A `throw` in the loop body keeps the host's error, and JavaScript drops that of the package.
  - `await using` around a body that throws gives a `SuppressedError` when the package's own work failed too: `error` is the package's error and `suppressed` is the host's. When the loop in that block already threw the package's error, both are that error. The dispose cannot tell a `break`, which the host heard, from a `throw`, which dropped the error, so it tells each time.
  - `destroy()` returns no promise, so the error comes by the `error` event, after `destroy(error)` in an `AggregateError` with the host's. That event also has a failed stage or the host's reason when that end came first. A loop that still reads the destroyed stream reads the run to its end: without an error of the package, it gets the failed stage or the host's reason when that end came first, and otherwise "Premature close" or the error given to `destroy(error)`. After a dispose, the event has the package's error in an `AggregateError` with Node's `AbortError`; the dispose itself gives it bare.
  - `find()`, or a `break` out of a loop over an operator such as `filter()`, does not wait and is silent. The dispose in the next statement tells.

Changed 2026-12-25 (#10704), by a subagent of the capricious session a96acd2e: a `break` throws an error of the package's own work. The paragraph of #10209 below says that the error of a failed lock write is dropped after a `break`; that is no longer true.

- **Before,** a host that left its loop while a stage ran got no error when the lock could not be written after the stage. The stage had no record, so the next run started it again, and a paid stage cost money twice with no word. `Readable.from` drops what its generator throws once the stream is destroyed (`nextAsync` in `lib/internal/streams/from.js`), so the iterator now keeps that error itself.
- **An error of the package's own work** is each one that ends a run at once under both failure policies ([ADR 0014](./0014-a-run-keeps-going-past-a-failed-stage-only-when-the-host-asks.md), point 8). After the work of a stage, it is a lock that cannot be written, an output that cannot be read for its fingerprint, or an output whose name is not UTF-8 (`DiskNameError`). After a `break` at a `done`, it can also be an error of the check of the next stage, which has begun by then.
- **Two ends give no error after a `break`:** the failure of a stage, and an abort, by the `break` itself or by the host's `signal`. The place says which is which. The generator returns the failure of a stage and throws the rest, Node gives its abort to the stream and not to the generator, and the reason of the `signal` is compared by identity.
- **The iterators that own a resource throw.** That of `fs.Dir` awaits its close in a `finally`, so a `break` throws the error of the close (`entries` in `lib/internal/fs/dir.js`). `return()` of a web `ReadableStream` rejects when the `cancel` of its source rejects, and with the stored error when the stream had failed before (`readableStreamCancel` in `lib/internal/webstreams/readablestream.js`). The iterator of Node's `Readable` drops both (`processReturn` in `lib/internal/streams/readable.js`).
- **A host that throws in its loop keeps its own error,** because JavaScript drops the error of the iterator's `return()` then.
- **A `for await` whose stream is destroyed from outside** ends with the package's error too, in place of "Premature close" or the error given to `destroy(error)`. After `destroy(error)`, the `error` event has both, in an `AggregateError`.
- **Every other way out gives it too.** `Readable.from` awaits the `return()` of its iterator when the stream is destroyed, and gives its error to the stream (`_destroy` in `lib/internal/streams/from.js`), so that `return()` throws the package's error. `Symbol.asyncDispose` then rejects with it too: in an `AggregateError`, before Node's `AbortError`, or alone when the stream had already failed before the call. A `destroy()` gives the error to the `error` event, and with no listener that ends the process, as for each Node stream whose close fails. A host that calls `find()`, or breaks out of a loop over an operator such as `filter()`, and does nothing after it still hears nothing.
- **A prune has the same rule.** A `break` finds it at rest, so only a `destroy()` during its work can meet such an error. The event of a deletion in flight is still lost (#10703).

Changed 2026-12-25 (#10703), by a subagent of the capricious session a96acd2e: a `destroy()` of the stream of a prune stops the prune before the next file, as the host's `signal` does. The paragraph of #10209 below stays true for a run: nothing aborts its stage in flight.

- **Before,** a `destroy()` one turn after the start of a prune of three files deleted the first one and gave no event for it, 50 of 50 times (Node 26.15.0), and 0 of 50 now. A generator behind `Readable.from` learns that its stream is destroyed only at its next `yield`, which comes after a deletion.
- **The prune gets one signal,** `AbortSignal.any` of the host's `signal` and of one that the `destroy` option of the stream aborts. From 24.16 and 26.1, Node calls that option at once in `destroy()`, before it asks the generator to return. An older `Readable.from` replaces it with its own `_destroy` and gives no error (`lib/internal/streams/from.js`).
- **The step in flight still ends, and its event is lost,** because a destroyed stream gives no event. The step is one deletion, or one write of the lock after the last file of a stage. A deletion is not stopped halfway: that would leave a file under its held name ([ADR 0013](./0013-a-prune-deletes-the-outputs-of-undeclared-stages-only-when-the-host-asks.md), point 16). The next prune completes the work.
- **A run does not get this.** Its stage in flight ends and is recorded when it succeeded ([ADR 0014](./0014-a-run-keeps-going-past-a-failed-stage-only-when-the-host-asks.md), point 10), so no paid work is lost.

Changed 2026-12-25 (#10209), by a subagent of the capricious session 769dd6c7: the iterator of an `EventStream` waits for the `close` of the stream, so what the run or the prune held is free when the host's `for await` ends.

- **Before,** a `break` returned while the generator behind the stream still held the file lock, and the same call in the next statement was a `PipelineBusyError`: 100 of 100 times for `run` and for `prune` (Node 26.15.0), and 0 of 100 now. The iterator of Node's `Readable` destroys the stream in its `return()` and resolves at once (`processReturn` and `finalize` in `lib/internal/streams/readable.js`). `Readable.from` emits `close` only after the generator's `finally` (`_destroy` in `lib/internal/streams/from.js`).
- **The iterators of Node that own a resource wait.** That of `fs.Dir` is a generator with `finally { await close }` (`entries` in `lib/internal/fs/dir.js`), and `return()` of a web `ReadableStream` resolves when the `cancel` of its source has (`readableStreamAsyncIteratorReturnSteps` in `lib/internal/webstreams/readablestream.js`).
- **The host waits for the work in flight,** which nothing aborts: a stage that runs ends, and is recorded when it succeeded, so a `break` loses no paid work, unless the lock cannot be written: that error is dropped after a `break`, as before. A host that wants to leave sooner aborts its `signal` first.
- **The type did not change.** The stream is still Node's `Readable`. `destroy()`, `find()` and a `break` in a loop over another operator's stream do not wait, because Node ends those: the host waits for `close`.
- **Lost: a plain async generator as the return value.** Its `return()` waits, but it has no stream operators, and `run` would read no event ahead. **Lost: `await using` in the host.** Node's `Readable` rejects that disposal with an `AbortError` after a `break`, and a host that forgets it still meets the busy lock.

Changed 2026-12-25 (#10153): a host can ask for a run that keeps going past a failed stage ([ADR 0014](./0014-a-run-keeps-going-past-a-failed-stage-only-when-the-host-asks.md)). Such a run gives an `EventStream<KeepGoingEvent>`: the four events, and `failed` and `upstream-failed`. It ends with one `StagesFailedError` after its last event. A run without that request gives the four events and ends as decided here.

Superseded in part on 2026-12-24 (#10035) for the declared type of `run`, and for the advice to wrap the run in `Readable.from`. `run` is declared as `EventStream<RunEvent>`, an interface that extends Node's `Readable` and redeclares its async iterator with the event type. So a host calls Node's stream operators on the run itself, with no wrapper, and `for await` types each event. `prune` gives an `EventStream<PruneEvent>`. In the callback of an operator (`filter`, `find`) an event is still `any`. Two shorter forms lost (TypeScript 6.0.2, `@types/node` 26.6.11): an intersection of `Readable` and `AsyncIterable<RunEvent>`, in either order, gives `any` in `for await`; `Omit<Readable, typeof Symbol.asyncIterator> & AsyncIterable<RunEvent>` types the event, but is not assignable to `Readable`. Only `break` and `take` on the stream itself stop a run at once; an operator that buffers can let every remaining stage start. Measured on eight stages, stopping at the first `done`, 20 runs each (Node 26.15.0): `break` and `take(2)` started no other stage, `find` one more, `filter` for each `done` with `take(1)` two more, and `filter` for the `done` of the first stage with `take(1)` all seven others, because no later event passes the filter. The wrap with `highWaterMark: 0` gave no better result for `take` or `filter`.

Status: Accepted 2026-12-10 (backlog #7756): Ezz gave the go on the API with its name.

Changed 2026-12-10 (step C of #7756): an abort ends the stream with the signal's reason, between two stages and during one, as Node's functions that take a signal end; a host tells "stopped" from "failed" with one check. A stage that throws while the signal is not aborted fails with `StageFailedError` and its error as the `cause`. A manual stage that is not a target gives no event: no event of the four means "held", and `plan` shows it.

Changed 2026-12-24 (superseded by the paragraph of 2026-12-24 (#10035), for the declared type): `run` is declared as `AsyncIterable<RunEvent>`, not as `Readable`. The `Readable` of `@types/node` has no type parameter, so each event reached the host as `any`: a renamed event type still compiled, and its comparison was false without a message. The one host, `@capricious/stages`, reads the events only with `for await`.

Decision-makers: the zukhruf session of #7756, from the leaders below.

A host prints its own headers and decides its exit codes. A package that prints takes that from the host. The progress of a run can be pushed to an observer or pulled from a stream.

## Decision

- `run` gives an `AsyncIterable<RunEvent>`: `skip`, `start`, `done`, `cutoff`. An error of a stage ends the stream, and arrives at the host's `for await`.
- `Plan#toString`, `Plan#toJSON` and `StageGraph#toMermaid` give the host its text. The package writes nothing to stdout or stderr.

## Considered Options

- **An `onEvent` callback, as doit's reporter.** An observer that throws has no defined owner, and the host cannot use `for await` or the stream operators. There is no cost to measure between the two: one event for each stage.
- **An object-mode `Readable` as the declared type.** It offers the stream operators of Node with no wrapper, as `watch()` of `@zukhruf/docker` does, but it types each event as `any`. No host calls an operator, and one that needs them wraps the events (see Consequences).
- **Output to the console.** Printing belongs to the host.

## Consequences

- The compiler checks each event type and field that a host reads.
- The run reads one event ahead of the host, so a stage runs while the host handles its `start`. Past that event, the run waits for the host.
- A host that wants Node's stream operators (`filter`, `take`) writes `Readable.from(pipeline.run(), { highWaterMark: 0 })`. Without `highWaterMark: 0`, the wrap reads a second event ahead, so a host that stops at a `done` has already started the next stage.

## Confirmation

- `run()` of `node:test` gives a `TestsStream`, a stream of events that a reporter reads ([node:test](https://nodejs.org/api/test.html#runoptions)).
- The tests to write: `toJSON`, `toString` and `toMermaid` against golden text.
