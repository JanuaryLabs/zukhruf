# @zukhruf/model-middleware

A model call is the slow and paid part of an AI program, and a run whose inputs did not change pays for each call again. This package wraps an AI SDK model so that each call through it asks the model only for the input that it did not answer before. A hit gives back exactly what the model gave the first time. One store keeps the answers of every model: an embedding, a reranking, a language, a decision, an image, a speech and a transcription model. The package also batches the calls that arrive together at a decision, an embedding or a reranking model into one model call, lets an equal call to a language, an image, a speech or a transcription model share the call in progress, wraps the model types that the AI SDK cannot wrap, gives each model type its default settings, and shapes the input and the output of a call: an instruction, a cut, a split, a check, unit vectors, a generate answer from a stream and the JSON schema in the prompt. It bounds the time of each attempt of a call, so that the retries of the AI SDK try a model that hangs again. It limits the calls to a model with a concurrency limit or a rate limit that several models of one server can share. It caps the calls and the tokens of a run with one usage budget that every model of the run shares. It falls back to the next model when an attempt fails before it answers, and skips a model that keeps failing for a time. It gives a language call that ends with no content and the finish reason `error` or `other` as a retryable error, so the AI SDK sends it again, and gives the host's own error in place of an error of a language call. It traces each call of an image model, which the AI SDK does not trace, through the host's telemetry integrations or as an OpenTelemetry span. It gives a model of each kind that the host cannot build, such as one whose key is missing, whose every call fails with the host's error. Its call layer gives one result for each text of an embedding or a rerank call, so a text that the model refuses fails alone. It gives one error for a model call that failed in a way that a person can fix. It also puts a host's system messages first in every language call, and makes a host's settings win over the caller's for each model kind.

The words in these documents have one meaning each. See the glossary in [CONTEXT.md](./CONTEXT.md).

## Use it

```sh
npm install @zukhruf/model-middleware @zukhruf/database @zukhruf/sqlite-open ai
```

```ts
import { embedMany, wrapEmbeddingModel } from 'ai';

import { SqliteDatabase } from '@zukhruf/database/sqlite';
import {
  ModelCacheStore,
  embeddingCacheMiddleware,
} from '@zukhruf/model-middleware';
import { open } from '@zukhruf/sqlite-open';

const database = new SqliteDatabase(open('cache.db'));
const store = new ModelCacheStore(database, { table: 'model_cache' });
const model = wrapEmbeddingModel({
  model: openai.embedding('text-embedding-3-small'),
  middleware: embeddingCacheMiddleware({ store }),
});

const { embeddings } = await embedMany({ model, values: texts });
// Only the texts that the store does not hold reach OpenAI.
```

A model with other prompts for documents and for queries is two wrapped models with two model ids; their keys never meet ([ADR 0003](./docs/adr/0003-the-key-is-the-sha256-of-the-provider-the-model-id-the-provider-options-and-the-text.md)).

## Cache the scores of a reranking model

The AI SDK has no middleware for a reranking model, so this package gives one, with the members of the embedding middleware, and `wrapRerankingModel` to apply it ([ADR 0009](./docs/adr/0009-a-reranking-model-is-wrapped-with-wrap-reranking-model-whose-middleware-has-the-members-of-the-embedding-middleware.md)).

```ts
import { rerank } from 'ai';

import {
  rerankingCacheMiddleware,
  wrapRerankingModel,
} from '@zukhruf/model-middleware';

const reranker = wrapRerankingModel({
  model: openrouter.reranking('mongodb/rerank-3-lite'),
  middleware: rerankingCacheMiddleware({ store }),
});

const { ranking } = await rerank({
  model: reranker,
  query,
  documents,
  topN: 10,
});
// Only the documents that the store holds no score for reach the model.
```

The cache keeps one score for each (query, document). Wrap a pointwise reranker only, such as a cross-encoder, which scores each pair alone. A listwise reranker scores a document against the others, so its score of a document in one list is not its score in another ([ADR 0010](./docs/adr/0010-the-rerank-cache-keeps-one-score-for-each-query-and-document-and-serves-pointwise-rerankers-only.md)).

A middleware before the cache sees the call first. A host that puts an instruction before the query puts `rerankingInstructionMiddleware` before the cache, so the key holds the instructed query ([ADR 0014](./docs/adr/0014-input-and-output-shaping-are-middlewares-of-one-call-and-embed-many-splits-an-embedding-request-itself.md)):

```ts
const instructed = wrapRerankingModel({
  model: openrouter.reranking('mongodb/rerank-3-lite'),
  middleware: [
    rerankingInstructionMiddleware({ instruction: INSTRUCTION }),
    rerankingCacheMiddleware({ store }),
  ],
});
```

## Cache the answers of a language model

```ts
import { generateText, wrapLanguageModel } from 'ai';

import { cacheMiddleware } from '@zukhruf/model-middleware';

const model = wrapLanguageModel({
  model: openai('gpt-5-mini'),
  middleware: cacheMiddleware({
    store,
    onHit: (hit) => console.log('from the cache:', hit.type),
  }),
});

const { text } = await generateText({ model, prompt });
```

The middleware keeps each generate answer and each finished stream. A stream that the store answers replays the parts of the first stream. `onHit` gets each answer that the store gave, once for each call. The key holds every call param but the abort signal and the headers, so an upgrade of `ai`, which changes its `user-agent` header, keeps the entries ([ADR 0011](./docs/adr/0011-the-language-model-cache-keys-the-params-without-the-signal-and-the-headers-and-keeps-only-a-finished-stream.md)).

## Cache the answers of a decision, image, speech or transcription model

```ts
import { transcribe } from 'ai';

import {
  transcriptionCacheMiddleware,
  wrapTranscriptionModel,
} from '@zukhruf/model-middleware';

const model = wrapTranscriptionModel({
  model: openai.transcription('whisper-1'),
  middleware: transcriptionCacheMiddleware({ store }),
});

const { text } = await transcribe({ model, audio });
```

| Middleware                     | For                      | Not kept                                                           |
| ------------------------------ | ------------------------ | ------------------------------------------------------------------ |
| `decisionCacheMiddleware`      | `wrapDecisionModel`      | a result with a refusal, which `experimental_decide` throws on     |
| `imageCacheMiddleware`         | `wrapImageModel` of `ai` | a result with no image, which `generateImage` retries or throws on |
| `speechCacheMiddleware`        | `wrapSpeechModel`        | a result with no audio, which `generateSpeech` throws on           |
| `transcriptionCacheMiddleware` | `wrapTranscriptionModel` | nothing but a failed call                                          |

Each keeps one result for each call, under the key of its params without the abort signal and the headers, in the one store of the other caches. A hit calls no model. A byte input (the audio, an input image or mask, a file of the state) is keyed by the sha256 of its bytes, and base64 text by the sha256 of the bytes it encodes, so the key text does not hold the file. A decision is kept for the whole call, all its questions together: no probe has shown that the answer to one question does not depend on the others ([ADR 0021](./docs/adr/0021-every-model-kind-has-an-exact-cache-and-a-byte-input-is-keyed-by-its-sha256.md)).

## Batch the calls of a model

A batching middleware sends the calls that reach it before the next macrotask, with equal options, to the wrapped model as one call, and gives each caller only its own part of the answer. Many callers that start together with `Promise.all`, one input each, then cost one request. This is request batching, the pattern of Facebook's DataLoader, on npm `dataloader` ([ADR 0016](./docs/adr/0016-a-batching-middleware-keeps-its-window-in-dataloader-and-lets-each-caller-leave-on-its-own-signal.md), [ADR 0022](./docs/adr/0022-the-embedding-and-reranking-models-batch-the-calls-of-one-window-into-one-model-call.md)).

| Middleware                    | Wrap                       | One model call holds                                                                                                    | Each caller gets                                                          |
| ----------------------------- | -------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `decisionBatchingMiddleware`  | `wrapDecisionModel`        | the questions of the calls about one text state                                                                         | its own answers                                                           |
| `embeddingBatchingMiddleware` | `wrapEmbeddingModel` of ai | the values of the calls, at most `maxEmbeddingsPerCall` of them and the byte budget of the model; more go in more calls | the vectors of its own values                                             |
| `rerankingBatchingMiddleware` | `wrapRerankingModel`       | the documents of the calls about one query, of one type, without `topN`                                                 | the ranking of its own documents, with its own indexes, cut to its `topN` |

The rules of all three:

- A call that is alone in its window, or whose options differ from those of every other call, goes to the wrapped model unchanged, with its own signal. Options are equal when their canonical JSON is equal, so the key order of an object does not matter.
- A caller that aborts rejects at once with its reason and leaves the batch. The merged call aborts only when all its callers have aborted.
- A failure of the merged call rejects each of its callers with that failure.
- Only the first caller of a merged call gets its usage, so a sum over the callers is the usage of the model. The other callers of an embedding call report 0 tokens, as a cache hit does. Each caller gets the warnings and the provider metadata of the merged call.
- Calls to two models never merge, even when one middleware wraps both.
- A cache goes before the batching: `middleware: [embeddingCacheMiddleware({ store }), embeddingBatchingMiddleware()]`. A hit then never waits for the window, and only the misses of the callers merge.

### Batch the calls of a decision model

```ts
import {
  decisionBatchingMiddleware,
  wrapDecisionModel,
} from '@zukhruf/model-middleware';

const model = wrapDecisionModel({
  model: typesafe.decisionModel('LiquidAI/d1-2B-GGUF:Q8_0'),
  middleware: decisionBatchingMiddleware(),
});
```

The calls that reach the middleware before the next macrotask, about the same text and with equal options, go to the wrapped model as one call with all their questions. Each caller gets only its own answers. A call that is alone, has a state with a part that is not text, or has other options goes to the wrapped model without a change. A caller that aborts rejects at once; the merged call aborts only when all its callers abort. An error of the wrapped model rejects each caller of that call, and a refused question fails only its caller. Only the first caller of a merged call gets the usage, so a sum over the callers is the real usage. Calls to two models never merge, even when one middleware wraps both, and the calls about one text settle on their own time, never waiting for the call about another text. The batching came here from `@zukhruf/relevance-filtering`, whose `DecisionScorer` it serves ([ADR 0012](./docs/adr/0012-coalescing-decision-model-moves-here-from-relevance-filtering.md)), became a middleware on 2026-12-14 ([ADR 0013](./docs/adr/0013-the-package-wraps-the-models-that-the-ai-sdk-cannot-wrap-and-gives-each-model-type-its-default-settings.md)), and keeps its window in npm `dataloader` since 2026-12-14, under its new name `decisionBatchingMiddleware` ([ADR 0016](./docs/adr/0016-a-batching-middleware-keeps-its-window-in-dataloader-and-lets-each-caller-leave-on-its-own-signal.md)).

### Batch the calls of an embedding model

```ts
import { embed, wrapEmbeddingModel } from 'ai';

import { embeddingBatchingMiddleware } from '@zukhruf/model-middleware';

const model = wrapEmbeddingModel({
  model: openai.embedding('text-embedding-3-small'),
  middleware: embeddingBatchingMiddleware(),
});

const vectors = await Promise.all(
  questions.map(async (value) => (await embed({ model, value })).embedding),
);
// One request to OpenAI, with every question.
```

The values of the callers go in the order of the callers. A merged call holds at most the `maxEmbeddingsPerCall` of the wrapped model and at most the UTF-8 bytes that the model declares under `EXPERIMENTAL_EMBEDDING_MODEL_MAX_INPUT_BYTES_PER_CALL`, as `embedMany` splits its values. More values go in more calls, in parallel, and one caller's values can span two of them. Their warnings join, and their provider metadata merges for each provider, as `embedMany` merges it.

### Batch the calls of a reranking model

```ts
import { rerank } from 'ai';

import {
  rerankingBatchingMiddleware,
  wrapRerankingModel,
} from '@zukhruf/model-middleware';

const reranker = wrapRerankingModel({
  model: openrouter.reranking('mongodb/rerank-3-lite'),
  middleware: rerankingBatchingMiddleware(),
});

const rankings = await Promise.all(
  pages.map((documents) =>
    rerank({ model: reranker, query, documents, topN: 3 }),
  ),
);
// One request with the documents of every page; each page gets its own top 3.
```

The merged call has no `topN`, so the model scores every document, and each caller cuts its own ranking to its own `topN`. A caller's ranking keeps the order of the merged ranking, which a reranking model sorts by descending score. Wrap a pointwise reranker only, such as a cross-encoder, which scores each document against the query alone. A listwise reranker scores a document against the others of its call, so its scores would change with the documents of the other callers ([ADR 0010](./docs/adr/0010-the-rerank-cache-keeps-one-score-for-each-query-and-document-and-serves-pointwise-rerankers-only.md)).

## Share an equal call in progress

A coalescing middleware lets an equal call that comes while a call of the same model runs share that call: the model answers once, and every caller gets the answer. Two requests that render one summary at the same time, or the parallel tools of an agent that ask the same question, then cost one call. This is request coalescing, as `singleflight.Group` of Go's x/sync does it, on the `MemoryStore` of `@zukhruf/single-flight`, in one process ([ADR 0025](./docs/adr/0025-equal-calls-to-a-model-share-one-call-through-single-flights-memory-store.md)).

| Middleware                          | Wrap                      | A joiner's usage                                                 |
| ----------------------------------- | ------------------------- | ---------------------------------------------------------------- |
| `coalescingMiddleware`              | `wrapLanguageModel` of ai | zero tokens, in its result or in the `finish` part of its stream |
| `imageCoalescingMiddleware`         | `wrapImageModel` of ai    | zero tokens, when the result has a usage                         |
| `speechCoalescingMiddleware`        | `wrapSpeechModel`         | none                                                             |
| `transcriptionCoalescingMiddleware` | `wrapTranscriptionModel`  | none                                                             |

```ts
import { generateText, wrapLanguageModel } from 'ai';

import {
  cacheMiddleware,
  coalescingMiddleware,
} from '@zukhruf/model-middleware';

const model = wrapLanguageModel({
  model: openai('gpt-5-mini'),
  middleware: [cacheMiddleware({ store }), coalescingMiddleware()],
});

const [first, second] = await Promise.all([
  generateText({ model, prompt }),
  generateText({ model, prompt }),
]);
// One request to OpenAI; both callers get its text.
```

```ts
import { transcribe } from 'ai';

import {
  transcriptionCoalescingMiddleware,
  wrapTranscriptionModel,
} from '@zukhruf/model-middleware';

const model = wrapTranscriptionModel({
  model: openai.transcription('whisper-1'),
  middleware: transcriptionCoalescingMiddleware(),
});
```

