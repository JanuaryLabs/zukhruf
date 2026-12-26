import assert from 'node:assert/strict';
import { once } from 'node:events';
import { describe, test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { inspect } from 'node:util';
import { Worker } from 'node:worker_threads';

import { createAnthropic } from '@ai-sdk/anthropic';
import { createOpenRouter } from '@openrouter/ai-sdk-provider';
import { calcPrice } from '@pydantic/genai-prices';
import {
  APICallError,
  DownloadError,
  EmptyResponseBodyError,
  InvalidArgumentError,
  InvalidDataContentError,
  InvalidMessageRoleError,
  InvalidPromptError,
  InvalidResponseDataError,
  InvalidToolApprovalError,
  JSONParseError,
  LoadAPIKeyError,
  LoadSettingError,
  MissingToolResultsError,
  NoObjectGeneratedError,
  NoSuchModelError,
  NoSuchProviderReferenceError,
  Output,
  RetryError,
  ToolCallNotFoundForApprovalError,
  TypeValidationError,
  UnsupportedFunctionalityError,
  UnsupportedModelVersionError,
  generateText,
} from 'ai';
import { asLanguageModelUsage } from 'ai/internal';
import { MockLanguageModelV4, MockProviderV4 } from 'ai/test';
import { z } from 'zod';

import { Latch } from '@zukhruf/async';
import { test as parameterized } from '@zukhruf/parameterized-test';

import { BatchSdkError } from './batch-sdk-error.ts';
import type { BatchResult, TokenCounter } from './batch.ts';
import { LocalBatch } from './local-batch.ts';
import { UnknownPriceError } from './unknown-price-error.ts';

// Sends five requests one by one in a worker thread with env, its own copy of
// process.env, so this thread never writes its own. languageModel is the code of
// the provider's lookup. Its fetch answers the first call with firstStatus and
// every later one with 401. The worker posts the calls that reached fetch, the
// results that the reader got, and the failure that the send rejected with.
async function sendInWorker({
  languageModel,
  firstStatus,
  env,
}: {
  readonly languageModel: string;
  readonly firstStatus: number;
  readonly env: NodeJS.ProcessEnv;
}): Promise<unknown> {
  const source = `(async () => {
    const { parentPort } = await import('node:worker_threads');
    const { createAnthropic } = await import(${JSON.stringify(import.meta.resolve('@ai-sdk/anthropic'))});
    const { createGateway, Output, wrapLanguageModel } = await import(${JSON.stringify(import.meta.resolve('ai'))});
    const { LocalBatch } = await import(${JSON.stringify(import.meta.resolve('./local-batch.ts'))});
    let calls = 0;
    const fetch = async () => {
      calls++;
      return Response.json(
        { error: { message: 'refused', type: calls === 1 && ${firstStatus} === 429 ? 'rate_limit_exceeded' : 'authentication_error' } },
        { status: calls === 1 ? ${firstStatus} : 401, headers: { 'retry-after-ms': '0' } },
      );
    };
    const batch = new LocalBatch({
      provider: { languageModel: ${languageModel} },
      model: 'claude-haiku-4-5',
      concurrency: 1,
    });
    const read = [];
    try {
      for await (const { id, status } of batch.send({
        requests: ['q1', 'q2', 'q3', 'q4', 'q5'].map((id) => ({ id, type: 'text', prompt: 'p' })),
        output: Output.text(),
        signal: undefined,
      })) read.push([id, status]);
      parentPort.postMessage({ calls, read, failure: 'none' });
    } catch (error) {
      parentPort.postMessage({ calls, read, failure: error.failure });
    }
  })();`;
  const worker = new Worker(source, { eval: true, env });
  try {
    const message: unknown[] = await once(worker, 'message');
    return message[0];
  } finally {
    await worker.terminate();
  }
}

describe('A provider package with no valid key', () => {
  test('and no key at all rejects the send of a LocalBatch, and no request leaves', async () => {
    // Arrange
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        ([name]) => name !== 'ANTHROPIC_API_KEY',
      ),
    );

    // Act
    const sent = await sendInWorker({
      languageModel: '(id) => createAnthropic({ fetch })(id)',
      firstStatus: 401,
      env,
    });

    // Assert
    assert.deepEqual(sent, {
      calls: 0,
      read: [],
      failure: { kind: 'not-configured' },
    });
  });

  // In production the AI SDK replaces a bare 401 of the AI Gateway by an error
  // of its own with no status, and leaves the one after a 429 as it is. The
  // provider name is one that genai-prices has a price for.
  void parameterized.each(
    [
      {
        name: 'on the first try',
        firstStatus: 401,
        calls: 1,
        failure: { kind: 'not-configured' },
      },
      {
        name: 'after a 429',
        firstStatus: 429,
        calls: 2,
        failure: { kind: 'refused', statusCode: 401 },
      },
    ],
    ({ name, firstStatus, calls, failure }) =>
      test(`and a 401 of the AI Gateway ${name} rejects the send of a LocalBatch in production`, async () => {
        // Arrange
        const env = { ...process.env, NODE_ENV: 'production' };

        // Act
        const sent = await sendInWorker({
          languageModel: `(id) => wrapLanguageModel({
            model: createGateway({ apiKey: 'test-key', fetch })(id),
            middleware: {},
            providerId: 'anthropic.messages',
          })`,
          firstStatus,
          env,
        });

        // Assert
        assert.deepEqual(sent, { calls, read: [], failure });
      }),
  );
});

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

  test('a model lookup whose own retries end in a NoSuchModelError is a failed result of that error', async () => {
    // Arrange
    const batch = new LocalBatch({
      provider: {
        languageModel: (modelId) => {
          throw new RetryError({
            message: 'the lookup failed',
            reason: 'errorNotRetryable',
            errors: [
              rateLimited(),
              new NoSuchModelError({ modelId, modelType: 'languageModel' }),
            ],
          });
        },
      },
      model: 'missing',
      concurrency: 1,
    });

    // Act
    const [result] = await collect(
      batch.send({
        requests: [{ id: 'q1', type: 'text', prompt: 'p' }],
        output: Output.text(),
        signal: undefined,
      }),
    );

    // Assert
    assert.equal(result?.status, 'failed');
    assert.deepEqual(result.error, {
      type: 'AI_NoSuchModelError',
      message: 'No such languageModel: missing',
    });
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
      message: 'The model call failed with HTTP 429: slow down',
      type: 'AI_APICallError',
      statusCode: 429,
    });
    const graded = results.find(({ id }) => id === 'q2');
    assert.equal(graded?.status, 'succeeded');
  });

  test('a provider that refuses each request 4 times and then answers fails them all at the default maxRetries, and answers them all at a maxRetries of 4', async () => {
    // Arrange
    const recovering = () => {
      const model: MockLanguageModelV4 = new MockLanguageModelV4({
        provider: 'anthropic.messages',
        modelId: 'claude-haiku-4-5',
        doGenerate: async () => {
          if (model.doGenerateCalls.length <= 4) throw rateLimited();
          return reply('{"score":2}');
        },
      });
      return model;
    };
    const byDefault = { first: recovering(), second: recovering() };
    const patient = { first: recovering(), second: recovering() };
    const options = { model: 'm', concurrency: 1 };
    const send = {
      requests: [
        { id: 'q1', type: 'text', model: 'first', prompt: 'p' },
        { id: 'q2', type: 'text', model: 'second', prompt: 'p' },
      ],
      output: Output.object({ schema: score }),
      signal: undefined,
    } as const;

    // Act
    const failed = await collect(
      new LocalBatch({
        ...options,
        provider: new MockProviderV4({ languageModels: byDefault }),
      }).send(send),
    );
    const answered = await collect(
      new LocalBatch({
        ...options,
        provider: new MockProviderV4({ languageModels: patient }),
        maxRetries: 4,
      }).send(send),
    );

    // Assert
    assert.deepEqual(
      failed.map((result) =>
        result.status === 'failed' ? result.error.statusCode : result.status,
      ),
      [429, 429],
    );
    assert.equal(byDefault.first.doGenerateCalls.length, 3);
    assert.equal(byDefault.second.doGenerateCalls.length, 3);
    assert.deepEqual(
      answered.map((result) =>
        result.status === 'succeeded' ? result.output : result.status,
      ),
      [{ score: 2 }, { score: 2 }],
    );
    assert.equal(patient.first.doGenerateCalls.length, 5);
    assert.equal(patient.second.doGenerateCalls.length, 5);
  });

  test('a maxRetries of 0 gives a failed result after 1 call', async () => {
    // Arrange
    const busy = new MockLanguageModelV4({
      provider: 'anthropic.messages',
      modelId: 'claude-haiku-4-5',
      doGenerate: async () => {
        throw rateLimited();
      },
    });
    const batch = new LocalBatch({
      provider: new MockProviderV4({ languageModels: { m: busy } }),
      model: 'm',
      concurrency: 1,
      maxRetries: 0,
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
    assert.equal(result?.status, 'failed');
    assert.equal(result.error.statusCode, 429);
    assert.equal(busy.doGenerateCalls.length, 1);
  });

  test('a LocalBatch with no maxRetries shows the number of retries that generateText makes by default', async () => {
    // Arrange
    const busy = new MockLanguageModelV4({
      doGenerate: async () => {
        throw rateLimited();
      },
    });
    const batch = new LocalBatch({
      provider: new MockProviderV4({ languageModels: {} }),
      model: 'm',
      concurrency: 1,
    });

    // Act
    const generated = generateText({ model: busy, prompt: 'p' });

    // Assert
    await assert.rejects(generated, { name: 'AI_RetryError' });
    assert.equal(batch.maxRetries, busy.doGenerateCalls.length - 1);
  });

  void parameterized.each([-1, 1.5, Number.NaN, Infinity], (maxRetries) =>
    test(`a maxRetries of ${maxRetries} rejects the send, and no request leaves`, async () => {
      // Arrange
      const model = new MockLanguageModelV4({
        provider: 'anthropic.messages',
        modelId: 'claude-haiku-4-5',
        doGenerate: async () => reply('{"score":2}'),
      });
      const batch = new LocalBatch({
        provider: new MockProviderV4({ languageModels: { m: model } }),
        model: 'm',
        concurrency: 1,
        maxRetries,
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
      await assert.rejects(sent, {
        name: 'RangeError',
        message: `maxRetries must be an integer of 0 or more, not ${maxRetries}`,
      });
      assert.equal(model.doGenerateCalls.length, 0);
    }),
  );

  test('a 401 after a 429 stops the batch with the status code of the 401, after 2 calls', async () => {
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
    const sent = collect(
      batch.send({
        requests: [{ id: 'q1', type: 'text', prompt: 'p' }],
        output: Output.object({ schema: score }),
        signal: undefined,
      }),
    );

    // Assert
    await assert.rejects(sent, {
      name: 'ModelCallError',
      message: 'The model call failed with HTTP 401: bad key',
      failure: { kind: 'refused', statusCode: 401 },
    });
    assert.equal(calls, 2);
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
      message: 'The model call got no answer: Cannot connect to API: refused',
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

  test('an unfit reply that ends the own retries of a model after a 429 is succeeded with an outputError, and keeps its text, usage and cost', async () => {
    // Arrange
    let outerCalls = 0;
    let innerCalls = 0;
    const inner = haiku(async () => {
      innerCalls++;
      if (innerCalls === 1) throw rateLimited();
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
    });
    const outer = haiku(async () => {
      outerCalls++;
      if (outerCalls === 1) throw rateLimited();
      const { text } = await generateText({ model: inner, prompt: 'p' });
      return reply(text);
    });
    const batch = new LocalBatch({
      provider: new MockProviderV4({ languageModels: { m: outer } }),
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
    assert.equal(outerCalls, 2);
    assert.equal(innerCalls, 2);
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

  test("an unfit reply that a model throws when the abort ends the model's own check is still read, with its text, usage and cost", async () => {
    // Arrange
    const controller = new AbortController();
    const reason = new Error('the caller stopped');
    const checking = haiku(async ({ abortSignal }) => {
      assert.ok(abortSignal);
      await once(abortSignal, 'abort');
      throw new NoObjectGeneratedError({
        message: 'the check was ended',
        cause: reason,
        text: '{"sco',
        response: {
          id: 'r1',
          timestamp: new Date(0),
          modelId: 'claude-haiku-4-5',
        },
        usage: asLanguageModelUsage(reply('').usage),
        finishReason: 'stop',
      });
    });
    const batch = new LocalBatch({
      provider: new MockProviderV4({
        languageModels: {
          ok: haiku(async () => reply('{"score":2}')),
          checking,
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
          { id: 'q1', type: 'text', model: 'checking', prompt: 'p' },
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
    const unfit = read.find(({ id }) => id === 'q1');
    assert.equal(unfit?.status, 'succeeded');
    assert.equal(unfit.outputError?.type, 'AI_NoObjectGeneratedError');
    assert.equal(unfit.text, '{"sco');
    assert.equal(unfit.usage.inputTokens, 10);
    assert.deepEqual(unfit.cost, standardCost());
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

  test("a call that an abort with another call's RetryError cut after a 429 gives no result", async () => {
    // Arrange
    const controller = new AbortController();
    const reason = new RetryError({
      message: 'another call failed',
      reason: 'maxRetriesExceeded',
      errors: [rateLimited()],
    });
    let calls = 0;
    const batch = new LocalBatch({
      provider: new MockProviderV4({
        languageModels: {
          m: haiku(async () => {
            calls++;
            if (calls === 1) throw rateLimited();
            controller.abort(reason);
            throw reason;
          }),
        },
      }),
      model: 'm',
      concurrency: 1,
    });

    // Act
    const sent = batch.send({
      requests: textRequests(['q1']),
      output: Output.text(),
      signal: controller.signal,
    });
    const first = sent[Symbol.asyncIterator]().next();

    // Assert
    await assert.rejects(first, (error) => error === reason);
  });

  const unfit = new NoObjectGeneratedError({
    message: 'the reply was cut',
    text: 'the answer of another call',
    response: {
      id: 'r1',
      timestamp: new Date(0),
      modelId: 'claude-haiku-4-5',
    },
    usage: asLanguageModelUsage(reply('').usage),
    finishReason: 'length',
  });
  void parameterized.each(
    [
      { name: "another call's NoObjectGeneratedError", reason: unfit },
      {
        name: 'a RetryError over one',
        reason: new RetryError({
          message: 'another call failed',
          reason: 'errorNotRetryable',
          errors: [rateLimited(), unfit],
        }),
      },
    ],
    ({ name, reason }) =>
      test(`a call that an abort with ${name} cut after a 429 gives no result`, async () => {
        // Arrange
        const controller = new AbortController();
        let calls = 0;
        const batch = new LocalBatch({
          provider: new MockProviderV4({
            languageModels: {
              m: haiku(async () => {
                calls++;
                if (calls === 1) throw rateLimited();
                controller.abort(reason);
                throw reason;
              }),
            },
          }),
          model: 'm',
          concurrency: 1,
        });

        // Act
        const sent = batch.send({
          requests: textRequests(['q1']),
          output: Output.text(),
          signal: controller.signal,
        });
        const first = sent[Symbol.asyncIterator]().next();

        // Assert
        await assert.rejects(first, (error) => error === reason);
      }),
  );

  void parameterized.each(
    [
      { name: 'a TypeError', last: new TypeError('a defect') },
      { name: 'null', last: null },
    ],
    ({ name, last }: { readonly name: string; readonly last: unknown }) =>
      test(`${name} that ends the own retries of a model stops the batch as the same value`, async () => {
        // Arrange
        let outerCalls = 0;
        let innerCalls = 0;
        const inner = haiku(async () => {
          innerCalls++;
          if (innerCalls === 1) throw rateLimited();
          throw last;
        });
        const outer = haiku(async () => {
          outerCalls++;
          if (outerCalls === 1) throw rateLimited();
          const { text } = await generateText({ model: inner, prompt: 'p' });
          return reply(text);
        });
        const batch = new LocalBatch({
          provider: new MockProviderV4({ languageModels: { m: outer } }),
          model: 'm',
          concurrency: 1,
        });

        // Act
        const sent = collect(
          batch.send({
            requests: textRequests(['q1']),
            output: Output.text(),
            signal: undefined,
          }),
        );

        // Assert
        await assert.rejects(sent, (error) => error === last);
      }),
  );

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

// What a request or an answer holds, and no failed result may.
const secret = 'the private text';

// A key of a shape that the providers use.
const key = 'sk-ant-api03-abcdefghijklmnop1234567890';

// The error of a call, with the secret in each field that takes a value. A lost
// connection has no status. An answer that cannot be read has no data.
function callError(answer: {
  readonly message: string;
  readonly statusCode?: number;
}): APICallError {
  return new APICallError({
    ...answer,
    url: 'https://provider.test/v1',
    requestBodyValues: { prompt: secret },
    responseBody: secret,
    isRetryable: false,
  });
}

const leftOut = (type: string) => ({
  type,
  message: `${type} was thrown. Its message can hold a request or an answer, so it is left out.`,
});

// A LocalBatch through the real provider package, whose calls this fetch answers.
function anthropicBatch(fetch: () => Promise<Response>): LocalBatch {
  const anthropic = createAnthropic({ apiKey: 'test-key', fetch });
  return new LocalBatch({
    provider: { languageModel: (id) => anthropic(id) },
    model: 'claude-haiku-4-5',
    concurrency: 1,
  });
}

function openRouterBatch(fetch: () => Promise<Response>): LocalBatch {
  const openrouter = createOpenRouter({ apiKey: 'test-key', fetch });
  return new LocalBatch({
    provider: { languageModel: (id) => openrouter.languageModel(id) },
    model: 'anthropic/claude-haiku-4.5',
    concurrency: 1,
  });
}

describe('A failed result of a LocalBatch', () => {
  void parameterized.each(
    [
      {
        name: 'a refusal',
        error: callError({ message: 'the credit is used up', statusCode: 400 }),
        expected: {
          type: 'AI_APICallError',
          message: 'The model call failed with HTTP 400: the credit is used up',
          statusCode: 400,
        },
      },
      {
        name: 'a lost connection',
        error: callError({ message: 'Cannot connect to API: refused' }),
        expected: {
          type: 'AI_APICallError',
          message:
            'The model call got no answer: Cannot connect to API: refused',
        },
      },
      {
        name: 'a 200 that cannot be read',
        error: callError({ message: 'Invalid JSON response', statusCode: 200 }),
        expected: {
          type: 'AI_APICallError',
          message: 'Invalid JSON response',
          statusCode: 200,
        },
      },
      {
        name: 'a 302 with words of its own',
        error: callError({ message: `moved: ${secret}`, statusCode: 302 }),
        expected: { ...leftOut('AI_APICallError'), statusCode: 302 },
      },
      {
        name: 'an unknown model',
        error: new NoSuchModelError({
          modelId: 'm9',
          modelType: 'languageModel',
        }),
        expected: {
          type: 'AI_NoSuchModelError',
          message: 'No such languageModel: m9',
        },
      },
      {
        name: 'an InvalidArgumentError',
        error: new InvalidArgumentError({
          parameter: 'topK',
          value: secret,
          message: 'topK must be a number',
        }),
        expected: {
          type: 'AI_InvalidArgumentError',
          message: 'Invalid argument for parameter topK: topK must be a number',
        },
      },
      {
        name: 'an InvalidMessageRoleError',
        error: new InvalidMessageRoleError({
          role: 'robot',
          message: 'no such role: robot',
        }),
        expected: {
          type: 'AI_InvalidMessageRoleError',
          message: 'no such role: robot',
        },
      },
      {
        name: 'an InvalidPromptError',
        error: new InvalidPromptError({
          prompt: secret,
          message: 'messages must not be empty',
        }),
        expected: {
          type: 'AI_InvalidPromptError',
          message: 'Invalid prompt: messages must not be empty',
        },
      },
      {
        name: 'a NoSuchProviderReferenceError',
        error: new NoSuchProviderReferenceError({
          provider: 'anthropic',
          reference: { openai: secret },
        }),
        expected: {
          type: 'AI_NoSuchProviderReferenceError',
          message:
            "No provider reference found for provider 'anthropic'. Available providers: openai",
        },
      },
      {
        name: 'an UnsupportedFunctionalityError',
        error: new UnsupportedFunctionalityError({
          functionality: 'media type: x/y',
        }),
        expected: {
          type: 'AI_UnsupportedFunctionalityError',
          message: "'media type: x/y' functionality not supported.",
        },
      },
      {
        name: 'an UnsupportedModelVersionError',
        error: new UnsupportedModelVersionError({
          version: 'v1',
          provider: 'p',
          modelId: 'm9',
        }),
        expected: {
          type: 'AI_UnsupportedModelVersionError',
          message:
            'Unsupported model version v1 for provider "p" and model "m9". AI SDK 5 only supports models that implement specification version "v2".',
        },
      },
      {
        name: 'a TypeValidationError',
        error: new TypeValidationError({
          value: { prompt: secret },
          cause: new Error('not a list'),
        }),
        expected: leftOut('AI_TypeValidationError'),
      },
      {
        name: 'a JSONParseError',
        error: new JSONParseError({
          text: secret,
          cause: new SyntaxError('no JSON'),
        }),
        expected: leftOut('AI_JSONParseError'),
      },
      {
        name: 'an InvalidResponseDataError',
        error: new InvalidResponseDataError({ data: { body: secret } }),
        expected: leftOut('AI_InvalidResponseDataError'),
      },
      {
        name: 'an InvalidDataContentError',
        error: new InvalidDataContentError({
          content: secret,
          message: `Invalid data URL format in content ${secret}`,
        }),
        expected: leftOut('AI_InvalidDataContentError'),
      },
      {
        name: 'a DownloadError',
        error: new DownloadError({
          url: `https://files.test/${secret}`,
          statusCode: 404,
          statusText: 'Not Found',
        }),
        expected: leftOut('AI_DownloadError'),
      },
      {
        name: 'a MissingToolResultsError',
        error: new MissingToolResultsError({ toolCallIds: [secret] }),
        expected: leftOut('AI_MissingToolResultsError'),
      },
      {
        name: 'an InvalidToolApprovalError',
        error: new InvalidToolApprovalError({ approvalId: secret }),
        expected: leftOut('AI_InvalidToolApprovalError'),
      },
      {
        name: 'a ToolCallNotFoundForApprovalError',
        error: new ToolCallNotFoundForApprovalError({
          toolCallId: secret,
          approvalId: 'a1',
        }),
        expected: leftOut('AI_ToolCallNotFoundForApprovalError'),
      },
      {
        name: 'an EmptyResponseBodyError',
        error: new EmptyResponseBodyError(),
        expected: leftOut('AI_EmptyResponseBodyError'),
      },
    ],
    ({ name, error, expected }) =>
      test(`of ${name} has its type, and a message with no text of the request or the answer`, async () => {
        // Arrange
        const batch = new LocalBatch({
          provider: new MockProviderV4({
            languageModels: {
              m: haiku(async () => {
                throw error;
              }),
            },
          }),
          model: 'm',
          concurrency: 1,
        });

        // Act
        const [result] = await collect(
          batch.send({
            requests: [{ id: 'q1', type: 'text', prompt: secret }],
            output: Output.text(),
            signal: undefined,
          }),
        );

        // Assert
        assert.equal(result?.status, 'failed');
        assert.deepEqual(result.error, expected);
        assert.ok(!inspect(result, { depth: null }).includes(secret));
      }),
  );

  void parameterized.each(
    ['web_search', 'web_fetch', 'code_execution'],
    (toolName) =>
      test(`of a ${toolName} result of another shape has no text of the request, and no call is made`, async () => {
        // Arrange
        let calls = 0;
        const batch = anthropicBatch(async () => {
          calls++;
          return new Response('{}', { status: 400 });
        });

        // Act
        const [result] = await collect(
          batch.send({
            requests: [
              {
                id: 'q1',
                type: 'text',
                messages: [
                  { role: 'user', content: 'hi' },
                  {
                    role: 'assistant',
                    content: [
                      {
                        type: 'tool-call',
                        toolCallId: 't1',
                        toolName,
                        input: { type: 'code_execution' },
                        providerExecuted: true,
                      },
                      {
                        type: 'tool-result',
                        toolCallId: 't1',
                        toolName,
                        output: {
                          type: 'json',
                          value: {
                            note: secret,
                            type: 'code_execution_result',
                          },
                        },
                      },
                    ],
                  },
                  { role: 'user', content: 'go on' },
                ],
              },
            ],
            output: Output.text(),
            signal: undefined,
          }),
        );

        // Assert
        assert.equal(result?.status, 'failed');
        assert.deepEqual(result.error, leftOut('AI_TypeValidationError'));
        assert.equal(calls, 0);
      }),
  );

  void parameterized.each(
    [
      {
        name: "a refusal has the provider's words",
        batchWith: anthropicBatch,
        status: 400,
        body: {
          type: 'error',
          error: { type: 'billing_error', message: 'the credit is used up' },
        },
        message: 'The model call failed with HTTP 400: the credit is used up',
      },
      {
        name: 'a refusal over 400 characters has at most 400',
        batchWith: anthropicBatch,
        status: 400,
        body: {
          type: 'error',
          error: { type: 'invalid_request_error', message: 'x '.repeat(400) },
        },
        message: `The model call failed with HTTP 400: ${'x '.repeat(181)}…`,
      },
      {
        name: "a refusal of OpenRouter has no page of the provider's own answer",
        batchWith: openRouterBatch,
        status: 400,
        body: {
          error: {
            code: 400,
            message: 'Provider returned error',
            metadata: {
              provider_name: 'X',
              raw: `<html><body>${secret}</body></html>`,
            },
          },
        },
        message:
          'The model call failed with HTTP 400: [X] Provider returned error',
      },
      {
        name: 'a 200 of OpenRouter with an error that quotes a key has the key masked',
        batchWith: openRouterBatch,
        status: 200,
        body: {
          error: { code: 401, message: `Incorrect API key provided: ${key}` },
        },
        message:
          'The provider refused the model call: Incorrect API key provided: [redacted]',
      },
      {
        name: 'a 200 of another shape has no text of the answer',
        batchWith: anthropicBatch,
        status: 200,
        body: { note: secret },
        message: 'Invalid JSON response',
      },
      {
        name: 'a 302 with words has none of them',
        batchWith: anthropicBatch,
        status: 302,
        body: { type: 'error', error: { type: 'moved', message: secret } },
        message: leftOut('AI_APICallError').message,
      },
    ],
    ({ name, batchWith, status, body, message }) =>
      test(`of ${name}`, async () => {
        // Arrange
        const batch = batchWith(async () => Response.json(body, { status }));

        // Act
        const [result] = await collect(
          batch.send({
            requests: [{ id: 'q1', type: 'text', prompt: secret }],
            output: Output.text(),
            signal: undefined,
          }),
        );

        // Assert
        assert.equal(result?.status, 'failed');
        assert.deepEqual(result.error, {
          type: 'AI_APICallError',
          message,
          statusCode: status,
        });
      }),
  );

  test('of a model whose own retries end in a 400 that quotes a key has the key masked', async () => {
    // Arrange
    let outerCalls = 0;
    let innerCalls = 0;
    const inner = haiku(async () => {
      innerCalls++;
      if (innerCalls === 1) throw rateLimited();
      throw callError({
        message: `Incorrect API key provided: ${key}`,
        statusCode: 400,
      });
    });
    const outer = haiku(async () => {
      outerCalls++;
      if (outerCalls === 1) throw rateLimited();
      const { text } = await generateText({ model: inner, prompt: 'p' });
      return reply(text);
    });
    const batch = new LocalBatch({
      provider: new MockProviderV4({ languageModels: { m: outer } }),
      model: 'm',
      concurrency: 1,
    });

    // Act
    const [result] = await collect(
      batch.send({
        requests: [{ id: 'q1', type: 'text', prompt: 'p' }],
        output: Output.text(),
        signal: undefined,
      }),
    );

    // Assert
    assert.equal(result?.status, 'failed');
    assert.deepEqual(result.error, {
      type: 'AI_APICallError',
      message:
        'The model call failed with HTTP 400: Incorrect API key provided: [redacted]',
      statusCode: 400,
    });
  });
});

describe('A missing or refused key of a LocalBatch', () => {
  void parameterized.each(
    [
      {
        name: 'a missing key',
        error: new LoadAPIKeyError({ message: 'the key is missing' }),
        message: 'the key is missing',
      },
      {
        name: 'a missing setting',
        error: new LoadSettingError({ message: 'the region is missing' }),
        message: 'the region is missing',
      },
    ].flatMap((row) => [
      { ...row, concurrency: 1 },
      { ...row, concurrency: 4 },
    ]),
    ({ name, error, message, concurrency }) =>
      test(`${name} stops the batch at a concurrency of ${concurrency}, after at most that many tries`, async () => {
        // Arrange
        const keyless = haiku(async () => {
          throw error;
        });
        const batch = new LocalBatch({
          provider: new MockProviderV4({ languageModels: { m: keyless } }),
          model: 'm',
          concurrency,
        });

        // Act
        const sent = collect(
          batch.send({
            requests: textRequests(['q1', 'q2', 'q3', 'q4', 'q5', 'q6']),
            output: Output.text(),
            signal: undefined,
          }),
        );

        // Assert
        await assert.rejects(sent, {
          name: 'ModelCallError',
          message,
          failure: { kind: 'not-configured' },
        });
        assert.ok(keyless.doGenerateCalls.length <= concurrency);
      }),
  );

  test('a provider that throws for its missing key at the lookup of the model stops the batch at the first lookup', async () => {
    // Arrange
    let lookups = 0;
    const batch = new LocalBatch({
      provider: {
        languageModel: () => {
          lookups++;
          throw new LoadAPIKeyError({ message: 'the key is missing' });
        },
      },
      model: 'm',
      concurrency: 1,
    });

    // Act
    const sent = collect(
      batch.send({
        requests: textRequests(['q1', 'q2', 'q3']),
        output: Output.text(),
        signal: undefined,
      }),
    );

    // Assert
    await assert.rejects(sent, {
      name: 'ModelCallError',
      message: 'the key is missing',
      failure: { kind: 'not-configured' },
    });
    assert.equal(lookups, 1);
  });

  void parameterized.each([1, 4], (concurrency) =>
    test(`a 401 on every call stops the batch at a concurrency of ${concurrency}, after at most that many calls, with the key masked`, async () => {
      // Arrange
      let calls = 0;
      const anthropic = createAnthropic({
        apiKey: 'test-key',
        fetch: async () => {
          calls++;
          return Response.json(
            {
              type: 'error',
              error: {
                type: 'authentication_error',
                message: `Incorrect API key provided: ${key}`,
              },
            },
            { status: 401 },
          );
        },
      });
      const batch = new LocalBatch({
        provider: { languageModel: (id) => anthropic(id) },
        model: 'claude-haiku-4-5',
        concurrency,
      });

      // Act
      const [sent] = await Promise.allSettled([
        collect(
          batch.send({
            requests: textRequests(['q1', 'q2', 'q3', 'q4', 'q5', 'q6']),
            output: Output.text(),
            signal: undefined,
          }),
        ),
      ]);

      // Assert
      assert.equal(sent.status, 'rejected');
      const error: unknown = sent.reason;
      assert.ok(Error.isError(error));
      assert.equal(error.name, 'ModelCallError');
      assert.equal(
        error.message,
        'The model call failed with HTTP 401: Incorrect API key provided: [redacted]',
      );
      assert.ok(!inspect(error, { depth: null }).includes(key));
      assert.notEqual(calls, 0);
      assert.ok(calls <= concurrency);
    }),
  );

  test('a 401 reaches the reader after every answer that waited, in their order, and no new call starts', async () => {
    // Arrange
    const readerIsBusy = new Latch();
    const ok = haiku(async () => reply('{"score":2}'));
    const batch = new LocalBatch({
      provider: new MockProviderV4({
        languageModels: {
          ok,
          refusing: haiku(async () => {
            await readerIsBusy.wait();
            throw callError({ message: 'bad key', statusCode: 401 });
          }),
        },
      }),
      model: 'ok',
      concurrency: 4,
    });
    const read: (readonly [id: string, status: string])[] = [];

    // Act
    const reading = (async () => {
      for await (const { id, status } of batch.send({
        requests: [
          ...textRequests(['q1', 'q2', 'q3']),
          { id: 'q4', type: 'text', model: 'refusing', prompt: 'p' },
          ...textRequests(['q5', 'q6']),
        ],
        output: Output.object({ schema: score }),
        signal: undefined,
      })) {
        read.push([id, status]);
        readerIsBusy.open();
        await idle();
      }
    })();

    // Assert
    await assert.rejects(reading, {
      name: 'ModelCallError',
      failure: { kind: 'refused', statusCode: 401 },
    });
    assert.deepEqual(read, [
      ['q1', 'succeeded'],
      ['q2', 'succeeded'],
      ['q3', 'succeeded'],
    ]);
    assert.equal(ok.doGenerateCalls.length, 3);
  });

  test("a 401 that arrives after the caller's abort gives no result, and the signal's reason comes last", async () => {
    // Arrange
    const controller = new AbortController();
    const reason = new Error('the caller stopped');
    const refusing = haiku(async ({ abortSignal }) => {
      assert.ok(abortSignal);
      await once(abortSignal, 'abort');
      throw callError({ message: 'bad key', statusCode: 401 });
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
    const read: string[] = [];

    // Act
    const reading = (async () => {
      for await (const { id } of batch.send({
        requests: [
          { id: 'q1', type: 'text', model: 'refusing', prompt: 'p' },
          ...textRequests(['q2']),
        ],
        output: Output.object({ schema: score }),
        signal: controller.signal,
      })) {
        read.push(id);
        controller.abort(reason);
      }
    })();

    // Assert
    await assert.rejects(reading, (error) => error === reason);
    assert.deepEqual(read, ['q2']);
  });

  void parameterized.each([402, 403, 404, 500], (statusCode) =>
    test(`is not what a ${statusCode} says: that request alone fails, and the next one is sent`, async () => {
      // Arrange
      const batch = new LocalBatch({
        provider: new MockProviderV4({
          languageModels: {
            ok: haiku(async () => reply('{"score":2}')),
            refusing: haiku(async () => {
              throw callError({ message: 'refused', statusCode });
            }),
          },
        }),
        model: 'ok',
        concurrency: 1,
      });

      // Act
      const results = await collect(
        batch.send({
          requests: [
            { id: 'q1', type: 'text', model: 'refusing', prompt: 'p' },
            ...textRequests(['q2']),
          ],
          output: Output.object({ schema: score }),
          signal: undefined,
        }),
      );

      // Assert
      assert.deepEqual(
        results.map((result) => [
          result.id,
          result.status,
          result.status === 'failed' && result.error.statusCode,
        ]),
        [
          ['q1', 'failed', statusCode],
          ['q2', 'succeeded', false],
        ],
      );
    }),
  );
});

describe('A paid reply of a LocalBatch', () => {
  void parameterized.each(
    [
      {
        name: 'a TypeError',
        thrown: new TypeError('a defect'),
        outputError: { type: 'TypeError', message: 'a defect' },
      },
      {
        name: 'an error of the AI SDK',
        thrown: new InvalidArgumentError({
          parameter: 'grade',
          value: 9,
          message: 'no such grade',
        }),
        outputError: {
          type: 'AI_InvalidArgumentError',
          message: 'Invalid argument for parameter grade: no such grade',
        },
      },
      {
        name: 'a string',
        thrown: 'no grade',
        outputError: { type: 'Error', message: 'no grade' },
      },
    ],
    ({
      name,
      thrown,
      outputError,
    }: {
      readonly name: string;
      readonly thrown: unknown;
      readonly outputError: { readonly type: string; readonly message: string };
    }) =>
      test(`whose own Output throws ${name} is succeeded with that outputError, and the other requests still give results`, async () => {
        // Arrange
        const text = Output.text();
        const batch = new LocalBatch({
          provider: new MockProviderV4({
            languageModels: {
              ok: haiku(async () => reply('fits')),
              odd: haiku(async () => reply('odd')),
            },
          }),
          model: 'ok',
          concurrency: 1,
        });

        // Act
        const results = await collect(
          batch.send({
            requests: [
              { id: 'q1', type: 'text', model: 'odd', prompt: 'p' },
              ...textRequests(['q2']),
            ],
            output: {
              ...text,
              parseCompleteOutput: async (options, context) => {
                if (options.text === 'odd') throw thrown;
                return text.parseCompleteOutput(options, context);
              },
            },
            signal: undefined,
          }),
        );

        // Assert
        const [odd, fits] = results;
        assert.equal(odd?.status, 'succeeded');
        assert.deepEqual(odd.outputError, outputError);
        assert.equal(odd.text, 'odd');
        assert.equal(odd.usage.inputTokens, 10);
        assert.equal(odd.usage.outputTokens, 3);
        assert.deepEqual(odd.cost, standardCost());
        assert.equal(fits?.status, 'succeeded');
        assert.equal(fits.output, 'fits');
      }),
  );

  test('that is the JSON null is succeeded with the output null', async () => {
    // Arrange
    const batch = new LocalBatch({
      provider: new MockProviderV4({
        languageModels: { m: haiku(async () => reply('null')) },
      }),
      model: 'm',
      concurrency: 1,
    });

    // Act
    const [result] = await collect(
      batch.send({
        requests: textRequests(['q1']),
        output: Output.json(),
        signal: undefined,
      }),
    );

    // Assert
    assert.equal(result?.status, 'succeeded');
    assert.equal(result.outputError, undefined);
    assert.equal(result.output, null);
  });

  test("that does not fit the output keeps the provider's response", async () => {
    // Arrange
    const batch = new LocalBatch({
      provider: new MockProviderV4({
        languageModels: {
          m: haiku(async () => ({
            ...reply('not json'),
            response: {
              id: 'r1',
              timestamp: new Date(0),
              modelId: 'claude-haiku-4-5',
            },
          })),
        },
      }),
      model: 'm',
      concurrency: 1,
    });

    // Act
    const [result] = await collect(
      batch.send({
        requests: textRequests(['q1']),
        output: Output.object({ schema: score }),
        signal: undefined,
      }),
    );

    // Assert
    assert.equal(result?.status, 'succeeded');
    assert.equal(result.outputError?.type, 'AI_NoObjectGeneratedError');
    assert.deepEqual(result.response, {
      id: 'r1',
      timestamp: '1970-01-01T00:00:00.000Z',
      modelId: 'claude-haiku-4-5',
    });
  });

  void parameterized.each(
    [
      {
        name: 'that does not fit the output',
        text: 'not json',
        output: undefined,
        outputError: 'AI_NoObjectGeneratedError',
      },
      {
        name: 'that fits the output',
        text: '{"score":2}',
        output: { score: 2 },
        outputError: undefined,
      },
    ],
    ({
      name,
      text,
      output,
      outputError,
    }: {
      readonly name: string;
      readonly text: string;
      readonly output: { readonly score: number } | undefined;
      readonly outputError: string | undefined;
    }) =>
      test(`${name} and has an Invalid Date reaches the reader with no timestamp, and the next request is sent`, async () => {
        // Arrange
        const batch = new LocalBatch({
          provider: new MockProviderV4({
            languageModels: {
              ok: haiku(async () => reply('{"score":1}')),
              undated: haiku(async () => ({
                ...reply(text),
                response: {
                  id: 'r1',
                  timestamp: new Date(Number.NaN),
                  modelId: 'claude-haiku-4-5',
                },
              })),
            },
          }),
          model: 'ok',
          concurrency: 1,
        });

        // Act
        const results = await collect(
          batch.send({
            requests: [
              { id: 'q1', type: 'text', model: 'undated', prompt: 'p' },
              ...textRequests(['q2']),
            ],
            output: Output.object({ schema: score }),
            signal: undefined,
          }),
        );

        // Assert
        const [undated, next] = results;
        assert.equal(undated?.status, 'succeeded');
        assert.equal(undated.text, text);
        assert.deepEqual(undated.output, output);
        assert.equal(undated.outputError?.type, outputError);
        assert.deepEqual(undated.response, {
          id: 'r1',
          modelId: 'claude-haiku-4-5',
        });
        assert.equal(next?.status, 'succeeded');
        assert.deepEqual(next.output, { score: 1 });
      }),
  );

  // More cached input tokens than input tokens, which genai-prices refuses.
  const impossible = {
    ...reply('').usage,
    inputTokens: { total: 10, noCache: 0, cacheRead: 50, cacheWrite: 0 },
  };
  // The usage of a server that reports none, as @ai-sdk/openai-compatible gives
  // it.
  const uncounted = {
    inputTokens: {
      total: undefined,
      noCache: undefined,
      cacheRead: undefined,
      cacheWrite: undefined,
    },
    outputTokens: { total: undefined, text: undefined, reasoning: undefined },
  };
  void parameterized.each(
    [
      {
        name: 'whose usage genai-prices refuses',
        generate: async () => ({ ...reply(secret), usage: impossible }),
        usage: impossible,
        costError: /cache_read_tokens \(50\)/,
        outputError: undefined,
      },
      {
        name: 'that a model throws as unfit, whose usage genai-prices refuses,',
        generate: async () => {
          throw new NoObjectGeneratedError({
            message: 'the reply was cut',
            text: secret,
            response: {
              id: 'r1',
              timestamp: new Date(0),
              modelId: 'claude-haiku-4-5',
            },
            usage: asLanguageModelUsage(impossible),
            finishReason: 'length',
          });
        },
        usage: impossible,
        costError: /cache_read_tokens \(50\)/,
        outputError: 'AI_NoObjectGeneratedError',
      },
      {
        name: 'with no token counts',
        generate: async () => ({ ...reply(secret), usage: uncounted }),
        usage: uncounted,
        costError: /no count of the input tokens or of the output tokens/,
        outputError: undefined,
      },
      {
        name: 'with a count of its input tokens only',
        generate: async () => ({
          ...reply(secret),
          usage: { ...reply('').usage, outputTokens: uncounted.outputTokens },
        }),
        usage: { ...reply('').usage, outputTokens: uncounted.outputTokens },
        costError: /no count of the input tokens or of the output tokens/,
        outputError: undefined,
      },
    ],
    ({
      name,
      generate,
      usage,
      costError,
      outputError,
    }: {
      readonly name: string;
      readonly generate: MockLanguageModelV4['doGenerate'];
      readonly usage: Parameters<typeof asLanguageModelUsage>[0];
      readonly costError: RegExp;
      readonly outputError: string | undefined;
    }) =>
      test(`${name} is succeeded with a costError and no cost, keeps its text and usage, and the next request is sent`, async () => {
        // Arrange
        const batch = new LocalBatch({
          provider: new MockProviderV4({
            languageModels: {
              ok: haiku(async () => reply('fits')),
              unpriceable: haiku(generate),
            },
          }),
          model: 'ok',
          concurrency: 1,
        });

        // Act
        const results = await collect(
          batch.send({
            requests: [
              { id: 'q1', type: 'text', model: 'unpriceable', prompt: 'p' },
              ...textRequests(['q2']),
            ],
            output: Output.text(),
            signal: undefined,
          }),
        );

        // Assert
        const [unpriced, next] = results;
        assert.equal(unpriced?.id, 'q1');
        assert.equal(unpriced.status, 'succeeded');
        assert.equal(unpriced.cost, undefined);
        assert.equal(unpriced.costError.type, 'Error');
        assert.match(unpriced.costError.message, costError);
        assert.equal(unpriced.text, secret);
        assert.equal(unpriced.usage.inputTokens, usage.inputTokens.total);
        assert.equal(unpriced.usage.outputTokens, usage.outputTokens.total);
        assert.equal(unpriced.outputError?.type, outputError);
        assert.equal(next?.id, 'q2');
        assert.equal(next.status, 'succeeded');
        assert.deepEqual(next.cost, standardCost());
      }),
  );
});

describe('What a LocalBatch sends', () => {
  test('is read from it: the model, provider options, counter, concurrency and maxRetries it was built with', () => {
    // Arrange
    const sent = {
      model: 'claude-haiku-4-5',
      providerOptions: { anthropic: { effort: 'low' } },
      counter: { count: async () => new Map() },
      concurrency: 8,
      maxRetries: 10,
    };

    // Act
    const { model, providerOptions, counter, concurrency, maxRetries } =
      new LocalBatch({
        provider: new MockProviderV4({ languageModels: {} }),
        ...sent,
      });

    // Assert
    assert.deepEqual(
      { model, providerOptions, counter, concurrency, maxRetries },
      sent,
    );
  });

  test('has no provider options and no counter when it was built without them', () => {
    // Act
    const batch = new LocalBatch({
      provider: new MockProviderV4({ languageModels: {} }),
      model: 'claude-haiku-4-5',
      concurrency: 1,
    });

    // Assert
    assert.equal(batch.providerOptions, undefined);
    assert.equal(batch.counter, undefined);
  });

  test('is counted in its type only when it was given a counter', () => {
    // Arrange
    const provider = new MockProviderV4({ languageModels: {} });
    const counter: TokenCounter = { count: async () => new Map() };
    const counted = ({ counter }: LocalBatch<TokenCounter>): TokenCounter =>
      counter;
    const options = { provider, model: 'claude-haiku-4-5', concurrency: 1 };

    // Act
    const given = counted(new LocalBatch({ ...options, counter }));
    // @ts-expect-error a local batch with no counter is not counted
    const none: unknown = counted(new LocalBatch(options));
    // @ts-expect-error a local batch that says it counts is given its counter
    const said = new LocalBatch<TokenCounter>(options);

    // Assert
    assert.equal(given, counter);
    assert.deepEqual([none, said.counter], [undefined, undefined]);
  });
});
