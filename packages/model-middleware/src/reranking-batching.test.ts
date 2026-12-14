import assert from 'node:assert/strict';

import type {
  RerankingModelV4,
  RerankingModelV4CallOptions,
  RerankingModelV4Result,
} from '@ai-sdk/provider';
import { type RerankingModel, rerank } from 'ai';
import { MockRerankingModelV4 } from 'ai/test';

import { test } from '@zukhruf/parameterized-test';

import { rerankingBatchingMiddleware, wrapRerankingModel } from './index.ts';

// A signal that no test aborts.
const running = new AbortController().signal;

// The score of each document for the query of the tests.
const SCORES = new Map([
  ['Nvidia shows its next AI accelerator', 0.9],
  ['Phishing kits copy bank logins', 0.1],
  ['TSMC makes 2 nm chips in Arizona', 0.8],
  ['Cloud company beats its forecast', 0.3],
  ['{"title":"Nvidia"}', 0.7],
  ['{"title":"Phishing"}', 0.2],
]);

// No reranking model can run in a test. The mock model of ai/test stands in
// for a pointwise reranker at the provider boundary: the score of a document
// is the score the test gives its text (or the JSON of its object), so a
// document scored under another caller's index fails. It sorts by score and
// cuts to topN as a provider does, records each call, and runs `answer` with
// the signal of the call, so a test can fail a call.
function reranker(
  answer: (
    abortSignal: AbortSignal | undefined,
  ) => Promise<void> = async () => {},
): { model: MockRerankingModelV4; calls: RerankingModelV4CallOptions[] } {
  const calls: RerankingModelV4CallOptions[] = [];
  const model = new MockRerankingModelV4({
    provider: 'test',
    modelId: 'reranker-stand-in',
    doRerank: async (
      options: RerankingModelV4CallOptions,
    ): Promise<RerankingModelV4Result> => {
      calls.push(options);
      const { documents, topN, abortSignal } = options;
      await answer(abortSignal);
      const ranking = documents.values
        .map((document, index) => {
          const text =
            typeof document === 'string' ? document : JSON.stringify(document);
          const relevanceScore = SCORES.get(text);
          if (relevanceScore === undefined)
            throw new Error(`The test gives no score to ${text}.`);
          return { index, relevanceScore };
        })
        .sort((a, b) => b.relevanceScore - a.relevanceScore);
      return {
        ranking: topN === undefined ? ranking : ranking.slice(0, topN),
        warnings: [],
        providerMetadata: { test: { scored: documents.values.length } },
      };
    },
  });
  return { model, calls };
}

const batch = (inner: RerankingModelV4) =>
  wrapRerankingModel({
    model: inner,
    middleware: rerankingBatchingMiddleware(),
  });

// Two rerank calls about one query started together, with two documents
// each.
const two = (
  rerankingModel: RerankingModel,
  signals: readonly [AbortSignal, AbortSignal],
) =>
  signals.map((abortSignal, n) =>
    rerank({
      model: rerankingModel,
      query: 'chips',
      documents:
        n === 0
          ? [
              'Nvidia shows its next AI accelerator',
              'Phishing kits copy bank logins',
            ]
          : [
              'TSMC makes 2 nm chips in Arizona',
              'Cloud company beats its forecast',
            ],
      abortSignal,
      maxRetries: 0,
    }),
  );

const CALLS = [
  {
    documents: [
      'Phishing kits copy bank logins',
      'Nvidia shows its next AI accelerator',
      'Cloud company beats its forecast',
    ],
    topN: 2,
  },
  {
    documents: [
      'Cloud company beats its forecast',
      'TSMC makes 2 nm chips in Arizona',
    ],
    topN: undefined,
  },
  {
    documents: [
      'TSMC makes 2 nm chips in Arizona',
      'Phishing kits copy bank logins',
      'Nvidia shows its next AI accelerator',
    ],
    topN: 1,
  },
];

test('calls about one query that start together go to the inner model as one call with all their documents and no topN, and each caller gets the ranking it gets without the decorator', async () => {
  // Arrange
  const { model: direct } = reranker();
  const expected = await Promise.all(
    CALLS.map(({ documents, topN }) =>
      rerank({
        model: direct,
        query: 'chips',
        documents,
        ...(topN !== undefined && { topN }),
      }),
    ),
  );
  const { model: inner, calls } = reranker();
  const batching = batch(inner);

  // Act
  const results = await Promise.all(
    CALLS.map(({ documents, topN }) =>
      rerank({
        model: batching,
        query: 'chips',
        documents,
        ...(topN !== undefined && { topN }),
      }),
    ),
  );

  // Assert
  assert.deepEqual(
    calls.map(({ documents, topN }) => [documents.values, topN]),
    [[CALLS.flatMap(({ documents }) => documents), undefined]],
  );
  assert.deepEqual(
    results.map(({ ranking }) => ranking),
    expected.map(({ ranking }) => ranking),
  );
  assert.deepEqual(
    results.map(({ ranking }) =>
      ranking.map(({ originalIndex }) => originalIndex),
    ),
    [[1, 2], [1, 0], [2]],
  );
  for (const { providerMetadata } of results)
    assert.deepEqual(providerMetadata, { test: { scored: 8 } });
});

test('object documents of one window go as one call too, and each caller gets its own objects', async () => {
  // Arrange
  const { model: inner, calls } = reranker();
  const batching = batch(inner);

  // Act
  const results = await Promise.all(
    [{ title: 'Phishing' }, { title: 'Nvidia' }].map((document) =>
      rerank({ model: batching, query: 'chips', documents: [document] }),
    ),
  );

  // Assert
  assert.equal(calls.length, 1);
  assert.deepEqual(
    results.map(({ ranking }) => ranking),
    [
      [{ originalIndex: 0, score: 0.2, document: { title: 'Phishing' } }],
      [{ originalIndex: 0, score: 0.7, document: { title: 'Nvidia' } }],
    ],
  );
});

