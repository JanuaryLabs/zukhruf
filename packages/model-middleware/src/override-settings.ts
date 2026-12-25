import type {
  EmbeddingModelV4CallOptions,
  EmbeddingModelV4Middleware,
  LanguageModelV4CallOptions,
  LanguageModelV4Middleware,
} from '@ai-sdk/provider';

import { type OverrideSettings, overrideObjects } from './merge-objects.ts';

/**
 * Gives each call the settings over its own: a setting of the middleware wins,
 * and the provider options merge at every depth. `defaultSettingsMiddleware`
 * of the AI SDK takes the same settings and lets the call win
 * (docs/adr/0029).
 */
export function overrideSettingsMiddleware({
  settings,
}: {
  readonly settings: OverrideSettings<
    Pick<
      LanguageModelV4CallOptions,
      | 'maxOutputTokens'
      | 'temperature'
      | 'stopSequences'
      | 'topP'
      | 'topK'
      | 'presencePenalty'
      | 'frequencyPenalty'
      | 'responseFormat'
      | 'seed'
      | 'tools'
      | 'toolChoice'
      | 'headers'
      | 'providerOptions'
    >
  >;
}): LanguageModelV4Middleware {
  return {
    specificationVersion: 'v4',
    transformParams: async ({ params }) => overrideObjects(params, settings),
  };
}

/**
 * Gives each call the settings over its own, as `overrideSettingsMiddleware`
 * does for a language model; `defaultEmbeddingSettingsMiddleware` of the AI
 * SDK takes the same settings and lets the call win (docs/adr/0029).
 */
export function overrideEmbeddingSettingsMiddleware({
  settings,
}: {
  readonly settings: OverrideSettings<
    Pick<EmbeddingModelV4CallOptions, 'headers' | 'providerOptions'>
  >;
}): EmbeddingModelV4Middleware {
  return {
    specificationVersion: 'v4',
    transformParams: async ({ params }) => overrideObjects(params, settings),
  };
}
