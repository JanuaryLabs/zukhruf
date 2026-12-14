import assert from 'node:assert/strict';
import { test } from 'node:test';

import { APICallError } from '@ai-sdk/provider';
import { MockEmbeddingModelV4 } from 'ai/test';

import { embedEach } from './index.ts';

// A real embedding model cannot run in CI. The AI SDK's own mock model stands
// in for it at the provider boundary: it takes at most four texts a call, as
// a provider's batch limit does, refuses a call that holds a text the test
// names with the HTTP 400 that a provider gives, and gives every other text
// the vector [its number], so `t7` gets [7].
function model(refused: readonly string[]): MockEmbeddingModelV4 {
  return new MockEmbeddingModelV4({
    maxEmbeddingsPerCall: 4,
    doEmbed: async ({ values }) => {
      const text = values.find((value) => refused.includes(value));
      if (text !== undefined)
        throw new APICallError({
          message: `The input ${text} is refused.`,
          url: 'https://provider.test/embeddings',
          requestBodyValues: { input: values },
          statusCode: 400,
        });
      return {
        embeddings: values.map((value) => [Number(value.slice(1))]),
        warnings: [],
      };
    },
  });
}

const texts = (count: number): string[] =>
  Array.from({ length: count }, (_, index) => `t${index}`);

test('a text that the model refuses gets its 400 and every other text its vector, at its own index', async () => {
  // Arrange
  const fake = model(['t5']);

  // Act
  const results = await embedEach({ model: fake, values: texts(10) });

  // Assert
  assert.deepEqual(
    results.map((result) =>
      result.status === 'fulfilled'
        ? result.embedding
        : APICallError.isInstance(result.reason)
          ? [result.status, result.reason.statusCode, result.reason.message]
          : result,
    ),
    [
      [0],
      [1],
      [2],
      [3],
      [4],
      ['rejected', 400, 'The input t5 is refused.'],
      [6],
      [7],
      [8],
      [9],
    ],
  );
});

test('a refused text is asked once at each halving level and in no call after the one that refuses it alone', async () => {
  // Arrange
  const fake = model(['t5']);

  // Act
  await embedEach({ model: fake, values: texts(10) });

  // Assert
  assert.deepEqual(
    fake.doEmbedCalls.map(({ values }) => values),
    [
      ['t0', 't1', 't2', 't3'],
      ['t4', 't5', 't6', 't7'],
      ['t0', 't1', 't2', 't3'],
      ['t4'],
      ['t5', 't6', 't7', 't8'],
      ['t5', 't6', 't7'],
      ['t5', 't6'],
      ['t5'],
      ['t6'],
      ['t7'],
      ['t8', 't9'],
    ],
  );
});

test('a 400 that a call gets for its size refuses no text, and every text gets its vector', async () => {
  // Arrange: the model takes four texts a call but refuses more than two in
  // one request, as a provider refuses a request over its token limit.
  const fake = new MockEmbeddingModelV4({
    maxEmbeddingsPerCall: 4,
    doEmbed: async ({ values }) => {
      if (values.length > 2)
        throw new APICallError({
          message: 'The request holds too many tokens.',
          url: 'https://provider.test/embeddings',
          requestBodyValues: { input: values },
          statusCode: 400,
        });
      return {
        embeddings: values.map((value) => [Number(value.slice(1))]),
        warnings: [],
      };
    },
  });

  // Act
  const results = await embedEach({ model: fake, values: texts(10) });

  // Assert
  assert.deepEqual(
    results,
    texts(10).map((_, index) => ({
      status: 'fulfilled',
      embedding: [index],
    })),
  );
});

test('the last text of a half whose first part succeeds is asked alone before it is refused', async () => {
  // Arrange
  const fake = model(['b']);

  // Act
  const results = await embedEach({ model: fake, values: ['a', 'b'] });

  // Assert
  assert.deepEqual(
    fake.doEmbedCalls.map(({ values }) => values),
    [['a', 'b'], ['a'], ['b']],
  );
  assert.equal(results[1]?.status, 'rejected');
});

test('the results keep the order of the texts when several are refused', async () => {
  // Arrange
  const fake = model(['t0', 't2']);

  // Act
  const results = await embedEach({ model: fake, values: texts(4) });

  // Assert
  assert.deepEqual(
    results.map(({ status }) => status),
    ['rejected', 'fulfilled', 'rejected', 'fulfilled'],
  );
  assert.deepEqual(results[3], { status: 'fulfilled', embedding: [3] });
});

test('a failure other than a 400 rejects the whole call with its error', async () => {
  // Arrange
  const unauthorized = new APICallError({
    message: 'The key is not valid.',
    url: 'https://provider.test/embeddings',
    requestBodyValues: {},
    statusCode: 401,
  });
  const fake = new MockEmbeddingModelV4({
    maxEmbeddingsPerCall: 4,
    doEmbed: async () => {
      throw unauthorized;
    },
  });

  // Act
  const call = embedEach({ model: fake, values: texts(3) });

  // Assert
  await assert.rejects(call, (error) => error === unauthorized);
  assert.equal(fake.doEmbedCalls.length, 1);
});

test('an abort during the halving rejects the call with its reason and asks the model no more', async () => {
  // Arrange
  const controller = new AbortController();
  const reason = new Error('The run is cancelled.');
  const refusing = model(['t1']);
  const fake = new MockEmbeddingModelV4({
    maxEmbeddingsPerCall: 4,
    doEmbed: async (options) => {
      controller.abort(reason);
      return await refusing.doEmbed(options);
    },
  });

  // Act
  const call = embedEach({
    model: fake,
    values: texts(4),
    abortSignal: controller.signal,
  });

  // Assert
  await assert.rejects(call, (error) => error === reason);
  assert.equal(fake.doEmbedCalls.length, 1);
});
