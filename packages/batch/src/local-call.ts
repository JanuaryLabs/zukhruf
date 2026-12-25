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
import { keyRefused } from './key-refused.ts';
import { leaving } from './leaving.ts';
import { type ModelPrices, noUsage } from './model-prices.ts';

type LanguageModel = ReturnType<LanguageModelProvider['languageModel']>;

// The output of a reply, or why it has none.
type OutputResult =
  | { readonly output: unknown }
  | {
      readonly outputError: { readonly message: string; readonly type: string };
    };

// One request sent as its own generateText call (Command): its result is the
// batch item that a provider batch gives for the same reply, with its cost
// at the standard price. An AI SDK error of the call is the request's failed
// result; any other error, such as an UnknownPriceError, goes to the caller.
// After the AI SDK's retries, the last error is the error of the call. The
// error of a missing or refused key is no fault of the request, and a call that
// the abort of signal cut has no result of its own, so these errors go to the
// caller too (ADR 0017).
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
      if (keyRefused(error) || !AISDKError.isInstance(error)) throw error;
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
      // A model that makes a call of its own can throw this error of that call.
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
            cost: this.#costOfReply(model, usage),
          });
      }
      // An answer or a refusal whose body the abort cut is an APICallError with
      // the reason below it. A refusal that came whole has no reason below it.
      if (
        this.#signal.aborted &&
        leaving(error, this.#signal) === this.#signal.reason
      )
        throw error;
      if (keyRefused(error) || !AISDKError.isInstance(error)) throw error;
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

  // The reply is paid by now, so the error names its request. genai-prices
  // refuses, for example, more cached input tokens than input tokens.
  #costOfReply(
    model: LanguageModel,
    usage: LanguageModelUsage,
  ): ModelPriceCalculationResult {
    try {
      return this.#cost(model, usage);
    } catch (cause) {
      throw new Error(
        `The reply to request ${this.#request.id} came, but genai-prices cannot price its usage`,
        { cause },
      );
    }
  }

  async #reply(model: LanguageModel): Promise<BatchResult> {
    const { id, type, model: _, ...options } = this.#request;
    const reply = await generateText({
      ...options,
      model,
      output: settled(this.#output),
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
      cost: this.#costOfReply(model, reply.usage),
      response: {
        id: response.id,
        // The reply is paid, and its date can be an Invalid Date, for example of
        // a server that gives `created` in microseconds: provider-utils makes
        // the date with no check (create-language-model-response-metadata.ts).
        ...(Number.isNaN(response.timestamp.getTime())
          ? {}
          : { timestamp: response.timestamp.toISOString() }),
        modelId: response.modelId,
      },
      ...(providerMetadata === undefined ? {} : { providerMetadata }),
      ...this.#outputResult(reply),
    };
  }

  // The reply that a NoObjectGeneratedError of the model holds: succeeded with
  // an outputError, and with its text and usage.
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

  // NoOutputGeneratedError: the reply ended for another reason than "stop" with
  // no text, so nothing parsed it. A provider batch gives the same outputError.
  #outputResult(reply: { readonly output: OutputResult }): OutputResult {
    try {
      return reply.output;
    } catch (error) {
      if (!AISDKError.isInstance(error)) throw error;
      return { outputError: { message: error.message, type: error.name } };
    }
  }
}

// The output, but a parse that throws gives its error as an outputError.
// generateText parses after the reply was paid, and an error out of the parse
// loses the reply. Any error is caught, as parseBatchOutput of the AI SDK does
// for a provider batch (ADR 0003).
function settled(output: Output.Output<unknown>): Output.Output<OutputResult> {
  return {
    name: output.name,
    responseFormat: output.responseFormat,
    async parseCompleteOutput(options, context) {
      try {
        return { output: await output.parseCompleteOutput(options, context) };
      } catch (error) {
        return {
          outputError: Error.isError(error)
            ? { message: error.message, type: error.name }
            : { message: String(error), type: 'Error' },
        };
      }
    },
    parsePartialOutput: (options) => output.parsePartialOutput(options),
    createElementStreamTransform: () => output.createElementStreamTransform(),
  };
}
