import assert from 'node:assert/strict';
import { test as nodeTest } from 'node:test';

import type {
  RerankingModelV4CallOptions,
  RerankingModelV4Result,
} from '@ai-sdk/provider';
import { rerank } from 'ai';
import { MockRerankingModelV4 } from 'ai/test';

import { test } from '@zukhruf/parameterized-test';

import {
  rerankingRequestSplitMiddleware,
  wrapRerankingModel,
} from './index.ts';

// A pointwise reranker at the provider boundary, as a cross-encoder is: each
// document's score comes from its own text (or the JSON of its object) alone,
// it sorts by score and cuts to topN as a provider does, and it records each
// call.
function pointwise(): {
  model: MockRerankingModelV4;
  calls: RerankingModelV4CallOptions[];
} {
  const calls: RerankingModelV4CallOptions[] = [];
  const model = new MockRerankingModelV4({
    doRerank: async (options) => {
      calls.push(options);
      const ranking = options.documents.values
        .map((document, index) => {
          const text =
            typeof document === 'string' ? document : JSON.stringify(document);
          const first = text.codePointAt(0);
          if (first === undefined)
            throw new RangeError('An empty document has no score.');
          return { index, relevanceScore: first / 1000 };
        })
        .sort((a, b) => b.relevanceScore - a.relevanceScore);
      return {
        ranking:
          options.topN === undefined ? ranking : ranking.slice(0, options.topN),
        warnings: [{ type: 'other', message: `call ${calls.length}` }],
        providerMetadata: { test: { [`call${calls.length}`]: true } },
      };
    },
  });
  return { model, calls };
}

void test.each(
  [
    {
      name: 'documents within the budget go in one call, with topN',
      query: 'q',
      documents: ['abcd', 'bcde', 'cdef'],
      limits: { maxInputBytesPerCall: 13 },
      topN: 2,
      groups: [['abcd', 'bcde', 'cdef']],
      topNs: [2],
    },
    {
      name: 'a document that would take a group over the budget starts the next, and a document over the budget goes alone',
      query: 'q',
      documents: ['abcd', 'bcde', 'cdef', 'defghijklmno'],
      limits: { maxInputBytesPerCall: 11 },
      topN: undefined,
      groups: [['abcd', 'bcde'], ['cdef'], ['defghijklmno']],
      topNs: [undefined, undefined, undefined],
    },
    {
      name: 'the budget counts UTF-8 bytes, so a letter with an accent counts two',
      query: 'q',
      documents: ['éé', 'éé', 'ab'],
      limits: { maxInputBytesPerCall: 7 },
      topN: 2,
      groups: [['éé'], ['éé', 'ab']],
      topNs: [undefined, undefined],
    },
    {
      name: 'the bytes of the query count in the budget of every group',
      query: 'qué',
      documents: ['ab', 'cd', 'ef', 'gh', 'ij'],
      limits: { maxInputBytesPerCall: 8 },
      topN: undefined,
      groups: [['ab', 'cd'], ['ef', 'gh'], ['ij']],
      topNs: [undefined, undefined, undefined],
    },
    {
      name: 'a group holds at most maxDocumentsPerCall documents',
      query: 'q',
      documents: ['a', 'b', 'c', 'd', 'e'],
      limits: { maxDocumentsPerCall: 2 },
      topN: 3,
      groups: [['a', 'b'], ['c', 'd'], ['e']],
      topNs: [undefined, undefined, undefined],
    },
    {
      name: 'the count closes a group that the budget leaves open',
      query: 'q',
      documents: ['a', 'b', 'c'],
      limits: { maxDocumentsPerCall: 2, maxInputBytesPerCall: 100 },
      topN: undefined,
      groups: [['a', 'b'], ['c']],
      topNs: [undefined, undefined],
    },
    {
      name: 'the budget closes a group that the count leaves open',
      query: 'q',
      documents: ['ab', 'cd', 'e'],
      limits: { maxDocumentsPerCall: 3, maxInputBytesPerCall: 5 },
      topN: undefined,
      groups: [['ab', 'cd'], ['e']],
      topNs: [undefined, undefined],
    },
  ],
  ({ name, query, documents, limits, topN, groups, topNs }) =>
    test(`rerankingRequestSplitMiddleware: ${name}, and the caller gets the ranking of one call`, async () => {
      // Arrange
      const { model: inner, calls } = pointwise();
      const model = wrapRerankingModel({
        model: inner,
        middleware: rerankingRequestSplitMiddleware(limits),
      });
      const whole = await rerank({
        model: pointwise().model,
        query,
        documents,
        ...(topN !== undefined && { topN }),
      });

      // Act
      const split = await rerank({
        model,
        query,
        documents,
        ...(topN !== undefined && { topN }),
      });

      // Assert
      assert.deepEqual(
        calls.map(({ query, documents, topN }) => [
          query,
          documents.values,
          topN,
        ]),
        groups.map((group, index) => [query, group, topNs[index]]),
      );
      assert.deepEqual(split.ranking, whole.ranking);
    }),
);

