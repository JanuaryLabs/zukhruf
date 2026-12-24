import assert from 'node:assert/strict';
import { once } from 'node:events';
import {
  type IncomingMessage,
  type ServerResponse,
  createServer,
} from 'node:http';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { describe, test } from 'node:test';
import { Worker } from 'node:worker_threads';

import { createAnthropic } from '@ai-sdk/anthropic';
import type { Experimental_BatchV4 } from '@ai-sdk/provider';
import { calcPrice } from '@pydantic/genai-prices';
import { createClock } from '@sinonjs/fake-timers';
import { Output } from 'ai';
import { MockLanguageModelV4, MockProviderV4 } from 'ai/test';
import { z } from 'zod';

import { Latch } from '@zukhruf/async';
import { TemporaryFiles } from '@zukhruf/fs';
import { TcpEndpoint } from '@zukhruf/net';
import { HttpServer } from '@zukhruf/net/http';

import { AnthropicTokenCounter } from './anthropic/index.ts';
import { BatchMismatchError } from './batch-mismatch-error.ts';
import type { BatchRequest } from './batch.ts';
import { LocalBatch } from './local-batch.ts';
import { ProviderBatch } from './provider-batch.ts';
import { Route } from './route.ts';
import { Failover, NoNewCompletedFor, WaitForEnd } from './sending.ts';
import { UnknownPriceError } from './unknown-price-error.ts';

const score = z.object({ score: z.literal([0, 1, 2, 3]) });

const countBody = z.object({
  messages: z.tuple([
    z.object({
      content: z.tuple([
        z.object({ type: z.literal('text'), text: z.string() }),
      ]),
    }),
  ]),
});

