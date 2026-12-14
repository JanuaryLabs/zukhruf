# Input and output shaping are middlewares of one call, and `embedMany` splits an embedding request itself

Status: Accepted 2026-12-14 (backlog #8205).

Decision-makers: Ezz gave his go on the catalog of #8205 on 2026-12-14 (wave W2), with Q4 (the names `embeddingInstructionMiddleware`, `rerankingInstructionMiddleware`, `*RequestSplitMiddleware` and `generateFromStreamMiddleware`), on the condition that the package hand-rolls nothing that the AI SDK and its sibling packages maintain, and with `@ai-sdk/provider-utils` as a runtime dependency for `jsonInstructionMiddleware`. The zukhruf session that built W2 chose, from the sources below, the byte budget of the rerank split, the width check from the call's `dimensions`, the instruction of a JSON call with no schema, and the tests.

Hosts shape the input and the output of a model call by hand today. agent-backlog puts an instruction before each embedding input and before the rerank query (`apps/eval/src/systems/similar-reranked-backlog.ts:65`, `:109`), and cuts each passage to its graphemes before it embeds it (`packages/search/src/backlog-search.ts:457`). vector-decisions checks and normalizes Venn's vectors (`src/reader/venn-unit-vectors.ts`). deepagents folds the stream of the Codex transport into a generate result (`packages/agent/src/providers/codex/generate-via-stream.ts`). offers-evals writes the JSON schema into the system message (`packages/provider/src/schema-in-prompt.ts`).

The remove-code pass of #8205 searched `ai` 7.1.5, `@ai-sdk/provider` 4.0.40 and `@ai-sdk/provider-utils` 5.0.92 for each of these (their export maps, call options, constants and `dist`):

- `embedMany` already splits an embedding request by a UTF-8 byte budget that the model declares under `EXPERIMENTAL_EMBEDDING_MODEL_MAX_INPUT_BYTES_PER_CALL` of provider-utils (`splitByEmbeddingLimits`, `dist/index.js:9898` of `ai` 7.1.3, the version installed here), and `wrapEmbeddingModel` passes the budget of the inner model through.
- `rerank` makes one `doRerank` for each attempt and has no limit on the documents (vercel/ai #17811 asks for one).
- `injectJsonInstructionIntoMessages` of provider-utils writes the JSON instruction and the schema into the first system message. The Mistral, Alibaba, Bedrock and Baseten providers call it.
- `ai` ships `simulateStreamingMiddleware` (generate to stream) and not its inverse. The fold of stream parts into content lives inside `streamText` (`dist/index.js:5745-5832` of `ai` 7.1.3) and is not exported.
- `embed` and `embedMany` check the count of the vectors, and `rerank` checks that each index is in range (`validateRankingIndices`). Nothing checks a number, a width or a duplicate index, and nothing normalizes a vector.
- No call option or middleware puts an instruction before an embedding input or a rerank query, or cuts one.

## Decision

- Each W2 export is a middleware of one call, with no state: `transformParams` for the input, the wrap of the call for the output.
- `embeddingInstructionMiddleware({ instruction })` puts the instruction before each embedding input, and `rerankingInstructionMiddleware({ instruction })` before the rerank query. Each applies to every call, so neither is "default" as `defaultInstructionsMiddleware` of `ai` is, which adds instructions only to a call that has none. A cache after it keys the instructed text.
- `embeddingTruncationMiddleware`, `rerankingTruncationMiddleware` and `decisionTruncationMiddleware` take `{ maxGraphemes }` and cut each embedding input, each text document, or each text part of the state to its first graphemes, from `Intl.Segmenter`, so a cut never splits an emoji or a letter from its accent. An object document, the query, a file or JSON part and the questions reach the model whole. A token cut needs the model's tokenizer, so it is the host's. A host that stores vectors names its cut in the `modelId` of the wrap.
- `rerankingRequestSplitMiddleware({ maxDocumentsPerCall, maxInputBytesPerCall })` sends the documents in groups of at most that many documents and UTF-8 bytes, one call each, in parallel, without `topN`, and gives every document sorted by score, ties by index, cut to `topN`. Its type asks for at least one of the two limits, as a union, so a split with neither does not compile; a limit it leaves out has no bound. It groups as `splitByEmbeddingLimits` does with `maxEmbeddingsPerCall` and `maxInputBytesPerCall`: a document that would take a group past either limit starts the next one, so a document over the budget goes alone. Each call sends the query, so the bytes of each group start at the UTF-8 bytes of the query. An object document counts the bytes of its JSON. A call within the limits reaches the model unchanged. The warnings of the calls join, their provider metadata merges for each provider as `embedMany` merges it, and the response is the first call's. For pointwise rerankers only, as the rerank cache (ADR 0010).
- There is no `embeddingRequestSplitMiddleware`. A host sets the byte budget on the model before it wraps it, and calls `embedMany`. `embedMany` splits the values before the instruction is added inside `doEmbed`, so a call would pass the budget by the bytes of the instruction times its values. With an instruction, the host also sets `maxEmbeddingsPerCall` with the AI SDK's own `overrideMaxEmbeddingsPerCall`, and sets the budget to the limit of the provider minus the bytes of the instruction times `maxEmbeddingsPerCall`:

  ```ts
  import { EXPERIMENTAL_EMBEDDING_MODEL_MAX_INPUT_BYTES_PER_CALL } from '@ai-sdk/provider-utils';

  const model = wrapEmbeddingModel({
    model: Object.assign(provider.textEmbeddingModel(id), {
      [EXPERIMENTAL_EMBEDDING_MODEL_MAX_INPUT_BYTES_PER_CALL]:
        providerLimit - Buffer.byteLength(instruction) * maxEmbeddingsPerCall,
    }),
    middleware: [
      {
        specificationVersion: 'v4',
        overrideMaxEmbeddingsPerCall: () => maxEmbeddingsPerCall,
      },
      embeddingInstructionMiddleware({ instruction }),
    ],
  });
  ```

- `embeddingValidationMiddleware()` throws when a number of a vector is not finite, when two vectors of one call differ in width, or when a width is not the `dimensions` of the call. `rerankingValidationMiddleware()` throws when a score is not finite, or a document is ranked twice. Each checks only what the AI SDK does not.
- `embeddingNormalizationMiddleware()` divides each vector by its Euclidean norm (`Math.hypot`) in float64, so a dot product is a cosine similarity. A vector of zeros throws.
- `generateFromStreamMiddleware()` answers each generate call from `doStream`, the inverse of `simulateStreamingMiddleware`, with the rules of the step of `streamText`: a text or a reasoning part takes the provider metadata of its last part that has one, a text takes the citations of its end, a preliminary tool result and the tool input parts are left out. An `error` part rejects with its error as it is, so the retry of `generateText` still reads a retryable `APICallError`. A stream that ends without a `finish` part rejects, because the result has no usage or finish reason to give.
- `jsonInstructionMiddleware()` calls `injectJsonInstructionIntoMessages` for each call whose response format is JSON, with its schema when it has one, as the Mistral provider does. The response format stays, so a provider that has a JSON mode still uses it.
- `@ai-sdk/provider-utils` becomes a runtime dependency of the root, for `jsonInstructionMiddleware` only.

## Considered Options

- **`embeddingRequestSplitMiddleware({ maxCharacters })`, as the catalog first had it.** `embedMany` does it, by bytes, and a middleware cannot: one `doEmbed` is one request.
- **`rerankingRequestSplitMiddleware({ maxCharacters })`, as the catalog first had it.** Characters cannot measure an object document, and the AI SDK's own split counts UTF-8 bytes, which is the safe side of a request limit for text that is not ASCII. The option takes the name of the AI SDK's `maxInputBytesPerCall`.
- **`embeddingValidationMiddleware({ dimensions })`, as the catalog first had it.** An option beside the call's own `dimensions` can disagree with it. The call says the width it asks for.
- **Instruct a JSON call only when it has a schema, as offers-evals does.** The helper writes "You MUST answer with JSON." when there is no schema, and Mistral calls it so.
- **Wrap the error of an `error` part in a new `Error`, as deepagents does.** The AI SDK would no longer retry a retryable provider error.
- **A default finish reason and usage for a stream with no `finish` part, as deepagents gives `other`.** It reports a broken stream as an answer.
- **Import the fold of `streamText` or `splitByEmbeddingLimits` from `ai`.** Neither is exported, not even from `ai/internal`, and the root has no runtime dependency on `ai` (ADR 0007).

## Consequences

- vector-decisions moves to the instruction, validation and normalization exports, and keeps Venn's float16 round trip. agent-backlog, agent-plugin, deepagents and offers-evals move after the release, with an item in each backlog. The README section on an instruction before the rerank cache now uses `rerankingInstructionMiddleware` (ADR 0009 is superseded in part).
- The rerank split and the fold copy rules of the AI SDK (docs/copied-code.md). A fix of `splitByEmbeddingLimits` or of the step of `streamText` in `ai` goes into the copy. Each goes when `ai` ships its own (`rerankMany`, vercel/ai #17811) or exports the fold.

## Confirmation

- `src/instruction.test.ts`: under the real `embedMany` and `rerank`, the instruction reaches the model, and two instructions over one store keep their entries apart; with the budget and the count of the rule above, no `doEmbed` call passes the limit of the provider.
- `src/truncation.test.ts`: one table for each kind (shorter, equal, longer, an emoji of five code points, a combining accent); the query, an object document, a JSON part and the questions stay whole.
- `src/request-split.test.ts`: the groups of a table of documents and limits (a group closed by the count, by the bytes, by the count before the bytes and by the bytes before the count, and the bytes of the query in each group), and the ranking equal to that of one call of a pointwise reranker; a split with no limit does not compile; an object document by its JSON bytes; the warnings and provider metadata of every call; an index outside its call refused.
- `src/validation.test.ts`, `src/normalization.test.ts`: each refusal, and a valid answer as the model gave it; a unit vector of a vector whose squares overflow float64.
- `src/generate-from-stream.test.ts`: for a table of `doGenerate` answers, the stream that `simulateStreamingMiddleware` makes of each, folded, gives `generateText` what the answer itself gives; the error of an error part as it is; a stream with no finish part, or a delta of a part that did not start, refused; a later part's provider metadata, and the request and the response headers of the stream, kept.
- `src/json-instruction.test.ts`: the prompt that the model gets is the helper's for the prompt that `generateText` makes, and the response format stays.
- Mutations: 41 mutants of the W2 sources, one for each claim of these tests, run with `mutate.mjs` of the write-test skill on 2026-12-14: 41 CAUGHT.
- Sources: `ai` 7.1.3 `dist/index.js:9898` (`splitByEmbeddingLimits`), `:5745-5832` (the step of `streamText`), `:14356` (`simulateStreamingMiddleware`); `@ai-sdk/provider-utils` 5.0.92 `dist/index.js:1897` (`injectJsonInstructionIntoMessages`); vercel/ai `packages/mistral/src/mistral-chat-language-model.ts:150-158`.
