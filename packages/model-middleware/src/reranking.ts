import type {
  RerankingModelV4,
  RerankingModelV4CallOptions,
  RerankingModelV4Result,
} from '@ai-sdk/provider';

import { decodeFloat64, encodeFloat64 } from './float64.ts';
import { cacheKey, undecodable } from './key.ts';
import {
  type OverrideSettings,
  mergeObjects,
  overrideObjects,
} from './merge-objects.ts';
import type { ModelCacheStore } from './store.ts';
import { storeOptions } from './store/cache-table.ts';
import { type WrapOptions, wrapModel } from './wrap.ts';

/**
 * A middleware of a reranking model, member for member as
 * `EmbeddingModelV4Middleware` of `@ai-sdk/provider`. The AI SDK has none for
 * a reranking model (docs/adr/0009).
 */
export type RerankingModelMiddleware = {
  readonly specificationVersion: 'v4';
  /** Overrides the provider of the wrapped model. */
  overrideProvider?: (options: { model: RerankingModelV4 }) => string;
  /** Overrides the model id of the wrapped model. */
  overrideModelId?: (options: { model: RerankingModelV4 }) => string;
  /** Transforms the params before they reach the next middleware or the model. */
  transformParams?: (options: {
    params: RerankingModelV4CallOptions;
    model: RerankingModelV4;
  }) => PromiseLike<RerankingModelV4CallOptions>;
  /** Wraps the rerank call. `params` are the transformed params. */
  wrapRerank?: (options: {
    doRerank: () => PromiseLike<RerankingModelV4Result>;
    params: RerankingModelV4CallOptions;
    model: RerankingModelV4;
  }) => PromiseLike<RerankingModelV4Result>;
};

/**
 * Wraps a reranking model with middleware, as `wrapEmbeddingModel` of the AI
 * SDK wraps an embedding model: the first middleware transforms the params
 * first, and the last one sits next to the model.
 */
export function wrapRerankingModel(
  options: WrapOptions<RerankingModelV4, RerankingModelMiddleware>,
): RerankingModelV4 {
  return wrapModel(options, (inner, { transformParams, wrapRerank }, name) => ({
    ...name,
    async doRerank(params) {
      const transformed =
        transformParams === undefined
          ? params
          : await transformParams({ params, model: inner });
      const doRerank = () => inner.doRerank(transformed);
      return wrapRerank === undefined
        ? await doRerank()
        : await wrapRerank({ doRerank, params: transformed, model: inner });
    },
  }));
}

/**
 * Gives each call the settings that it does not set, as
 * `defaultEmbeddingSettingsMiddleware` of the AI SDK does for an embedding
 * model.
 */
export function defaultRerankingSettingsMiddleware({
  settings,
}: {
  readonly settings: Partial<
    Pick<RerankingModelV4CallOptions, 'topN' | 'headers' | 'providerOptions'>
  >;
}): RerankingModelMiddleware {
  return {
    specificationVersion: 'v4',
    transformParams: async ({ params }) => mergeObjects(settings, params),
  };
}

/**
 * Gives each call the settings over its own, as `overrideSettingsMiddleware`
 * does for a language model (docs/adr/0029).
 */
export function overrideRerankingSettingsMiddleware({
  settings,
}: {
  readonly settings: OverrideSettings<
    Pick<RerankingModelV4CallOptions, 'topN' | 'headers' | 'providerOptions'>
  >;
}): RerankingModelMiddleware {
  return {
    specificationVersion: 'v4',
    transformParams: async ({ params }) => overrideObjects(params, settings),
  };
}

// The value is the score as one float64, little-endian (docs/adr/0004).
const FORMAT = 1;

/**
 * Keeps one score for each (query, document). Each call reads the keys of its
 * documents with one `store.get`, ranks the distinct misses with one call of
 * the model without `topN`, writes their scores with one `store.set`, and
 * gives every document sorted by its score, cut to `topN`. For pointwise
 * rerankers only: a listwise reranker scores a document against the others
 * (docs/adr/0010).
 */
export function rerankingCacheMiddleware({
  store,
}: {
  readonly store: ModelCacheStore;
}): RerankingModelMiddleware {
  return {
    specificationVersion: 'v4',
    async wrapRerank({ params, model }) {
      const { documents, topN, ...call } = params;
      const options = storeOptions(params.abortSignal);
      const keys = documents.values.map((document) =>
        cacheKey(
          'reranking',
          FORMAT,
          model,
          params.providerOptions ?? null,
          params.query,
          document,
        ),
      );
      const scores = new Map(
        [...(await store.get(keys, options))].map(([key, value]) => [
          key,
          score(key, value),
        ]),
      );
      // The index of the first document of each key that the store does not hold.
      const misses = new Map<string, number>();
      for (const [index, key] of keys.entries())
        if (!scores.has(key) && !misses.has(key)) misses.set(key, index);

      let result: Omit<RerankingModelV4Result, 'ranking'> = {};
      if (misses.size > 0) {
        const missKeys = [...misses.keys()];
        const missed = new Set(misses.values());
        const isMissed = (_document: unknown, index: number) =>
          missed.has(index);
        const { ranking, ...rest } = await model.doRerank({
          ...call,
          documents:
            documents.type === 'text'
              ? {
                  type: 'text',
                  values: documents.values.filter(isMissed),
                }
              : {
                  type: 'object',
                  values: documents.values.filter(isMissed),
                },
        });
        const fresh = new Map<string, number>();
        for (const { index, relevanceScore } of ranking) {
          const key = Number.isInteger(index) ? missKeys[index] : undefined;
          if (key === undefined)
            throw new Error(
              `The model ranked the index ${index} of ${missKeys.length} documents.`,
            );
          if (fresh.has(key))
            throw new Error(`The model ranked the document ${index} twice.`);
          fresh.set(key, relevanceScore);
        }
        if (fresh.size !== missKeys.length)
          throw new Error(
            `The model ranked ${fresh.size} of ${missKeys.length} documents.`,
          );
        await store.set(
          new Map(
            [...fresh].map(([key, value]) => [key, encodeFloat64([value])]),
          ),
          options,
        );
        for (const [key, value] of fresh) scores.set(key, value);
        result = rest;
      }

      const ranking = keys
        .map((key, index) => {
          const relevanceScore = scores.get(key);
          if (relevanceScore === undefined)
            throw new Error(`No score was read or made for the key ${key}.`);
          return { index, relevanceScore };
        })
        .sort(
          (a, b) => b.relevanceScore - a.relevanceScore || a.index - b.index,
        );
      return {
        ...result,
        ranking: topN === undefined ? ranking : ranking.slice(0, topN),
      };
    },
  };
}

function score(key: string, value: Uint8Array): number {
  const [only, ...more] = decodeFloat64(key, value);
  if (only === undefined || more.length > 0) throw undecodable(key);
  return only;
}