The rules of all four:

- Two calls share a call when their key is equal: the key of the caches, the call params without the abort signal and the headers, with a byte input by the sha256 of its bytes. The shared call goes to the model with the first caller's params and headers, and with no signal.
- A call that comes after the model gave its result, or its stream, makes a new call.
- A caller that aborts rejects at once with its reason and leaves alone. The call runs on for the others, and to its end when every caller has left.
- A failed call rejects each caller with the first caller's own error object, so a retry or a fallback around the coalescing reads it as it is.
- Only the first caller reports the usage, so a sum over the callers is the usage of the model. A joiner gets the first caller's result with its own usage; its other fields are the first caller's own objects, which a caller must not change.
- Each caller of a stream reads the whole stream from its first part, also when it starts to read after another caller read parts. The model's stream is teed for each caller, so a slow reader does not hold the others back; the model's stream stops when every caller has cancelled its own. A caller's signal ends only its own stream.
- Calls to two models never share a call, even when one middleware wraps both.
- A cache goes before the coalescing, so a hit calls nothing and only the misses share a call. A budget goes after it, next to the model, so it counts the one call that reaches the provider.

## Wrap a decision, extraction, speech or transcription model

The AI SDK wraps a language, an embedding and an image model. For the other model types, this package gives the wrap and the middleware type, with the members of the AI SDK's: `specificationVersion`, `overrideProvider`, `overrideModelId`, `transformParams` and the wrap of the call ([ADR 0013](./docs/adr/0013-the-package-wraps-the-models-that-the-ai-sdk-cannot-wrap-and-gives-each-model-type-its-default-settings.md)).

| Model type    | Wrap                     | Middleware type                | Wrap of the call |
| ------------- | ------------------------ | ------------------------------ | ---------------- |
| reranking     | `wrapRerankingModel`     | `RerankingModelMiddleware`     | `wrapRerank`     |
| decision      | `wrapDecisionModel`      | `DecisionModelMiddleware`      | `wrapDecide`     |
| extraction    | `wrapExtractionModel`    | `ExtractionModelMiddleware`    | `wrapExtract`    |
| speech        | `wrapSpeechModel`        | `SpeechModelMiddleware`        | `wrapGenerate`   |
| transcription | `wrapTranscriptionModel` | `TranscriptionModelMiddleware` | `wrapGenerate`   |

```ts
import { generateSpeech } from 'ai';

import { wrapSpeechModel } from '@zukhruf/model-middleware';

const model = wrapSpeechModel({
  model: openai.speech('gpt-4o-mini-tts'),
  middleware: {
    specificationVersion: 'v4',
    transformParams: async ({ params }) => ({ ...params, speed: 1.2 }),
  },
});

const { audio } = await generateSpeech({ model, text });
```

Each wrap works as `wrapEmbeddingModel` of the AI SDK: the first middleware transforms the params first, the last one sits next to the model, and `modelId` and `providerId` win over the overrides of the middleware. A wrapped decision or extraction model supports the question or field types of its model.

A transcription middleware sees `doGenerate` only. When a middleware transforms the params or wraps the call, its wrapped model has no `doGenerateFromUrl`, so `transcribe` downloads the audio of a URL and calls `doGenerate`, and no `doStream`, so `streamTranscription` refuses the model. A middleware that only names the model keeps both.

Each of these wraps goes when the AI SDK ships its own.

## Give a model its default settings

The AI SDK gives default settings to a language model (`defaultSettingsMiddleware`) and an embedding model (`defaultEmbeddingSettingsMiddleware`). This package gives them to the other model types, with the same merge ([ADR 0013](./docs/adr/0013-the-package-wraps-the-models-that-the-ai-sdk-cannot-wrap-and-gives-each-model-type-its-default-settings.md)):

| Middleware                               | For                      | Settings                                                                                   |
| ---------------------------------------- | ------------------------ | ------------------------------------------------------------------------------------------ |
| `defaultRerankingSettingsMiddleware`     | `wrapRerankingModel`     | `topN`, `headers`, `providerOptions`                                                       |
| `defaultDecisionSettingsMiddleware`      | `wrapDecisionModel`      | `maxOutputTokens`, `reasoning`, `headers`, `providerOptions`                               |
| `defaultExtractionSettingsMiddleware`    | `wrapExtractionModel`    | `referenceDate`, `maxOutputTokens`, `reasoning`, `headers`, `providerOptions`              |
| `defaultImageSettingsMiddleware`         | `wrapImageModel` of `ai` | `size`, `aspectRatio`, `seed`, `headers`, `providerOptions`                                |
| `defaultSpeechSettingsMiddleware`        | `wrapSpeechModel`        | `voice`, `outputFormat`, `instructions`, `speed`, `language`, `headers`, `providerOptions` |
| `defaultTranscriptionSettingsMiddleware` | `wrapTranscriptionModel` | `timestampGranularities`, `headers`, `providerOptions`                                     |

```ts
import { experimental_decide } from 'ai';

import {
  defaultDecisionSettingsMiddleware,
  wrapDecisionModel,
} from '@zukhruf/model-middleware';

const model = wrapDecisionModel({
  model: typesafe.decisionModel('LiquidAI/d1-2B-GGUF:Q8_0'),
  middleware: defaultDecisionSettingsMiddleware({
    settings: {
      maxOutputTokens: 16,
      providerOptions: { typesafe: { seed: 7 } },
    },
  }),
});
```

A setting of the call wins over its default. A setting that the call leaves out, or gives as `undefined`, takes its default. Two objects, such as the provider options, merge at every depth. An array, a `Date`, a `RegExp` or a `null` of the call replaces the default whole. These are the rules of `mergeObjects` of `ai` 7.1.5, which the package copies, because `ai` exports it only through `ai/internal`. The image settings leave out `n`: `generateImage` gives every call its own.

## Override the settings of a call

A default setting gives way to the call. An override wins over it: the call reaches the model with the setting of the middleware, whatever the caller set ([ADR 0029](./docs/adr/0029-an-override-settings-middleware-merges-the-call-under-its-settings.md)). Use it for a setting that the model or its endpoint needs on every call, such as an endpoint that refuses `store: true`.

| Middleware                                | For                          | Settings                                                                                   |
| ----------------------------------------- | ---------------------------- | ------------------------------------------------------------------------------------------ |
| `overrideSettingsMiddleware`              | `wrapLanguageModel` of `ai`  | the settings of `defaultSettingsMiddleware`                                                |
| `overrideEmbeddingSettingsMiddleware`     | `wrapEmbeddingModel` of `ai` | `headers`, `providerOptions`                                                               |
| `overrideRerankingSettingsMiddleware`     | `wrapRerankingModel`         | `topN`, `headers`, `providerOptions`                                                       |
| `overrideDecisionSettingsMiddleware`      | `wrapDecisionModel`          | `maxOutputTokens`, `reasoning`, `headers`, `providerOptions`                               |
| `overrideExtractionSettingsMiddleware`    | `wrapExtractionModel`        | `referenceDate`, `maxOutputTokens`, `reasoning`, `headers`, `providerOptions`              |
| `overrideImageSettingsMiddleware`         | `wrapImageModel` of `ai`     | `size`, `aspectRatio`, `seed`, `headers`, `providerOptions`                                |
| `overrideSpeechSettingsMiddleware`        | `wrapSpeechModel`            | `voice`, `outputFormat`, `instructions`, `speed`, `language`, `headers`, `providerOptions` |
| `overrideTranscriptionSettingsMiddleware` | `wrapTranscriptionModel`     | `timestampGranularities`, `headers`, `providerOptions`                                     |

```ts
import { generateText, wrapLanguageModel } from 'ai';

import { overrideSettingsMiddleware } from '@zukhruf/model-middleware';

const model = wrapLanguageModel({
  model: openai.responses('gpt-5.1'),
  middleware: overrideSettingsMiddleware({
    settings: { providerOptions: { openai: { store: false } } },
  }),
});

await generateText({
  model,
  prompt,
  providerOptions: { openai: { store: true, reasoningEffort: 'high' } },
});
// The model gets providerOptions { openai: { store: false, reasoningEffort: 'high' } }.
```

The merge is the merge of the default settings with its sides swapped. A setting of the middleware wins over the call's. A setting that the middleware leaves out keeps the call's value. Two objects, such as the provider options, merge at every depth, so the call keeps its other provider options, and the options of another provider. An array, a `Date` or a `RegExp` of the middleware replaces the call's whole. An override cannot remove a setting: `undefined` does not compile under `exactOptionalPropertyTypes`, and without it the call keeps its value. `settings` takes at least one setting; an empty object does not compile.

## Shape the input of a call

Each of these middlewares changes the params of every call in `transformParams`, and keeps the provider and the model id of its model ([ADR 0014](./docs/adr/0014-input-and-output-shaping-are-middlewares-of-one-call-and-embed-many-splits-an-embedding-request-itself.md)). Put it before a cache, so the key holds the text that the model reads.

| Middleware                        | For                         | What reaches the model                                                                                                                           |
| --------------------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `embeddingInstructionMiddleware`  | `wrapEmbeddingModel`        | the instruction before each text                                                                                                                 |
| `rerankingInstructionMiddleware`  | `wrapRerankingModel`        | the instruction before the query                                                                                                                 |
| `embeddingTruncationMiddleware`   | `wrapEmbeddingModel`        | each text cut to its first `maxGraphemes` graphemes                                                                                              |
| `rerankingTruncationMiddleware`   | `wrapRerankingModel`        | each text document cut; an object document and the query whole                                                                                   |
| `decisionTruncationMiddleware`    | `wrapDecisionModel`         | each text part of the state cut; a file or JSON part and the questions whole                                                                     |
| `rerankingRequestSplitMiddleware` | `wrapRerankingModel`        | the documents in groups of at most `maxDocumentsPerCall` documents and `maxInputBytesPerCall` UTF-8 bytes, one call each, without `topN`         |
| `jsonInstructionMiddleware`       | `wrapLanguageModel` of `ai` | for a JSON call, the JSON instruction and its schema in the system message, from `injectJsonInstructionIntoMessages` of `@ai-sdk/provider-utils` |
| `instructionMiddleware`           | `wrapLanguageModel` of `ai` | the instructions as system messages before every message of the call                                                                             |

```ts
import { embedMany, wrapEmbeddingModel } from 'ai';

import {
  embeddingCacheMiddleware,
  embeddingInstructionMiddleware,
  embeddingTruncationMiddleware,
} from '@zukhruf/model-middleware';

const model = wrapEmbeddingModel({
  model: openai.embedding('text-embedding-3-small'),
  middleware: [
    embeddingInstructionMiddleware({ instruction: 'passage: ' }),
    embeddingTruncationMiddleware({ maxGraphemes: 2_000 }),
    embeddingCacheMiddleware({ store }),
  ],
  modelId: 'text-embedding-3-small/passage/2000',
});
```

The first middleware transforms first, so here the cut counts the instruction too. A cut counts graphemes, as `Intl.Segmenter` gives them, so it never splits an emoji or a letter from its accent; a cut by tokens needs the model's tokenizer. A host that stores vectors names its instruction and its cut in the `modelId` of the wrap, so a vector of another cut never meets them.

The request split serves pointwise rerankers only, as the rerank cache does: a listwise reranker scores a document against the others of its call. It takes `maxDocumentsPerCall`, `maxInputBytesPerCall` or both, and a call with neither does not compile. It groups the documents in order, as `embedMany` groups its values: a document that would take a group past either limit starts the next one, so a document over the budget goes alone. Each call sends the query, so the bytes of a group start at the UTF-8 bytes of the query; an object document counts the bytes of its JSON. The caller gets every document sorted by score, cut to `topN`. A call within the limits reaches the model unchanged.

```ts
const model = wrapRerankingModel({
  model: openrouter.reranking('mongodb/rerank-3-lite'),
  middleware: rerankingRequestSplitMiddleware({
    maxDocumentsPerCall: 100,
    maxInputBytesPerCall: 64_000,
  }),
});
```

An embedding call needs no split middleware: `embedMany` splits its values by the byte budget and the `maxEmbeddingsPerCall` that the model declares. Set the budget on the model before you wrap it. `embedMany` splits the values before `embeddingInstructionMiddleware` adds the instruction, so with an instruction set `maxEmbeddingsPerCall` too, and set the budget to the limit of the provider minus the bytes of the instruction times `maxEmbeddingsPerCall`:

```ts
import { EXPERIMENTAL_EMBEDDING_MODEL_MAX_INPUT_BYTES_PER_CALL } from '@ai-sdk/provider-utils';

const instruction = 'passage: ';
const providerLimit = 72_000; // UTF-8 bytes of one request
const maxEmbeddingsPerCall = 96; // at most the model's own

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

`jsonInstructionMiddleware` keeps the response format of the call, so a provider with a JSON mode still uses it. A JSON call with no schema gets the instruction to answer with JSON.

`instructionMiddleware` puts its system messages first in every call, also in a call that has its own system message, which stays after them ([ADR 0028](./docs/adr/0028-an-instruction-middleware-puts-its-system-messages-first-in-every-language-call.md)). `defaultInstructionsMiddleware` of `ai` adds its messages only to a call that has no system message. Use this one when the model must read the instructions first, whatever the caller sends, such as a subscription endpoint that checks the identity of its client:

```ts
import { generateText, wrapLanguageModel } from 'ai';

import { instructionMiddleware } from '@zukhruf/model-middleware';

const model = wrapLanguageModel({
  model: anthropic('claude-sonnet-4-5'),
  middleware: instructionMiddleware({
    instructions:
      "You are a Claude agent, built on Anthropic's Claude Agent SDK.",
  }),
});

