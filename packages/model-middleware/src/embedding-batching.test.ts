import assert from 'node:assert/strict';

import type {
  EmbeddingModelV4CallOptions,
  EmbeddingModelV4Result,
} from '@ai-sdk/provider';
import { EXPERIMENTAL_EMBEDDING_MODEL_MAX_INPUT_BYTES_PER_CALL } from '@ai-sdk/provider-utils';
import { type EmbeddingModel, embed, embedMany, wrapEmbeddingModel } from 'ai';
import { MockEmbeddingModelV4 } from 'ai/test';

import { untilAborted } from '@zukhruf/async';
import { test } from '@zukhruf/parameterized-test';

import { embeddingBatchingMiddleware } from './index.ts';

// A signal that no test aborts.
const running = new AbortController().signal;

// No embedding model can run in a test. The mock model of ai/test stands in
// for one at the provider boundary: the vector of a text is made of its text
// (its length and the code point of its first letter), so a vector given to
// the wrong caller or in the wrong order fails. It reports ten tokens a value
// and, as metadata, the count of values under their joined text, records each
// call, and runs `answer` with the signal of the call, so a test
// can hold a call or fail it.
function model({
  maxEmbeddingsPerCall = 100,
  answer = async () => {},
}: {
  readonly maxEmbeddingsPerCall?: number;
  readonly answer?: (abortSignal: AbortSignal | undefined) => Promise<void>;
} = {}): MockEmbeddingModelV4 {
  return new MockEmbeddingModelV4({
    provider: 'test',
    modelId: 'embedding-stand-in',
    maxEmbeddingsPerCall,
    doEmbed: async ({
      values,
      abortSignal,
    }: EmbeddingModelV4CallOptions): Promise<EmbeddingModelV4Result> => {
      await answer(abortSignal);
      return {
        embeddings: values.map(vector),
        usage: { tokens: values.length * 10 },
        providerMetadata: { test: { [values.join()]: values.length } },
        warnings: [],
      };
    },
  });
}

function vector(text: string): number[] {
  const first = text.codePointAt(0);
  if (first === undefined) throw new RangeError('An empty text has no vector.');
  return [text.length, first];
}

const batch = (inner: MockEmbeddingModelV4) =>
  wrapEmbeddingModel({
    model: inner,
    middleware: embeddingBatchingMiddleware(),
  });

const sent = (inner: MockEmbeddingModelV4) =>
  inner.doEmbedCalls.map(({ values }) => values);

// Two embed calls started together, one text each.
const two = (
  embeddingModel: EmbeddingModel,
  signals: readonly [AbortSignal, AbortSignal],
) =>
  signals.map((abortSignal, n) =>
    embed({
      model: embeddingModel,
      value: n === 0 ? 'chips' : 'security',
      abortSignal,
      maxRetries: 0,
    }),
  );

test('embed and embedMany calls that start together go to the inner model as one call, and each caller gets the vectors of its own values', async () => {
  // Arrange
  const inner = model();
  const batching = batch(inner);

  // Act
  const [first, second, many] = await Promise.all([
    embed({ model: batching, value: 'a', abortSignal: running }),
    embed({ model: batching, value: 'bb', abortSignal: running }),
    embedMany({ model: batching, values: ['ccc', 'dddd'] }),
  ]);

  // Assert
  assert.deepEqual(sent(inner), [['a', 'bb', 'ccc', 'dddd']]);
  assert.deepEqual(
    [first.embedding, second.embedding, many.embeddings],
    [vector('a'), vector('bb'), [vector('ccc'), vector('dddd')]],
  );
});

test('a lone call reaches the inner model unchanged, with its own signal', async () => {
  // Arrange
  const inner = model();
  const own = new AbortController().signal;

  // Act
  const { embedding } = await embed({
    model: batch(inner),
    value: 'alone',
    abortSignal: own,
    providerOptions: { test: { slot: 1 } },
  });

  // Assert
  assert.deepEqual(embedding, vector('alone'));
  assert.equal(inner.doEmbedCalls.length, 1);
  assert.equal(inner.doEmbedCalls[0]?.abortSignal, own);
  assert.deepEqual(inner.doEmbedCalls[0].values, ['alone']);
  assert.deepEqual(inner.doEmbedCalls[0].providerOptions, {
    test: { slot: 1 },
  });
});

void test.each(
  [
    {
      name: 'dimensions',
      options: [{ dimensions: 2 }, { dimensions: 3 }],
    },
    {
      name: 'headers',
      options: [{ headers: { 'x-run': 'a' } }, { headers: { 'x-run': 'b' } }],
    },
    {
      name: 'provider options',
      options: [
        { providerOptions: { test: { slot: 1 } } },
        { providerOptions: { test: { slot: 2 } } },
      ],
    },
  ],
  ({ name, options }) =>
    test(`two calls whose ${name} differ reach the inner model one by one`, async () => {
      // Arrange
      const inner = model();
      const batching = batch(inner);

      // Act
      await Promise.all(
        options.map((option, n) =>
          embed({ model: batching, value: `text ${n}`, ...option }),
        ),
      );

      // Assert
      assert.deepEqual(sent(inner), [['text 0'], ['text 1']]);
    }),
);

