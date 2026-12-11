import assert from 'node:assert/strict';
import { access, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, test } from 'node:test';

import { createAnthropic } from '@ai-sdk/anthropic';
import type {
  Experimental_BatchV4,
  Experimental_BatchV4ItemResult,
  Experimental_BatchV4StartOptions,
} from '@ai-sdk/provider';
import { calcPrice } from '@pydantic/genai-prices';
import { createClock } from '@sinonjs/fake-timers';
import { APICallError, Output } from 'ai';
import { MockLanguageModelV4, MockProviderV4 } from 'ai/test';
import { z } from 'zod';

import { TemporaryFiles } from '@zukhruf/fs';

import { BatchMismatchError } from './batch-mismatch-error.ts';
import type { BatchRequest, BatchResult } from './batch.ts';
import { LocalBatch } from './local-batch.ts';
import { ProviderBatch } from './provider-batch.ts';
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
      const { promise, resolve } = Promise.withResolvers<void>();
      waits.push({ count, resolve });
      if (checks >= count) resolve();
      return promise;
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
      provider: fake.provider,
      model: 'claude-haiku-5-5',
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
    await assert.rejects(first);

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
      provider: fake.provider,
      model: 'claude-haiku-5-5',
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
    await assert.rejects(first);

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
      provider: fake.provider,
      model: 'claude-haiku-5-5',
      reference,
      interval: 1_000,
      clock: createClock(),
    };
    for await (const result of new ProviderBatch(options).send({
      requests,
      output: Output.object({ schema: score }),
      signal: undefined,
    })) {
      assert.equal(result.id, 'q1');
      break;
    }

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
      provider: fake.provider,
      model: 'claude-haiku-5-5',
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
    const during = JSON.parse(await readFile(reference, 'utf8'));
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
    assert.equal(during.batch.id, 'batch-1');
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
      provider: fake.provider,
      model: 'claude-haiku-5-5',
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
      provider: fake.provider,
      model: 'claude-haiku-5-5',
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
      provider: fake.provider,
      model: 'claude-haiku-5-5',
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
      provider: fake.provider,
      model: 'claude-haiku-5-5',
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
      provider: refusing,
      model: 'claude-haiku-5-5',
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
    await assert.rejects(sent, { statusCode: 403 });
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
      provider: fake.provider,
      model: 'claude-haiku-5-5',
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
    await assert.rejects(sent);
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
      provider: fake.provider,
      model: 'claude-haiku-5-5',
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
      provider: fake.provider,
      model: 'claude-haiku-5-5',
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
      provider: fake.provider,
      model: 'claude-haiku-5-5',
      providerOptions: { anthropic: { effort: 'low' } },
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
      provider: fake.provider,
      model: 'claude-haiku-5-5',
      providerOptions: { anthropic: { effort: 'low', sendReasoning: false } },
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
        provider: fake.provider,
        model: 'claude-haiku-5-5',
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
    await assert.rejects(first);

    // Act
    const second = Array.fromAsync(
      new ProviderBatch({
        provider: fake.provider,
        model: 'claude-sonnet-5',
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
        provider: fake.provider,
        model: 'claude-haiku-5-5',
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
    await assert.rejects(first);

    // Act
    const second = Array.fromAsync(
      new ProviderBatch({
        provider: fake.provider,
        model: 'claude-haiku-5-5',
        providerOptions: { anthropic: { effort: 'low' } },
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
    const firstCheck = Promise.withResolvers<void>();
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
        firstCheck.resolve();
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
      provider: createAnthropic({
        apiKey: 'test',
        fetch: messageBatches,
      }).experimental_batch(),
      model: 'claude-haiku-4-5',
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
    await firstCheck.promise;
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
      provider: fake.provider,
      model: 'claude-haiku-5-5',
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
      provider: fake.provider,
      model: 'claude-haiku-5-5',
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
      provider: fake.provider,
      model: 'claude-haiku-5-5',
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
    assert.ok(cached.cost.total_price < uncached.cost.total_price);
  });

  test('for the same model and usage, a ProviderBatch result costs half a LocalBatch result', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('batch-');
    const providerBatch = new ProviderBatch({
      provider: scriptedProvider({
        pendingChecks: 0,
        ending: 'completed',
        answer: succeeded,
      }).provider,
      model: 'claude-haiku-4-5',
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
    assert.ok(batched.cost.total_price > 0);
    assert.equal(batched.cost.total_price * 2, local.cost.total_price);
  });
});
