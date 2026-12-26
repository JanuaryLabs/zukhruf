import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { constants } from 'node:buffer';
import { chmodSync } from 'node:fs';
import { access, chmod, readFile, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { inspect } from 'node:util';

import { createAnthropic } from '@ai-sdk/anthropic';
import type {
  Experimental_BatchV4,
  Experimental_BatchV4StartOptions,
} from '@ai-sdk/provider';
import { createClock } from '@sinonjs/fake-timers';
import {
  AISDKError,
  APICallError,
  DownloadError,
  EmptyResponseBodyError,
  InvalidArgumentError,
  InvalidMessageRoleError,
  InvalidPromptError,
  InvalidResponseDataError,
  JSONParseError,
  LoadAPIKeyError,
  LoadSettingError,
  NoSuchModelError,
  NoSuchProviderReferenceError,
  Output,
  RetryError,
  TypeValidationError,
  UnsupportedFunctionalityError,
  experimental_startBatch as startBatch,
} from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { z } from 'zod';

import { report } from '@zukhruf/errors';
import { TemporaryFiles, isErrno } from '@zukhruf/fs';
import { ModelCallError } from '@zukhruf/model-middleware/calls';
import { TcpEndpoint } from '@zukhruf/net';
import { HttpServer } from '@zukhruf/net/http';
import { test as parameterized } from '@zukhruf/parameterized-test';

import { AnthropicTokenCounter } from './anthropic/index.ts';
import {
  BatchMismatchError,
  type BatchProgress,
  type BatchRequest,
  BatchSdkError,
  Failover,
  LocalBatch,
  NoNewCompletedFor,
  NoRouteStartedError,
  ProviderBatch,
  Route,
  type TokenCounter,
  UnknownPriceError,
  UnknownStartError,
  WaitForEnd,
} from './index.ts';
import { OpenRouterBatch } from './openrouter/index.ts';

const model = 'claude-haiku-5-5';
const openRouterModel = 'deepseek/deepseek-v4.1-flash-1017:batch';
const requests: readonly BatchRequest[] = [
  { id: 'q1', type: 'text', prompt: 'grade 😀 "q1"' },
  { id: 'q2', type: 'text', prompt: 'grade \ud800 q2', maxOutputTokens: 20 },
];
const options = {
  requests,
  output: Output.object({
    schema: z.object({ score: z.literal([0, 1, 2, 3]) }),
  }),
  signal: undefined,
};

const savedFile = z.object({
  attempts: z.array(z.record(z.string(), z.unknown())),
});

async function entries(reference: string) {
  return savedFile.parse(JSON.parse(await readFile(reference, 'utf8')))
    .attempts;
}

// A batch API that runs no model. start runs inside each doStartBatch, after
// the start is counted, and can throw. The batch is completed at its first
// check, or stays pending, and answers each id that it is given.
function fakeApi({
  name,
  start = async () => {},
  status = 'completed',
  ids = ['q1', 'q2'],
}: {
  readonly name: string;
  readonly start?: (options: Experimental_BatchV4StartOptions) => Promise<void>;
  readonly status?: 'pending' | 'completed';
  readonly ids?: readonly string[];
}) {
  let starts = 0;
  const api: Experimental_BatchV4 = {
    specificationVersion: 'v4',
    provider: 'anthropic.batch',
    supportedUrls: {},
    async doStartBatch(startOptions) {
      starts++;
      await start(startOptions);
      return { batchId: `${name}-1`, status: 'pending', warnings: [] };
    },
    async doGetBatchStatus() {
      return { status };
    },
    async doGetBatchResults() {
      return ReadableStream.from(
        ids.map((id) => ({
          type: 'text' as const,
          id,
          status: 'succeeded' as const,
          result: {
            content: [{ type: 'text' as const, text: '{"score":3}' }],
            finishReason: { unified: 'stop' as const, raw: 'end_turn' },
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
          },
        })),
      );
    },
  };
  return { api, starts: () => starts };
}

// The AI SDK reads its warnings logger only from this global, so each test's
// own logger is found through the scope that the test runs its send in.
const warningsLogger = new AsyncLocalStorage<() => void>();
globalThis.AI_SDK_LOG_WARNINGS = () => warningsLogger.getStore()?.();

// The two provider clients call the global fetch, so a test's own fetch is
// found the same way. Every other test gets Node's.
const scopedFetch = new AsyncLocalStorage<typeof fetch>();
const nodeFetch = globalThis.fetch;
globalThis.fetch = (input, init) =>
  (scopedFetch.getStore() ?? nodeFetch)(input, init);

type Respond = (request: IncomingMessage, response: ServerResponse) => void;

// A provider's server that reads each request to its end and then answers it
// with respond.
async function providerServer(respond: Respond) {
  let calls = 0;
  const server = new HttpServer(async (request, response) => {
    for await (const _ of request);
    calls++;
    respond(request, response);
  });
  const site = await server.serve(new TcpEndpoint());
  return {
    origin: site.origin,
    calls: () => calls,
    [Symbol.asyncDispose]: () => site[Symbol.asyncDispose](),
  };
}

// Anthropic's batch API over a local server that answers each create with
// respond.
async function anthropicApi(respond: Respond) {
  const server = await providerServer(respond);
  return {
    api: createAnthropic({
      apiKey: 'test-key',
      baseURL: `${server.origin}/v1`,
    }).experimental_batch(),
    creates: server.calls,
    [Symbol.asyncDispose]: () => server[Symbol.asyncDispose](),
  };
}

// Loses the connection inside the body of an answer with this status.
function cut(status: number): Respond {
  return (request, response) => {
    response.writeHead(status, { 'content-type': 'application/json' });
    response.write('{', () => {
      request.socket.destroy();
    });
  };
}

const losses: readonly {
  readonly lost: string;
  readonly respond: Respond;
  readonly statusCode: number | undefined;
  readonly message: string;
}[] = [
  {
    lost: 'before the answer',
    respond: (request) => {
      request.socket.destroy();
    },
    statusCode: undefined,
    message:
      'The model call got no answer: Cannot connect to API: other side closed',
  },
  {
    lost: 'in the answer',
    respond: cut(200),
    statusCode: 200,
    message:
      'The model call got no answer: Failed to process successful response',
  },
];

function answer(status: number, message: string) {
  return (_: IncomingMessage, response: ServerResponse) => {
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(
      JSON.stringify({ type: 'error', error: { type: 'test_error', message } }),
    );
  };
}

function refusals(events: readonly BatchProgress[]) {
  return events.flatMap((event) =>
    event.kind === 'refused'
      ? [
          {
            model: event.route.model,
            outcome: event.outcome,
            statusCode: event.statusCode,
            message: event.message,
          },
        ]
      : [],
  );
}

describe('ProviderBatch saves a start before its provider is asked', () => {
  test('while the provider starts the batch, the file holds the start with no batch; once it answered, the same entry with the batch', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    const reference = join(directory.path, 'nested', 'job.batch.json');
    const during: Record<string, unknown>[][] = [];
    const after: Record<string, unknown>[][] = [];
    const { api } = fakeApi({
      name: 'only',
      start: async () => {
        during.push(await entries(reference));
      },
    });
    const batch = new ProviderBatch({
      sending: new WaitForEnd(new Route({ api, model })),
      reference,
      interval: 1_000,
      clock: createClock(Date.UTC(2026, 11, 24, 10)),
      progress: () => {},
    });

    // Act
    for await (const _ of batch.send(options))
      after.push(await entries(reference));

    // Assert
    const start = {
      route: 0,
      provider: 'anthropic.batch',
      model,
      ids: ['q1', 'q2'],
      // What 0.8.753 saved for this send, so the file of a batch that it
      // started still attaches.
      sha256:
        'e6f803f7b9fd6c2ee49491eed6c0369b52f3165f0b6dd3c32c7cf07ed79a556e',
      startedAt: '2026-12-24T10:00:00.000Z',
    };
    assert.deepEqual(during, [[start]]);
    assert.deepEqual(after[0], [
      {
        ...start,
        batch: { version: 2, id: 'only-1', provider: 'anthropic.batch' },
      },
    ]);
    await assert.rejects(access(reference), { code: 'ENOENT' });
  });

  void parameterized.each(
    [
      ['that 0.8.753 saved, with no provider, model or startedAt', {}],
      [
        'that a person added the batch to, after an unknown start',
        {
          provider: 'anthropic.batch',
          model,
          startedAt: '2026-12-24T10:00:00.000Z',
        },
      ],
    ] as const,
    ([which, start]) =>
      test(`an entry ${which}, attaches to its batch and starts none`, async () => {
        // Arrange
        await using directory = await new TemporaryFiles().directory('batch-');
        const reference = join(directory.path, 'job.batch.json');
        const saved = {
          route: 0,
          batch: { version: 2, id: 'only-1', provider: 'anthropic.batch' },
          ids: ['q1', 'q2'],
          sha256:
            'e6f803f7b9fd6c2ee49491eed6c0369b52f3165f0b6dd3c32c7cf07ed79a556e',
          ...start,
        };
        await writeFile(reference, JSON.stringify({ attempts: [saved] }));
        const only = fakeApi({ name: 'only' });
        const batch = new ProviderBatch({
          sending: new WaitForEnd(new Route({ api: only.api, model })),
          reference,
          interval: 1_000,
          clock: createClock(),
          progress: () => {},
        });

        // Act
        const estimate = await batch.estimate(options);
        const results = await Array.fromAsync(batch.send(options));

        // Assert
        assert.equal(estimate.status, 'resumed');
        assert.deepEqual(
          results.map(({ id, status }) => [id, status]),
          [
            ['q1', 'succeeded'],
            ['q2', 'succeeded'],
          ],
        );
        assert.equal(only.starts(), 0);
      }),
  );

  test('a send whose JSON is longer than a JavaScript string can be completes', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    // 520 requests that share one string of 1 MiB: over V8's 536,870,888
    // characters together, and 1 MiB in memory.
    const prompt = 'x'.repeat(2 ** 20);
    const ids = Array.from({ length: 520 }, (_, index) => `q${index}`);
    const only = fakeApi({ name: 'only', ids });
    const batch = new ProviderBatch({
      sending: new WaitForEnd(new Route({ api: only.api, model })),
      reference: join(directory.path, 'job.batch.json'),
      interval: 1_000,
      clock: createClock(),
      progress: () => {},
    });

    // Act
    const results = await Array.fromAsync(
      batch.send({
        ...options,
        requests: ids.map((id) => ({ id, type: 'text', prompt })),
      }),
    );

    // Assert
    assert.equal(results.length, 520);
    assert.equal(only.starts(), 1);
  });

  test('OpenRouter gets the whole body of a create that is longer than a JavaScript string can be', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    let received = 0;
    const server = new HttpServer(async (request, response) => {
      for await (const chunk of request)
        if (chunk instanceof Buffer) received += chunk.length;
      // The batch fails, so its results are one empty page.
      const body = request.url?.endsWith('/results')
        ? { data: [], has_more: false, next_cursor: null }
        : { id: 'batch-1', status: 'failed' };
      response.end(JSON.stringify(body));
    });
    await using site = await server.serve(new TcpEndpoint());
    const prompt = 'x'.repeat(2 ** 20);
    const batch = new ProviderBatch({
      sending: new WaitForEnd(
        new Route({
          api: new OpenRouterBatch({
            apiKey: 'test-key',
            baseURL: `${site.origin}/api/v1`,
          }),
          model: 'deepseek/deepseek-v4.1-flash-1017:batch',
        }),
      ),
      reference: join(directory.path, 'job.batch.json'),
      interval: 1_000,
      clock: createClock(),
      progress: () => {},
    });

    // Act
    const results = await Array.fromAsync(
      batch.send({
        ...options,
        requests: Array.from({ length: 520 }, (_, index) => ({
          id: `q${index}`,
          type: 'text',
          prompt,
        })),
      }),
    );

    // Assert
    assert.equal(results.length, 520);
    assert.ok(received > constants.MAX_STRING_LENGTH, `${received} bytes`);
  });

  test('a file that cannot be written rejects the send before the provider is asked', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    const only = fakeApi({ name: 'only' });
    const batch = new ProviderBatch({
      sending: new WaitForEnd(new Route({ api: only.api, model })),
      reference: join(directory.path, 'job.batch.json'),
      interval: 1_000,
      clock: createClock(),
      progress: () => {},
    });
    await chmod(directory.path, 0o555);

    try {
      // Act
      const sent = Array.fromAsync(batch.send(options));

      // Assert
      await assert.rejects(sent, { code: 'EACCES' });
      assert.equal(only.starts(), 0);
    } finally {
      await chmod(directory.path, 0o755);
    }
  });

  test('an abort before the provider is asked leaves no file and starts nothing, also while the start is saved', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    const reference = join(directory.path, 'job.batch.json');
    const reason = new Error('the caller stopped');
    const only = fakeApi({ name: 'only' });
    const events: BatchProgress[] = [];
    const saving = new AbortController();
    // The time of the start is read for its entry, so this abort comes while
    // the start is saved.
    const clock = {
      ...createClock(),
      Date: {
        now: () => {
          saving.abort(reason);
          return 0;
        },
      },
    };
    const batch = new ProviderBatch({
      sending: new WaitForEnd(new Route({ api: only.api, model })),
      reference,
      interval: 1_000,
      clock,
      progress: (event) => {
        events.push(event);
      },
    });

    // Act
    const before = Array.fromAsync(
      batch.send({ ...options, signal: AbortSignal.abort(reason) }),
    );
    await assert.rejects(before, reason);
    const during = Array.fromAsync(
      batch.send({ ...options, signal: saving.signal }),
    );
    await assert.rejects(during, reason);

    // Assert
    assert.equal(only.starts(), 0);
    assert.deepEqual(events, []);
    await assert.rejects(access(reference), { code: 'ENOENT' });
  });

  test('a warnings logger that throws after the provider answered loses no batch: the rerun attaches', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    const reference = join(directory.path, 'job.batch.json');
    const only = fakeApi({ name: 'only' });
    const warning = {
      warning: { type: 'other' as const, message: 'a setting is ignored' },
    };
    const api: Experimental_BatchV4 = {
      ...only.api,
      doStartBatch: async (startOptions) => ({
        ...(await only.api.doStartBatch(startOptions)),
        warnings: [warning],
      }),
    };
    const batch = new ProviderBatch({
      sending: new WaitForEnd(new Route({ api, model })),
      reference,
      interval: 1_000,
      clock: createClock(),
      progress: () => {},
    });

    // Act
    const sent = warningsLogger.run(
      () => {
        throw new Error('the logger is closed');
      },
      () => Array.fromAsync(batch.send(options)),
    );
    await assert.rejects(sent, { message: 'the logger is closed' });
    const results = await Array.fromAsync(batch.send(options));

    // Assert
    assert.equal(results.length, 2);
    assert.equal(only.starts(), 1);
  });

  test('when the batch cannot be added to the file, the error names the batch, and the next send starts none', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    const only = fakeApi({
      name: 'only',
      start: () => chmod(directory.path, 0o555),
    });
    const batch = new ProviderBatch({
      sending: new WaitForEnd(new Route({ api: only.api, model })),
      reference: join(directory.path, 'job.batch.json'),
      interval: 1_000,
      clock: createClock(),
      progress: () => {},
    });

    try {
      // Act
      const sent = Array.fromAsync(batch.send(options));

      // Assert
      await assert.rejects(sent, /"id":"only-1"/);
      await assert.rejects(
        Array.fromAsync(batch.send(options)),
        UnknownStartError,
      );
      assert.equal(only.starts(), 1);
    } finally {
      await chmod(directory.path, 0o755);
    }
  });
});