await generateText({
  model,
  instructions: 'You review pull requests.',
  prompt,
});
// The model reads two system messages: the instructions of the middleware,
// then 'You review pull requests.'. @ai-sdk/anthropic sends them as two
// blocks of `system`, in that order.
```

`instructions` takes a string, a system message with its provider options, or a list of at least one system message, as `defaultInstructionsMiddleware` takes them. An empty list does not compile.

## Check, normalize or fold the output of a call

| Middleware                         | For                         | What the caller gets                                                                                                                      |
| ---------------------------------- | --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `embeddingValidationMiddleware`    | `wrapEmbeddingModel`        | the vectors as the model gave them, or an error when a number is not finite, two widths differ, or a width is not the call's `dimensions` |
| `rerankingValidationMiddleware`    | `wrapRerankingModel`        | the ranking as the model gave it, or an error when a score is not finite or a document is ranked twice                                    |
| `embeddingNormalizationMiddleware` | `wrapEmbeddingModel`        | each vector divided by its Euclidean norm in float64, so a dot product is the cosine similarity                                           |
| `generateFromStreamMiddleware`     | `wrapLanguageModel` of `ai` | the answer of each generate call, folded from the stream of the model                                                                     |

```ts
const model = wrapEmbeddingModel({
  model: openai.embedding('text-embedding-3-small'),
  middleware: [
    embeddingNormalizationMiddleware(),
    embeddingValidationMiddleware(),
  ],
});
```

The last middleware sits next to the model, so here the check reads the vectors of the model, and the normalization reads checked vectors. The AI SDK checks the count of the vectors and the range of each index itself. A host that checks the width of its stored vectors sets `dimensions` on the call, for example with `defaultEmbeddingSettingsMiddleware`.

`generateFromStreamMiddleware` serves a model whose transport answers only streaming calls: `generateText` then works over it. It is the inverse of `simulateStreamingMiddleware` of the AI SDK, and folds the parts as the step of `streamText` does. The error of an `error` part rejects the call as it is, so the AI SDK still retries a retryable `APICallError`.

## Bound one attempt

The AI SDK retries a failed call `maxRetries` times, but it bounds no single attempt. `abortSignal` is a deadline for the whole call, retries included, and the `timeout` of `generateText` and `streamText` ends the call with a `TimeoutError` that is never retried. A timeout middleware bounds one attempt, one call of the model. At the time it aborts the attempt's request and rejects with a retryable `APICallError` of status 408, so the AI SDK tries again ([ADR 0015](./docs/adr/0015-a-timeout-middleware-bounds-one-attempt-and-rejects-with-a-retryable-408.md)).

| Middleware                       | For                          | What one attempt is                                              |
| -------------------------------- | ---------------------------- | ---------------------------------------------------------------- |
| `timeoutMiddleware`              | `wrapLanguageModel` of `ai`  | a `doGenerate` call; a `doStream` call until it gives its stream |
| `embeddingTimeoutMiddleware`     | `wrapEmbeddingModel` of `ai` | a `doEmbed` call                                                 |
| `rerankingTimeoutMiddleware`     | `wrapRerankingModel`         | a `doRerank` call                                                |
| `decisionTimeoutMiddleware`      | `wrapDecisionModel`          | a `doDecide` call                                                |
| `imageTimeoutMiddleware`         | `wrapImageModel` of `ai`     | a `doGenerate` call                                              |
| `speechTimeoutMiddleware`        | `wrapSpeechModel`            | a `doGenerate` call                                              |
| `transcriptionTimeoutMiddleware` | `wrapTranscriptionModel`     | a `doGenerate` call                                              |

```ts
import { embedMany, wrapEmbeddingModel } from 'ai';

import { embeddingTimeoutMiddleware } from '@zukhruf/model-middleware';

const model = wrapEmbeddingModel({
  model: openai.embedding('text-embedding-3-small'),
  middleware: embeddingTimeoutMiddleware({
    milliseconds: 30_000,
    clock: globalThis,
  }),
});

const { embeddings } = await embedMany({
  model,
  values: texts,
  maxRetries: 2, // each attempt gets 30 s
  abortSignal: AbortSignal.timeout(120_000), // the whole call, retries included
});
```

- The clock is an input: `globalThis` in production, a fake clock in a test ([root ADR 0004](../../docs/adr/0004-a-library-that-waits-takes-the-clock-as-an-input.md)). The timer does not keep the process alive, and it stops when the attempt settles.
- The model gets one signal that aborts at the time or at the abort of the caller's `abortSignal`. The attempt rejects at the time also when the model does not listen to its signal.
- An abort of the caller's signal is never a 408: the attempt rejects with the caller's reason, and the AI SDK does not retry it.
- A stream can be retried only before it starts. `timeoutMiddleware` bounds a `doStream` call until it gives its stream, and never cuts a stream that started. The `timeout.chunkMs` of `streamText` bounds the time between its chunks.
- A transcription layer that wraps the call has no `doGenerateFromUrl` and no `doStream` (see "Wrap a decision, extraction, speech or transcription model").

## Translate the errors of a language model

A host words a provider's failure in its own terms: a 401 becomes "sign in again", a 402 "your plan ran out". A language call fails in three ways: `doGenerate` or `doStream` rejects, the stream gives an `error` part and goes on, or a read of the stream fails, as when the connection drops. `errorTranslationMiddleware` gives the caller `translate(error)` in each, and passes every other part and result unchanged ([ADR 0024](./docs/adr/0024-an-error-translation-middleware-maps-a-rejection-and-an-error-part-of-a-language-call.md)).

```ts
import { APICallError } from '@ai-sdk/provider';
import { streamText, wrapLanguageModel } from 'ai';

import { errorTranslationMiddleware } from '@zukhruf/model-middleware';

const model = wrapLanguageModel({
  model: openai('gpt-5-mini'),
  middleware: errorTranslationMiddleware({
    translate: (error) =>
      APICallError.isInstance(error) && error.statusCode === 401
        ? new SignInAgainError({ cause: error })
        : error,
  }),
});

const result = streamText({ model, prompt });
```

- An error that comes once the call's `abortSignal` has aborted passes untranslated, so a caller's abort keeps its reason.
- A `translate` that throws gives its thrown error in place of its result: the call rejects with it, the `error` part carries it and the stream goes on, or the stream errors with it.
- The AI SDK retries a call that rejects with an `APICallError` whose `isRetryable` is `true`, and it sees the translated error. Give back such an error, or the error itself, for a failure that should still be retried.
- It is for language models only. The call of every other kind fails only by a rejection, which a `try`/`catch` around the call translates.

## Retry an empty response

A provider can end a call with no text, no reasoning, no tool call and no file, and a finish reason of `error` or `other`. That is a failure of the provider, not an answer: OpenRouter does not bill a response with zero completion tokens and a blank or error finish reason. The AI SDK still gives it to the caller as an empty answer, and an agent loop stops on it. `emptyResponseMiddleware` turns it into a retryable `APICallError`, as pydantic-ai raises `ModelEmptyResponseError`, so the AI SDK's `maxRetries` sends the call again ([ADR 0027](./docs/adr/0027-an-empty-response-middleware-turns-an-empty-error-or-other-finish-into-a-retryable-error.md)).

```ts
import { streamText, wrapLanguageModel } from 'ai';

import {
  emptyResponseMiddleware,
  fallbackMiddleware,
} from '@zukhruf/model-middleware';

const backup = wrapLanguageModel({
  model: anthropic('claude-sonnet-5'),
  middleware: emptyResponseMiddleware(),
});
const model = wrapLanguageModel({
  model: openrouter('deepseek/deepseek-v4.1-flash'),
  middleware: [
    fallbackMiddleware({ models: [backup] }),
    emptyResponseMiddleware(),
  ],
});

const result = streamText({ model, prompt });
```

- A part other than the frames of a stream (`stream-start`, `response-metadata`, `finish`, `ping`, `raw` and `error`) is content: a text, a reasoning, a tool input or call, a tool result, a file, a source. A generate result with any content part has content.
- A stream gives an `error` part in place of its `finish` part, and ends. A generate call rejects. `generateText` retries it, and `streamText` too from `ai` 7.1.5, which retries an error part that comes before any output.
- An empty finish of `stop`, `length`, `content-filter`, `tool-calls` or `interrupted` passes unchanged: an empty `stop` is the model's own choice. So does a finish after content, and a finish after an `error` part, whose error the caller already gets.
- Put it inside the fallback and in the wrap of each fallback model. A fallback moves on when a stream's first part after `stream-start` is an `error` part, which an empty stream now gives.

## Limit the calls to a model

A server answers only so many calls at once, or so many each minute, and a host that sends more gets 429s or a queue it cannot see. A rate-limit middleware takes a permit of a `RateLimiter` of `@zukhruf/async` before each call of the model and gives it back when the call settles. It takes any limiter with `acquire({ signal })`; `SemaphoreSlim`, `TokenBucketRateLimiter` and `SlidingWindowRateLimiter` of `@zukhruf/async` implement it ([ADR 0017](./docs/adr/0017-a-rate-limit-middleware-takes-any-rate-limiter-and-holds-its-permit-for-one-attempt.md)).

| Middleware                         | For                          | What one permit covers                                       |
| ---------------------------------- | ---------------------------- | ------------------------------------------------------------ |
| `rateLimitMiddleware`              | `wrapLanguageModel` of `ai`  | a `doGenerate` call; a `doStream` call until its stream ends |
| `embeddingRateLimitMiddleware`     | `wrapEmbeddingModel` of `ai` | a `doEmbed` call                                             |
| `rerankingRateLimitMiddleware`     | `wrapRerankingModel`         | a `doRerank` call                                            |
| `decisionRateLimitMiddleware`      | `wrapDecisionModel`          | a `doDecide` call                                            |
| `imageRateLimitMiddleware`         | `wrapImageModel` of `ai`     | a `doGenerate` call                                          |
| `speechRateLimitMiddleware`        | `wrapSpeechModel`            | a `doGenerate` call                                          |
| `transcriptionRateLimitMiddleware` | `wrapTranscriptionModel`     | a `doGenerate` call                                          |

A concurrency limit: at most 4 calls at once, for a llama.cpp server with 4 slots. The embedding and the reranking model of that server share the limiter.

```ts
import { wrapEmbeddingModel } from 'ai';

import { SemaphoreSlim } from '@zukhruf/async';
import {
  embeddingRateLimitMiddleware,
  rerankingRateLimitMiddleware,
  wrapRerankingModel,
} from '@zukhruf/model-middleware';

const limiter = new SemaphoreSlim(4);
const embedder = wrapEmbeddingModel({
  model: local.embedding('Qwen3-Embedding-0.6B'),
  middleware: embeddingRateLimitMiddleware({ limiter }),
});
const reranker = wrapRerankingModel({
  model: local.reranking('Qwen3-Reranker-0.6B'),
  middleware: rerankingRateLimitMiddleware({ limiter }),
});
```

A rate limit: at most 60 requests each minute, with a burst of 10.

```ts
import { generateText, wrapLanguageModel } from 'ai';

import { TokenBucketRateLimiter } from '@zukhruf/async';
import { rateLimitMiddleware } from '@zukhruf/model-middleware';

const model = wrapLanguageModel({
  model: openai('gpt-6.1-sol'),
  middleware: rateLimitMiddleware({
    limiter: new TokenBucketRateLimiter({
      tokenLimit: 10,
      tokensPerPeriod: 1,
      replenishmentPeriod: 1_000,
      clock: globalThis,
    }),
  }),
});

const { text } = await generateText({ model, prompt: 'Hi.' });
```

- A permit is taken with the call's own `abortSignal`. A caller that aborts while it waits leaves the line, its call never reaches the model, and it rejects with its reason.
- A permit covers one attempt. A retry of the AI SDK goes through the middleware again and takes a permit of its own, so a server that answered 429 is not called again before the limiter lets it.
- A stream holds its permit until it finishes, errors or is cancelled by its reader, as .NET's `RateLimitingChatClient` holds its lease until the enumeration ends. A stream that nobody reads to its end and nobody cancels keeps its permit.
- The limit counts requests, not tokens: a count of tokens before the call needs the model's tokenizer, which is the host's.
- With a batching middleware, put the rate limit after it, next to the model: `middleware: [decisionBatchingMiddleware(), decisionRateLimitMiddleware({ limiter })]`, and the same for an embedding or a reranking model. The limit then counts the merged calls that reach the server, not their callers. In the other order each caller takes a permit before its call can merge, so callers that wait for a permit miss the window of the batch.
- The middleware never disposes the limiter: the host owns it, and several models can share it.

## Cap the usage of a run

An agent loop that does not converge, a tool that keeps failing or a retry storm calls the models of a run far more often than its author meant, and `stopWhen` of the AI SDK caps only the steps of one `generateText`. A `UsageBudget` holds the calls and the tokens that one run may spend, and a budget middleware on each model of the run spends it. Once a limit is reached, every call through the budget rejects with `BudgetExceededError` before it reaches its model, as LangChain's `modelCallLimitMiddleware` refuses a call past its `runLimit` and LiteLLM's budgets refuse a call past `max_budget` ([ADR 0019](./docs/adr/0019-a-usage-budget-refuses-a-call-once-it-is-spent-and-charges-each-call-after-it.md)).

| Middleware                      | For                          | Tokens charged                                                         |
| ------------------------------- | ---------------------------- | ---------------------------------------------------------------------- |
| `budgetMiddleware`              | `wrapLanguageModel` of `ai`  | input and output tokens of `usage`; of a stream's `finish` part        |
| `embeddingBudgetMiddleware`     | `wrapEmbeddingModel` of `ai` | `usage.tokens`                                                         |
| `rerankingBudgetMiddleware`     | `wrapRerankingModel`         | none: a rerank result has no usage                                     |
| `decisionBudgetMiddleware`      | `wrapDecisionModel`          | input and output tokens of `usage`                                     |
| `imageBudgetMiddleware`         | `wrapImageModel` of `ai`     | `usage.totalTokens`, or input and output tokens when there is no total |
| `speechBudgetMiddleware`        | `wrapSpeechModel`            | none: its `usage` is the provider's own JSON                           |
| `transcriptionBudgetMiddleware` | `wrapTranscriptionModel`     | none: its `usage` is the provider's own JSON                           |

```ts
import {
  embedMany,
  generateText,
  wrapEmbeddingModel,
  wrapLanguageModel,
} from 'ai';

import {
  BudgetExceededError,
  UsageBudget,
  budgetMiddleware,
  embeddingBudgetMiddleware,
} from '@zukhruf/model-middleware';

// one budget for the run, shared by every model of it
const budget = new UsageBudget({ maxCalls: 50, maxTokens: 200_000 });
const embedder = wrapEmbeddingModel({
  model: openai.embedding('text-embedding-3-small'),
  middleware: embeddingBudgetMiddleware({ budget }),
});
const model = wrapLanguageModel({
  model: openai('gpt-6.1-sol'),
  middleware: budgetMiddleware({ budget }),
});

