import assert from 'node:assert/strict';
import { test } from 'node:test';

import { APICallError } from '@ai-sdk/provider';
import { MockRerankingModelV4 } from 'ai/test';

import { rerankEach } from './index.ts';

// A real reranker cannot run in CI. This stand-in is a pointwise reranker at
// the provider boundary, as a cross-encoder is: it gives each document the
// score that the test names for its text, refuses a call that holds a
// document the test names no score for with the HTTP 400 that a provider
// gives, and sorts by score.
function reranker(scores: Record<string, number>): MockRerankingModelV4 {
  return new MockRerankingModelV4({
    doRerank: async ({ documents }) => {
      const texts = documents.values.map(String);
      const refused = texts.find((text) => scores[text] === undefined);
      if (refused !== undefined)
        throw new APICallError({
          message: `The document ${refused} is refused.`,
          url: 'https://provider.test/rerank',
          requestBodyValues: { documents: texts },
          statusCode: 400,
        });
      return {
        ranking: texts
          .map((text, index) => ({ index, relevanceScore: scores[text] ?? 0 }))
          .sort((a, b) => b.relevanceScore - a.relevanceScore),
      };
    },
  });
}

test('the ranking holds the accepted documents by score with their indexes in the documents, and the refused ones are listed apart', async () => {
  // Arrange
  const model = reranker({ a: 0.2, c: 0.9, d: 0.5, f: 0.7 });

  // Act
  const result = await rerankEach({
    model,
    query: 'q',
    documents: ['a', 'b', 'c', 'd', 'e', 'f'],
  });

  // Assert
  assert.deepEqual(
    result.ranking.map(({ originalIndex, score, document }) => [
      originalIndex,
      score,
      document,
    ]),
    [
      [2, 0.9, 'c'],
      [5, 0.7, 'f'],
      [3, 0.5, 'd'],
      [0, 0.2, 'a'],
    ],
  );
  assert.deepEqual(
    result.rejected.map(({ index, reason }) =>
      APICallError.isInstance(reason)
        ? [index, reason.statusCode, reason.message]
        : [index, reason],
    ),
    [
      [1, 400, 'The document b is refused.'],
      [4, 400, 'The document e is refused.'],
    ],
  );
});