describe('A start whose outcome is unknown', () => {
  void parameterized.each(
    [
      {
        name: 'a socket dropped after the body',
        respond: (request: IncomingMessage) => {
          request.socket.destroy();
        },
        statusCode: undefined,
      },
      {
        name: 'a 200 that cannot be read',
        respond: (_: IncomingMessage, response: ServerResponse) => {
          response.end('{"nope":1}');
        },
        statusCode: 200,
      },
      ...[408, 409, 500, 502, 504].map((status) => ({
        name: `a ${status}`,
        respond: answer(status, 'the answer was lost'),
        statusCode: status,
      })),
    ],
    ({ name, respond, statusCode }) =>
      test(`${name} keeps the entry, rejects the send, starts no other route, and no later send or estimate starts one`, async () => {
        // Arrange
        await using directory = await new TemporaryFiles().directory('batch-');
        const reference = join(directory.path, 'job.batch.json');
        await using first = await anthropicApi(respond);
        const second = fakeApi({ name: 'second' });
        const events: BatchProgress[] = [];
        const batch = new ProviderBatch({
          sending: new Failover(
            [
              new Route({ api: first.api, model }),
              new Route({ api: second.api, model: 'claude-sonnet-5' }),
            ],
            new NoNewCompletedFor(3_000),
          ),
          reference,
          interval: 1_000,
          clock: createClock(Date.UTC(2026, 11, 24, 10)),
          progress: (event) => {
            events.push(event);
          },
        });

        // Act
        const sent = Array.fromAsync(batch.send(options));
        await assert.rejects(sent, (error) => {
          assert.ok(Error.isError(error));
          assert.ok(!(error instanceof AggregateError));
          assert.deepEqual(refusals(events), [
            { model, outcome: 'unknown', statusCode, message: error.message },
          ]);
          return true;
        });

        const later = await Promise.allSettled([
          Array.fromAsync(batch.send(options)),
          batch.estimate(options),
          Array.fromAsync(
            batch.send({
              ...options,
              requests: [{ id: 'q9', type: 'text', prompt: 'other' }],
            }),
          ),
        ]);

        // Assert
        const unknown = {
          path: reference,
          provider: 'anthropic.batch',
          model,
          startedAt: '2026-12-24T10:00:00.000Z',
          requests: 2,
        };
        assert.deepEqual(
          later.map((outcome) => {
            if (outcome.status === 'fulfilled') return outcome;
            const reason: unknown = outcome.reason;
            if (!(reason instanceof UnknownStartError)) return String(reason);
            return {
              path: reason.path,
              provider: reason.provider,
              model: reason.model,
              startedAt: reason.startedAt,
              requests: reason.requests,
            };
          }),
          [unknown, unknown, unknown],
        );
        assert.equal(first.creates(), 1);
        assert.equal(second.starts(), 0);
      }),
  );

  test('an abort while the provider is asked keeps the entry, and no later send starts a batch', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    const reference = join(directory.path, 'job.batch.json');
    const controller = new AbortController();
    const reason = new Error('the caller stopped');
    const first = fakeApi({
      name: 'first',
      start: async ({ abortSignal }) => {
        controller.abort(reason);
        abortSignal?.throwIfAborted();
      },
    });
    const second = fakeApi({ name: 'second' });
    const batch = new ProviderBatch({
      sending: new Failover(
        [
          new Route({ api: first.api, model }),
          new Route({ api: second.api, model }),
        ],
        new NoNewCompletedFor(3_000),
      ),
      reference,
      interval: 1_000,
      clock: createClock(),
      progress: () => {},
    });

    // Act
    const sent = Array.fromAsync(
      batch.send({ ...options, signal: controller.signal }),
    );

    // Assert
    await assert.rejects(sent, reason);
    await assert.rejects(
      Array.fromAsync(batch.send(options)),
      UnknownStartError,
    );
    assert.equal(first.starts(), 1);
    assert.equal(second.starts(), 0);
  });

  void parameterized.each(
    ['the routes are swapped', 'only the other route is left'] as const,
    (change) =>
      test(`when ${change} after it, the next send names the provider and model that were asked, and starts nothing`, async () => {
        // Arrange
        await using directory = await new TemporaryFiles().directory('batch-');
        const reference = join(directory.path, 'job.batch.json');
        const lost = fakeApi({
          name: 'lost',
          start: async () => {
            throw new Error('the answer was lost');
          },
        });
        const other = fakeApi({ name: 'other' });
        const asked = new Route({ api: lost.api, model });
        const unasked = new Route({
          api: { ...other.api, provider: 'openrouter.batch' },
          model: 'deepseek/deepseek-v4.1-flash-1017:batch',
        });
        const settings = {
          reference,
          interval: 1_000,
          clock: createClock(Date.UTC(2026, 11, 24, 10)),
          progress: () => {},
        };
        const before = new ProviderBatch({
          sending: new WaitForEnd(asked),
          ...settings,
        });
        await assert.rejects(Array.fromAsync(before.send(options)), {
          message: 'the answer was lost',
        });
        const after = new ProviderBatch({
          sending:
            change === 'the routes are swapped'
              ? new Failover([unasked, asked], new NoNewCompletedFor(3_000))
              : new WaitForEnd(unasked),
          ...settings,
        });

        // Act
        const sent = Array.fromAsync(after.send(options));

        // Assert
        await assert.rejects(sent, (error) => {
          assert.ok(error instanceof UnknownStartError);
          assert.equal(error.provider, 'anthropic.batch');
          assert.equal(error.model, model);
          assert.match(
            error.message,
            /2 requests on claude-haiku-5-5 on anthropic\.batch at 2026-12-24T10:00:00\.000Z/,
          );
          assert.match(
            error.message,
            /"batch": \{"version":2,"id":"<its id>","provider":"anthropic\.batch"\}/,
          );
          assert.doesNotMatch(error.message, /openrouter|deepseek/);
          return true;
        });
        assert.equal(lost.starts(), 1);
        assert.equal(other.starts(), 0);
      }),
  );

  test("a send while another process still starts the same send starts nothing, and says to check for that process before the provider's list", async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    const settings = {
      reference: join(directory.path, 'job.batch.json'),
      interval: 1_000,
      clock: createClock(),
      progress: () => {},
    };
    const second = fakeApi({ name: 'second' });
    const secondSend = new ProviderBatch({
      sending: new WaitForEnd(new Route({ api: second.api, model })),
      ...settings,
    });
    const seen: unknown[] = [];
    const first = fakeApi({
      name: 'first',
      start: async () => {
        const [outcome] = await Promise.allSettled([
          Array.fromAsync(secondSend.send(options)),
        ]);
        seen.push(outcome.status === 'rejected' ? outcome.reason : outcome);
      },
    });
    const firstSend = new ProviderBatch({
      sending: new WaitForEnd(new Route({ api: first.api, model })),
      ...settings,
    });

    // Act
    const results = await Array.fromAsync(firstSend.send(options));

    // Assert
    const [error] = seen;
    assert.ok(error instanceof UnknownStartError);
    assert.match(
      error.message,
      /First make sure that no process is still sending with this file.*Then look in the list of anthropic\.batch.*If it is not, delete that one entry/,
    );
    assert.equal(second.starts(), 0);
    assert.equal(results.length, 2);
  });

  test('once a person deletes the only entry and keeps the file, an estimate reads no batch and the next send starts one', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    const reference = join(directory.path, 'job.batch.json');
    const answers = [
      async () => {
        throw new Error('the answer was lost');
      },
      async () => {},
    ];
    const only = fakeApi({
      name: 'only',
      start: async () => answers.shift()?.(),
    });
    const batch = new ProviderBatch({
      sending: new WaitForEnd(new Route({ api: only.api, model })),
      reference,
      interval: 1_000,
      clock: createClock(),
      progress: () => {},
    });
    await assert.rejects(Array.fromAsync(batch.send(options)), {
      message: 'the answer was lost',
    });
    const saved = await entries(reference);
    await writeFile(reference, JSON.stringify({ attempts: saved.slice(1) }));

    // Act
    const estimate = await batch.estimate(options);
    const results = await Array.fromAsync(batch.send(options));

    // Assert
    assert.equal(saved.length, 1);
    assert.equal(estimate.status, 'uncounted');
    assert.equal(results.length, 2);
    assert.equal(only.starts(), 2);
    await assert.rejects(access(reference), { code: 'ENOENT' });
  });

  test("a stall's successor with an unknown start keeps the stalled batch in the file, and without that one entry the next send attaches to the stalled batch", async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    const reference = join(directory.path, 'job.batch.json');
    let status: 'pending' | 'completed' = 'pending';
    const first = fakeApi({ name: 'first' });
    const stalling: Experimental_BatchV4 = {
      ...first.api,
      doGetBatchStatus: async () => ({ status }),
    };
    const second = fakeApi({
      name: 'second',
      start: async () => {
        throw new Error('the answer was lost');
      },
    });
    const batch = new ProviderBatch({
      sending: new Failover(
        [
          new Route({ api: stalling, model }),
          new Route({ api: second.api, model: 'claude-sonnet-5' }),
        ],
        // The first check already finds the first route stalled.
        new NoNewCompletedFor(0),
      ),
      reference,
      interval: 1_000,
      clock: createClock(),
      progress: () => {},
    });

    // Act
    await assert.rejects(Array.fromAsync(batch.send(options)), {
      message: 'the answer was lost',
    });
    const saved = await entries(reference);
    await assert.rejects(Array.fromAsync(batch.send(options)), {
      name: 'UnknownStartError',
      message: /claude-sonnet-5 on anthropic\.batch/,
    });
    await writeFile(
      reference,
      JSON.stringify({ attempts: saved.filter((entry) => 'batch' in entry) }),
    );
    status = 'completed';
    const results = await Array.fromAsync(batch.send(options));

    // Assert
    assert.deepEqual(
      saved.map(({ route, batch: started }) => [route, started]),
      [
        [0, { version: 2, id: 'first-1', provider: 'anthropic.batch' }],
        [1, undefined],
      ],
    );
    assert.deepEqual(
      results.map(({ id, route }) => [id, route.model]),
      [
        ['q1', model],
        ['q2', model],
      ],
    );
    assert.equal(first.starts(), 1);
    assert.equal(second.starts(), 1);
  });

  test('an entry with no batch on a route that the sending does not have throws BatchMismatchError, which says that a batch may still run', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    const reference = join(directory.path, 'job.batch.json');
    const start = {
      route: 1,
      provider: 'anthropic.batch',
      model,
      ids: ['q1', 'q2'],
      sha256: 'any',
      startedAt: '2026-12-24T10:00:00.000Z',
    };
    await writeFile(reference, JSON.stringify({ attempts: [start] }));
    const only = fakeApi({ name: 'only' });
    const batch = new ProviderBatch({
      sending: new WaitForEnd(new Route({ api: only.api, model })),
      reference,
      interval: 1_000,
      clock: createClock(),
      progress: () => {},
    });

    // Act
    const sent = Array.fromAsync(batch.send(options));

    // Assert
    await assert.rejects(sent, (error) => {
      assert.ok(error instanceof BatchMismatchError);
      assert.match(error.message, /may still run and cost money/);
      return true;
    });
    assert.equal(only.starts(), 0);
  });
});