nodeTest('rerankingRequestSplitMiddleware takes at least one limit', () => {
  // Arrange
  const options = {};

  // Act
  // @ts-expect-error a split with no limit would send every call whole
  const middleware = () => rerankingRequestSplitMiddleware(options);

  // Assert
  assert.equal(typeof middleware, 'function');
});

nodeTest(
  'rerankingRequestSplitMiddleware counts an object document by the bytes of its JSON',
  async () => {
    // Arrange
    const { model: inner, calls } = pointwise();
    const model = wrapRerankingModel({
      model: inner,
      middleware: rerankingRequestSplitMiddleware({
        maxInputBytesPerCall: 'q'.length + '{"t":"ab"}'.length * 2,
      }),
    });
    const documents = [{ t: 'ab' }, { t: 'cd' }, { t: 'e' }];

    // Act
    await rerank({ model, query: 'q', documents });

    // Assert
    assert.deepEqual(
      calls.map(({ documents }) => documents),
      [
        { type: 'object', values: [{ t: 'ab' }, { t: 'cd' }] },
        { type: 'object', values: [{ t: 'e' }] },
      ],
    );
  },
);

nodeTest(
  'rerankingRequestSplitMiddleware gives the warnings of every call and merges their provider metadata',
  async () => {
    // Arrange: rerank keeps no warnings in its result, so a middleware before
    // the split reads what the split gives.
    const { model: inner } = pointwise();
    const results: RerankingModelV4Result[] = [];
    const model = wrapRerankingModel({
      model: inner,
      middleware: [
        {
          specificationVersion: 'v4',
          async wrapRerank({ doRerank }) {
            const result = await doRerank();
            results.push(result);
            return result;
          },
        },
        rerankingRequestSplitMiddleware({ maxInputBytesPerCall: 1 }),
      ],
    });

    // Act
    const { providerMetadata } = await rerank({
      model,
      query: 'q',
      documents: ['a', 'b'],
    });

    // Assert
    assert.deepEqual(
      results.map(({ warnings }) => warnings),
      [
        [
          { type: 'other', message: 'call 1' },
          { type: 'other', message: 'call 2' },
        ],
      ],
    );
    assert.deepEqual(providerMetadata, {
      test: { call1: true, call2: true },
    });
  },
);

nodeTest(
  'rerankingRequestSplitMiddleware refuses an index that is not a document of its call',
  async () => {
    // Arrange
    const model = wrapRerankingModel({
      model: new MockRerankingModelV4({
        doRerank: async ({ documents }) => ({
          ranking: [{ index: documents.values.length, relevanceScore: 1 }],
        }),
      }),
      middleware: rerankingRequestSplitMiddleware({ maxInputBytesPerCall: 1 }),
    });

    // Act
    const call = rerank({
      model,
      query: 'q',
      documents: ['a', 'b', 'c'],
      maxRetries: 0,
    });

    // Assert
    await assert.rejects(call, /ranked the index 1 of 1 documents/);
  },
);
