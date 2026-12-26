import assert from 'node:assert/strict';
import { access, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import { createAnthropic } from '@ai-sdk/anthropic';
import type {
  Experimental_BatchV4,
  Experimental_BatchV4ItemResult,
  Experimental_BatchV4StartOptions,
  Experimental_BatchV4Status,
} from '@ai-sdk/provider';
import { calcPrice } from '@pydantic/genai-prices';
import { createClock } from '@sinonjs/fake-timers';
import { APICallError, Output } from 'ai';
import { MockLanguageModelV4, MockProviderV4 } from 'ai/test';
import { z } from 'zod';

import { Latch } from '@zukhruf/async';
import { TemporaryFiles } from '@zukhruf/fs';
import { test as parameterized } from '@zukhruf/parameterized-test';

import { Running } from './attempt.ts';
import { BatchMismatchError } from './batch-mismatch-error.ts';
import type { BatchRequest, BatchResult } from './batch.ts';
import { LocalBatch } from './local-batch.ts';
import { NoRouteStartedError } from './no-route-started-error.ts';
import { type BatchProgress, ProviderBatch } from './provider-batch.ts';
import { Route } from './route.ts';
import { Failover, NoNewCompletedFor, WaitForEnd } from './sending.ts';
import { UnknownPriceError } from './unknown-price-error.ts';

const score = z.object({ score: z.literal([0, 1, 2, 3]) });

// A model reply as a provider's batch gives it: its text, and 10 input and 3
// output tokens.
function reply(text: string) {
  return {
    content: [{ type: 'text' as const, text }],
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
  };
}

// A provider batch API that runs no model. It keeps the requests of each
// batch it starts, answers `pending` to the first pendingChecks status checks
// and then `ending`, gives each request the item that answer builds, and
// counts the status checks and the result reads. checked(n) resolves once n
// status checks happened, so a test moves the fake clock only after the wait
// has begun.
function scriptedProvider({
  pendingChecks,
  ending,
  answer,
}: {
  readonly pendingChecks: number;
  readonly ending: 'completed' | 'failed';
  readonly answer: (id: string) => Experimental_BatchV4ItemResult;
}) {
  const started: Experimental_BatchV4StartOptions[] = [];
  const waits: { readonly count: number; readonly resolve: () => void }[] = [];
  let checks = 0;
  let reads = 0;
  const provider: Experimental_BatchV4 = {
    specificationVersion: 'v4',
    provider: 'anthropic.batch',
    supportedUrls: {},
    async doStartBatch(options) {
      started.push(options);
      return {
        batchId: `batch-${started.length}`,
        status: 'pending',
        warnings: [],
      };
    },
    async doGetBatchStatus() {
      checks++;
      for (const wait of waits) if (checks >= wait.count) wait.resolve();
      return { status: checks > pendingChecks ? ending : 'pending' };
    },
    async doGetBatchResults({ batchId }) {
      reads++;
      const batch = started[Number(batchId.slice('batch-'.length)) - 1];
      if (batch === undefined)
        throw new TypeError(`No batch ${batchId} was started`);
      return ReadableStream.from(batch.requests.map(({ id }) => answer(id)));
    },
  };
  return {
    provider,
    started,
    checks: () => checks,
    reads: () => reads,
    checked(count: number): Promise<void> {
      const enough = new Latch();
      waits.push({ count, resolve: () => enough.open() });
      if (checks >= count) enough.open();
      return enough.wait();
    },
  };
}

function succeeded(id: string): Experimental_BatchV4ItemResult {
  return {
    type: 'text',
    id,
    status: 'succeeded',
    result: reply('{"score":3}'),
  };
}

const requests: readonly BatchRequest[] = [
  { id: 'q1', type: 'text', model: 'claude-haiku-5-5', prompt: 'grade q1' },
  { id: 'q2', type: 'text', model: 'claude-haiku-5-5', prompt: 'grade q2' },
];

describe('ProviderBatch', () => {
  test('a second send with other requests, after a first send stopped during its wait, throws BatchMismatchError and starts no batch', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    const reference = join(directory.path, 'job.batch.json');
    const fake = scriptedProvider({
      // Pending at the first check, so the first send waits; a second send that
      // attached by mistake would end and fail the rejects check below.
      pendingChecks: 1,
      ending: 'completed',
      answer: succeeded,
    });
    const clock = createClock();
    const batch = new ProviderBatch({
      sending: new WaitForEnd(
        new Route({ api: fake.provider, model: 'claude-haiku-5-5' }),
      ),
      progress: () => {},
      reference,
      interval: 1_000,
      clock,
    });
    const controller = new AbortController();
    const first = Array.fromAsync(
      batch.send({
        requests,
        output: Output.object({ schema: score }),
        signal: controller.signal,
      }),
    );
    await fake.checked(1);
    controller.abort(new Error('the process ended'));
    await assert.rejects(first, { message: 'the process ended' });

    // Act
    const second = Array.fromAsync(
      batch.send({
        requests: [
          { id: 'other', type: 'text', model: 'claude-sonnet-5', prompt: 'p' },
        ],
        output: Output.object({ schema: score }),
        signal: undefined,
      }),
    );

    // Assert
    await assert.rejects(second, BatchMismatchError);
    assert.equal(fake.started.length, 1);
  });

  test('a second send with the same requests and another output throws BatchMismatchError', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    const reference = join(directory.path, 'job.batch.json');
    const fake = scriptedProvider({
      // Pending at the first check, so the first send waits; a second send that
      // attached by mistake would end and fail the rejects check below.
      pendingChecks: 1,
      ending: 'completed',
      answer: succeeded,
    });
    const batch = new ProviderBatch({
      sending: new WaitForEnd(
        new Route({ api: fake.provider, model: 'claude-haiku-5-5' }),
      ),
      progress: () => {},
      reference,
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
    await fake.checked(1);
    controller.abort(new Error('the process ended'));
    await assert.rejects(first, { message: 'the process ended' });

    // Act
    const second = Array.fromAsync(
      batch.send({
        requests,
        output: Output.object({ schema: z.object({ label: z.string() }) }),
        signal: undefined,
      }),
    );

    // Assert
    await assert.rejects(second, BatchMismatchError);
    assert.equal(fake.started.length, 1);
  });

  test('a rerun with the same requests after the reader stopped early attaches to the same batch, gives every result and deletes the file', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    const reference = join(directory.path, 'job.batch.json');
    const fake = scriptedProvider({
      pendingChecks: 0,
      ending: 'completed',
      answer: succeeded,
    });
    const options = {
      sending: new WaitForEnd(
        new Route({ api: fake.provider, model: 'claude-haiku-5-5' }),
      ),
      progress: () => {},
      reference,
      interval: 1_000,
      clock: createClock(),
    };
    let first: string | undefined;
    for await (const result of new ProviderBatch(options).send({
      requests,
      output: Output.object({ schema: score }),
      signal: undefined,
    })) {
      first = result.id;
      break;
    }
    assert.equal(first, 'q1');

    // Act
    const results = await Array.fromAsync(
      new ProviderBatch(options).send({
        requests,
        output: Output.object({ schema: score }),
        signal: undefined,
      }),
    );

    // Assert
    assert.equal(fake.started.length, 1);
    assert.deepEqual(
      results.map(({ id }) => id),
      ['q1', 'q2'],
    );
    await assert.rejects(access(reference), { code: 'ENOENT' });
  });

  test('an abort during the wait rejects with its reason and keeps the file, and the next send resumes the batch', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    const reference = join(directory.path, 'nested', 'job.batch.json');
    const fake = scriptedProvider({
      pendingChecks: 1,
      ending: 'completed',
      answer: succeeded,
    });
    const options = {
      sending: new WaitForEnd(
        new Route({ api: fake.provider, model: 'claude-haiku-5-5' }),
      ),
      progress: () => {},
      reference,
      interval: 1_000,
      clock: createClock(),
    };
    const controller = new AbortController();
    const reason = new Error('the caller stopped');

    // Act
    const sent = Array.fromAsync(
      new ProviderBatch(options).send({
        requests,
        output: Output.object({ schema: score }),
        signal: controller.signal,
      }),
    );
    await fake.checked(1);
    const during = savedFile.parse(
      JSON.parse(await readFile(reference, 'utf8')),
    );
    controller.abort(reason);
    await assert.rejects(sent, reason);
    const resumed = await Array.fromAsync(
      new ProviderBatch(options).send({
        requests,
        output: Output.object({ schema: score }),
        signal: undefined,
      }),
    );

    // Assert
    assert.equal(during.attempts[0]?.batch.id, 'batch-1');
    assert.equal(fake.started.length, 1);
    assert.deepEqual(
      resumed.map(({ id }) => id),
      ['q1', 'q2'],
    );
  });

  test('no result comes before the provider ends the batch, and the status is checked every interval on the given clock', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    const fake = scriptedProvider({
      pendingChecks: 2,
      ending: 'completed',
      answer: succeeded,
    });
    const clock = createClock();
    const batch = new ProviderBatch({
      sending: new WaitForEnd(
        new Route({ api: fake.provider, model: 'claude-haiku-5-5' }),
      ),
      progress: () => {},
      reference: join(directory.path, 'job.batch.json'),
      interval: 1_000,
      clock,
    });
    let arrived = 0;

    // Act
    const sent = (async () => {
      for await (const _ of batch.send({
        requests,
        output: Output.object({ schema: score }),
        signal: undefined,
      }))
        arrived++;
    })();
    await fake.checked(1);
    await clock.tickAsync(999);
    const checksBeforeTheInterval = fake.checks();
    await clock.tickAsync(1);
    await fake.checked(2);
    const arrivedWhilePending = arrived;
    await clock.tickAsync(1_000);
    await sent;

    // Assert
    assert.equal(checksBeforeTheInterval, 1);
    assert.equal(arrivedWhilePending, 0);
    assert.equal(fake.checks(), 3);
    assert.equal(arrived, 2);
  });

  test('a batch that the provider ends as failed still gives its results', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    const fake = scriptedProvider({
      pendingChecks: 0,
      ending: 'failed',
      answer: (id) => ({
        type: 'text',
        id,
        status: 'expired',
      }),
    });
    const batch = new ProviderBatch({
      sending: new WaitForEnd(
        new Route({ api: fake.provider, model: 'claude-haiku-5-5' }),
      ),
      progress: () => {},
      reference: join(directory.path, 'job.batch.json'),
      interval: 1_000,
      clock: createClock(),
    });

    // Act
    const results = await Array.fromAsync(
      batch.send({
        requests,
        output: Output.object({ schema: score }),
        signal: undefined,
      }),
    );

    // Assert
    assert.deepEqual(
      results.map(({ id, status }) => [id, status]),
      [
        ['q1', 'expired'],
        ['q2', 'expired'],
      ],
    );
  });

  test('results carry the parsed output, an unfit reply as an outputError, and failed and expired items, one for each request', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    const items: Record<string, Experimental_BatchV4ItemResult> = {
      fits: succeeded('fits'),
      unfit: {
        type: 'text',
        id: 'unfit',
        status: 'succeeded',
        result: reply('not json'),
      },
      refused: {
        type: 'text',
        id: 'refused',
        status: 'failed',
        error: { message: 'refused', type: 'invalid_request_error' },
      },
      late: { type: 'text', id: 'late', status: 'expired' },
    };
    const fake = scriptedProvider({
      pendingChecks: 0,
      ending: 'completed',
      answer: (id) => {
        const item = items[id];
        if (item === undefined) throw new TypeError(`No item for ${id}`);
        return item;
      },
    });
    const batch = new ProviderBatch({
      sending: new WaitForEnd(
        new Route({ api: fake.provider, model: 'claude-haiku-5-5' }),
      ),
      progress: () => {},
      reference: join(directory.path, 'job.batch.json'),
      interval: 1_000,
      clock: createClock(),
    });

    // Act
    const results = await Array.fromAsync(
      batch.send({
        requests: Object.keys(items).map((id) => ({
          id,
          type: 'text' as const,
          model: 'claude-haiku-5-5',
          prompt: 'p',
        })),
        output: Output.object({ schema: score }),
        signal: undefined,
      }),
    );

    // Assert
    const byId = new Map(results.map((result) => [result.id, result]));
    assert.deepEqual([...byId.keys()].sort(), [
      'fits',
      'late',
      'refused',
      'unfit',
    ]);
    assert.equal(results.length, 4);
    const fits = byId.get('fits');
    assert.equal(fits?.status, 'succeeded');
    assert.deepEqual(fits.output, { score: 3 });
    const unfit = byId.get('unfit');
    assert.equal(unfit?.status, 'succeeded');
    assert.equal(unfit.outputError?.type, 'AI_NoObjectGeneratedError');
    const refused = byId.get('refused');
    assert.equal(refused?.status, 'failed');
    assert.equal(refused.error.message, 'refused');
    assert.equal(byId.get('late')?.status, 'expired');
  });

  test('the provider receives every request with its model, its settings and the output as its response format', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    const fake = scriptedProvider({
      pendingChecks: 0,
      ending: 'completed',
      answer: succeeded,
    });
    const batch = new ProviderBatch({
      sending: new WaitForEnd(
        new Route({ api: fake.provider, model: 'claude-haiku-5-5' }),
      ),
      progress: () => {},
      reference: join(directory.path, 'job.batch.json'),
      interval: 1_000,
      clock: createClock(),
    });

    // Act
    await Array.fromAsync(
      batch.send({
        requests: [
          {
            id: 'q1',
            type: 'text',
            model: 'claude-haiku-5-5',
            prompt: 'grade',
            temperature: 0,
            providerOptions: { anthropic: { effort: 'low' } },
          },
        ],
        output: Output.object({ schema: score }),
        signal: undefined,
      }),
    );

    // Assert
    const [sent] = fake.started[0]?.requests ?? [];
    assert.equal(sent?.type, 'text');
    assert.equal(sent.id, 'q1');
    assert.equal(sent.modelId, 'claude-haiku-5-5');
    assert.equal(sent.options.temperature, 0);
    assert.deepEqual(sent.options.providerOptions, {
      anthropic: { effort: 'low' },
    });
    const format = sent.options.responseFormat;
    assert.equal(format?.type, 'json');
    assert.ok(format.schema?.properties);
    assert.deepEqual(Object.keys(format.schema.properties), ['score']);
  });

  test('a provider that cannot start the batch rejects the send, and no file is written', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    const reference = join(directory.path, 'job.batch.json');
    const fake = scriptedProvider({
      pendingChecks: 0,
      ending: 'completed',
      answer: succeeded,
    });
    const refusing: Experimental_BatchV4 = {
      ...fake.provider,
      async doStartBatch() {
        throw new APICallError({
          message: 'batches are not enabled',
          url: 'https://provider.test/v1/batches',
          requestBodyValues: {},
          statusCode: 403,
          isRetryable: false,
        });
      },
    };
    const batch = new ProviderBatch({
      sending: new WaitForEnd(
        new Route({ api: refusing, model: 'claude-haiku-5-5' }),
      ),
      progress: () => {},
      reference,
      interval: 1_000,
      clock: createClock(),
    });

    // Act
    const sent = Array.fromAsync(
      batch.send({
        requests,
        output: Output.object({ schema: score }),
        signal: undefined,
      }),
    );

    // Assert
    await assert.rejects(sent, {
      name: 'ModelCallError',
      failure: { kind: 'refused', statusCode: 403 },
    });
    await assert.rejects(access(reference), { code: 'ENOENT' });
  });
  test('a reference file that is not a saved batch rejects the send, and starts no batch', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    const reference = join(directory.path, 'job.batch.json');
    // A file a person edited by hand, or that another tool wrote.
    await writeFile(reference, '{ "batch": "not a batch" }');
    const fake = scriptedProvider({
      pendingChecks: 0,
      ending: 'completed',
      answer: succeeded,
    });
    const batch = new ProviderBatch({
      sending: new WaitForEnd(
        new Route({ api: fake.provider, model: 'claude-haiku-5-5' }),
      ),
      progress: () => {},
      reference,
      interval: 1_000,
      clock: createClock(),
    });

    // Act
    const sent = Array.fromAsync(
      batch.send({
        requests,
        output: Output.object({ schema: score }),
        signal: undefined,
      }),
    );

    // Assert
    await assert.rejects(sent, z.ZodError);
    assert.equal(fake.started.length, 0);
  });

  test('an empty send gives no result, and starts, checks and reads no batch and writes no file', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    const reference = join(directory.path, 'job.batch.json');
    const fake = scriptedProvider({
      pendingChecks: 0,
      ending: 'completed',
      answer: succeeded,
    });
    const batch = new ProviderBatch({
      sending: new WaitForEnd(
        new Route({ api: fake.provider, model: 'claude-haiku-5-5' }),
      ),
      progress: () => {},
      reference,
      interval: 1_000,
      clock: createClock(),
    });

    // Act
    const results = await Array.fromAsync(
      batch.send({
        requests: [],
        output: Output.object({ schema: score }),
        signal: undefined,
      }),
    );

    // Assert
    assert.deepEqual(results, []);
    assert.equal(fake.started.length, 0);
    assert.equal(fake.checks(), 0);
    assert.equal(fake.reads(), 0);
    await assert.rejects(access(reference), { code: 'ENOENT' });
  });

  test('an empty send reads no reference file, so a file that is not a saved batch stays and rejects nothing', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    const reference = join(directory.path, 'job.batch.json');
    await writeFile(reference, '{ "batch": "not a batch" }');
    const fake = scriptedProvider({
      pendingChecks: 0,
      ending: 'completed',
      answer: succeeded,
    });
    const batch = new ProviderBatch({
      sending: new WaitForEnd(
        new Route({ api: fake.provider, model: 'claude-haiku-5-5' }),
      ),
      progress: () => {},
      reference,
      interval: 1_000,
      clock: createClock(),
    });

    // Act
    const results = await Array.fromAsync(
      batch.send({
        requests: [],
        output: Output.object({ schema: score }),
        signal: undefined,
      }),
    );

    // Assert
    assert.deepEqual(results, []);
    assert.equal(fake.started.length, 0);
    assert.equal(
      await readFile(reference, 'utf8'),
      '{ "batch": "not a batch" }',
    );
  });

  test("a request with no model goes to the batch's model with the batch's providerOptions", async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    const fake = scriptedProvider({
      pendingChecks: 0,
      ending: 'completed',
      answer: succeeded,
    });
    const batch = new ProviderBatch({
      sending: new WaitForEnd(
        new Route({
          api: fake.provider,
          model: 'claude-haiku-5-5',
          providerOptions: { anthropic: { effort: 'low' } },
        }),
      ),
      progress: () => {},
      reference: join(directory.path, 'job.batch.json'),
      interval: 1_000,
      clock: createClock(),
    });

    // Act
    await Array.fromAsync(
      batch.send({
        requests: [{ id: 'q1', type: 'text', prompt: 'grade', temperature: 0 }],
        output: Output.object({ schema: score }),
        signal: undefined,
      }),
    );

    // Assert
    const [sent] = fake.started[0]?.requests ?? [];
    assert.equal(sent?.type, 'text');
    assert.equal(sent.modelId, 'claude-haiku-5-5');
    assert.deepEqual(sent.options.providerOptions, {
      anthropic: { effort: 'low' },
    });
    assert.equal(sent.options.temperature, 0);
  });

  test("a request's own model and providerOptions replace the batch's, with no merge", async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    const fake = scriptedProvider({
      pendingChecks: 0,
      ending: 'completed',
      answer: succeeded,
    });
    const batch = new ProviderBatch({
      sending: new WaitForEnd(
        new Route({
          api: fake.provider,
          model: 'claude-haiku-5-5',
          providerOptions: {
            anthropic: { effort: 'low', sendReasoning: false },
          },
        }),
      ),
      progress: () => {},
      reference: join(directory.path, 'job.batch.json'),
      interval: 1_000,
      clock: createClock(),
    });

    // Act
    await Array.fromAsync(
      batch.send({
        requests: [
          {
            id: 'q1',
            type: 'text',
            model: 'claude-sonnet-5',
            prompt: 'grade',
            providerOptions: { anthropic: { effort: 'high' } },
          },
        ],
        output: Output.object({ schema: score }),
        signal: undefined,
      }),
    );

    // Assert
    const [sent] = fake.started[0]?.requests ?? [];
    assert.equal(sent?.type, 'text');
    assert.equal(sent.modelId, 'claude-sonnet-5');
    assert.deepEqual(sent.options.providerOptions, {
      anthropic: { effort: 'high' },
    });
  });

  test('a send under another batch model, after a first send stopped during its wait, throws BatchMismatchError and starts no batch', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    const reference = join(directory.path, 'job.batch.json');
    const fake = scriptedProvider({
      // Pending at the first check, so the first send waits; a second send that
      // attached by mistake would end and fail the rejects check below.
      pendingChecks: 1,
      ending: 'completed',
      answer: succeeded,
    });
    const unmodelled: readonly BatchRequest[] = [
      { id: 'q1', type: 'text', prompt: 'grade q1' },
    ];
    const controller = new AbortController();
    const first = Array.fromAsync(
      new ProviderBatch({
        sending: new WaitForEnd(
          new Route({ api: fake.provider, model: 'claude-haiku-5-5' }),
        ),
        progress: () => {},
        reference,
        interval: 1_000,
        clock: createClock(),
      }).send({
        requests: unmodelled,
        output: Output.object({ schema: score }),
        signal: controller.signal,
      }),
    );
    await fake.checked(1);
    controller.abort(new Error('the process ended'));
    await assert.rejects(first, { message: 'the process ended' });

    // Act
    const second = Array.fromAsync(
      new ProviderBatch({
        sending: new WaitForEnd(
          new Route({ api: fake.provider, model: 'claude-sonnet-5' }),
        ),
        progress: () => {},
        reference,
        interval: 1_000,
        clock: createClock(),
      }).send({
        requests: unmodelled,
        output: Output.object({ schema: score }),
        signal: undefined,
      }),
    );

    // Assert
    await assert.rejects(second, BatchMismatchError);
    assert.equal(fake.started.length, 1);
  });

  test('a send under other batch providerOptions, after a first send stopped during its wait, throws BatchMismatchError and starts no batch', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    const reference = join(directory.path, 'job.batch.json');
    const fake = scriptedProvider({
      // Pending at the first check, so the first send waits; a second send that
      // attached by mistake would end and fail the rejects check below.
      pendingChecks: 1,
      ending: 'completed',
      answer: succeeded,
    });
    const unmodelled: readonly BatchRequest[] = [
      { id: 'q1', type: 'text', prompt: 'grade q1' },
    ];
    const controller = new AbortController();
    const first = Array.fromAsync(
      new ProviderBatch({
        sending: new WaitForEnd(
          new Route({ api: fake.provider, model: 'claude-haiku-5-5' }),
        ),
        progress: () => {},
        reference,
        interval: 1_000,
        clock: createClock(),
      }).send({
        requests: unmodelled,
        output: Output.object({ schema: score }),
        signal: controller.signal,
      }),
    );
    await fake.checked(1);
    controller.abort(new Error('the process ended'));
    await assert.rejects(first, { message: 'the process ended' });

    // Act
    const second = Array.fromAsync(
      new ProviderBatch({
        sending: new WaitForEnd(
          new Route({
            api: fake.provider,
            model: 'claude-haiku-5-5',
            providerOptions: { anthropic: { effort: 'low' } },
          }),
        ),
        progress: () => {},
        reference,
        interval: 1_000,
        clock: createClock(),
      }).send({
        requests: unmodelled,
        output: Output.object({ schema: score }),
        signal: undefined,
      }),
    );

    // Assert
    await assert.rejects(second, BatchMismatchError);
    assert.equal(fake.started.length, 1);
  });

  test("through @ai-sdk/anthropic, the Message Batches create holds each request with its custom_id, the batch's model and the output's schema, and the results JSONL comes back by id, parsed, after the batch ended", async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    const batches = 'https://api.anthropic.com/v1/messages/batches';
    const resultsUrl = `${batches}/msgbatch_01/results`;
    // A Message Batches answer, as the Anthropic API documents it.
    function messageBatch(status: 'in_progress' | 'ended') {
      const ended = status === 'ended';
      return {
        id: 'msgbatch_01',
        type: 'message_batch',
        processing_status: status,
        request_counts: {
          processing: ended ? 0 : 2,
          succeeded: ended ? 2 : 0,
          errored: 0,
          canceled: 0,
          expired: 0,
        },
        created_at: '2026-12-09T10:00:00Z',
        expires_at: '2026-12-10T10:00:00Z',
        archived_at: null,
        cancel_initiated_at: null,
        ended_at: ended ? '2026-12-09T10:05:00Z' : null,
        results_url: ended ? resultsUrl : null,
      };
    }
    function message(text: string) {
      return {
        id: 'msg_01',
        type: 'message',
        role: 'assistant',
        model: 'claude-haiku-4-5',
        content: [{ type: 'text', text }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 3 },
      };
    }
    // The results in another order than the requests, so a result found by
    // its place and not by its custom_id would carry the other output.
    const lines = [
      {
        custom_id: 'q2',
        result: { type: 'succeeded', message: message('{"score":1}') },
      },
      {
        custom_id: 'q1',
        result: { type: 'succeeded', message: message('{"score":3}') },
      },
    ];
    const events: string[] = [];
    const created: unknown[] = [];
    const firstCheck = new Latch();
    let checks = 0;
    async function messageBatches(
      input: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> {
      const request = new Request(input, init);
      const route = `${request.method} ${request.url}`;
      if (route === `POST ${batches}`) {
        created.push(await request.json());
        events.push('create');
        return Response.json(messageBatch('in_progress'));
      }
      if (route === `GET ${batches}/msgbatch_01`) {
        checks++;
        const status = checks === 1 ? 'in_progress' : 'ended';
        events.push(`status ${status}`);
        firstCheck.open();
        return Response.json(messageBatch(status));
      }
      if (route === `GET ${resultsUrl}`) {
        events.push('results');
        return new Response(
          lines.map((line) => JSON.stringify(line)).join('\n'),
        );
      }
      throw new TypeError(`No Message Batches route for ${route}`);
    }
    const clock = createClock();
    const batch = new ProviderBatch({
      sending: new WaitForEnd(
        new Route({
          api: createAnthropic({
            apiKey: 'test',
            fetch: messageBatches,
          }).experimental_batch(),
          model: 'claude-haiku-4-5',
        }),
      ),
      progress: () => {},
      reference: join(directory.path, 'job.batch.json'),
      interval: 1_000,
      clock,
    });
    const results: BatchResult[] = [];

    // Act
    const sent = (async () => {
      for await (const result of batch.send({
        requests: [
          { id: 'q1', type: 'text', prompt: 'grade q1' },
          { id: 'q2', type: 'text', prompt: 'grade q2' },
        ],
        output: Output.object({ schema: score }),
        signal: undefined,
      })) {
        events.push(`result ${result.id}`);
        results.push(result);
      }
    })();
    await firstCheck.wait();
    await clock.tickAsync(1_000);
    await sent;

    // Assert
    const encoded = z
      .object({
        requests: z.array(
          z.object({
            custom_id: z.string(),
            params: z.object({
              model: z.string(),
              output_config: z.object({ format: z.unknown() }),
            }),
          }),
        ),
      })
      .parse(created[0]);
    const format = {
      type: 'json_schema',
      schema: {
        $schema: 'http://json-schema.org/draft-07/schema#',
        type: 'object',
        properties: { score: { type: 'number', enum: [0, 1, 2, 3] } },
        required: ['score'],
        additionalProperties: false,
      },
    };
    assert.deepEqual(
      encoded.requests.map(({ custom_id, params }) => [
        custom_id,
        params.model,
        params.output_config.format,
      ]),
      [
        ['q1', 'claude-haiku-4-5', format],
        ['q2', 'claude-haiku-4-5', format],
      ],
    );
    assert.deepEqual(
      results.map((result) =>
        result.status === 'succeeded'
          ? [result.id, result.output]
          : [result.id, result.status],
      ),
      [
        ['q2', { score: 1 }],
        ['q1', { score: 3 }],
      ],
    );
    assert.deepEqual(events, [
      'create',
      'status in_progress',
      'status ended',
      'status ended',
      'results',
      'result q2',
      'result q1',
    ]);
  });

  test('a send with a model that genai-prices has no price for rejects with UnknownPriceError, starts no batch and writes no file', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    const reference = join(directory.path, 'job.batch.json');
    const fake = scriptedProvider({
      pendingChecks: 0,
      ending: 'completed',
      answer: succeeded,
    });
    const batch = new ProviderBatch({
      sending: new WaitForEnd(
        new Route({ api: fake.provider, model: 'claude-haiku-5-5' }),
      ),
      progress: () => {},
      reference,
      interval: 1_000,
      clock: createClock(),
    });

    // Act
    const sent = Array.fromAsync(
      batch.send({
        requests: [
          { id: 'q1', type: 'text', prompt: 'grade q1' },
          { id: 'q2', type: 'text', model: 'unpriced-model', prompt: 'p' },
        ],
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
    assert.equal(fake.started.length, 0);
    await assert.rejects(access(reference), { code: 'ENOENT' });
  });

  test("a succeeded result carries the batch price of its own model and usage, also for a request that replaces the batch's model", async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    const fake = scriptedProvider({
      pendingChecks: 0,
      ending: 'completed',
      answer: succeeded,
    });
    const batch = new ProviderBatch({
      sending: new WaitForEnd(
        new Route({ api: fake.provider, model: 'claude-haiku-5-5' }),
      ),
      progress: () => {},
      reference: join(directory.path, 'job.batch.json'),
      interval: 1_000,
      clock: createClock(),
    });
    // genai-prices' batch price of 10 input and 3 output tokens, the usage of
    // each reply.
    function batchCost(model: string) {
      const price = calcPrice({ input_tokens: 10, output_tokens: 3 }, model, {
        providerId: 'anthropic',
        priceContext: { processing: 'batch' },
      });
      assert.ok(price);
      const { input_price, output_price, total_price } = price;
      return { input_price, output_price, total_price };
    }

    // Act
    const results = await Array.fromAsync(
      batch.send({
        requests: [
          { id: 'q1', type: 'text', prompt: 'grade q1' },
          { id: 'q2', type: 'text', model: 'claude-sonnet-5', prompt: 'p' },
        ],
        output: Output.object({ schema: score }),
        signal: undefined,
      }),
    );

    // Assert
    assert.deepEqual(
      results.map((result) =>
        result.status === 'succeeded'
          ? [result.id, result.cost]
          : [result.id, result.status],
      ),
      [
        ['q1', batchCost('claude-haiku-5-5')],
        ['q2', batchCost('claude-sonnet-5')],
      ],
    );
    assert.notDeepEqual(
      batchCost('claude-haiku-5-5'),
      batchCost('claude-sonnet-5'),
    );
  });

  test('a send to claude-sonnet-5-6 and claude-opus-5-6 prices its results', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    const fake = scriptedProvider({
      pendingChecks: 0,
      ending: 'completed',
      answer: succeeded,
    });
    const batch = new ProviderBatch({
      sending: new WaitForEnd(
        new Route({ api: fake.provider, model: 'claude-sonnet-5-6' }),
      ),
      progress: () => {},
      reference: join(directory.path, 'job.batch.json'),
      interval: 1_000,
      clock: createClock(),
    });

    // Act
    const results = await Array.fromAsync(
      batch.send({
        requests: [
          { id: 'q1', type: 'text', prompt: 'grade q1' },
          { id: 'q2', type: 'text', model: 'claude-opus-5-6', prompt: 'p' },
        ],
        output: Output.object({ schema: score }),
        signal: undefined,
      }),
    );

    // Assert
    assert.deepEqual(
      results.map((result) =>
        result.status === 'succeeded' && result.costError === undefined
          ? [result.id, result.cost.total_price > 0]
          : [result.id, result.status],
      ),
      [
        ['q1', true],
        ['q2', true],
      ],
    );
  });

  test('a reply whose input tokens were read from the cache costs less than the same tokens with no cache', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    // Both replies have 1,000 input tokens and 3 output tokens; 800 input
    // tokens of the cached reply were read from the cache.
    const inputs: Record<
      string,
      { readonly noCache: number; readonly cacheRead: number | undefined }
    > = {
      cached: { noCache: 200, cacheRead: 800 },
      uncached: { noCache: 1_000, cacheRead: undefined },
    };
    const fake = scriptedProvider({
      pendingChecks: 0,
      ending: 'completed',
      answer: (id) => {
        const input = inputs[id];
        if (input === undefined) throw new TypeError(`No usage for ${id}`);
        return {
          type: 'text',
          id,
          status: 'succeeded',
          result: {
            content: [{ type: 'text', text: '{"score":3}' }],
            finishReason: { unified: 'stop', raw: 'end_turn' },
            usage: {
              inputTokens: { total: 1_000, ...input, cacheWrite: undefined },
              outputTokens: { total: 3, text: 3, reasoning: undefined },
            },
            warnings: [],
          },
        };
      },
    });
    const batch = new ProviderBatch({
      sending: new WaitForEnd(
        new Route({ api: fake.provider, model: 'claude-haiku-5-5' }),
      ),
      progress: () => {},
      reference: join(directory.path, 'job.batch.json'),
      interval: 1_000,
      clock: createClock(),
    });

    // Act
    const results = await Array.fromAsync(
      batch.send({
        requests: [
          { id: 'cached', type: 'text', prompt: 'p' },
          { id: 'uncached', type: 'text', prompt: 'p' },
        ],
        output: Output.object({ schema: score }),
        signal: undefined,
      }),
    );

    // Assert
    const byId = new Map(results.map((result) => [result.id, result]));
    const cached = byId.get('cached');
    const uncached = byId.get('uncached');
    assert.equal(cached?.status, 'succeeded');
    assert.equal(uncached?.status, 'succeeded');
    assert.equal(cached.usage.inputTokens, uncached.usage.inputTokens);
    assert.equal(cached.costError, undefined);
    assert.equal(uncached.costError, undefined);
    assert.ok(cached.cost.total_price < uncached.cost.total_price);
  });

  test('for the same model and usage, a ProviderBatch result costs half a LocalBatch result', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    const providerBatch = new ProviderBatch({
      sending: new WaitForEnd(
        new Route({
          api: scriptedProvider({
            pendingChecks: 0,
            ending: 'completed',
            answer: succeeded,
          }).provider,
          model: 'claude-haiku-4-5',
        }),
      ),
      progress: () => {},
      reference: join(directory.path, 'job.batch.json'),
      interval: 1_000,
      clock: createClock(),
    });
    const localBatch = new LocalBatch({
      provider: new MockProviderV4({
        languageModels: {
          m: new MockLanguageModelV4({
            provider: 'anthropic.messages',
            modelId: 'claude-haiku-4-5',
            doGenerate: async () => reply('{"score":3}'),
          }),
        },
      }),
      model: 'm',
      concurrency: 1,
    });
    const options = {
      requests: [{ id: 'q1', type: 'text' as const, prompt: 'p' }],
      output: Output.object({ schema: score }),
      signal: undefined,
    };

    // Act
    const [batched] = await Array.fromAsync(providerBatch.send(options));
    const [local] = await Array.fromAsync(localBatch.send(options));

    // Assert
    assert.equal(batched?.status, 'succeeded');
    assert.equal(local?.status, 'succeeded');
    assert.equal(batched.usage.inputTokens, local.usage.inputTokens);
    assert.equal(batched.usage.outputTokens, local.usage.outputTokens);
    assert.equal(batched.costError, undefined);
    assert.equal(local.costError, undefined);
    assert.ok(batched.cost.total_price > 0);
    assert.equal(batched.cost.total_price * 2, local.cost.total_price);
  });

  void parameterized.each(
    [
      {
        name: 'whose usage genai-prices refuses',
        // More cached input tokens than input tokens.
        inputTokens: { total: 10, noCache: 0, cacheRead: 50, cacheWrite: 0 },
        costError: /cache_read_tokens \(50\)/,
      },
      {
        name: 'with no count of its input tokens',
        inputTokens: {
          total: undefined,
          noCache: undefined,
          cacheRead: undefined,
          cacheWrite: undefined,
        },
        costError: /no count of the input tokens or of the output tokens/,
      },
    ],
    ({ name, inputTokens, costError }) =>
      test(`a result ${name} is succeeded with a costError and no cost, keeps its text, usage and output, and one send gives every result and deletes its file`, async () => {
        // Arrange
        await using directory = await new TemporaryFiles().directory('batch-');
        const reference = join(directory.path, 'job.batch.json');
        const fake = scriptedProvider({
          pendingChecks: 0,
          ending: 'completed',
          answer: (id) =>
            id === 'q2'
              ? {
                  type: 'text',
                  id,
                  status: 'succeeded',
                  result: {
                    ...reply('{"score":3}'),
                    usage: { ...reply('').usage, inputTokens },
                  },
                }
              : succeeded(id),
        });
        const batch = new ProviderBatch({
          sending: new WaitForEnd(
            new Route({ api: fake.provider, model: 'claude-haiku-5-5' }),
          ),
          progress: () => {},
          reference,
          interval: 1_000,
          clock: createClock(),
        });

        // Act
        const results = await Array.fromAsync(
          batch.send({
            requests: ['q1', 'q2', 'q3'].map((id) => ({
              id,
              type: 'text',
              prompt: 'p',
            })),
            output: Output.object({ schema: score }),
            signal: undefined,
          }),
        );

        // Assert
        assert.deepEqual(
          results.map((result) => [
            result.id,
            result.status === 'succeeded' && result.costError === undefined,
          ]),
          [
            ['q1', true],
            ['q2', false],
            ['q3', true],
          ],
        );
        const unpriced = results[1];
        assert.equal(unpriced?.status, 'succeeded');
        assert.equal(unpriced.cost, undefined);
        assert.equal(unpriced.costError.type, 'Error');
        assert.match(unpriced.costError.message, costError);
        assert.equal(unpriced.text, '{"score":3}');
        assert.deepEqual(unpriced.output, { score: 3 });
        assert.equal(unpriced.usage.inputTokens, inputTokens.total);
        assert.equal(unpriced.usage.outputTokens, 3);
        await assert.rejects(access(reference), { code: 'ENOENT' });
      }),
  );
});