describe('A start that proves that nothing started', () => {
  void parameterized.each([400, 503, 529], (status) =>
    test(`a ${status} leaves the file, the next route gives every result, and progress says the status and the provider's message`, async () => {
      // Arrange
      await using directory = await new TemporaryFiles().directory('batch-');
      const reference = join(directory.path, 'job.batch.json');
      await using first = await anthropicApi(
        answer(status, 'the provider said why'),
      );
      const during: unknown[] = [];
      const second = fakeApi({
        name: 'second',
        start: async () => {
          for (const { route } of await entries(reference)) during.push(route);
        },
      });
      const events: BatchProgress[] = [];
      const batch = new ProviderBatch({
        sending: new Failover(
          [
            new Route({ api: first.api, model }),
            new Route({ api: second.api, model }),
          ],
          new NoNewCompletedFor(3_000),
        ),
        reference,
        interval: 1_000,
        clock: createClock(),
        progress: (event) => {
          events.push(event);
        },
      });

      // Act
      const results = await Array.fromAsync(batch.send(options));

      // Assert
      assert.equal(results.length, 2);
      assert.deepEqual(during, [1]);
      assert.deepEqual(refusals(events), [
        {
          model,
          outcome: 'nothing-started',
          statusCode: status,
          message: `The model call failed with HTTP ${status}: the provider said why`,
        },
      ]);
    }),
  );

  test("when the entry of a refused start cannot be removed, progress says the refusal, and the error holds the provider's answer and the failed save", async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    await using first = await anthropicApi((request, response) => {
      chmodSync(directory.path, 0o555);
      answer(401, 'the key is not valid')(request, response);
    });
    const second = fakeApi({ name: 'second' });
    const events: BatchProgress[] = [];
    const batch = new ProviderBatch({
      sending: new Failover(
        [
          new Route({ api: first.api, model }),
          new Route({ api: second.api, model }),
        ],
        new NoNewCompletedFor(3_000),
      ),
      reference: join(directory.path, 'job.batch.json'),
      interval: 1_000,
      clock: createClock(),
      progress: (event) => {
        events.push(event);
      },
    });

    try {
      // Act
      const sent = Array.fromAsync(batch.send(options));

      // Assert
      await assert.rejects(sent, (error) => {
        assert.ok(error instanceof AggregateError);
        assert.match(
          error.message,
          /Nothing started.*the key is not valid.*EACCES.*Delete the entry with no batch/,
        );
        const errors: unknown[] = error.errors;
        const [refusal, unsaved] = errors;
        assert.ok(refusal instanceof ModelCallError);
        assert.deepEqual(refusal.failure, { kind: 'refused', statusCode: 401 });
        assert.ok(isErrno(unsaved, 'EACCES'));
        return true;
      });
      assert.deepEqual(refusals(events), [
        {
          model,
          outcome: 'nothing-started',
          statusCode: 401,
          message: 'The model call failed with HTTP 401: the key is not valid',
        },
      ]);
      assert.equal(second.starts(), 0);
    } finally {
      await chmod(directory.path, 0o755);
    }
  });

  test('a refused connection leaves the file, and the next route gives every result', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    const reference = join(directory.path, 'job.batch.json');
    const closed = await anthropicApi(() => {});
    await closed[Symbol.asyncDispose]();
    const second = fakeApi({ name: 'second' });
    const events: BatchProgress[] = [];
    const batch = new ProviderBatch({
      sending: new Failover(
        [
          new Route({ api: closed.api, model }),
          new Route({ api: second.api, model }),
        ],
        new NoNewCompletedFor(3_000),
      ),
      reference,
      interval: 1_000,
      clock: createClock(),
      progress: (event) => {
        events.push(event);
      },
    });

    // Act
    const results = await Array.fromAsync(batch.send(options));

    // Assert
    assert.equal(results.length, 2);
    const [refused, ...others] = refusals(events);
    assert.deepEqual(others, []);
    assert.equal(refused?.outcome, 'nothing-started');
    assert.equal(refused.statusCode, undefined);
    assert.match(refused.message, /ECONNREFUSED/);
  });

  test('a request that a batch API refuses to build leaves no file, and the next route gives every result', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    const reference = join(directory.path, 'job.batch.json');
    const second = fakeApi({ name: 'second' });
    const events: BatchProgress[] = [];
    const batch = new ProviderBatch({
      sending: new Failover(
        [
          // OpenRouterBatch refuses a request that names its own provider.
          new Route({
            api: new OpenRouterBatch({ apiKey: 'test-key' }),
            model: 'deepseek/deepseek-v4.1-flash-1017:batch',
            providerOptions: { openrouter: { provider: { zdr: true } } },
          }),
          new Route({ api: second.api, model }),
        ],
        new NoNewCompletedFor(3_000),
      ),
      reference,
      interval: 1_000,
      clock: createClock(),
      progress: (event) => {
        events.push(event);
      },
    });

    // Act
    const results = await Array.fromAsync(batch.send(options));

    // Assert
    assert.equal(results.length, 2);
    assert.deepEqual(
      refusals(events).map(({ outcome }) => outcome),
      ['nothing-started'],
    );
  });
});

function status(statusCode: number) {
  return new APICallError({
    message: `status ${statusCode}`,
    url: 'https://provider.test/batches',
    requestBodyValues: {},
    statusCode,
  });
}

