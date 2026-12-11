import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import { calcPrice } from '@pydantic/genai-prices';
import { APICallError, Output } from 'ai';
import { MockLanguageModelV4, MockProviderV4 } from 'ai/test';
import { z } from 'zod';

import type { BatchResult } from './batch.ts';
import { LocalBatch } from './local-batch.ts';
import { UnknownPriceError } from './unknown-price-error.ts';

const score = z.object({ score: z.literal([0, 1, 2, 3]) });

// A model reply as a provider gives it: its text, why it stopped, and 10
// input and 3 output tokens.
function reply(text: string, finish: 'stop' | 'length' = 'stop') {
  return {
    content: text === '' ? [] : [{ type: 'text' as const, text }],
    finishReason: { unified: finish, raw: finish },
    usage: {
      inputTokens: {
        total: 10,
        noCache: 10,
        cacheRead: undefined,
        cacheWrite: undefined,
      },
      outputTokens: { total: 3, text: 3, reasoning: undefined },
    },
    warnings: [],
  };
}

// genai-prices' standard price of Claude Haiku 4.5 for 10 input and 3 output
// tokens, the usage of each reply.
function standardCost() {
  const price = calcPrice(
    { input_tokens: 10, output_tokens: 3 },
    'claude-haiku-4-5',
    { providerId: 'anthropic', priceContext: {} },
  );
  assert.ok(price);
  const { input_price, output_price, total_price } = price;
  return { input_price, output_price, total_price };
}

async function collect(
  results: AsyncIterable<BatchResult>,
): Promise<BatchResult[]> {
  return Array.fromAsync(results);
}

