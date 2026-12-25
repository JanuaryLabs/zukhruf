import type {
  Experimental_DecisionModelV4 as DecisionModel,
  Experimental_DecisionModelV4CallOptions as DecisionModelCallOptions,
  Experimental_DecisionModelV4Result as DecisionModelResult,
} from '@ai-sdk/provider';

import {
  type OverrideSettings,
  mergeObjects,
  overrideObjects,
} from './merge-objects.ts';
import { type WrapOptions, wrapModel } from './wrap.ts';

/**
 * A middleware of a decision model, member for member as
 * `EmbeddingModelV4Middleware` of `@ai-sdk/provider`. The AI SDK has none for
 * a decision model (docs/adr/0013).
 */
export type DecisionModelMiddleware = {
  readonly specificationVersion: 'v4';
  /** Overrides the provider of the wrapped model. */
  overrideProvider?: (options: { model: DecisionModel }) => string;
  /** Overrides the model id of the wrapped model. */
  overrideModelId?: (options: { model: DecisionModel }) => string;
  /** Transforms the params before they reach the next middleware or the model. */
  transformParams?: (options: {
    params: DecisionModelCallOptions;
    model: DecisionModel;
  }) => PromiseLike<DecisionModelCallOptions>;
  /** Wraps the decide call. `params` are the transformed params. */
  wrapDecide?: (options: {
    doDecide: () => PromiseLike<DecisionModelResult>;
    params: DecisionModelCallOptions;
    model: DecisionModel;
  }) => PromiseLike<DecisionModelResult>;
};

/**
 * Wraps a decision model with middleware, as `wrapEmbeddingModel` of the AI
 * SDK wraps an embedding model: the first middleware transforms the params
 * first, and the last one sits next to the model. The wrapped model supports
 * the question types of the model.
 */
export function wrapDecisionModel(
  options: WrapOptions<DecisionModel, DecisionModelMiddleware>,
): DecisionModel {
  return wrapModel(options, (inner, { transformParams, wrapDecide }, name) => ({
    ...name,
    supportedQuestionTypes: inner.supportedQuestionTypes,
    async doDecide(params) {
      const transformed =
        transformParams === undefined
          ? params
          : await transformParams({ params, model: inner });
      const doDecide = () => inner.doDecide(transformed);
      return wrapDecide === undefined
        ? await doDecide()
        : await wrapDecide({ doDecide, params: transformed, model: inner });
    },
  }));
}

/**
 * Gives each call the settings that it does not set, as
 * `defaultSettingsMiddleware` of the AI SDK does for a language model.
 */
export function defaultDecisionSettingsMiddleware({
  settings,
}: {
  readonly settings: Partial<
    Pick<
      DecisionModelCallOptions,
      'maxOutputTokens' | 'reasoning' | 'headers' | 'providerOptions'
    >
  >;
}): DecisionModelMiddleware {
  return {
    specificationVersion: 'v4',
    transformParams: async ({ params }) => mergeObjects(settings, params),
  };
}

/**
 * Gives each call the settings over its own, as `overrideSettingsMiddleware`
 * does for a language model (docs/adr/0029).
 */
export function overrideDecisionSettingsMiddleware({
  settings,
}: {
  readonly settings: OverrideSettings<
    Pick<
      DecisionModelCallOptions,
      'maxOutputTokens' | 'reasoning' | 'headers' | 'providerOptions'
    >
  >;
}): DecisionModelMiddleware {
  return {
    specificationVersion: 'v4',
    transformParams: async ({ params }) => overrideObjects(params, settings),
  };
}
