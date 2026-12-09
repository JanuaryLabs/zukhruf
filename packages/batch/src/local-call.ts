import {
  AISDKError,
  APICallError,
  type FinishReason,
  type LanguageModelUsage,
  NoObjectGeneratedError,
  type Output,
  generateText,
} from 'ai';

import type {
  BatchResult,
  LanguageModelProvider,
  ModelRequest,
} from './batch.ts';

// One request sent as its own generateText call (Command): its result is the
// batch item that a provider batch gives for the same reply. An AI SDK error
// of the call is the request's failed result; any other error goes to the
// caller.
export class LocalCall {
  readonly #provider: LanguageModelProvider;
  readonly #request: ModelRequest;
  readonly #output: Output.Output<unknown>;
  readonly #signal: AbortSignal;

  constructor({
    provider,
    request,
    output,
    signal,
  }: {
    readonly provider: LanguageModelProvider;
    readonly request: ModelRequest;
    readonly output: Output.Output<unknown>;
    readonly signal: AbortSignal;
  }) {
    this.#provider = provider;
    this.#request = request;
    this.#output = output;
    this.#signal = signal;
  }

  async result(): Promise<BatchResult> {
    try {
      return await this.#reply();
    } catch (error) {
      if (NoObjectGeneratedError.isInstance(error)) {
        const { text, usage, finishReason } = error;
        if (
          text !== undefined &&
          usage !== undefined &&
          finishReason !== undefined
        )
          return this.#unfitReply({ text, usage, finishReason, error });
      }
      if (!AISDKError.isInstance(error)) throw error;
      return this.#failure(error);
    }
  }

  async #reply(): Promise<BatchResult> {
    const { id, type, model, ...options } = this.#request;
    const reply = await generateText({
      ...options,
      model: this.#provider.languageModel(model),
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
  }: {
    readonly text: string;
    readonly usage: LanguageModelUsage;
    readonly finishReason: FinishReason;
    readonly error: NoObjectGeneratedError;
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
      outputError: { message: error.message, type: error.name },
    };
  }

  #failure(error: AISDKError): BatchResult {
    const { id, type } = this.#request;
    return {
      type,
      id,
      status: 'failed',
      error: {
        message: error.message,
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