try {
  await embedMany({ model: embedder, values: texts });
  const { text } = await generateText({ model, prompt: 'Hi.' });
} catch (error) {
  if (!(error instanceof BudgetExceededError)) throw error;
  // the run is over: report what it spent
  console.log(budget.calls, budget.tokens, budget.remainingTokens);
}
```

- A call counts when it starts, so calls that run at once cannot pass `maxCalls`: the one past the limit rejects while the others run.
- Tokens are charged when a call answers: a generate call when it resolves, a stream when its `finish` part arrives. A call starts while the charged tokens are under `maxTokens`, so calls that run at once can pass it by their own tokens, which are known only afterwards. A call that fails, and a stream that ends without a `finish` part, charges none. For a hard bound, also set `maxOutputTokens` on each call.
- A reranking, speech or transcription model counts calls only. With a `maxTokens`, it is refused once the other models of the budget spent the tokens; on its own, a `maxTokens` never refuses it.
- Each retry of the AI SDK is a call through the middleware, so it counts. The AI SDK retries only an `APICallError` whose `isRetryable` is true, so it does not retry `BudgetExceededError`: a call refused at its first attempt rejects with the error itself (`streamText` gives it as an `error` part). When the retry of a failure is refused, the call rejects with `RetryError` of `ai`, whose `lastError` is the `BudgetExceededError`.
- `calls`, `tokens`, `remainingCalls` and `remainingTokens` give the budget's state; a limit the budget was not given has `Infinity` remaining. A budget has no reset: a new run takes a new budget, and a thread's budget is one the host keeps across its runs.
- Put the budget middleware last, next to the model, so it counts the calls that reach the provider: a cache before it answers a hit without a call, a batching middleware before it merges its callers into one call, and a coalescing middleware before it lets equal callers share one call.
- The budget counts calls and tokens, not money: a price needs a price table, which is the host's. A host that caps money reads `tokens` with its own prices.

## Fall back to another model

A provider goes down, answers 429 or 5xx, refuses a key or a region, or drops a model, and the AI SDK retries only the same model. A fallback middleware tries the next of its `models` when an attempt fails before it answers, and gives the first answer. A cooldown skips a model for a time after its failures in a row, as LiteLLM's `allowed_fails` and `cooldown_time` ([ADR 0018](./docs/adr/0018-a-fallback-middleware-tries-the-next-model-when-an-attempt-fails-before-it-answers.md)).

| Middleware                        | For                         | What moves to the next model                                         | The result names the model that answered by                                                     |
| --------------------------------- | --------------------------- | -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `fallbackMiddleware`              | `wrapLanguageModel` of `ai` | a failed `doGenerate`; a `doStream` that fails before its first part | `response.modelId`, set when the provider leaves it out; a `response-metadata` part in a stream |
| `decisionFallbackMiddleware`      | `wrapDecisionModel`         | a failed `doDecide`                                                  | `response.modelId`, set when the provider leaves it out                                         |
| `imageFallbackMiddleware`         | `wrapImageModel` of `ai`    | a failed `doGenerate`                                                | `calls[i].response.modelId`, which the provider sets                                            |
| `speechFallbackMiddleware`        | `wrapSpeechModel`           | a failed `doGenerate`                                                | `responses[i].modelId`, which the provider sets                                                 |
| `transcriptionFallbackMiddleware` | `wrapTranscriptionModel`    | a failed `doGenerate`                                                | `responses[i].modelId`, which the provider sets                                                 |

```ts
import { generateText, wrapLanguageModel } from 'ai';

import {
  cacheMiddleware,
  fallbackMiddleware,
  timeoutMiddleware,
} from '@zukhruf/model-middleware';

const attempt = timeoutMiddleware({ milliseconds: 30_000, clock: globalThis });
const backup = wrapLanguageModel({
  model: anthropic('claude-sonnet-5'),
  middleware: [cacheMiddleware({ store }), attempt],
});
const model = wrapLanguageModel({
  model: openai('gpt-6.1-sol'),
  middleware: [
    fallbackMiddleware({
      models: [backup],
      // after 3 failures in a row, skip a model for a minute
      cooldown: { failures: 3, milliseconds: 60_000, clock: globalThis },
    }),
    cacheMiddleware({ store }),
    attempt,
  ],
});

const { text, finalStep } = await generateText({ model, prompt: 'Hi.' });
finalStep.response.modelId; // the id of the model that answered
```

- Every failure moves to the next model but two. The caller's abort rejects with the caller's reason. A bad request, an `APICallError` of status 400, 413 or 422, rejects as it is: the next model would refuse it too, and LiteLLM raises it without a fallback. A 401, 403, 404, 408, 429, a 5xx or an error that is not an `APICallError` belongs to the model or its account, and moves on.
- When the last model fails, the call rejects with the last model's failure. The AI SDK's `maxRetries` then retries the whole chain, from the first model that does not cool down.
- A stream moves to the next model only before its first part after `stream-start`: an error there, or an `error` part as that part. After it, the stream is the caller's, and its error passes through, as .NET's `OrderedFailoverChatClient` does once output is exposed.
- Each fallback model gets the same params, through its own wrap. Put a cache after the fallback and in each fallback model's own wrap, so each model keeps its own entries: a cache before the fallback would keep another model's answer under the wrapped model's key. Put a timeout and a rate limit inside each model too: the 408 of a timeout moves to the next model, and a limiter counts the calls to its own server. A timeout before the fallback would bound every model together, and its abort would read as the caller's.
- A cooldown counts the failures that move on, in a row for each model; an answer starts the count again. The clock is a field of the cooldown: `globalThis` in production, a fake clock in a test. When every model cools down, no model is called, and the call rejects with a retryable `APICallError` of status 503 whose `retry-after-ms` is the time left, so a retry of the AI SDK waits for it.
- `experimental_decide` checks the question types of the wrapped model, and `generateImage` splits by its `maxImagesPerCall`: give it fallback models that support as much.
- A host behind AI Gateway or OpenRouter can use their `models` option instead, which fails over on the gateway's server.

## Give a model that cannot be built

A host cannot always build its model: the API key or the server URL is missing. The rest of the program still runs without it, such as a keyword search without an embedding model, so the host needs a model where a model is expected, whose error comes at the first call and not at the start. An unavailable model is that model, a null object of each kind: building it calls nothing, and every call rejects with a fresh `error()` before any request ([ADR 0023](./docs/adr/0023-an-unavailable-model-rejects-every-call-before-any-request.md)).

```ts
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { embedMany } from 'ai';

import { unavailableEmbeddingModel } from '@zukhruf/model-middleware';

const MODEL = 'Qwen/Qwen3-Embedding-0.6B-GGUF:Q8_0';

const baseURL = process.env.AGENT_BACKLOG_EMBEDDING_URL;
const model =
  baseURL === undefined
    ? unavailableEmbeddingModel({
        provider: 'llama.cpp.embedding',
        modelId: MODEL,
        error: () => new EmbeddingServerMissingError(),
      })
    : createOpenAICompatible({ name: 'llama.cpp', baseURL }).embeddingModel(
        MODEL,
      );

// rejects with EmbeddingServerMissingError when the URL is not set
await embedMany({ model, values: texts });
```

| Export                          | Gives                          | What the AI SDK reads                                                                                                                      |
| ------------------------------- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `unavailableLanguageModel`      | `LanguageModelV4`              | `supportedUrls: {}`, so a file part is downloaded before the call, and a fallback model after it gets its bytes                            |
| `unavailableEmbeddingModel`     | `EmbeddingModelV4`             | no `maxEmbeddingsPerCall`, so `embedMany` makes one call; `supportsParallelCalls: true`                                                    |
| `unavailableRerankingModel`     | `RerankingModelV4`             |                                                                                                                                            |
| `unavailableDecisionModel`      | `Experimental_DecisionModelV4` | every question type, so `experimental_decide` calls it instead of refusing the type                                                        |
| `unavailableImageModel`         | `ImageModelV4`                 | no `maxImagesPerCall`, so `generateImage` asks one image a call                                                                            |
| `unavailableSpeechModel`        | `SpeechModelV4`                |                                                                                                                                            |
| `unavailableTranscriptionModel` | `TranscriptionModelV4`         | `doGenerateFromUrl` and `doStream`, which reject too, so `transcribe` of a URL downloads nothing and `streamTranscription` gives `error()` |

- `error` is a function: each call gets a fresh error with its own stack, and two calls never share one object.
- The AI SDK does not retry the error: its retry loop retries only an `APICallError` whose `isRetryable` is `true`, so a call rejects with `error()` itself after one attempt. An `error()` that gives a retryable `APICallError` asks for the retries, and each attempt gets a fresh one.
- `doStream` rejects; it gives no stream with an `error` part. `streamText` gives the error as its `error` part all the same.
- A fallback middleware can name it: a host whose primary model has no key wraps the unavailable model with `fallbackMiddleware({ models: [backup] })`, and each call goes to the backup.

## Trace the calls of an image model

The AI SDK sends telemetry for a text, an embedding, a speech or a transcription call, but none for `generateImage` ([vercel/ai #4704](https://github.com/vercel/ai/issues/4704)). Two middlewares fill that gap, as .NET has `LoggingImageGenerator` and `OpenTelemetryImageGenerator` beside each other ([ADR 0026](./docs/adr/0026-image-calls-are-traced-by-two-decorators-hooks-at-the-root-and-an-opentelemetry-span-at-a-subpath.md)).

`imageTelemetryMiddleware` calls two image hooks, `onImageModelCallStart` before each model call and `onImageModelCallEnd` after its answer, and the AI SDK's own `onError` with `{ callId, error }` when the call fails. It calls them on the integrations that it gets, not on the ones of `registerTelemetry`. A host adds the two hooks to the integration that it already gives `generateText`, which ignores them. The middleware never calls an integration's `onStart` or `onEnd`: `onEnd` of `@ai-sdk/otel` throws on an image call, and its span never ends.

```ts
import {
  type Telemetry,
  generateImage,
  generateText,
  wrapImageModel,
} from 'ai';

import {
  type ImageTelemetry,
  imageTelemetryMiddleware,
} from '@zukhruf/model-middleware';

const integration: Telemetry & ImageTelemetry = {
  onStart: (event) => log('call', event.operationId),
  onImageModelCallStart: (event) =>
    log('image call', event.modelId, event.size),
  onImageModelCallEnd: (event) => log('images', event.images, event.usage),
  onError: (event) => log('failed', event),
};

const model = wrapImageModel({
  model: openai.image('gpt-image-1'),
  middleware: imageTelemetryMiddleware({
    integrations: integration,
    functionId: 'avatars',
  }),
});

await generateImage({ model, prompt: 'a red cat' });
await generateText({
  model: openai('gpt-5'),
  prompt: 'name the cat',
  telemetry: { integrations: integration },
});
```

The events take the shape of the AI SDK's speech events: an image is its `byteLength` and its `mediaType`, never its bytes. The prompt, the input images and the provider metadata are passed unless `recordInputs` or `recordOutputs` is `false`, as the AI SDK's telemetry does: `recordInputs: false` blanks the prompt, the provider options and the input images, and either one drops the provider metadata and gives `onError` the error `AI SDK operation failed` in place of the model's own. `isEnabled: false` calls no hook. A hook that throws is ignored, and the hooks of all integrations run at once.

`imageOpenTelemetryMiddleware` of `@zukhruf/model-middleware/opentelemetry` writes one `generate_content {model}` span of kind CLIENT for each model call, after the [OpenTelemetry GenAI semantic conventions](https://github.com/open-telemetry/semantic-conventions-genai). It needs `@opentelemetry/api` `^1.10.0`, an optional peer that the root of the package never loads. The model call runs in the span's context, so the span of its HTTP request is a child of the image span, and the image span is a child of the active span. It reads no environment variable.

```sh
npm install @zukhruf/model-middleware ai @opentelemetry/api
```

```ts
import { trace } from '@opentelemetry/api';
import { generateImage, wrapImageModel } from 'ai';

import { imageOpenTelemetryMiddleware } from '@zukhruf/model-middleware/opentelemetry';

const model = wrapImageModel({
  model: openai.image('gpt-image-1'),
  // tracer: by default trace.getTracer('@zukhruf/model-middleware')
  middleware: imageOpenTelemetryMiddleware({
    tracer: trace.getTracer('avatars'),
  }),
});

await generateImage({ model, prompt: 'a red cat' });
```

| Attribute                                                        | Value                                                                                                                    |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `gen_ai.operation.name`                                          | `generate_content`: the conventions have no image operation, and .NET uses this one                                      |
| `gen_ai.provider.name`                                           | the provider, named as `@ai-sdk/otel` names it: `openai.image` is `openai`                                               |
| `gen_ai.request.model`, `gen_ai.response.model`                  | the model id of the call and of the answer                                                                               |
| `gen_ai.output.type`                                             | `image`                                                                                                                  |
| `gen_ai.request.choice.count`                                    | `n` of the call, when it is not 1                                                                                        |
| `gen_ai.request.seed`                                            | `seed`, when the call has one                                                                                            |
| `gen_ai.request.image.size`, `gen_ai.request.image.aspect_ratio` | `size` and `aspectRatio` of the call, as the AI SDK writes them; not in the conventions, named as .NET names its own     |
| `gen_ai.response.image.count`                                    | the number of images                                                                                                     |
| `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`        | when the provider reports them                                                                                           |
| `gen_ai.input.messages`                                          | with `recordInputs: true` only: the prompt and the media types of the input images, as JSON                              |
| `gen_ai.output.messages`                                         | with `recordOutputs: true` only: the media type and the size of each image, as JSON                                      |
| `error.type`, `http.response.status_code`                        | on a failure: the error's `name`, and the status of an `APICallError`; the span has the status `ERROR` and the exception |

The span records no prompt and no output by default, as the conventions ask, unlike `@ai-sdk/otel`. It writes no image bytes, and no metric or log event.

Both middlewares see one model call. `generateImage` retries a failed call and splits `n` by `maxImagesPerCall` outside the model, so each attempt and each part has its own events and its own span. The first middleware of the array runs outermost, so a tracing middleware goes after a cache: with `middleware: [imageCacheMiddleware({ store }), imageTelemetryMiddleware({ integrations })]` only the calls that reach the model are traced, and a hit traces nothing.

## Call a model for each text

A provider refuses a whole call with an HTTP 400 when one text of it is too long, empty or flagged, and `embedMany` then rejects every text of the call. `embedEach` of `@zukhruf/model-middleware/calls` gives one result for each text instead, in the order of the texts, as `Promise.allSettled` does: a text that the model refuses is `rejected` with its 400, and every other text is `fulfilled` with its vector. `rerankEach` does the same for the documents of a pointwise reranker ([ADR 0020](./docs/adr/0020-the-call-layer-gives-one-result-per-text-and-isolates-the-texts-a-model-refuses.md)).

```ts
import { wrapEmbeddingModel } from 'ai';

import {
  embeddingCacheMiddleware,
  embeddingValidationMiddleware,
} from '@zukhruf/model-middleware';
import { embedEach, rerankEach } from '@zukhruf/model-middleware/calls';

