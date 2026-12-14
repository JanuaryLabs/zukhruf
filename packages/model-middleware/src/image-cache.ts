import type {
  ImageModelV4CallOptions,
  ImageModelV4File,
  ImageModelV4Middleware,
} from '@ai-sdk/provider';

import { bytesOf, cacheKey } from './key.ts';
import type { ModelCacheStore } from './store.ts';
import { throughCache } from './through-cache.ts';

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
      const { abortSignal, headers, ...input } = params;
      return await throughCache({
        store,
        key: cacheKey('image', FORMAT, model, imageKeyInput(input)),
        signal: abortSignal,
        call: doGenerate,
        kept: (result) => (result.images.length === 0 ? undefined : result),
      });
    },
  };
}

/**
 * The input of the key of an image call, from its params without the abort
 * signal and the headers: an input image or mask is keyed by its bytes, so the
 * same image as base64 text and as bytes is one input.
 */
export function imageKeyInput(
  input: Omit<ImageModelV4CallOptions, 'abortSignal' | 'headers'>,
): Omit<ImageModelV4CallOptions, 'abortSignal' | 'headers'> {
  return {
    ...input,
    files: input.files?.map(fileBytes),
    mask: input.mask === undefined ? undefined : fileBytes(input.mask),
  };
}

function fileBytes(file: ImageModelV4File): ImageModelV4File {
  return file.type === 'file' ? { ...file, data: bytesOf(file.data) } : file;
}
