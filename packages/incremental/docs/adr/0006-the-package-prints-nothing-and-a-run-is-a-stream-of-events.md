# The package prints nothing, and a run is a stream of events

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
