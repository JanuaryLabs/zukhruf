import type { SpeechModelV4Result } from '@ai-sdk/provider';

import { cacheKey, keyInput } from './key.ts';
import type { SpeechModelMiddleware } from './speech.ts';
import type { ModelCacheStore } from './store.ts';
import { isRecord, throughCache } from './through-cache.ts';

// The value is v8.serialize of the result without its request (docs/adr/0021).
const FORMAT = 1;

/**
 * A middleware for `wrapSpeechModel`. It keeps each result, without its
 * request, under the key of the call params without the abort signal and the
 * headers. A hit calls no model. A result with no audio, which
 * `generateSpeech` throws on, is not kept (docs/adr/0021).
 */
export function speechCacheMiddleware({
  store,
}: {
  readonly store: ModelCacheStore;
}): SpeechModelMiddleware {
  return {
    specificationVersion: 'v4',
    wrapGenerate: ({ doGenerate, params, model }) => {
      return throughCache({
        store,
        key: cacheKey('speech', FORMAT, model, keyInput(params)),
        signal: params.abortSignal,
        call: doGenerate,
        isAnswer: isSpeechResult,
        kept: ({ request, ...answer }) =>
          answer.audio.length === 0 ? undefined : answer,
      });
    },
  };
}

function isSpeechResult(value: unknown): value is SpeechModelV4Result {
  return (
    isRecord(value) &&
    (typeof value['audio'] === 'string' ||
      value['audio'] instanceof Uint8Array) &&
    Array.isArray(value['warnings']) &&
    isRecord(value['response'])
  );
}
