import {
  APICallError,
  type Experimental_DecisionModelV4 as DecisionModel,
  type ImageModelV4,
  type ImageModelV4Middleware,
  type LanguageModelV4,
  type LanguageModelV4Middleware,
  type LanguageModelV4StreamPart,
  type LanguageModelV4StreamResult,
  type SpeechModelV4,
  type TranscriptionModelV4,
} from '@ai-sdk/provider';

import type { Clock } from '@zukhruf/async';

import type { DecisionModelMiddleware } from './decision.ts';
import type { SpeechModelMiddleware } from './speech.ts';
import type { TranscriptionModelMiddleware } from './transcription.ts';

/**
 * After `failures` failures in a row, a model is skipped for `milliseconds`,
 * on the time of the clock. A cooldown has its clock: `globalThis` in
 * production, a fake clock in a test (root ADR 0004).
 */
export type FallbackCooldown = {
  readonly failures: number;
  readonly milliseconds: number;
  readonly clock: Pick<Clock, 'performance'>;
};

/** The options of each fallback middleware. */
export type FallbackOptions<Model> = {
  /** The models to try after the wrapped one, in order. */
  readonly models: readonly [Model, ...Model[]];
  readonly cooldown?: FallbackCooldown;
};

type CallOptions = {
  readonly abortSignal?: AbortSignal | undefined;
  readonly headers?: unknown;
};

/**
 * What the middleware knows of the failures of each model. A model that cools
 * down is skipped for the rest of its time.
 */
interface Health {
  /** The time left before the model is tried again; 0 when it may be tried. */
  coolingFor(model: object): number;
  failed(model: object): void;
  answered(model: object): void;
}

/** With no cooldown, every model is tried on every call. */
const ALWAYS_TRIED: Health = {
  coolingFor: () => 0,
  failed: () => {},
  answered: () => {},
};

class Cooling implements Health {
  readonly #cooldown: FallbackCooldown;
  readonly #failuresInARow = new Map<object, number>();
  readonly #until = new Map<object, number>();

  constructor(cooldown: FallbackCooldown) {
    if (!(Number.isInteger(cooldown.failures) && cooldown.failures > 0))
      throw new RangeError(
        `A cooldown's failures must be a positive integer, not ${cooldown.failures}`,
      );
    if (!(cooldown.milliseconds > 0 && Number.isFinite(cooldown.milliseconds)))
      throw new RangeError(
        `A cooldown's milliseconds must be a positive number, not ${cooldown.milliseconds}`,
      );
    this.#cooldown = cooldown;
  }

  coolingFor(model: object): number {
    const until = this.#until.get(model);
    if (until === undefined) return 0;
    const left = until - this.#cooldown.clock.performance.now();
    if (left > 0) return left;
    this.#until.delete(model);
    return 0;
  }

  failed(model: object): void {
    const failures = (this.#failuresInARow.get(model) ?? 0) + 1;
    if (failures < this.#cooldown.failures) {
      this.#failuresInARow.set(model, failures);
      return;
    }
    this.#failuresInARow.delete(model);
    this.#until.set(
      model,
      this.#cooldown.clock.performance.now() + this.#cooldown.milliseconds,
    );
  }

  answered(model: object): void {
    this.#failuresInARow.delete(model);
  }
}

/**
 * A request that is wrong as it was sent: the next model would refuse it too.
 * LiteLLM's router raises these without a fallback (`is_bad_request_without_fallback`).
 */
const BAD_REQUEST = new Set([400, 413, 422]);

function movesOn(error: unknown): boolean {
  return !(
    APICallError.isInstance(error) &&
    error.statusCode !== undefined &&
    BAD_REQUEST.has(error.statusCode)
  );
}

/**
 * The models of one fallback middleware, the wrapped one first, and the
 * health of each (ADR 0018).
 */
class Fallback<Model extends { readonly modelId: string }> {
  readonly #kind: string;
  readonly #models: readonly Model[];
  readonly #health: Health;

  constructor(kind: string, { models, cooldown }: FallbackOptions<Model>) {
    this.#kind = kind;
    this.#models = models;
    this.#health =
      cooldown === undefined ? ALWAYS_TRIED : new Cooling(cooldown);
  }

