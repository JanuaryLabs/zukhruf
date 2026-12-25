# A method that returns `void` is notified, and every other one is called

Status: Accepted 2026-12-25 (backlog #10222).

Decision-makers: the capricious session 769dd6c7, which chose the return type from the leaders, and Ezz, who gave the go on the change that a caller sees ("Yes", 2026-12-25, to "may a method's return type decide it (void = notified, anything else = called), with call and notify typed to match?").

A client can call a method of its peer, or notify it. ADR 0003 asked for a check of the answer of every method. The five protocols that use `Client` (four in `@zukhruf/sqlite-queue` and `@zukhruf/sqlite-notify`, and one in the planned change of capricious #9203) have 37 methods, and 22 of them are only notified, so 22 checks could never run. The types also did not tell the two kinds apart:

- `notify('add', [1, 2])` compiled. The peer ran `add`, and its value was lost with no word.
- A caller could not read in the protocol whether a method answers. Three methods returned `void` and were called for their errors, and three returned `Promise<void>` and were notified.

## Decision

The return type of a method in the protocol is its kind. A method that returns exactly `void` is a `NotifiedMethod`. Every other method is a `CalledMethod`, also one that returns `Promise<void>`, `undefined`, `never`, `unknown`, `any` or `void | Promise<void>`.

`Client.call` takes only the called methods, and `Client.notify` only the notified ones. `AnswerChecks` requires a check for each called method and refuses one for a notified method.

The protocol is written from the side of the caller. `void` says "told, with no answer", and `Promise<void>` says "answers when it is done, or with its error".

Nothing changes when the program runs. The server still answers each request that has an id and runs each notification without an answer. It cannot see the types, so a peer of another build can still pair them wrongly, as before.

## Considered Options

- **Two interfaces, `Client<Calls, Notifications>`.** vscode-jsonrpc, the Language Server Protocol, the MCP SDK and Electron declare the two kinds apart. Each `Client` type would need a second type argument, and a notification could still declare a value that nobody gets.
- **A marker on the method, or a table of the notifications.** It is a new thing to declare, with code on the server, for what `void` can say.
- **The kind read from the checks that are present.** TypeScript does not infer a second type argument when the first is written, so each host would name the called methods again. A forgotten check would change the kind of its method.
- **A server that refuses the wrong kind.** It needs a table of the kinds when it runs. No host has met the case.

## Consequences

- No method is both called and notified.
- A method that the caller must hear to fail returns a promise. The `ServerWarning` of the peer is the only place where the failure of a notified method shows.
- A class that has an async implementation of a notified method cannot say `implements` its protocol, because the lint refuses a promise where `void` is expected (`@typescript-eslint/no-misused-promises`). `new Server<Protocol>(target, …)` checks the target in its place.
- A method that returns `any` is called, so its value is not lost. The lint refuses `any`, but a type from outside can bring one, such as `ReturnType<typeof JSON.parse>`.

## Confirmation

`src/types.test.ts` states the claims, and the typecheck target proves them. Eight mutants of the types, checked in memory with TypeScript 6.0.2 on 2026-12-25, each make that file fail to compile: the test of `void` in one direction only, in the other direction only, on the awaited type, and in a form that takes `any` for `void`; `AnswerChecks` without its refusal, and with optional checks; `call` that takes every method, and `notify` that takes every method.

The leaders:

- [StreamJsonRpc](https://raw.githubusercontent.com/microsoft/vs-streamjsonrpc/main/docfx/docs/proxies.md) 2.26.150: one interface, where `void` sends a notification and `Task` a request. The names of this package come from it.
- React Native codegen: `Promise` and `void` return types are two kinds of method (`serializeMethod.js` lines 416-419).
- [Android AIDL](https://source.android.com/docs/core/architecture/aidl/aidl-language): `oneway void`, which cannot return a value.
- vscode-jsonrpc 10.0.2: `RequestType` and `NotificationType` (`messages.d.ts` lines 187 and 274).
- birpc 4.2.0 does not tell the two apart (`index.d.mts` lines 154 and 162), as this package did before.
