import type {
  EmbeddingModelV4Middleware,
  ImageModelV4Middleware,
  LanguageModelV4Middleware,
  LanguageModelV4StreamPart,
} from '@ai-sdk/provider';

import type { RateLimiter } from '@zukhruf/async';

import type { DecisionModelMiddleware } from './decision.ts';
import type { RerankingModelMiddleware } from './reranking.ts';
import type { SpeechModelMiddleware } from './speech.ts';
import type { TranscriptionModelMiddleware } from './transcription.ts';

/** The options of each rate-limit middleware. */
export type RateLimitOptions = {
  /** The limiter of the server; models that one server serves share one. */
  readonly limiter: RateLimiter;
};

/**
 * Calls the model with a permit of the limiter, taken with the call's own
 * signal, and gives the permit back when the call settles. A retry of the AI
 * SDK goes through the middleware again, so each attempt takes its own permit.
 */
async function permitted<Result>(
  { limiter }: RateLimitOptions,
  { abortSignal }: { readonly abortSignal?: AbortSignal | undefined },
  call: () => PromiseLike<Result>,
): Promise<Result> {
  using _permit = await limiter.acquire({ signal: abortSignal });
  return await call();
}

/**
 * Limits the calls of a language model: a `doGenerate` call holds its permit
 * until it settles, and a `doStream` call until its stream finishes, errors
 * or is cancelled, as .NET's `RateLimitingChatClient` holds its lease until
 * the enumeration ends.
 */
export function rateLimitMiddleware(
  options: RateLimitOptions,
): LanguageModelV4Middleware {
  return {
    specificationVersion: 'v4',
    wrapGenerate: ({ doGenerate, params }) =>
      permitted(options, params, doGenerate),
    async wrapStream({ doStream, params }) {
      using held = new DisposableStack();
      held.use(await options.limiter.acquire({ signal: params.abortSignal }));
      const { stream, ...result } = await doStream();
      // The stream holds the permit from here: a stream ends with flush, or
      // with cancel when the model's stream errors or the reader cancels.
      const permit = held.move();
      const release = () => permit.dispose();
      return {
        ...result,
        stream: stream.pipeThrough(
          new TransformStream<
            LanguageModelV4StreamPart,
            LanguageModelV4StreamPart
          >({ flush: release, cancel: release }),
        ),
      };
    },
  };
}

/** Limits the calls of an embedding model: one permit for each `doEmbed` call. */
export function embeddingRateLimitMiddleware(
  options: RateLimitOptions,
): EmbeddingModelV4Middleware {
  return {
    specificationVersion: 'v4',
    wrapEmbed: ({ doEmbed, params }) => permitted(options, params, doEmbed),
  };
}

/** Limits the calls of a reranking model: one permit for each `doRerank` call. */
export function rerankingRateLimitMiddleware(
  options: RateLimitOptions,
): RerankingModelMiddleware {
  return {
    specificationVersion: 'v4',
    wrapRerank: ({ doRerank, params }) => permitted(options, params, doRerank),
  };
}

/**
 * Limits the calls of a decision model: one permit for each `doDecide` call.
 * Put it after `decisionBatchingMiddleware`, next to the model, so that it
 * counts the merged calls that reach the server, not their callers.
 */
export function decisionRateLimitMiddleware(
  options: RateLimitOptions,
): DecisionModelMiddleware {
  return {
    specificationVersion: 'v4',
    wrapDecide: ({ doDecide, params }) => permitted(options, params, doDecide),
  };
}

/** Limits the calls of an image model: one permit for each `doGenerate` call. */
export function imageRateLimitMiddleware(
  options: RateLimitOptions,
): ImageModelV4Middleware {
  return {
    specificationVersion: 'v4',
    wrapGenerate: ({ doGenerate, params }) =>
      permitted(options, params, doGenerate),
  };
}

/** Limits the calls of a speech model: one permit for each `doGenerate` call. */
export function speechRateLimitMiddleware(
  options: RateLimitOptions,
): SpeechModelMiddleware {
  return {
    specificationVersion: 'v4',
    wrapGenerate: ({ doGenerate, params }) =>
      permitted(options, params, doGenerate),
  };
}

/**
 * Limits the calls of a transcription model: one permit for each `doGenerate`
 * call. The wrapped model has no `doGenerateFromUrl` and no `doStream`, as
 * each layer that wraps the call (ADR 0013).
 */
export function transcriptionRateLimitMiddleware(
  options: RateLimitOptions,
): TranscriptionModelMiddleware {
  return {
    specificationVersion: 'v4',
    wrapGenerate: ({ doGenerate, params }) =>
      permitted(options, params, doGenerate),
  };
}
