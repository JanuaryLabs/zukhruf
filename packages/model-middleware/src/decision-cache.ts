import type { DecisionModelMiddleware } from './decision.ts';
import { bytesOf, cacheKey } from './key.ts';
import type { ModelCacheStore } from './store.ts';
import { throughCache } from './through-cache.ts';

// The value is v8.serialize of the result (docs/adr/0021).
const FORMAT = 1;

/**
 * A middleware for `wrapDecisionModel`. It keeps each result under the key of
 * the call params without the abort signal and the headers: the state, every
 * question and the options of the call. A hit calls no model. A result with a
 * refusal, which `experimental_decide` throws on, is not kept
 * (docs/adr/0021).
 */
export function decisionCacheMiddleware({
  store,
}: {
  readonly store: ModelCacheStore;
}): DecisionModelMiddleware {
  return {
    specificationVersion: 'v4',
    wrapDecide: ({ doDecide, params, model }) => {
      const { abortSignal, headers, ...input } = params;
      const state = input.state.map((part) =>
        part.type === 'file' && part.data.type === 'data'
          ? { ...part, data: { ...part.data, data: bytesOf(part.data.data) } }
          : part,
      );
      return throughCache({
        store,
        key: cacheKey('decision', FORMAT, model, { ...input, state }),
        signal: abortSignal,
        call: doDecide,
        kept: (result) =>
          Object.values(result.answers).some(({ type }) => type === 'refusal')
            ? undefined
            : result,
      });
    },
  };
}
