# A failed model call makes the retriever that made it unavailable

Superseded in part on 2026-12-30 (#12062) for how a fusion knows the class: each retriever that calls a model lists `ModelUnavailableError` in its `unavailable`, and the base class alone no longer leaves a retriever out ([ADR 0037](./0037-a-retriever-declares-the-error-classes-that-mean-its-source-did-not-answer.md)).

Status: Accepted 2026-12-26 (backlog #6629).

Decision-makers: Ezz, on the public class: "ModelUnavailableError (Recommended)", over the plain `RetrieverUnavailableError`, in a dialog of 2026-12-26; the semantic-layer session of 2026-12-26, from the evidence below, on the kinds of failure that count and on a failed rerank.

A `FusionRetriever` leaves out a retriever that throws `RetrieverUnavailableError` and names it in `failures`, and it takes any other error for a bug, which rejects the call ([ADR 0014](./0014-a-retrieve-call-answers-with-the-retrievers-that-answered-and-names-those-that-were-unavailable.md)). ADR 0014 also says that a host maps its own errors in its adapter. That works for a source of the host. It does not work for a model: the package makes the call itself, so the host has no adapter to map in, and the AI SDK's `APICallError` or `RetryError` came out raw. One 401 of the embedding service then lost the whole hybrid search, its search by words included. Three hosts worked around it by hand: semantic-layer wrapped the retriever, and agent-backlog and agent-plugin caught the two classes around the fusion and searched a second time by words. Meddit lost the answers of two other sources to a 400 of one embedding call, which reranked a third.

## Decision

Each class of the package that calls a model turns a failed call into a `ModelUnavailableError`: the embedding retrievers of the three engines, `EmbeddingRerankRetriever`, `RerankRetriever`, `HydeRetriever`, `MultiQueryRetriever` and `MaximalMarginalRelevance`. It extends `RetrieverUnavailableError`, so a fusion goes on without that retriever and names it. Its message says why the call failed, and its `cause` is the `ModelCallError` of `@zukhruf/model-middleware/calls`, whose `failure` gives the kind.

- **`modelCallError` decides what a failed model call is, and all four of its kinds count**: `refused` (any status, so a 400 for a batch over the limit too), `no-answer`, `not-configured` and `no-such-model`.
- **Every other error passes as it is**: a bug, the caller's abort, a wrapped model's own error, and an answer that the AI SDK cannot use, such as a JSON that does not fit the schema of `MultiQueryRetriever`. A fusion still rejects with it.
- **The caller's abort wins over a failed call.** The AI SDK gives an `APICallError` when the caller aborts while the body of an answer still arrives, so the call rejects with the reason of the signal, also from an embedding retriever or a `MaximalMarginalRelevance` that a host calls itself ([ADR 0017](./0017-every-async-port-takes-an-optional-abort-signal-and-a-composite-rejects-at-once-when-it-aborts.md), [ADR 0029](./0029-a-fan-out-rejects-only-when-every-search-has-settled.md)).
- **A failed rerank makes the reranked retriever unavailable.** It does not give the passages in the order they had.
- **The class is a leaf with the operational mark** of `@zukhruf/errors`, so `report` gives its message and no stack: a person can fix a key, a quota, a model name or a network.

## Considered Options

- **The plain `RetrieverUnavailableError` with the `ModelCallError` as its cause.** It lost: `report` prints an unmarked error and then its cause, so the reason came out twice, and the class cannot take the mark, because it has subclasses (`@zukhruf/errors` ADR 0005). Without the reason in the message, a host that reads `.message` of a failure, as capricious and semantic-layer do, shows no reason.
- **Only `refused` and `no-answer`.** The reason for it: a missing key and an unknown model never heal, so each search loses that part until a person acts. It lost: no engine with a mode that goes on sorts the failures by kind, Elasticsearch's own example of a rerank failure that a search survives is an inference endpoint that does not exist, and the failure is named in the answer. No engine has a rule of its own for a missing key, so that kind follows from the others.
- **A failed rerank gives the list unranked**, as Elasticsearch's `allow_rerank_failures`, Azure AI Search's `semanticErrorHandling: partial` and OpenSearch's `ignore_failure` do. It lost as the default: in all three the search fails by default, and the caller asks for the other mode. An unranked list also has no score of the model, which `RerankRetriever` promises (ADR 0021), and cannot pass its `scoreThreshold` (ADR 0019). An option for it stays possible, if the answer names the failure.
- **Each host maps the error, as before.** It lost at the third copy.
- **A middleware on the model that throws the class.** It lost: inside the call it stops the retries of the AI SDK, which send only its own errors again (ADR 0030 of `@zukhruf/model-middleware`).

## Consequences

- A fused search that rejected now answers. A host that caught `APICallError` or `RetryError` around it must read `failures`, or it loses its warning without a sign.
- A retriever that is used alone still rejects, with `ModelUnavailableError` in place of the AI SDK's error. The AI SDK's error is not in the chain, because `ModelCallError` keeps no cause: it holds the request and its headers.
- `MultiQueryRetriever` and `HydeRetriever` do not go on with the plain query when the model that writes fails. Put a retriever without a model beside them in a fusion for that.
- The package depends on `@zukhruf/model-middleware` and `@zukhruf/errors`, both of the base layer ([ADR 0011](./0011-the-package-is-in-the-base-layer.md)).

## Confirmation

- **Reproduced before the change** (2026-12-26, on e302cbcdb): `EmbeddingRerankRetriever`, `RerankRetriever`, `HydeRetriever`, `MultiQueryRetriever` and `MaximalMarginalRelevance` in a `PostprocessingRetriever`, each beside a search by words in a `FusionRetriever`, with a model that answers 503 and 401: 10 of 10 calls rejected with `AI_APICallError`. After it, 10 of 10 answer and name the model's failure.
- **`src/model-unavailable-error.test.ts`**: 17 of its 18 tests failed before the change, and the one for a bug passed, as it must. Three of them came from the review of the change, which found that a direct call lost the reason of an aborted caller. The tests cover each class, both calls of `EmbeddingRerankRetriever`, `retrieve` with one text and with several, `retrieveMany`, the four kinds and `report`.
- **18 of 18 mutants are caught**: each of the nine model calls without its wrap, each of the four kinds left out, no cause, no mark, a bug that counts as unavailable, and a direct call that loses the reason of an aborted caller, for the engine and for `MaximalMarginalRelevance`.
- **The message of `report`**, measured: the plain class with the same message gives "The model call failed with HTTP 401: User not found.: The model call failed with HTTP 401: User not found."; `ModelUnavailableError` gives it once.
- **The engines**, read on 2026-12-26. Elasticsearch 9.6.0 skips a remote cluster for every error but a cancelled task (`TransportSearchAction.java:2460-2481`), and its test skips one that answers 403 (`AbstractRemoteClusterSecurityWithMultipleRemotesRestIT.java:153-188`). Its `allow_rerank_failures` is false by default, counts every exception (`RankFeaturePhase.java:207-229`), and its docs show "Inference endpoint not found" as a failure that a search survives. Azure AI Search's `semanticErrorHandling` is `fail` by default (REST 2026-10-01), and OpenSearch 3.10.0's `ignore_failure` is false by default (`Pipeline.java:228-245`).
- **What no engine confirms**: Elasticsearch's `rrf` (`CompoundRetrieverBuilder.java:172-216`) and Weaviate's hybrid search (`searcher.go`) fail the whole search when the embedding of the query fails. That a fusion goes on without that retriever rests on ADR 0014, a ruling of Ezz of 2026-11-24.