test('a lone call reaches the inner model unchanged, with its topN and its own signal', async () => {
  // Arrange
  const { model: inner, calls } = reranker();
  const own = new AbortController().signal;

  // Act
  await rerank({
    model: batch(inner),
    query: 'chips',
    documents: [
      'Phishing kits copy bank logins',
      'Nvidia shows its next AI accelerator',
    ],
    topN: 1,
    abortSignal: own,
  });

  // Assert
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.topN, 1);
  assert.equal(calls[0]?.abortSignal, own);
});

void test.each(
  [
    {
      name: 'queries',
      requests: [
        { query: 'chips', documents: ['Nvidia shows its next AI accelerator'] },
        { query: 'security', documents: ['Phishing kits copy bank logins'] },
      ],
    },
    {
      name: 'headers',
      requests: [
        {
          query: 'chips',
          documents: ['Nvidia shows its next AI accelerator'],
          headers: { 'x-run': 'a' },
        },
        {
          query: 'chips',
          documents: ['Phishing kits copy bank logins'],
          headers: { 'x-run': 'b' },
        },
      ],
    },
    {
      name: 'provider options',
      requests: [
        {
          query: 'chips',
          documents: ['Nvidia shows its next AI accelerator'],
          providerOptions: { test: { slot: 1 } },
        },
        {
          query: 'chips',
          documents: ['Phishing kits copy bank logins'],
          providerOptions: { test: { slot: 2 } },
        },
      ],
    },
  ],
  ({ name, requests }) =>
    test(`two calls whose ${name} differ reach the inner model one by one`, async () => {
      // Arrange
      const { model: inner, calls } = reranker();
      const batching = batch(inner);

      // Act
      await Promise.all(
        requests.map((request) => rerank({ model: batching, ...request })),
      );

      // Assert
      assert.deepEqual(
        calls.map(({ documents }) => documents.values),
        requests.map(({ documents }) => documents),
      );
    }),
);

test('a call of text documents and a call of object documents reach the inner model one by one', async () => {
  // Arrange
  const { model: inner, calls } = reranker();
  const batching = batch(inner);

  // Act
  await Promise.all([
    rerank({
      model: batching,
      query: 'chips',
      documents: ['Nvidia shows its next AI accelerator'],
    }),
    rerank({
      model: batching,
      query: 'chips',
      documents: [{ title: 'Nvidia' }],
    }),
  ]);

  // Assert
  assert.deepEqual(
    calls.map(({ documents }) => documents.type),
    ['text', 'object'],
  );
});

// Only the abort of a caller settles its call: the timeout fails a wrapper
// that drops it.
test('a caller that aborts before the window closes rejects with its reason, and the other caller reaches the inner model alone, with its own signal', async () => {
  // Arrange
  const { model: inner, calls } = reranker();
  const stop = new AbortController();
  const reason = new Error('The page is gone.');
  const own = new AbortController().signal;
  const rankings = two(batch(inner), [stop.signal, own]);
  // This macrotask runs before the window closes: the calls reached the
  // middleware in microtasks, and the window was scheduled after this one.
  setImmediate(() => stop.abort(reason));

  // Act
  const [stopped, kept] = await Promise.allSettled(rankings);

  // Assert
  assert.deepEqual(stopped, { status: 'rejected', reason });
  assert.equal(kept?.status, 'fulfilled');
  assert.deepEqual(
    calls.map(({ documents }) => documents.values),
    [['TSMC makes 2 nm chips in Arizona', 'Cloud company beats its forecast']],
  );
  assert.equal(calls[0]?.abortSignal, own);
});

test('a merged call gets a signal of its own, which aborts only when every caller has aborted', async () => {
  // Arrange
  const first = new AbortController();
  const second = new AbortController();
  const reason = new Error('The reader stops.');
  const seen: boolean[] = [];
  // Holds the merged call until its signal aborts: the first caller aborts,
  // then the second.
  const { model: inner, calls } = reranker((abortSignal) => {
    setTimeout(() => {
      first.abort(reason);
      seen.push(abortSignal?.aborted === true);
    }, 10);
    setTimeout(() => second.abort(reason), 20);
    return new Promise((_resolve, reject) =>
      abortSignal?.addEventListener('abort', () => reject(abortSignal.reason), {
        once: true,
      }),
    );
  });

  // Act
  const settled = await Promise.allSettled(
    two(batch(inner), [first.signal, second.signal]),
  );

  // Assert
  assert.deepEqual(settled, [
    { status: 'rejected', reason },
    { status: 'rejected', reason },
  ]);
  assert.deepEqual(seen, [false]);
  assert.equal(calls[0]?.abortSignal?.aborted, true);
});

// A caller that the error does not reach would wait for ever: the timeout
// fails it fast.
test('an inner model that fails rejects every caller of the merged call with its error', async () => {
  // Arrange
  const failure = new Error('The reranking server is down.');
  const { model: inner, calls } = reranker(async () => {
    throw failure;
  });

  // Act
  const settled = await Promise.allSettled(
    two(batch(inner), [running, running]),
  );

  // Assert
  assert.equal(calls.length, 1);
  assert.deepEqual(settled, [
    { status: 'rejected', reason: failure },
    { status: 'rejected', reason: failure },
  ]);
});
