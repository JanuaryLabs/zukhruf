# A refused message rejects only its own send, and only a lost peer is a loss

Amended on 2026-12-24 (#10111): the server sends its `RemoteSerializationError` in the same turns as a thrown error ([ADR 0008](./0008-a-thrown-error-crosses-without-the-fields-that-its-channel-refuses-and-names-them.md)). This record said that no refusal has an own field; a refusal can be an error that a getter of the returned value threw.

Superseded in part on 2026-12-24 (#10033) for a refused answer that is a thrown error. The error crosses without the fields that the channel refuses; `RemoteSerializationError` stays for a returned value and for a thrown value that is not an error ([ADR 0008](./0008-a-thrown-error-crosses-without-the-fields-that-its-channel-refuses-and-names-them.md)).

Status: Accepted 2026-11-28 (backlog #6336).

Decision-makers: the zukhruf session of #6336, with Ezz's go ("Go", 2026-11-28) on the design.

Node refuses a value that a channel cannot carry at the send, synchronously, sends nothing, and the channel goes on. A worker's port throws a `DOMException` named `DataCloneError`, an `'advanced'` IPC channel throws a plain `Error`, and a `'json'` IPC channel throws a `TypeError` for a BigInt or a cycle (and sends `{}` for a `WeakMap`). `ConnectionSupervisor` turned every rejected send into a loss. So a call with a `WeakMap` rejected with `ConnectionLostError`, every other call on the link rejected with it too, and `@zukhruf/sqlite-queue` ended its thread and started it again. An answer that the channel refused was worse: the server sent nothing, and the caller waited for ever.

## Decision

- `Connection.send(message)` serializes the message at once. A message that the channel cannot carry throws the channel's own error there, unwrapped: nothing is sent, and the connection stays open, as `postMessage` does. The promise of `send` rejects only when the connection is closed, with `ConnectionClosedError`. The two IPC adapters take `send` in its callback form, so a refusal throws and an error of the callback is a `ConnectionClosedError`. A socket connection of the mutex and of the single flight encodes its JSON line at the send in the same way.
- The supervisor lets a refusal go to the caller and stays connected. Only a closed connection is a loss.
- `PendingCalls` takes a call whose request the channel refuses out of its table and rejects it with the refusal, at `add`, at `send(id)` and at `resume()`. So `client.call(method, [new WeakMap()])` rejects with the channel's error, and the link and every other call go on. No code reads the name `DataCloneError`: two of the three channels throw something else.
- `client.notify(...)` on an open link throws the refusal at the call. A notification that waited for the connection, and is refused when it goes out, has no caller left: the client drops it and emits a `ClientWarning` (`ZUKHRUF_RPC_NOTIFICATION_REFUSED`) with the refusal as its `cause`.
- A server whose answer the channel refuses sends an error answer in its place: a `RemoteSerializationError` with the refusal as its `cause`. It is a class of its own, not the refusal, because the method ran: a caller that gets the refusal of its own argument knows that the method did not run, and one that gets `RemoteSerializationError` knows that it did.

The leaders give the serializer's error to the caller and answer every call:

- StreamJsonRpc removes a request whose send throws from its table and rethrows the error (`JsonRpc.cs:2446-2457`). An answer that it cannot serialize goes as an error with `ResponseSerializationFailure` (-32003, `JsonRpc.cs:2519`), which the caller reads as `RemoteSerializationException` (`JsonRpc.cs:1846`). `RemoteSerializationError` takes its name, as `ConnectionLostError` took `ConnectionLostException`'s.
- birpc awaits `post(serialize(req))` in the call, so a throw of the serializer rejects that call (`main.ts:245`, `main.ts:290`).
- comlink calls `postMessage` inside the promise of the call, so a `DataCloneError` rejects that call (`comlink.ts:639-646`).
- vscode-jsonrpc wraps a failed write as `MessageWriteError` (-32099, `messages.ts:63`), and the error's class is lost.

## Considered Options

- **Wrap the refusal in an error of rpc, as vscode-jsonrpc does.** The caller loses the class of the refusal, and three leaders of four give it unwrapped.
- **Check each message with `structuredClone` before the send.** It clones every message twice, and it predicts the wrong answer for a `'json'` IPC channel, which refuses a BigInt that the clone keeps.
- **Keep a refusal as a loss.** One bad argument ends every call on the link and restarts the peer, and a refused answer leaves its caller waiting.

## Consequences

A caller that sends a value that the channel cannot carry gets the channel's own error and can go on with the same link. A consumer drops any restart it did on a refusal: `@zukhruf/sqlite-queue`'s thread now answers the next call. A `Connection` of a consumer must throw a refusal at the send and reject only with `ConnectionClosedError`, or the supervisor counts the rejection as a loss.

The server sends its `RemoteSerializationError` whole, and then without what each serializer refuses, as it sends a thrown error (ADR 0008). The refusals that Node makes have no own field: the `DataCloneError` of a worker and of a `MessagePort`, the `Error` of the `'advanced'` serializer and IPC channel, and the `TypeError` of a BigInt and of a cycle in `JSON.stringify` and the `'json'` IPC channel. But a channel also throws what a getter of the returned value throws, and that error can have any own field. A `Connection` that refuses every one of these turns still ends the server with an unhandled rejection, so a `Connection` must carry an error that has only its class, its text and its stack. That is not enough by itself: the turns leave out only what one of the three serializers refuses. A `Connection` that refuses a value that all three carry, such as a `Map`, also ends the server when a getter of the returned value throws an error with that value.

## Confirmation

`src/call/client.test.ts` ("A value that the channel refuses"): a call over a worker's port and over an `'advanced'` IPC channel rejects with the channel's error, and the next call is answered; a call made before the connection opens rejects once it opens; a notification on an open link throws at the notify, and one that waited is dropped with a `ClientWarning`. `src/call/pending-calls.test.ts`: a refused request leaves the table at its add and at its resend. `src/call/server.test.ts` ("An answer that the channel refuses"): the caller gets `RemoteSerializationError` with the refusal as its cause, over a worker's port and over an IPC channel. The socket connections of `@zukhruf/mutex` and `@zukhruf/single-flight` throw the `TypeError` of `JSON.stringify` at the send and write nothing.
