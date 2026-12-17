import type { EmbeddingModelV4Middleware } from '@ai-sdk/provider';

import { decodeFloat64, encodeFloat64 } from './float64.ts';
import { cacheKey } from './key.ts';
import type { ModelCacheStore } from './store.ts';
import { storeOptions } from './store/cache-table.ts';

// The value is the vector as float64s, little-endian (docs/adr/0004).
const FORMAT = 1;

/**
 * A middleware for `wrapEmbeddingModel` of the AI SDK. Each call reads the
 * keys of its texts with one `store.get`, calls the model one time with the
 * misses only, each text once, and writes their vectors with one `store.set`.
 * A call whose texts all hit calls no model.
 */
export function embeddingCacheMiddleware({
  store,
}: {
  readonly store: ModelCacheStore;
}): EmbeddingModelV4Middleware {
  return {
    specificationVersion: 'v4',
    async wrapEmbed({ params, model }) {
      const options = storeOptions(params.abortSignal);
      const keys = params.values.map((text) =>
        cacheKey(
          'embedding',
          FORMAT,
          model,
          params.providerOptions ?? null,
          params.dimensions ?? null,
          text,
        ),
      );
      const hits = new Map(
        [...(await store.get(keys, options))].map(([key, value]) => [
          key,
          decodeFloat64(key, value),
        ]),
      );
      const misses = new Map(
        keys.flatMap((key, index) =>
          hits.has(key) ? [] : [[key, params.values[index]!] as const],
        ),
      );
      const inOrder = (vectors: ReadonlyMap<string, readonly number[]>) =>
        keys.map((key) => [...vectors.get(key)!]);

      if (misses.size === 0)
        return {
          embeddings: inOrder(hits),
          usage: { tokens: 0 },
          warnings: [],
        };

      const result = await model.doEmbed({
        ...params,
        values: [...misses.values()],
      });
      const missKeys = [...misses.keys()];
      if (result.embeddings.length !== missKeys.length)
        throw new Error(
          `The model gave ${result.embeddings.length} vectors for ${missKeys.length} texts.`,
        );
      // The check above gives each vector of the model one key of a miss.
      const fresh = new Map(
        result.embeddings.map((vector, index) => [missKeys[index]!, vector]),
      );
      await store.set(
        new Map(
          [...fresh].map(([key, vector]) => [key, encodeFloat64(vector)]),
        ),
        options,
      );

      return { ...result, embeddings: inOrder(new Map([...hits, ...fresh])) };
    },
  };
}
