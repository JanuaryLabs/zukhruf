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
      const texts = params.values.map((text) => ({
        text,
        key: cacheKey(
          'embedding',
          FORMAT,
          model,
          params.providerOptions ?? null,
          params.dimensions ?? null,
          text,
        ),
      }));
      const keys = texts.map(({ key }) => key);
      const hits = new Map(
        [...(await store.get(keys, options))].map(([key, value]) => [
          key,
          decodeFloat64(key, value),
        ]),
      );
      const misses = new Map(
        texts.flatMap(({ key, text }) =>
          hits.has(key) ? [] : [[key, text] as const],
        ),
      );
      const inOrder = (vectors: ReadonlyMap<string, readonly number[]>) =>
        keys.map((key) => {
          const vector = vectors.get(key);
          if (vector === undefined)
            throw new Error(`No vector was read or made for the key ${key}.`);
          return [...vector];
        });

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
      const fresh = new Map<string, readonly number[]>();
      for (const [index, key] of missKeys.entries()) {
        const vector = result.embeddings[index];
        if (vector !== undefined) fresh.set(key, vector);
      }
      // Each vector of the model has one key of a miss, and each key a vector.
      if (
        result.embeddings.length !== missKeys.length ||
        fresh.size !== missKeys.length
      )
        throw new Error(
          `The model gave ${result.embeddings.length} vectors for ${missKeys.length} texts.`,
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