// What fetch rejects with: the code is on the cause.
function unreached(code: string) {
  return new TypeError('fetch failed', {
    cause: Object.assign(new Error(code), { code }),
  });
}

const nothingStarted = [
  ...[400, 401, 402, 403, 404, 407, 410, 413, 422, 429, 499].map(status),
  // By Ezz's ruling of 2026-12-24 (ADR 0013).
  ...[503, 529].map(status),
  new InvalidArgumentError({
    parameter: 'requests',
    value: undefined,
    message: 'an argument',
  }),
  new InvalidPromptError({ prompt: undefined, message: 'a prompt' }),
  new LoadAPIKeyError({ message: 'a key' }),
  new LoadSettingError({ message: 'a setting' }),
  new NoSuchModelError({ modelId: 'none', modelType: 'languageModel' }),
  new UnsupportedFunctionalityError({ functionality: 'tools' }),
  ...['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT'].map(
    unreached,
  ),
];

const unknown = [
  ...[200, 202, 302, 408, 409, 500, 501, 502, 504, 505, 528, 530].map(status),
  new EmptyResponseBodyError({}),
  new InvalidResponseDataError({ data: undefined }),
  new JSONParseError({ text: '<html>', cause: undefined }),
  new TypeValidationError({ value: undefined, cause: undefined }),
  new RangeError('Invalid string length'),
  ...[
    'ECONNRESET',
    'EPIPE',
    'ETIMEDOUT',
    'UND_ERR_BODY_TIMEOUT',
    'UND_ERR_HEADERS_TIMEOUT',
    'UND_ERR_SOCKET',
  ].map(unreached),
];

describe('The error of a start', () => {
  void parameterized.each(
    [
      ...nothingStarted.map((error) => ({
        error,
        outcome: 'nothing-started',
        reads: 'proves that nothing started: the next route gives every result',
        observed: { sent: 'fulfilled', starts: 1, resent: 'fulfilled' },
      })),
      ...unknown.map((error) => ({
        error,
        outcome: 'unknown',
        reads: 'leaves it unknown: no send starts the next route',
        observed: { sent: 'rejected', starts: 0, resent: 'rejected' },
      })),
    ],
    ({ error, outcome, reads, observed }) => {
      const name = [error.name, error.cause, error.message]
        .map(String)
        .join(', ');
      return test(`${name} ${reads}`, async () => {
        // Arrange
        await using directory = await new TemporaryFiles().directory('batch-');
        const first = fakeApi({
          name: 'first',
          start: async () => {
            throw error;
          },
        });
        const second = fakeApi({ name: 'second' });
        const events: BatchProgress[] = [];
        const batch = new ProviderBatch({
          sending: new Failover(
            [
              new Route({ api: first.api, model }),
              new Route({ api: second.api, model }),
            ],
            new NoNewCompletedFor(3_000),
          ),
          reference: join(directory.path, 'job.batch.json'),
          interval: 1_000,
          clock: createClock(),
          progress: (event) => {
            events.push(event);
          },
        });

        // Act
        const [sent] = await Promise.allSettled([
          Array.fromAsync(batch.send(options)),
        ]);
        const starts = second.starts();
        const [resent] = await Promise.allSettled([
          Array.fromAsync(batch.send(options)),
        ]);

        // Assert
        assert.equal(refusals(events)[0]?.outcome, outcome);
        assert.deepEqual(
          { sent: sent.status, starts, resent: resent.status },
          observed,
        );
      });
    },
  );
});

const privateOptions = {
  ...options,
  requests: [{ id: 'q1', type: 'text', prompt: 'the private prompt' }],
} as const;

// The AI SDK's error of a call that the provider refused, with the request in
// it, as a real one has.
function refusedCall(statusCode: number) {
  return new APICallError({
    message: 'the provider said why',
    url: 'https://provider.test/batches',
    requestBodyValues: { prompt: 'the private prompt' },
    statusCode,
  });
}

// Every own property of an error, hidden ones too, and of all it leads to.
function whole(error: unknown) {
  return inspect(error, {
    depth: Infinity,
    showHidden: true,
    maxArrayLength: Infinity,
    maxStringLength: Infinity,
  });
}

