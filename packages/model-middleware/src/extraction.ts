import type {
  Experimental_ExtractionModelV4 as ExtractionModel,
  Experimental_ExtractionModelV4CallOptions as ExtractionModelCallOptions,
  Experimental_ExtractionModelV4Result as ExtractionModelResult,
} from '@ai-sdk/provider';

import {
  type OverrideSettings,
  mergeObjects,
  overrideObjects,
} from './merge-objects.ts';
import { type WrapOptions, wrapModel } from './wrap.ts';

/**
 * A middleware of an extraction model, member for member as
 * `EmbeddingModelV4Middleware` of `@ai-sdk/provider`. The AI SDK has none for
 * an extraction model (docs/adr/0013).
 */
export type ExtractionModelMiddleware = {
  readonly specificationVersion: 'v4';
  /** Overrides the provider of the wrapped model. */
  overrideProvider?: (options: { model: ExtractionModel }) => string;
  /** Overrides the model id of the wrapped model. */
  overrideModelId?: (options: { model: ExtractionModel }) => string;
  /** Transforms the params before they reach the next middleware or the model. */
  transformParams?: (options: {
    params: ExtractionModelCallOptions;
    model: ExtractionModel;
  }) => PromiseLike<ExtractionModelCallOptions>;
  /** Wraps the extract call. `params` are the transformed params. */
  wrapExtract?: (options: {
    doExtract: () => PromiseLike<ExtractionModelResult>;
    params: ExtractionModelCallOptions;
    model: ExtractionModel;
  }) => PromiseLike<ExtractionModelResult>;
};

/**
 * Wraps an extraction model with middleware, as `wrapEmbeddingModel` of the
 * AI SDK wraps an embedding model: the first middleware transforms the params
 * first, and the last one sits next to the model. The wrapped model supports
 * the field types of the model.
 */
export function wrapExtractionModel(
  options: WrapOptions<ExtractionModel, ExtractionModelMiddleware>,
): ExtractionModel {
  return wrapModel(
    options,
    (inner, { transformParams, wrapExtract }, name) => ({
      ...name,
      supportedFieldTypes: inner.supportedFieldTypes,
      async doExtract(params) {
        const transformed =
          transformParams === undefined
            ? params
            : await transformParams({ params, model: inner });
        const doExtract = () => inner.doExtract(transformed);
        return wrapExtract === undefined
          ? await doExtract()
          : await wrapExtract({ doExtract, params: transformed, model: inner });
      },
    }),
  );
}

/**
 * Gives each call the settings that it does not set, as
 * `defaultSettingsMiddleware` of the AI SDK does for a language model.
 */
export function defaultExtractionSettingsMiddleware({
  settings,
}: {
  readonly settings: Partial<
    Pick<
      ExtractionModelCallOptions,
      | 'referenceDate'
      | 'maxOutputTokens'
      | 'reasoning'
      | 'headers'
      | 'providerOptions'
    >
  >;
}): ExtractionModelMiddleware {
  return {
    specificationVersion: 'v4',
    transformParams: async ({ params }) => mergeObjects(settings, params),
  };
}

/**
 * Gives each call the settings over its own, as `overrideSettingsMiddleware`
 * does for a language model (docs/adr/0029).
 */
export function overrideExtractionSettingsMiddleware({
  settings,
}: {
  readonly settings: OverrideSettings<
    Pick<
      ExtractionModelCallOptions,
      | 'referenceDate'
      | 'maxOutputTokens'
      | 'reasoning'
      | 'headers'
      | 'providerOptions'
    >
  >;
}): ExtractionModelMiddleware {
  return {
    specificationVersion: 'v4',
    transformParams: async ({ params }) => overrideObjects(params, settings),
  };
}