// A batch API of one route that runs no model. status gives the status of
// its batch at each status check (1, 2, …), and answer the row of each
// request, or no row. It keeps the requests of each batch it starts, named
// `${name}-1`, …, and counts the checks and the result reads. checked(n)
// resolves once n checks happened, so a test moves the clock only after the
// wait has begun.
function routeApi({
  name,
  status,
  answer,
}: {
  readonly name: string;
  readonly status: (check: number) => Experimental_BatchV4Status;
  readonly answer: (id: string) => Experimental_BatchV4ItemResult | undefined;
}) {
  const started: Experimental_BatchV4StartOptions[] = [];
  const waits: { readonly count: number; readonly resolve: () => void }[] = [];
  let checks = 0;
  let reads = 0;
  const provider: Experimental_BatchV4 = {
    specificationVersion: 'v4',
    provider: 'anthropic.batch',
    supportedUrls: {},
    async doStartBatch(options) {
      started.push(options);
      return {
        batchId: `${name}-${started.length}`,
        status: 'pending',
        warnings: [],
      };
    },
    async doGetBatchStatus() {
      checks++;
      for (const wait of waits) if (checks >= wait.count) wait.resolve();
      return status(checks);
    },
    async doGetBatchResults() {
      reads++;
      const batch = started.at(-1);
      if (batch === undefined) throw new TypeError(`${name} started no batch`);
      return ReadableStream.from(
        batch.requests.flatMap(({ id }) => {
          const item = answer(id);
          return item === undefined ? [] : [item];
        }),
      );
    },
  };
  return {
    provider,
    started,
    sentIds(batch: number): readonly string[] {
      const options = started[batch];
      if (options === undefined)
        throw new TypeError(`${name} started no batch ${batch}`);
      return options.requests.map(({ id }) => id);
    },
    reads: () => reads,
    checked(count: number): Promise<void> {
      const enough = new Latch();
      waits.push({ count, resolve: () => enough.open() });
      if (checks >= count) enough.open();
      return enough.wait();
    },
  };
}