describe('A failed model call, as it leaves the package', () => {
  void parameterized.each(
    [
      {
        name: 'a 401',
        respond: answer(401, 'the key is not valid'),
        failure: { kind: 'refused', statusCode: 401 },
        message: 'The model call failed with HTTP 401: the key is not valid',
      },
      {
        name: 'a 500, whose outcome is unknown',
        respond: answer(500, 'the answer was lost'),
        failure: { kind: 'refused', statusCode: 500 },
        message: 'The model call failed with HTTP 500: the answer was lost',
      },
      {
        name: 'a dropped socket, whose outcome is unknown',
        respond: (request: IncomingMessage) => {
          request.socket.destroy();
        },
        failure: { kind: 'no-answer' },
        message:
          'The model call got no answer: Cannot connect to API: other side closed',
      },
    ],
    ({ name, respond, failure, message }) =>
      test(`the start of a send that gets ${name} rejects with a ModelCallError that a person can read, with no request in it`, async () => {
        // Arrange
        await using directory = await new TemporaryFiles().directory('batch-');
        await using only = await anthropicApi(respond);
        const batch = new ProviderBatch({
          sending: new WaitForEnd(new Route({ api: only.api, model })),
          reference: join(directory.path, 'job.batch.json'),
          interval: 1_000,
          clock: createClock(),
          progress: () => {},
        });

        // Act
        const sent = Array.fromAsync(batch.send(privateOptions));

        // Assert
        await assert.rejects(sent, (error) => {
          assert.ok(error instanceof ModelCallError);
          assert.deepEqual(error.failure, failure);
          assert.deepEqual(report(error), { kind: 'operational', message });
          assert.doesNotMatch(whole(error), /the private prompt/);
          return true;
        });
      }),
  );

  test('a start with no API key rejects with a ModelCallError that names the key', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    const only = fakeApi({
      name: 'only',
      start: async () => {
        throw new LoadAPIKeyError({ message: 'Set ANTHROPIC_API_KEY.' });
      },
    });
    const batch = new ProviderBatch({
      sending: new WaitForEnd(new Route({ api: only.api, model })),
      reference: join(directory.path, 'job.batch.json'),
      interval: 1_000,
      clock: createClock(),
      progress: () => {},
    });

    // Act
    const sent = Array.fromAsync(batch.send(privateOptions));

    // Assert
    await assert.rejects(sent, {
      name: 'ModelCallError',
      message: 'Set ANTHROPIC_API_KEY.',
      failure: { kind: 'not-configured' },
    });
  });

  test('a refused connection of OpenRouterBatch rejects with a ModelCallError that names the reason', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    const closed = await new HttpServer(() => {}).serve(new TcpEndpoint());
    await closed[Symbol.asyncDispose]();
    const batch = new ProviderBatch({
      sending: new WaitForEnd(
        new Route({
          api: new OpenRouterBatch({
            apiKey: 'test-key',
            baseURL: `${closed.origin}/api/v1`,
          }),
          model: 'deepseek/deepseek-v4.1-flash-1017:batch',
        }),
      ),
      reference: join(directory.path, 'job.batch.json'),
      interval: 1_000,
      clock: createClock(),
      progress: () => {},
    });

    // Act
    const sent = Array.fromAsync(batch.send(privateOptions));

    // Assert
    await assert.rejects(sent, (error) => {
      assert.ok(error instanceof ModelCallError);
      assert.deepEqual(error.failure, { kind: 'no-answer' });
      assert.equal(
        error.message,
        `The model call got no answer: Cannot connect to API: connect ECONNREFUSED ${new URL(closed.origin).host}`,
      );
      assert.doesNotMatch(whole(error), /the private prompt/);
      return true;
    });
    await assert.rejects(access(join(directory.path, 'job.batch.json')), {
      code: 'ENOENT',
    });
  });

  test('when both addresses of a host refuse OpenRouterBatch, its own error keeps the code that proves that nothing started, the next route starts, and the refusal is no-answer', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    // What Node's fetch rejects with for such a host: the reason has a code
    // and no message.
    const refused = Object.assign(
      new AggregateError([
        new Error('connect ECONNREFUSED ::1:4000'),
        new Error('connect ECONNREFUSED 127.0.0.1:4000'),
      ]),
      { code: 'ECONNREFUSED' },
    );
    const unreachable = async () => {
      throw new TypeError('fetch failed', { cause: refused });
    };
    const api = new OpenRouterBatch({ apiKey: 'test-key' });
    const second = fakeApi({ name: 'second', ids: ['q1'] });
    const events: BatchProgress[] = [];
    const batch = new ProviderBatch({
      sending: new Failover(
        [
          new Route({ api, model: openRouterModel }),
          new Route({ api: second.api, model }),
        ],
        new NoNewCompletedFor(3_000),
      ),
      reference: join(directory.path, 'job.batch.json'),
      interval: 1_000,
      clock: createClock(),
      progress: (event) => {
        events.push(event);
      },
    });

    // Act
    const { raw, results } = await scopedFetch.run(unreachable, async () => {
      const [started] = await Promise.allSettled([
        startBatch({
          provider: api,
          requests: privateOptions.requests.map((request) => ({
            ...request,
            model: openRouterModel,
          })),
          output: privateOptions.output,
        }),
      ]);
      return {
        raw: started,
        results: await Array.fromAsync(batch.send(privateOptions)),
      };
    });

    // Assert
    assert.equal(raw.status, 'rejected');
    assert.ok(APICallError.isInstance(raw.reason));
    assert.ok(isErrno(raw.reason.cause, 'ECONNREFUSED'));
    assert.equal(results.length, 1);
    assert.deepEqual(
      events.flatMap((event) =>
        event.kind === 'refused'
          ? [
              {
                outcome: event.outcome,
                failure:
                  event.error instanceof ModelCallError && event.error.failure,
              },
            ]
          : [],
      ),
      [{ outcome: 'nothing-started', failure: { kind: 'no-answer' } }],
    );
  });

  void parameterized.each(losses, ({ lost, respond, statusCode, message }) =>
    test(`a connection of OpenRouterBatch that breaks ${lost} of a start leaves its outcome unknown: one start, no next route, and a ModelCallError`, async () => {
      // Arrange
      await using directory = await new TemporaryFiles().directory('batch-');
      await using server = await providerServer(respond);
      const reference = join(directory.path, 'job.batch.json');
      const second = fakeApi({ name: 'second', ids: ['q1'] });
      const events: BatchProgress[] = [];
      const batch = new ProviderBatch({
        sending: new Failover(
          [
            new Route({
              api: new OpenRouterBatch({
                apiKey: 'test-key',
                baseURL: `${server.origin}/api/v1`,
              }),
              model: openRouterModel,
            }),
            new Route({ api: second.api, model }),
          ],
          new NoNewCompletedFor(3_000),
        ),
        reference,
        interval: 1_000,
        clock: createClock(),
        progress: (event) => {
          events.push(event);
        },
      });

      // Act
      const sent = Array.fromAsync(batch.send(privateOptions));

      // Assert
      await assert.rejects(sent, (error) => {
        assert.deepEqual(report(error), { kind: 'operational', message });
        assert.ok(error instanceof ModelCallError);
        assert.deepEqual(error.failure, { kind: 'no-answer' });
        assert.doesNotMatch(whole(error), /the private prompt/);
        return true;
      });
      assert.deepEqual(refusals(events), [
        {
          model: openRouterModel,
          outcome: 'unknown',
          statusCode,
          message,
        },
      ]);
      assert.deepEqual(
        { first: server.calls(), second: second.starts() },
        { first: 1, second: 0 },
      );
      const [saved] = await entries(reference);
      assert.ok(saved);
      assert.ok(!('batch' in saved));
    }),
  );

  void parameterized.each(
    [
      ...[401, 404, 429, 503, 529].map((status) => ({
        name: `a ${status}`,
        respond: answer(status, 'the provider said why'),
        outcome: 'nothing-started',
        message: `The model call failed with HTTP ${status}: the provider said why`,
      })),
      ...[408, 409, 500].map((status) => ({
        name: `a ${status}`,
        respond: answer(status, 'the provider said why'),
        outcome: 'unknown',
        message: `The model call failed with HTTP ${status}: the provider said why`,
      })),
      {
        name: 'a 202 that cannot be read',
        respond: (_: IncomingMessage, response: ServerResponse) => {
          response.writeHead(202).end('{"nope":1}');
        },
        outcome: 'unknown',
        message: 'Invalid JSON response',
      },
      {
        name: 'a 202 whose body breaks',
        respond: cut(202),
        outcome: 'unknown',
        message:
          'The model call got no answer: Failed to process successful response',
      },
      // The provider refused with its status, whatever became of the reason.
      {
        name: 'a 404 whose body breaks',
        respond: cut(404),
        outcome: 'nothing-started',
        message:
          'The model call failed with HTTP 404: Failed to process error response',
      },
    ],
    ({ name, respond, outcome, message }) =>
      test(`${name} for a start of OpenRouterBatch is ${outcome}: it is asked once, the next route starts only when nothing started, and no error holds the request or the key`, async () => {
        // Arrange
        await using directory = await new TemporaryFiles().directory('batch-');
        await using server = await providerServer(respond);
        const second = fakeApi({ name: 'second', ids: ['q1'] });
        const events: BatchProgress[] = [];
        const batch = new ProviderBatch({
          sending: new Failover(
            [
              new Route({
                api: new OpenRouterBatch({
                  apiKey: 'test-key',
                  baseURL: `${server.origin}/api/v1`,
                }),
                model: openRouterModel,
              }),
              new Route({ api: second.api, model }),
            ],
            new NoNewCompletedFor(3_000),
          ),
          reference: join(directory.path, 'job.batch.json'),
          interval: 1_000,
          clock: createClock(),
          progress: (event) => {
            events.push(event);
          },
        });

        // Act
        const [sent] = await Promise.allSettled([
          Array.fromAsync(batch.send(privateOptions)),
        ]);

        // Assert
        const next = outcome === 'nothing-started';
        assert.deepEqual(
          refusals(events).map((refusal) => ({
            outcome: refusal.outcome,
            message: refusal.message,
          })),
          [{ outcome, message }],
        );
        assert.deepEqual(
          {
            status: sent.status,
            first: server.calls(),
            second: second.starts(),
          },
          {
            status: next ? 'fulfilled' : 'rejected',
            first: 1,
            second: next ? 1 : 0,
          },
        );
        const left = events.flatMap((event) =>
          event.kind === 'refused' ? [event.error] : [],
        );
        assert.doesNotMatch(whole([left, sent]), /the private prompt|test-key/);
      }),
  );

  void parameterized.each(
    [
      {
        call: 'send',
        route: {
          api: new OpenRouterBatch({ apiKey: 'test-key' }),
          model: openRouterModel,
          counter: undefined,
        },
      },
      {
        call: 'estimate',
        route: {
          api: fakeApi({ name: 'only' }).api,
          model,
          counter: new AnthropicTokenCounter({ apiKey: 'test-key' }),
        },
      },
    ] as const,
    ({ call, route }) =>
      test(`a TypeError of another message from the fetch of ${call} is a bug, and rejects as it is`, async () => {
        // Arrange
        await using directory = await new TemporaryFiles().directory('batch-');
        const bug = new TypeError('x is not a function', {
          cause: new Error('a reason'),
        });
        const batch = new ProviderBatch({
          sending: new WaitForEnd(new Route(route)),
          reference: join(directory.path, 'job.batch.json'),
          interval: 1_000,
          clock: createClock(),
          progress: () => {},
        });
        const broken = async () => {
          throw bug;
        };

        // Act
        const [called] = await Promise.allSettled([
          scopedFetch.run<Promise<unknown>>(broken, () =>
            call === 'send'
              ? Array.fromAsync(batch.send(privateOptions))
              : batch.estimate(privateOptions),
          ),
        ]);

        // Assert
        assert.equal(called.status, 'rejected');
        assert.equal(called.reason, bug);
      }),
  );

  test('a TypeError inside a start is a bug: the send rejects with that TypeError, and progress gives it', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    const bug = new TypeError('x is not a function');
    const only = fakeApi({
      name: 'only',
      start: async () => {
        throw bug;
      },
    });
    const events: BatchProgress[] = [];
    const batch = new ProviderBatch({
      sending: new WaitForEnd(new Route({ api: only.api, model })),
      reference: join(directory.path, 'job.batch.json'),
      interval: 1_000,
      clock: createClock(),
      progress: (event) => {
        events.push(event);
      },
    });

    // Act
    const [sent] = await Promise.allSettled([
      Array.fromAsync(batch.send(privateOptions)),
    ]);

    // Assert
    assert.equal(sent.status, 'rejected');
    assert.equal(sent.reason, bug);
    assert.equal(report(sent.reason).kind, 'unexpected');
    assert.deepEqual(
      events.map((event) => event.kind === 'refused' && event.error === bug),
      [true],
    );
  });

  test('the refused event gives the status, and a ModelCallError with its message and no request', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    const first = fakeApi({
      name: 'first',
      start: async () => {
        throw refusedCall(503);
      },
    });
    const second = fakeApi({ name: 'second', ids: ['q1'] });
    const events: BatchProgress[] = [];
    const batch = new ProviderBatch({
      sending: new Failover(
        [
          new Route({ api: first.api, model }),
          new Route({ api: second.api, model }),
        ],
        new NoNewCompletedFor(3_000),
      ),
      reference: join(directory.path, 'job.batch.json'),
      interval: 1_000,
      clock: createClock(),
      progress: (event) => {
        events.push(event);
      },
    });

    // Act
    const results = await Array.fromAsync(batch.send(privateOptions));

    // Assert
    assert.equal(results.length, 1);
    const message =
      'The model call failed with HTTP 503: the provider said why';
    assert.deepEqual(refusals(events), [
      { model, outcome: 'nothing-started', statusCode: 503, message },
    ]);
    const [error] = events.flatMap((event) =>
      event.kind === 'refused' ? [event.error] : [],
    );
    assert.ok(error instanceof ModelCallError);
    assert.equal(error.message, message);
    assert.deepEqual(error.failure, { kind: 'refused', statusCode: 503 });
    assert.doesNotMatch(whole(error), /the private prompt/);
  });

  test('when no route starts, the send rejects with a NoRouteStartedError that says why for each route, with no request in it', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    const first = fakeApi({
      name: 'first',
      start: async () => {
        throw refusedCall(404);
      },
    });
    const second = fakeApi({
      name: 'second',
      start: async () => {
        throw new InvalidPromptError({
          prompt: 'the private prompt',
          message: 'no system message',
        });
      },
    });
    const batch = new ProviderBatch({
      sending: new Failover(
        [
          new Route({ api: first.api, model }),
          new Route({ api: second.api, model: 'claude-sonnet-5' }),
        ],
        new NoNewCompletedFor(3_000),
      ),
      reference: join(directory.path, 'job.batch.json'),
      interval: 1_000,
      clock: createClock(),
      progress: () => {},
    });

    // Act
    const sent = Array.fromAsync(batch.send(privateOptions));

    // Assert
    await assert.rejects(sent, (error) => {
      const message =
        'No route left started a batch: claude-haiku-5-5 on anthropic.batch: The model call failed with HTTP 404: the provider said why; claude-sonnet-5 on anthropic.batch: Invalid prompt: no system message';
      assert.deepEqual(report(error), { kind: 'operational', message });
      assert.ok(error instanceof NoRouteStartedError);
      assert.deepEqual(error.refusals, [
        {
          provider: 'anthropic.batch',
          model,
          message: 'The model call failed with HTTP 404: the provider said why',
        },
        {
          provider: 'anthropic.batch',
          model: 'claude-sonnet-5',
          message: 'Invalid prompt: no system message',
        },
      ]);
      assert.doesNotMatch(whole(error), /the private prompt/);
      return true;
    });
  });

  void parameterized.each(
    ['doGetBatchStatus', 'doGetBatchResults'] as const,
    (call) =>
      test(`a refused ${call} rejects the send with a ModelCallError, and the file keeps the batch`, async () => {
        // Arrange
        await using directory = await new TemporaryFiles().directory('batch-');
        const reference = join(directory.path, 'job.batch.json');
        const only = fakeApi({ name: 'only' });
        const api: Experimental_BatchV4 = {
          ...only.api,
          [call]: async () => {
            throw refusedCall(403);
          },
        };
        const batch = new ProviderBatch({
          sending: new WaitForEnd(new Route({ api, model })),
          reference,
          interval: 1_000,
          clock: createClock(),
          progress: () => {},
        });

        // Act
        const sent = Array.fromAsync(batch.send(privateOptions));

        // Assert
        await assert.rejects(sent, (error) => {
          assert.ok(error instanceof ModelCallError);
          assert.deepEqual(error.failure, { kind: 'refused', statusCode: 403 });
          assert.doesNotMatch(whole(error), /the private prompt/);
          return true;
        });
        const [saved] = await entries(reference);
        assert.deepEqual(saved?.['batch'], {
          version: 2,
          id: 'only-1',
          provider: 'anthropic.batch',
        });
      }),
  );

  void parameterized.each(['ProviderBatch', 'LocalBatch'] as const, (kind) =>
    test(`a refused token count rejects the estimate of a ${kind} with a ModelCallError`, async () => {
      // Arrange
      await using directory = await new TemporaryFiles().directory('batch-');
      const counter: TokenCounter = {
        count: async () => {
          throw refusedCall(401);
        },
      };
      const batch =
        kind === 'ProviderBatch'
          ? new ProviderBatch({
              sending: new WaitForEnd(
                new Route({
                  api: fakeApi({ name: 'only' }).api,
                  model,
                  counter,
                }),
              ),
              reference: join(directory.path, 'job.batch.json'),
              interval: 1_000,
              clock: createClock(),
              progress: () => {},
            })
          : new LocalBatch({
              provider: createAnthropic({ apiKey: 'test-key' }),
              model,
              counter,
              concurrency: 1,
            });

      // Act
      const estimate = batch.estimate(privateOptions);

      // Assert
      await assert.rejects(estimate, (error) => {
        assert.ok(error instanceof ModelCallError);
        assert.deepEqual(error.failure, { kind: 'refused', statusCode: 401 });
        assert.doesNotMatch(whole(error), /the private prompt/);
        return true;
      });
    }),
  );

  void parameterized.each(losses, ({ lost, respond, message }) =>
    test(`a connection of AnthropicTokenCounter that breaks ${lost} rejects the estimate with a ModelCallError`, async () => {
      // Arrange
      await using directory = await new TemporaryFiles().directory('batch-');
      await using server = await providerServer(respond);
      const batch = new ProviderBatch({
        sending: new WaitForEnd(
          new Route({
            api: fakeApi({ name: 'only' }).api,
            model,
            counter: new AnthropicTokenCounter({
              apiKey: 'test-key',
              baseURL: `${server.origin}/v1`,
            }),
          }),
        ),
        reference: join(directory.path, 'job.batch.json'),
        interval: 1_000,
        clock: createClock(),
        progress: () => {},
      });

      // Act
      const estimate = batch.estimate(privateOptions);

      // Assert
      await assert.rejects(estimate, (error) => {
        assert.ok(error instanceof ModelCallError);
        assert.deepEqual(error.failure, { kind: 'no-answer' });
        assert.equal(error.message, message);
        assert.doesNotMatch(whole(error), /the private prompt/);
        return true;
      });
    }),
  );

  test("the signal's abort during a start of OpenRouterBatch stops the call: the send rejects with its reason, and the entry has no batch", async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    const reference = join(directory.path, 'job.batch.json');
    const controller = new AbortController();
    const reason = new Error('the caller stopped');
    await using server = await providerServer((_, response) => {
      controller.abort(reason);
      response.writeHead(202).end('{"id":"batch-1","status":"validating"}');
    });
    const batch = new ProviderBatch({
      sending: new WaitForEnd(
        new Route({
          api: new OpenRouterBatch({
            apiKey: 'test-key',
            baseURL: `${server.origin}/api/v1`,
          }),
          model: openRouterModel,
        }),
      ),
      reference,
      interval: 1_000,
      clock: createClock(),
      progress: () => {},
    });

    // Act
    const [sent] = await Promise.allSettled([
      Array.fromAsync(
        batch.send({ ...privateOptions, signal: controller.signal }),
      ),
    ]);

    // Assert
    assert.equal(sent.status, 'rejected');
    assert.equal(sent.reason, reason);
    const [saved] = await entries(reference);
    assert.ok(saved);
    assert.ok(!('batch' in saved));
  });

  test('a count that AnthropicTokenCounter cannot read rejects the estimate with an error that holds neither the request nor the key', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    await using server = await providerServer((_, response) => {
      response.end('{"nope":1}');
    });
    const batch = new ProviderBatch({
      sending: new WaitForEnd(
        new Route({
          api: fakeApi({ name: 'only' }).api,
          model,
          counter: new AnthropicTokenCounter({
            apiKey: 'test-key',
            baseURL: `${server.origin}/v1`,
          }),
        }),
      ),
      reference: join(directory.path, 'job.batch.json'),
      interval: 1_000,
      clock: createClock(),
      progress: () => {},
    });

    // Act
    const estimate = batch.estimate(privateOptions);

    // Assert
    await assert.rejects(estimate, (error) => {
      assert.doesNotMatch(whole(error), /the private prompt|test-key/);
      return true;
    });
  });

  void parameterized.each(
    [
      new BatchMismatchError('job.batch.json'),
      new UnknownPriceError({ provider: 'anthropic', model: 'none' }),
      new UnknownStartError({
        path: 'job.batch.json',
        provider: 'anthropic.batch',
        model,
        startedAt: '2026-12-24T10:00:00.000Z',
        requests: 2,
      }),
    ],
    (error) =>
      test(`report gives a person the message of ${error.name}`, () => {
        // Act
        const printed = report(error);

        // Assert
        assert.deepEqual(printed, {
          kind: 'operational',
          message: error.message,
        });
      }),
  );
});

