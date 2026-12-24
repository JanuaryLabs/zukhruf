import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { constants } from 'node:buffer';
import { chmodSync } from 'node:fs';
import { access, chmod, readFile, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { describe, test } from 'node:test';

import { createAnthropic } from '@ai-sdk/anthropic';
import type {
  Experimental_BatchV4,
  Experimental_BatchV4StartOptions,
} from '@ai-sdk/provider';
import { createClock } from '@sinonjs/fake-timers';
import {
  APICallError,
  EmptyResponseBodyError,
  InvalidArgumentError,
  InvalidPromptError,
  InvalidResponseDataError,
  JSONParseError,
  LoadAPIKeyError,
  LoadSettingError,
  NoSuchModelError,
  Output,
  TypeValidationError,
  UnsupportedFunctionalityError,
} from 'ai';
import { z } from 'zod';

import { TemporaryFiles, isErrno } from '@zukhruf/fs';
import { TcpEndpoint } from '@zukhruf/net';
import { HttpServer } from '@zukhruf/net/http';
import { test as parameterized } from '@zukhruf/parameterized-test';

import {
  BatchMismatchError,
  type BatchProgress,
  type BatchRequest,
  Failover,
  NoNewCompletedFor,
  ProviderBatch,
  Route,
  UnknownStartError,
  WaitForEnd,
} from './index.ts';
import { OpenRouterBatch } from './openrouter/index.ts';

const model = 'claude-haiku-5-5';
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

// Anthropic's batch API over a local server that reads each create to its end
// and then answers it with respond.
async function anthropicApi(
  respond: (request: IncomingMessage, response: ServerResponse) => void,
) {
  let creates = 0;
  const server = new HttpServer(async (request, response) => {
    for await (const _ of request);
    creates++;
    respond(request, response);
  });
  const site = await server.serve(new TcpEndpoint());
  return {
    api: createAnthropic({
      apiKey: 'test-key',
      baseURL: `${site.origin}/v1`,
    }).experimental_batch(),
    creates: () => creates,
    [Symbol.asyncDispose]: () => site[Symbol.asyncDispose](),
  };
}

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
          message: 'the provider said why',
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
        assert.ok(APICallError.isInstance(refusal));
        assert.equal(refusal.statusCode, 401);
        assert.ok(isErrno(unsaved, 'EACCES'));
        return true;
      });
      assert.deepEqual(refusals(events), [
        {
          model,
          outcome: 'nothing-started',
          statusCode: 401,
          message: 'the key is not valid',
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
