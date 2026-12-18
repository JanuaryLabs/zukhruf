# The instanceof check holds only for a real error, by Error.isError

Status: Proposed 2026-12-18 (backlog #9198). Ezz approved the design on 2026-12-18; the paper is for his review before any code.

Decision-makers: the zukhruf session of 2026-12-18 (errors paper), from the survey of 2026-12-18; Ezz approved the API.

The key of ADR 0001 is on the prototype, so any object whose chain holds the prototype carries it, also one that is no error: `Object.create(DisposedError.prototype)`. Pool's and capricious' check reads only the key, so they take that object. rpc ADR 0002 rejected the same object for its rebuild: it has no `[[ErrorData]]`, so `Error.isError` and `util.types.isNativeError` are false for it.

`Error.isError` is ES2026 (TC39 stage 4, 2025-05). It is true for each object built by a native error constructor, a subclass, a `DOMException`, and an error rebuilt with `Reflect.construct(Error, [m], Sub)`; it is false for `Object.create(Error.prototype)` and for `{ name, message, stack }`. Unlike `instanceof Error`, it holds across realms: a `vm` context has its own `Error` (survey probes, Node 26.14.0). `util.isNativeError` is gone in Node 26.

## Decision

The `Symbol.hasInstance` of a branded class answers `Error.isError(value) && value[key] === true`. A value that is no object, or no real error, is not an instance, and the check never throws: a `catch` can get any value. For a subclass that is not branded, the check stays the prototype chain (ADR 0001).

## Considered Options

- **The key alone**, as pool, capricious and Temporal. `Object.create(Class.prototype)` passes.
- **`instanceof Error` first.** False across realms, so it undoes the cross-realm reach of `Symbol.for`.
- **`util.types.isNativeError`.** Node only; `Error.isError` is the standard.
- **`Error.isError`, then the key.** This option was selected.

## Consequences

- An object that only borrows the prototype is not an instance, and a structural fake with the right name is not either (ADR 0001).
- An error of another realm with the same key is an instance, because the registry of `Symbol.for` is shared by all realms of the process.
- This is new against the three copies: pool and capricious read only the key, and deepagents already checks `Error.isError`.

## Confirmation

- Probe `brandprobe/run.ts` (main session, 2026-12-18): `Object.create rejected true`, `plain same name rejected true`, `proto rebuilt w/o ctor true`.
- Survey probe (`vm.runInNewContext`): a class with the same `Symbol.for` key in another realm is recognized; `instanceof Error` is false there, and `Error.isError` is true.
- At the code step: requirements 3, 5, 7 and 12 of the [README](../../README.md#requirements) are test rows, with a mutation that drops the `Error.isError` gate.