const prompt = 'the private prompt';
const reply = 'the private reply';

// What leaves holds no private text: not on the error, its cause or a member,
// and not in what report prints.
function assertNothingPrivate(left: readonly unknown[]) {
  assert.ok(left.length > 0);
  for (const error of left) {
    const printed = report(error);
    assert.doesNotMatch(whole(error), /the private|test-key/);
    assert.doesNotMatch(
      printed.kind === 'operational' ? printed.message : printed.stack,
      /the private|test-key/,
    );
  }
}

// A provider batch of these routes, with what leaves it: the reason of its
// rejection, and the error and message of each refused event.
function observed({
  routes: [head, ...tail],
  reference,
  signal,
}: {
  readonly routes: readonly [Route, ...Route[]];
  readonly reference: string;
  readonly signal?: AbortSignal;
}) {
  const events: BatchProgress[] = [];
  const [next, ...others] = tail;
  const batch = new ProviderBatch({
    sending:
      next === undefined
        ? new WaitForEnd(head)
        : new Failover([head, next, ...others], new NoNewCompletedFor(3_000)),
    reference,
    interval: 1_000,
    clock: createClock(),
    progress: (event) => {
      events.push(event);
    },
  });
  const rejection = async (called: Promise<unknown>) => {
    const [outcome] = await Promise.allSettled([called]);
    assert.equal(outcome.status, 'rejected');
    const reason: unknown = outcome.reason;
    return {
      reason,
      left: [
        reason,
        ...events.flatMap((event) =>
          event.kind === 'refused' ? [event.error, event.message] : [],
        ),
      ],
    };
  };
  return {
    events,
    send: (sent: readonly BatchRequest[] = privateOptions.requests) =>
      rejection(
        Array.fromAsync(batch.send({ ...options, requests: sent, signal })),
      ),
    estimate: (sent: readonly BatchRequest[] = privateOptions.requests) =>
      rejection(batch.estimate({ ...options, requests: sent, signal })),
  };
}

// An answer that the AI SDK cannot read, as a real one: the request and the
// answer are on it, and the message of its cause has the answer.
function unreadable() {
  return new APICallError({
    message: 'Invalid JSON response',
    url: 'https://provider.test/batches',
    requestBodyValues: { prompt },
    statusCode: 200,
    responseBody: reply,
    cause: new TypeValidationError({ value: reply, cause: undefined }),
  });
}

// Node's error for a text that is no URL, with the text in its input.
function noUrl(text: string) {
  try {
    new URL(text);
  } catch (error) {
    if (Error.isError(error)) return error;
  }
  throw new TypeError(`${text} is a URL`);
}

class LaterSdkError extends AISDKError {
  readonly value = prompt;

  constructor() {
    super({ name: 'AI_LaterSdkError', message: `cannot send ${prompt}` });
  }
}

function leftOut(type: string) {
  return `${type} was thrown. Its message can hold a request or an answer, so it is left out.`;
}

const sdkErrors: readonly {
  readonly error: Error;
  readonly type: string;
  readonly message: string;
}[] = [
  {
    error: new InvalidArgumentError({
      parameter: 'requests',
      value: [{ id: 'q1', prompt }],
      message: 'request IDs must be unique; duplicate ID "q1"',
    }),
    type: 'AI_InvalidArgumentError',
    message:
      'Invalid argument for parameter requests: request IDs must be unique; duplicate ID "q1"',
  },
  {
    error: new InvalidPromptError({ prompt, message: 'no system message' }),
    type: 'AI_InvalidPromptError',
    message: 'Invalid prompt: no system message',
  },
  {
    error: new InvalidMessageRoleError({ role: 'nobody' }),
    type: 'AI_InvalidMessageRoleError',
    message:
      'Invalid message role: \'nobody\'. Must be one of: "system", "user", "assistant", "tool".',
  },
  {
    error: new NoSuchProviderReferenceError({
      provider: 'anthropic',
      reference: { openai: prompt },
    }),
    type: 'AI_NoSuchProviderReferenceError',
    message:
      "No provider reference found for provider 'anthropic'. Available providers: openai",
  },
  {
    error: new UnsupportedFunctionalityError({ functionality: 'tools' }),
    type: 'AI_UnsupportedFunctionalityError',
    message: "'tools' functionality not supported.",
  },
  {
    error: unreadable(),
    type: 'AI_APICallError',
    message: 'Invalid JSON response',
  },
  // The message of a 3xx is the provider's own words.
  {
    error: new APICallError({
      message: `cannot read ${reply}`,
      url: 'https://provider.test/batches',
      requestBodyValues: { prompt },
      statusCode: 300,
    }),
    type: 'AI_APICallError',
    message: leftOut('AI_APICallError'),
  },
  {
    error: noUrl(prompt),
    type: 'TypeError',
    message: 'Invalid URL',
  },
  {
    error: new RetryError({
      message: 'Failed after 2 attempts',
      reason: 'errorNotRetryable',
      errors: [refusedCall(500), unreadable()],
    }),
    type: 'AI_APICallError',
    message: 'Invalid JSON response',
  },
  {
    error: new DownloadError({ url: `https://files.test/x?sig=${prompt}` }),
    type: 'AI_DownloadError',
    message: leftOut('AI_DownloadError'),
  },
  {
    error: new InvalidResponseDataError({ data: { reply } }),
    type: 'AI_InvalidResponseDataError',
    message: leftOut('AI_InvalidResponseDataError'),
  },
  {
    error: new JSONParseError({ text: reply, cause: undefined }),
    type: 'AI_JSONParseError',
    message: leftOut('AI_JSONParseError'),
  },
  {
    error: new TypeValidationError({ value: reply, cause: undefined }),
    type: 'AI_TypeValidationError',
    message: leftOut('AI_TypeValidationError'),
  },
  // A class that no list of this package has.
  {
    error: new LaterSdkError(),
    type: 'AI_LaterSdkError',
    message: leftOut('AI_LaterSdkError'),
  },
  // The errors of the AI Gateway are no AISDKError, and have one as the cause.
  {
    error: new Error(`the gateway got ${reply}`, { cause: unreadable() }),
    type: 'Error',
    message: leftOut('Error'),
  },
];

