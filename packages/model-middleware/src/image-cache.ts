import type {
  ImageModelV4CallOptions,
  ImageModelV4File,
  ImageModelV4Middleware,
  ImageModelV4Result,
} from '@ai-sdk/provider';

import { cacheKey, keyInput, toBytes } from './key.ts';
import type { ModelCacheStore } from './store.ts';
import { isRecord, throughCache } from './through-cache.ts';

// The value is v8.serialize of the result (docs/adr/0021).
const FORMAT = 1;

/**
 * A middleware for `wrapImageModel` of the AI SDK. It keeps each result under
 * the key of the call params without the abort signal and the headers; an
 * input image or mask is keyed by the sha256 of its bytes. A hit calls no
 * model. A result with no image, which `generateImage` retries or throws on,
 * is not kept (docs/adr/0021).
 */
export function imageCacheMiddleware({
  store,
}: {
  readonly store: ModelCacheStore;
}): ImageModelV4Middleware {
  return {
    specificationVersion: 'v4',
    wrapGenerate: async ({ doGenerate, params, model }) => {
      return await throughCache({
        store,
        key: cacheKey('image', FORMAT, model, imageKeyInput(params)),
        signal: params.abortSignal,
        call: doGenerate,
        isAnswer: isImageResult,
        kept: (result) => (result.images.length === 0 ? undefined : result),
      });
    },
  };
}

/**
 * The input of the key of an image call, its `keyInput` with an input image or
 * mask keyed by its bytes, so the same image as base64 text and as bytes is
 * one input.
 */
export function imageKeyInput(
  params: ImageModelV4CallOptions,
): Omit<ImageModelV4CallOptions, 'abortSignal' | 'headers'> {
  const input = keyInput(params);
  return {
    ...input,
    files: input.files?.map(fileBytes),
    mask: input.mask === undefined ? undefined : fileBytes(input.mask),
  };
}

function fileBytes(file: ImageModelV4File): ImageModelV4File {
  return file.type === 'file' ? { ...file, data: toBytes(file.data) } : file;
}

function isImageResult(value: unknown): value is ImageModelV4Result {
  return (
    isRecord(value) &&
    Array.isArray(value['images']) &&
    value['images'].every(
      (image) => typeof image === 'string' || image instanceof Uint8Array,
    ) &&
    Array.isArray(value['warnings']) &&
    isRecord(value['response'])
  );
}
