# The package prints nothing, and a run is a stream of events

Status: Accepted 2026-12-10 (backlog #7756): Ezz gave the go on the API with its name.

Changed 2026-12-10 (step C of #7756): an abort ends the stream with the signal's reason, between two stages and during one, as Node's functions that take a signal end; a host tells "stopped" from "failed" with one check. A stage that throws while the signal is not aborted fails with `StageFailedError` and its error as the `cause`. A manual stage that is not a target gives no event: no event of the four means "held", and `plan` shows it.

Changed 2026-12-24: `run` is declared as `AsyncIterable<RunEvent>`, not as `Readable`. The `Readable` of `@types/node` has no type parameter, so each event reached the host as `any`: a renamed event type still compiled, and its comparison was false without a message. The one host, `@capricious/stages`, reads the events only with `for await`.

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