// A batch API that refuses every start, as OpenRouter's POST /batches did
// with 404 for a model that had no eligible :batch endpoint on the provider
// that the route allows (#9138), and the errors it threw, in order.
function refusingApi(name: string) {
  const errors: APICallError[] = [];
  const provider: Experimental_BatchV4 = {
    specificationVersion: 'v4',
    provider: 'anthropic.batch',
    supportedUrls: {},
    async doStartBatch() {
      const error = new APICallError({
        message: `${name} has no eligible :batch endpoint`,
        url: `https://${name}.test/v1/batches`,
        requestBodyValues: {},
        statusCode: 404,
        isRetryable: false,
      });
      errors.push(error);
      throw error;
    },
    async doGetBatchStatus() {
      throw new TypeError(`${name} started no batch`);
    },
    async doGetBatchResults() {
      throw new TypeError(`${name} started no batch`);
    },
  };
  return { provider, errors };
}

// A pending status whose counts are those of the check.
function pending(completed: number, failed = 0): Experimental_BatchV4Status {
  return {
    status: 'pending',
    requestCounts: {
      total: 100,
      pending: 100 - completed - failed,
      completed,
      failed,
    },
  };
}

// The progress events of a send, and seen(kind, n), which resolves once n
// events of that kind came.
function recorder() {
  const events: BatchProgress[] = [];
  const waits: {
    readonly kind: BatchProgress['kind'];
    readonly count: number;
    readonly resolve: () => void;
  }[] = [];
  const count = (kind: BatchProgress['kind']) =>
    events.filter((event) => event.kind === kind).length;
  return {
    events,
    progress: (event: BatchProgress) => {
      events.push(event);
      for (const wait of waits)
        if (count(wait.kind) >= wait.count) wait.resolve();
    },
    seen(kind: BatchProgress['kind'], times: number): Promise<void> {
      const enough = new Latch();
      waits.push({ kind, count: times, resolve: () => enough.open() });
      if (count(kind) >= times) enough.open();
      return enough.wait();
    },
  };
}

