import type {
  JSONObject,
  RerankingModelV4,
  RerankingModelV4CallOptions,
  RerankingModelV4Result,
} from '@ai-sdk/provider';

import { type SendBatch, requestBatching } from './batching.ts';
import { canonicalJson } from './key.ts';
import type { RerankingModelMiddleware } from './reranking.ts';

/**
 * Request batching, the pattern of Facebook's DataLoader: the calls that
 * reach the middleware in one turn of the event loop with an equal query and
 * equal options go to the model as one call with all their documents and no
 * `topN`. Each caller gets the ranking of its own documents, with its own
 * indexes, cut to its own `topN`. It keeps the order of the merged ranking,
 * which a reranking model sorts by descending score, so the ranking of each
 * caller is sorted too (docs/adr/0016, docs/adr/0022).
 *
 * For pointwise rerankers only: a listwise reranker scores a document against
 * the others of its call (docs/adr/0010). A call goes to the model unchanged,
 * with its own signal, when it is alone in its window or when its query, the
 * type of its documents or its other options differ from those of every other
 * call. Calls to two models never merge.
 */
export function rerankingBatchingMiddleware(): RerankingModelMiddleware {
  const load = requestBatching(send);
  return {
    specificationVersion: 'v4',
    wrapRerank({ doRerank, params, model }) {
      const { query, documents, headers, providerOptions } = params;
      const key = canonicalJson({
        query,
        type: documents.type,
        headers,
        providerOptions,
      });
      return load(model, key, {
        request: params,
        signal: params.abortSignal,
        alone: doRerank,
      });
    },
  };
}

const send: SendBatch<
  RerankingModelV4,
  RerankingModelV4CallOptions,
  RerankingModelV4Result
> = async (model, requests, abortSignal) => {
  const [first] = requests;
  const { topN: _topN, ...call } = first;
  const { ranking, ...result } = await model.doRerank({
    ...call,
    abortSignal,
    documents:
      first.documents.type === 'text'
        ? {
            type: 'text',
            values: requests.flatMap(({ documents }) =>
              documents.type === 'text' ? documents.values : [],
            ),
          }
        : {
            type: 'object',
            values: requests.flatMap(({ documents }): JSONObject[] =>
              documents.type === 'object' ? documents.values : [],
            ),
          },
  });

  // The index of the first document of each caller in the merged call.
  let start = 0;
  const offsets = requests.map(({ documents }) => {
    const offset = start;
    start += documents.values.length;
    return offset;
  });
  return ({ documents, topN }, index) => {
    const offset = offsets[index];
    if (offset === undefined)
      throw new RangeError(`The merged call has no caller ${index}.`);
    const own = ranking
      .filter(
        (entry) =>
          entry.index >= offset &&
          entry.index < offset + documents.values.length,
      )
      .map(({ index: merged, relevanceScore }) => ({
        index: merged - offset,
        relevanceScore,
      }));
    return {
      ...result,
      ranking: topN === undefined ? own : own.slice(0, topN),
    };
  };
};
