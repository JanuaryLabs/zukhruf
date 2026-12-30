# A retriever declares the error classes that mean its source did not answer

Status: Accepted 2026-12-30 (backlog #12062).

Decision-makers: Ezz. In dialogs of 2026-12-30 he answered "shift left" to how a host adds its own kinds of "the source did not answer", and "Yes, build both parts" to this design.

A `FusionRetriever` goes on without a retriever whose source did not answer, and takes any other error for a bug ([ADR 0014](./0014-a-retrieve-call-answers-with-the-retrievers-that-answered-and-names-those-that-were-unavailable.md)). It knew the first kind by one class: a host wrapped the error of its source in `HostRetrieverUnavailableError(reason, { cause })`. Nothing reminds a host of that wrap. A retriever without it compiles, passes its tests and works, until its source is down: then its error counts as a bug and rejects the whole search, on the one day the partial result was for. The wrap also hid the host's class and its fields, such as how long to wait, behind a sentence and a `cause`.

## Decision

The port `Retriever` has a required property `unavailable`: the error classes that mean "this source did not answer, go on without it". An empty list says that no error means it.

```ts
class PubMed implements Retriever {
  readonly unavailable = [SourceError]; // the host's own class, or an abstract family of them
  // retrieve throws a ThrottledError, a SourceError with `retryAfter`
}
```

- **A class in the list has a name of its own.** `UnavailableErrorClass` takes a class whose instances have a `name` of the form `` `${string}Error` `` or `` `${string}Exception` ``. `Error`, `TypeError` and `DOMException` type theirs as `string`, so they do not compile: a bug would pass for a source that is down. The second form is for the errors of the AWS SDK, such as `ThrottlingException`: a host lists them as they are, with no wrap that hides their class and fields.
- **A composite refuses a part without a list when it is made**, with a `TypeError` that names the part. The compiler does not see a host in JavaScript or behind a cast. Without the check, the error of its source gave way to a `TypeError` of the fusion, only on the day the source was down.
- **The ports `Postprocessor` and `PassageStore` have the same required property.** A host writes them too, and each can call a remote thing: a screen over HTTP, a store behind a service. Without the list, the error of such a part rejects the whole fusion, and nothing tells its author.
- **A fusion reads the list of the retriever that threw.** An error that only a sibling declares is a bug of the one that threw it. `isUnavailableError(error, source)` is that check, for a caller that runs a retriever, a postprocessor or a store itself too, and it narrows the caught error.
- **`failures` holds the error itself**, typed `UnavailableError`, with no wrapper, so a reader gets the fields with `instanceof`. The paths of a nested fusion stay.
- **A composite declares what its retriever declares, and `ModelUnavailableError` when it calls a model**: `RerankRetriever`, `EmbeddingRerankRetriever`, `HydeRetriever` and `MultiQueryRetriever`. `UngroupRetriever` declares only what its retriever declares.
- **A `PostprocessingRetriever` declares the lists of its retriever and of each of its postprocessors.** `MaximalMarginalRelevance` lists `ModelUnavailableError`, `ContextWindow` lists what its store lists, and `Collapse` and `LongContextReorder` list nothing.
- **A `FusionRetriever` declares `NoRetrieverAnsweredError` only.** It takes each declared error of its retrievers itself, so none of them comes out of it. One that does is of a retriever that did not declare it. If the fusion passed the lists on, the fusion above would take that bug for a missing source.
- **Every retriever and passage store of an engine declares the errors of `@zukhruf/sql` that mean that the database did not answer** (#12098), one list for each engine, and an embedding retriever `ModelUnavailableError` too. SQL Server: `SqlServerDatabaseNotReachableError` and `SqlServerConnectionClosedError` (`src/sqlserver/sqlserver-unavailable.ts`). Postgres: `PostgresConnectionClosedError` (`src/postgres/postgres-unavailable.ts`). SQLite runs in the process and has no such class, so its list is empty. `@zukhruf/sql` has no class for a Postgres that a connect does not reach: the driver's own error, such as `ECONNREFUSED`, comes out and rejects the fusion. An error that the server sent is an answer: a transient error, a refused login, a missing table and a lock are not in a list.
- **`HostRetrieverUnavailableError` is gone**, and `RetrieverUnavailableError` stays the closed family of the package's own kinds.

## Considered Options

- **A wrapper: `HostRetrieverUnavailableError` with the host's error as its `cause`.** Temporal's `ApplicationFailure` and Rust's `io::Error` work so. It lost: a forgotten wrap compiles and shows only when a source is down, and a reader unwraps each failure.
- **An open subclass: a host extends `RetrieverUnavailableError`.** tRPC, the AI SDK and BullMQ allow it. It lost: the family's `name` becomes `string`, so a `switch` over the package's own kinds is no longer exhaustive, and a forgotten `extends` shows as late as a forgotten wrap.
- **An augmentable interface of names, which a host extends with `declare module`.** No tool that we read lets a host do so for error names. It lost: the names are global to a program, so the augmentation of one host broke an exhaustive `switch` of the package itself (probed), and a forgotten subclass still shows late.
- **An optional `unavailable`.** It lost: a host that forgets it gets no word from the compiler, which is the fault to remove.

Effect is the nearest precedent: each operation states its errors in its type. A type is gone when the program runs, and a fusion needs the classes then, so this list is a value.

## Consequences

- Each retriever, postprocessor and passage store of a host adds one line, `unavailable`, and a host throws its own errors with no wrap. There is no compatibility for the old way.
- A host that adapts an SDK whose errors have `name: string` gives them a class with a name of its own in its adapter.
- A retriever that calls another retriever lists the classes of that one too: `unavailable: inner.unavailable`.
- A postprocessor that does not answer leaves its whole retriever out, as a failed rerank does (ADR 0036): the passages do not come back without the screen that a host put over them.
- The other ports have no list. The match, the vector search and the grouping of an engine work on the SQL of that engine, whose errors come from its queryable, a port of `@zukhruf/sql`, and the retriever declares them. A fusion, a normalizer and a combination call nothing.
- The compiler sees a missing list, not a class that is missing from a list.
- A fusion whose every retriever reads the database that is down throws `NoRetrieverAnsweredError`, with each error in `failures`, where it threw the error of the database itself. A caller that caught that error reads it from `failures`.
- A composite has one list for all its parts. An error that one part throws and only another part of the same composite declares counts as declared: a host retriever that forgot `ModelUnavailableError` rejects a fusion when it stands alone, and is left out under a `RerankRetriever`. To tell the parts apart, each error would need a mark of the part that threw it, which costs more than it gives.
- A host whose queryable throws a class of its own for a database that is down wraps the engine retriever and declares the class there, where it threw an error of the package's family before:

  ```ts
  const keywords: Retriever<QueryType, StoredPassage> = {
    unavailable: [...engine.unavailable, DatabaseDownError],
    retrieve: (query, options) => engine.retrieve(query, options),
  };
  ```

## Confirmation

- `src/fusion-retriever.test.ts`: a host's own error with a field is left out and read from `failures`; an error that only a sibling declares rejects, through a nested fusion too; each composite passes the list of its retriever on; a host postprocessor whose service is down is left out when it declares the error and rejects when it does not; a `ContextWindow` over a host store that is down is left out; each composite refuses a part without a list at construction, by its name; `isUnavailableError` for a direct caller.
- `src/sqlserver/sqlserver-keyword-retriever.test.ts` and `src/postgres/pgvector-keyword-retriever.test.ts`: a fusion of an engine whose server is not there, or closes the connection, and a live source answers with the live source and names the engine in `failures`; on SQL Server, a fusion with no other source throws `NoRetrieverAnsweredError`.
- `src/model-unavailable-error.test.ts`: a host postprocessor that calls a model and does not declare `ModelUnavailableError` rejects.
- `type-tests/published-types.ts`, against `dist`: a missing property on each of the three ports, `Error`, `TypeError`, `DOMException` and a class with a mutable `name` do not compile, and a class named `ThrottlingException` does.
