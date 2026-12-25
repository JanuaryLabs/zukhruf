# An error crosses as data and is rebuilt from a list of classes, without its constructor

Amended on 2026-12-25 (#10977): a rebuilt error of a listed or a native class has the `name` that its record has in `fields`, or else the one that it inherits from its class. `RemoteSerializationError` has its name on its prototype; see "Amendment: the name of a rebuilt error" below.

Amended on 2026-12-25 (#10936): `decode` and `isEncodedReason` test the members of a record in one order, `fields`, then `domException`, then `value`. A record with `fields` is an error, whatever other member it has, and is refused when its error members are wrong. The constructor refuses a listed class that does not extend `Error`. So `decode` of an `EncodedError` always gives an `Error`, and an overload says so; see "Amendment: the order of the members" below.

Amended on 2026-12-24 (#10033): an encoded error and an encoded `DOMException` can carry `omitted`, the names of the fields that were left out because a channel refused the error with them, or because the codec could not read them (#10111) ([ADR 0008](./0008-a-thrown-error-crosses-without-the-fields-that-its-channel-refuses-and-names-them.md)).

Amended on 2026-11-28 (#6337): a `DOMException` crosses as `{ domException: { name, message, stack, cause } }` and arrives as a `DOMException` with its name, so with its `code`, as the DOMException serialization steps of WebIDL give it; see "Amendment: a DOMException" below.

Status: Accepted 2026-11-27 (backlog #4984).

Decision-makers: the zukhruf session mutex-91, which wrote paper v2 (errors cross as `{ name, message, stack, fields, cause }` and are rebuilt from a list of classes) and built step 1 of #4984, for the rebuild. Ezz approved paper v2 and gave the go on the API as built on 2026-11-27.

`structuredClone` and `v8.serialize` turn a `DatabaseError { code }` into a plain `Error`: the class and the own fields are gone (probe `4984v2/probe/native.mjs`). comlink 4.4.2, birpc 4.2.0 and vscode-jsonrpc 10.0.2 lose the `code` too (paper v2).

## Decision

`ErrorCodec.encode` sends the name of the error's own class (the `name` of its constructor), its message, its stack, its own properties other than `message`, `stack` and `cause`, and its cause, encoded the same way. A thrown value that is not an error crosses as `{ value }`.

`decode` rebuilds an error of a listed class, or of a native class, with `Reflect.construct(nativeBase, [message], Class)`. The result is a native error (`Error.isError` is true) whose prototype is the class's, and the class's constructor does not run. The stack, the cause and each field are own properties, defined with `Object.defineProperty`, so a field named `__proto__` cannot change the prototype. An error of any other class becomes a `ServerError` with the peer's name. Two classes of one name throw a `RangeError` at construction, because the name is what crosses.

## Considered Options

- **The nearest listed ancestor for an unlisted subclass.** Every error has `Error` in its chain, so no error would ever become a `ServerError`, and a caller could not tell an unlisted class from a plain `Error`.
- **`Object.create(Class.prototype)`.** The object has no `[[ErrorData]]`, so `Error.isError` and `util.types.isNativeError` are false.
- **Running the constructor.** Its parameters and side effects belong to the class, not to the codec.

## Consequences

Both ends list the same classes. A field that holds an error crosses as the channel clones it, as a plain error.

## Confirmation

`src/error/error-codec.test.ts` throws in a worker thread and checks the class, `code`, message, the thread's stack, the cause's class and that the constructor did not run; mutations E4a to E7 were CAUGHT (`mutate.mjs`, 2026-11-27).

## Amendment: a DOMException (#6337)

Before it, `encode` sent a `DOMException` as an error of the class `DOMException`, with no fields, because its `name` and `code` are getters of its prototype, not own properties. The other end does not list that class, so the reason of an aborted signal arrived as a `ServerError` named `DOMException`: the name `AbortError` and the code 20 were lost. `structuredClone` keeps them: WebIDL's [DOMException serialization steps](https://webidl.spec.whatwg.org/#idl-DOMException) write its name and message, and Node writes its stack too (probe `~/.claude/plans/6336/clone-probe.mjs`, Node 26.13.1).

`encode` now checks the brand of a `DOMException` before it checks for an error, because `Error.isError` is true for a `DOMException`. The brand check is the getter of `name`: `Reflect.get(DOMException.prototype, 'name', value)` throws a `TypeError` for any receiver that is not a `DOMException`, also for an object made with `Object.create(DOMException.prototype)`, which `instanceof` takes (probe `probe-f-brand.mjs`). Such an object crosses as it did before. A `DOMException` crosses as its name, message, stack and cause, and `decode` rebuilds it with `new DOMException(message, { name, cause })` and defines the stack. The cause crosses through the codec, as every cause does; `structuredClone` drops it.

A subclass of `DOMException` arrives as a plain `DOMException`, as the structured clone gives it. Own fields stay behind, so a `QuotaExceededError` arrives without its `quota` and `requested`.

Leaders (paper `~/.claude/plans/6336/paper.md`): Node's structured clone and birpc keep the `DOMException`; comlink keeps only the name, on a plain `Error`; vscode-jsonrpc keeps the message text; StreamJsonRpc keeps the type name.

Confirmation: `src/error/error-codec.test.ts` throws, in a worker thread, the reason of an aborted signal (`AbortError`, 20), of a timed-out signal (`TimeoutError`, 23) and the refusal of a clone (`DataCloneError`, 25), and checks each name, code, message and the thread's stack; a `DOMException` with a cause, a `DOMException` as the cause of an `Error`, a subclass, and an object with the prototype of `DOMException` alone. They failed before the change, except the last, which guards the brand check. Mutations M1 to M10 were CAUGHT (`mutate.mjs`, 2026-11-28).

## Amendment: the order of the members (#10936)

Before it, `decode` and `isEncodedReason` tested `value` first. A record with the members of an error and a member `value` decoded to that value, and `isEncodedReason` accepted it and checked no other member. `encode` never gives such a record, but another program can send one, and TypeScript takes it for an `EncodedError`. So the type `Error` for a decoded `EncodedError` was not true.

`fields` is a required member of an `EncodedError` only, so both functions now test it first, then `domException`, then `value`. A thrown value that looks like an encoded error stays a value: `encode` puts it inside `{ value }`, and the record around it has no `fields`.

A listed class that extends nothing, such as `class Lookalike { name = 'Lookalike'; message = '' }`, compiles as an `ErrorClass`, because TypeScript compares classes by their members. Its rebuilt instance was not an `instanceof Error`. The constructor now looks for the native class in the chain of prototypes, and throws a `TypeError` when there is none.

- **`value?: never` on `EncodedError`** lost: `isEncodedReason` would still accept the record from the wire and give it that type.

Confirmation: a probe of 45 thrown values, each over no channel, `structuredClone`, `v8.serialize` and JSON, gave the same result before and after the change (Node 26.15.0, 2026-12-25). `src/error/error-codec.test.ts` has the records with two members, the values that look like encoded ones, the refused class and the two types of `decode`.

## Amendment: the name of a rebuilt error (#10977)

The member `name` of a record is the name of the class. The `name` of the error itself is one of its `fields` when it is an own property, as it is after `this.name = 'DatabaseError'` in a constructor or a class field. `encode` sends it, so a listed class that sets its name so keeps it, also a name that is not the name of the class. An error with no own `name` inherits one, and so does the rebuilt error of a listed or a native class. A `ServerError` stands for a class that is not listed, so without a `name` in `fields` it has the name of that class.

`RemoteSerializationError` set its name in its constructor. A record that a program makes by hand, with no `name` in `fields`, was rebuilt as an instance of the class with the name `Error`. `SocketStore` of `@zukhruf/single-flight` makes such a record. The name is now on the prototype of the class, as the name of a native class is, so the rebuilt error has it and `fields` does not. A program that makes a record of a class of its own puts the name in `fields`, or on the prototype of the class. `encode` no longer sends `name` in the `fields` of a `RemoteSerializationError`, so a peer with an earlier version of this package rebuilds it as an instance of the class with the name `Error`.

- **`decode` sets the name of the class when `fields` has none** lost: the codec cannot tell a hand-made record from one that `encode` made for a class that sets no name. Such an error has the name `Error` on the end that threw it, and would get another name on this end. The name would also be an own property, which the error did not have, and an enumerable one after a second crossing.
- **`name` in the `fields` of the hand-made record** lost: each rebuilt error would show an own `name` that the class can give.

Confirmation: a probe of 23 errors, native, listed and unlisted, each over no channel, `structuredClone`, `v8.serialize` and JSON, gave the same names and own names before and after the change, except that a `RemoteSerializationError` has no own `name` (Node 26.15.0, 2026-12-25). `src/error/error-codec.test.ts` has the record with no `name` in `fields`, a class that sets another name and a class that sets none.
