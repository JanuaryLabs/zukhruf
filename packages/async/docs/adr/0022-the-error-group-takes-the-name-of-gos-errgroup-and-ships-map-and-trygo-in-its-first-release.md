# The error group takes the name of Go's errgroup, and ships map and tryGo in its first release

Status: Accepted 2026-12-02 (backlog #6930). Built 2026-12-02 in `src/err-group.ts`.

Decision-makers: Ezz, on three splits that the evidence did not decide (2026-12-02, answers to Q1, Q3 and Q4 of the paper of #6930): the name `ErrGroup`, `ErrGroup.map` in the first release, and `tryGo` in the first release. A subagent of the zukhruf session 550d4ce3 wrote the options from the leaders' sources (the paper of #6930).

The group of [ADR 0020](./0020-an-error-group-runs-inside-one-call-that-settles-only-when-every-work-has-settled.md) needs a name, and a first release with a known set of members.

**The name.** Go names the concept the error group: `golang.org/x/sync/errgroup`, whose type is `Group`. This package already exports a `Group`: a gauge made of gauges, for `ChangeWatcher` (`src/group.ts`). A bare `Group` would also read as a wait group. Python 3.11 and Swift name it a task group, but the glossary of this package avoids "task": the mutex runs a task while a caller holds a key ([CONTEXT.md](../../CONTEXT.md), "Work"). .NET has no type for it: `Parallel.ForEachAsync` is a method. Trio's nursery and Kotlin's scope name a wider concept.

**Results in input order.** Three places build an array in input order by hand: retrieval's `fanOut`, deepagents' pro mode and elt's url inspection (paper of #6930, "Consumers"). The leaders that take a source give results in input order: `Promise.all`, `Readable.map` (order kept in `probes/readable-map.out`: `5,1,3,2,4`), p-map and `Effect.forEach`. .NET's `Parallel.ForEachAsync` takes a source and gives no results.

**A start that does not wait.** Go has `TryGo(f) bool`: "TryGo calls the given function in a new goroutine only if the number of active goroutines in the group is currently below the configured limit" (`errgroup.go:104-108`). No place of the search calls it today.

## Decision

The class is `ErrGroup`, and its first release has `run`, `go`, `tryGo`, `stop`, `signal` and `map`.

```ts
const scores = await ErrGroup.map(
  articles,
  { limit: 8, signal },
  (article, signal) => score(article, { signal }),
);
```

- **`ErrGroup`** takes Go's package name, `errgroup`, as one word. The word "err" is Go's own short form.
- **`ErrGroup.map(items, options, fn)`** runs `fn(item, signal)` for each item of an iterable or an async iterable, at most `limit` at once, and resolves with the results in input order. It takes the next item only when a place is free, as .NET's workers pull from one source (`Parallel.ForEachAsync.cs:415-500`). It is `run` with a loop of `go` that writes each result at its index, so it has the same rules: it settles when every work has settled, and it rejects with the first failure or the caller's `signal.reason`. The function gets the item and the signal, as .NET's body gets the item and the token.
- **`group.tryGo(work)`** starts the work only when a place is free now and the group was not aborted, and gives `true`. Else it gives `false` and starts nothing. It keeps Go's shape, so a port of Go code finds every member.

## Considered Options

- **`TaskGroup`** (Python 3.11, Swift). It lost: it needs the glossary's "_Avoid_: Task" lifted for one term.
- **Rename the gauge `Group` to `GaugeGroup` and take `Group`** (Go's type name). It lost: it breaks one export, and a bare `Group` still reads as a wait group.
- **`map` later, and a write by index in each place now.** The paper recommended it, as Go and .NET give no results. It lost: three places write the same ordered array, and Ezz chose `map` now.
- **`tryGo` later, until a place needs it.** It lost: Ezz chose to keep Go's full shape.
- **A mapper that also gets the index**, as p-map's `(element, index)`. Not taken: `map` gives the results in input order, so no place of the search needs the index.

## Consequences

- The glossary has the terms error group and limit, and stop covers `stop()` of an error group ([CONTEXT.md](../../CONTEXT.md)).
- The class is public with the next release of this package, as the package is public.
- `ErrGroup.map` takes an async iterable, so a stream can feed it. A merge of async iterables whose works yield values (elt's `interleave`, Kotlin `flatMapMerge(concurrency)`) stays a later step: it is another shape.

## Confirmation

- Go [`errgroup.go`](https://github.com/golang/sync/blob/master/errgroup/errgroup.go) `:104-108` (`TryGo`).
- .NET [`Parallel.ForEachAsync.cs`](https://github.com/dotnet/runtime/blob/main/src/libraries/System.Threading.Tasks.Parallel/src/System/Threading/Tasks/Parallel.ForEachAsync.cs) `:415-500` (workers pull from one source under a lock).
- `probes/readable-map.out` on Node 26.13.1: `Readable.map` keeps input order (`5,1,3,2,4`) with a peak of 2 in flight at a limit of 2.
- The tests of `src/err-group.test.ts` (#6930): "map resolves with the results in input order when the works end out of order", "map reads the next item of an async iterable only when a place is free" (a full group of 2 has read 2 items, not 3: `map` takes the place before it reads), "map rejects with the first failure, starts no later item, and closes the source", "on the caller's cancel, map waits for every work, then rejects with the caller's reason", and "tryGo starts the work and gives true while a place is free, gives false and starts nothing at the limit and after the abort".
