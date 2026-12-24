import { serialize } from 'node:v8';

import type {
  LanguageModelV4GenerateResult,
  LanguageModelV4Middleware,
  LanguageModelV4StreamPart,
  LanguageModelV4StreamResult,
} from '@ai-sdk/provider';

import { cacheKey, keyInput } from './key.ts';
import type { ModelCacheStore } from './store.ts';
import { storeOptions } from './store/cache-table.ts';
import { isRecord, storedAnswer, throughCache } from './through-cache.ts';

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
export function cacheMiddleware({
  store,
  onHit,
}: {
  readonly store: ModelCacheStore;
  /** Called once for each call that the store answers. */
  readonly onHit?: (hit: LanguageModelCacheHit) => void;
}): LanguageModelV4Middleware {
  return {
    specificationVersion: 'v4',
    wrapGenerate: ({ doGenerate, params, model }) => {
      return throughCache({
        store,
        key: cacheKey('generate', FORMAT, model, keyInput(params)),
        signal: params.abortSignal,
        call: doGenerate,
        isAnswer: isGenerateResult,
        kept: ({ request, ...answer }) => answer,
        onHit: (result) => onHit?.({ type: 'generate', result }),
      });
    },
    async wrapStream({ doStream, params, model }) {
      const key = cacheKey('stream', FORMAT, model, keyInput(params));
      const options = storeOptions(params.abortSignal);
      const stored = await storedAnswer(store, key, isStoredStream, options);
      if (stored !== undefined) {
        const { parts, response } = stored;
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

function isGenerateResult(
  value: unknown,
): value is LanguageModelV4GenerateResult {
  return (
    isRecord(value) &&
    isListOfParts(value['content']) &&
    isRecord(value['finishReason']) &&
    isRecord(value['usage']) &&
    Array.isArray(value['warnings'])
  );
}

function isStoredStream(value: unknown): value is StoredStream {
  return (
    isRecord(value) &&
    isListOfParts(value['parts']) &&
    (value['response'] === undefined || isRecord(value['response']))
  );
}

function isListOfParts(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.every((part) => isRecord(part) && typeof part['type'] === 'string')
  );
}
