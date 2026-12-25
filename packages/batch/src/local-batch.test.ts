import assert from 'node:assert/strict';
import { once } from 'node:events';
import { describe, test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { inspect } from 'node:util';

import { createAnthropic } from '@ai-sdk/anthropic';
import { calcPrice } from '@pydantic/genai-prices';
import {
  APICallError,
  InvalidPromptError,
  NoObjectGeneratedError,
  Output,
} from 'ai';
import { asLanguageModelUsage } from 'ai/internal';
import { MockLanguageModelV4, MockProviderV4 } from 'ai/test';
import { z } from 'zod';

import { Latch } from '@zukhruf/async';
import { test as parameterized } from '@zukhruf/parameterized-test';

import { BatchSdkError } from './batch-sdk-error.ts';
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

// A provider's 429, which the AI SDK sends again with no wait.
function rateLimited() {
  return new APICallError({
    message: 'slow down',
    url: 'https://provider.test/v1',
    requestBodyValues: {},
    statusCode: 429,
    responseHeaders: { 'retry-after-ms': '0' },
    isRetryable: true,
  });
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

  test("a 429 that outlives the AI SDK's retries is a failed result with its status code, and the other requests still give results", async () => {
    // Arrange
    const busy = new MockLanguageModelV4({
      provider: 'anthropic.messages',
      modelId: 'claude-haiku-4-5',
      doGenerate: async () => {
        throw rateLimited();
      },
    });
    const ok = new MockLanguageModelV4({
      provider: 'anthropic.messages',
      modelId: 'claude-haiku-4-5',
      doGenerate: async () => reply('{"score":2}'),
    });
    const batch = new LocalBatch({
      provider: new MockProviderV4({ languageModels: { busy, ok } }),
      model: 'm',
      concurrency: 1,
    });

    // Act
    const results = await collect(
      batch.send({
        requests: [
          { id: 'q1', type: 'text', model: 'busy', prompt: 'p' },
          { id: 'q2', type: 'text', model: 'ok', prompt: 'p' },
        ],
        output: Output.object({ schema: score }),
        signal: undefined,
      }),
    );

    // Assert
    assert.equal(busy.doGenerateCalls.length, 3);
    const refused = results.find(({ id }) => id === 'q1');
    assert.equal(refused?.status, 'failed');
    assert.deepEqual(refused.error, {
      message: 'slow down',
      type: 'AI_APICallError',
      statusCode: 429,
    });
    const graded = results.find(({ id }) => id === 'q2');
    assert.equal(graded?.status, 'succeeded');
  });

  test('a 401 after a 429 is a failed result with the status code of the 401', async () => {
    // Arrange
    let calls = 0;
    const batch = new LocalBatch({
      provider: new MockProviderV4({
        languageModels: {
          m: new MockLanguageModelV4({
            provider: 'anthropic.messages',
            modelId: 'claude-haiku-4-5',
            doGenerate: async () => {
              calls++;
              if (calls === 1) throw rateLimited();
              throw new APICallError({
                message: 'bad key',
                url: 'https://provider.test/v1',
                requestBodyValues: {},
                statusCode: 401,
                isRetryable: false,
              });
            },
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
    assert.equal(calls, 2);
    assert.equal(result?.status, 'failed');
    assert.equal(result.error.statusCode, 401);
  });

  test("a lost connection that outlives the AI SDK's retries is a failed result with no status code", async () => {
    // Arrange
    const lost = new MockLanguageModelV4({
      provider: 'anthropic.messages',
      modelId: 'claude-haiku-4-5',
      doGenerate: async () => {
        throw new APICallError({
          message: 'Cannot connect to API: refused',
          url: 'https://provider.test/v1',
          requestBodyValues: {},
          responseHeaders: { 'retry-after-ms': '0' },
          isRetryable: true,
        });
      },
    });
    const batch = new LocalBatch({
      provider: new MockProviderV4({ languageModels: { m: lost } }),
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
    assert.equal(lost.doGenerateCalls.length, 3);
    assert.equal(result?.status, 'failed');
    assert.deepEqual(result.error, {
      message: 'Cannot connect to API: refused',
      type: 'AI_APICallError',
    });
  });

  test('an unfit reply that a model throws after a 429 is succeeded with an outputError, and keeps its text, usage and cost', async () => {
    // Arrange
    let calls = 0;
    const batch = new LocalBatch({
      provider: new MockProviderV4({
        languageModels: {
          m: new MockLanguageModelV4({
            provider: 'anthropic.messages',
            modelId: 'claude-haiku-4-5',
            doGenerate: async () => {
              calls++;
              if (calls === 1) throw rateLimited();
              throw new NoObjectGeneratedError({
                message: 'the reply was cut',
                text: '{"sco',
                response: {
                  id: 'r1',
                  timestamp: new Date(0),
                  modelId: 'claude-haiku-4-5',
                },
                usage: asLanguageModelUsage(reply('').usage),
                finishReason: 'length',
              });
            },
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
    assert.equal(calls, 2);
    assert.equal(result?.status, 'succeeded');
    assert.equal(result.outputError?.type, 'AI_NoObjectGeneratedError');
    assert.equal(result.text, '{"sco');
    assert.equal(result.usage.inputTokens, 10);
    assert.deepEqual(result.cost, standardCost());
  });

  test('a TypeError in the second attempt of a call stops the batch as the same object', async () => {
    // Arrange
    const defect = new TypeError('a defect');
    let calls = 0;
    const batch = new LocalBatch({
      provider: new MockProviderV4({
        languageModels: {
          m: new MockLanguageModelV4({
            provider: 'anthropic.messages',
            modelId: 'claude-haiku-4-5',
            doGenerate: async () => {
              calls++;
              throw calls === 1 ? rateLimited() : defect;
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
        requests: [{ id: 'q1', type: 'text', prompt: 'p' }],
        output: Output.object({ schema: score }),
        signal: undefined,
      }),
    );

    // Assert
    await assert.rejects(sent, (error) => error === defect);
    assert.equal(calls, 2);
  });

  // The AI SDK gives this one the reason maxRetriesExceeded, as it gives a 429.
  test('a TypeError in the last attempt of a call stops the batch as the same object', async () => {
    // Arrange
    const defect = new TypeError('a defect');
    let calls = 0;
    const batch = new LocalBatch({
      provider: new MockProviderV4({
        languageModels: {
          m: new MockLanguageModelV4({
            provider: 'anthropic.messages',
            modelId: 'claude-haiku-4-5',
            doGenerate: async () => {
              calls++;
              throw calls < 3 ? rateLimited() : defect;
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
        requests: [{ id: 'q1', type: 'text', prompt: 'p' }],
        output: Output.object({ schema: score }),
        signal: undefined,
      }),
    );

    // Assert
    await assert.rejects(sent, (error) => error === defect);
    assert.equal(calls, 3);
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
    const slowMayEnd = new Latch();
    const batch = new LocalBatch({
      provider: new MockProviderV4({
        languageModels: {
          slow: new MockLanguageModelV4({
            provider: 'anthropic.messages',
            modelId: 'claude-haiku-4-5',
            doGenerate: async () => {
              await slowMayEnd.wait();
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
      if (result.id === 'fast') slowMayEnd.open();
    }

    // Assert
    assert.deepEqual(arrived, ['fast', 'slow']);
  });

  test('at most concurrency calls run at once', async () => {
    // Arrange
    let running = 0;
    let most = 0;
    const twoRunning = new Latch();
    const mayEnd = new Latch();
    const batch = new LocalBatch({
      provider: new MockProviderV4({
        languageModels: {
          m: new MockLanguageModelV4({
            provider: 'anthropic.messages',
            modelId: 'claude-haiku-4-5',
            doGenerate: async () => {
              running++;
              most = Math.max(most, running);
              if (running === 2) twoRunning.open();
              await mayEnd.wait();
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
    await twoRunning.wait();
    // One turn of the event loop: a third call would start in it.
    await setImmediate();
    const startedBeforeAnyEnded = running;
    mayEnd.open();
    const results = await sent;

    // Assert
    assert.equal(startedBeforeAnyEnded, 2);
    assert.equal(most, 2);
    assert.equal(results.length, 4);
  });

  test('an abort starts no new call and stops the batch with its reason', async () => {
    // Arrange
    const firstStarted = new Latch();
    const firstMayEnd = new Latch();
    let calls = 0;
    const batch = new LocalBatch({
      provider: new MockProviderV4({
        languageModels: {
          m: new MockLanguageModelV4({
            provider: 'anthropic.messages',
            modelId: 'claude-haiku-4-5',
            doGenerate: async () => {
              calls++;
              firstStarted.open();
              // The call in flight ends as usual after the abort, so only
              // the abort can keep the next request from starting.
              await firstMayEnd.wait();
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
    await firstStarted.wait();
    controller.abort(reason);
    firstMayEnd.open();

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

// A priced model that answers each call with what generate gives.
function haiku(generate: MockLanguageModelV4['doGenerate']) {
  return new MockLanguageModelV4({
    provider: 'anthropic.messages',
    modelId: 'claude-haiku-4-5',
    doGenerate: generate,
  });
}

// Claude Haiku 4.5 of @ai-sdk/anthropic, whose answers come half and then wait.
// An abort breaks the body off with the signal's reason, as fetch does.
// halfRead opens once the model has read the half.
function haikuOfHalfAnswers(halfRead: Latch) {
  return createAnthropic({
    apiKey: 'test-key',
    fetch: async (_url, init) => {
      const signal = init?.signal;
      assert.ok(signal);
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          signal.addEventListener('abort', () =>
            controller.error(signal.reason),
          );
          controller.enqueue(new TextEncoder().encode('{"type":"message",'));
        },
        // Asked only once the half has left the queue.
        pull() {
          halfRead.open();
        },
      });
      return new Response(body, {
        headers: { 'content-type': 'application/json' },
      });
    },
  })('claude-haiku-4-5');
}

// Lets every call that can go on do so: each turn of the event loop also runs
// all promise reactions.
async function idle() {
  for (let turn = 0; turn < 20; turn++) await setImmediate();
}

const textRequests = (ids: readonly string[]) =>
  ids.map((id) => ({ id, type: 'text' as const, prompt: 'p' }));

describe('A LocalBatch that stops', () => {
  test('a defect in one call reaches the reader after every answer that waited, as the same object', async () => {
    // Arrange
    const defect = new TypeError('a defect');
    const readerIsBusy = new Latch();
    const batch = new LocalBatch({
      provider: new MockProviderV4({
        languageModels: {
          ok: haiku(async () => reply('{"score":2}')),
          broken: haiku(async () => {
            await readerIsBusy.wait();
            throw defect;
          }),
        },
      }),
      model: 'ok',
      concurrency: 4,
    });
    const read: string[] = [];

    // Act
    const reading = (async () => {
      for await (const { id } of batch.send({
        requests: [
          ...textRequests(['q1', 'q2', 'q3']),
          { id: 'q4', type: 'text', model: 'broken', prompt: 'p' },
        ],
        output: Output.object({ schema: score }),
        signal: undefined,
      })) {
        read.push(id);
        readerIsBusy.open();
        await idle();
      }
    })();

    // Assert
    await assert.rejects(reading, (error) => error === defect);
    assert.deepEqual(read.toSorted(), ['q1', 'q2', 'q3']);
  });

  test('a TypeError after a 429 reaches the reader after the answers that waited, as the same object', async () => {
    // Arrange
    const defect = new TypeError('a defect');
    const readerIsBusy = new Latch();
    const defectThrown = new Latch();
    let attempts = 0;
    const batch = new LocalBatch({
      provider: new MockProviderV4({
        languageModels: {
          ok: haiku(async () => reply('{"score":2}')),
          broken: haiku(async () => {
            attempts++;
            if (attempts === 1) {
              await readerIsBusy.wait();
              throw rateLimited();
            }
            defectThrown.open();
            throw defect;
          }),
        },
      }),
      model: 'ok',
      concurrency: 3,
    });
    const read: string[] = [];

    // Act
    const reading = (async () => {
      for await (const { id } of batch.send({
        requests: [
          ...textRequests(['q1', 'q2']),
          { id: 'q3', type: 'text', model: 'broken', prompt: 'p' },
        ],
        output: Output.object({ schema: score }),
        signal: undefined,
      })) {
        read.push(id);
        readerIsBusy.open();
        await defectThrown.wait();
        await idle();
      }
    })();

    // Assert
    await assert.rejects(reading, (error) => error === defect);
    assert.equal(attempts, 2);
    assert.deepEqual(read.toSorted(), ['q1', 'q2']);
  });

  test('a defect aborts the calls in flight, and an answer that still comes from one of them is read before the defect', async () => {
    // Arrange
    const defect = new TypeError('a defect');
    const lateStarted = new Latch();
    const late = haiku(async ({ abortSignal }) => {
      assert.ok(abortSignal);
      lateStarted.open();
      // The provider's reply was on its way when the abort came.
      await once(abortSignal, 'abort');
      return reply('{"score":2}');
    });
    const batch = new LocalBatch({
      provider: new MockProviderV4({
        languageModels: {
          late,
          broken: haiku(async () => {
            await lateStarted.wait();
            throw defect;
          }),
        },
      }),
      model: 'late',
      concurrency: 2,
    });
    const read: string[] = [];

    // Act
    const reading = Array.fromAsync(
      batch.send({
        requests: [
          { id: 'q1', type: 'text', model: 'broken', prompt: 'p' },
          ...textRequests(['q2', 'q3']),
        ],
        output: Output.object({ schema: score }),
        signal: undefined,
      }),
      ({ id }) => read.push(id),
    );

    // Assert
    await assert.rejects(reading, (error) => error === defect);
    assert.deepEqual(read, ['q2']);
    assert.equal(late.doGenerateCalls.length, 1, 'No call may start after it');
  });

  test('a model with no price rejects the send after every answer that waited was read', async () => {
    // Arrange
    const unpriced = new MockLanguageModelV4({
      provider: 'anthropic.messages',
      modelId: 'unpriced-model',
      doGenerate: async () => reply('{"score":1}'),
    });
    const batch = new LocalBatch({
      provider: new MockProviderV4({
        languageModels: {
          ok: haiku(async () => reply('{"score":2}')),
          unpriced,
        },
      }),
      model: 'ok',
      concurrency: 2,
    });
    const read: string[] = [];

    // Act
    const reading = (async () => {
      for await (const { id } of batch.send({
        requests: [
          ...textRequests(['q1', 'q2']),
          { id: 'q3', type: 'text', model: 'unpriced', prompt: 'p' },
        ],
        output: Output.object({ schema: score }),
        signal: undefined,
      })) {
        read.push(id);
        await idle();
      }
    })();

    // Assert
    await assert.rejects(reading, UnknownPriceError);
    assert.deepEqual(read.toSorted(), ['q1', 'q2']);
    assert.equal(unpriced.doGenerateCalls.length, 0);
  });

  test("the caller's abort starts no new call, and its reason comes after every answer that waited", async () => {
    // Arrange
    const model = haiku(async () => reply('{"score":2}'));
    const batch = new LocalBatch({
      provider: new MockProviderV4({ languageModels: { m: model } }),
      model: 'm',
      concurrency: 3,
    });
    const controller = new AbortController();
    const reason = new Error('the caller stopped');
    const read: string[] = [];

    // Act
    const reading = (async () => {
      for await (const { id } of batch.send({
        requests: textRequests(['q1', 'q2', 'q3', 'q4', 'q5', 'q6']),
        output: Output.object({ schema: score }),
        signal: controller.signal,
      })) {
        read.push(id);
        await idle();
        controller.abort(reason);
      }
    })();

    // Assert
    await assert.rejects(reading, (error) => error === reason);
    assert.deepEqual(read.toSorted(), ['q1', 'q2', 'q3']);
    assert.equal(model.doGenerateCalls.length, 3);
  });

  test('a call whose answer a defect cut gives no result, and the answer that waited is read before the defect', async () => {
    // Arrange
    const defect = new TypeError('a defect');
    const halfRead = new Latch();
    const batch = new LocalBatch({
      provider: new MockProviderV4({
        languageModels: {
          ok: haiku(async () => reply('{"score":2}')),
          half: haikuOfHalfAnswers(halfRead),
          broken: haiku(async () => {
            await halfRead.wait();
            throw defect;
          }),
        },
      }),
      model: 'ok',
      concurrency: 3,
    });
    const read: (readonly [id: string, status: string])[] = [];

    // Act
    const reading = (async () => {
      for await (const { id, status } of batch.send({
        requests: [
          { id: 'q1', type: 'text', model: 'half', prompt: 'p' },
          { id: 'q2', type: 'text', model: 'broken', prompt: 'p' },
          ...textRequests(['q3']),
        ],
        output: Output.object({ schema: score }),
        signal: undefined,
      })) {
        read.push([id, status]);
        await halfRead.wait();
        await idle();
      }
    })();

    // Assert
    await assert.rejects(reading, (error) => error === defect);
    assert.deepEqual(read, [['q3', 'succeeded']]);
  });

  void parameterized.each(
    [
      { name: 'an Error', reason: new Error('the caller stopped') },
      { name: 'a string', reason: 'the caller stopped' },
      { name: 'null', reason: null },
    ],
    ({ name, reason }) =>
      test(`a call whose answer the caller's abort with ${name} cut gives no result, and the signal's reason comes last`, async () => {
        // Arrange
        const halfRead = new Latch();
        const controller = new AbortController();
        const batch = new LocalBatch({
          provider: new MockProviderV4({
            languageModels: {
              ok: haiku(async () => reply('{"score":2}')),
              half: haikuOfHalfAnswers(halfRead),
            },
          }),
          model: 'ok',
          concurrency: 2,
        });
        const read: (readonly [id: string, status: string])[] = [];

        // Act
        const reading = (async () => {
          for await (const { id, status } of batch.send({
            requests: [
              { id: 'q1', type: 'text', model: 'half', prompt: 'p' },
              ...textRequests(['q2']),
            ],
            output: Output.object({ schema: score }),
            signal: controller.signal,
          })) {
            read.push([id, status]);
            await halfRead.wait();
            controller.abort(reason);
            await idle();
          }
        })();

        // Assert
        await assert.rejects(
          reading,
          (error) => error === controller.signal.reason,
        );
        assert.deepEqual(read, [['q2', 'succeeded']]);
      }),
  );

  test('an answer that came whole is still read when the abort ends the check of its output', async () => {
    // Arrange
    const controller = new AbortController();
    const reason = new Error('the caller stopped');
    const twoAreChecked = new Latch();
    let checks = 0;
    const known = score.refine(async () => {
      checks++;
      if (checks === 1) return true;
      if (checks === 3) twoAreChecked.open();
      await once(controller.signal, 'abort');
      throw controller.signal.reason;
    });
    const batch = new LocalBatch({
      provider: new MockProviderV4({
        languageModels: { m: haiku(async () => reply('{"score":2}')) },
      }),
      model: 'm',
      concurrency: 3,
    });
    const read: BatchResult[] = [];

    // Act
    const reading = (async () => {
      for await (const result of batch.send({
        requests: textRequests(['q1', 'q2', 'q3']),
        output: Output.object({ schema: known }),
        signal: controller.signal,
      })) {
        read.push(result);
        await twoAreChecked.wait();
        controller.abort(reason);
      }
    })();

    // Assert
    await assert.rejects(reading, (error) => error === reason);
    assert.deepEqual(
      read.map((result) => [
        result.status,
        result.status === 'succeeded' && result.outputError?.type,
      ]),
      [
        ['succeeded', undefined],
        ['succeeded', 'AI_NoObjectGeneratedError'],
        ['succeeded', 'AI_NoObjectGeneratedError'],
      ],
    );
  });

  test('a refusal that arrives after the abort is still a failed result with its status code', async () => {
    // Arrange
    const controller = new AbortController();
    const reason = new Error('the caller stopped');
    const refusing = haiku(async ({ abortSignal }) => {
      assert.ok(abortSignal);
      await once(abortSignal, 'abort');
      throw new APICallError({
        message: 'slow down',
        url: 'https://provider.test/v1',
        requestBodyValues: {},
        statusCode: 429,
        isRetryable: false,
      });
    });
    const batch = new LocalBatch({
      provider: new MockProviderV4({
        languageModels: {
          ok: haiku(async () => reply('{"score":2}')),
          refusing,
        },
      }),
      model: 'ok',
      concurrency: 2,
    });
    const read: BatchResult[] = [];

    // Act
    const reading = (async () => {
      for await (const result of batch.send({
        requests: [
          { id: 'q1', type: 'text', model: 'refusing', prompt: 'p' },
          ...textRequests(['q2']),
        ],
        output: Output.object({ schema: score }),
        signal: controller.signal,
      })) {
        read.push(result);
        controller.abort(reason);
      }
    })();

    // Assert
    await assert.rejects(reading, (error) => error === reason);
    assert.deepEqual(
      read.map(({ id }) => id),
      ['q2', 'q1'],
    );
    const refused = read.find(({ id }) => id === 'q1');
    assert.equal(refused?.status, 'failed');
    assert.equal(refused.error.statusCode, 429);
  });

  test('an error with an AI SDK error below it leaves as a BatchSdkError with no prompt in it', async () => {
    // Arrange
    const batch = new LocalBatch({
      provider: new MockProviderV4({
        languageModels: {
          m: haiku(async () => {
            throw new Error('the gateway broke', {
              cause: new InvalidPromptError({
                prompt: 'the private prompt',
                message: 'no messages',
              }),
            });
          }),
        },
      }),
      model: 'm',
      concurrency: 1,
    });

    // Act
    const sent = collect(
      batch.send({
        requests: textRequests(['q1']),
        output: Output.object({ schema: score }),
        signal: undefined,
      }),
    );

    // Assert
    await assert.rejects(sent, (error) => {
      assert.ok(error instanceof BatchSdkError);
      assert.doesNotMatch(inspect(error), /the private prompt/);
      return true;
    });
  });
});

describe('A reader of a LocalBatch', () => {
  test('that leaves the loop aborts the calls in flight and starts no new one, and the loop ends once they ended', async () => {
    // Arrange
    const steps: string[] = [];
    const slow = haiku(async ({ abortSignal }) => {
      assert.ok(abortSignal);
      await once(abortSignal, 'abort');
      steps.push('aborted');
      await setImmediate();
      steps.push('ended');
      throw abortSignal.reason;
    });
    const ok = haiku(async () => reply('{"score":2}'));
    const batch = new LocalBatch({
      provider: new MockProviderV4({ languageModels: { slow, ok } }),
      model: 'ok',
      concurrency: 2,
    });

    // Act
    for await (const { id } of batch.send({
      requests: [
        { id: 'q1', type: 'text', model: 'slow', prompt: 'p' },
        ...textRequests(['q2', 'q3', 'q4']),
      ],
      output: Output.object({ schema: score }),
      signal: undefined,
    })) {
      steps.push(id);
      break;
    }
    steps.push('left');
    await idle();

    // Assert
    assert.deepEqual(steps, ['q2', 'aborted', 'ended', 'left']);
    assert.equal(slow.doGenerateCalls.length, 1);
    assert.equal(ok.doGenerateCalls.length, 1);
  });

  test('that throws gets its own error, and no new call starts', async () => {
    // Arrange
    const model = haiku(async () => reply('{"score":2}'));
    const batch = new LocalBatch({
      provider: new MockProviderV4({ languageModels: { m: model } }),
      model: 'm',
      concurrency: 2,
    });
    const full = new Error('the disk is full');

    // Act
    const reading = (async () => {
      for await (const _ of batch.send({
        requests: textRequests(['q1', 'q2', 'q3', 'q4']),
        output: Output.object({ schema: score }),
        signal: undefined,
      })) {
        await idle();
        throw full;
      }
    })();

    // Assert
    await assert.rejects(reading, (error) => error === full);
    await idle();
    assert.equal(model.doGenerateCalls.length, 2);
  });

  test('that leaves the loop after a defect gets the defect, as the same object', async () => {
    // Arrange
    const defect = new TypeError('a defect');
    const batch = new LocalBatch({
      provider: new MockProviderV4({
        languageModels: {
          ok: haiku(async () => reply('{"score":2}')),
          broken: haiku(async () => {
            throw defect;
          }),
        },
      }),
      model: 'ok',
      concurrency: 3,
    });

    // Act
    const reading = (async () => {
      for await (const _ of batch.send({
        requests: [
          ...textRequests(['q1', 'q2']),
          { id: 'q3', type: 'text', model: 'broken', prompt: 'p' },
        ],
        output: Output.object({ schema: score }),
        signal: undefined,
      })) {
        await idle();
        break;
      }
    })();

    // Assert
    await assert.rejects(reading, (error) => error === defect);
  });

  test('that leaves the loop after a model had no price gets the UnknownPriceError', async () => {
    // Arrange
    const batch = new LocalBatch({
      provider: new MockProviderV4({
        languageModels: {
          ok: haiku(async () => reply('{"score":2}')),
          unpriced: new MockLanguageModelV4({
            provider: 'anthropic.messages',
            modelId: 'unpriced-model',
            doGenerate: async () => reply('{"score":1}'),
          }),
        },
      }),
      model: 'ok',
      concurrency: 3,
    });

    // Act
    const reading = (async () => {
      for await (const _ of batch.send({
        requests: [
          ...textRequests(['q1', 'q2']),
          { id: 'q3', type: 'text', model: 'unpriced', prompt: 'p' },
        ],
        output: Output.object({ schema: score }),
        signal: undefined,
      })) {
        await idle();
        break;
      }
    })();

    // Assert
    await assert.rejects(reading, UnknownPriceError);
  });

  test("that leaves the loop after the caller's abort cut a call gets the signal's reason", async () => {
    // Arrange
    const controller = new AbortController();
    const reason = new Error('the caller stopped');
    const slow = haiku(async ({ abortSignal }) => {
      assert.ok(abortSignal);
      await once(abortSignal, 'abort');
      throw abortSignal.reason;
    });
    const batch = new LocalBatch({
      provider: new MockProviderV4({
        languageModels: { ok: haiku(async () => reply('{"score":2}')), slow },
      }),
      model: 'ok',
      concurrency: 2,
    });

    // Act
    const reading = (async () => {
      for await (const _ of batch.send({
        requests: [
          { id: 'q1', type: 'text', model: 'slow', prompt: 'p' },
          ...textRequests(['q2']),
        ],
        output: Output.object({ schema: score }),
        signal: controller.signal,
      })) {
        controller.abort(reason);
        break;
      }
    })();

    // Assert
    await assert.rejects(reading, (error) => error === reason);
  });

  test('that throws after a defect gets its own error', async () => {
    // Arrange
    const full = new Error('the disk is full');
    const batch = new LocalBatch({
      provider: new MockProviderV4({
        languageModels: {
          ok: haiku(async () => reply('{"score":2}')),
          broken: haiku(async () => {
            throw new TypeError('a defect');
          }),
        },
      }),
      model: 'ok',
      concurrency: 2,
    });

    // Act
    const reading = (async () => {
      for await (const _ of batch.send({
        requests: [
          ...textRequests(['q1']),
          { id: 'q2', type: 'text', model: 'broken', prompt: 'p' },
        ],
        output: Output.object({ schema: score }),
        signal: undefined,
      })) {
        await idle();
        throw full;
      }
    })();

    // Assert
    await assert.rejects(reading, (error) => error === full);
  });

  test('that leaves at the last result leaves no unhandled rejection', async () => {
    // Arrange
    const unhandled: unknown[] = [];
    const record = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', record);
    try {
      const batch = new LocalBatch({
        provider: new MockProviderV4({
          languageModels: { m: haiku(async () => reply('{"score":2}')) },
        }),
        model: 'm',
        concurrency: 1,
      });

      // Act
      for await (const _ of batch.send({
        requests: textRequests(['q1']),
        output: Output.object({ schema: score }),
        signal: undefined,
      }))
        break;
      await idle();

      // Assert
      assert.deepEqual(unhandled, []);
    } finally {
      process.off('unhandledRejection', record);
    }
  });

  test('that is slow holds the calls back: a call starts only when the reader asks for the next result', async () => {
    // Arrange
    const model = haiku(async () => reply('{"score":2}'));
    const batch = new LocalBatch({
      provider: new MockProviderV4({ languageModels: { m: model } }),
      model: 'm',
      concurrency: 2,
    });
    const startedAtEachRead: number[] = [];

    // Act
    for await (const _ of batch.send({
      requests: textRequests(['q1', 'q2', 'q3', 'q4', 'q5']),
      output: Output.object({ schema: score }),
      signal: undefined,
    })) {
      await idle();
      startedAtEachRead.push(model.doGenerateCalls.length);
    }

    // Assert
    assert.deepEqual(startedAtEachRead, [2, 3, 4, 5, 5]);
  });

  test('that never reads pays for no call', async () => {
    // Arrange
    const model = haiku(async () => reply('{"score":2}'));
    const batch = new LocalBatch({
      provider: new MockProviderV4({ languageModels: { m: model } }),
      model: 'm',
      concurrency: 2,
    });

    // Act
    batch.send({
      requests: textRequests(['q1', 'q2', 'q3']),
      output: Output.object({ schema: score }),
      signal: undefined,
    });
    await idle();

    // Assert
    assert.equal(model.doGenerateCalls.length, 0);
  });
});
