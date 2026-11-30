import assert from 'node:assert/strict';

import type { RerankingModelV4 } from '@ai-sdk/provider';

import { AiSdkReranker, HybridSearch, noRerankingBaseline } from '../index.ts';

function codePoints(text: string): number {
  let sum = 0;
  for (const character of text) sum += character.codePointAt(0) ?? 0;
  return sum;
}

// The fake reranking server of models/fixtures/cross-encoder/generate.py as
// an AI SDK reranking model: the same score for each pair, and the ranking
// sorted by score as the server sorts it.
export function fakeRerankingModel(): RerankingModelV4 {
  return {
    specificationVersion: 'v4',
    provider: 'test',
    modelId: 'fake/reranker',
    async doRerank({ documents, query }) {
      assert.equal(documents.type, 'text');
      const scores = documents.values.map(
        (document) =>
          ((codePoints(query) * 131 + codePoints(document) * 17) % 997) / 997 +
          [...document].length / 3,
      );
      return {
        ranking: scores
          .map((relevanceScore, index) => ({ index, relevanceScore }))
          .sort((left, right) => right.relevanceScore - left.relevanceScore),
      };
    },
  };
}

// The models of generate.py's evaluations, by the model name of its
// expected.json. The golden test reads their names, and the promptfoo
// provider of its run loads this module and builds each model from here.
export const crossEncoders = {
  baseline: () => noRerankingBaseline.loadModel(),
  reranker: () => new AiSdkReranker({ model: fakeRerankingModel() }),
  hybrid: () =>
    new HybridSearch({
      models: [
        noRerankingBaseline.loadModel(),
        new AiSdkReranker({ model: fakeRerankingModel() }),
      ],
    }),
};