test('two calls whose provider options list the same keys in another order go as one call', async () => {
  // Arrange
  const inner = model();
  const batching = batch(inner);

  // Act
  await Promise.all(
    [
      { test: { temperature: 0, seed: 7 } },
      { test: { seed: 7, temperature: 0 } },
    ].map((providerOptions, n) =>
      embed({ model: batching, value: `text ${n}`, providerOptions }),
    ),
  );

  // Assert
  assert.deepEqual(sent(inner), [['text 0', 'text 1']]);
});

void test.each(
  [
    {
      name: 'at most maxEmbeddingsPerCall values',
      maxEmbeddingsPerCall: 2,
      maxInputBytesPerCall: undefined,
      values: ['a', 'bb', 'ccc', 'dddd', 'eeeee'],
      groups: [['a', 'bb'], ['ccc', 'dddd'], ['eeeee']],
    },
    {
      name: 'at most the UTF-8 byte budget of the model, and a value over it alone',
      maxEmbeddingsPerCall: 100,
      maxInputBytesPerCall: 3,
      values: ['a', 'bb', 'c', 'd', 'eeee'],
      groups: [['a', 'bb'], ['c', 'd'], ['eeee']],
    },
  ],
  ({ name, maxEmbeddingsPerCall, maxInputBytesPerCall, values, groups }) =>
    test(`the values of one window go to the inner model in calls of ${name}, and each caller gets the vectors of its own values`, async () => {
      // Arrange
      const inner = model({ maxEmbeddingsPerCall });
      const batching = batch(
        maxInputBytesPerCall === undefined
          ? inner
          : Object.assign(inner, {
              [EXPERIMENTAL_EMBEDDING_MODEL_MAX_INPUT_BYTES_PER_CALL]:
                maxInputBytesPerCall,
            }),
      );

      // Act
      const results = await Promise.all(
        values.map((value) => embed({ model: batching, value })),
      );

      // Assert
      assert.deepEqual(sent(inner), groups);
      assert.deepEqual(
        results.map(({ embedding }) => embedding),
        values.map(vector),
      );
      // The metadata of the calls merges for each provider, as embedMany
      // merges it, and each caller gets it.
      const merged = {
        test: Object.fromEntries(
          groups.map((values) => [values.join(), values.length]),
        ),
      };
      for (const { providerMetadata } of results)
        assert.deepEqual(providerMetadata, merged);
    }),
);

test('the usage of the inner calls of a window goes to the first caller only, so a sum over the callers is the usage of the inner model', async () => {
  // Arrange
  const inner = model({ maxEmbeddingsPerCall: 2 });
  const batching = batch(inner);

  // Act
  const results = await Promise.all(
    ['a', 'b', 'c'].map((value) => embed({ model: batching, value })),
  );

  // Assert
  assert.equal(inner.doEmbedCalls.length, 2);
  assert.deepEqual(
    results.map(({ usage }) => usage.tokens),
    [30, 0, 0],
  );
});

// Only the abort of a caller settles its call: the timeout fails a wrapper
// that drops it.
test('a caller that aborts before the window closes rejects with its reason, and the other caller reaches the inner model alone, with its own signal', async () => {
  // Arrange
  const inner = model();
  const stop = new AbortController();
  const reason = new Error('The page is gone.');
  const own = new AbortController().signal;
  const embeddings = two(batch(inner), [stop.signal, own]);
  // This macrotask runs before the window closes: the calls reached the
  // middleware in microtasks, and the window was scheduled after this one.
  setImmediate(() => stop.abort(reason));

  // Act
  const [stopped, kept] = await Promise.allSettled(embeddings);

  // Assert
  assert.deepEqual(stopped, { status: 'rejected', reason });
  assert.deepEqual(
    kept?.status === 'fulfilled' && kept.value.embedding,
    vector('security'),
  );
  assert.deepEqual(sent(inner), [['security']]);
  assert.equal(inner.doEmbedCalls[0]?.abortSignal, own);
});

test('a merged call gets a signal of its own, which aborts only when every caller has aborted', async () => {
  // Arrange
  const first = new AbortController();
  const second = new AbortController();
  const reason = new Error('The reader stops.');
  const seen: boolean[] = [];
  // Holds the merged call until its signal aborts: the first caller aborts,
  // then the second.
  const inner = model({
    answer: (abortSignal) => {
      setTimeout(() => {
        first.abort(reason);
        seen.push(abortSignal?.aborted === true);
      }, 10);
      setTimeout(() => second.abort(reason), 20);
      return untilAborted(new Promise<never>(() => {}), abortSignal);
    },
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
  assert.equal(inner.doEmbedCalls[0]?.abortSignal?.aborted, true);
});

// A caller that the error does not reach would wait for ever: the timeout
// fails it fast.
test('an inner model that fails rejects every caller of the merged call with its error', async () => {
  // Arrange
  const failure = new Error('The embedding server is down.');
  const inner = model({
    answer: async () => {
      throw failure;
    },
  });

  // Act
  const settled = await Promise.allSettled(
    two(batch(inner), [running, running]),
  );

  // Assert
  assert.equal(inner.doEmbedCalls.length, 1);
  assert.deepEqual(settled, [
    { status: 'rejected', reason: failure },
    { status: 'rejected', reason: failure },
  ]);
});
