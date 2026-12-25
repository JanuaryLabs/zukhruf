import type {
  LanguageModelV4Middleware,
  LanguageModelV4StreamPart,
} from '@ai-sdk/provider';

/** The options of `errorTranslationMiddleware`. */
export type ErrorTranslationOptions = {
  /** Gives the error that the caller gets in place of an error of the model. */
  translate(error: unknown): unknown;
};

/**
 * Gives the caller `translate(error)` in place of each error of a language
 * call: the rejection of `doGenerate` or `doStream`, the error of each
 * `error` part of the stream, and the error of a failed read of the stream.
 * Every other part and result passes unchanged.
 *
 * An error that comes once the call's own signal has aborted passes
 * untranslated, so a caller's abort keeps its reason. A `translate` that
 * throws gives its thrown error in place of its result, as a `catch` block
 * that throws does (ADR 0024).
 */
export function errorTranslationMiddleware(
  input: ErrorTranslationOptions,
): LanguageModelV4Middleware {
  const translated = (
    error: unknown,
    signal: AbortSignal | undefined,
  ): unknown => {
    if (signal?.aborted) return error;
    try {
      return input.translate(error);
    } catch (thrown) {
      return thrown;
    }
  };
  return {
    specificationVersion: 'v4',
    async wrapGenerate({ doGenerate, params }) {
      try {
        return await doGenerate();
      } catch (error) {
        throw translated(error, params.abortSignal);
      }
    },
    async wrapStream({ doStream, params }) {
      let result: Awaited<ReturnType<typeof doStream>>;
      try {
        result = await doStream();
      } catch (error) {
        throw translated(error, params.abortSignal);
      }
      const reader = result.stream.getReader();
      return {
        ...result,
        stream: new ReadableStream<LanguageModelV4StreamPart>({
          async pull(controller) {
            const read = await reader.read().catch((error: unknown) => {
              throw translated(error, params.abortSignal);
            });
            if (read.done) {
              controller.close();
              return;
            }
            const part = read.value;
            controller.enqueue(
              part.type === 'error'
                ? { ...part, error: translated(part.error, params.abortSignal) }
                : part,
            );
          },
          cancel: (reason) => reader.cancel(reason),
        }),
      };
    },
  };
}
