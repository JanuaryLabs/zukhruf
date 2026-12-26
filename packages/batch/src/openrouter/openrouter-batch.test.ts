import assert from 'node:assert/strict';
import { access } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, test } from 'node:test';

import { calcPrice } from '@pydantic/genai-prices';
import { createClock } from '@sinonjs/fake-timers';
import { Output, experimental_getBatchStatus as getBatchStatus } from 'ai';
import { z } from 'zod';

import { TemporaryFiles } from '@zukhruf/fs';
import { TcpEndpoint } from '@zukhruf/net';
import { HttpServer } from '@zukhruf/net/http';
import { test as parameterized } from '@zukhruf/parameterized-test';

import { BatchSdkError } from '../batch-sdk-error.ts';
import type { BatchResult } from '../batch.ts';
import { ProviderBatch } from '../provider-batch.ts';
import { Route } from '../route.ts';
import { WaitForEnd } from '../sending.ts';
import { OpenRouterBatch } from './index.ts';

const model = 'deepseek/deepseek-v4.1-flash-1017:batch';
const score = z.object({ score: z.literal([0, 1, 2, 3]) });

// A batch as OpenRouter's GET /batches/{id} answers it (probed 2026-12-12),
// with no inline results.
function batch(status: string, error: string | null = null) {
  return {
    id: 'batch-1',
    object: 'batch',
    endpoint: '/v1/chat/completions',
    model: 'deepseek/deepseek-v4.1-flash-20261017',
    completion_window: '24h',
    status,
    created_at: 1797025558,
    finalized_at: status === 'completed' ? 1797025619 : null,
    provider: 'Morph',
    expires_at: 1797111958,
    request_counts: { total: 2, completed: 1, failed: 0 },
    usage: null,
    error: error === null ? null : { message: error },
  };
}

// A results row that answered: the sync chat completion that OpenRouter's
// batch gives as the row's body (probed 2026-12-12: no usage.cost).
function answered(customId: string, content: string) {
  return {
    id: `batch_req_${customId}`,
    custom_id: customId,
    response: {
      status_code: 200,
      request_id: `batchreq_${customId}`,
      body: {
        model,
        id: `gen-batch-${customId}`,
        created: 1797025561,
        system_fingerprint: null,
        object: 'chat.completion',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content, refusal: null },
            finish_reason: 'stop',
            native_finish_reason: 'stop',
            logprobs: null,
          },
        ],
        service_tier: null,
        usage: {
          prompt_tokens: 82,
          completion_tokens: 54,
          total_tokens: 136,
        },
        provider: 'Morph',
      },
    },
    error: null,
  };
}

function page(
  data: readonly unknown[],
  next: string | null = null,
): { readonly object: 'list'; readonly data: readonly unknown[] } & {
  readonly has_more: boolean;
  readonly next_cursor: string | null;
} {
  return { object: 'list', data, has_more: next !== null, next_cursor: next };
}

type Answer = {
  readonly status: number;
  readonly body: unknown;
  readonly headers?: Readonly<Record<string, string>>;
};

// OpenRouter's batch endpoints on a local port. answer gives the answer of
// each route ("POST /api/v1/batches", …) that a request with the test's API
// key takes; a request with another key gets OpenRouter's 401. Each route
// and each POST body is kept, as sent.
// An answer that is 'lost' closes the connection in place of it.
async function openRouter(
  answer: (route: string) => Answer | 'lost' | undefined,
) {
  const routes: string[] = [];
  const posted: string[] = [];
  const server = new HttpServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += String(chunk);
    const route = `${String(request.method)} ${String(request.url)}`;
    routes.push(route);
    if (request.method === 'POST') posted.push(body);
    const answered =
      request.headers.authorization === 'Bearer test-key'
        ? (answer(route) ?? {
            status: 404,
            body: { error: { message: `No route ${route}` } },
          })
        : { status: 401, body: { error: { message: 'Missing credentials' } } };
    if (answered === 'lost') {
      request.socket.destroy();
      return;
    }
    response.writeHead(answered.status, {
      'content-type': 'application/json',
      ...('headers' in answered ? answered.headers : {}),
    });
    response.end(JSON.stringify(answered.body));
  });
  const site = await server.serve(new TcpEndpoint());
  return {
    baseURL: `${site.origin}/api/v1`,
    routes,
    posted,
    [Symbol.asyncDispose]: () => site[Symbol.asyncDispose](),
  };
}

