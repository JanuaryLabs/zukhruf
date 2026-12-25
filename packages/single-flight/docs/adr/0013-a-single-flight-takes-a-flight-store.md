# A single flight takes a flight store

Superseded in part on 2026-12-25 (#10937) for the export of the type `Failure` from `/socket`. The export is gone: `FlightFailedError` has the failure of the leader as its `cause`, an `Error` ([ADR 0014](./0014-the-error-of-a-joiner-has-its-own-words-and-the-failure-of-the-leader-is-its-cause.md)).

Superseded in part on 2026-12-14 (#8295) for the consequence that `/memory` loads `@zukhruf/fs` through the root of `@zukhruf/fencing`. `FileTokenSource` moved to `@zukhruf/fencing/file`, and the root keeps only the parts with no file system, so `/memory` loads no `@zukhruf/fs` and no `node:sqlite` ([fencing README](../../../fencing/README.md#token-sources)).

Status: Accepted 2026-12-14 (backlog #8285).

Decision-makers: Ezz ruled on 2026-12-14 that `SingleFlight` takes a store, as the `Mutex` of `@zukhruf/mutex` takes a `LockStore`, rather than a separate group for one process in `@zukhruf/async`. He ruled on the questions Q1 to Q4 of the API paper the same day. The session decided Q5 from the glossary.

This decision supersedes the option "A mode for one process, and a mode across processes" of [ADR 0003](./0003-a-caller-leads-or-joins-in-one-request-to-an-elected-coordinator.md). ADR 0003 refused it: "A second path for one process gives no new feature, and it is a second set of rules to keep correct."

Up to 0.8.70, `SingleFlight` took a directory, a codec and a clock, and each call was a round trip to a coordinator elected in that directory, also when every caller was in one process. The first consumer in one process, the coalescing middlewares of `@zukhruf/model-middleware` (backlog #8205 W4), cannot afford that. It shares model calls whose values are objects that a codec would copy, and each call would need a directory, a codec and a round trip. ADR 0003 did not weigh such a caller, and "no new feature" is false for it: in one process, a joiner can get the leader's own object.

## Decision

`SingleFlight<T>` is a small core over a store. The store is a service provider interface (SPI): `SingleFlight` calls it, and hosts only build it and hand it over, as with `LockStore`.

```ts
interface FlightStore<T> {
  join(key: string, options: RunOptions): Promise<Joined<T>>;
}
type Joined<T> = { readonly led: FlightLead<T> } | { readonly value: T };
interface FlightLead<T> extends FencedLease, Disposable {
  land(value: T): T;
  fail(error: unknown): void;
}
```

- **The core keeps the rules that hold for every store.** `run(key, work, { signal, onJoin })` and its result `{ value, joined }` are unchanged. A caller's signal stops only its own wait ([ADR 0004](./0004-a-cancel-withdraws-only-its-caller.md)). A work error after a lost lease rejects with `LeaseLostError` ([ADR 0007](./0007-a-work-error-after-a-lost-lease-rejects-with-leaselosterror.md)). The core disposes the lead on every path, so the socket store frees its key lock ([ADR 0010](./0010-a-leader-holds-a-kernel-lock-on-its-key-until-its-outcome-is-handed-over.md)). `SingleFlight` owns nothing and has no dispose, as `Mutex` has none.
- **`MemoryStore<T>`** at `@zukhruf/single-flight/memory` is Go's `singleflight.Group`: one store object, no options, nothing to dispose. Its lease never aborts, and its tokens come from a `CounterTokenSource`.
- **`SocketStore<T>`** at `@zukhruf/single-flight/socket` is the directory group of ADR 0003 to ADR 0012, unchanged. Only it takes the directory, the codec, the clock and `leaseDuration`, so a codec without a directory cannot be written. Its `land` encodes the value, refuses a lost flight, sends the text, and gives the leader `decode(text)`. The host disposes it.
- **Each store's path gives the store and the errors only it throws**, as [mutex ADR 0020](../../../mutex/docs/adr/0020-each-store-family-has-its-own-import-path.md) does. The root gives the core, the SPI types and `LeaseLostError`. `/socket` gives `FlightFailedError`, `FlightInterruptedError`, `ProtocolVersionError`, `NetworkDirectoryError`, `Codec` and `Failure`. Thus `/memory` loads no election, pipe or socket client. `src/import-paths.test.ts` reads the built files to keep it so.

The rulings:

- **Q1. A joiner of a memory flight whose work threw rejects with the leader's own error object**, as in Go, .NET HybridCache and promise-coalesce. The AI SDK's `APICallError` then stays intact for the retry and fallback middlewares around a coalescing middleware. A `SocketStore` joiner still gets `FlightFailedError`: an error object cannot cross a process.
- **Q2. A memory flight runs on when every caller has left**, as in Go x/sync. The store does not abort the work. A later call of the key joins it. The leaders that abort a shared call once all callers left (HybridCache, Go's resolver, RxJS `share()`) were weighed and not followed.
- **Q3. The names are `MemoryStore` and `SocketStore`, under `/memory` and `/socket`**, as the mutex names its stores. A host that imports both packages aliases one of them.
- **Q4. No `Forget(key)`.** Ezz first chose Go's `Forget`, then dropped it on 2026-12-14 once the build showed it cannot be exact on a `SocketStore` (see Consequences); no caller needs it.
- **Q5. The SPI method is `join(key, { signal, onJoin })`, answering `{ led } | { value }`.** Join is the glossary's word for meeting a flight. A `run` on the store would clash with `SingleFlight.run`.

## Considered Options

- **A separate group for one process in `@zukhruf/async`.** Ezz refused it: it would be a second package with the domain of this one.
- **Optional options on the class (`{ directory?, codec? }`).** A codec without a directory, or a directory without a codec, could be written. The store split makes those states impossible.
- **An untyped store that carries `unknown`.** The `T` of `SingleFlight` would then go unchecked. The paper's probe showed that `new SingleFlight(new SocketStore(directory, { codec }))` infers `T` from the codec, and that a store of another `T` is refused.
- **A store that takes the work (`run` on the store).** Each store would repeat the rules of ADR 0004 and ADR 0007. With `join` and a lead, the core keeps them once.
- **A core and a store, with the store's lead as `FencedLease` and `Disposable`.** This option was selected.

## Consequences

- Each construction changes: `new SingleFlight(new SocketStore(directory, { codec, clock }))`, and the host disposes the store. The errors of the socket store move to `/socket`. There is no compatibility path. The consumers in context-compiler, elt and agent-plugin move after the release.
- `run`, its options, its result, and the behaviour of the socket store stay as they were: its suites pass unchanged on `SocketStore`.
- A `catch` written for `SocketStore` (`instanceof FlightFailedError`) does not match a `MemoryStore` joiner, which gets the work's own error. The README's store table says so.
- A `MemoryStore` joiner gets the leader's own object, so a caller must not change it.
- There is no `Forget`. It cannot be exact across the processes of a `SocketStore`: a new flight of a forgotten key cannot start beside the old one, because the old leader holds the key lock until its outcome is handed over (ADR 0010); and after a failover, the old leader reasserts its flight to the next coordinator, which would then let new calls join the forgotten flight. Making it exact needs a protocol change and an async `forget` on both stores, and no caller needs it, so Ezz dropped it (2026-12-14).
- `/memory` still loads `@zukhruf/fencing`, for `FencingToken`. The root of that package exports `FileTokenSource`, which loads `@zukhruf/fs` and through it `@zukhruf/sqlite-open`. The memory store does not use them.
