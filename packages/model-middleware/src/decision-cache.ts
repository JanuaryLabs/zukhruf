import type { Experimental_DecisionModelV4Result as DecisionModelResult } from '@ai-sdk/provider';

import type { DecisionModelMiddleware } from './decision.ts';
import { cacheKey, keyInput, toBytes } from './key.ts';
import type { ModelCacheStore } from './store.ts';
import { isRecord, throughCache } from './through-cache.ts';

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
      const input = keyInput(params);
      const state = input.state.map((part) =>
        part.type === 'file' && part.data.type === 'data'
          ? { ...part, data: { ...part.data, data: toBytes(part.data.data) } }
          : part,
      );
      return throughCache({
        store,
        key: cacheKey('decision', FORMAT, model, { ...input, state }),
        signal: params.abortSignal,
        call: doDecide,
        isAnswer: isDecisionResult,
        kept: (result) =>
          Object.values(result.answers).some(({ type }) => type === 'refusal')
            ? undefined
            : result,
      });
    },
  };
}

function isDecisionResult(value: unknown): value is DecisionModelResult {
  return (
    isRecord(value) &&
    isRecord(value['answers']) &&
    Object.values(value['answers']).every(isRecord) &&
    Array.isArray(value['warnings'])
  );
}