const failingCalls = [
  'doStartBatch',
  'doGetBatchStatus',
  'doGetBatchResults',
  'count',
] as const;

describe('An error of the AI SDK that is no failed model call, as it leaves the package', () => {
  void parameterized.each(
    failingCalls.flatMap((call) =>
      sdkErrors.map((expected) => ({ call, ...expected })),
    ),
    ({ call, error, type, message }) =>
      test(`${error.name} of ${call} (${error.message}) is a BatchSdkError with no request and no answer`, async () => {
        // Arrange
        await using directory = await new TemporaryFiles().directory('batch-');
        const fail = async () => {
          throw error;
        };
        const { api } = fakeApi({ name: 'only' });
        const batch = observed({
          routes: [
            new Route({
              api: call === 'count' ? api : { ...api, [call]: fail },
              model,
              counter: { count: fail },
            }),
          ],
          reference: join(directory.path, 'job.batch.json'),
        });

        // Act
        const { reason, left } = await (call === 'count'
          ? batch.estimate()
          : batch.send());

        // Assert
        assert.ok(reason instanceof BatchSdkError);
        assert.deepEqual(
          { type: reason.type, message: reason.message, cause: reason.cause },
          { type, message, cause: undefined },
        );
        assert.equal(report(reason).kind, 'unexpected');
        assertNothingPrivate(left);
      }),
  );

  void parameterized.each(
    [
      {
        what: 'two requests with one id',
        sent: [
          { id: 'q1', type: 'text', prompt },
          { id: 'q1', type: 'text', prompt },
        ],
        type: 'AI_InvalidArgumentError',
      },
      {
        what: 'a blank id',
        sent: [{ id: ' ', type: 'text', prompt }],
        type: 'AI_InvalidArgumentError',
      },
      {
        what: 'a system message in the prompt',
        sent: [
          {
            id: 'q1',
            type: 'text',
            prompt: [
              { role: 'system', content: prompt },
              { role: 'user', content: prompt },
            ],
          },
        ],
        type: 'AI_InvalidPromptError',
      },
      {
        what: 'a wrong provider option',
        sent: [
          {
            id: 'q1',
            type: 'text',
            prompt,
            providerOptions: { anthropic: { thinking: prompt } },
          },
        ],
        type: 'AI_InvalidArgumentError',
      },
      {
        what: 'a file of another provider',
        sent: [
          {
            id: 'q1',
            type: 'text',
            messages: [
              {
                role: 'user',
                content: [
                  {
                    type: 'file',
                    mediaType: 'text/plain',
                    data: { openai: prompt },
                  },
                ],
              },
            ],
          },
        ],
        type: 'AI_NoSuchProviderReferenceError',
      },
      ...(
        [
          { type: 'image-url', url: prompt },
          { type: 'file-url', url: prompt, mediaType: 'image/png' },
        ] as const
      ).map((part) => ({
        what: `a tool result with an ${part.type} that is no URL`,
        sent: [
          {
            id: 'q1',
            type: 'text' as const,
            messages: [
              { role: 'user' as const, content: 'x' },
              {
                role: 'assistant' as const,
                content: [
                  {
                    type: 'tool-call' as const,
                    toolCallId: 'call-1',
                    toolName: 'look',
                    input: {},
                  },
                ],
              },
              {
                role: 'tool' as const,
                content: [
                  {
                    type: 'tool-result' as const,
                    toolCallId: 'call-1',
                    toolName: 'look',
                    output: { type: 'content' as const, value: [part] },
                  },
                ],
              },
            ],
          },
        ],
        type: 'TypeError',
      })),
    ] satisfies readonly {
      readonly what: string;
      readonly sent: readonly BatchRequest[];
      readonly type: string;
    }[],
    ({ what, sent, type }) =>
      test(`${what} rejects a send and an estimate with no request on the error or on a refused event, and calls no provider`, async () => {
        // Arrange
        await using directory = await new TemporaryFiles().directory('batch-');
        await using server = await providerServer(answer(500, 'not expected'));
        const settings = {
          apiKey: 'test-key',
          baseURL: `${server.origin}/v1`,
        };
        const route = new Route({
          api: createAnthropic(settings).experimental_batch(),
          model,
          counter: new AnthropicTokenCounter(settings),
        });
        const alone = observed({
          routes: [route],
          reference: join(directory.path, 'alone.batch.json'),
        });
        const failover = observed({
          routes: [route, route],
          reference: join(directory.path, 'failover.batch.json'),
        });

        // Act
        const estimated = await alone.estimate(sent);
        const rejected = await alone.send(sent);
        const everyRoute = await failover.send(sent);

        // Assert
        assert.deepEqual(
          [estimated, rejected].map(
            ({ reason }) => reason instanceof BatchSdkError && reason.type,
          ),
          [type, type],
        );
        assertNothingPrivate([
          ...estimated.left,
          ...rejected.left,
          ...everyRoute.left,
        ]);
        assert.equal(server.calls(), 0);
      }),
  );

  void parameterized.each(
    (['anthropic', 'openrouter'] as const).flatMap((provider) =>
      failingCalls
        .filter((call) => call !== 'count' || provider === 'anthropic')
        .flatMap((call) =>
          [`{"nope":"${reply}"}`, `{"broken":"${reply}"`].map((body) => ({
            provider,
            call,
            body,
          })),
        ),
    ),
    ({ provider, call, body }) =>
      test(`a 200 with ${body} for ${call} of ${provider} rejects with a BatchSdkError that holds neither the request nor the answer`, async () => {
        // Arrange
        await using directory = await new TemporaryFiles().directory('batch-');
        await using server = await providerServer((request, response) => {
          response.end(
            call === 'doGetBatchResults' &&
              provider === 'anthropic' &&
              !request.url?.endsWith('/results')
              ? endedBatch(String(request.headers.host))
              : body,
          );
        });
        const batch = observed({
          routes: [providerRoute(provider, call, server.origin)],
          reference: join(directory.path, 'job.batch.json'),
        });

        // Act
        const { reason, left } = await (call === 'count'
          ? batch.estimate()
          : batch.send());

        // Assert
        assert.ok(reason instanceof BatchSdkError);
        assertNothingPrivate(left);
      }),
  );

  test('an error of a LocalBatch call that has an error of the AI SDK as its cause rejects the send with no request on it', async () => {
    // Arrange
    const batch = new LocalBatch({
      provider: {
        languageModel: (modelId) =>
          new MockLanguageModelV4({
            provider: 'anthropic.messages',
            modelId,
            doGenerate: async () => {
              throw new Error('the gateway failed', { cause: unreadable() });
            },
          }),
      },
      model,
      concurrency: 1,
    });

    // Act
    const [sent] = await Promise.allSettled([
      Array.fromAsync(batch.send(privateOptions)),
    ]);

    // Assert
    assert.equal(sent.status, 'rejected');
    assert.ok(sent.reason instanceof BatchSdkError);
    assertNothingPrivate([sent.reason]);
  });

  test('the error for an entry that could not be removed holds no request in a member', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    const { api } = fakeApi({
      name: 'only',
      start: async () => {
        await chmod(directory.path, 0o555);
        throw new InvalidPromptError({ prompt, message: 'no system message' });
      },
    });
    const batch = observed({
      routes: [new Route({ api, model })],
      reference: join(directory.path, 'job.batch.json'),
    });

    try {
      // Act
      const { reason, left } = await batch.send();

      // Assert
      assert.ok(reason instanceof AggregateError);
      const errors: unknown[] = reason.errors;
      const [refusal] = errors;
      assert.ok(refusal instanceof BatchSdkError);
      assertNothingPrivate(left);
    } finally {
      await chmod(directory.path, 0o755);
    }
  });

  test('its stack names the function that called send', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    const batch = new ProviderBatch({
      sending: new WaitForEnd(
        new Route({ api: fakeApi({ name: 'only' }).api, model }),
      ),
      reference: join(directory.path, 'job.batch.json'),
      interval: 1_000,
      clock: createClock(),
      progress: () => {},
    });
    const [request] = privateOptions.requests;
    async function theCaller() {
      for await (const _ of batch.send({
        ...options,
        requests: [request, request],
      }));
    }

    // Act
    const [called] = await Promise.allSettled([theCaller()]);

    // Assert
    assert.equal(called.status, 'rejected');
    assert.ok(called.reason instanceof BatchSdkError);
    assert.match(whole(called.reason), /at async theCaller/);
  });

  test('a completed OpenRouter batch with no results rejects with an error that names the batch', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    await using server = await providerServer((request, response) => {
      response.end(
        request.url?.endsWith('/results')
          ? '{"data":[],"has_more":false,"next_cursor":null}'
          : '{"id":"only-1","status":"completed"}',
      );
    });
    const batch = observed({
      routes: [providerRoute('openrouter', 'doGetBatchResults', server.origin)],
      reference: join(directory.path, 'job.batch.json'),
    });

    // Act
    const { reason } = await batch.send();

    // Assert
    assert.ok(Error.isError(reason));
    assert.equal(
      reason.message,
      'OpenRouter batch "only-1" completed without results.',
    );
  });
});

describe("The provider's words, as they leave the package", () => {
  test('a 400 that repeats the prompt gives at most 400 characters of the message', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    await using server = await providerServer(
      answer(400, `cannot read ${prompt} ${'x'.repeat(1_000)}`),
    );
    const batch = observed({
      routes: [providerRoute('anthropic', 'doStartBatch', server.origin)],
      reference: join(directory.path, 'job.batch.json'),
    });

    // Act
    const { reason } = await batch.send();

    // Assert
    assert.ok(reason instanceof ModelCallError);
    assert.equal(reason.message.length, 400);
    assert.match(
      reason.message,
      /^The model call failed with HTTP 400: cannot read the private prompt x/,
    );
  });

  void parameterized.each(
    [
      {
        name: "Anthropic's reason",
        respond: answer(400, 'the model is not known'),
        message:
          'The model call failed with HTTP 400: count_tokens: the model is not known',
      },
      {
        name: 'no JSON',
        respond: (_: IncomingMessage, response: ServerResponse) => {
          response.writeHead(400).end('<p>no</p>');
        },
        message: 'The model call failed with HTTP 400: Bad Request',
      },
    ],
    ({ name, respond, message }) =>
      test(`a token count that is refused with ${name} rejects the estimate with "${message}"`, async () => {
        // Arrange
        await using directory = await new TemporaryFiles().directory('batch-');
        await using server = await providerServer(respond);
        const batch = observed({
          routes: [providerRoute('anthropic', 'count', server.origin)],
          reference: join(directory.path, 'job.batch.json'),
        });

        // Act
        const { reason, left } = await batch.estimate();

        // Assert
        assert.deepEqual(report(reason), { kind: 'operational', message });
        assertNothingPrivate(left);
      }),
  );
});