  /**
   * Tries the wrapped model through the rest of its own middleware with
   * `first`, then each fallback model that does not cool down with `next`,
   * which calls it with the same params through its own wrap, and gives the
   * first answer. A failure moves to the next model, unless the caller's
   * signal aborted, which rejects with the caller's reason, or the request is
   * bad as sent, which rejects at once. When the last model fails, the call
   * rejects with its failure. When every model cools down, no model is
   * called, and the call rejects with a retryable 503 whose `retry-after-ms`
   * is the time until the first model may be tried again.
   */
  async answer<Result>(
    wrapped: Model,
    params: CallOptions,
    first: () => PromiseLike<Result>,
    next: (model: Model) => PromiseLike<Result>,
  ): Promise<Result> {
    const attempts = [
      { model: wrapped, call: first },
      ...this.#models.map((model) => ({ model, call: () => next(model) })),
    ];
    let last: { readonly failure: unknown } | undefined;
    for (const { model, call } of attempts) {
      if (this.#health.coolingFor(model) > 0) continue;
      try {
        const result = await call();
        this.#health.answered(model);
        return result;
      } catch (error) {
        params.abortSignal?.throwIfAborted();
        if (!movesOn(error)) throw error;
        this.#health.failed(model);
        last = { failure: error };
      }
    }
    if (last !== undefined) throw last.failure;
    const left = Math.ceil(
      Math.min(...attempts.map(({ model }) => this.#health.coolingFor(model))),
    );
    // The signal and the headers are not values of the request body.
    const { abortSignal, headers, ...requestBodyValues } = params;
    throw new APICallError({
      message: `Every ${this.#kind} model cools down after its failures: ${attempts.map(({ model }) => model.modelId).join(', ')}. The first is tried again in ${left} ms.`,
      // A middleware does not know the URL that the provider calls.
      url: '',
      requestBodyValues,
      statusCode: 503,
      responseHeaders: { 'retry-after-ms': String(left) },
      isRetryable: true,
    });
  }
}

/**
 * Names the model that answered in `response.modelId` when the provider left
 * it out, since the AI SDK would name the wrapped model.
 */
function named<
  Result extends { readonly response?: { readonly modelId?: string } },
>(result: Result, modelId: string): Result {
  return result.response?.modelId === undefined
    ? { ...result, response: { ...result.response, modelId } }
    : result;
}

/**
 * Reads a stream to its first part other than `stream-start`, the provider's
 * header of the request, and gives the stream again from its start. A stream
 * that errors there, or whose first part is an `error` part, is a failure of
 * the attempt; after that part, an error of the stream passes through
 * (.NET's `FailoverChatClient`: no failover once output is exposed). A
 * fallback model's stream gets a `response-metadata` part with its id before
 * that part, which a later part of the provider overrides.
 */
async function started(
  result: LanguageModelV4StreamResult,
  answeredBy: string | undefined,
): Promise<LanguageModelV4StreamResult> {
  const reader = result.stream.getReader();
  const head: LanguageModelV4StreamPart[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value.type === 'error') {
      await reader.cancel(value.error);
      throw value.error;
    }
    if (value.type === 'stream-start') {
      head.push(value);
      continue;
    }
    if (answeredBy !== undefined)
      head.push({ type: 'response-metadata', modelId: answeredBy });
    head.push(value);
    break;
  }
  return {
    ...result,
    stream: new ReadableStream<LanguageModelV4StreamPart>({
      start(controller) {
        for (const part of head) controller.enqueue(part);
      },
      async pull(controller) {
        const { done, value } = await reader.read();
        if (done) controller.close();
        else controller.enqueue(value);
      },
      cancel: (reason) => reader.cancel(reason),
    }),
  };
}

/**
 * Falls back from a language model to the next of `models` when an attempt
 * fails before it answers: a `doGenerate` call, or a `doStream` call until
 * its first part. A fallback model's result names it in `response.modelId`.
 */
export function fallbackMiddleware(
  options: FallbackOptions<LanguageModelV4>,
): LanguageModelV4Middleware {
  const fallback = new Fallback('language', options);
  return {
    specificationVersion: 'v4',
    wrapGenerate: ({ doGenerate, params, model }) =>
      fallback.answer(model, params, doGenerate, async (next) =>
        named(await next.doGenerate(params), next.modelId),
      ),
    wrapStream: ({ doStream, params, model }) =>
      fallback.answer(
        model,
        params,
        async () => started(await doStream(), undefined),
        async (next) => started(await next.doStream(params), next.modelId),
      ),
  };
}

/**
 * Falls back from a decision model to the next of `models` when a `doDecide`
 * call fails. A fallback model's result names it in `response.modelId`.
 */
export function decisionFallbackMiddleware(
  options: FallbackOptions<DecisionModel>,
): DecisionModelMiddleware {
  const fallback = new Fallback('decision', options);
  return {
    specificationVersion: 'v4',
    wrapDecide: ({ doDecide, params, model }) =>
      fallback.answer(model, params, doDecide, async (next) =>
        named(await next.doDecide(params), next.modelId),
      ),
  };
}

/**
 * Falls back from an image model to the next of `models` when a `doGenerate`
 * call fails. Each result names its model in its required `response.modelId`.
 */
export function imageFallbackMiddleware(
  options: FallbackOptions<ImageModelV4>,
): ImageModelV4Middleware {
  const fallback = new Fallback('image', options);
  return {
    specificationVersion: 'v4',
    wrapGenerate: ({ doGenerate, params, model }) =>
      fallback.answer(model, params, doGenerate, (next) =>
        next.doGenerate(params),
      ),
  };
}

/**
 * Falls back from a speech model to the next of `models` when a `doGenerate`
 * call fails. Each result names its model in its required `response.modelId`.
 */
export function speechFallbackMiddleware(
  options: FallbackOptions<SpeechModelV4>,
): SpeechModelMiddleware {
  const fallback = new Fallback('speech', options);
  return {
    specificationVersion: 'v4',
    wrapGenerate: ({ doGenerate, params, model }) =>
      fallback.answer(model, params, doGenerate, (next) =>
        next.doGenerate(params),
      ),
  };
}

/**
 * Falls back from a transcription model to the next of `models` when a
 * `doGenerate` call fails. Each result names its model in its required
 * `response.modelId`. The wrapped model has no `doGenerateFromUrl` and no
 * `doStream`, as each layer that wraps the call (ADR 0013).
 */
export function transcriptionFallbackMiddleware(
  options: FallbackOptions<TranscriptionModelV4>,
): TranscriptionModelMiddleware {
  const fallback = new Fallback('transcription', options);
  return {
    specificationVersion: 'v4',
    wrapGenerate: ({ doGenerate, params, model }) =>
      fallback.answer(model, params, doGenerate, (next) =>
        next.doGenerate(params),
      ),
  };
}
