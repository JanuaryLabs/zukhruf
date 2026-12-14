import { cacheKey } from './key.ts';
import type { SpeechModelMiddleware } from './speech.ts';
import type { ModelCacheStore } from './store.ts';
import { throughCache } from './through-cache.ts';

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
      const { abortSignal, headers, ...input } = params;
      return throughCache({
        store,
        key: cacheKey('speech', FORMAT, model, input),
        signal: abortSignal,
        call: doGenerate,
        kept: ({ request, ...answer }) =>
          answer.audio.length === 0 ? undefined : answer,
      });
    },
  };
}
