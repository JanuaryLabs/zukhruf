# Each end checks what it receives

Amended on 2026-12-25 (#10222): `answers` has one check for each method that is called. A method that returns `void` is notified, so nothing answers it, and a check for it does not compile ([ADR 0009](./0009-a-method-that-returns-void-is-notified-and-every-other-one-is-called.md)). Before, a protocol gave a check for every method, and the check of a notified one never ran.

Amended on 2026-12-24 (#10111): an answer whose error is not one that `isEncodedReason` accepts fails the client's check too, so its call rejects with a `TypeError` that names the method. Before, the client dropped such an answer, and the call waited for ever. An older or a foreign peer can send one.

Status: Accepted 2026-11-27 (backlog #4984).

Decision-makers: the zukhruf session mutex-91, which built step 1 of #4984. Paper v2 gave `Client(link, { errors })` and `Server(target, { methods: (keyof Local)[], errors })`; Ezz gave the go on the API as built on 2026-11-27.

An answer arrives from another thread or process. The mutex checks each message before it reads it (`isLockResponse`, mutex ADR 0017). The workspace's lint refuses `as` (`zukhruf/base/typescript`) and `any` (`island/no-explicit-any`), so a typed `call` cannot give an unchecked answer the type of its method.

## Decision

The `Client` takes `answers`: for each method of the peer, a check of its answer. A call whose answer fails its check rejects with a `TypeError`. The `Server` takes `methods`: for each method that it serves, a check of its parameters. A method with no check is not served, also when the target has it, and a request whose parameters fail the check rejects with a `TypeError` before the method runs.

## Considered Options

- **The types of paper v2, with an `as` at the answer.** The lint refuses it, and a wrong answer would flow on with a false type.
- **`Promise<unknown>` from `call`.** Each consumer would write the same narrowing after each call.
- **A list of method names on the server.** It names what is served, but the parameters would reach the method unchecked.

## Consequences

A consumer writes one check for each method. The keys of the server's checks are the list of served methods, so the two cannot disagree.

## Confirmation

`src/call/server.test.ts` and `src/call/client.test.ts`: mutations S10, S11 and C12 were CAUGHT (`mutate.mjs`, 2026-11-27). `src/call/client.test.ts` ("A call that the peer answers with an error of no encoded shape"): a scripted peer answers with `1`, with `null` and with an error whose message is an object; before the amendment, each call never settled.
