# A thrown error crosses without the fields that its channel refuses, and names them

Status: Accepted 2026-12-24 (backlog #10033).

Decision-makers: the capricious session 769dd6c7, which chose from the leaders that the error crosses with what the channel carries, and its implementer agent, for the serializers and the names.

A served method can throw an error with an own field that the channel cannot carry: an error of an HTTP client that holds its `Response`, or an error with a function. The channel refused the whole answer, and the server sent a `RemoteSerializationError` in its place (ADR 0005). So the caller lost the class, the message and the `code` of the error for the sake of one field, although ADR 0002 promises them.

## Decision

- When the channel refuses the answer of a thrown error, the server sends the error again without what cannot cross: each own field that is refused, and a cause that is not an error and is refused. A cause that is an error loses its own refused fields in the same way.
- What is left out is named. `EncodedError` and `EncodedDOMException` carry the names in `omitted`, and `omittedFields(error)` reads them from the rebuilt error. They are kept under a symbol, so they cannot collide with a field of the class, a `DOMException` can have them, and Node prints them with the error. An error that crosses again keeps its names.
- The channel's own send decides. No `Connection` tells which serializer it has, so the server leaves out what `structuredClone` refuses and sends; when the channel refuses that too, what `v8.serialize` refuses; then what `JSON.stringify` refuses. Each turn starts from the whole error. So a thread keeps a BigInt that JSON refuses, and an `'advanced'` IPC channel loses a `SharedArrayBuffer` that a port carries.
- `omittedFields` tells what the server left out after a refusal, and no more. `[]` means that no channel refused the error. It does not mean that every value arrived as it was thrown: a channel can change or drop a value and refuse nothing, and such a value is not named.
- `RemoteSerializationError` stays for a returned value and for a thrown value that is not an error. Such a value is the caller's data, and a part of it would pass for the whole.

The leaders are split. Node core keeps what it can of the error that ends a worker: it skips function fields (`lib/internal/error_serdes.js`). StreamJsonRpc and Piscina replace the error with the refusal. This package follows Node core, which solves the same problem on the same channel.

On a value that a channel changes, the leaders say nothing at run time and document the loss. `JSON.stringify` drops a function and writes a `Response` as `{}`. Node's docs say of the `'advanced'` serialization that it is "not a full superset of JSON", and that properties set on objects of built-in types "will not be passed on" ([child_process](https://nodejs.org/api/child_process.html#advanced-serialization)). The structured clone drops the prototype of an object. The channel's rules are the choice of whoever opens the channel, and the package promises the shape of the error (ADR 0002): each field crosses as the channel carries it.

## Considered Options

- **Replace the error, as StreamJsonRpc and Piscina do.** The caller gets the reason of the channel and not the reason of the failure.
- **Leave the field out and say nothing, as Node core does.** The caller cannot tell a field that the error never had from one that was refused.
- **A marker as the value of the field.** Code that reads `error.response?.status` would find an object of another type; a field that is absent is `undefined`.
- **The names in a plain own field.** It can collide with a field of the class, and a `DOMException` crosses without own fields.
- **Try each field before the first send.** It clones every error twice, and ADR 0005 refused that check. The trials run only after a refusal.
- **Name the values that a channel changes too.** The server would serialize, read back and compare every error before its first send, also when nothing is refused, and it does not know which serializer to compare with. A comparison also needs a rule for what counts as the same: a class instance that arrives as a plain object is a change on every channel.
- **A method of `Connection` that tells what it carries.** Every connection of every consumer must then write it, and the send tells the same.

## Consequences

A caller of a method that throws such an error gets the error itself, where it got a `RemoteSerializationError`. A field is left out as a whole: an object that holds one refused value does not cross in part.

What a caller sees of a field depends on the channel (Node 26.15.0):

| Channel          | A function         | A `Response`               |
| ---------------- | ------------------ | -------------------------- |
| A thread's port  | Left out and named | Left out and named         |
| `'advanced'` IPC | Left out and named | Arrives as `{}`, not named |
| `'json'` IPC     | Dropped, not named | Arrives as `{}`, not named |

The refusal of one field can change how another is reported, because the first turn leaves out what `structuredClone` refuses. Over `'advanced'` IPC, an error with a function and a `Response` loses both, and both are named.

The names are of this package's calls. A consumer that sends `ErrorCodec.encode(error)` as a parameter of its own call or notification still has the whole message refused.

A `Connection` with a serializer that refuses something that all three carry still answers with `RemoteSerializationError`.

## Confirmation

`src/error/error-codec.test.ts` ("An error with a field that the channel refuses"): over a thread's port with a `Response` and with a function, which failed before the change with `RemoteSerializationError`; a refused cause of an `Error` and of a `DOMException`; a cause that lost a field, which crosses twice; an `Error` that loses one field on a thread's port and another on IPC, and a `DOMException` that crosses both; a thrown value that is not an error; a `SharedArrayBuffer` over an `'advanced'` IPC channel and a BigInt over a channel of JSON; a channel that refuses more than Node's. "An error with a value that the channel changes and does not refuse": a `Response` over an `'advanced'` IPC channel and a function over a channel of JSON, each with `[]`. Node 26.15.0: a worker that ends with a `TypeError` that has a function field reports it with its message and `code` and without the field.
