# A thrown error crosses without the fields that its channel refuses, and names them

Amended on 2026-12-24 (#10111, #10112): `encode` never throws, so a part of an error that cannot be read is left out and named as a refused one is; a cause that closes a circle is cut; and `encode` takes a serializer, for an error that a consumer sends as a parameter.

Status: Accepted 2026-12-24 (backlog #10033).

Decision-makers: the capricious session 769dd6c7, which chose from the leaders that the error crosses with what the channel carries, and its implementer agent, for the serializers and the names. The amendment of #10111 and #10112: the same session, from the leaders, with Ezz's go ("Yes, all three", 2026-12-24) on the three points that a caller sees: a stack that is not a string is left out, a `cause` that is a getter no longer crosses, and `encode` takes a serializer.

A served method can throw an error with an own field that the channel cannot carry: an error of an HTTP client that holds its `Response`, or an error with a function. The channel refused the whole answer, and the server sent a `RemoteSerializationError` in its place (ADR 0005). So the caller lost the class, the message and the `code` of the error for the sake of one field, although ADR 0002 promises them.

## Decision

- When the channel refuses the answer of a thrown error, the server sends the error again without what cannot cross: each own field that is refused, and a cause that is not an error and is refused. A cause that is an error loses its own refused fields in the same way.
- What is left out is named. `EncodedError` and `EncodedDOMException` carry the names in `omitted`, and `omittedFields(error)` reads them from the rebuilt error. They are kept under a symbol, so they cannot collide with a field of the class, a `DOMException` can have them, and Node prints them with the error. An error that crosses again keeps its names.
- The channel's own send decides. No `Connection` tells which serializer it has, so the server leaves out what `structuredClone` refuses and sends; when the channel refuses that too, what `v8.serialize` refuses; then what `JSON.stringify` refuses. Each turn starts from the whole error. So a thread keeps a BigInt that JSON refuses, and an `'advanced'` IPC channel loses a `SharedArrayBuffer` that a port carries.
- What the codec cannot read is left out and named in the same way, before any send: an own field whose getter throws, a `message` that cannot be read or made text, a `stack` that is not a string, and a `cause` that is a getter, that is already on the chain, or that is the 257th error of the chain. A `message` that is not a string crosses as its text and is not named, as the structured clone gives it. So `encode` never throws, and the other end accepts all that it gives.
- An own `toJSON` that is a function is left out and named on every channel. A thread's port and `'advanced'` IPC refuse the function, but `JSON.stringify` would call it on the encoded fields, and it could throw or put a text in their place.
- JSON has no text for `undefined`, a function or a symbol, so `{ value: undefined }` arrives as `{}`. The other end reads a record with no keys as a thrown value, or a cause, that is `undefined`. An array, a `Map` or a bare error has no keys either, and is refused.
- `encode(reason, serialize)` also leaves out what `serialize` refuses. It is for an error that a consumer puts in its own message, where the server cannot send again. The consumer knows its channel, so it names the serializer.
- The `RemoteSerializationError` that takes the place of a refused answer goes in the same turns as a thrown error, because its cause can be an error that a getter of the returned value threw.
- `omittedFields` tells what the codec could not read and what a serializer or a channel refused, and no more. `[]` means that the whole error was read and that nothing refused it. It does not mean that every value arrived as it was thrown: a channel can change or drop a value and refuse nothing, and such a value is not named.
- `RemoteSerializationError` stays for a returned value and for a thrown value that is not an error. Such a value is the caller's data, and a part of it would pass for the whole.

The leaders are split. Node core keeps what it can of the error that ends a worker: it skips function fields (`lib/internal/error_serdes.js`). StreamJsonRpc replaces the error with the refusal. Piscina 5.4.0 posts the native error, so the clone drops its own fields in silence, and Piscina replaces the error with the refusal only when the clone itself refuses, such as for a `message` that is a symbol. This package follows Node core, which solves the same problem on the same channel.

On a value that a channel changes, the leaders say nothing at run time and document the loss. `JSON.stringify` drops a function and writes a `Response` as `{}`. Node's docs say of the `'advanced'` serialization that it is "not a full superset of JSON", and that properties set on objects of built-in types "will not be passed on" ([child_process](https://nodejs.org/api/child_process.html#advanced-serialization)). The structured clone drops the prototype of an object. The channel's rules are the choice of whoever opens the channel, and the package promises the shape of the error (ADR 0002): each field crosses as the channel carries it.

## Considered Options

- **Replace the error, as StreamJsonRpc does.** The caller gets the reason of the channel and not the reason of the failure.
- **Leave the field out and say nothing, as Node core does.** The caller cannot tell a field that the error never had from one that was refused.
- **A marker as the value of the field.** Code that reads `error.response?.status` would find an object of another type; a field that is absent is `undefined`.
- **The names in a plain own field.** It can collide with a field of the class, and a `DOMException` crosses without own fields.
- **Try each field before the first send.** It clones every error twice, and ADR 0005 refused that check. The trials run only after a refusal.
- **Name the values that a channel changes too.** The server would serialize, read back and compare every error before its first send, also when nothing is refused, and it does not know which serializer to compare with. A comparison also needs a rule for what counts as the same: a class instance that arrives as a plain object is a change on every channel.
- **A method of `Connection` that tells what it carries.** Every connection of every consumer must then write it, and the send tells the same.

For an error that a consumer sends as a parameter (#10112):

- **`Client` and `Server` find the encoded errors in the parameters and send again.** `isEncodedReason` accepts any object that has a `value` key, so this would change the caller's data. It also cannot reach an error inside a record of the consumer's own, such as the one that `pack` of `@zukhruf/sqlite-queue` makes.
- **A send that tries again, `errors.send(error, send)`.** `pack` has no send of its own: its record is one part of a bigger message. A notification that waits for the connection is refused later, when nobody can send it again.
- **A serializer in the constructor of `ErrorCodec`.** It ties a codec to one channel, and `Server` needs three.
- **Always try `structuredClone` in `encode`.** It is the trial before the first send that this record refuses above, and its result is wrong for JSON, which refuses a BigInt that the clone keeps.
- **Keep the real circle of causes, as the clone does.** JSON cannot carry it, and the check, `decode` and the trials would each need a memory. A caller that follows `cause` in a loop would never end.

## Consequences

A caller of a method that throws such an error gets the error itself, where it got a `RemoteSerializationError`. A field is left out as a whole: an object that holds one refused value does not cross in part.

What a caller sees of a field depends on the channel (Node 26.15.0):

| Channel          | A function         | A `Response`               |
| ---------------- | ------------------ | -------------------------- |
| A thread's port  | Left out and named | Left out and named         |
| `'advanced'` IPC | Left out and named | Arrives as `{}`, not named |
| `'json'` IPC     | Dropped, not named | Arrives as `{}`, not named |

The refusal of one field can change how another is reported, because the first turn leaves out what `structuredClone` refuses. Over `'advanced'` IPC, an error with a function and a `Response` loses both, and both are named.

A consumer that sends an error as a parameter of its own call or notification passes the serializer of its channel to `encode`. Without it, a field that the channel refuses still has the whole message refused. A thrown value that is not an error has no part to leave out, so it is still refused whole.

A `Connection` with a serializer that refuses something that all three carry still answers with `RemoteSerializationError` for an error that the method throws. When a getter of the returned value throws an error with such a value, the `RemoteSerializationError` has that error as its cause, the connection refuses every turn of it too, and the server ends with an unhandled rejection (ADR 0005).

## Confirmation

`src/error/error-codec.test.ts` ("An error with a field that the channel refuses"): over a thread's port with a `Response` and with a function, which failed before the change with `RemoteSerializationError`; a refused cause of an `Error` and of a `DOMException`; a cause that lost a field, which crosses twice; an `Error` that loses one field on a thread's port and another on IPC, and a `DOMException` that crosses both; a thrown value that is not an error; a `SharedArrayBuffer` over an `'advanced'` IPC channel and a BigInt over a channel of JSON; a channel that refuses more than Node's. "An error with a value that the channel changes and does not refuse": a `Response` over an `'advanced'` IPC channel and a function over a channel of JSON, each with `[]`. Node 26.15.0: a worker that ends with a `TypeError` that has a function field reports it with its message and `code` and without the field.

The amendment (#10111, #10112). `src/error/error-codec.test.ts` ("An error that the codec cannot read whole"), each over a thread's port and over an `'advanced'` IPC channel, and each with a next call that is answered: a getter that throws, beside a function; a circle of one error, of two, and through a `DOMException`; a `message` and a `stack` that are no strings or that throw; a class whose name is no string; a chain of 20,000 causes; a `cause` that is a getter. Before the change, the peer ended and the call failed with `ConnectionLostError`, or the call never settled. "An error that a consumer encodes for its own notification with the serializer of its channel": a function over a thread's port with `structuredClone`, and a BigInt and an own `toJSON` (one that throws, one that returns text) over a channel of JSON with `JSON.stringify`. "A value that JSON has no text for": `undefined`, a function and a symbol over a channel of JSON, as a cause, as the thrown value and as what a getter of the returned value throws. "What encode gives": six shapes with no serializer and with each of the three. `src/call/server.test.ts`: a returned value whose getter throws an error with a function.

The limit of 256 errors is Cap'n Web's depth limit. `structuredClone` overflows the stack on an encoded chain of about 1,645 errors (Node 26.15.0, one run on the main thread). V8 writes the message into the stack at the first read of the stack, so an error whose `message` has no text can lose its stack too, and then both are named.