const savedFile = z.object({
  attempts: z.array(
    z.object({
      route: z.number(),
      batch: z.object({ id: z.string() }),
      ids: z.array(z.string()),
      stalledAt: z.string().optional(),
    }),
  ),
});

// Moves the clock one interval of 1 s at a time, each time once api had
// its next status check, from check `from` to check `to`.
async function polls(
  clock: ReturnType<typeof createClock>,
  api: ReturnType<typeof routeApi>,
  from: number,
  to: number,
) {
  for (let check = from; check <= to; check++) {
    await api.checked(check);
    await clock.tickAsync(1_000);
  }
}

// Moves the clock one interval of 1 s at a time, each time once the send
// waits for its next poll, until the send settles; it throws after
// `intervals` intervals.
async function settled<T>(
  clock: ReturnType<typeof createClock>,
  sent: Promise<T>,
  intervals: number,
): Promise<T> {
  // An object, because the compiler keeps `false` of a variable that only a callback sets.
  const send = { done: false };
  sent.then(
    () => {
      send.done = true;
    },
    () => {
      send.done = true;
    },
  );
  for (let moved = 0; !send.done;) {
    if (clock.countTimers() === 0) {
      await setImmediate();
      continue;
    }
    if (moved === intervals)
      throw new Error(`The send did not settle within ${intervals} intervals`);
    moved++;
    await clock.tickAsync(1_000);
  }
  return sent;
}