function created(): Answer {
  return { status: 202, body: { ...batch('validating'), finalized_at: null } };
}

describe('OpenRouterBatch', () => {
  test("a batch that OpenRouter fails with no output gives each request a failed result with OpenRouter's reason, and the send does not reject", async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    await using server = await openRouter((route) => {
      if (route === 'POST /api/v1/batches') return created();
      if (route === 'GET /api/v1/batches/batch-1')
        return {
          status: 200,
          body: batch('failed', 'Failed to submit batch to provider.'),
        };
      // A failed batch with no output answers an empty first page.
      if (route === 'GET /api/v1/batches/batch-1/results')
        return { status: 200, body: page([]) };
      return undefined;
    });
    const providerBatch = new ProviderBatch({
      sending: new WaitForEnd(
        new Route({
          api: new OpenRouterBatch({
            apiKey: 'test-key',
            baseURL: server.baseURL,
          }),
          model: model,
        }),
      ),
      progress: () => {},
      reference: join(directory.path, 'job.batch.json'),
      interval: 1_000,
      clock: createClock(),
    });

    // Act
    const results = await Array.fromAsync(
      providerBatch.send({
        requests: [{ id: 'q1', type: 'text', prompt: 'grade q1' }],
        output: Output.object({ schema: score }),
        signal: undefined,
      }),
    );

    // Assert
    assert.deepEqual(
      results.map((result) =>
        result.status === 'failed'
          ? [result.id, result.error.message]
          : [result.id, result.status],
      ),
      [
        [
          'q1',
          'Batch batch-1 ended as failed (failed) with no result for request q1: Failed to submit batch to provider.',
        ],
      ],
    );
  });

  test('requests of two models reject the send, and no batch is created', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    await using server = await openRouter((route) =>
      route === 'POST /api/v1/batches' ? created() : undefined,
    );
    const reference = join(directory.path, 'job.batch.json');
    const providerBatch = new ProviderBatch({
      sending: new WaitForEnd(
        new Route({
          api: new OpenRouterBatch({
            apiKey: 'test-key',
            baseURL: server.baseURL,
          }),
          model: model,
        }),
      ),
      progress: () => {},
      reference,
      interval: 1_000,
      clock: createClock(),
    });
    const other = 'openai/gpt-4o-mini';

    // Act
    const sent = Array.fromAsync(
      providerBatch.send({
        requests: [
          { id: 'q1', type: 'text', prompt: 'grade q1' },
          { id: 'q2', type: 'text', model: other, prompt: 'grade q2' },
        ],
        output: Output.object({ schema: score }),
        signal: undefined,
      }),
    );

    // Assert
    await assert.rejects(
      sent,
      (error: unknown) =>
        error instanceof BatchSdkError &&
        error.type === 'AI_InvalidArgumentError' &&
        error.message.includes(model) &&
        error.message.includes(other),
    );
    assert.deepEqual(server.routes, []);
    await assert.rejects(access(reference), { code: 'ENOENT' });
  });

  test("a request whose body carries OpenRouter's provider routing, which the Batch API ignores, rejects the send with its id, and no batch is created", async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    await using server = await openRouter((route) =>
      route === 'POST /api/v1/batches' ? created() : undefined,
    );
    const reference = join(directory.path, 'job.batch.json');
    const providerBatch = new ProviderBatch({
      sending: new WaitForEnd(
        new Route({
          api: new OpenRouterBatch({
            apiKey: 'test-key',
            baseURL: server.baseURL,
          }),
          model: model,
        }),
      ),
      progress: () => {},
      reference,
      interval: 1_000,
      clock: createClock(),
    });

    // Act
    const sent = Array.fromAsync(
      providerBatch.send({
        requests: [
          { id: 'q1', type: 'text', prompt: 'grade q1' },
          {
            id: 'q2',
            type: 'text',
            prompt: 'grade q2',
            providerOptions: { openrouter: { provider: { zdr: true } } },
          },
        ],
        output: Output.object({ schema: score }),
        signal: undefined,
      }),
    );

    // Assert
    await assert.rejects(
      sent,
      (error: unknown) =>
        error instanceof BatchSdkError &&
        error.type === 'AI_InvalidArgumentError' &&
        error.message.includes('(request "q2")'),
    );
    assert.deepEqual(server.routes, []);
    await assert.rejects(access(reference), { code: 'ENOENT' });
  });

  test("a row with an error and a row whose response is not 2xx come back as failed results with OpenRouter's message, beside a succeeded one", async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    await using server = await openRouter((route) => {
      if (route === 'POST /api/v1/batches') return created();
      if (route === 'GET /api/v1/batches/batch-1')
        return { status: 200, body: batch('completed') };
      if (route === 'GET /api/v1/batches/batch-1/results')
        return {
          status: 200,
          body: page([
            {
              id: 'batch_req_q1',
              custom_id: 'q1',
              response: null,
              error: {
                type: 'invalid_request_error',
                message: 'max_tokens is greater than the model limit',
                param: 'max_tokens',
                error_type: 'invalid_request',
              },
            },
            {
              id: 'batch_req_q2',
              custom_id: 'q2',
              response: {
                status_code: 429,
                request_id: 'batchreq_q2',
                body: {
                  error: { code: 429, message: 'Provider is rate limited' },
                },
              },
              error: null,
            },
            answered('q3', '{"score":2}'),
          ]),
        };
      return undefined;
    });
    const providerBatch = new ProviderBatch({
      sending: new WaitForEnd(
        new Route({
          api: new OpenRouterBatch({
            apiKey: 'test-key',
            baseURL: server.baseURL,
          }),
          model: model,
        }),
      ),
      progress: () => {},
      reference: join(directory.path, 'job.batch.json'),
      interval: 1_000,
      clock: createClock(),
    });

    // Act
    const results = await Array.fromAsync(
      providerBatch.send({
        requests: ['q1', 'q2', 'q3'].map((id) => ({
          id,
          type: 'text' as const,
          prompt: `grade ${id}`,
        })),
        output: Output.object({ schema: score }),
        signal: undefined,
      }),
    );

    // Assert
    assert.deepEqual(
      results.map((result) => {
        switch (result.status) {
          case 'succeeded':
            return [result.id, result.status, result.output];
          case 'failed':
            return [result.id, result.status, result.error.message];
          default:
            return [result.id, result.status];
        }
      }),
      [
        ['q1', 'failed', 'max_tokens is greater than the model limit'],
        ['q2', 'failed', 'Provider is rate limited'],
        ['q3', 'succeeded', { score: 2 }],
      ],
    );
  });

  test("the batch create puts endpoint, model and provider before requests, and each request's body is the one OpenRouter's chat model builds, with the output's schema", async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    await using server = await openRouter((route) => {
      if (route === 'POST /api/v1/batches') return created();
      if (route === 'GET /api/v1/batches/batch-1')
        return { status: 200, body: batch('completed') };
      if (route === 'GET /api/v1/batches/batch-1/results')
        return {
          status: 200,
          body: page([answered('q1', '{"score":3}')]),
        };
      return undefined;
    });
    const providerBatch = new ProviderBatch({
      sending: new WaitForEnd(
        new Route({
          api: new OpenRouterBatch({
            apiKey: 'test-key',
            baseURL: server.baseURL,
            provider: { only: ['morph'], allow_fallbacks: false },
          }),
          model: model,
        }),
      ),
      progress: () => {},
      reference: join(directory.path, 'job.batch.json'),
      interval: 1_000,
      clock: createClock(),
    });

    // Act
    await Array.fromAsync(
      providerBatch.send({
        requests: [
          {
            id: 'q1',
            type: 'text',
            prompt: 'grade q1',
            maxOutputTokens: 200,
          },
        ],
        output: Output.object({ schema: score }),
        signal: undefined,
      }),
    );

    // Assert
    const [sent] = server.posted;
    if (sent === undefined) throw new Error('The batch posted nothing');
    const create: unknown = JSON.parse(sent);
    if (typeof create !== 'object' || create === null)
      throw new TypeError('The batch posted no object');
    assert.deepEqual(Object.keys(create), [
      'endpoint',
      'model',
      'provider',
      'requests',
    ]);
    assert.deepEqual(create, {
      endpoint: '/v1/chat/completions',
      model,
      provider: { only: ['morph'], allow_fallbacks: false },
      requests: [
        {
          custom_id: 'q1',
          body: {
            model,
            max_tokens: 200,
            response_format: {
              type: 'json_schema',
              json_schema: {
                schema: {
                  $schema: 'http://json-schema.org/draft-07/schema#',
                  type: 'object',
                  properties: {
                    score: { type: 'number', enum: [0, 1, 2, 3] },
                  },
                  required: ['score'],
                  additionalProperties: false,
                },
                strict: true,
                name: 'response',
              },
            },
            messages: [{ role: 'user', content: 'grade q1' }],
          },
        },
      ],
    });
  });

  test('a routing with no provider list sends allow_fallbacks alone, at the top level of the batch create', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    await using server = await openRouter((route) => {
      if (route === 'POST /api/v1/batches') return created();
      if (route === 'GET /api/v1/batches/batch-1')
        return { status: 200, body: batch('completed') };
      if (route === 'GET /api/v1/batches/batch-1/results')
        return { status: 200, body: page([answered('q1', '{"score":3}')]) };
      return undefined;
    });
    const providerBatch = new ProviderBatch({
      sending: new WaitForEnd(
        new Route({
          api: new OpenRouterBatch({
            apiKey: 'test-key',
            baseURL: server.baseURL,
            provider: { allow_fallbacks: false },
          }),
          model: model,
        }),
      ),
      progress: () => {},
      reference: join(directory.path, 'job.batch.json'),
      interval: 1_000,
      clock: createClock(),
    });

    // Act
    await Array.fromAsync(
      providerBatch.send({
        requests: [{ id: 'q1', type: 'text', prompt: 'grade q1' }],
        output: Output.object({ schema: score }),
        signal: undefined,
      }),
    );

    // Assert
    const [sent] = server.posted;
    if (sent === undefined) throw new Error('The batch posted nothing');
    const create = z
      .object({
        provider: z.unknown(),
        requests: z.array(
          z.object({ body: z.record(z.string(), z.unknown()) }),
        ),
      })
      .parse(JSON.parse(sent));
    assert.deepEqual(create.provider, { allow_fallbacks: false });
    assert.deepEqual(
      create.requests.map((request) => 'provider' in request.body),
      [false],
    );
  });

  test('results on two pages, in another order than the requests, come back by custom_id, parsed and priced at the batch price of the model', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    await using server = await openRouter((route) => {
      if (route === 'POST /api/v1/batches') return created();
      if (route === 'GET /api/v1/batches/batch-1')
        return { status: 200, body: batch('completed') };
      if (route === 'GET /api/v1/batches/batch-1/results')
        return {
          status: 200,
          body: page(
            [answered('q3', '{"score":0}'), answered('q1', '{"score":3}')],
            'cursor-2',
          ),
        };
      if (route === 'GET /api/v1/batches/batch-1/results?cursor=cursor-2')
        return { status: 200, body: page([answered('q2', '{"score":1}')]) };
      return undefined;
    });
    const providerBatch = new ProviderBatch({
      sending: new WaitForEnd(
        new Route({
          api: new OpenRouterBatch({
            apiKey: 'test-key',
            baseURL: server.baseURL,
          }),
          model: model,
        }),
      ),
      progress: () => {},
      reference: join(directory.path, 'job.batch.json'),
      interval: 1_000,
      clock: createClock(),
    });

    // Act
    const results: BatchResult[] = await Array.fromAsync(
      providerBatch.send({
        requests: ['q1', 'q2', 'q3'].map((id) => ({
          id,
          type: 'text' as const,
          prompt: `grade ${id}`,
        })),
        output: Output.object({ schema: score }),
        signal: undefined,
      }),
    );

    // Assert
    const price = calcPrice({ input_tokens: 82, output_tokens: 54 }, model, {
      providerId: 'openrouter',
      priceContext: { processing: 'batch' },
    });
    if (price === null) throw new Error(`No price of ${model}`);
    assert.deepEqual(
      results.map((result) =>
        result.status === 'succeeded'
          ? [result.id, result.output, result.cost?.total_price]
          : [result.id, result.status],
      ),
      [
        ['q3', { score: 0 }, price.total_price],
        ['q1', { score: 3 }, price.total_price],
        ['q2', { score: 1 }, price.total_price],
      ],
    );
  });

  void parameterized.each(
    [
      ['validating', 'pending'],
      ['in_progress', 'pending'],
      ['finalizing', 'pending'],
      ['completed', 'completed'],
      ['failed', 'failed'],
      ['expired', 'failed'],
      ['cancelled', 'failed'],
    ] as const,
    ([raw, normalized]) =>
      test(`OpenRouter's batch status ${raw} is the AI SDK's ${normalized}`, async () => {
        // Arrange
        await using server = await openRouter((route) =>
          route === 'GET /api/v1/batches/batch-1'
            ? { status: 200, body: batch(raw) }
            : undefined,
        );
        const provider = new OpenRouterBatch({
          apiKey: 'test-key',
          baseURL: server.baseURL,
        });

        // Act
        const status = await getBatchStatus({
          provider,
          batch: { version: 2, id: 'batch-1', provider: provider.provider },
        });

        // Assert
        assert.deepEqual(status, {
          status: normalized,
          rawStatus: raw,
          requestCounts: { total: 2, pending: 1, completed: 1, failed: 0 },
          createdAt: '2026-12-11T21:45:58.000Z',
          expiresAt: '2026-12-12T21:45:58.000Z',
        });
      }),
  );

  test('a lost status check and a lost read of the results are asked again, and the create is sent once', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    const lost = new Set<string>();
    const answers = new Map<string, Answer>([
      ['POST /api/v1/batches', created()],
      [
        'GET /api/v1/batches/batch-1',
        { status: 200, body: batch('completed') },
      ],
      [
        'GET /api/v1/batches/batch-1/results',
        { status: 200, body: page([answered('q1', '{"score":3}')]) },
      ],
    ]);
    await using server = await openRouter((route) => {
      if (route.startsWith('GET') && !lost.has(route)) {
        lost.add(route);
        return 'lost';
      }
      return answers.get(route);
    });
    const send = new ProviderBatch({
      sending: new WaitForEnd(
        new Route({
          api: new OpenRouterBatch({
            apiKey: 'test-key',
            baseURL: server.baseURL,
          }),
          model,
        }),
      ),
      reference: join(directory.path, 'job.batch.json'),
      interval: 1_000,
      clock: createClock(),
      progress: () => {},
    }).send({
      requests: [{ id: 'q1', type: 'text', prompt: 'grade q1' }],
      output: Output.object({ schema: score }),
      signal: undefined,
    });

    // Act
    const results = await Array.fromAsync(send);

    // Assert
    assert.deepEqual(
      results.map(({ id, status }) => ({ id, status })),
      [{ id: 'q1', status: 'succeeded' }],
    );
    assert.deepEqual(server.routes, [
      'POST /api/v1/batches',
      'GET /api/v1/batches/batch-1',
      'GET /api/v1/batches/batch-1',
      'GET /api/v1/batches/batch-1/results',
      'GET /api/v1/batches/batch-1/results',
    ]);
  });

  test('a batch that OpenRouter answers with 503 and Retry-After, just after its create, is pending', async () => {
    // Arrange
    await using server = await openRouter((route) =>
      route === 'GET /api/v1/batches/batch-1'
        ? {
            status: 503,
            headers: { 'retry-after': '1' },
            body: {
              error: {
                code: 503,
                message:
                  'Batch job batch-1 was just accepted and is not readable yet.',
              },
            },
          }
        : undefined,
    );
    const provider = new OpenRouterBatch({
      apiKey: 'test-key',
      baseURL: server.baseURL,
    });

    // Act
    const status = await getBatchStatus({
      provider,
      batch: { version: 2, id: 'batch-1', provider: provider.provider },
    });

    // Assert
    assert.deepEqual(status, { status: 'pending', rawStatus: 'accepted' });
  });
});
