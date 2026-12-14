import {
  APICallError,
  type LanguageModelV4CallOptions,
  type LanguageModelV4FinishReason,
  type LanguageModelV4Middleware,
  type LanguageModelV4StreamPart,
} from '@ai-sdk/provider';

/**
 * Whether a part of a stream is output of the model. The frames of the
 * stream (its start, its metadata, its finish, a ping, a raw chunk and an
 * error) are not; every other part is, from the start of a text to a file.
 */
function isContent(part: LanguageModelV4StreamPart): boolean {
  switch (part.type) {
    case 'stream-start':
    case 'response-metadata':
    case 'finish':
    case 'ping':
    case 'raw':
    case 'error':
      return false;
    default:
      return true;
  }
}

/**
 * A finish with no content that is a failure of the provider, not the model's
 * choice: `error`, and `other`, which a provider gives for a finish reason it
 * does not know or a blank one (OpenRouter bills neither, ADR 0027).
 */
function isFailure({ unified }: LanguageModelV4FinishReason): boolean {
  return unified === 'error' || unified === 'other';
}

function emptyResponse(
  modelId: string,
  finishReason: LanguageModelV4FinishReason,
  params: LanguageModelV4CallOptions,
): APICallError {
  // The signal and the headers are not values of the request body.
  const { abortSignal, headers, ...requestBodyValues } = params;
  return new APICallError({
    message: `The language model ${modelId} finished with no content and the finish reason ${finishReason.unified} (raw: ${finishReason.raw ?? 'none'}).`,
    // A middleware does not know the URL that the provider calls.
    url: '',
    requestBodyValues,
    isRetryable: true,
  });
}

/**
 * Turns an empty response of a language model into a retryable
 * `APICallError`: a call that ends with no content part and the finish
 * reason `error` or `other` rejects from `doGenerate`, or gives an `error`
 * part in place of the stream's `finish` part, so the AI SDK's `maxRetries`
 * sends the call again and a `fallbackMiddleware` around it moves to its next
 * model. A finish with content, and an empty finish of `stop`, `length`,
 * `content-filter`, `tool-calls` or `interrupted`, passes unchanged, as does
 * a stream that already gave an `error` part (ADR 0027).
 */
export function emptyResponseMiddleware(): LanguageModelV4Middleware {
  return {
    specificationVersion: 'v4',
    async wrapGenerate({ doGenerate, params, model }) {
      const result = await doGenerate();
      if (result.content.length === 0 && isFailure(result.finishReason))
        throw emptyResponse(model.modelId, result.finishReason, params);
      return result;
    },
    async wrapStream({ doStream, params, model }) {
      const result = await doStream();
      const reader = result.stream.getReader();
      // The finish passes once a content part or an error part came.
      let finishPasses = false;
      return {
        ...result,
        stream: new ReadableStream<LanguageModelV4StreamPart>({
          async pull(controller) {
            const { done, value: part } = await reader.read();
            if (done) {
              controller.close();
              return;
            }
            if (
              part.type === 'finish' &&
              !finishPasses &&
              isFailure(part.finishReason)
            ) {
              controller.enqueue({
                type: 'error',
                error: emptyResponse(model.modelId, part.finishReason, params),
              });
              controller.close();
              await reader.cancel();
              return;
            }
            if (isContent(part) || part.type === 'error') finishPasses = true;
            controller.enqueue(part);
          },
          cancel: (reason) => reader.cancel(reason),
        }),
      };
    },
  };
}
