import type { ModelPriceCalculationResult } from '@pydantic/genai-prices';
import {
  AISDKError,
  APICallError,
  type FinishReason,
  type LanguageModelUsage,
  NoObjectGeneratedError,
  type Output,
  RetryError,
  generateText,
} from 'ai';

import type {
  BatchResult,
  LanguageModelProvider,
  ModelRequest,
} from './batch.ts';
import { leaving } from './leaving.ts';
import { type ModelPrices, noUsage } from './model-prices.ts';

type LanguageModel = ReturnType<LanguageModelProvider['languageModel']>;

// One request sent as its own generateText call (Command): its result is the
// batch item that a provider batch gives for the same reply, with its cost
// at the standard price. An AI SDK error of the call is the request's failed
// result; any other error, such as an UnknownPriceError, goes to the caller.
// After the AI SDK's retries, the last error is the error of the call. A call
// that the abort of signal cut has no result of its own, so its error goes to
// the caller too (ADR 0017).
export class LocalCall {
  readonly #provider: LanguageModelProvider;
  readonly #prices: ModelPrices;
  readonly #request: ModelRequest;
  readonly #output: Output.Output<unknown>;
  readonly #signal: AbortSignal;

  constructor({
    provider,
    prices,
    request,
    output,
    signal,
  }: {
    readonly provider: LanguageModelProvider;
    readonly prices: ModelPrices;
    readonly request: ModelRequest;
    readonly output: Output.Output<unknown>;
    readonly signal: AbortSignal;
  }) {
    this.#provider = provider;
    this.#prices = prices;
    this.#request = request;
    this.#output = output;
    this.#signal = signal;
  }

  async result(): Promise<BatchResult> {
    let model: LanguageModel;
    try {
      model = this.#provider.languageModel(this.#request.model);
    } catch (thrown) {
      const error = this.#lastError(thrown);
      // NoSuchModelError, of a provider that has no such model, is the
      // request's failed result (ADR 0003).
      if (!AISDKError.isInstance(error)) throw error;
      return this.#failure(error);
    }
    // The lookup of the model's price at zero usage is the real lookup and
    // costs nothing; the call is what costs. So a model with no price stops
    // the batch before its call.
    this.#cost(model, noUsage);
    try {
      return await this.#reply(model);
    } catch (thrown) {
      const error = this.#lastError(thrown);
      // The reason can be the error of another call, such as a
      // NoObjectGeneratedError with that call's text, so it is no answer here.
      if (this.#signal.aborted && error === this.#signal.reason) throw error;
      if (NoObjectGeneratedError.isInstance(error)) {
        const { text, usage, finishReason } = error;
        if (
          text !== undefined &&
          usage !== undefined &&
          finishReason !== undefined
        )
          return this.#unfitReply({
            text,
            usage,
            finishReason,
            error,
            cost: this.#cost(model, usage),
          });
      }
      // An answer or a refusal whose body the abort cut is an APICallError with
      // the reason below it. A refusal that came whole has no reason below it.
      if (
        this.#signal.aborted &&
        leaving(error, this.#signal) === this.#signal.reason
      )
        throw error;
      if (!AISDKError.isInstance(error)) throw error;
      return this.#failure(error);
    }
  }

  // A model with retries of its own gives a RetryError under the RetryError of
  // this call. leaving takes the same last error, and stops at the reason too.
  #lastError(error: unknown): unknown {
    return RetryError.isInstance(error) && error !== this.#signal.reason
      ? this.#lastError(error.lastError)
      : error;
  }

  #cost(
    model: LanguageModel,
    usage: LanguageModelUsage,
  ): ModelPriceCalculationResult {
    return this.#prices.cost({
      provider: model.provider,
      model: model.modelId,
      usage,
    });
  }

  async #reply(model: LanguageModel): Promise<BatchResult> {
    const { id, type, model: _, ...options } = this.#request;
    const reply = await generateText({
      ...options,
      model,
      output: this.#output,
      abortSignal: this.#signal,
    });
    const { response, providerMetadata } = reply.finalStep;
    return {
      type,
      id,
      status: 'succeeded',
      content: reply.content,
      text: reply.text,
      finishReason: reply.finishReason,
      ...(reply.rawFinishReason === undefined
        ? {}
        : { rawFinishReason: reply.rawFinishReason }),
      usage: reply.usage,
      cost: this.#cost(model, reply.usage),
      response: {
        id: response.id,
        timestamp: response.timestamp.toISOString(),
        modelId: response.modelId,
      },
      ...(providerMetadata === undefined ? {} : { providerMetadata }),
      ...this.#outputResult(reply),
    };
  }

  // A reply that does not fit the output: a provider batch gives it as
  // succeeded with an outputError, and keeps its text and usage.
  #unfitReply({
    text,
    usage,
    finishReason,
    error,
    cost,
  }: {
    readonly text: string;
    readonly usage: LanguageModelUsage;
    readonly finishReason: FinishReason;
    readonly error: NoObjectGeneratedError;
    readonly cost: ModelPriceCalculationResult;
  }): BatchResult {
    const { id, type } = this.#request;
    return {
      type,
      id,
      status: 'succeeded',
      content: [{ type: 'text', text }],
      text,
      finishReason,
      usage,
      cost,
      outputError: { message: error.message, type: error.name },
    };
  }

  // The message is that of a rejection with the same error, because the error's
  // own can hold a key, the request or the answer (ADR 0015).
  #failure(error: AISDKError): BatchResult {
    const { id, type } = this.#request;
    return {
      type,
      id,
      status: 'failed',
      error: {
        message: leaving(error, undefined).message,
        type: error.name,
        ...(APICallError.isInstance(error) && error.statusCode !== undefined
          ? { statusCode: error.statusCode }
          : {}),
      },
    };
  }

  // The output of a reply, or why it has none (NoOutputGeneratedError: the
  // reply ended for another reason than "stop" with no text), as a provider
  // batch gives them.
  #outputResult(reply: { readonly output: unknown }):
    | { readonly output: unknown }
    | {
        readonly outputError: {
          readonly message: string;
          readonly type: string;
        };
      } {
    try {
      return { output: reply.output };
    } catch (error) {
      if (!AISDKError.isInstance(error)) throw error;
      return { outputError: { message: error.message, type: error.name } };
    }
  }
}