const model = wrapEmbeddingModel({
  model: openai.embedding('text-embedding-3-small'),
  middleware: [
    embeddingValidationMiddleware(),
    embeddingCacheMiddleware({ store }),
  ],
});

const results = await embedEach({ model, values: texts, maxParallelCalls: 4 });
for (const [index, result] of results.entries())
  if (result.status === 'rejected') console.error(texts[index], result.reason);

const { ranking, rejected } = await rerankEach({
  model: reranker,
  query: 'refund policy',
  documents,
});
ranking.slice(0, 10); // the top ten accepted documents, with their indexes in documents
```

- Each call is an `embedMany` or a `rerank` of `ai`, so `maxRetries`, `abortSignal`, `headers`, `providerOptions`, `maxParallelCalls` and telemetry are the AI SDK's own. The middlewares of the model run in each call.
- When a call fails with an `APICallError` of status 400, the call layer asks again for each half of its texts, down to single texts. A text is refused only when a call that holds it alone fails with a 400: the 400 of a larger call can come from the whole request, such as its size, so it refuses no text. A text refused alone is in no later call.
- Any other failure rejects the whole call as it is: a 401, a 429 after the AI SDK's retries, a 5xx, a timeout or a failed check of a middleware is not a refusal of one text. An abort rejects with its reason, and no call starts after it.
- A vector of numbers that are not finite, or of another width, is a check of the model layer: wrap the model with `embeddingValidationMiddleware`, whose error rejects the call. The call layer has no checks of its own.
- `rerankEach` takes no `topN`: each call would cut its own group. It joins the scores of several calls into one ranking, which only a pointwise reranker allows. Cut the ranking with `slice`.

## Say why a model call failed

A person can fix some failures of a model call: a missing key, a spent quota, a wrong model name, a lost network. The AI SDK has a class for each, and they hold the prompt and the response beside the message. `modelCallError` of `@zukhruf/model-middleware/calls` gives one `ModelCallError` for all of them, or `undefined` for any other error ([ADR 0030](./docs/adr/0030-a-failed-model-call-is-one-owned-error-with-a-kind-that-the-caller-makes-outside-the-call.md)). `generateText`, `generateObject`, `embed` and `embedMany` reject with the error, so write this line in the `catch` around the call:

```ts
throw modelCallError(error) ?? error;
```

`streamText` gives a failure in two ways. See "A call of `streamText`" below.

This program asks a gateway that refuses each request:

```ts title="ask.ts"
import { createGateway } from '@ai-sdk/gateway';
import { generateText } from 'ai';

import { report } from '@zukhruf/errors';
import { modelCallError } from '@zukhruf/model-middleware/calls';

let requests = 0;
const gateway = createGateway({
  apiKey: 'a-key',
  // Stands in for the server, which refuses each request.
  fetch: async () => {
    requests++;
    return Response.json(
      { error: { message: 'Too many requests', type: 'rate_limit_exceeded' } },
      { status: 429, headers: { 'retry-after-ms': '1' } },
    );
  },
});

async function ask(prompt: string): Promise<string> {
  try {
    const { text } = await generateText({
      model: gateway('openai/gpt-5-mini'),
      prompt,
    });
    return text;
  } catch (error) {
    throw modelCallError(error) ?? error;
  }
}

try {
  await ask('What is a refund?');
} catch (error) {
  console.log(report(error));
  console.log(`${requests} requests`);
}
```

Output:

```
{
  kind: 'operational',
  message: 'The model call failed with HTTP 429: Too many requests'
}
3 requests
```

| `failure.kind`   | When                                                                                                                                                                                                                                                                                      | Other field  |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ |
| `not-configured` | The host gave no key or no setting. The message names the variable                                                                                                                                                                                                                        | none         |
| `no-such-model`  | The provider object or the registry has no such model                                                                                                                                                                                                                                     | `modelId`    |
| `refused`        | The provider answered with an error. `statusCode` is its HTTP status, 400 or more, or `undefined` when it sent the error inside its stream and gave none, or in the body of a 2xx answer, as OpenRouter can                                                                               | `statusCode` |
| `no-answer`      | No answer came, the host was not found or not reached, a timeout middleware of this package ended the call, the answer had no body, or the connection broke in it. When nothing listens at a host with more than one address, the message names each address, its port and its error code | none         |

- **Use it outside the call, not in a middleware.** A middleware runs inside the retries of the AI SDK, which send a call again only for the AI SDK's own errors. The 429 above is sent three times. With `modelCallError` in an `errorTranslationMiddleware` it is sent once.
- It is `undefined` for a bug (`InvalidArgumentError`, a `TypeError` other than that of a `fetch` that reached no host), for an answer that the AI SDK cannot use (`NoObjectGeneratedError`, `TypeValidationError`), and for an abort or a timeout of the caller's signal. `?? error` throws those as they are.
- A `RetryError` is judged by its last error. A `TypeError` after two 429s is a bug, not a refusal, unless it is that of a `fetch` that reached no host, which is `no-answer`.
- `generateText` gives the same error for an AI Gateway with no key and for one with a wrong key, so both are `not-configured`. From `embed` a wrong key is `refused` with 401.
- **Known key shapes are masked in the message.** It keeps the status and the provider's words, as one line of at most 400 characters. A known key shape in them becomes `[redacted]`: Google repeats the whole key of a suspended project in its 403.
- **The message holds no terminal code.** A provider's words can hold a colour, a cursor move, a hyperlink, another control character or a character that shows text in another order. The message leaves them out, so a host can print it, and the mask finds a key that a colour splits.
- The mask knows the prefixes of common providers (`sk-…`, `AIza…` and others), a JWT, a key after a label such as `api_key:`, `Bearer` or `?key=`, and each run of 32 or more letters and digits that holds a digit. So it also masks a trace id of 32 characters. A request id stays, because a provider asks you to quote it: a run after `req_` or after the words `request ID`. A key of another shape passes, and so does a part of a prompt that the provider repeats.
- `@openrouter/ai-sdk-provider` puts the text of its upstream in the message. One line of plain text of at most 200 characters stays, such as `m is temporarily rate-limited upstream`. In place of a page, JSON or a longer text, the message is `[<upstream>] Provider returned error`.
- The error holds its message and its `failure` only: no request, response, header or `cause`.

### A call of `streamText`

A failure of `streamText` comes in one of two ways:

- The provider refuses the call, or sends an error inside its stream: `stream` has an `error` part, and `onError` gets the error. Nothing is thrown.
- The connection breaks after the answer began: reading the stream throws the raw error. There is no `error` part, and `onError` is not called.

So read `stream`, throw the error of an `error` part, and put one `catch` around the loop:

```ts title="stream.ts"
import { createGateway } from '@ai-sdk/gateway';
import { streamText } from 'ai';

import { report } from '@zukhruf/errors';
import { modelCallError } from '@zukhruf/model-middleware/calls';

const gateway = createGateway({
  apiKey: 'a-key',
  // Stands in for the server, which refuses each request.
  fetch: async () =>
    Response.json(
      { error: { message: 'Too many requests', type: 'rate_limit_exceeded' } },
      { status: 429, headers: { 'retry-after-ms': '1' } },
    ),
});

const result = streamText({
  model: gateway('openai/gpt-5-mini'),
  prompt: 'What is a refund?',
  // The default prints the raw error, which holds the prompt.
  onError: () => {},
});

try {
  for await (const part of result.stream) {
    if (part.type === 'error') throw part.error;
    if (part.type === 'text-delta') process.stdout.write(part.text);
  }
} catch (error) {
  console.log(report(modelCallError(error) ?? error));
}
```

Output:

```
{
  kind: 'operational',
  message: 'The model call failed with HTTP 429: Too many requests'
}
```

| What the program reads | The provider refuses the call                             | An error inside the stream       | The connection breaks in the stream |
| ---------------------- | --------------------------------------------------------- | -------------------------------- | ----------------------------------- |
| `stream`               | An `error` part                                           | An `error` part                  | Throws the raw error                |
| `textStream`           | Ends with no text                                         | Ends after the text that came    | Throws the raw error                |
| `await result.text`    | Rejects with a `NoOutputGeneratedError` that has no cause | Resolves with the text that came | Rejects with the raw error          |
| `onError`              | Gets the raw error                                        | Gets the raw error               | Not called                          |

- `modelCallError` reads each raw error of the table. It gives `undefined` for the `NoOutputGeneratedError`.
- A program that reads `textStream` or `text` needs both: `modelCallError` in `onError`, and in a `catch` around the read.
- Give `onError` always. Without it, the AI SDK prints the raw error of an `error` part with `console.error`, and `inspect` of that error shows the prompt.
- `toUIMessageStreamResponse()` answers 200, and sends `An error occurred.` for an `error` part. To send the reason, give it `onError: (error) => modelCallError(error)?.message ?? 'An error occurred.'`. When the connection breaks, the body of the response fails with the raw error.

## Keep the cache in Postgres or SQL Server

The store takes the database that the host built once, of [`@zukhruf/database`](../database/README.md), and names no engine. The table goes in the schema of the database.

```ts
import { SqlServerDatabase } from '@zukhruf/database/sqlserver';
import { ModelCacheStore } from '@zukhruf/model-middleware';
import { MssqlDataSource } from '@zukhruf/sql/mssql';

