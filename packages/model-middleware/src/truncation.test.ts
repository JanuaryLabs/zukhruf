import assert from 'node:assert/strict';

import type {
  Experimental_DecisionModelV4CallOptions,
  RerankingModelV4CallOptions,
} from '@ai-sdk/provider';
import { embedMany, experimental_decide, rerank, wrapEmbeddingModel } from 'ai';
import {
  Experimental_DecisionMockModelV4,
  MockEmbeddingModelV4,
  MockRerankingModelV4,
} from 'ai/test';

import { test } from '@zukhruf/parameterized-test';

import {
  decisionTruncationMiddleware,
  embeddingTruncationMiddleware,
  rerankingTruncationMiddleware,
  wrapDecisionModel,
  wrapRerankingModel,
} from './index.ts';

// A text, the cut, and the text that reaches the model. A grapheme is what a
// reader sees as one character: an emoji of several code points, or a letter
// with a combining accent.
const CUTS = [
  { name: 'a text shorter than the cut', text: 'abc', max: 5, cut: 'abc' },
  { name: 'a text as long as the cut', text: 'abcde', max: 5, cut: 'abcde' },
  { name: 'a text longer than the cut', text: 'abcdefg', max: 3, cut: 'abc' },
  {
    name: 'an emoji of five code points',
    text: 'a👨‍👩‍👧b',
    max: 2,
    cut: 'a👨‍👩‍👧',
  },
  {
    name: 'a letter with a combining accent',
    text: 'été',
    max: 1,
    cut: 'é',
  },
];

void test.each(CUTS, ({ name, text, max, cut }) =>
  test(`embeddingTruncationMiddleware: ${name}`, async () => {
    // Arrange
    const inner = new MockEmbeddingModelV4({
      maxEmbeddingsPerCall: 100,
      doEmbed: async ({ values }) => ({
        embeddings: values.map(() => [1]),
        warnings: [],
      }),
    });
    const model = wrapEmbeddingModel({
      model: inner,
      middleware: embeddingTruncationMiddleware({ maxGraphemes: max }),
    });

    // Act
    await embedMany({ model, values: [text, 'x'] });

    // Assert
    assert.deepEqual(
      inner.doEmbedCalls.map(({ values }) => values),
      [[cut, 'x']],
    );
  }),
);

function reranker(): {
  model: MockRerankingModelV4;
  calls: RerankingModelV4CallOptions[];
} {
  const calls: RerankingModelV4CallOptions[] = [];
  const model = new MockRerankingModelV4({
    doRerank: async (options) => {
      calls.push(options);
      return {
        ranking: options.documents.values.map((_, index) => ({
          index,
          relevanceScore: 1,
        })),
      };
    },
  });
  return { model, calls };
}

void test.each(CUTS, ({ name, text, max, cut }) =>
  test(`rerankingTruncationMiddleware cuts each text document and leaves the query whole: ${name}`, async () => {
    // Arrange
    const { model: inner, calls } = reranker();
    const model = wrapRerankingModel({
      model: inner,
      middleware: rerankingTruncationMiddleware({ maxGraphemes: max }),
    });

    // Act
    await rerank({ model, query: text, documents: [text, 'x'] });

    // Assert
    assert.deepEqual(
      calls.map(({ query, documents }) => [query, documents.values]),
      [[text, [cut, 'x']]],
    );
  }),
);

test('rerankingTruncationMiddleware passes object documents whole', async () => {
  // Arrange
  const { model: inner, calls } = reranker();
  const model = wrapRerankingModel({
    model: inner,
    middleware: rerankingTruncationMiddleware({ maxGraphemes: 1 }),
  });
  const documents = [{ title: 'a long title', body: 'a long body' }];

  // Act
  await rerank({ model, query: 'q', documents });

  // Assert
  assert.deepEqual(
    calls.map(({ documents }) => documents),
    [{ type: 'object', values: documents }],
  );
});

void test.each(CUTS, ({ name, text, max, cut }) =>
  test(`decisionTruncationMiddleware cuts each text part of the state and leaves the JSON parts and the questions whole: ${name}`, async () => {
    // Arrange
    const calls: Experimental_DecisionModelV4CallOptions[] = [];
    const model = wrapDecisionModel({
      model: new Experimental_DecisionMockModelV4({
        supportedQuestionTypes: ['boolean'],
        doDecide: async (params) => {
          calls.push(params);
          return {
            answers: { relevant: { type: 'boolean', probability: 0.5 } },
            warnings: [],
          };
        },
      }),
      middleware: decisionTruncationMiddleware({ maxGraphemes: max }),
    });
    const questions = {
      relevant: { type: 'boolean', instructions: text },
    } as const;

    // Act
    await experimental_decide({
      model,
      state: [
        { type: 'text', text },
        { type: 'json', value: { text } },
        { type: 'text', text: 'x' },
      ],
      questions,
    });

    // Assert
    assert.deepEqual(
      calls.map(({ state, questions }) => ({ state, questions })),
      [
        {
          state: [
            { type: 'text', text: cut },
            { type: 'json', value: { text } },
            { type: 'text', text: 'x' },
          ],
          questions,
        },
      ],
    );
  }),
);