describe('LocalBatch', () => {
  test('a refused request is a failed result with its status code, and the other requests still give results', async () => {
    // Arrange
    const batch = new LocalBatch({
      provider: new MockProviderV4({
        languageModels: {
          ok: new MockLanguageModelV4({
            provider: 'anthropic.messages',
            modelId: 'claude-haiku-4-5',
            doGenerate: async () => reply('{"score":2}'),
          }),
          refusing: new MockLanguageModelV4({
            provider: 'anthropic.messages',
            modelId: 'claude-haiku-4-5',
            doGenerate: async () => {
              throw new APICallError({
                message: 'refused',
                url: 'https://provider.test/v1',
                requestBodyValues: {},
                statusCode: 400,
                isRetryable: false,
              });
            },
          }),
        },
      }),
      model: 'm',
      concurrency: 2,
    });

    // Act
    const results = await collect(
      batch.send({
        requests: [
          { id: 'q1', type: 'text', model: 'refusing', prompt: 'grade' },
          { id: 'q2', type: 'text', model: 'ok', prompt: 'grade' },
        ],
        output: Output.object({ schema: score }),
        signal: undefined,
      }),
    );

    // Assert
    const refused = results.find(({ id }) => id === 'q1');
    assert.equal(refused?.status, 'failed');
    assert.equal(refused.error.type, 'AI_APICallError');
    assert.equal(refused.error.statusCode, 400);
    const graded = results.find(({ id }) => id === 'q2');
    assert.equal(graded?.status, 'succeeded');
    assert.deepEqual(graded.output, { score: 2 });
  });

  test('a request for a model the provider does not have is a failed result', async () => {
    // Arrange
    const batch = new LocalBatch({
      provider: new MockProviderV4({ languageModels: {} }),
      model: 'm',
      concurrency: 1,
    });

    // Act
    const [result] = await collect(
      batch.send({
        requests: [{ id: 'q1', type: 'text', model: 'missing', prompt: 'p' }],
        output: Output.object({ schema: score }),
        signal: undefined,
      }),
    );

    // Assert
    assert.equal(result?.status, 'failed');
    assert.equal(result.error.type, 'AI_NoSuchModelError');
  });

  test('a reply that is not the output is succeeded with an outputError, and keeps its text and usage', async () => {
    // Arrange
    const batch = new LocalBatch({
      provider: new MockProviderV4({
        languageModels: {
          m: new MockLanguageModelV4({
            provider: 'anthropic.messages',
            modelId: 'claude-haiku-4-5',
            doGenerate: async () => reply('not json'),
          }),
        },
      }),
      model: 'm',
      concurrency: 1,
    });

    // Act
    const [result] = await collect(
      batch.send({
        requests: [{ id: 'q1', type: 'text', model: 'm', prompt: 'p' }],
        output: Output.object({ schema: score }),
        signal: undefined,
      }),
    );

    // Assert
    assert.equal(result?.status, 'succeeded');
    assert.equal(result.outputError?.type, 'AI_NoObjectGeneratedError');
    assert.equal(result.text, 'not json');
    assert.equal(result.usage.inputTokens, 10);
    assert.equal(result.usage.outputTokens, 3);
  });

  test('a reply that ends with no text is succeeded with an outputError', async () => {
    // Arrange
    const batch = new LocalBatch({
      provider: new MockProviderV4({
        languageModels: {
          m: new MockLanguageModelV4({
            provider: 'anthropic.messages',
            modelId: 'claude-haiku-4-5',
            doGenerate: async () => reply('', 'length'),
          }),
        },
      }),
      model: 'm',
      concurrency: 1,
    });

    // Act
    const [result] = await collect(
      batch.send({
        requests: [{ id: 'q1', type: 'text', model: 'm', prompt: 'p' }],
        output: Output.object({ schema: score }),
        signal: undefined,
      }),
    );

    // Assert
    assert.equal(result?.status, 'succeeded');
    assert.equal(result.outputError?.type, 'AI_NoOutputGeneratedError');
  });

  test('an error that is not an AI SDK error stops the batch', async () => {
    // Arrange
    const batch = new LocalBatch({
      provider: new MockProviderV4({
        languageModels: {
          broken: new MockLanguageModelV4({
            provider: 'anthropic.messages',
            modelId: 'claude-haiku-4-5',
            doGenerate: async () => {
              throw new TypeError('a defect');
            },
          }),
        },
      }),
      model: 'm',
      concurrency: 1,
    });

    // Act
    const sent = collect(
      batch.send({
        requests: [{ id: 'q1', type: 'text', model: 'broken', prompt: 'p' }],
        output: Output.object({ schema: score }),
        signal: undefined,
      }),
    );

    // Assert
    await assert.rejects(sent, { name: 'TypeError', message: 'a defect' });
  });

  test('each request goes to its own model with its own settings, and a fitting reply is succeeded with its output and usage', async () => {
    // Arrange
    const first = new MockLanguageModelV4({
      provider: 'anthropic.messages',
      modelId: 'claude-haiku-4-5',
      doGenerate: async () => reply('{"score":3}'),
    });
    const second = new MockLanguageModelV4({
      provider: 'anthropic.messages',
      modelId: 'claude-haiku-4-5',
      doGenerate: async () => reply('{"score":0}'),
    });
    const batch = new LocalBatch({
      provider: new MockProviderV4({ languageModels: { first, second } }),
      model: 'm',
      concurrency: 2,
    });

    // Act
    const results = await collect(
      batch.send({
        requests: [
          {
            id: 'q1',
            type: 'text',
            model: 'first',
            prompt: 'p',
            temperature: 0,
          },
          {
            id: 'q2',
            type: 'text',
            model: 'second',
            prompt: 'p',
            temperature: 1,
          },
        ],
        output: Output.object({ schema: score }),
        signal: undefined,
      }),
    );

    // Assert
    assert.deepEqual(
      first.doGenerateCalls.map(({ temperature }) => temperature),
      [0],
    );
    assert.deepEqual(
      second.doGenerateCalls.map(({ temperature }) => temperature),
      [1],
    );
    const outputs = new Map(
      results.map((result) => [
        result.id,
        result.status === 'succeeded' ? result.output : undefined,
      ]),
    );
    assert.deepEqual(outputs.get('q1'), { score: 3 });
    assert.deepEqual(outputs.get('q2'), { score: 0 });
    const graded = results.find(({ id }) => id === 'q1');
    assert.equal(graded?.status, 'succeeded');
    assert.equal(graded.usage.inputTokens, 10);
  });

  test('each result comes as soon as its call ends', async () => {
    // Arrange
    const slowMayEnd = Promise.withResolvers<void>();
    const batch = new LocalBatch({
      provider: new MockProviderV4({
        languageModels: {
          slow: new MockLanguageModelV4({
            provider: 'anthropic.messages',
            modelId: 'claude-haiku-4-5',
            doGenerate: async () => {
              await slowMayEnd.promise;
              return reply('{"score":1}');
            },
          }),
          fast: new MockLanguageModelV4({
            provider: 'anthropic.messages',
            modelId: 'claude-haiku-4-5',
            doGenerate: async () => reply('{"score":2}'),
          }),
        },
      }),
      model: 'm',
      concurrency: 2,
    });

    // Act
    const arrived: string[] = [];
    for await (const result of batch.send({
      requests: [
        { id: 'slow', type: 'text', model: 'slow', prompt: 'p' },
        { id: 'fast', type: 'text', model: 'fast', prompt: 'p' },
      ],
      output: Output.object({ schema: score }),
      signal: undefined,
    })) {
      arrived.push(result.id);
      // The slow call ends only once the fast result was given.
      if (result.id === 'fast') slowMayEnd.resolve();
    }

    // Assert
    assert.deepEqual(arrived, ['fast', 'slow']);
  });

  test('at most concurrency calls run at once', async () => {
    // Arrange
    let running = 0;
    let most = 0;
    const twoRunning = Promise.withResolvers<void>();
    const mayEnd = Promise.withResolvers<void>();
    const batch = new LocalBatch({
      provider: new MockProviderV4({
        languageModels: {
          m: new MockLanguageModelV4({
            provider: 'anthropic.messages',
            modelId: 'claude-haiku-4-5',
            doGenerate: async () => {
              running++;
              most = Math.max(most, running);
              if (running === 2) twoRunning.resolve();
              await mayEnd.promise;
              running--;
              return reply('{"score":1}');
            },
          }),
        },
      }),
      model: 'm',
      concurrency: 2,
    });

    // Act
    const sent = collect(
      batch.send({
        requests: ['q1', 'q2', 'q3', 'q4'].map((id) => ({
          id,
          type: 'text' as const,
          model: 'm',
          prompt: 'p',
        })),
        output: Output.object({ schema: score }),
        signal: undefined,
      }),
    );
    await twoRunning.promise;
    // One turn of the event loop: a third call would start in it.
    await setImmediate();
    const startedBeforeAnyEnded = running;
    mayEnd.resolve();
    const results = await sent;

    // Assert
    assert.equal(startedBeforeAnyEnded, 2);
    assert.equal(most, 2);
    assert.equal(results.length, 4);
  });

  test('an abort starts no new call and stops the batch with its reason', async () => {
    // Arrange
    const firstStarted = Promise.withResolvers<void>();
    const firstMayEnd = Promise.withResolvers<void>();
    let calls = 0;
    const batch = new LocalBatch({
      provider: new MockProviderV4({
        languageModels: {
          m: new MockLanguageModelV4({
            provider: 'anthropic.messages',
            modelId: 'claude-haiku-4-5',
            doGenerate: async () => {
              calls++;
              firstStarted.resolve();
              // The call in flight ends as usual after the abort, so only
              // the abort can keep the next request from starting.
              await firstMayEnd.promise;
              return reply('{"score":1}');
            },
          }),
        },
      }),
      model: 'm',
      concurrency: 1,
    });
    const controller = new AbortController();
    const reason = new Error('the caller stopped');

    // Act
    const sent = collect(
      batch.send({
        requests: [
          { id: 'q1', type: 'text', model: 'm', prompt: 'p' },
          { id: 'q2', type: 'text', model: 'm', prompt: 'p' },
        ],
        output: Output.object({ schema: score }),
        signal: controller.signal,
      }),
    );
    await firstStarted.promise;
    controller.abort(reason);
    firstMayEnd.resolve();

    // Assert
    await assert.rejects(sent, reason);
    assert.equal(calls, 1);
  });

  test('an empty send gives no result and calls no model', async () => {
    // Arrange
    const model = new MockLanguageModelV4({
      provider: 'anthropic.messages',
      modelId: 'claude-haiku-4-5',
      doGenerate: async () => reply('{"score":1}'),
    });
    const batch = new LocalBatch({
      provider: new MockProviderV4({ languageModels: { m: model } }),
      model: 'm',
      concurrency: 1,
    });

    // Act
    const results = await collect(
      batch.send({
        requests: [],
        output: Output.object({ schema: score }),
        signal: undefined,
      }),
    );

    // Assert
    assert.deepEqual(results, []);
    assert.equal(model.doGenerateCalls.length, 0);
  });

  test("a request with no model goes to the batch's model with the batch's providerOptions", async () => {
    // Arrange
    const batchModel = new MockLanguageModelV4({
      provider: 'anthropic.messages',
      modelId: 'claude-haiku-4-5',
      doGenerate: async () => reply('{"score":1}'),
    });
    const other = new MockLanguageModelV4({
      provider: 'anthropic.messages',
      modelId: 'claude-haiku-4-5',
      doGenerate: async () => reply('{"score":2}'),
    });
    const batch = new LocalBatch({
      provider: new MockProviderV4({
        languageModels: { 'batch-model': batchModel, other },
      }),
      model: 'batch-model',
      providerOptions: { openai: { reasoningEffort: 'low' } },
      concurrency: 1,
    });

    // Act
    const [result] = await collect(
      batch.send({
        requests: [{ id: 'q1', type: 'text', prompt: 'p', temperature: 0 }],
        output: Output.object({ schema: score }),
        signal: undefined,
      }),
    );

    // Assert
    assert.equal(result?.status, 'succeeded');
    assert.deepEqual(result.output, { score: 1 });
    assert.deepEqual(
      batchModel.doGenerateCalls.map(({ providerOptions, temperature }) => ({
        providerOptions,
        temperature,
      })),
      [
        {
          providerOptions: { openai: { reasoningEffort: 'low' } },
          temperature: 0,
        },
      ],
    );
    assert.equal(other.doGenerateCalls.length, 0);
  });

  test("a request's own model and providerOptions replace the batch's, with no merge", async () => {
    // Arrange
    const batchModel = new MockLanguageModelV4({
      provider: 'anthropic.messages',
      modelId: 'claude-haiku-4-5',
      doGenerate: async () => reply('{"score":1}'),
    });
    const own = new MockLanguageModelV4({
      provider: 'anthropic.messages',
      modelId: 'claude-haiku-4-5',
      doGenerate: async () => reply('{"score":2}'),
    });
    const batch = new LocalBatch({
      provider: new MockProviderV4({
        languageModels: { 'batch-model': batchModel, own },
      }),
      model: 'batch-model',
      providerOptions: {
        openai: { reasoningEffort: 'low', parallelToolCalls: false },
      },
      concurrency: 1,
    });

    // Act
    const [result] = await collect(
      batch.send({
        requests: [
          {
            id: 'q1',
            type: 'text',
            model: 'own',
            prompt: 'p',
            providerOptions: { openai: { reasoningEffort: 'high' } },
          },
        ],
        output: Output.object({ schema: score }),
        signal: undefined,
      }),
    );

    // Assert
    assert.equal(result?.status, 'succeeded');
    assert.deepEqual(result.output, { score: 2 });
    assert.deepEqual(
      own.doGenerateCalls.map(({ providerOptions }) => providerOptions),
      [{ openai: { reasoningEffort: 'high' } }],
    );
    assert.equal(batchModel.doGenerateCalls.length, 0);
  });

  test('a fitting reply is succeeded with its cost at the standard price of its model and usage', async () => {
    // Arrange
    const batch = new LocalBatch({
      provider: new MockProviderV4({
        languageModels: {
          m: new MockLanguageModelV4({
            provider: 'anthropic.messages',
            modelId: 'claude-haiku-4-5',
            doGenerate: async () => reply('{"score":2}'),
          }),
        },
      }),
      model: 'm',
      concurrency: 1,
    });

    // Act
    const [result] = await collect(
      batch.send({
        requests: [{ id: 'q1', type: 'text', prompt: 'p' }],
        output: Output.object({ schema: score }),
        signal: undefined,
      }),
    );

    // Assert
    assert.equal(result?.status, 'succeeded');
    assert.deepEqual(result.output, { score: 2 });
    assert.deepEqual(result.cost, standardCost());
  });

  test('a reply that is not the output is succeeded with an outputError and its cost at the standard price', async () => {
    // Arrange
    const batch = new LocalBatch({
      provider: new MockProviderV4({
        languageModels: {
          m: new MockLanguageModelV4({
            provider: 'anthropic.messages',
            modelId: 'claude-haiku-4-5',
            doGenerate: async () => reply('not json'),
          }),
        },
      }),
      model: 'm',
      concurrency: 1,
    });

    // Act
    const [result] = await collect(
      batch.send({
        requests: [{ id: 'q1', type: 'text', prompt: 'p' }],
        output: Output.object({ schema: score }),
        signal: undefined,
      }),
    );

    // Assert
    assert.equal(result?.status, 'succeeded');
    assert.equal(result.outputError?.type, 'AI_NoObjectGeneratedError');
    assert.deepEqual(result.cost, standardCost());
  });

  test('a model that genai-prices has no price for rejects the send with UnknownPriceError, and the model is never called', async () => {
    // Arrange
    const unpriced = new MockLanguageModelV4({
      provider: 'anthropic.messages',
      modelId: 'unpriced-model',
      doGenerate: async () => reply('{"score":1}'),
    });
    const batch = new LocalBatch({
      provider: new MockProviderV4({ languageModels: { m: unpriced } }),
      model: 'm',
      concurrency: 1,
    });

    // Act
    const sent = collect(
      batch.send({
        requests: [{ id: 'q1', type: 'text', prompt: 'p' }],
        output: Output.object({ schema: score }),
        signal: undefined,
      }),
    );

    // Assert
    await assert.rejects(sent, (error) => {
      assert.ok(error instanceof UnknownPriceError);
      assert.equal(error.provider, 'anthropic');
      assert.equal(error.model, 'unpriced-model');
      return true;
    });
    assert.equal(unpriced.doGenerateCalls.length, 0);
  });
});
