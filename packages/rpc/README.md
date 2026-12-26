# @zukhruf/rpc

One end of a program calls methods of another end: a worker thread, a child process, or a process across a socket. This package gives what each such program writes again: a connection that comes back after a loss, calls that wait for their answers by id, a rule for a call that was in flight when the peer went away, and errors that keep their class and their fields across the boundary. Its names come from Go's `net/rpc` (`Client`, `Server`, `ServerError`) and .NET's StreamJsonRpc (`ConnectionLostException`).

The words in these documents have one meaning each. See the glossary in [CONTEXT.md](./CONTEXT.md).

## Use it

```sh
npm install @zukhruf/rpc
```

The host starts a worker thread and calls its `greet` method. The thread serves the method on its port, and notifies the host's `log` on the same link.

```ts title="host.ts"
import { Worker } from 'node:worker_threads';

import {
  Client,
  ConnectionSupervisor,
  ErrorCodec,
  type RpcMessage,
  Server,
  WorkerConnection,
} from '@zukhruf/rpc';

interface Greeter {
  greet(name: string): string;
}

const link = new ConnectionSupervisor<RpcMessage>({
  connect: async () =>
    new WorkerConnection(new Worker(new URL('./greeter.ts', import.meta.url)), {
      tag: '@greeter',
    }),
});
new Server(
  { log: (line: string) => console.log(line) },
  {
    methods: {
      log: (params): params is [string] =>
        params.length === 1 && typeof params[0] === 'string',
    },
    errors: new ErrorCodec([]),
  },
).serve(link);
await using client = new Client<Greeter>(link, {
  errors: new ErrorCodec([]),
  answers: { greet: (answer): answer is string => typeof answer === 'string' },
});
console.log(await client.call('greet', ['Ada']));
```

```ts title="greeter.ts"
import { parentPort } from 'node:worker_threads';

import {
  Client,
  ConnectionSupervisor,
  ErrorCodec,
  ParentPortConnection,
  type RpcMessage,
  Server,
} from '@zukhruf/rpc';

const link = new ConnectionSupervisor(
  new ParentPortConnection<RpcMessage>(parentPort!, { tag: '@greeter' }),
);
new Server(
  { greet: (name: string) => `Hello, ${name}` },
  {
    methods: {
      greet: (params): params is [string] =>
        params.length === 1 && typeof params[0] === 'string',
    },
    errors: new ErrorCodec([]),
  },
).serve(link);
const host = new Client<{ log(line: string): void }>(link, {
  errors: new ErrorCodec([]),
  answers: {},
});
host.notify('log', ['The greeter is ready']);
```

The thread stays alive after it notifies `log`: the server holds the link while it serves, and the client holds it only while a call or a notification waits (ADR 0004).

## Say which methods are answered

The return type of a method in the protocol decides how the other end runs it (ADR 0009):

| The method returns                      | It is    | The client uses | Its answer check           |
| --------------------------------------- | -------- | --------------- | -------------------------- |
| `void`                                  | notified | `notify`        | none: one does not compile |
| anything else, `Promise<void>` included | called   | `call`          | required                   |

Write `Promise<void>` for a method with no value that the caller must wait for, or whose error the caller must hear. `call` does not take a notified method, and `notify` does not take a called one, so a value or an error is not lost by mistake.

## Call a method of the other end

