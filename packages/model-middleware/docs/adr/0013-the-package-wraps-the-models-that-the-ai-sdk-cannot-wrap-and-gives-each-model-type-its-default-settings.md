# The package wraps the models that the AI SDK cannot wrap, and gives each model type its default settings

Status: Accepted 2026-12-14 (backlog #8205). Supersedes [ADR 0012](./0012-coalescing-decision-model-moves-here-from-relevance-filtering.md) for the shape of the coalescing decision model.

Superseded in part on 2026-12-14 by [ADR 0016](./0016-a-batching-middleware-keeps-its-window-in-dataloader-and-lets-each-caller-leave-on-its-own-signal.md) (backlog #8256): `decisionCoalescingMiddleware` is now `decisionBatchingMiddleware`, with no alias, its window runs on npm `dataloader`, and its tests are `src/decision-batching.test.ts`. The behavior below stays. The text below keeps the names of its day.

Decision-makers: Ezz gave his go on the catalog of #8205 on 2026-12-14 (wave W1), with Q1 (image, speech and transcription enter now), Q2 (extraction joins the decision waves) and Q3 (`CoalescingDecisionModel` becomes `wrapDecisionModel` and `decisionCoalescingMiddleware`), on the condition that the package hand-rolls nothing that the AI SDK and its sibling packages maintain. The zukhruf session that built W1 chose the file layout, the transcription rule below and the tests.

`ai` 7.1.5 wraps a language, an embedding and an image model with middleware (`wrapLanguageModel`, `wrapEmbeddingModel`, `wrapImageModel`), and `@ai-sdk/provider` 4.0.40 has a middleware type for those three kinds only. A reranking, a decision, an extraction, a speech and a transcription model have no wrap and no middleware type: searched in the export maps of `ai`, `@ai-sdk/provider` and `@ai-sdk/provider-utils`, and in vercel/ai `main` (`gh search code`, with `wrapImageModel` as the control). vercel/ai #23491 asks for the speech and transcription wraps. The AI SDK ships default settings for a language model (`defaultSettingsMiddleware`) and an embedding model (`defaultEmbeddingSettingsMiddleware`) only. Both are `transformParams: mergeObjects(settings, params)`, and `ai` exports `mergeObjects` only through `ai/internal`, an entry that its own source calls internal and that only vercel/ai's own packages import.

ADR 0012 kept `CoalescingDecisionModel` a class, because "one decorator does not justify a second wrap function". The catalog of #8205 gives the decision model about ten middlewares, so the premise is gone.

## Decision

- `wrapDecisionModel`, `wrapExtractionModel`, `wrapSpeechModel` and `wrapTranscriptionModel` work as `wrapEmbeddingModel` of `ai` and `wrapRerankingModel` (ADR 0009): the first middleware transforms the params first, the last one sits next to the model, and `modelId` and `providerId` win over the overrides of each middleware. Their middleware types, `DecisionModelMiddleware`, `ExtractionModelMiddleware`, `SpeechModelMiddleware` and `TranscriptionModelMiddleware`, have the members of the AI SDK's: `specificationVersion: 'v4'`, `overrideProvider`, `overrideModelId`, `transformParams({ params, model })` and the wrap of the one call of the model type (`wrapDecide`, `wrapExtract`, `wrapGenerate`). The model types are `Experimental_DecisionModelV4`, `Experimental_ExtractionModelV4`, `SpeechModelV4` and `TranscriptionModelV4` of `@ai-sdk/provider`. A wrapped decision or extraction model keeps the question or field types of its model.
- The five wraps of the package share one composition, `wrapModel` in `src/wrap.ts`.
- A transcription middleware sees `doGenerate` only. A layer whose middleware transforms the params or wraps the call leaves out `doGenerateFromUrl`, so `transcribe` downloads the audio of a URL and calls `doGenerate`, as `transcription-model-v4.ts` tells a provider that cannot fetch a URL to do, and leaves out `doStream`, so `streamTranscription` refuses the model with `UnsupportedFunctionalityError` instead of streaming past the middleware. A layer that only names the model keeps both. A stream of live audio has other params (`TranscriptionModelV4StreamOptions`), and no host streams a transcription today.
- `defaultRerankingSettingsMiddleware`, `defaultDecisionSettingsMiddleware`, `defaultExtractionSettingsMiddleware`, `defaultImageSettingsMiddleware`, `defaultSpeechSettingsMiddleware` and `defaultTranscriptionSettingsMiddleware` take `{ settings }`, the call options of the model type without its input and its signal, and merge them under each call with the rules of `mergeObjects` of `ai` 7.1.5 (`src/util/merge-objects.ts`), which `src/merge-objects.ts` copies and cites. The image settings leave out `n`, because `generateImage` gives every call its own. The decision and extraction settings type `reasoning` (vercel/ai #26031: the language settings leave it out).
- `decisionCoalescingMiddleware()` replaces `CoalescingDecisionModel`, with no alias, and with the behavior of ADR 0012: one window for each macrotask, calls with an equal text state and equal other options merge, an abort rejects only its caller, only the first caller gets the usage, an error rejects every caller of the merged call, and a refusal fails only the caller of its question. Calls to two models never merge, even when one middleware object wraps both.
- The root keeps its runtime dependencies: `@ai-sdk/provider` (types only), `@zukhruf/schema-drift` and `@zukhruf/sql`. No W1 export imports `@ai-sdk/provider-utils`.

## Considered Options

- **Import `mergeObjects` from `ai/internal`.** It makes `ai` a runtime dependency of the root, which ADR 0007 keeps free of it, through an entry that `ai` keeps for its own packages and may change in a patch release.
- **A transcription middleware with `wrapStream`, as a language middleware has.** A stream takes other params than `doGenerate`, so a `transformParams` for both needs two param types under one member, and a default for `doGenerate` would not reach the stream. No host streams a transcription.
- **Keep `CoalescingDecisionModel` a class beside `wrapDecisionModel`.** Two ways to decorate one model type, and the class could not sit between other decision middlewares.

## Consequences

- When the AI SDK ships a wrap or a default-settings middleware for a model type, this package's one for that model type is deleted and the hosts move (as ADR 0009 says for the reranking wrap). A fix of `mergeObjects` in `ai` goes into `src/merge-objects.ts` (docs/copied-code.md).
- relevance-filtering moves its README, recipe and CONTEXT.md to the middleware in the same change. context-compiler moves after the release, with an item in its own backlog.
- A host that streams a transcription through a middleware needs a stream member first; that is a new decision.

## Confirmation

- `src/wrap.test.ts`: for each wrap, under the real `experimental_decide`, `experimental_extract`, `generateSpeech`, `transcribe` and `rerank`, the first middleware transforms first, each wrap gets the params of its own transform, and the last middleware sits next to the model; the names come from the options, else the middleware, else the model; a transcription layer that transforms leaves out the URL call and the stream.
- `src/default-settings.test.ts`: for each default-settings middleware, a call setting wins, a default fills a setting that the call leaves out, provider options merge at every depth with an array or a null of the call replacing the default, and headers merge.
- `src/decision-coalescing.test.ts`: the tests of ADR 0012, through `wrapDecisionModel`, and one middleware over two models.
- Leaders: `wrapEmbeddingModel`, `wrapImageModel`, `defaultSettingsMiddleware`, `defaultEmbeddingSettingsMiddleware` and `mergeObjects` of `ai` 7.1.5; .NET `Microsoft.Extensions.AI` `ConfigureOptions*` decorators for each client type.
