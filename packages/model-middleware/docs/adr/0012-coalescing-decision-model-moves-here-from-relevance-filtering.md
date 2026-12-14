# `CoalescingDecisionModel` moves here from relevance-filtering

Status: Accepted 2026-12-13 (backlog #8012). Superseded on 2026-12-14 by [ADR 0013](./0013-the-package-wraps-the-models-that-the-ai-sdk-cannot-wrap-and-gives-each-model-type-its-default-settings.md) (backlog #8205): Ezz gave his go to make the class `decisionCoalescingMiddleware`, which a host applies with `wrapDecisionModel`. The behavior below stays; the class is gone, with no alias. The text below keeps the names of its day.

Decision-makers: Ezz gave his go on the API paper of #8012 on 2026-12-13, with its section "Decided here without a question": the decorator stays a class, not a `wrapDecisionModel` middleware. The zukhruf session that built #8012 moved the code and rewrote its tests.

`CoalescingDecisionModel` does request coalescing, as Facebook's DataLoader does, over an AI SDK decision model ([relevance-filtering ADR 0008](../../../information-filtering/relevance-filtering/docs/adr/0008-a-decision-scorer-keeps-eight-calls-in-flight-and-a-coalescing-model-asks-one-article-once.md)). It knows nothing of articles or interests. It was typed on `Extract<Experimental_DecisionModel, { doDecide: unknown }>` of `ai`, which is `Experimental_DecisionModelV4` of `@ai-sdk/provider`.

## Decision

- The class moves to this package with its behavior unchanged: one window for each macrotask (`setImmediate`); calls with an equal text state and equal other options merge; the question ids get the index of their caller; an abort rejects only its caller, and the merged call aborts when its last caller aborts; only the first caller gets the usage; an error of the inner model rejects every caller of that call, and a refusal fails only the caller of its question.
- It is typed on `Experimental_DecisionModelV4` of `@ai-sdk/provider`, so the package keeps no runtime dependency on `ai`.
- Its tests call `experimental_decide` with `Promise.all` in place of `DecisionScorer`, so the package does not depend on relevance-filtering.
- It stays a class. The AI SDK has no decision-model middleware, and one decorator does not justify a second wrap function of our own.

## Considered Options

- **A `wrapDecisionModel` and a decision-model middleware, as `wrapRerankingModel` (ADR 0009).** One decorator uses it, and the cache of decision answers that would be the second is a later item.
- **Keep it in relevance-filtering.** context-compiler imports a ranking package for a decorator.

## Consequences

- relevance-filtering no longer exports `CoalescingDecisionModel`. Its README and recipe import it from here, and its ADR 0008 has a status paragraph.

## Confirmation

- `src/coalescing-decision-model.test.ts`: the tests of relevance-filtering, with `DecisionScorer` replaced by `experimental_decide` calls that start together. Two interests over one stream ask the inner model once for each article, with both questions, and each gets the answers it gets without the decorator; a lone call reaches the inner model unchanged, with its own signal; the abort, usage, error and refusal cases are unchanged.