`client.call(method, params, { signal })` sends a request and waits for its answer. The method is one that does not return `void`. The answer is checked by the client's `answers` check of that method before the call gives it its type: it comes from another thread or process (mutex ADR 0017). A call made while no connection is open goes on the next one. A call that went out on a connection that is lost rejects at once with `ConnectionLostError`, and it is not sent again: the peer may have run it, as a lost Postgres commit may have committed. Its `cause` is why the connection was lost, when the connection told: the error that ended a worker thread (such as `ERR_WORKER_OUT_OF_MEMORY`), an `Error` that names the thread's exit code, or the error of a socket. A child process tells none, because its IPC channel closes before its exit is known (ADR 0007). A call whose `signal` aborts rejects with the signal's reason, and a later answer settles nothing. A call with a value that the channel cannot carry, such as a `WeakMap`, rejects with the channel's own error (a worker's `DataCloneError`, the `Error` or `TypeError` of an IPC channel), and the link and every other call go on (ADR 0005).

`client.notify(method, params)` runs the method, one that returns `void`, on the other end and waits for no answer. A notification made before the connection opens goes once it opens. On an open connection, a value that the channel cannot carry throws its error at `notify`. A notification that waited and is refused when it goes out has no caller left: it is dropped with a `ClientWarning` (`ZUKHRUF_RPC_NOTIFICATION_REFUSED`).

## Serve the methods of an object

`server.serve(link)` opens the supervisor `link` and answers each request on it with the value of the method, or with the error that it threw. It serves only the methods that `methods` names, each with the check of its parameters: a method of the target with no check is refused, as is a request whose parameters fail the check. The server holds the link while it serves, as a listening `net.Server` keeps the process alive: until the link is closed or unavailable. An answer that does not reach the link is dropped, because its caller is gone. A thrown error with a field that the channel refuses, such as a function on a thread's port, goes without that field, and `omittedFields(error)` names it (ADR 0008). Any other answer that the channel cannot carry goes as a `RemoteSerializationError` in its place, with the channel's error as its `cause`: the method ran, and the caller decides whether to call again. A notification's method that throws emits a `ServerWarning` (`ZUKHRUF_RPC_NOTIFICATION_FAILED`), because nothing answers a notification.

Each end can run a `Client` and a `Server` on one link, as StreamJsonRpc's `JsonRpc` does: the client reads the responses and the server reads the requests.

## Keep a connection across a loss

`ConnectionSupervisor` keeps one connection open at a time. It connects on `open`, replaces a connection that is lost, and stops for good when its `Connector` gives `undefined`. It emits `connected`, `message`, `disconnected`, `unavailable` and `failed`. `disconnected` carries the reason of the loss, as the connection's `close` gave it (ADR 0007).

A connection is one-shot: it lasts until it is lost or closed, and nothing opens it again. So each `connect` of a `Connector` gives a new one, as grpc-js's subchannel connector gives a new transport. A connector that gives a connection the supervisor had before gets `failed` with a `TypeError`. A link that has only one connection, such as a worker's port to its parent, takes that connection in place of a connector, as StreamJsonRpc's `JsonRpc(stream)` takes its one stream: `new ConnectionSupervisor(connection)` connects to it once, and is `unavailable` after its loss (ADR 0006).

`link.hold()` keeps the process alive through the open connection, and each one that replaces it, until the token it gives is disposed. The supervisor counts the holds of everyone who works on the link, so the release of one does not unref the work of another. A supervisor that nobody holds lets the process exit, as an unref'd socket does (ADR 0004).

## Decide what happens to a call that was in flight

`PendingCalls` is the table of the calls that wait for an answer, for a protocol of its own (the mutex's lock requests, the single flight's runs). The owner reports each loss with its reason (`interrupt(reason)`) and each new connection (`resume()`), so it can send its own messages first. Each call has a policy for a loss:

| Policy            | What happens                                                                                                                                                | Who uses it                                           |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| `'resend'`        | The call goes again on the next connection.                                                                                                                 | The mutex's acquire and look, the single flight's run |
| `{ atLoss }`      | The call leaves the table at the loss, and `atLoss` settles it with its reason.                                                                             | `Client`: `ConnectionLostError`                       |
| `{ atReconnect }` | The call waits, unsent, and `atReconnect` settles it when the next connection opens. A reconnect that fails or cannot come rejects it with the other calls. | The mutex's try: busy                                 |

A call holds the link from its add until it is taken, so the process exits only when no call, and no other holder of the link, waits.

## Carry errors across

`new ErrorCodec(classes)` encodes a thrown value as `{ name, message, stack, fields, cause }`, a `DOMException` as `{ domException: { name, message, stack, cause } }`, and rebuilds it on the other end. Each of the two shapes also has `omitted`, the names of what was left out, when the codec could not read a part of it or a channel refused one. `structuredClone` and `v8.serialize` rebuild every error as its native base class and drop own fields such as `code`. The codec rebuilds an error of a listed class, or of a native class (`Error`, `TypeError`, `RangeError` and the others that HTML's structured clone keeps), as an instance of that class with the peer's message, stack, cause and own fields. It does not run the class's constructor. A `DOMException`, such as the `AbortError` of an aborted signal, arrives as a `DOMException` with its name, so with its `code`, and with its message, stack and cause, as the structured clone gives it; a subclass arrives as a plain `DOMException`, without its own fields. An error of a class that the codec does not list arrives as a `ServerError` with the peer's name, message and fields. A thrown value that is not an error arrives as it is. Each listed class must extend the `Error` of the realm that loads the codec: the constructor refuses any other class with a `TypeError`, also one of another `node:vm` context.

`decode` reads the first of these members that the record has, and `isEncodedReason` checks that same member. `encode` never gives two of them, but a record of another program can have both, and the first one decides ([ADR 0002](./docs/adr/0002-an-error-crosses-as-data-and-is-rebuilt-from-a-list-of-classes-without-its-constructor.md)):

| The record has    | `decode` gives                                         | Its type  |
| ----------------- | ------------------------------------------------------ | --------- |
| 1. `fields`       | The error: its listed or native class or `ServerError` | `Error`   |
| 2. `domException` | The `DOMException`                                     | `unknown` |
| 3. `value`        | The value, also when it looks like an encoded error    | `unknown` |
| No member         | `undefined`, which JSON drops                          | `unknown` |

The type is `Error` when the argument is typed as an `EncodedError`. For an `EncodedReason`, which can be a plain value, it is `unknown`.

When the channel refuses the error, the server sends it again without what the channel cannot carry: the own fields that it refuses, or a cause that is not an error and that it refuses. The class, the message, the stack and every other field go. `omittedFields(error)` gives the names of what was left out, and a log that prints the error shows them too. A cause that is an error has its own names (ADR 0008).

`encode` never throws, and `isEncodedReason` accepts what it gives. What it cannot read is left out and named too (ADR 0008):

| Part of the error                                                              | What arrives                                                                                 |
| ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------- |
| An own field whose getter throws                                               | Left out and named                                                                           |
| An own `toJSON` that is a function                                             | Left out and named, because `JSON.stringify` would send what it gives in place of the fields |
| A `message` that is not a string                                               | Its text, not named; `''`, and `message` is named, when it has no text                       |
| A `stack` that is not a string                                                 | Left out, and `stack` is named                                                               |
| A `cause` that is a getter, or that is an error already on the chain of causes | Left out, and `cause` is named                                                               |
| The causes after the first 256 errors of a chain                               | Left out, and `cause` is named on the last error                                             |

An error that you put in a message of your own, such as a parameter of a notification, goes out in your send, and the server cannot send it again. Give `encode` the serializer of that channel, and it leaves out and names what the serializer refuses. A thrown value that is not an error has no part to leave out, so it stays as it is:

```ts
client.notify('failed', [errors.encode(error, structuredClone)]); // a thread's port
response.end(JSON.stringify(errors.encode(error, JSON.stringify))); // a JSON body
```

`omittedFields(error)` is `[]` when the whole error was read and nothing refused it. That does not say that every value arrived as it was thrown, because a channel can change or drop a value and refuse nothing, and nothing names that value:

| Channel          | A field that holds a function | A field that holds a `Response` |
| ---------------- | ----------------------------- | ------------------------------- |
| A thread's port  | Left out and named            | Left out and named              |
| `'advanced'` IPC | Left out and named            | Arrives as `{}`, not named      |
| `'json'` IPC     | Dropped, not named            | Arrives as `{}`, not named      |

## Share a channel with the application

`WorkerConnection`, `ParentPortConnection`, `ChildProcessConnection` and `ProcessChannelConnection` carry each message in the envelope of their `tag`: `{ [tag]: message }`. The application's own messages, and those of another tag, are not read, so they share the channel. The mutex's tag is `'@lock'`. An adapter's `close()` is final: its `send` then rejects with `ConnectionClosedError` and sends nothing, and it emits no message, even after `ref()`.

| Adapter                    | End                              | Tells of a lost peer by                | Keeps the process alive |
| -------------------------- | -------------------------------- | -------------------------------------- | ----------------------- |
| `WorkerConnection`         | The thread that started a worker | the worker's error, or `exit`          | The worker does         |
| `ParentPortConnection`     | A worker thread                  | never: the thread ends with its parent | While ref'd             |
| `ChildProcessConnection`   | A parent process                 | `disconnect`                           | The child does          |
| `ProcessChannelConnection` | A child process                  | `disconnect`                           | While ref'd             |

## Errors

| Error                      | When                                                                                                                                                                                                                                                                                                     |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ConnectionLostError`      | A call was in flight on a connection that was lost, the client was disposed, or no peer can come again.                                                                                                                                                                                                  |
| `ServerError`              | The peer threw an error of a class that this end's codec does not list.                                                                                                                                                                                                                                  |
| `ConnectionClosedError`    | A send of an adapter cannot reach the peer, because the peer is gone or this end closed the connection.                                                                                                                                                                                                  |
| `RemoteSerializationError` | The peer ran the method, and its channel could not carry the value that it returned, or a thrown value that is not an error. The `cause` is the channel's error.                                                                                                                                         |
| The channel's own error    | A call or a notification has a value that the channel cannot carry. Nothing is sent, and the link goes on.                                                                                                                                                                                               |
| `TypeError`                | The server has no such method, the parameters fail its check, the answer fails the client's check, or its error is not one that `isEncodedReason` accepts. As `failed` of a supervisor: its connector gave a connection that it had before. As `new ErrorCodec`: a listed class does not extend `Error`. |
| `RangeError`               | Two classes of an `ErrorCodec` have one name, or `PendingCalls.add` gets an id that waits already.                                                                                                                                                                                                       |

## What the package does not do

- **It does not tell the server that a call was cancelled.** A call whose signal aborts stops only its own wait. A protocol that must stop the work sends its own notification, as JSON-RPC's `$/cancelRequest`.
- **It does not send a lost `Client` call again.** Only the caller knows whether the call may run twice.
- **It does not speak JSON on the wire.** The messages use the member names of JSON-RPC 2.0 and travel as the channel clones them; a socket protocol frames them itself.

## Who uses it

| Consumer                 | How                                                                                                                                                                                                                    | Record               |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------- |
| `@zukhruf/mutex`         | The thread and IPC lock stores connect through its adapters with the tag `'@lock'`; `RemoteLockClient` keeps its acquires, tries and looks in `PendingCalls`, and makes the cause of a failed grant with `ErrorCodec`. | #4984, #2496, #10937 |
| `@zukhruf/single-flight` | `FlightClient` keeps its runs in `PendingCalls` over the supervisor. `SocketStore` rebuilds the error of a leader with `ErrorCodec`.                                                                                   | #4984, #2520, #10937 |
| `@zukhruf/pool`          | `Pool` makes the cause of a `JobFailedError` with `ErrorCodec`, from the name and the message that its store keeps of a failed job.                                                                                    | #10937               |
| `@capricious/run`        | `OnWorkers` calls `build` and `answer` and notifies `abort` and `close` on each worker thread through `Client`, `Server` and `ConnectionSupervisor`, with the tag `'@capricious/run'`.                                 | capricious #9203     |

## The same concepts in other systems

| Concept                         | Other systems                                                                                                                                                                                                                                 |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Client and server               | Go [`net/rpc`](https://pkg.go.dev/net/rpc) `Client`, `Server`; StreamJsonRpc [`JsonRpc`](https://github.com/microsoft/vs-streamjsonrpc)                                                                                                       |
| A method that is only notified  | StreamJsonRpc [proxies](https://raw.githubusercontent.com/microsoft/vs-streamjsonrpc/main/docfx/docs/proxies.md): a method that returns `void`; Android AIDL [`oneway`](https://source.android.com/docs/core/architecture/aidl/aidl-language) |
| A lost call                     | StreamJsonRpc `ConnectionLostException`; Go `rpc.ErrShutdown`                                                                                                                                                                                 |
| A remote error                  | Go `rpc.ServerError`; StreamJsonRpc `RemoteInvocationException`                                                                                                                                                                               |
| An answer that cannot cross     | StreamJsonRpc `RemoteSerializationException` (`ResponseSerializationFailure`, -32003)                                                                                                                                                         |
| The message shape               | [JSON-RPC 2.0](https://www.jsonrpc.org/specification), sections 4 and 5                                                                                                                                                                       |
| The errors that survive a clone | HTML [structured clone](https://html.spec.whatwg.org/multipage/structured-data.html#structuredserializeinternal) of `[[ErrorData]]`                                                                                                           |
| A `DOMException` that crosses   | WebIDL [DOMException serialization steps](https://webidl.spec.whatwg.org/#idl-DOMException)                                                                                                                                                   |

comlink 4.4.2, birpc 4.2.0 and vscode-jsonrpc 10.0.2 were probed on Node 26.13.1 (#4984, paper v2): each leaves a call pending after its thread exits, and each loses the `code` of a thrown error.

## API

```ts
export class ConnectionSupervisor<
  Outgoing,
> extends EventEmitter<SupervisorEvents> {
  constructor(source: Connector<Outgoing> | Connection<Outgoing>);
  readonly status: SupervisorStatus;
  open(): void;
  send(message: Outgoing): boolean;
  hold(): Disposable;
  close(): Promise<void>;
}
export class PendingCalls<Request, Answer> {
  constructor(link: ConnectionSupervisor<Request>);
  add(
    id: string,
    request: Request,
    onLost: LostCallPolicy<Answer>,
  ): Promise<Answer>;
  get(id: string): Request | undefined;
  update(id: string, request: Request): void;
  send(id: string): void;
  take(id: string): TakenCall<Request, Answer> | undefined;
  resume(): void;
  interrupt(reason: unknown): void;
  rejectAll(reason: (request: Request) => unknown): void;
}
export class Client<Remote extends Methods<Remote>> implements AsyncDisposable {
  constructor(
    link: ConnectionSupervisor<RpcMessage>,
    options: { errors: ErrorCodec; answers: AnswerChecks<Remote> },
  );
  /** A `CalledMethod` is one that does not return `void`. */
  call<M extends CalledMethod<Remote>>(
    method: M,
    params: Parameters<Remote[M]>,
    options?: { signal?: AbortSignal },
  ): Promise<Awaited<ReturnType<Remote[M]>>>;
  /** A `NotifiedMethod` is one that returns `void`. */
  notify<M extends NotifiedMethod<Remote>>(
    method: M,
    params: Parameters<Remote[M]>,
  ): void;
}
export class Server<Local extends Methods<Local>> {
  constructor(
    target: Local,
    options: { methods: ParamChecks<Local>; errors: ErrorCodec },
  );
  serve(link: ConnectionSupervisor<RpcMessage>): void;
}
export class ErrorCodec {
  constructor(classes: readonly ErrorClass[]);
  encode(reason: unknown, serialize?: Serializer): EncodedReason;
  decode(encoded: EncodedError): Error;
  decode(encoded: EncodedReason): unknown;
}
/** Throws when it cannot carry `value`; what it returns is not read. */
export type Serializer = (value: unknown) => unknown;
export function omittedFields(error: Error): readonly string[];
export type EncodedReason = EncodedError | EncodedDOMException | EncodedValue;
export interface EncodedDOMException {
  domException: {
    name: string;
    message: string;
    stack: string | undefined;
    cause?: EncodedReason;
    omitted?: readonly string[];
  };
}
export function isEncodedReason(value: unknown): value is EncodedReason;
```

## Documentation

- [ADR 0001](./docs/adr/0001-a-lost-call-follows-the-policy-that-its-caller-gives.md): a lost call follows the policy that its caller gives.
- [ADR 0002](./docs/adr/0002-an-error-crosses-as-data-and-is-rebuilt-from-a-list-of-classes-without-its-constructor.md): an error crosses as data and is rebuilt from a list of classes, without its constructor.
- [ADR 0003](./docs/adr/0003-each-end-checks-what-it-receives.md): each end checks what it receives.
- [ADR 0004](./docs/adr/0004-a-link-has-one-count-of-holds.md): a link has one count of holds.
- [ADR 0005](./docs/adr/0005-a-refused-message-rejects-only-its-own-send-and-only-a-lost-peer-is-a-loss.md): a refused message rejects only its own send, and only a lost peer is a loss (superseded in part by ADR 0008).
- [ADR 0006](./docs/adr/0006-a-connection-is-one-shot-and-each-connect-makes-a-new-one.md): a connection is one-shot, and each connect makes a new one.
- [ADR 0007](./docs/adr/0007-a-lost-connection-names-why-and-a-call-lost-with-it-has-that-reason-as-its-cause.md): a lost connection names why, and a call lost with it has that reason as its cause.
- [ADR 0008](./docs/adr/0008-a-thrown-error-crosses-without-the-fields-that-its-channel-refuses-and-names-them.md): a thrown error crosses without the fields that its channel refuses, and names them.
- [ADR 0009](./docs/adr/0009-a-method-that-returns-void-is-notified-and-every-other-one-is-called.md): a method that returns `void` is notified, and every other one is called.
- [Copied code](./docs/copied-code.md)
