import type {
  TranscriptionModelV4CallOptions,
  TranscriptionModelV4Result,
} from '@ai-sdk/provider';

import { cacheKey, keyInput, toBytes } from './key.ts';
import type { ModelCacheStore } from './store.ts';
import { isRecord, throughCache } from './through-cache.ts';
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
      return throughCache({
        store,
        key: cacheKey(
          'transcription',
          FORMAT,
          model,
          transcriptionKeyInput(params),
        ),
        signal: params.abortSignal,
        call: doGenerate,
        isAnswer: isTranscriptionResult,
        kept: ({ request, ...answer }) => answer,
      });
    },
  };
}

/**
 * The input of the key of a transcription call, its `keyInput` with the audio
 * keyed by its bytes, so the same audio as base64 text and as bytes is one
 * input.
 */
export function transcriptionKeyInput(
  params: TranscriptionModelV4CallOptions,
): Omit<TranscriptionModelV4CallOptions, 'abortSignal' | 'headers'> {
  const input = keyInput(params);
  return { ...input, audio: toBytes(input.audio) };
}

function isTranscriptionResult(
  value: unknown,
): value is TranscriptionModelV4Result {
  return (
    isRecord(value) &&
    typeof value['text'] === 'string' &&
    Array.isArray(value['segments']) &&
    Array.isArray(value['warnings']) &&
    isRecord(value['response'])
  );
}
