import {
  APICallError,
  type EmbeddingModelV4Middleware,
  type ImageModelV4Middleware,
  type LanguageModelV4Middleware,
} from '@ai-sdk/provider';

import { type Clock, timeout, untilAborted } from '@zukhruf/async';

import type { DecisionModelMiddleware } from './decision.ts';
import type { RerankingModelMiddleware } from './reranking.ts';
import type { SpeechModelMiddleware } from './speech.ts';
import type { TranscriptionModelMiddleware } from './transcription.ts';

/** The options of each timeout middleware. */
type AttemptTimeoutOptions = {
  /** The time that one attempt, one call of the model, may take. */
  readonly milliseconds: number;
  /** The clock that the time runs on: `globalThis` in production, a fake clock in a test. */
  readonly clock: Clock;
};

type CallOptions = {
  readonly abortSignal?: AbortSignal | undefined;
  readonly headers?: unknown;
};

/**
 * Calls the model once with a signal that also aborts after the time. At the
 * time it rejects with a retryable 408, also when the model does not listen
 * to the signal, so that the retry loop of the AI SDK tries again (ADR 0015).
 * An abort of the caller's signal rejects with the caller's reason.
 */
async function attempt<Params extends CallOptions, Result>(
  kind: string,
  model: { readonly modelId: string },
  params: Params,
  call: (abortSignal: AbortSignal) => PromiseLike<Result>,
  { milliseconds, clock }: AttemptTimeoutOptions,
): Promise<Result> {
  using limit = timeout(milliseconds, { clock });
  const signal =
    params.abortSignal === undefined
      ? limit.signal
      : AbortSignal.any([params.abortSignal, limit.signal]);
  try {
    return await untilAborted(Promise.resolve(call(signal)), signal);
  } catch (error) {
    if (!limit.signal.aborted || error !== limit.signal.reason) throw error;
    // The signal and the headers are not values of the request body.
    const { abortSignal, headers, ...requestBodyValues } = params;
    throw new APICallError({
      message: `The ${kind} model ${model.modelId} gave no answer within ${milliseconds} ms.`,
      // A middleware does not know the URL that the provider calls.
      url: '',
      requestBodyValues,
      statusCode: 408,
      isRetryable: true,
      cause: error,
    });
  }
}

/**
 * Bounds each attempt of a language model, as an attempt timeout: a
 * `doGenerate` call, and a `doStream` call until it gives its stream. A
 * stream that started is not cut; `timeout.chunkMs` of the AI SDK bounds its
 * chunks.
 */
export function timeoutMiddleware(
  options: AttemptTimeoutOptions,
): LanguageModelV4Middleware {
  return {
    specificationVersion: 'v4',
    wrapGenerate: ({ params, model }) =>
      attempt(
        'language',
        model,
        params,
        (abortSignal) => model.doGenerate({ ...params, abortSignal }),
        options,
      ),
    wrapStream: ({ params, model }) =>
      attempt(
        'language',
        model,
        params,
        (abortSignal) => model.doStream({ ...params, abortSignal }),
        options,
      ),
  };
}

/** Bounds each attempt of an embedding model: one `doEmbed` call. */
export function embeddingTimeoutMiddleware(
  options: AttemptTimeoutOptions,
): EmbeddingModelV4Middleware {
  return {
    specificationVersion: 'v4',
    wrapEmbed: ({ params, model }) =>
      attempt(
        'embedding',
        model,
        params,
        (abortSignal) => model.doEmbed({ ...params, abortSignal }),
        options,
      ),
  };
}

/** Bounds each attempt of a reranking model: one `doRerank` call. */
export function rerankingTimeoutMiddleware(
  options: AttemptTimeoutOptions,
): RerankingModelMiddleware {
  return {
    specificationVersion: 'v4',
    wrapRerank: ({ params, model }) =>
      attempt(
        'reranking',
        model,
        params,
        (abortSignal) => model.doRerank({ ...params, abortSignal }),
        options,
      ),
  };
}

/** Bounds each attempt of a decision model: one `doDecide` call. */
export function decisionTimeoutMiddleware(
  options: AttemptTimeoutOptions,
): DecisionModelMiddleware {
  return {
    specificationVersion: 'v4',
    wrapDecide: ({ params, model }) =>
      attempt(
        'decision',
        model,
        params,
        (abortSignal) => model.doDecide({ ...params, abortSignal }),
        options,
      ),
  };
}

/** Bounds each attempt of an image model: one `doGenerate` call. */
export function imageTimeoutMiddleware(
  options: AttemptTimeoutOptions,
): ImageModelV4Middleware {
  return {
    specificationVersion: 'v4',
    wrapGenerate: ({ params, model }) =>
      attempt(
        'image',
        model,
        params,
        (abortSignal) => model.doGenerate({ ...params, abortSignal }),
        options,
      ),
  };
}

/** Bounds each attempt of a speech model: one `doGenerate` call. */
export function speechTimeoutMiddleware(
  options: AttemptTimeoutOptions,
): SpeechModelMiddleware {
  return {
    specificationVersion: 'v4',
    wrapGenerate: ({ params, model }) =>
      attempt(
        'speech',
        model,
        params,
        (abortSignal) => model.doGenerate({ ...params, abortSignal }),
        options,
      ),
  };
}

/**
 * Bounds each attempt of a transcription model: one `doGenerate` call. The
 * wrapped model has no `doGenerateFromUrl` and no `doStream`, as each layer
 * that wraps the call (ADR 0013).
 */
export function transcriptionTimeoutMiddleware(
  options: AttemptTimeoutOptions,
): TranscriptionModelMiddleware {
  return {
    specificationVersion: 'v4',
    wrapGenerate: ({ params, model }) =>
      attempt(
        'transcription',
        model,
        params,
        (abortSignal) => model.doGenerate({ ...params, abortSignal }),
        options,
      ),
  };
}
