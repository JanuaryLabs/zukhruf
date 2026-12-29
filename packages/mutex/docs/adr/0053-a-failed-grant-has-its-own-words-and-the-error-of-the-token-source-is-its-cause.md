# A failed grant has its own words, and the error of the token source is its cause

Tests changed on 2026-12-29 (#11961): `src/errors.test.ts`, `remote-locking.test.ts` and `thread-store.test.ts` are deleted. The child test in `ipc-store.test.ts` stays, and `@zukhruf/errors` has the tests of a long key.

Status: Accepted 2026-12-25 (backlog #10937, #10914).

Decision-makers: the capricious session c106452a, on 2026-12-25 while the owner was away, from the research of that day on an error that wraps the failure of other code (recorded in backlog #10937).

When the token source of a coordinator fails, the coordinator answers an acquire or a try with `{"op":"failed","id":…,"message":…}`, and the client rejects the request with `GrantFailedError` ([ADR 0019](./0019-a-failed-token-mint-answers-the-request-and-an-exhausted-epoch-ends-the-term.md)). The `message` of the answer is the text of the error of the token source. It is all that crosses. Up to now, the message of `GrantFailedError` repeated that text, and no property held it. This had three faults:

- A text near V8's longest string (2^29 - 24 characters) made a message that is too long. The client makes the error in the listener of its connection, so `RangeError: Invalid string length` was an uncaught exception there, and the request of the caller never settled.
- `report` of `@zukhruf/errors` keeps 10,000 characters of a long message. A bound inside the message does not help, because `report` cuts the bounded text again and gives a false count.
- A caller could read the reason only out of a sentence. `cause` is the property of the language, which `console.error`, `util.inspect` and `report` follow.

The leaders that have a standard cause keep it out of the message: the `fetch` of undici, Temporal, Java (for an exception that is given a message), Python and Rust. Go repeats the text, because `Error()` is all that Go prints. [ADR 0014 of `@zukhruf/single-flight`](../../../single-flight/docs/adr/0014-the-error-of-a-joiner-has-its-own-words-and-the-failure-of-the-leader-is-its-cause.md) decides the same for `FlightFailedError`, and lists the sources.

## Decision

The message of `GrantFailedError` has only its own words: `The lock coordinator could not grant "product:42"`. Its `cause` is the failure of the token source, as an `Error`.

- **The message ends with no colon and no full stop.** `report` joins the messages of an operational chain with `: `.
- **`ErrorCodec` of `@zukhruf/rpc` makes the cause from the text that crossed.** The answer has no name and no `code`, so the cause is always a plain `Error`, also when the token source threw a `TypeError` or an error of its own class.
- **The cause has no stack.** The stack of the token source does not cross, and a stack made in the client would name the code of this package.
- **Each message of this package that quotes a key uses `quote`** of `@zukhruf/errors`, which keeps the first 128 characters ([ADR 0007 of `@zukhruf/errors`](../../../errors/docs/adr/0007-an-error-names-a-callers-text-by-quote-which-keeps-its-first-128-characters.md), #10914). `key`, or the `subject` of a `LeaseLostError`, holds the whole key. Three plain errors have no such property: the `busy` answer to an acquire, a mode that gives up against its contract, and a grant with no token. Each rejects the call that was given the key. The `detail` of a warning is itself the place of the whole key, so it does not change.

## Considered Options

- **Keep the text in the message, with a bound.** No leader does this, and `report` would cut the text two times.
- **A property `reason` with the text.** `report` prints no property other than the message and the cause, so the text would never reach a reader of the log.
- **Send the whole error with `ErrorCodec`, with its class, its `code` and its stack.** This changes the answer `failed`, and the faults above do not need it.
- **The class's own words, with the failure as an `Error` on `cause`.** This option was selected.

## Consequences

- A log line of only `error.message` no longer gives the reason. Print the error with `report` or `console.error`, or read `error.cause.message`. There is no compatibility path.
- The constructor of `GrantFailedError` takes an `Error`, not a text.
- The messages between the coordinator and its clients do not change.
- Two messages quoted a key with no escape: the one of an acquire that is answered `busy`, and the one of an acquire mode that gives up against its contract. They now escape a quote, a backslash and a line end in the key.
- The package depends on `@zukhruf/errors`.

## Confirmation

- `src/errors.test.ts`: the messages for keys of 128 characters, 129 characters and 256 MiB. `src/lock-stores/remote/remote-locking.test.ts`: the message, the cause and what `report` prints, for a plain error, a `TypeError` with a `code`, an error with a name of its own and a text of 1,000,000 characters. `src/lock-stores/thread/thread-store.test.ts` and `src/lock-stores/ipc/ipc-store.test.ts`: a real worker and a real child.
- Probe of the built package (2026-12-25, Node 26.15.0): over a `ThreadStore`, an `IpcStore`, and a `SocketStore` whose stand-in leader answers `failed`, the cause is an `Error` with the message of the token source and no stack. A text of 1,000,000 characters is whole on the cause, and `report` prints one note, `... 990031 more characters ...`. A flat key of 256 MiB gives the error, and the process goes on.