describe('ProviderBatch failover', () => {
  test("a route whose completed count stays flat for the stall time starts the next route with every request, says 'stalled', and the file lists both attempts", async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    const reference = join(directory.path, 'job.batch.json');
    const first = routeApi({
      name: 'first',
      status: () => pending(0),
      answer: succeeded,
    });
    const second = routeApi({
      name: 'second',
      status: () => pending(0),
      answer: succeeded,
    });
    const clock = createClock();
    const seen = recorder();
    const batch = new ProviderBatch({
      sending: new Failover(
        [
          new Route({ api: first.provider, model: 'claude-haiku-5-5' }),
          new Route({ api: second.provider, model: 'claude-haiku-5-5' }),
        ],
        new NoNewCompletedFor(3_000),
      ),
      reference,
      interval: 1_000,
      clock,
      progress: seen.progress,
    });
    const controller = new AbortController();

    // Act
    const sent = Array.fromAsync(
      batch.send({
        requests,
        output: Output.object({ schema: score }),
        signal: controller.signal,
      }),
    );
    await polls(clock, first, 1, 3);
    await first.checked(4);
    await seen.seen('stalled', 1);
    const file = savedFile.parse(JSON.parse(await readFile(reference, 'utf8')));
    controller.abort(new Error('the test ended'));
    await assert.rejects(sent, { message: 'the test ended' });

    // Assert
    assert.deepEqual(second.sentIds(0), ['q1', 'q2']);
    assert.deepEqual(
      seen.events
        .filter((event) => event.kind === 'started' || event.kind === 'stalled')
        .map(({ kind, batch }) => [kind, batch]),
      [
        ['started', 'first-1'],
        ['stalled', 'first-1'],
        ['started', 'second-1'],
      ],
    );
    assert.deepEqual(
      file.attempts.map(({ route, batch, ids, stalledAt }) => [
        route,
        batch.id,
        ids,
        typeof stalledAt,
      ]),
      [
        [0, 'first-1', ['q1', 'q2'], 'string'],
        [1, 'second-1', ['q1', 'q2'], 'undefined'],
      ],
    );
  });

  test('a route whose completed count rises at each check never stalls, though it runs longer than the stall time', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    const first = routeApi({
      name: 'first',
      status: (check) => (check > 6 ? { status: 'completed' } : pending(check)),
      answer: succeeded,
    });
    const second = routeApi({
      name: 'second',
      status: () => pending(0),
      answer: succeeded,
    });
    const clock = createClock();
    const seen = recorder();
    const batch = new ProviderBatch({
      sending: new Failover(
        [
          new Route({ api: first.provider, model: 'claude-haiku-5-5' }),
          new Route({ api: second.provider, model: 'claude-haiku-5-5' }),
        ],
        new NoNewCompletedFor(3_000),
      ),
      reference: join(directory.path, 'job.batch.json'),
      interval: 1_000,
      clock,
      progress: seen.progress,
    });

    // Act
    const sent = Array.fromAsync(
      batch.send({
        requests,
        output: Output.object({ schema: score }),
        signal: undefined,
      }),
    );
    await polls(clock, first, 1, 6);
    const results = await sent;

    // Assert
    assert.equal(second.started.length, 0);
    assert.ok(!seen.events.some(({ kind }) => kind === 'stalled'));
    assert.deepEqual(
      results.map(({ id }) => id),
      ['q1', 'q2'],
    );
  });

  test('a route whose failed count rises while its completed count stays flat stalls', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    const first = routeApi({
      name: 'first',
      status: (check) => pending(5, check),
      answer: succeeded,
    });
    const second = routeApi({
      name: 'second',
      status: () => pending(0),
      answer: succeeded,
    });
    const clock = createClock();
    const seen = recorder();
    const batch = new ProviderBatch({
      sending: new Failover(
        [
          new Route({ api: first.provider, model: 'claude-haiku-5-5' }),
          new Route({ api: second.provider, model: 'claude-haiku-5-5' }),
        ],
        new NoNewCompletedFor(3_000),
      ),
      reference: join(directory.path, 'job.batch.json'),
      interval: 1_000,
      clock,
      progress: seen.progress,
    });
    const controller = new AbortController();

    // Act
    const sent = Array.fromAsync(
      batch.send({
        requests,
        output: Output.object({ schema: score }),
        signal: controller.signal,
      }),
    );
    await polls(clock, first, 1, 3);
    await seen.seen('stalled', 1);
    controller.abort(new Error('the test ended'));
    await assert.rejects(sent, { message: 'the test ended' });

    // Assert
    assert.equal(second.started.length, 1);
  });

  test('when the next route ends first, each request comes once, from that route, and the stalled batch is never read', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    const reference = join(directory.path, 'job.batch.json');
    const first = routeApi({
      name: 'first',
      status: () => pending(0),
      answer: succeeded,
    });
    const second = routeApi({
      name: 'second',
      status: (check) => (check > 1 ? { status: 'completed' } : pending(0)),
      answer: succeeded,
    });
    const clock = createClock();
    const seen = recorder();
    const late = new Route({ api: second.provider, model: 'claude-haiku-5-5' });
    const batch = new ProviderBatch({
      sending: new Failover(
        [new Route({ api: first.provider, model: 'claude-haiku-5-5' }), late],
        new NoNewCompletedFor(3_000),
      ),
      reference,
      interval: 1_000,
      clock,
      progress: seen.progress,
    });

    // Act
    const sent = Array.fromAsync(
      batch.send({
        requests,
        output: Output.object({ schema: score }),
        signal: undefined,
      }),
    );
    await polls(clock, first, 1, 3);
    await seen.seen('stalled', 1);
    await clock.tickAsync(1_000);
    await polls(clock, second, 1, 1);
    const results = await sent;

    // Assert
    assert.deepEqual(
      results.map(({ id, route }) => [id, route === late]),
      [
        ['q1', true],
        ['q2', true],
      ],
    );
    assert.equal(first.reads(), 0);
    await assert.rejects(access(reference), { code: 'ENOENT' });
  });

  test("a next route with another model sends each request with that model, and its results name that route and carry that model's price", async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    const first = routeApi({
      name: 'first',
      status: () => pending(0),
      answer: succeeded,
    });
    const second = routeApi({
      name: 'second',
      status: (check) => (check > 1 ? { status: 'completed' } : pending(0)),
      answer: succeeded,
    });
    const clock = createClock();
    const seen = recorder();
    const sonnet = new Route({
      api: second.provider,
      model: 'claude-sonnet-5',
    });
    const batch = new ProviderBatch({
      sending: new Failover(
        [new Route({ api: first.provider, model: 'claude-haiku-5-5' }), sonnet],
        new NoNewCompletedFor(3_000),
      ),
      reference: join(directory.path, 'job.batch.json'),
      interval: 1_000,
      clock,
      progress: seen.progress,
    });
    const price = calcPrice(
      { input_tokens: 10, output_tokens: 3 },
      'claude-sonnet-5',
      { providerId: 'anthropic', priceContext: { processing: 'batch' } },
    );
    assert.ok(price);

    // Act
    const sent = Array.fromAsync(
      batch.send({
        requests: [
          { id: 'q1', type: 'text', prompt: 'grade q1' },
          { id: 'q2', type: 'text', prompt: 'grade q2' },
        ],
        output: Output.object({ schema: score }),
        signal: undefined,
      }),
    );
    await polls(clock, first, 1, 3);
    await seen.seen('stalled', 1);
    await clock.tickAsync(1_000);
    await polls(clock, second, 1, 1);
    const results = await sent;

    // Assert
    assert.deepEqual(
      first.started[0]?.requests.map(({ modelId }) => modelId),
      ['claude-haiku-5-5', 'claude-haiku-5-5'],
    );
    assert.deepEqual(
      second.started[0]?.requests.map(({ modelId }) => modelId),
      ['claude-sonnet-5', 'claude-sonnet-5'],
    );
    assert.deepEqual(
      results.map((result) => [
        result.id,
        result.route === sonnet,
        result.status === 'succeeded' ? result.cost?.total_price : undefined,
      ]),
      [
        ['q1', true, price.total_price],
        ['q2', true, price.total_price],
      ],
    );
  });

  test('a request with its own model, failed over to a route of another model, names the model it was sent to and the route that answered it', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    const first = routeApi({
      name: 'first',
      status: () => pending(0),
      answer: succeeded,
    });
    const second = routeApi({
      name: 'second',
      status: (check) => (check > 1 ? { status: 'completed' } : pending(0)),
      answer: succeeded,
    });
    const clock = createClock();
    const sonnet = new Route({
      api: second.provider,
      model: 'claude-sonnet-5',
    });
    const batch = new ProviderBatch({
      sending: new Failover(
        [new Route({ api: first.provider, model: 'claude-haiku-5-5' }), sonnet],
        new NoNewCompletedFor(3_000),
      ),
      reference: join(directory.path, 'job.batch.json'),
      interval: 1_000,
      clock,
      progress: () => {},
    });

    // Act
    const results = await settled(
      clock,
      Array.fromAsync(
        batch.send({
          requests,
          output: Output.object({ schema: score }),
          signal: undefined,
        }),
      ),
      20,
    );

    // Assert
    assert.deepEqual(
      second.started[0]?.requests.map(({ modelId }) => modelId),
      ['claude-haiku-5-5', 'claude-haiku-5-5'],
    );
    assert.deepEqual(
      results.map(({ id, route, model }) => [id, route === sonnet, model]),
      [
        ['q1', true, 'claude-haiku-5-5'],
        ['q2', true, 'claude-haiku-5-5'],
      ],
    );
  });

  test('when the stalled batch ends first, its answered requests come from it, and the next route gives only the rest', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    const first = routeApi({
      name: 'first',
      status: (check) =>
        check > 4 ? { status: 'failed', rawStatus: 'expired' } : pending(0),
      answer: (id) =>
        id === 'q1' ? succeeded(id) : { type: 'text', id, status: 'expired' },
    });
    const second = routeApi({
      name: 'second',
      status: (check) => (check > 1 ? { status: 'completed' } : pending(0)),
      answer: succeeded,
    });
    const clock = createClock();
    const seen = recorder();
    const early = new Route({ api: first.provider, model: 'claude-haiku-5-5' });
    const late = new Route({ api: second.provider, model: 'claude-haiku-5-5' });
    const batch = new ProviderBatch({
      sending: new Failover([early, late], new NoNewCompletedFor(3_000)),
      reference: join(directory.path, 'job.batch.json'),
      interval: 1_000,
      clock,
      progress: seen.progress,
    });

    // Act
    const sent = Array.fromAsync(
      batch.send({
        requests,
        output: Output.object({ schema: score }),
        signal: undefined,
      }),
    );
    await polls(clock, first, 1, 3);
    await seen.seen('stalled', 1);
    await clock.tickAsync(1_000);
    await polls(clock, second, 1, 1);
    const results = await sent;

    // Assert
    assert.deepEqual(
      results.map(({ id, status, route }) => [
        id,
        status,
        route === early ? 'early' : 'late',
      ]),
      [
        ['q1', 'succeeded', 'early'],
        ['q2', 'succeeded', 'late'],
      ],
    );
  });

  test('a batch that ends with no rows passes its requests to the next route, and on the last route they come back failed with its status, and the send does not reject', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    const ended = (check: number): Experimental_BatchV4Status =>
      check > 1
        ? {
            status: 'failed',
            rawStatus: 'expired',
            error: { message: 'the window passed' },
          }
        : pending(0);
    const first = routeApi({
      name: 'first',
      status: ended,
      answer: () => undefined,
    });
    const second = routeApi({
      name: 'second',
      status: ended,
      answer: () => undefined,
    });
    const clock = createClock();
    const seen = recorder();
    const last = new Route({ api: second.provider, model: 'claude-haiku-5-5' });
    const batch = new ProviderBatch({
      sending: new Failover(
        [new Route({ api: first.provider, model: 'claude-haiku-5-5' }), last],
        new NoNewCompletedFor(3_600_000),
      ),
      reference: join(directory.path, 'job.batch.json'),
      interval: 1_000,
      clock,
      progress: seen.progress,
    });

    // Act
    const sent = Array.fromAsync(
      batch.send({
        requests,
        output: Output.object({ schema: score }),
        signal: undefined,
      }),
    );
    await polls(clock, first, 1, 1);
    await seen.seen('started', 2);
    await clock.tickAsync(1_000);
    await polls(clock, second, 1, 1);
    const results = await sent;

    // Assert
    assert.deepEqual(second.sentIds(0), ['q1', 'q2']);
    assert.deepEqual(
      results.map((result) => [
        result.id,
        result.route === last,
        result.status === 'failed' ? result.error.message : result.status,
      ]),
      [
        [
          'q1',
          true,
          'Batch second-1 ended as failed (expired) with no result for request q1: the window passed',
        ],
        [
          'q2',
          true,
          'Batch second-1 ended as failed (expired) with no result for request q2: the window passed',
        ],
      ],
    );
  });

  test('when the next route ends with no rows while the stalled attempt still runs, the route after it starts at once with those requests, and the first answer of each request wins', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    const first = routeApi({
      name: 'first',
      status: (check) =>
        check > 6 ? { status: 'failed', rawStatus: 'expired' } : pending(0),
      answer: (id) =>
        id === 'q1' ? succeeded(id) : { type: 'text', id, status: 'expired' },
    });
    const second = routeApi({
      name: 'second',
      status: () => ({ status: 'failed', rawStatus: 'failed' }),
      answer: () => undefined,
    });
    const third = routeApi({
      name: 'third',
      status: (check) => (check > 2 ? { status: 'completed' } : pending(0)),
      answer: succeeded,
    });
    const clock = createClock();
    const seen = recorder();
    const early = new Route({ api: first.provider, model: 'claude-haiku-5-5' });
    const last = new Route({ api: third.provider, model: 'claude-haiku-5-5' });
    const batch = new ProviderBatch({
      sending: new Failover(
        [
          early,
          new Route({ api: second.provider, model: 'claude-haiku-5-5' }),
          last,
        ],
        new NoNewCompletedFor(3_000),
      ),
      reference: join(directory.path, 'job.batch.json'),
      interval: 1_000,
      clock,
      progress: seen.progress,
    });

    // Act
    const results = await settled(
      clock,
      Array.fromAsync(
        batch.send({
          requests,
          output: Output.object({ schema: score }),
          signal: undefined,
        }),
      ),
      20,
    );

    // Assert
    assert.deepEqual(third.sentIds(0), ['q1', 'q2']);
    assert.deepEqual(
      seen.events
        .filter((event) => event.kind === 'started' || event.kind === 'ended')
        .map(({ kind, batch }) => [kind, batch]),
      [
        ['started', 'first-1'],
        ['started', 'second-1'],
        ['ended', 'second-1'],
        ['started', 'third-1'],
        ['ended', 'first-1'],
        ['ended', 'third-1'],
      ],
    );
    assert.deepEqual(
      results.map(({ id, status, route }) => [
        id,
        status,
        route === early ? 'early' : route === last ? 'last' : 'other',
      ]),
      [
        ['q1', 'succeeded', 'early'],
        ['q2', 'succeeded', 'last'],
      ],
    );
  });

  test('on the last route, a request that its batch ended without stays unanswered while a stalled attempt that holds it still runs, and takes that attempt’s answer', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    const first = routeApi({
      name: 'first',
      status: (check) => (check > 6 ? { status: 'completed' } : pending(0)),
      answer: succeeded,
    });
    const second = routeApi({
      name: 'second',
      status: () => ({ status: 'failed', rawStatus: 'failed' }),
      answer: () => undefined,
    });
    const clock = createClock();
    const seen = recorder();
    const early = new Route({ api: first.provider, model: 'claude-haiku-5-5' });
    const batch = new ProviderBatch({
      sending: new Failover(
        [early, new Route({ api: second.provider, model: 'claude-haiku-5-5' })],
        new NoNewCompletedFor(3_000),
      ),
      reference: join(directory.path, 'job.batch.json'),
      interval: 1_000,
      clock,
      progress: seen.progress,
    });

    // Act
    const results = await settled(
      clock,
      Array.fromAsync(
        batch.send({
          requests,
          output: Output.object({ schema: score }),
          signal: undefined,
        }),
      ),
      20,
    );

    // Assert
    assert.deepEqual(
      results.map(({ id, status, route }) => [id, status, route === early]),
      [
        ['q1', 'succeeded', true],
        ['q2', 'succeeded', true],
      ],
    );
  });

  test('once the stalled attempt answered every request, the send gives each once, deletes the file and checks the next route no more', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    const reference = join(directory.path, 'job.batch.json');
    const first = routeApi({
      name: 'first',
      status: (check) => (check > 5 ? { status: 'completed' } : pending(0)),
      answer: succeeded,
    });
    const second = routeApi({
      name: 'second',
      status: (check) => {
        if (check > 1) throw new Error('second status: network down');
        return pending(0);
      },
      answer: succeeded,
    });
    const clock = createClock();
    const early = new Route({ api: first.provider, model: 'claude-haiku-5-5' });
    const batch = new ProviderBatch({
      sending: new Failover(
        [early, new Route({ api: second.provider, model: 'claude-haiku-5-5' })],
        new NoNewCompletedFor(3_000),
      ),
      reference,
      interval: 1_000,
      clock,
      progress: () => {},
    });

    // Act
    const results = await settled(
      clock,
      Array.fromAsync(
        batch.send({
          requests,
          output: Output.object({ schema: score }),
          signal: undefined,
        }),
      ),
      20,
    );

    // Assert
    assert.equal(second.started.length, 1);
    assert.deepEqual(
      results.map(({ id, route }) => [id, route === early]),
      [
        ['q1', true],
        ['q2', true],
      ],
    );
    await assert.rejects(access(reference), { code: 'ENOENT' });
  });

  test('when both attempts end in the same round and the first answered every request, the batch of the second is never read', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    const first = routeApi({
      name: 'first',
      status: (check) => (check > 5 ? { status: 'completed' } : pending(0)),
      answer: succeeded,
    });
    const second = routeApi({
      name: 'second',
      status: (check) => (check > 1 ? { status: 'completed' } : pending(0)),
      answer: succeeded,
    });
    const clock = createClock();
    const early = new Route({ api: first.provider, model: 'claude-haiku-5-5' });
    const batch = new ProviderBatch({
      sending: new Failover(
        [early, new Route({ api: second.provider, model: 'claude-haiku-5-5' })],
        new NoNewCompletedFor(3_000),
      ),
      reference: join(directory.path, 'job.batch.json'),
      interval: 1_000,
      clock,
      progress: () => {},
    });

    // Act
    const results = await settled(
      clock,
      Array.fromAsync(
        batch.send({
          requests,
          output: Output.object({ schema: score }),
          signal: undefined,
        }),
      ),
      20,
    );

    // Assert
    assert.equal(second.reads(), 0);
    assert.deepEqual(
      results.map(({ id, route }) => [id, route === early]),
      [
        ['q1', true],
        ['q2', true],
      ],
    );
  });

  test('estimate throws BatchMismatchError for a file whose last attempt stalled, as send does', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    const reference = join(directory.path, 'job.batch.json');
    const first = routeApi({
      name: 'first',
      status: () => pending(0),
      answer: succeeded,
    });
    const second = routeApi({
      name: 'second',
      status: () => pending(0),
      answer: succeeded,
    });
    const clock = createClock();
    const seen = recorder();
    const options = {
      sending: new Failover(
        [
          new Route({ api: first.provider, model: 'claude-haiku-5-5' }),
          new Route({ api: second.provider, model: 'claude-haiku-5-5' }),
        ],
        new NoNewCompletedFor(3_000),
      ),
      reference,
      interval: 1_000,
      clock,
      progress: seen.progress,
    };
    const controller = new AbortController();
    const crashed = Array.fromAsync(
      new ProviderBatch(options).send({
        requests,
        output: Output.object({ schema: score }),
        signal: controller.signal,
      }),
    );
    await seen.seen('started', 1);
    controller.abort(new Error('the process ended'));
    await assert.rejects(crashed, { message: 'the process ended' });
    const file = z
      .object({ attempts: z.array(z.looseObject({})) })
      .parse(JSON.parse(await readFile(reference, 'utf8')));
    await writeFile(
      reference,
      JSON.stringify({
        attempts: file.attempts.map((attempt) => ({
          ...attempt,
          stalledAt: new Date(0).toISOString(),
        })),
      }),
    );

    // Act
    const estimate = new ProviderBatch(options).estimate({
      requests,
      output: Output.object({ schema: score }),
      signal: undefined,
    });

    // Assert
    await assert.rejects(estimate, BatchMismatchError);
    await assert.rejects(
      Array.fromAsync(
        new ProviderBatch(options).send({
          requests,
          output: Output.object({ schema: score }),
          signal: undefined,
        }),
      ),
      BatchMismatchError,
    );
  });

  test('a rerun after a crash during the second attempt attaches to both batches, starts none, and gives each request once', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    const reference = join(directory.path, 'job.batch.json');
    const first = routeApi({
      name: 'first',
      status: () => pending(0),
      answer: succeeded,
    });
    const second = routeApi({
      name: 'second',
      status: (check) => (check > 2 ? { status: 'completed' } : pending(0)),
      answer: succeeded,
    });
    const clock = createClock();
    const seen = recorder();
    const options = {
      sending: new Failover(
        [
          new Route({ api: first.provider, model: 'claude-haiku-5-5' }),
          new Route({ api: second.provider, model: 'claude-haiku-5-5' }),
        ],
        new NoNewCompletedFor(3_000),
      ),
      reference,
      interval: 1_000,
      clock,
      progress: seen.progress,
    };
    const controller = new AbortController();
    const crashed = Array.fromAsync(
      new ProviderBatch(options).send({
        requests,
        output: Output.object({ schema: score }),
        signal: controller.signal,
      }),
    );
    await polls(clock, first, 1, 3);
    await seen.seen('stalled', 1);
    controller.abort(new Error('the process ended'));
    await assert.rejects(crashed, { message: 'the process ended' });

    // Act
    const rerun = Array.fromAsync(
      new ProviderBatch(options).send({
        requests,
        output: Output.object({ schema: score }),
        signal: undefined,
      }),
    );
    await polls(clock, second, 1, 2);
    const results = await rerun;

    // Assert
    assert.equal(first.started.length, 1);
    assert.equal(second.started.length, 1);
    assert.deepEqual(
      results.map(({ id }) => id),
      ['q1', 'q2'],
    );
    await assert.rejects(access(reference), { code: 'ENOENT' });
  });

  test('a file whose attempt names a route that the sending does not have throws BatchMismatchError and starts no batch', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    const reference = join(directory.path, 'job.batch.json');
    const first = routeApi({
      name: 'first',
      status: () => pending(0),
      answer: succeeded,
    });
    const second = routeApi({
      name: 'second',
      status: () => pending(0),
      answer: succeeded,
    });
    const clock = createClock();
    const seen = recorder();
    const early = new Route({ api: first.provider, model: 'claude-haiku-5-5' });
    const controller = new AbortController();
    const crashed = Array.fromAsync(
      new ProviderBatch({
        sending: new Failover(
          [
            early,
            new Route({ api: second.provider, model: 'claude-haiku-5-5' }),
          ],
          new NoNewCompletedFor(3_000),
        ),
        reference,
        interval: 1_000,
        clock,
        progress: seen.progress,
      }).send({
        requests,
        output: Output.object({ schema: score }),
        signal: controller.signal,
      }),
    );
    await polls(clock, first, 1, 3);
    await seen.seen('stalled', 1);
    controller.abort(new Error('the process ended'));
    await assert.rejects(crashed, { message: 'the process ended' });

    // Act
    const rerun = Array.fromAsync(
      new ProviderBatch({
        sending: new WaitForEnd(early),
        reference,
        interval: 1_000,
        clock,
        progress: () => {},
      }).send({
        requests,
        output: Output.object({ schema: score }),
        signal: undefined,
      }),
    );

    // Assert
    await assert.rejects(rerun, BatchMismatchError);
    assert.equal(first.started.length, 1);
    assert.equal(second.started.length, 1);
  });

  test('WaitForEnd never starts a second batch, however long the completed count stays flat', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    const only = routeApi({
      name: 'only',
      status: (check) => (check > 20 ? { status: 'completed' } : pending(0)),
      answer: succeeded,
    });
    const clock = createClock();
    const seen = recorder();
    const batch = new ProviderBatch({
      sending: new WaitForEnd(
        new Route({ api: only.provider, model: 'claude-haiku-5-5' }),
      ),
      reference: join(directory.path, 'job.batch.json'),
      interval: 1_000,
      clock,
      progress: seen.progress,
    });

    // Act
    const sent = Array.fromAsync(
      batch.send({
        requests,
        output: Output.object({ schema: score }),
        signal: undefined,
      }),
    );
    await polls(clock, only, 1, 20);
    const results = await sent;

    // Assert
    assert.equal(only.started.length, 1);
    assert.ok(!seen.events.some(({ kind }) => kind === 'stalled'));
    assert.equal(results.length, 2);
  });

  test("the attempt on a failover's last route starts nothing more, however long its completed count stays flat", async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    const first = routeApi({
      name: 'first',
      status: () => pending(0),
      answer: succeeded,
    });
    const second = routeApi({
      name: 'second',
      status: (check) => (check > 10 ? { status: 'completed' } : pending(0)),
      answer: succeeded,
    });
    const clock = createClock();
    const seen = recorder();
    const batch = new ProviderBatch({
      sending: new Failover(
        [
          new Route({ api: first.provider, model: 'claude-haiku-5-5' }),
          new Route({ api: second.provider, model: 'claude-haiku-5-5' }),
        ],
        new NoNewCompletedFor(3_000),
      ),
      reference: join(directory.path, 'job.batch.json'),
      interval: 1_000,
      clock,
      progress: seen.progress,
    });

    // Act
    const sent = Array.fromAsync(
      batch.send({
        requests,
        output: Output.object({ schema: score }),
        signal: undefined,
      }),
    );
    await polls(clock, first, 1, 3);
    await seen.seen('stalled', 1);
    await clock.tickAsync(1_000);
    await polls(clock, second, 1, 10);
    const results = await sent;

    // Assert
    assert.equal(first.started.length, 1);
    assert.equal(second.started.length, 1);
    assert.equal(
      seen.events.filter(({ kind }) => kind === 'stalled').length,
      1,
    );
    assert.equal(results.length, 2);
  });

  test("a route that refuses to start a batch says 'refused', and the next route starts at once with every request and gives every result", async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    const reference = join(directory.path, 'job.batch.json');
    const first = refusingApi('first');
    const second = routeApi({
      name: 'second',
      status: (check) => (check > 1 ? { status: 'completed' } : pending(0)),
      answer: succeeded,
    });
    const clock = createClock();
    const seen = recorder();
    const refused = new Route({
      api: first.provider,
      model: 'claude-haiku-5-5',
    });
    const next = new Route({ api: second.provider, model: 'claude-haiku-5-5' });
    const batch = new ProviderBatch({
      sending: new Failover([refused, next], new NoNewCompletedFor(3_000)),
      reference,
      interval: 1_000,
      clock,
      progress: seen.progress,
    });

    // Act
    const results = await settled(
      clock,
      Array.fromAsync(
        batch.send({
          requests,
          output: Output.object({ schema: score }),
          signal: undefined,
        }),
      ),
      10,
    );

    // Assert
    assert.deepEqual(second.sentIds(0), ['q1', 'q2']);
    assert.deepEqual(
      seen.events
        .filter(({ kind }) => kind === 'refused' || kind === 'started')
        .map((event) =>
          event.kind === 'refused'
            ? [event.kind, event.route === refused, event.message]
            : [event.kind, event.route === next],
        ),
      [
        [
          'refused',
          true,
          'The model call failed with HTTP 404: first has no eligible :batch endpoint',
        ],
        ['started', true],
      ],
    );
    assert.deepEqual(
      results.map(({ id, status, route }) => [id, status, route === next]),
      [
        ['q1', 'succeeded', true],
        ['q2', 'succeeded', true],
      ],
    );
    await assert.rejects(access(reference), { code: 'ENOENT' });
  });

  test("when every route refuses to start a batch, the send rejects with a NoRouteStartedError of each route's reason in route order, naming each route's model and provider, and writes no file", async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    const reference = join(directory.path, 'job.batch.json');
    const first = refusingApi('first');
    const second = refusingApi('second');
    const batch = new ProviderBatch({
      sending: new Failover(
        [
          new Route({ api: first.provider, model: 'claude-haiku-5-5' }),
          new Route({ api: second.provider, model: 'claude-sonnet-5' }),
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
      batch.send({
        requests,
        output: Output.object({ schema: score }),
        signal: undefined,
      }),
    );

    // Assert
    await assert.rejects(sent, (error) => {
      assert.ok(error instanceof NoRouteStartedError);
      assert.match(
        error.message,
        /claude-haiku-5-5 on anthropic\.batch: .*first has no eligible :batch endpoint.*claude-sonnet-5 on anthropic\.batch: .*second has no eligible :batch endpoint/,
      );
      return true;
    });
    await assert.rejects(access(reference), { code: 'ENOENT' });
  });

  test('when a stall hands off to a route that refuses to start a batch, the route after it starts with every request, and the stalled attempt keeps racing', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    const first = routeApi({
      name: 'first',
      status: () => pending(0),
      answer: succeeded,
    });
    const second = refusingApi('second');
    const third = routeApi({
      name: 'third',
      status: (check) => (check > 2 ? { status: 'completed' } : pending(0)),
      answer: succeeded,
    });
    const clock = createClock();
    const seen = recorder();
    const stalled = new Route({
      api: first.provider,
      model: 'claude-haiku-5-5',
    });
    const refused = new Route({
      api: second.provider,
      model: 'claude-haiku-5-5',
    });
    const last = new Route({ api: third.provider, model: 'claude-haiku-5-5' });
    const named = new Map([
      [stalled, 'stalled'],
      [refused, 'refused'],
      [last, 'last'],
    ]);
    const batch = new ProviderBatch({
      sending: new Failover(
        [stalled, refused, last],
        new NoNewCompletedFor(3_000),
      ),
      reference: join(directory.path, 'job.batch.json'),
      interval: 1_000,
      clock,
      progress: seen.progress,
    });

    // Act
    const results = await settled(
      clock,
      Array.fromAsync(
        batch.send({
          requests,
          output: Output.object({ schema: score }),
          signal: undefined,
        }),
      ),
      20,
    );

    // Assert
    assert.deepEqual(third.sentIds(0), ['q1', 'q2']);
    assert.deepEqual(
      seen.events
        .filter(({ kind }) => kind !== 'ended')
        .map(({ kind, route }) => [kind, named.get(route)])
        .slice(0, 9),
      [
        ['started', 'stalled'],
        ['status', 'stalled'],
        ['status', 'stalled'],
        ['status', 'stalled'],
        ['status', 'stalled'],
        ['refused', 'refused'],
        ['stalled', 'stalled'],
        ['started', 'last'],
        ['status', 'stalled'],
      ],
    );
    assert.deepEqual(
      seen.events.flatMap((event) =>
        event.kind === 'stalled' ? [event.successor] : [],
      ),
      ['third-1'],
    );
    assert.deepEqual(
      results.map(({ id, route }) => [id, named.get(route)]),
      [
        ['q1', 'last'],
        ['q2', 'last'],
      ],
    );
  });

  test('when a stall hands off and every route left refuses to start a batch, the send does not reject: it waits for the stalled route, gives its answers, and the requests it left come back failed', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    const first = routeApi({
      name: 'first',
      status: (check) => (check > 8 ? { status: 'completed' } : pending(0)),
      answer: (id) => (id === 'q1' ? succeeded(id) : undefined),
    });
    const second = refusingApi('second');
    const third = refusingApi('third');
    const clock = createClock();
    const seen = recorder();
    const stalled = new Route({
      api: first.provider,
      model: 'claude-haiku-5-5',
    });
    const refusedSecond = new Route({
      api: second.provider,
      model: 'claude-haiku-5-5',
    });
    const refusedThird = new Route({
      api: third.provider,
      model: 'claude-haiku-5-5',
    });
    const named = new Map([
      [stalled, 'stalled'],
      [refusedSecond, 'second'],
      [refusedThird, 'third'],
    ]);
    const batch = new ProviderBatch({
      sending: new Failover(
        [stalled, refusedSecond, refusedThird],
        new NoNewCompletedFor(3_000),
      ),
      reference: join(directory.path, 'job.batch.json'),
      interval: 1_000,
      clock,
      progress: seen.progress,
    });

    // Act
    const results = await settled(
      clock,
      Array.fromAsync(
        batch.send({
          requests,
          output: Output.object({ schema: score }),
          signal: undefined,
        }),
      ),
      20,
    );

    // Assert
    assert.equal(second.errors.length, 1);
    assert.equal(third.errors.length, 1);
    assert.deepEqual(
      seen.events
        .filter(({ kind }) => kind !== 'status')
        .map(({ kind, route }) => [kind, named.get(route)]),
      [
        ['started', 'stalled'],
        ['refused', 'second'],
        ['refused', 'third'],
        ['ended', 'stalled'],
      ],
    );
    assert.deepEqual(
      results.map(({ id, status, route }) => [id, status, named.get(route)]),
      [
        ['q1', 'succeeded', 'stalled'],
        ['q2', 'failed', 'stalled'],
      ],
    );
  });

  test("WaitForEnd whose route refuses to start a batch rejects with that route's refusal, and says nothing", async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    const only = refusingApi('only');
    const seen = recorder();
    const batch = new ProviderBatch({
      sending: new WaitForEnd(
        new Route({ api: only.provider, model: 'claude-haiku-5-5' }),
      ),
      reference: join(directory.path, 'job.batch.json'),
      interval: 1_000,
      clock: createClock(),
      progress: seen.progress,
    });

    // Act
    const sent = Array.fromAsync(
      batch.send({
        requests,
        output: Output.object({ schema: score }),
        signal: undefined,
      }),
    );

    // Assert
    await assert.rejects(sent, {
      name: 'ModelCallError',
      message:
        'The model call failed with HTTP 404: only has no eligible :batch endpoint',
    });
    assert.deepEqual(seen.events, []);
  });

  test('a rerun after a crash, of a send whose first route refused to start, attaches to the batch of the route that started and starts none', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    const reference = join(directory.path, 'job.batch.json');
    const first = refusingApi('first');
    const second = routeApi({
      name: 'second',
      status: (check) => (check > 2 ? { status: 'completed' } : pending(0)),
      answer: succeeded,
    });
    const clock = createClock();
    const seen = recorder();
    const options = {
      sending: new Failover(
        [
          new Route({ api: first.provider, model: 'claude-haiku-5-5' }),
          new Route({ api: second.provider, model: 'claude-haiku-5-5' }),
        ],
        new NoNewCompletedFor(3_000),
      ),
      reference,
      interval: 1_000,
      clock,
      progress: seen.progress,
    };
    const controller = new AbortController();
    const crashed = Array.fromAsync(
      new ProviderBatch(options).send({
        requests,
        output: Output.object({ schema: score }),
        signal: controller.signal,
      }),
    );
    await second.checked(1);
    const file = savedFile.parse(JSON.parse(await readFile(reference, 'utf8')));
    controller.abort(new Error('the process ended'));
    await assert.rejects(crashed, { message: 'the process ended' });

    // Act
    const rerun = Array.fromAsync(
      new ProviderBatch(options).send({
        requests,
        output: Output.object({ schema: score }),
        signal: undefined,
      }),
    );
    await polls(clock, second, 2, 3);
    const results = await rerun;

    // Assert
    assert.deepEqual(
      file.attempts.map(({ route, batch, ids }) => [route, batch.id, ids]),
      [[1, 'second-1', ['q1', 'q2']]],
    );
    assert.equal(first.errors.length, 1);
    assert.equal(second.started.length, 1);
    assert.deepEqual(
      results.map(({ id }) => id),
      ['q1', 'q2'],
    );
    await assert.rejects(access(reference), { code: 'ENOENT' });
  });

  test('a failover of one route, and the results of a running attempt, do not compile', () => {
    // Arrange
    const route = new Route({
      api: routeApi({
        name: 'only',
        status: () => pending(0),
        answer: succeeded,
      }).provider,
      model: 'claude-haiku-5-5',
    });
    const running = new Running(
      {
        route,
        index: 0,
        batch: { version: 2, id: 'only-1', provider: 'anthropic.batch' },
        ids: new Set(['q1']),
        sha256: 'sha',
      },
      undefined,
      0,
    );

    // Act
    // @ts-expect-error A failover takes two routes or more.
    const one = () => new Failover([route], new NoNewCompletedFor(1_000));
    // @ts-expect-error Only an ended attempt has results.
    const read = (): unknown => running.results;

    // Assert
    assert.equal(typeof one, 'function');
    assert.equal(typeof read, 'function');
  });
});