describe('An abort, as it leaves the package', () => {
  void parameterized.each(
    (['anthropic', 'openrouter'] as const).flatMap((provider) =>
      failingCalls
        .filter((call) => call !== 'count' || provider === 'anthropic')
        .flatMap((call) =>
          [200, 401].map((status) => ({ provider, call, status })),
        ),
    ),
    ({ provider, call, status }) =>
      test(`an abort in the body of a ${status} for ${call} of ${provider} rejects with the signal's own reason`, async () => {
        // Arrange
        await using directory = await new TemporaryFiles().directory('batch-');
        const controller = new AbortController();
        const stopped = new Error('the caller stopped');
        await using server = await providerServer((request, response) => {
          if (
            call === 'doGetBatchResults' &&
            provider === 'anthropic' &&
            !request.url?.endsWith('/results')
          ) {
            response.end(endedBatch(String(request.headers.host)));
            return;
          }
          response.writeHead(status, {
            'content-type': 'application/json',
            'x-body': 'never ends',
          });
          response.write('{');
        });
        // The client has the head of the answer, and not its body.
        const stopping: typeof fetch = async (input, init) => {
          const response = await nodeFetch(input, init);
          if (response.headers.has('x-body')) controller.abort(stopped);
          return response;
        };
        const batch = observed({
          routes: [providerRoute(provider, call, server.origin)],
          reference: join(directory.path, 'job.batch.json'),
          signal: controller.signal,
        });

        // Act
        const { reason } = await scopedFetch.run(stopping, () =>
          call === 'count' ? batch.estimate() : batch.send(),
        );

        // Assert
        assert.equal(reason, stopped);
        assert.equal(
          server.calls(),
          call === 'doGetBatchResults' && provider === 'anthropic' ? 2 : 1,
        );
      }),
  );

  test('an abort in the refusal of the last route of a Failover rejects with the reason, not with a NoRouteStartedError', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    const controller = new AbortController();
    const stopped = new Error('the caller stopped');
    const refusing = (abort: () => void) =>
      new Route({
        api: fakeApi({
          name: 'refusing',
          start: async () => {
            abort();
            throw refusedCall(401);
          },
        }).api,
        model,
      });
    const batch = observed({
      routes: [
        refusing(() => {}),
        refusing(() => {
          controller.abort(stopped);
        }),
      ],
      reference: join(directory.path, 'job.batch.json'),
      signal: controller.signal,
    });

    // Act
    const { reason } = await batch.send();

    // Assert
    assert.equal(reason, stopped);
  });

  test('an abort in the refusal of the next route, after the first batch ended with no row for a request, rejects with the reason', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    const controller = new AbortController();
    const stopped = new Error('the caller stopped');
    const ended = fakeApi({ name: 'ended', ids: [] });
    const refusing = fakeApi({
      name: 'refusing',
      start: async () => {
        controller.abort(stopped);
        throw refusedCall(401);
      },
    });
    const batch = observed({
      routes: [
        new Route({ api: ended.api, model }),
        new Route({ api: refusing.api, model }),
      ],
      reference: join(directory.path, 'job.batch.json'),
      signal: controller.signal,
    });

    // Act
    const { reason } = await batch.send();

    // Assert
    assert.equal(reason, stopped);
    assert.deepEqual([ended.starts(), refusing.starts()], [1, 1]);
  });

  void parameterized.each(
    (['anthropic', 'openrouter'] as const).flatMap((provider) =>
      [
        { of: 'a 401 of another call', stopped: refusedCall(401) },
        {
          of: 'the last retry of another call',
          stopped: new RetryError({
            message: 'Failed after 2 attempts',
            reason: 'maxRetriesExceeded',
            errors: [refusedCall(500), refusedCall(500)],
          }),
        },
        // The AI SDK throws a copy of this one, and an error around the next two.
        {
          of: 'a refused connection of another call',
          stopped: new APICallError({
            message: 'Cannot connect to API: refused',
            url: 'https://provider.test/other',
            requestBodyValues: {},
            cause: unreached('ECONNREFUSED').cause,
          }),
        },
        {
          of: 'a fetch that failed elsewhere',
          stopped: unreached('ECONNREFUSED'),
        },
        {
          of: 'a refused connection of a database',
          stopped: Object.assign(new Error('refused'), {
            code: 'ECONNREFUSED',
          }),
        },
      ].map((reason) => ({ provider, ...reason })),
    ),
    ({ provider, of, stopped }) =>
      test(`an abort with ${of} as its reason, while ${provider} is asked, keeps the entry, and no later send starts a batch`, async () => {
        // Arrange
        await using directory = await new TemporaryFiles().directory('batch-');
        const reference = join(directory.path, 'job.batch.json');
        const controller = new AbortController();
        // The provider has the whole start, and never answers it.
        await using server = await providerServer(() => {
          controller.abort(stopped);
        });
        const next = fakeApi({ name: 'next' });
        const routes = [
          providerRoute(provider, 'doStartBatch', server.origin),
          new Route({ api: next.api, model }),
        ] as const;
        const batch = observed({
          routes,
          reference,
          signal: controller.signal,
        });

        // Act
        const { reason } = await batch.send();
        await access(reference);
        const later = await observed({ routes, reference }).send();

        // Assert
        assert.equal(reason, stopped);
        assert.deepEqual(
          batch.events.map((event) =>
            event.kind === 'refused'
              ? {
                  outcome: event.outcome,
                  statusCode: event.statusCode,
                  error: event.error,
                }
              : event.kind,
          ),
          [{ outcome: 'unknown', statusCode: undefined, error: stopped }],
        );
        assert.ok(later.reason instanceof UnknownStartError);
        assert.deepEqual([server.calls(), next.starts()], [1, 0]);
      }),
  );

  test('an abort with a 401 of another call as its reason, while the start is only saved, leaves no file and starts nothing', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    const reference = join(directory.path, 'job.batch.json');
    const controller = new AbortController();
    const stopped = refusedCall(401);
    const { api, starts } = fakeApi({ name: 'only' });
    const route = new Route({ api, model });
    const events: BatchProgress[] = [];
    const batch = new ProviderBatch({
      sending: new Failover([route, route], new NoNewCompletedFor(3_000)),
      reference,
      interval: 1_000,
      // The time of the start is read for its entry, so the abort comes while
      // the start is saved.
      clock: {
        ...createClock(),
        Date: {
          now: () => {
            controller.abort(stopped);
            return 0;
          },
        },
      },
      progress: (event) => {
        events.push(event);
      },
    });

    // Act
    const [sent] = await Promise.allSettled([
      Array.fromAsync(batch.send({ ...options, signal: controller.signal })),
    ]);

    // Assert
    assert.equal(sent.status, 'rejected');
    assert.equal(sent.reason, stopped);
    assert.equal(starts(), 0);
    assert.deepEqual(events, []);
    await assert.rejects(access(reference), { code: 'ENOENT' });
  });

  void parameterized.each(['anthropic', 'openrouter'] as const, (provider) =>
    test(`an abort in the body of a 401 of ${provider} is still a refusal: its entry leaves the file`, async () => {
      // Arrange
      await using directory = await new TemporaryFiles().directory('batch-');
      const reference = join(directory.path, 'job.batch.json');
      const controller = new AbortController();
      const stopped = new Error('the caller stopped');
      await using server = await providerServer((_, response) => {
        response.writeHead(401, { 'content-type': 'application/json' });
        response.write('{');
      });
      // The client has the head of the answer, and not its body.
      const stopping: typeof fetch = async (input, init) => {
        const response = await nodeFetch(input, init);
        controller.abort(stopped);
        return response;
      };
      const batch = observed({
        routes: [providerRoute(provider, 'doStartBatch', server.origin)],
        reference,
        signal: controller.signal,
      });

      // Act
      const { reason } = await scopedFetch.run(stopping, () => batch.send());

      // Assert
      assert.equal(reason, stopped);
      await assert.rejects(access(reference), { code: 'ENOENT' });
    }),
  );

  test('a batch that started and could not be saved is named, also when the signal aborted', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    const controller = new AbortController();
    const { api } = fakeApi({
      name: 'only',
      start: async () => {
        await chmod(directory.path, 0o555);
        controller.abort(new Error('the caller stopped'));
      },
    });
    const batch = observed({
      routes: [new Route({ api, model })],
      reference: join(directory.path, 'job.batch.json'),
      signal: controller.signal,
    });

    try {
      // Act
      const { reason } = await batch.send();

      // Assert
      assert.ok(Error.isError(reason));
      assert.match(reason.message, /^Batch only-1 started/);
    } finally {
      await chmod(directory.path, 0o755);
    }
  });
});

// A route whose call goes to a real client of provider at origin, and whose
// other calls run on a fake: the batch starts, and is completed at once.
function providerRoute(
  provider: 'anthropic' | 'openrouter',
  call: (typeof failingCalls)[number],
  origin: string,
) {
  const real =
    provider === 'anthropic'
      ? createAnthropic({
          apiKey: 'test-key',
          baseURL: `${origin}/v1`,
        }).experimental_batch()
      : new OpenRouterBatch({
          apiKey: 'test-key',
          baseURL: `${origin}/api/v1`,
        });
  const fake = fakeApi({ name: 'only' }).api;
  const called: Pick<
    Experimental_BatchV4,
    'doStartBatch' | 'doGetBatchStatus' | 'doGetBatchResults'
  > = {
    doStartBatch: (startOptions) =>
      (call === 'doStartBatch' ? real : fake).doStartBatch(startOptions),
    doGetBatchStatus: (statusOptions) =>
      (call === 'doGetBatchStatus' ? real : fake).doGetBatchStatus(
        statusOptions,
      ),
    doGetBatchResults: (resultsOptions) =>
      (call === 'doGetBatchResults' ? real : fake).doGetBatchResults(
        resultsOptions,
      ),
  };
  return new Route({
    api: { ...fake, provider: real.provider, ...called },
    model: provider === 'anthropic' ? model : openRouterModel,
    counter: new AnthropicTokenCounter({
      apiKey: 'test-key',
      baseURL: `${origin}/v1`,
    }),
  });
}

// Anthropic's answer for a batch that ended, with its results at host.
function endedBatch(host: string) {
  return JSON.stringify({
    id: 'only-1',
    type: 'message_batch',
    processing_status: 'ended',
    request_counts: {
      processing: 0,
      succeeded: 1,
      errored: 0,
      canceled: 0,
      expired: 0,
    },
    created_at: '2026-12-24T00:00:00Z',
    ended_at: '2026-12-24T01:00:00Z',
    expires_at: '2026-12-25T00:00:00Z',
    results_url: `http://${host}/v1/messages/batches/only-1/results`,
  });
}
