import { deserialize, serialize } from 'node:v8';

import type {
  LanguageModelV4GenerateResult,
  LanguageModelV4Middleware,
  LanguageModelV4StreamPart,
  LanguageModelV4StreamResult,
} from '@ai-sdk/provider';

import { cacheKey, undecodable } from './key.ts';
import { type ModelCacheStore, storeOptions } from './store.ts';

/** What a hit gives back. The stored answer has no `request`. */
export type LanguageModelCacheHit =
  | {
      readonly type: 'generate';
      readonly result: Omit<LanguageModelV4GenerateResult, 'request'>;
    }
  | {
      readonly type: 'stream';
      readonly parts: readonly LanguageModelV4StreamPart[];
    };

// A finished stream, as the store keeps it.
type StoredStream = {
  readonly parts: readonly LanguageModelV4StreamPart[];
  readonly response: LanguageModelV4StreamResult['response'];
};

// The value is the structured clone of the answer, from v8.serialize, which
// keeps a Date, a Uint8Array and an undefined field (docs/adr/0011).
const FORMAT = 1;

/**
 * A middleware for `wrapLanguageModel` of the AI SDK. It keeps each generate
 * answer and each finished stream under the key of the call params without
 * the abort signal and the headers. A hit calls no model and no inner
 * middleware.
 */
export function languageModelCacheMiddleware({
  store,
  onHit,
}: {
  readonly store: ModelCacheStore;
  /** Called once for each call that the store answers. */
  readonly onHit?: (hit: LanguageModelCacheHit) => void;
}): LanguageModelV4Middleware {
  return {
    specificationVersion: 'v4',
    async wrapGenerate({ doGenerate, params, model }) {
      const { abortSignal, headers, ...input } = params;
      const key = cacheKey('generate', FORMAT, model, input);
      const options = storeOptions(abortSignal);
      const stored = (await store.get([key], options)).get(key);
      if (stored !== undefined) {
        const result = decode<Omit<LanguageModelV4GenerateResult, 'request'>>(
          key,
          stored,
        );
        onHit?.({ type: 'generate', result });
        return result;
      }
      const result = await doGenerate();
      const { request, ...answer } = result;
      await store.set(new Map([[key, serialize(answer)]]), options);
      return result;
    },
    async wrapStream({ doStream, params, model }) {
      const { abortSignal, headers, ...input } = params;
      const key = cacheKey('stream', FORMAT, model, input);
      const options = storeOptions(abortSignal);
      const stored = (await store.get([key], options)).get(key);
      if (stored !== undefined) {
        const { parts, response } = decode<StoredStream>(key, stored);
        onHit?.({ type: 'stream', parts });
        return {
          stream: ReadableStream.from(parts),
          ...(response !== undefined && { response }),
        };
      }
      const { stream, ...result } = await doStream();
      const parts: LanguageModelV4StreamPart[] = [];
      return {
        ...result,
        stream: stream.pipeThrough(
          new TransformStream<
            LanguageModelV4StreamPart,
            LanguageModelV4StreamPart
          >({
            transform(part, controller) {
              parts.push(part);
              controller.enqueue(part);
            },
            // Only a stream that finished with no error is an answer. A
            // cancelled or failed stream never reaches flush.
            async flush() {
              const types = new Set(parts.map(({ type }) => type));
              if (!types.has('finish') || types.has('error')) return;
              const finished: StoredStream = {
                parts,
                response: result.response,
              };
              await store.set(new Map([[key, serialize(finished)]]), options);
            },
          }),
        ),
      };
    },
  };
}

function decode<T>(key: string, value: Uint8Array): T {
  try {
    const decoded: T = deserialize(value);
    return decoded;
  } catch (error) {
    throw undecodable(key, error);
  }
}
