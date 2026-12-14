import type {
  ImageModelV4CallOptions,
  ImageModelV4Middleware,
} from '@ai-sdk/provider';

import { mergeObjects } from './merge-objects.ts';

/**
 * Gives each call the settings that it does not set, as
 * `defaultSettingsMiddleware` of the AI SDK does for a language model. The
 * AI SDK wraps an image model with `wrapImageModel` but has no default
 * settings for it (docs/adr/0013). `n` is not a setting: `generateImage`
 * gives every call its own.
 */
export function defaultImageSettingsMiddleware({
  settings,
}: {
  readonly settings: Partial<
    Pick<
      ImageModelV4CallOptions,
      'size' | 'aspectRatio' | 'seed' | 'headers' | 'providerOptions'
    >
  >;
}): ImageModelV4Middleware {
  return {
    specificationVersion: 'v4',
    transformParams: async ({ params }) => mergeObjects(settings, params),
  };
}
