import type {
  Experimental_DecisionModelV4 as DecisionModel,
  Experimental_DecisionModelV4Question as DecisionQuestion,
  EmbeddingModelV4,
  ImageModelV4,
  LanguageModelV4,
  RerankingModelV4,
  SpeechModelV4,
  TranscriptionModelV4,
} from '@ai-sdk/provider';

/** The options of each unavailable model. */
export type UnavailableModelOptions = {
  readonly provider: string;
  readonly modelId: string;
  /**
   * The error of one call. It is called once for each call, so each call
   * rejects with a fresh error whose stack is the stack of that call.
   */
  error(): Error;
};

/**
 * A model method that rejects with a fresh `error()` when it is called, and
 * sends no request. An error that `error()` throws rejects the call too.
 */
function rejecting(options: UnavailableModelOptions): () => Promise<never> {
  return async () => {
    throw options.error();
  };
}

/**
 * A language model that cannot be built, such as one whose API key is
 * missing: every `doGenerate` and `doStream` rejects with `error()` before any
 * request (docs/adr/0023). It supports no URL, so the AI SDK gives it the
 * bytes of a file, as it gives them to every model, and a fallback model after
 * it gets them too.
 */
export function unavailableLanguageModel(
  options: UnavailableModelOptions,
): LanguageModelV4 {
  const reject = rejecting(options);
  return {
    specificationVersion: 'v4',
    provider: options.provider,
    modelId: options.modelId,
    supportedUrls: {},
    doGenerate: reject,
    doStream: reject,
  };
}

/**
 * An embedding model that cannot be built: every `doEmbed` rejects with
 * `error()` before any request (docs/adr/0023). It states no limit of values
 * for one call, so `embedMany` sends all its values in one call, which
 * rejects once; and its calls share nothing, so they may run in parallel.
 */
export function unavailableEmbeddingModel(
  options: UnavailableModelOptions,
): EmbeddingModelV4 {
  return {
    specificationVersion: 'v4',
    provider: options.provider,
    modelId: options.modelId,
    maxEmbeddingsPerCall: undefined,
    supportsParallelCalls: true,
    doEmbed: rejecting(options),
  };
}

/**
 * A reranking model that cannot be built: every `doRerank` rejects with
 * `error()` before any request (docs/adr/0023).
 */
export function unavailableRerankingModel(
  options: UnavailableModelOptions,
): RerankingModelV4 {
  return {
    specificationVersion: 'v4',
    provider: options.provider,
    modelId: options.modelId,
    doRerank: rejecting(options),
  };
}

/**
 * Each question type of a decision model. A record, so a type that a later
 * `@ai-sdk/provider` adds fails the type check until it is listed.
 */
const QUESTION_TYPES = Object.values({
  boolean: 'boolean',
  box: 'box',
  choice: 'choice',
  score: 'score',
} as const satisfies { [Type in DecisionQuestion['type']]: Type });

/**
 * A decision model that cannot be built: every `doDecide` rejects with
 * `error()` before any request (docs/adr/0023). It takes every question type,
 * so `experimental_decide` calls it and the caller gets `error()`, not a
 * refusal of the question type, and a fallback model after it is asked.
 */
export function unavailableDecisionModel(
  options: UnavailableModelOptions,
): DecisionModel {
  return {
    specificationVersion: 'v4',
    provider: options.provider,
    modelId: options.modelId,
    supportedQuestionTypes: QUESTION_TYPES,
    doDecide: rejecting(options),
  };
}

/**
 * An image model that cannot be built: every `doGenerate` rejects with
 * `error()` before any request (docs/adr/0023). It states no limit of images
 * for one call, so `generateImage` takes its default of one, which every
 * fallback model after it can take; and it states nothing of file or mask
 * inputs.
 */
export function unavailableImageModel(
  options: UnavailableModelOptions,
): ImageModelV4 {
  return {
    specificationVersion: 'v4',
    provider: options.provider,
    modelId: options.modelId,
    maxImagesPerCall: undefined,
    doGenerate: rejecting(options),
  };
}

/**
 * A speech model that cannot be built: every `doGenerate` rejects with
 * `error()` before any request (docs/adr/0023).
 */
export function unavailableSpeechModel(
  options: UnavailableModelOptions,
): SpeechModelV4 {
  return {
    specificationVersion: 'v4',
    provider: options.provider,
    modelId: options.modelId,
    doGenerate: rejecting(options),
  };
}

/**
 * A transcription model that cannot be built: every `doGenerate`,
 * `doGenerateFromUrl` and `doStream` rejects with `error()` before any
 * request (docs/adr/0023). It takes an audio URL itself, so `transcribe`
 * downloads nothing, and `streamTranscription` gets `error()`, not a refusal
 * of streaming.
 */
export function unavailableTranscriptionModel(
  options: UnavailableModelOptions,
): TranscriptionModelV4 {
  const reject = rejecting(options);
  return {
    specificationVersion: 'v4',
    provider: options.provider,
    modelId: options.modelId,
    doGenerate: reject,
    doGenerateFromUrl: reject,
    doStream: reject,
  };
}