await using dataSource = new MssqlDataSource({
  server: 'localhost',
  database: 'app',
  user: 'app',
  password: process.env.SQLSERVER_PASSWORD,
});
const database = new SqlServerDatabase(dataSource, { schema: 'dbo' });
const store = new ModelCacheStore(database, { table: 'model_cache' });
```

A `PostgresDatabase` over a `NodePostgresQueryable` of `@zukhruf/sql/pg` or a `PostgresJsQueryable` of `@zukhruf/sql/postgres-js` is the same. The store imports no driver: `mssql`, `pg` and `postgres` load only where the host builds the database.

## The table of the store

The first `get` or `set` of a store waits for the database to provision its table with `rows: 'keep'`, as root [ADR 0016](../../docs/adr/0016-a-store-is-one-class-for-each-concept-over-a-database-that-the-host-builds-once.md) rules: each value is a paid model call. The database applies the table once, or with `migrate: false` only checks it ([database ADR 0002](../database/docs/adr/0002-a-database-provisions-each-declaration-once-at-the-first-operation-of-a-store-and-migrate-false-only-checks.md)). The host writes no DDL.

- `table` is one identifier, with no schema: only letters, digits and underscores, as it goes into the SQL text. It has at most 63 characters on Postgres and 128 on SQL Server, the limits of the engines. SQLite sets no limit on it.
- On Postgres and SQL Server the declaration holds `CREATE SCHEMA` of the database's schema too, so a new schema needs no host step; a schema that exists fits.
- The schema-drift name of a declaration holds the table: `@zukhruf/model-middleware/sqlite:model_cache` (in lower case: SQLite matches a table name in any case), `@zukhruf/model-middleware/postgres:app.model_cache` and `@zukhruf/model-middleware/sqlserver:dbo.model_cache`. The SQLite and SQL Server names and table statements are those of `SqliteModelCacheStore` and `SqlServerModelCacheStore` before the move, so their ledger rows still match. Two caches in one schema own their tables apart.
- One table holds the entries of every middleware, so a host keeps one store and one table, `model_cache`.

## Move from `@zukhruf/embedding-cache`

The package was `@zukhruf/embedding-cache` up to 2026-12-13 ([ADR 0007](./docs/adr/0007-the-package-holds-every-decorator-of-an-ai-sdk-model-and-is-zukhruf-model-middleware.md)).

1. Import `embeddingCacheMiddleware` and `ModelCacheStore` from `@zukhruf/model-middleware`, and build the store over the database of `@zukhruf/database`.
2. The first call makes the new table, `model_cache`.
3. Drop the old table with your own SQL, or delete the file when it holds only the cache. The cache fills again on the next run.

## What a call does underneath

The key of each entry is the sha256, in hex, of the canonical JSON of RFC 8785 of the array `[kind, format, model.provider, model.modelId, ...input]`: the array as `JSON.stringify` reads it, with the keys of each object sorted, so equal options in another key order give one key. A lone surrogate keeps its `\u` escape, which RFC 8785 refuses ([ADR 0008](./docs/adr/0008-one-store-of-bytes-serves-every-middleware-and-the-key-is-the-sha256-of-the-kind-the-format-the-model-and-the-input.md)). A byte value (a `Uint8Array` or another typed array, a `DataView`, a `Buffer`, an `ArrayBuffer`) is `{"sha256": <hex of its bytes>}` in the array, at any depth ([ADR 0021](./docs/adr/0021-every-model-kind-has-an-exact-cache-and-a-byte-input-is-keyed-by-its-sha256.md)). The format is 1 for each kind.

| Kind            | Input                                                                                      |
| --------------- | ------------------------------------------------------------------------------------------ |
| `embedding`     | `params.providerOptions ?? null, params.dimensions ?? null, text`, one key each text       |
| `reranking`     | `params.providerOptions ?? null, params.query, document`, one key each document            |
| `generate`      | the call params without `abortSignal` and `headers`                                        |
| `stream`        | the call params without `abortSignal` and `headers`                                        |
| `decision`      | the call params without `abortSignal` and `headers`; a file of the state as its bytes      |
| `image`         | the call params without `abortSignal` and `headers`; each file and the mask as their bytes |
| `speech`        | the call params without `abortSignal` and `headers`                                        |
| `transcription` | the call params without `abortSignal` and `headers`; the audio as its bytes                |

| Middleware                                                                                                 | What a call does                                                                                                                                                                                                                                                                                                                             |
| ---------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `embeddingCacheMiddleware`                                                                                 | One `store.get` of the keys; one `model.doEmbed` with the misses only, each text once, with the `abortSignal`, `headers`, `providerOptions` and `dimensions` of the call; one `store.set` of the new vectors; the vectors in the order of the texts. `usage` counts the tokens of the miss call only, so a full hit reports 0.               |
| `rerankingCacheMiddleware`                                                                                 | One `store.get` of the keys; one `model.doRerank` with the distinct misses only, without `topN`, with the query, `abortSignal`, `headers` and `providerOptions` of the call; one `store.set` of the new scores; every document sorted by score, ties by the original index, cut to `topN`. A full hit has no response, metadata or warnings. |
| `cacheMiddleware`                                                                                          | One `store.get` of the key. A generate miss writes the result without `request`. A stream miss writes its parts and its response when the stream ends with a `finish` part and no `error` part. A hit calls no model and no middleware between the cache and the model.                                                                      |
| `decisionCacheMiddleware`, `imageCacheMiddleware`, `speechCacheMiddleware`, `transcriptionCacheMiddleware` | One `store.get` of the key. A miss calls the model and writes its result without `request`, unless the result is one the call function of `ai` reads as a failure. A hit gives the stored result, its `usage` too, and calls no model and no middleware between the cache and the model.                                                     |

| Value                                                    | Bytes                                                                                                                             |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| a vector                                                 | its float64 numbers, little-endian, 8 bytes a number ([ADR 0004](./docs/adr/0004-a-hit-gives-the-numbers-that-the-model-gave.md)) |
| a score                                                  | one float64, little-endian                                                                                                        |
| a language answer                                        | `v8.serialize` of the answer, which keeps a `Date` and a `Uint8Array`                                                             |
| a decision, an image, a speech or a transcription result | `v8.serialize` of the result without `request`, so images and audio come back byte for byte as `Uint8Array`                       |

| Engine     | Table                                                                                                                                   |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| SQLite     | `key TEXT PRIMARY KEY, value BLOB`                                                                                                      |
| Postgres   | `key text PRIMARY KEY, value bytea`                                                                                                     |
| SQL Server | `[key] VARCHAR(64) PRIMARY KEY, value VARBINARY(MAX)`. Not the `VECTOR` type, which keeps float32 or float16 and would round (ADR 0004) |

The store keeps the first value that it got for a key. A `set` with a key that the store holds does not change its value (`src/store.test.ts`, one contract suite over the three engines).

## Errors

An error of the model, of `store.get` or of `store.set` reaches the caller as it is, unless an `errorTranslationMiddleware` gives the host's own error in its place (see the table). A failed model call writes nothing. The first call of a store waits for its table (see "The table of the store"). The package has two error classes. The next step after `BudgetExceededError` differs from every other one: the run is over, and a retry is refused too. `ModelCallError` is made only by `modelCallError`, which the caller calls.

| Error                                            | When                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SchemaDriftError` of `@zukhruf/schema-drift`    | The first `get` or `set` of a store over a database built with `migrate: false` found its table missing or stale. `objects` names it. The process that may change the tables (a deploy step) builds the store with `migrate` left at its default.                                                                                                                                                                                                                                                                                   |
| `TypeError`                                      | `new ModelCacheStore` gets a table name that is not one identifier: only letters, digits and underscores, with no schema. The message quotes a name of at most 128 characters whole. It keeps the first 128 characters of a longer name, and `...` after the closing quote says that it is cut ([ADR 0007 of `@zukhruf/errors`](../errors/docs/adr/0007-an-error-names-a-callers-text-by-quote-which-keeps-its-first-128-characters.md)). The error has no property for the name: the whole name is the `table` that the host gave. |
| `RangeError`                                     | `new ModelCacheStore` gets a table name of more than 63 characters on Postgres or 128 on SQL Server. It is thrown before any query. The message gives the limit and the length, and not the name. The schema of the database gives the same error over 63 bytes in UTF-8 on Postgres or 128 characters on SQL Server, so check both.                                                                                                                                                                                                |
| `Error`                                          | The embedding model gives another number of vectors than the misses. The reranking model ranks a miss twice, leaves one out, or gives an index out of range. A stored value does not decode, or it is no answer of its model kind, and the message names the key. A language answer, or a decision, an image, a speech or a transcription result, holds a value that `v8.serialize` cannot copy, such as a function: the answer reaches no store.                                                                                   |
| `Error` of a check                               | `embeddingValidationMiddleware` or `rerankingValidationMiddleware` found a number or a score that is not finite, two widths, a width that is not the call's `dimensions`, or a document ranked twice. `embeddingNormalizationMiddleware` got a vector of zeros. `rerankingRequestSplitMiddleware` got an index that is not a document of its call. `generateFromStreamMiddleware` read a stream that ended without a `finish` part, or a delta of a part that did not start.                                                        |
| The error of an `error` part                     | `generateFromStreamMiddleware` rejects the generate call with the error of the stream as it is.                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `APICallError` of `@ai-sdk/provider`, status 408 | A timeout middleware: the attempt gave no answer within its `milliseconds`. `isRetryable` is true, so the AI SDK tries again while `maxRetries` lasts. With `maxRetries: 0` the call rejects with the 408 itself; after the last of more attempts it rejects with `RetryError` of `ai`, whose `errors` hold each 408. The message names the kind, the model id and the milliseconds; `url` is empty and `requestBodyValues` are the call options without the signal and the headers.                                                |
| `APICallError` of `@ai-sdk/provider`, status 503 | A fallback middleware: every model cools down after its failures, so no model was called. `isRetryable` is true, and `responseHeaders` has `retry-after-ms`, the time until the first model may be tried again; the AI SDK waits that long before a retry when it is under 60 s. The message names the kind and the models; `url` is empty and `requestBodyValues` are the call options without the signal and the headers.                                                                                                         |
| `APICallError` of `@ai-sdk/provider`, no status  | `emptyResponseMiddleware`: the call ended with no content part and the finish reason `error` or `other`. `isRetryable` is true, so the AI SDK tries again while `maxRetries` lasts. The message names the model id and the finish reason, unified and raw; `url` is empty and `requestBodyValues` are the call options without the signal and the headers.                                                                                                                                                                          |
| The host's error of a language call              | `errorTranslationMiddleware`: `translate(error)` in place of the rejection of `doGenerate` or `doStream`, of each `error` part and of a failed read of the stream; the error that `translate` throws when it throws. An error after the call's own signal aborted passes untranslated.                                                                                                                                                                                                                                              |
| `BudgetExceededError`                            | A budget middleware: the `UsageBudget` of the call reached its `maxCalls` or its `maxTokens`, so the call never reached its model. `budget` is that budget, and the message names the limit and the count. The AI SDK does not retry it; when it refuses a retry, the call rejects with `RetryError` of `ai`, whose `lastError` it is.                                                                                                                                                                                              |
| `ModelCallError` of `/calls`                     | `modelCallError` gives it for a model call that failed in a way that a person can fix. `failure` names which (see "Say why a model call failed"). `report` of `@zukhruf/errors` gives its message.                                                                                                                                                                                                                                                                                                                                  |
| `CoalescingWarning`                              | A warning (`process.emitWarning`), not a rejection: every caller of a shared stream of a coalescing middleware left, and the cancel of the model's stream failed. Its `code` is `ZUKHRUF_MODEL_MIDDLEWARE_STREAM_CANCEL_FAILED`, its `detail` names the model, and its `cause` is the failure. No caller sees it, since every caller already left.                                                                                                                                                                                  |
| `RangeError`                                     | `new UsageBudget` got a `maxCalls` or a `maxTokens` that is not an integer of 0 or more.                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| The errors of a coalescing middleware            | Each caller of a failed shared call rejects with the first caller's own error. A caller that aborts rejects with its signal's reason; the stream of a stream caller errors with it.                                                                                                                                                                                                                                                                                                                                                 |
| The errors of a batching middleware              | Each caller of a failed merged call rejects with its error; for an embedding call split in several, the first failure of them. A refusal of a decision question fails only the caller of its question, with `Experimental_DecisionRefusalError` of `ai`.                                                                                                                                                                                                                                                                            |

## What the package does not do

- **It does not open a connection.** The host builds the database of `@zukhruf/database` once, and owns its connection.
- **It does not expire or evict an entry.** A host that needs it deletes rows ([ADR 0005](./docs/adr/0005-a-store-has-get-and-set-and-three-stores-ship.md)).
- **It does not cache a listwise reranker.** Its score of a document depends on the other documents, so a key for each document gives wrong scores ([ADR 0010](./docs/adr/0010-the-rerank-cache-keeps-one-score-for-each-query-and-document-and-serves-pointwise-rerankers-only.md)).
- **It does not see a call that reads the state of a server**, such as an OpenAI call with `previousResponseId`. A host does not wrap such a model.
- **It does not share a call across processes.** A coalescing middleware after the cache joins the equal misses of one process; two processes that miss the same key both call the model, and the first write wins ([ADR 0025](./docs/adr/0025-equal-calls-to-a-model-share-one-call-through-single-flights-memory-store.md)).
- **It does not fall back from an embedding or a reranking model.** Another embedding model gives vectors of another space, and another reranker scores on another scale, which do not compare with the first model's in one index or one ranking ([ADR 0018](./docs/adr/0018-a-fallback-middleware-tries-the-next-model-when-an-attempt-fails-before-it-answers.md)).
- **It does not cap money.** A usage budget counts calls and tokens; a price needs a price table, which is the host's ([ADR 0019](./docs/adr/0019-a-usage-budget-refuses-a-call-once-it-is-spent-and-charges-each-call-after-it.md)).
- **It does not count tokens for a rate limit.** A rate-limit middleware counts requests; a count of tokens needs the model's tokenizer ([ADR 0017](./docs/adr/0017-a-rate-limit-middleware-takes-any-rate-limiter-and-holds-its-permit-for-one-attempt.md)).

## Who uses it

