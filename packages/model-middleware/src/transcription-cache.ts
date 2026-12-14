import type { TranscriptionModelV4CallOptions } from '@ai-sdk/provider';

import { bytesOf, cacheKey } from './key.ts';
import type { ModelCacheStore } from './store.ts';
import { throughCache } from './through-cache.ts';
import type { TranscriptionModelMiddleware } from './transcription.ts';

// The value is v8.serialize of the result without its request (docs/adr/0021).
const FORMAT = 1;

/**
 * A middleware for `wrapTranscriptionModel`. It keeps each result, without its
 * request, under the key of the call params without the abort signal and the
 * headers; the audio is keyed by the sha256 of its bytes. A hit calls no
 * model (docs/adr/0021).
 */
export function transcriptionCacheMiddleware({
  store,
}: {
  readonly store: ModelCacheStore;
}): TranscriptionModelMiddleware {
  return {
    specificationVersion: 'v4',
    wrapGenerate: ({ doGenerate, params, model }) => {
      const { abortSignal, headers, ...input } = params;
      return throughCache({
        store,
        key: cacheKey(
          'transcription',
          FORMAT,
          model,
          transcriptionKeyInput(input),
        ),
        signal: abortSignal,
        call: doGenerate,
        kept: ({ request, ...answer }) => answer,
      });
    },
  };
}

/**
 * The input of the key of a transcription call, from its params without the
 * abort signal and the headers: the audio is keyed by its bytes, so the same
 * audio as base64 text and as bytes is one input.
 */
export function transcriptionKeyInput(
  input: Omit<TranscriptionModelV4CallOptions, 'abortSignal' | 'headers'>,
): Omit<TranscriptionModelV4CallOptions, 'abortSignal' | 'headers'> {
  return { ...input, audio: bytesOf(input.audio) };
}