// Anthropic's API on a local port. It answers a count_tokens call with the
// input tokens that inputTokens gives for the request's one prompt, and
// every other call with 404. received holds each call that reached it, with
// its JSON body and its x-api-key. A body it cannot read gets 500, so the
// count fails.
async function anthropicApi(inputTokens: (prompt: string) => Promise<number>) {
  const received: {
    readonly route: string;
    readonly body: unknown;
    readonly apiKey: string | undefined;
  }[] = [];
  async function answer(request: IncomingMessage, response: ServerResponse) {
    const route = `${String(request.method)} ${String(request.url)}`;
    const body: unknown = JSON.parse((await text(request)) || 'null');
    const apiKey = request.headers['x-api-key'];
    received.push({
      route,
      body,
      apiKey: Array.isArray(apiKey) ? apiKey.join(', ') : apiKey,
    });
    if (route !== 'POST /v1/messages/count_tokens') {
      response.writeHead(404).end();
      return;
    }
    const [{ content }] = countBody.parse(body).messages;
    const input_tokens = await inputTokens(content[0].text);
    response
      .writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify({ input_tokens }));
  }
  const server = createServer((request, response) => {
    answer(request, response).catch((error: unknown) => {
      response.writeHead(500).end(String(error));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (typeof address !== 'object' || address === null)
    throw new TypeError('The server listens on no port');
  return {
    baseURL: `http://127.0.0.1:${address.port}/v1`,
    received,
    async [Symbol.asyncDispose]() {
      server.closeAllConnections();
      server.close();
      await once(server, 'close');
    },
  };
}

// Counts of the two prompts of `requests`.
async function promptTokens(prompt: string): Promise<number> {
  const tokens = new Map([
    ['grade q1', 100],
    ['grade q2', 200],
  ]).get(prompt);
  if (tokens === undefined)
    throw new Error(`No count for the prompt ${prompt}`);
  return tokens;
}

const requests: readonly BatchRequest[] = [
  {
    id: 'q1',
    type: 'text',
    instructions: 'You grade.',
    prompt: 'grade q1',
    temperature: 0,
    maxOutputTokens: 40,
  },
  {
    id: 'q2',
    type: 'text',
    instructions: 'You grade.',
    prompt: 'grade q2',
    temperature: 0,
    maxOutputTokens: 60,
  },
];

// Counts the one request of q1 with new AnthropicTokenCounter({ baseURL }) in
// a worker thread with env, its own copy of process.env, so the counter reads
// ANTHROPIC_API_KEY from an environment that this thread never writes. The
// worker posts the counts, or the error's name and whether it is the AI SDK's
// LoadAPIKeyError.
async function countInWorker(baseURL: string, env: NodeJS.ProcessEnv) {
  const source = `(async () => {
    const { parentPort } = await import('node:worker_threads');
    const { AnthropicTokenCounter } = await import(${JSON.stringify(import.meta.resolve('./anthropic/index.ts'))});
    const { Output } = await import(${JSON.stringify(import.meta.resolve('ai'))});
    const { LoadAPIKeyError } = await import(${JSON.stringify(import.meta.resolve('@ai-sdk/provider'))});
    try {
      const counts = await new AnthropicTokenCounter({ baseURL: ${JSON.stringify(baseURL)} }).count({
        requests: [{ id: 'q1', type: 'text', model: 'claude-haiku-5-5', prompt: 'grade q1', maxOutputTokens: 40 }],
        output: Output.text(),
        signal: undefined,
      });
      parentPort.postMessage({ counts: [...counts] });
    } catch (error) {
      parentPort.postMessage({ error: error.name, loadApiKeyError: LoadAPIKeyError.isInstance(error) });
    }
  })();`;
  const worker = new Worker(source, { eval: true, env });
  try {
    const message: unknown[] = await once(worker, 'message');
    const [result] = message;
    return result;
  } finally {
    await worker.terminate();
  }
}

// genai-prices' price of Claude Haiku 5.5 for each [input, output] usage,
// summed in that order.
function summedCost(
  usages: readonly (readonly [number, number])[],
  priceContext: { readonly processing?: 'batch' },
) {
  let sum = { input_price: 0, output_price: 0, total_price: 0 };
  for (const [input_tokens, output_tokens] of usages) {
    const price = calcPrice(
      { input_tokens, output_tokens },
      'claude-haiku-5-5',
      {
        providerId: 'anthropic',
        priceContext,
      },
    );
    assert.ok(price);
    sum = {
      input_price: sum.input_price + price.input_price,
      output_price: sum.output_price + price.output_price,
      total_price: sum.total_price + price.total_price,
    };
  }
  return sum;
}

// A batch API whose batch stays pending, so a send waits until its signal
// aborts and its reference file stays. checked resolves at the first status
// check, after the file was written.
function pendingBatchApi() {
  const checked = new Latch();
  const provider: Experimental_BatchV4 = {
    specificationVersion: 'v4',
    provider: 'anthropic.batch',
    supportedUrls: {},
    async doStartBatch() {
      return { batchId: 'batch-1', status: 'pending', warnings: [] };
    },
    async doGetBatchStatus() {
      checked.open();
      return { status: 'pending' };
    },
    async doGetBatchResults() {
      throw new TypeError('A pending batch has no results');
    },
  };
  return { provider, checked: checked.wait() };
}

describe('estimate', () => {
  test('a provider batch with an Anthropic counter gives the counted input tokens, the max output tokens and their batch price, summed over the requests', async () => {
    // Arrange
    await using api = await anthropicApi(promptTokens);
    await using directory = await new TemporaryFiles().directory('batch-');
    const batch = new ProviderBatch({
      sending: new WaitForEnd(
        new Route({
          api: createAnthropic({
            apiKey: 'test-key',
            baseURL: api.baseURL,
          }).experimental_batch(),
          model: 'claude-haiku-5-5',
          counter: new AnthropicTokenCounter({
            apiKey: 'test-key',
            baseURL: api.baseURL,
          }),
        }),
      ),
      progress: () => {},
      reference: join(directory.path, 'job.batch.json'),
      interval: 1_000,
      clock: createClock(),
    });

    // Act
    const estimate = await batch.estimate({
      requests,
      output: Output.object({ schema: score }),
      signal: undefined,
    });

    // Assert
    assert.deepEqual(estimate, {
      status: 'counted',
      requests: 2,
      inputTokens: 300,
      maxOutputTokens: 100,
      attempts: 1,
      cost: {
        low: summedCost(
          [
            [100, 0],
            [200, 0],
          ],
          { processing: 'batch' },
        ),
        high: summedCost(
          [
            [100, 40],
            [200, 60],
          ],
          { processing: 'batch' },
        ),
      },
    });
  });

  test('the Anthropic counter sends each request to count_tokens with its system and output_config and without max_tokens or temperature, and sends no Message Batch', async () => {
    // Arrange
    await using api = await anthropicApi(promptTokens);
    await using directory = await new TemporaryFiles().directory('batch-');
    const batch = new ProviderBatch({
      sending: new WaitForEnd(
        new Route({
          api: createAnthropic({
            apiKey: 'test-key',
            baseURL: api.baseURL,
          }).experimental_batch(),
          model: 'claude-haiku-5-5',
          counter: new AnthropicTokenCounter({
            apiKey: 'test-key',
            baseURL: api.baseURL,
          }),
        }),
      ),
      progress: () => {},
      reference: join(directory.path, 'job.batch.json'),
      interval: 1_000,
      clock: createClock(),
    });

    // Act
    await batch.estimate({
      requests,
      output: Output.object({ schema: score }),
      signal: undefined,
    });

    // Assert
    const format = await Output.object({ schema: score }).responseFormat;
    if (format?.type !== 'json')
      throw new TypeError('The output has no JSON format');
    assert.deepEqual(
      api.received.map(({ route }) => route),
      ['POST /v1/messages/count_tokens', 'POST /v1/messages/count_tokens'],
    );
    const expected = {
      withMessages: true,
      rest: {
        model: 'claude-haiku-5-5',
        system: [{ type: 'text', text: 'You grade.' }],
        output_config: {
          format: { type: 'json_schema', schema: format.schema },
        },
      },
    };
    assert.deepEqual(
      api.received.map(({ body }) => {
        const { messages, ...rest } = z
          .record(z.string(), z.unknown())
          .parse(body);
        return { withMessages: messages !== undefined, rest };
      }),
      [expected, expected],
    );
  });

  test('the Anthropic counter counts a send whose batch body is longer than a JavaScript string can be, each request with the betas that the whole batch needs', async () => {
    // Arrange
    let calls = 0;
    const betas = new Set<string>();
    const server = new HttpServer(async (request, response) => {
      for await (const _ of request);
      calls++;
      betas.add(String(request.headers['anthropic-beta']));
      response.end('{"input_tokens":3}');
    });
    await using site = await server.serve(new TcpEndpoint());
    const prompt = 'x'.repeat(2 ** 20);
    const counter = new AnthropicTokenCounter({
      apiKey: 'test-key',
      baseURL: `${site.origin}/v1`,
    });

    // Act
    const counts = await counter.count({
      requests: [
        // A PDF needs a beta; the other requests need none.
        {
          id: 'pdf',
          type: 'text',
          model: 'claude-haiku-5-5',
          messages: [
            {
              role: 'user',
              content: [
                {
                  type: 'file',
                  mediaType: 'application/pdf',
                  data: new Uint8Array([37, 80, 68, 70]),
                },
              ],
            },
          ],
        },
        ...Array.from({ length: 519 }, (_, index) => ({
          id: `q${index}`,
          type: 'text' as const,
          model: 'claude-haiku-5-5',
          prompt,
        })),
      ],
      output: Output.text(),
      signal: undefined,
    });

    // Assert
    assert.equal(counts.size, 520);
    assert.equal(calls, 520);
    assert.deepEqual([...betas], ['pdfs-2024-09-25']);
  });

  test('an Anthropic counter with no apiKey sends the ANTHROPIC_API_KEY of its environment as x-api-key on each count call', async () => {
    // Arrange
    await using api = await anthropicApi(promptTokens);

    // Act
    const result = await countInWorker(api.baseURL, {
      ...process.env,
      ANTHROPIC_API_KEY: 'key-from-env',
    });

    // Assert
    assert.deepEqual(result, {
      counts: [['q1', { inputTokens: 100, maxOutputTokens: 40 }]],
    });
    assert.deepEqual(
      api.received.map(({ route, apiKey }) => ({ route, apiKey })),
      [{ route: 'POST /v1/messages/count_tokens', apiKey: 'key-from-env' }],
    );
  });

  test("an Anthropic counter with no apiKey and no ANTHROPIC_API_KEY rejects with the AI SDK's LoadAPIKeyError, and calls nothing", async () => {
    // Arrange
    await using api = await anthropicApi(promptTokens);

    // Act
    const result = await countInWorker(
      api.baseURL,
      Object.fromEntries(
        Object.entries(process.env).filter(
          ([name]) => name !== 'ANTHROPIC_API_KEY',
        ),
      ),
    );

    // Assert
    assert.deepEqual(result, {
      error: 'AI_LoadAPIKeyError',
      loadApiKeyError: true,
    });
    assert.deepEqual(api.received, []);
  });

  test('a provider batch with no counter gives uncounted', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    const batch = new ProviderBatch({
      sending: new WaitForEnd(
        new Route({
          api: pendingBatchApi().provider,
          model: 'claude-haiku-5-5',
        }),
      ),
      progress: () => {},
      reference: join(directory.path, 'job.batch.json'),
      interval: 1_000,
      clock: createClock(),
    });

    // Act
    const estimate = await batch.estimate({
      requests,
      output: Output.object({ schema: score }),
      signal: undefined,
    });

    // Assert
    assert.deepEqual(estimate, {
      status: 'uncounted',
      requests: 2,
      attempts: 1,
    });
  });

  test('a local batch with no counter gives uncounted, and makes no call', async () => {
    // Arrange
    const batch = new LocalBatch({
      provider: new MockProviderV4({
        languageModels: {
          'claude-haiku-5-5': new MockLanguageModelV4({
            provider: 'anthropic.messages',
            modelId: 'claude-haiku-5-5',
            doGenerate: async () => {
              throw new TypeError('An estimate makes no call');
            },
          }),
        },
      }),
      model: 'claude-haiku-5-5',
      concurrency: 2,
    });

    // Act
    const estimate = await batch.estimate({
      requests,
      output: Output.object({ schema: score }),
      signal: undefined,
    });

    // Assert
    assert.deepEqual(estimate, {
      status: 'uncounted',
      requests: 2,
      attempts: 1,
    });
  });

  test('a local batch with an Anthropic counter prices the counted tokens at the standard price', async () => {
    // Arrange
    await using api = await anthropicApi(promptTokens);
    const batch = new LocalBatch({
      provider: new MockProviderV4({
        languageModels: {
          'claude-haiku-5-5': new MockLanguageModelV4({
            provider: 'anthropic.messages',
            modelId: 'claude-haiku-5-5',
          }),
        },
      }),
      counter: new AnthropicTokenCounter({
        apiKey: 'test-key',
        baseURL: api.baseURL,
      }),
      model: 'claude-haiku-5-5',
      concurrency: 2,
    });

    // Act
    const estimate = await batch.estimate({
      requests,
      output: Output.object({ schema: score }),
      signal: undefined,
    });

    // Assert
    assert.deepEqual(estimate, {
      status: 'counted',
      requests: 2,
      inputTokens: 300,
      maxOutputTokens: 100,
      attempts: 1,
      cost: {
        low: summedCost(
          [
            [100, 0],
            [200, 0],
          ],
          {},
        ),
        high: summedCost(
          [
            [100, 40],
            [200, 60],
          ],
          {},
        ),
      },
    });
  });

  test('a provider batch whose reference holds a batch of the same requests gives resumed, and counts nothing', async () => {
    // Arrange
    await using api = await anthropicApi(promptTokens);
    await using directory = await new TemporaryFiles().directory('batch-');
    const pending = pendingBatchApi();
    const batch = new ProviderBatch({
      sending: new WaitForEnd(
        new Route({
          api: pending.provider,
          model: 'claude-haiku-5-5',
          counter: new AnthropicTokenCounter({
            apiKey: 'test-key',
            baseURL: api.baseURL,
          }),
        }),
      ),
      progress: () => {},
      reference: join(directory.path, 'job.batch.json'),
      interval: 1_000,
      clock: createClock(),
    });
    const controller = new AbortController();
    const first = Array.fromAsync(
      batch.send({
        requests,
        output: Output.object({ schema: score }),
        signal: controller.signal,
      }),
    );
    await pending.checked;
    controller.abort(new Error('the process ended'));
    await assert.rejects(first, { message: 'the process ended' });

    // Act
    const estimate = await batch.estimate({
      requests,
      output: Output.object({ schema: score }),
      signal: undefined,
    });

    // Assert
    assert.deepEqual(estimate, { status: 'resumed', requests: 2 });
    assert.deepEqual(api.received, []);
  });

  test('a provider batch whose reference holds a batch of other requests throws BatchMismatchError', async () => {
    // Arrange
    await using api = await anthropicApi(promptTokens);
    await using directory = await new TemporaryFiles().directory('batch-');
    const pending = pendingBatchApi();
    const batch = new ProviderBatch({
      sending: new WaitForEnd(
        new Route({
          api: pending.provider,
          model: 'claude-haiku-5-5',
          counter: new AnthropicTokenCounter({
            apiKey: 'test-key',
            baseURL: api.baseURL,
          }),
        }),
      ),
      progress: () => {},
      reference: join(directory.path, 'job.batch.json'),
      interval: 1_000,
      clock: createClock(),
    });
    const controller = new AbortController();
    const first = Array.fromAsync(
      batch.send({
        requests,
        output: Output.object({ schema: score }),
        signal: controller.signal,
      }),
    );
    await pending.checked;
    controller.abort(new Error('the process ended'));
    await assert.rejects(first, { message: 'the process ended' });

    // Act
    const estimate = batch.estimate({
      requests: requests.slice(0, 1),
      output: Output.object({ schema: score }),
      signal: undefined,
    });

    // Assert
    await assert.rejects(estimate, BatchMismatchError);
    assert.deepEqual(api.received, []);
  });

  test('a request to a model with no price throws UnknownPriceError, and counts nothing', async () => {
    // Arrange
    await using api = await anthropicApi(promptTokens);
    await using directory = await new TemporaryFiles().directory('batch-');
    const batch = new ProviderBatch({
      sending: new WaitForEnd(
        new Route({
          api: pendingBatchApi().provider,
          model: 'claude-haiku-5-5',
          counter: new AnthropicTokenCounter({
            apiKey: 'test-key',
            baseURL: api.baseURL,
          }),
        }),
      ),
      progress: () => {},
      reference: join(directory.path, 'job.batch.json'),
      interval: 1_000,
      clock: createClock(),
    });

    // Act
    const estimate = batch.estimate({
      requests: [
        ...requests,
        { id: 'q3', type: 'text', model: 'no-such-model', prompt: 'grade q3' },
      ],
      output: Output.object({ schema: score }),
      signal: undefined,
    });

    // Assert
    await assert.rejects(estimate, UnknownPriceError);
    assert.deepEqual(api.received, []);
  });

  test("the signal's abort during a count rejects the estimate with its reason", async () => {
    // Arrange
    const arrived = new Latch();
    await using api = await anthropicApi(async () => {
      arrived.open();
      return new Promise<number>(() => {});
    });
    await using directory = await new TemporaryFiles().directory('batch-');
    const batch = new ProviderBatch({
      sending: new WaitForEnd(
        new Route({
          api: pendingBatchApi().provider,
          model: 'claude-haiku-5-5',
          counter: new AnthropicTokenCounter({
            apiKey: 'test-key',
            baseURL: api.baseURL,
          }),
        }),
      ),
      progress: () => {},
      reference: join(directory.path, 'job.batch.json'),
      interval: 1_000,
      clock: createClock(),
    });
    const controller = new AbortController();
    const reason = new Error('the caller stopped');

    // Act
    const estimate = batch.estimate({
      requests,
      output: Output.object({ schema: score }),
      signal: controller.signal,
    });
    await arrived.wait();
    controller.abort(reason);

    // Assert
    await assert.rejects(estimate, (error) => error === reason);
  });

  test('an estimate of no requests is counted at zero, and calls nothing', async () => {
    // Arrange
    await using api = await anthropicApi(promptTokens);
    await using directory = await new TemporaryFiles().directory('batch-');
    const batch = new ProviderBatch({
      sending: new WaitForEnd(
        new Route({
          api: pendingBatchApi().provider,
          model: 'claude-haiku-5-5',
          counter: new AnthropicTokenCounter({
            apiKey: 'test-key',
            baseURL: api.baseURL,
          }),
        }),
      ),
      progress: () => {},
      reference: join(directory.path, 'job.batch.json'),
      interval: 1_000,
      clock: createClock(),
    });
    const free = { input_price: 0, output_price: 0, total_price: 0 };

    // Act
    const estimate = await batch.estimate({
      requests: [],
      output: Output.object({ schema: score }),
      signal: undefined,
    });

    // Assert
    assert.deepEqual(estimate, {
      status: 'counted',
      requests: 0,
      inputTokens: 0,
      maxOutputTokens: 0,
      attempts: 0,
      cost: { low: free, high: free },
    });
    assert.deepEqual(api.received, []);
  });
  test('a failover over three routes of one model gives the cost of one route as low, three times its high as high, and three attempts', async () => {
    // Arrange
    await using api = await anthropicApi(promptTokens);
    await using directory = await new TemporaryFiles().directory('batch-');
    const route = () =>
      new Route({
        api: pendingBatchApi().provider,
        model: 'claude-haiku-5-5',
        counter: new AnthropicTokenCounter({
          apiKey: 'test-key',
          baseURL: api.baseURL,
        }),
      });
    const batch = new ProviderBatch({
      sending: new Failover(
        [route(), route(), route()],
        new NoNewCompletedFor(3_600_000),
      ),
      progress: () => {},
      reference: join(directory.path, 'job.batch.json'),
      interval: 1_000,
      clock: createClock(),
    });
    const high = summedCost(
      [
        [100, 40],
        [200, 60],
      ],
      { processing: 'batch' },
    );

    // Act
    const estimate = await batch.estimate({
      requests,
      output: Output.object({ schema: score }),
      signal: undefined,
    });

    // Assert
    assert.equal(estimate.status, 'counted');
    assert.equal(estimate.attempts, 3);
    assert.deepEqual(
      estimate.cost.low,
      summedCost(
        [
          [100, 0],
          [200, 0],
        ],
        { processing: 'batch' },
      ),
    );
    assert.ok(
      Math.abs(estimate.cost.high.total_price - 3 * high.total_price) < 1e-12,
    );
  });

  test("a failover whose second route runs another model prices each route at its own model's batch price: low is the first route's, high the sum of both routes' highs", async () => {
    // Arrange
    await using api = await anthropicApi(promptTokens);
    await using directory = await new TemporaryFiles().directory('batch-');
    const counter = new AnthropicTokenCounter({
      apiKey: 'test-key',
      baseURL: api.baseURL,
    });
    const batch = new ProviderBatch({
      sending: new Failover(
        [
          new Route({
            api: pendingBatchApi().provider,
            model: 'claude-haiku-5-5',
            counter,
          }),
          new Route({
            api: pendingBatchApi().provider,
            model: 'claude-sonnet-5',
            counter,
          }),
        ],
        new NoNewCompletedFor(3_600_000),
      ),
      progress: () => {},
      reference: join(directory.path, 'job.batch.json'),
      interval: 1_000,
      clock: createClock(),
    });
    // genai-prices' batch price of the counted tokens of q1 (100 in, 40 out)
    // and q2 (200 in, 60 out) under one model.
    function cost(model: string, output: boolean) {
      let total = 0;
      for (const [input_tokens, output_tokens] of [
        [100, 40],
        [200, 60],
      ] as const) {
        const price = calcPrice(
          { input_tokens, output_tokens: output ? output_tokens : 0 },
          model,
          { providerId: 'anthropic', priceContext: { processing: 'batch' } },
        );
        if (price === null) throw new Error(`No price of ${model}`);
        total += price.total_price;
      }
      return total;
    }

    // Act
    const estimate = await batch.estimate({
      requests,
      output: Output.object({ schema: score }),
      signal: undefined,
    });

    // Assert
    assert.equal(estimate.status, 'counted');
    assert.equal(estimate.attempts, 2);
    assert.ok(
      Math.abs(
        estimate.cost.low.total_price - cost('claude-haiku-5-5', false),
      ) < 1e-12,
    );
    assert.ok(
      Math.abs(
        estimate.cost.high.total_price -
          (cost('claude-haiku-5-5', true) + cost('claude-sonnet-5', true)),
      ) < 1e-12,
    );
    assert.notEqual(
      cost('claude-haiku-5-5', true),
      cost('claude-sonnet-5', true),
    );
  });
});