| Consumer                                                                           | How                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Record              |
| ---------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- |
| `@zukhruf/embeddings`                                                              | `Collection` wraps its model with `embeddingCacheMiddleware` over a `ModelCacheStore` of the table `model_cache` in its `SqliteDatabase`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | #3134, #8012, #9063 |
| `@zukhruf/vector-decisions`                                                        | The reader wraps its model with the `Classification` prompt, the embedding cache and Venn's unit vectors.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | #4375, #8012        |
| `@zukhruf/batch`                                                                   | `leaving`, the one exit of its errors (`src/leaving.ts`), turns a failed model call into a `ModelCallError` with `modelCallError` of `/calls`, so no request or answer leaves in the fields of the error (zukhruf f165ff193). `keyRefused` (`src/key-refused.ts`) calls it too, and reads `failure.kind` and `failure.statusCode` to decide that the send of a `LocalBatch` stops (zukhruf 6e2179b06).                                                                                                                                                                                                                                                                                                                 | #10151, #10290      |
| `@zukhruf/retrieval`                                                               | `modelAnswer` (`src/model-answer.ts`), which each model call of its retrievers goes through, turns what `modelCallError` of `/calls` names into a `ModelUnavailableError`, so a fusion goes on without that retriever.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | #6629               |
| agent-backlog `packages/search`                                                    | `embedding-model.ts` gives `unavailableEmbeddingModel` when the OpenRouter key is missing (agent-backlog 67b8545), and `backlog-search.ts` cuts each passage with `embeddingTruncationMiddleware` (agent-backlog 99bd5ee)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | #8317, #8242        |
| agent-backlog `apps/eval/search` (retrieval-eval `apps/agent-backlog` until #8172) | `collection-index.ts` keeps vectors and rerank scores in one `model_cache` table of a `ModelCacheStore`, wraps the embedding model with `embeddingCacheMiddleware`, and gives a search by words `unavailableEmbeddingModel`, since it embeds nothing (agent-backlog b178312); `similar-reranked*.ts` wrap OpenRouter's `cohere/rerank-5-fast` (host pinned to Cohere, zero data retention required) with `wrapRerankingModel` and `rerankingCacheMiddleware`, so a re-run reads the first scores; `similar-reranked-backlog.ts` puts its rerank query's instruction with `rerankingInstructionMiddleware`; `search-index.ts` cuts each whole-item passage with `embeddingTruncationMiddleware` (agent-backlog 99bd5ee) | #8124               |
| context-compiler `apps/what-is-going-on`                                           | `src/decisions.ts` wraps d1 with `wrapDecisionModel` and `decisionCoalescingMiddleware`, the name before #8256, so the questions about one article in one turn of the event loop go to d1 as one call (context-compiler db0c424); it moves to `decisionBatchingMiddleware` after the release.                                                                                                                                                                                                                                                                                                                                                                                                                          | #8140               |
| agent-plugin `packages/google-tasks-cache`                                         | `openRouterEmbeddingModel` gives `unavailableEmbeddingModel` when the OpenRouter key is missing, with an `error` that makes its `OpenRouterKeyMissingError`, so the search by meaning of `apps/personal/cli/google-tasks` sends no request without a key (`src/search/openrouter-embedding-model.ts`, agent-plugin b053b30, moved from the app in e200100)                                                                                                                                                                                                                                                                                                                                                             | #8318               |
| agent-plugin `packages/memory-recall` and `packages/google-tasks-cache`            | `src/vector-cache.ts` and its copy `src/search/vector-cache.ts` keep each vector in a `ModelCacheStore` of one SQLite file that every version of the plugin shares, with `embeddingCacheMiddleware`. Below it, `embeddingNormalizationMiddleware` and `embeddingValidationMiddleware` refuse a bad vector before the cache keeps it; the host sets the `dimensions` of the call by hand, since the validation takes no width of its own (#11923) (agent-plugin 18ca4796)                                                                                                                                                                                                                                               | #10562              |
| capricious `packages/run`                                                          | `explainFailure` (`src/system-failure.ts`) reads a system's failed model call with `modelCallError` of `/calls` and gives its message to a `SystemFailedError` (capricious effb40b).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | #10156              |

## The same concepts in other systems

| This package                                                                                                           | .NET `Microsoft.Extensions.AI`                                                                            | LangChain.js                                                                                   | LiteLLM                                               |
| ---------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| `embeddingCacheMiddleware`                                                                                             | `CachingEmbeddingGenerator<TInput, TEmbedding>`, `DistributedCachingEmbeddingGenerator`                   | `CacheBackedEmbeddings.fromBytesStore(underlying, store, { namespace })`                       | `Cache`, one key each input                           |
| `rerankingCacheMiddleware`                                                                                             | none                                                                                                      | none                                                                                           | `Cache`, one key each request                         |
| `cacheMiddleware`                                                                                                      | `CachingChatClient`, `DistributedCachingChatClient`                                                       | the cache of an LLM (`InMemoryCache`), keyed by prompt and LLM string                          | `Cache`                                               |
| `transcriptionCacheMiddleware`                                                                                         | none                                                                                                      | none                                                                                           | `Cache`, call type `transcription`                    |
| the key and its format                                                                                                 | `GetCacheKey(ReadOnlySpan<object?> values)` with `_cacheVersion`                                          | `namespace + sha256(text)`                                                                     | a hash of the call                                    |
| `ModelCacheStore`                                                                                                      | `IDistributedCache` (`byte[]` per key)                                                                    | `ByteStore` (`mget`, `mset`)                                                                   | a cache backend                                       |
| `decisionBatchingMiddleware`, `embeddingBatchingMiddleware`, `rerankingBatchingMiddleware`                             | none; request batching is Facebook's DataLoader                                                           | none                                                                                           | none                                                  |
| `coalescingMiddleware`, `imageCoalescingMiddleware`, `speechCoalescingMiddleware`, `transcriptionCoalescingMiddleware` | none; `CachingChatClient` declines it on purpose                                                          | none                                                                                           | none                                                  |
| `generateFromStreamMiddleware`                                                                                         | none                                                                                                      | `generate_from_stream` (`langchain_core/language_models/chat_models.py`)                       | none                                                  |
| `fallbackMiddleware`                                                                                                   | `OrderedFailoverChatClient` (`Microsoft.Extensions.AI` `ChatRouting`)                                     | `withFallbacks`; `modelFallbackMiddleware` of `langchain/agents`                               | `fallbacks`, with `allowed_fails` and `cooldown_time` |
| `rateLimitMiddleware`                                                                                                  | `RateLimitingChatClient` over a `RateLimiter` of `System.Threading.RateLimiting` (the `IChatClient` docs) | `maxConcurrency` of `AsyncCaller`; Python's `InMemoryRateLimiter` (a token bucket of requests) | `max_parallel_requests`, `rpm`                        |
| `embedEach`, `rerankEach`                                                                                              | `GenerateAsync`, `GenerateVectorAsync` (extension methods of `IEmbeddingGenerator`)                       | none                                                                                           | none                                                  |

The three batching middlewares are request batching, the primary feature of Facebook's DataLoader: "DataLoader will coalesce all individual loads which occur within a single frame of execution (a single tick of the event loop) and then call your batch function with all requested keys" (graphql/dataloader, which the middleware runs on). Netflix Hystrix calls it request collapsing ("automated batching through request collapsing"), and java-dataloader, GreenDonut (.NET) and graph-gophers/dataloader (Go) batch the same way. None of them lets one caller leave a batch on its own signal: Java and JavaScript have no cancellation, and .NET and Go cancel the whole batch with the token of its first caller. The middleware adds that rule ([ADR 0016](./docs/adr/0016-a-batching-middleware-keeps-its-window-in-dataloader-and-lets-each-caller-leave-on-its-own-signal.md)). `@zukhruf/single-flight` is another concept: it joins the callers of the same key to one shared outcome while a flight runs. The coalescing middlewares use it, on its `MemoryStore`, in one process (see "Share an equal call in progress"). A batch sends the different questions of many callers in one call, and each caller gets its own answers.

## API

```ts
// @zukhruf/model-middleware
class ModelCacheStore {
  // Runs no query. table is one identifier; on Postgres and SQL Server the
  // table is in the schema of the database.
  constructor(
    database: Database, // @zukhruf/database: SqliteDatabase | PostgresDatabase | SqlServerDatabase
    options: { readonly table: string },
  );
  get(
    keys: readonly string[],
    options?: { readonly signal?: AbortSignal },
  ): Promise<ReadonlyMap<string, Uint8Array>>; // only the keys it holds
  set(
    entries: ReadonlyMap<string, Uint8Array>,
    options?: { readonly signal?: AbortSignal },
  ): Promise<void>; // the first value of a key stays
}

function embeddingCacheMiddleware(options: {
  readonly store: ModelCacheStore;
}): EmbeddingModelV4Middleware;

type RerankingModelMiddleware = {
  readonly specificationVersion: 'v4';
  overrideProvider?: (options: { model: RerankingModelV4 }) => string;
  overrideModelId?: (options: { model: RerankingModelV4 }) => string;
  transformParams?: (options: {
    params: RerankingModelV4CallOptions;
    model: RerankingModelV4;
  }) => PromiseLike<RerankingModelV4CallOptions>;
  wrapRerank?: (options: {
    doRerank: () => PromiseLike<RerankingModelV4Result>;
    params: RerankingModelV4CallOptions;
    model: RerankingModelV4;
  }) => PromiseLike<RerankingModelV4Result>;
};
// The options of each wrap function, over its model and middleware types.
type WrapOptions<Model, Middleware> = {
  readonly model: Model;
  readonly middleware: Middleware | readonly Middleware[];
  readonly modelId?: string;
  readonly providerId?: string;
};
function wrapRerankingModel(
  options: WrapOptions<RerankingModelV4, RerankingModelMiddleware>,
): RerankingModelV4;
// For pointwise rerankers only.
function rerankingCacheMiddleware(options: {
  readonly store: ModelCacheStore;
}): RerankingModelMiddleware;

type LanguageModelCacheHit =
  | {
      readonly type: 'generate';
      readonly result: Omit<LanguageModelV4GenerateResult, 'request'>;
    }
  | {
      readonly type: 'stream';
      readonly parts: readonly LanguageModelV4StreamPart[];
    };
function cacheMiddleware(options: {
  readonly store: ModelCacheStore;
  readonly onHit?: (hit: LanguageModelCacheHit) => void; // once for each call that the store answers
}): LanguageModelV4Middleware;

function defaultRerankingSettingsMiddleware(options: {
  readonly settings: Partial<
    Pick<RerankingModelV4CallOptions, 'topN' | 'headers' | 'providerOptions'>
  >;
}): RerankingModelMiddleware;

// The same shape for each model type: DecisionModelMiddleware with wrapDecide,
// ExtractionModelMiddleware with wrapExtract, SpeechModelMiddleware and
// TranscriptionModelMiddleware with wrapGenerate.
type DecisionModelMiddleware = {
  readonly specificationVersion: 'v4';
  overrideProvider?: (options: {
    model: Experimental_DecisionModelV4;
  }) => string;
  overrideModelId?: (options: {
    model: Experimental_DecisionModelV4;
  }) => string;
  transformParams?: (options: {
    params: Experimental_DecisionModelV4CallOptions;
    model: Experimental_DecisionModelV4;
  }) => PromiseLike<Experimental_DecisionModelV4CallOptions>;
  wrapDecide?: (options: {
    doDecide: () => PromiseLike<Experimental_DecisionModelV4Result>;
    params: Experimental_DecisionModelV4CallOptions;
    model: Experimental_DecisionModelV4;
  }) => PromiseLike<Experimental_DecisionModelV4Result>;
};
// wrapExtractionModel, wrapSpeechModel and wrapTranscriptionModel take
// WrapOptions over their model and middleware types.
function wrapDecisionModel(
  options: WrapOptions<Experimental_DecisionModelV4, DecisionModelMiddleware>,
): Experimental_DecisionModelV4;

// Request batching (the wrap of the call).
function decisionBatchingMiddleware(): DecisionModelMiddleware;
// Within maxEmbeddingsPerCall and the byte budget of the model.
function embeddingBatchingMiddleware(): EmbeddingModelV4Middleware;
// For pointwise rerankers only.
function rerankingBatchingMiddleware(): RerankingModelMiddleware;

// Request coalescing: an equal call in progress is shared.
function coalescingMiddleware(): LanguageModelV4Middleware;
function imageCoalescingMiddleware(): ImageModelV4Middleware;
function speechCoalescingMiddleware(): SpeechModelMiddleware;
function transcriptionCoalescingMiddleware(): TranscriptionModelMiddleware;

// Image telemetry: the image hooks of the host's integrations, around each
// image model call. Telemetry and TelemetryOptions are those of ai.
type ImageTelemetry = Pick<Telemetry, 'onError'> & {
  onImageModelCallStart?(
    event: ImageModelCallStartEvent,
  ): PromiseLike<void> | void;
  onImageModelCallEnd?(event: ImageModelCallEndEvent): PromiseLike<void> | void;
};
// The fields that both events have.
type ImageModelCallEventBase = {
  readonly callId: string; // new for each model call
  readonly operationId: 'ai.generateImage.doGenerate';
  readonly provider: string;
  readonly modelId: string;
  readonly functionId: string | undefined;
  readonly recordInputs: boolean;
  readonly recordOutputs: boolean;
};
type ImageModelCallStartEvent = ImageModelCallEventBase & {
  readonly prompt: string | undefined; // undefined without recordInputs
  readonly n: number;
  readonly size: `${number}x${number}` | undefined;
  readonly aspectRatio: `${number}:${number}` | undefined;
  readonly seed: number | undefined;
  readonly files: readonly ImageModelCallFile[]; // empty without recordInputs
  readonly mask: boolean;
  readonly headers: Record<string, string | undefined> | undefined;
  readonly providerOptions: SharedV4ProviderOptions; // {} without recordInputs
};
type ImageModelCallFile =
  | { readonly type: 'file'; readonly mediaType: string }
  | { readonly type: 'url'; readonly url: string };
type ImageModelCallEndEvent = ImageModelCallEventBase & {
  readonly images: readonly ImageMetadata[];
  readonly usage: ImageModelV4Usage | undefined;
  readonly warnings: SharedV4Warning[];
  // undefined without recordInputs or recordOutputs
  readonly providerMetadata: ImageModelV4ProviderMetadata | undefined;
  readonly response: {
    timestamp: Date;
    modelId: string;
    headers: Record<string, string> | undefined;
  };
};
type ImageMetadata = {
  readonly byteLength: number;
  readonly mediaType: string;
};
type ImageTelemetryOptions = Pick<
  TelemetryOptions,
  'isEnabled' | 'recordInputs' | 'recordOutputs' | 'functionId'
> & {
  readonly integrations: ImageTelemetry | readonly ImageTelemetry[];
};
function imageTelemetryMiddleware(
  options: ImageTelemetryOptions,
): ImageModelV4Middleware;

// One key for each call; a byte input is keyed by its sha256.
function decisionCacheMiddleware(options: {
  readonly store: ModelCacheStore;
}): DecisionModelMiddleware;
function imageCacheMiddleware(options: {
  readonly store: ModelCacheStore;
}): ImageModelV4Middleware;
function speechCacheMiddleware(options: {
  readonly store: ModelCacheStore;
}): SpeechModelMiddleware;
function transcriptionCacheMiddleware(options: {
  readonly store: ModelCacheStore;
}): TranscriptionModelMiddleware;

// Each takes the call options of its model type, without the input and the signal.
function defaultDecisionSettingsMiddleware(options: {
  readonly settings: Partial<
    Pick<
      Experimental_DecisionModelV4CallOptions,
      'maxOutputTokens' | 'reasoning' | 'headers' | 'providerOptions'
    >
  >;
}): DecisionModelMiddleware;
function defaultExtractionSettingsMiddleware(
  options,
): ExtractionModelMiddleware;
function defaultImageSettingsMiddleware(options): ImageModelV4Middleware;
function defaultSpeechSettingsMiddleware(options): SpeechModelMiddleware;
function defaultTranscriptionSettingsMiddleware(
  options,
): TranscriptionModelMiddleware;

// Each takes the settings of the default middleware of its model type, at least one.
type OverrideSettings<Settings> = {
  [Key in keyof Settings]-?: Required<Pick<Settings, Key>> & Partial<Settings>;
}[keyof Settings];
function overrideSettingsMiddleware(options: {
  readonly settings: OverrideSettings<
    Pick<
      LanguageModelV4CallOptions,
      | 'maxOutputTokens'
      | 'temperature'
      | 'stopSequences'
      | 'topP'
      | 'topK'
      | 'presencePenalty'
      | 'frequencyPenalty'
      | 'responseFormat'
      | 'seed'
      | 'tools'
      | 'toolChoice'
      | 'headers'
      | 'providerOptions'
    >
  >;
}): LanguageModelV4Middleware;
function overrideEmbeddingSettingsMiddleware(
  options,
): EmbeddingModelV4Middleware;
function overrideRerankingSettingsMiddleware(options): RerankingModelMiddleware;
function overrideDecisionSettingsMiddleware(options): DecisionModelMiddleware;
function overrideExtractionSettingsMiddleware(
  options,
): ExtractionModelMiddleware;
function overrideImageSettingsMiddleware(options): ImageModelV4Middleware;
function overrideSpeechSettingsMiddleware(options): SpeechModelMiddleware;
function overrideTranscriptionSettingsMiddleware(
  options,
): TranscriptionModelMiddleware;

// Input shaping (transformParams).
function embeddingInstructionMiddleware(options: {
  readonly instruction: string;
}): EmbeddingModelV4Middleware;
function rerankingInstructionMiddleware(options: {
  readonly instruction: string;
}): RerankingModelMiddleware;
function embeddingTruncationMiddleware(options: {
  readonly maxGraphemes: number;
}): EmbeddingModelV4Middleware;
function rerankingTruncationMiddleware(options: {
  readonly maxGraphemes: number;
}): RerankingModelMiddleware;
function decisionTruncationMiddleware(options: {
  readonly maxGraphemes: number;
}): DecisionModelMiddleware;
type RequestSplitLimits =
  | {
      readonly maxInputBytesPerCall: number;
      readonly maxDocumentsPerCall?: number;
    }
  | {
      readonly maxDocumentsPerCall: number;
      readonly maxInputBytesPerCall?: number;
    };
// For pointwise rerankers only.
function rerankingRequestSplitMiddleware(
  limits: RequestSplitLimits,
): RerankingModelMiddleware;
function jsonInstructionMiddleware(): LanguageModelV4Middleware;
type SystemMessage = Extract<LanguageModelV4Message, { role: 'system' }>;
function instructionMiddleware(options: {
  readonly instructions:
    string | SystemMessage | readonly [SystemMessage, ...SystemMessage[]];
}): LanguageModelV4Middleware;

// Output shaping (the wrap of the call).
function embeddingValidationMiddleware(): EmbeddingModelV4Middleware;
function rerankingValidationMiddleware(): RerankingModelMiddleware;
function embeddingNormalizationMiddleware(): EmbeddingModelV4Middleware;
function generateFromStreamMiddleware(): LanguageModelV4Middleware;

// Attempt timeouts (the wrap of the call). Each takes the same options.
type AttemptTimeoutOptions = {
  readonly milliseconds: number; // the time of one attempt
  readonly clock: Clock; // @zukhruf/async: globalThis, or a fake clock
};
function timeoutMiddleware(
  options: AttemptTimeoutOptions,
): LanguageModelV4Middleware;
function embeddingTimeoutMiddleware(
  options: AttemptTimeoutOptions,
): EmbeddingModelV4Middleware;
function rerankingTimeoutMiddleware(
  options: AttemptTimeoutOptions,
): RerankingModelMiddleware;
function decisionTimeoutMiddleware(
  options: AttemptTimeoutOptions,
): DecisionModelMiddleware;
function imageTimeoutMiddleware(
  options: AttemptTimeoutOptions,
): ImageModelV4Middleware;
function speechTimeoutMiddleware(
  options: AttemptTimeoutOptions,
): SpeechModelMiddleware;
function transcriptionTimeoutMiddleware(
  options: AttemptTimeoutOptions,
): TranscriptionModelMiddleware;

// Error translation (the wrap of a language call).
type ErrorTranslationOptions = {
  translate(error: unknown): unknown; // the error the caller gets instead
};
function errorTranslationMiddleware(
  input: ErrorTranslationOptions,
): LanguageModelV4Middleware;

// Empty responses (the wrap of a language call): no content and the finish
// reason error or other give a retryable APICallError.
function emptyResponseMiddleware(): LanguageModelV4Middleware;

// Rate limits (the wrap of the call). Each takes the same options. RateLimiter
// is @zukhruf/async's, which SemaphoreSlim, TokenBucketRateLimiter and
// SlidingWindowRateLimiter implement.
type RateLimitOptions = { readonly limiter: RateLimiter };
function rateLimitMiddleware(
  options: RateLimitOptions,
): LanguageModelV4Middleware;
function embeddingRateLimitMiddleware(
  options: RateLimitOptions,
): EmbeddingModelV4Middleware;
function rerankingRateLimitMiddleware(
  options: RateLimitOptions,
): RerankingModelMiddleware;
function decisionRateLimitMiddleware(
  options: RateLimitOptions,
): DecisionModelMiddleware;
function imageRateLimitMiddleware(
  options: RateLimitOptions,
): ImageModelV4Middleware;
function speechRateLimitMiddleware(
  options: RateLimitOptions,
): SpeechModelMiddleware;
function transcriptionRateLimitMiddleware(
  options: RateLimitOptions,
): TranscriptionModelMiddleware;

// Fallbacks (the wrap of the call). Each takes the options over its model type.
type FallbackCooldown = {
  readonly failures: number; // failures in a row before a model is skipped
  readonly milliseconds: number; // the time it is skipped for
  readonly clock: Pick<Clock, 'performance'>; // @zukhruf/async: globalThis, or a fake clock
};
type FallbackOptions<Model> = {
  readonly models: readonly [Model, ...Model[]]; // tried after the wrapped one, in order
  readonly cooldown?: FallbackCooldown;
};
function fallbackMiddleware(
  options: FallbackOptions<LanguageModelV4>,
): LanguageModelV4Middleware;
function decisionFallbackMiddleware(
  options: FallbackOptions<Experimental_DecisionModelV4>,
): DecisionModelMiddleware;
function imageFallbackMiddleware(
  options: FallbackOptions<ImageModelV4>,
): ImageModelV4Middleware;
function speechFallbackMiddleware(
  options: FallbackOptions<SpeechModelV4>,
): SpeechModelMiddleware;
function transcriptionFallbackMiddleware(
  options: FallbackOptions<TranscriptionModelV4>,
): TranscriptionModelMiddleware;

// Usage budgets (the wrap of the call). One budget serves every model of a run.
// Each limit is an integer of 0 or more.
type UsageLimits =
  | { readonly maxCalls: number }
  | { readonly maxTokens: number }
  | { readonly maxCalls: number; readonly maxTokens: number };
class UsageBudget {
  constructor(limits: UsageLimits);
  get calls(): number; // the calls that started, each retry too
  get tokens(): number; // the tokens that the answered calls reported
  get remainingCalls(): number; // Infinity with no maxCalls
  get remainingTokens(): number; // at least 0; Infinity with no maxTokens
}
class BudgetExceededError extends Error {
  readonly name: 'BudgetExceededError';
  readonly budget: UsageBudget; // the budget that refused the call
  constructor(
    budget: UsageBudget,
    limit: {
      readonly unit: 'calls' | 'tokens';
      readonly allowed: number;
      readonly spent: number;
    },
  );
}
type BudgetOptions = { readonly budget: UsageBudget };
function budgetMiddleware(options: BudgetOptions): LanguageModelV4Middleware;
function embeddingBudgetMiddleware(
  options: BudgetOptions,
): EmbeddingModelV4Middleware;
function rerankingBudgetMiddleware(
  options: BudgetOptions,
): RerankingModelMiddleware;
function decisionBudgetMiddleware(
  options: BudgetOptions,
): DecisionModelMiddleware;
function imageBudgetMiddleware(options: BudgetOptions): ImageModelV4Middleware;
function speechBudgetMiddleware(options: BudgetOptions): SpeechModelMiddleware;
function transcriptionBudgetMiddleware(
  options: BudgetOptions,
): TranscriptionModelMiddleware;

// Unavailable models (a model the host cannot build). Every call rejects with a
// fresh error() before any request; building one calls nothing.
type UnavailableModelOptions = {
  readonly provider: string;
  readonly modelId: string;
  error(): Error; // called once for each call
};
function unavailableLanguageModel(
  options: UnavailableModelOptions,
): LanguageModelV4; // supportedUrls {}
function unavailableEmbeddingModel(
  options: UnavailableModelOptions,
): EmbeddingModelV4; // maxEmbeddingsPerCall undefined, supportsParallelCalls true
function unavailableRerankingModel(
  options: UnavailableModelOptions,
): RerankingModelV4;
function unavailableDecisionModel(
  options: UnavailableModelOptions,
): Experimental_DecisionModelV4; // every question type
function unavailableImageModel(options: UnavailableModelOptions): ImageModelV4; // maxImagesPerCall undefined
function unavailableSpeechModel(
  options: UnavailableModelOptions,
): SpeechModelV4;
function unavailableTranscriptionModel(
  options: UnavailableModelOptions,
): TranscriptionModelV4; // with doGenerateFromUrl and doStream

// @zukhruf/model-middleware/opentelemetry (needs @opentelemetry/api ^1.10.0)
// One 'generate_content {model}' CLIENT span for each image model call.
type ImageOpenTelemetryOptions = {
  readonly tracer?: Tracer; // default trace.getTracer('@zukhruf/model-middleware')
  readonly recordInputs?: boolean; // default false
  readonly recordOutputs?: boolean; // default false
};
function imageOpenTelemetryMiddleware(
  options?: ImageOpenTelemetryOptions,
): ImageModelV4Middleware;

// @zukhruf/model-middleware/calls
type EmbedEachResult =
  | { readonly status: 'fulfilled'; readonly embedding: number[] }
  | { readonly status: 'rejected'; readonly reason: unknown }; // the 400 of the text

// One result for each value, in the order of the values.
function embedEach(
  options: Omit<Parameters<typeof embedMany>[0], 'values'> & {
    values: readonly string[];
  },
): Promise<readonly EmbedEachResult[]>;

type RankedDocument = RerankResult<string>['ranking'][number]; // ai

interface RerankEachResult {
  readonly ranking: RankedDocument[]; // the accepted documents by score
  readonly rejected: readonly {
    readonly index: number; // in documents
    readonly reason: unknown; // the 400 of the document
  }[];
}

// For pointwise rerankers only.
function rerankEach(
  options: Omit<Parameters<typeof rerank<string>>[0], 'documents' | 'topN'> & {
    documents: readonly string[];
  },
): Promise<RerankEachResult>;

type ModelCallFailure =
  | { readonly kind: 'not-configured' }
  | { readonly kind: 'no-such-model'; readonly modelId: string }
  // 400 or more; undefined for an error inside a stream with no status, or in the body of a 2xx answer
  | { readonly kind: 'refused'; readonly statusCode: number | undefined }
  | { readonly kind: 'no-answer' };

class ModelCallError extends Error {
  readonly name: 'ModelCallError';
  readonly failure: ModelCallFailure;
  constructor(failure: ModelCallFailure, words: string); // writes the message from both
}

// Outside the call: throw modelCallError(error) ?? error
function modelCallError(error: unknown): ModelCallError | undefined;
```

The model types are those of `@ai-sdk/provider`.

## Documentation

- [ADR 0001](./docs/adr/0001-the-cache-is-its-own-package-after-dotnets-caching-embedding-generator.md): the cache is its own package, after .NET's caching embedding generator (superseded by ADR 0007).
- [ADR 0002](./docs/adr/0002-the-cache-is-a-middleware-that-calls-the-model-for-the-misses-only.md): the cache is a middleware that calls the model for the misses only.
- [ADR 0003](./docs/adr/0003-the-key-is-the-sha256-of-the-provider-the-model-id-the-provider-options-and-the-text.md): the key is the sha256 of the provider, the model id, the provider options and the text (superseded in part by ADR 0008).
- [ADR 0004](./docs/adr/0004-a-hit-gives-the-numbers-that-the-model-gave.md): a hit gives the numbers that the model gave.
- [ADR 0005](./docs/adr/0005-a-store-has-get-and-set-and-three-stores-ship.md): a store has `get` and `set`, and three stores ship (superseded by root ADR 0016).
- [ADR 0006](./docs/adr/0006-a-store-checks-its-table-when-it-opens-and-the-host-applies-the-declaration-that-the-store-exports.md): a store checks its table when it opens, and the host applies the declaration that the store exports (superseded by root ADR 0016).
- [ADR 0007](./docs/adr/0007-the-package-holds-every-decorator-of-an-ai-sdk-model-and-is-zukhruf-model-middleware.md): the package holds every decorator of an AI SDK model, and is `@zukhruf/model-middleware`.
- [ADR 0008](./docs/adr/0008-one-store-of-bytes-serves-every-middleware-and-the-key-is-the-sha256-of-the-kind-the-format-the-model-and-the-input.md): one store of bytes serves every middleware, and the key is the sha256 of the kind, the format, the model and the input.
- [ADR 0009](./docs/adr/0009-a-reranking-model-is-wrapped-with-wrap-reranking-model-whose-middleware-has-the-members-of-the-embedding-middleware.md): a reranking model is wrapped with `wrapRerankingModel`, whose middleware has the members of the embedding middleware (superseded in part by ADR 0014).
- [ADR 0010](./docs/adr/0010-the-rerank-cache-keeps-one-score-for-each-query-and-document-and-serves-pointwise-rerankers-only.md): the rerank cache keeps one score for each query and document, and serves pointwise rerankers only.
- [ADR 0011](./docs/adr/0011-the-language-model-cache-keys-the-params-without-the-signal-and-the-headers-and-keeps-only-a-finished-stream.md): the language-model cache keys the params without the signal and the headers, and keeps only a finished stream.
- [ADR 0012](./docs/adr/0012-coalescing-decision-model-moves-here-from-relevance-filtering.md): the coalescing decision model moves here from relevance-filtering (superseded by ADR 0013).
- [ADR 0013](./docs/adr/0013-the-package-wraps-the-models-that-the-ai-sdk-cannot-wrap-and-gives-each-model-type-its-default-settings.md): the package wraps the models that the AI SDK cannot wrap, and gives each model type its default settings (superseded in part by ADR 0016).
- [ADR 0014](./docs/adr/0014-input-and-output-shaping-are-middlewares-of-one-call-and-embed-many-splits-an-embedding-request-itself.md): input and output shaping are middlewares of one call, and `embedMany` splits an embedding request itself.
- [ADR 0015](./docs/adr/0015-a-timeout-middleware-bounds-one-attempt-and-rejects-with-a-retryable-408.md): a timeout middleware bounds one attempt, and rejects with a retryable 408.
- [ADR 0016](./docs/adr/0016-a-batching-middleware-keeps-its-window-in-dataloader-and-lets-each-caller-leave-on-its-own-signal.md): a batching middleware keeps its window in `dataloader`, and lets each caller leave on its own signal.
- [ADR 0017](./docs/adr/0017-a-rate-limit-middleware-takes-any-rate-limiter-and-holds-its-permit-for-one-attempt.md): a rate-limit middleware takes any rate limiter, and holds its permit for one attempt.
- [ADR 0018](./docs/adr/0018-a-fallback-middleware-tries-the-next-model-when-an-attempt-fails-before-it-answers.md): a fallback middleware tries the next model when an attempt fails before it answers.
- [ADR 0019](./docs/adr/0019-a-usage-budget-refuses-a-call-once-it-is-spent-and-charges-each-call-after-it.md): a usage budget refuses a call once it is spent, and charges each call after it.
- [ADR 0020](./docs/adr/0020-the-call-layer-gives-one-result-per-text-and-isolates-the-texts-a-model-refuses.md): the call layer gives one result for each text, and isolates the texts that a model refuses.
- [ADR 0021](./docs/adr/0021-every-model-kind-has-an-exact-cache-and-a-byte-input-is-keyed-by-its-sha256.md): every model kind has an exact cache, and a byte input is keyed by its sha256.
- [ADR 0022](./docs/adr/0022-the-embedding-and-reranking-models-batch-the-calls-of-one-window-into-one-model-call.md): the embedding and the reranking models batch the calls of one window into one model call.
- [ADR 0023](./docs/adr/0023-an-unavailable-model-rejects-every-call-before-any-request.md): an unavailable model rejects every call before any request.
- [ADR 0024](./docs/adr/0024-an-error-translation-middleware-maps-a-rejection-and-an-error-part-of-a-language-call.md): an error-translation middleware maps a rejection and an error part of a language call.
- [ADR 0025](./docs/adr/0025-equal-calls-to-a-model-share-one-call-through-single-flights-memory-store.md): equal calls to a model share one call through single-flight's memory store.
- [ADR 0026](./docs/adr/0026-image-calls-are-traced-by-two-decorators-hooks-at-the-root-and-an-opentelemetry-span-at-a-subpath.md): image calls are traced by two decorators, hooks at the root and an OpenTelemetry span at a subpath.
- [ADR 0027](./docs/adr/0027-an-empty-response-middleware-turns-an-empty-error-or-other-finish-into-a-retryable-error.md): an empty-response middleware turns an empty `error` or `other` finish into a retryable error.
- [ADR 0028](./docs/adr/0028-an-instruction-middleware-puts-its-system-messages-first-in-every-language-call.md): an instruction middleware puts its system messages first in every language call
- [ADR 0029](./docs/adr/0029-an-override-settings-middleware-merges-the-call-under-its-settings.md): an override settings middleware merges the call under its settings
- [ADR 0030](./docs/adr/0030-a-failed-model-call-is-one-owned-error-with-a-kind-that-the-caller-makes-outside-the-call.md): a failed model call is one owned error with a kind, that the caller makes outside the call
- [Copied code](./docs/copied-code.md): the test helpers that another place also has, and the merge, the split and the fold copied from the AI SDK.

## Why not an npm package

Checked on 2026-11-19 and again on 2026-12-13: npm has no cache middleware for the models of the AI SDK. LangChain's `CacheBackedEmbeddings` decorates LangChain's own `Embeddings`, not an AI SDK model, and the AI SDK's caching guide gives a language-model middleware over Redis as an example, not a package.
