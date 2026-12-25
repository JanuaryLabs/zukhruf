# The error of a joiner has its own words, and the failure of the leader is its cause

Status: Accepted 2026-12-25 (backlog #10937).

Decision-makers: the capricious session c106452a, on 2026-12-25 while the owner was away, from the research of that day on an error that wraps the failure of other code (recorded in backlog #10937).

A joiner of a `SocketStore` flight whose leader failed rejects with `FlightFailedError`. The failure crosses to the joiner as data: a `name`, a `message` and a `code`. Up to now, the error kept that data on a property `failure`, and its message repeated the name and the message of the failure. This had three faults:

- A long key and a failure message near V8's longest string (2^29 - 24 characters) together made a text that is too long. The joiner got `RangeError: Invalid string length`, and not `FlightFailedError`.
- `report` of `@zukhruf/errors` prints a message and the chain of causes, and no other property. It cut the repeated text, and never printed the whole failure. A bound inside the message does not help, because `report` cuts the bounded text again and gives a false count.
- A caller found the failure in a property that only this package has. `cause` is the property of the language, which `console.error`, `util.inspect` and `report` follow.

The leaders that have a standard cause keep it out of the message. The `fetch` of undici says `fetch failed`. The `ActivityFailure` of Temporal always has the reason as its `cause`, and rebuilds it from data. Java (for an exception that is given a message), Python and Rust also leave the cause out of the message, and their printers write the chain. Go repeats the text, because `Error()` is all that Go prints.

## Decision

The message of `FlightFailedError` has only its own words: `The flight of "orders" failed`. Its `cause` is the failure of the leader, as an `Error`.

- **The message ends with no colon and no full stop.** `report` joins the messages of a chain with `: `.
- **`ErrorCodec` of `@zukhruf/rpc` makes the cause from the data.** The name of a native class that the codec knows gives an instance of that class, so `error.cause instanceof TypeError` works. Any other name gives an `Error` with that `name`. A `code` that crossed is on the cause.
- **The cause has no stack.** The leader's stack does not cross, and a stack made in the joiner would name the code of this package.
- **The property `failure` is gone, and so is the export of the type `Failure`.** `Failure` is the shape of the message between the processes. No public type uses it now.
- **`FlightFailedError` and `FlightInterruptedError` name the key with `quote`** of `@zukhruf/errors`, which keeps the first 128 characters ([ADR 0007 of `@zukhruf/errors`](../../../errors/docs/adr/0007-an-error-names-a-callers-text-by-quote-which-keeps-its-first-128-characters.md), #10914). The `key` property holds the whole key.

A joiner of a `MemoryStore` flight still gets the leader's own error object ([ADR 0013](./0013-a-single-flight-takes-a-flight-store.md), Q1).

## Considered Options

- **Keep the failure text in the message, with a bound.** No leader does this. `report` would print the text two times, or cut it two times.
- **Keep `failure` beside `cause`.** Two properties would have one content.
- **Give the plain data as `cause`.** `report` prints only the type of a cause that is not an error.
- **Send the whole error with `ErrorCodec`, with its stack and its causes.** This changes the protocol, and the faults above do not need it.
- **The class's own words, with the failure as an `Error` on `cause`.** This option was selected.

## Consequences

- `error.failure.name` becomes `error.cause.name`. There is no compatibility path.
- A log line of only `error.message` no longer gives the reason. Print the error with `report` or `console.error`, or read `error.cause.message`.
- The messages between the processes do not change.
- The package depends on `@zukhruf/errors`. Only `/socket` imports it from this package.

## Confirmation

- `src/errors.test.ts`: the messages for keys of 128 characters, 129 characters and 256 MiB, and what `report` prints of a short failure and of one with 1,000,000 characters. `src/socket/socket-store.test.ts` and `src/single-flight.test.ts` hold the class, the message and the `code` of the cause.
- Probe of the built package (2026-12-25, Node 26.15.0): a `TypeError` with the code `ENOSPC` arrives as a `TypeError` with that code. A failure message of 1,000,000 characters is whole on the cause, and `report` prints one note, `... 990035 more characters ...`. A flat key of 256 MiB gives both errors, and the process goes on.
- The sources of the leaders: [undici `lib/web/fetch/index.js`](https://raw.githubusercontent.com/nodejs/undici/main/lib/web/fetch/index.js), line 269; [Temporal `failure.ts`](https://raw.githubusercontent.com/temporalio/sdk-typescript/main/packages/common/src/failure.ts), line 360, and [`failure-converter.ts`](https://raw.githubusercontent.com/temporalio/sdk-typescript/main/packages/common/src/converter/failure-converter.ts), line 296; [Java `Throwable.java`](https://raw.githubusercontent.com/openjdk/jdk/master/src/java.base/share/classes/java/lang/Throwable.java), line 292; [Python `traceback.py`](https://raw.githubusercontent.com/python/cpython/3.14/Lib/traceback.py), line 1045; [Rust `error.rs`](https://raw.githubusercontent.com/rust-lang/rust/master/library/core/src/error.rs); [Go `fmt/errors.go`](https://raw.githubusercontent.com/golang/go/go1.25.0/src/fmt/errors.go).
