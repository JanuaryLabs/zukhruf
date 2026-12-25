import type {
  SpeechModelV4,
  SpeechModelV4CallOptions,
  SpeechModelV4Result,
} from '@ai-sdk/provider';

import {
  type OverrideSettings,
  mergeObjects,
  overrideObjects,
} from './merge-objects.ts';
import { type WrapOptions, wrapModel } from './wrap.ts';

/**
 * A middleware of a speech model, member for member as
 * `ImageModelV4Middleware` of `@ai-sdk/provider`. The AI SDK has none for a
 * speech model (docs/adr/0013).
 */
export type SpeechModelMiddleware = {
  readonly specificationVersion: 'v4';
  /** Overrides the provider of the wrapped model. */
  overrideProvider?: (options: { model: SpeechModelV4 }) => string;
  /** Overrides the model id of the wrapped model. */
  overrideModelId?: (options: { model: SpeechModelV4 }) => string;
  /** Transforms the params before they reach the next middleware or the model. */
  transformParams?: (options: {
    params: SpeechModelV4CallOptions;
    model: SpeechModelV4;
  }) => PromiseLike<SpeechModelV4CallOptions>;
  /** Wraps the generate call. `params` are the transformed params. */
  wrapGenerate?: (options: {
    doGenerate: () => PromiseLike<SpeechModelV4Result>;
    params: SpeechModelV4CallOptions;
    model: SpeechModelV4;
  }) => PromiseLike<SpeechModelV4Result>;
};

/**
 * Wraps a speech model with middleware, as `wrapImageModel` of the AI SDK
 * wraps an image model: the first middleware transforms the params first, and
 * the last one sits next to the model.
 */
export function wrapSpeechModel(
  options: WrapOptions<SpeechModelV4, SpeechModelMiddleware>,
): SpeechModelV4 {
  return wrapModel(
    options,
    (inner, { transformParams, wrapGenerate }, name) => ({
      ...name,
      async doGenerate(params) {
        const transformed =
          transformParams === undefined
            ? params
            : await transformParams({ params, model: inner });
        const doGenerate = () => inner.doGenerate(transformed);
        return wrapGenerate === undefined
          ? await doGenerate()
          : await wrapGenerate({
              doGenerate,
              params: transformed,
              model: inner,
            });
      },
    }),
  );
}

/**
 * Gives each call the settings that it does not set, as
 * `defaultSettingsMiddleware` of the AI SDK does for a language model.
 */
export function defaultSpeechSettingsMiddleware({
  settings,
}: {
  readonly settings: Partial<
    Pick<
      SpeechModelV4CallOptions,
      | 'voice'
      | 'outputFormat'
      | 'instructions'
      | 'speed'
      | 'language'
      | 'headers'
      | 'providerOptions'
    >
  >;
}): SpeechModelMiddleware {
  return {
    specificationVersion: 'v4',
    transformParams: async ({ params }) => mergeObjects(settings, params),
  };
}

/**
 * Gives each call the settings over its own, as `overrideSettingsMiddleware`
 * does for a language model (docs/adr/0029).
 */
export function overrideSpeechSettingsMiddleware({
  settings,
}: {
  readonly settings: OverrideSettings<
    Pick<
      SpeechModelV4CallOptions,
      | 'voice'
      | 'outputFormat'
      | 'instructions'
      | 'speed'
      | 'language'
      | 'headers'
      | 'providerOptions'
    >
  >;
}): SpeechModelMiddleware {
  return {
    specificationVersion: 'v4',
    transformParams: async ({ params }) => overrideObjects(params, settings),
  };
}
