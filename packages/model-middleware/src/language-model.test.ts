import assert from 'node:assert/strict';
import { test } from 'node:test';
import { serialize } from 'node:v8';

import type {
  LanguageModelV4CallOptions,
  LanguageModelV4GenerateResult,
  LanguageModelV4StreamPart,
} from '@ai-sdk/provider';
import { generateText, streamText, wrapLanguageModel } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';

import { SqliteDatabase } from '@zukhruf/database/sqlite';
import { open } from '@zukhruf/sqlite-open';

import {
  type LanguageModelCacheHit,
  ModelCacheStore,
  cacheMiddleware,
} from './index.ts';

const USAGE = {
  inputTokens: {
    total: 3,
    noCache: 3,
    cacheRead: undefined,
    cacheWrite: undefined,
  },
  outputTokens: { total: 2, text: 2, reasoning: undefined },
};

const PROMPT: LanguageModelV4CallOptions['prompt'] = [
  { role: 'user', content: [{ type: 'text', text: 'Say hi.' }] },
];

// A real language model cannot run in CI. The AI SDK's own mock model stands
// in for it at the provider boundary and records each call. Its answer holds
// what JSON does not keep: a Date, the bytes of a file and an undefined field.
function answer(text: string): LanguageModelV4GenerateResult {
  return {
    content: [
      { type: 'text', text },
      {
        type: 'file',
        mediaType: 'image/png',
        data: { type: 'data', data: new Uint8Array([1, 2, 3]) },
      },
    ],
    finishReason: { unified: 'stop', raw: undefined },
    usage: USAGE,
    request: { body: { prompt: 'the whole prompt' } },
    response: {
      id: 'response-1',
      timestamp: new Date(Date.UTC(2026, 11, 13, 9, 30)),
      modelId: 'test-model',
    },
    warnings: [],
  };
}

function parts(text: string): LanguageModelV4StreamPart[] {
  return [
    { type: 'stream-start', warnings: [] },
    {
      type: 'response-metadata',
      id: 'response-1',
      timestamp: new Date(Date.UTC(2026, 11, 13, 9, 30)),
    },
    { type: 'text-start', id: 't' },
    { type: 'text-delta', id: 't', delta: text },
    { type: 'text-end', id: 't' },
    {
      type: 'finish',
      usage: USAGE,
      finishReason: { unified: 'stop', raw: undefined },
    },
  ];
}

function streaming(
  give: () => LanguageModelV4StreamPart[],
): MockLanguageModelV4 {
  return new MockLanguageModelV4({
    doStream: async () => ({
      stream: ReadableStream.from(give()),
      response: { headers: { 'x-request': 'r-1' } },
    }),
  });
}

test('a second generate call with the same params calls no model, gives the answer without its request exactly, and reports the hit once', async () => {
  // Arrange
  const fake = new MockLanguageModelV4({
    doGenerate: async () => answer('hi'),
  });
  const hits: LanguageModelCacheHit[] = [];
  const model = wrapLanguageModel({
    model: fake,
    middleware: cacheMiddleware({
      store: new ModelCacheStore(new SqliteDatabase(open(':memory:')), {
        table: 'model_cache',
      }),
      onHit: (hit) => {
        hits.push(hit);
      },
    }),
  });
  const first = await model.doGenerate({ prompt: PROMPT });

  // Act
  const second = await model.doGenerate({ prompt: PROMPT });

  // Assert
  const { request, ...stored } = answer('hi');
  assert.deepEqual(first, answer('hi'));
  assert.deepEqual(second, stored);
  assert.ok(second.response?.timestamp instanceof Date);
  assert.equal(fake.doGenerateCalls.length, 1);
  assert.deepEqual(hits, [{ type: 'generate', result: stored }]);
  assert.ok(request);
});

test('generateText with other headers and another signal hits, and another prompt or temperature misses', async () => {
  // Arrange
  const fake: MockLanguageModelV4 = new MockLanguageModelV4({
    doGenerate: async ({ prompt }) =>
      answer(`answer ${fake.doGenerateCalls.length} to ${prompt.length}`),
  });
  const model = wrapLanguageModel({
    model: fake,
    middleware: cacheMiddleware({
      store: new ModelCacheStore(new SqliteDatabase(open(':memory:')), {
        table: 'model_cache',
      }),
    }),
  });
  const first = await generateText({
    model,
    prompt: 'Say hi.',
    headers: { 'x-run': 'a' },
  });

  // Act
  const again = await generateText({
    model,
    prompt: 'Say hi.',
    headers: { 'x-run': 'b' },
    abortSignal: new AbortController().signal,
  });
  await generateText({ model, prompt: 'Say bye.' });
  await generateText({ model, prompt: 'Say hi.', temperature: 0.5 });

  // Assert
  assert.equal(again.text, first.text);
  assert.equal(fake.doGenerateCalls.length, 3);
  assert.equal(
    fake.doGenerateCalls[0]?.headers?.['user-agent']?.startsWith('ai/'),
    true,
  );
});

test('generateText with the same provider options in another key order, at every depth, hits', async () => {
  // Arrange
  const fake = new MockLanguageModelV4({
    doGenerate: async () => answer('hi'),
  });
  const model = wrapLanguageModel({
    model: fake,
    middleware: cacheMiddleware({
      store: new ModelCacheStore(new SqliteDatabase(open(':memory:')), {
        table: 'model_cache',
      }),
    }),
  });
  const first = await generateText({
    model,
    prompt: 'Say hi.',
    providerOptions: {
      openai: { reasoningEffort: 'low', user: 'u-1' },
      gateway: { order: ['openai', 'azure'], only: ['openai'] },
    },
  });

  // Act
  const again = await generateText({
    model,
    prompt: 'Say hi.',
    providerOptions: {
      gateway: { only: ['openai'], order: ['openai', 'azure'] },
      openai: { user: 'u-1', reasoningEffort: 'low' },
    },
  });

  // Assert
  assert.equal(again.text, first.text);
  assert.equal(fake.doGenerateCalls.length, 1);
});

test('generateText with another nested provider option or another array order misses', async () => {
  // Arrange
  const fake = new MockLanguageModelV4({
    doGenerate: async () => answer('hi'),
  });
  const model = wrapLanguageModel({
    model: fake,
    middleware: cacheMiddleware({
      store: new ModelCacheStore(new SqliteDatabase(open(':memory:')), {
        table: 'model_cache',
      }),
    }),
  });
  await generateText({
    model,
    prompt: 'Say hi.',
    providerOptions: { gateway: { order: ['openai', 'azure'] } },
  });

  // Act
  await generateText({
    model,
    prompt: 'Say hi.',
    providerOptions: { gateway: { order: ['azure', 'openai'] } },
  });
  await generateText({
    model,
    prompt: 'Say hi.',
    providerOptions: { gateway: { order: ['openai'] } },
  });

  // Assert
  assert.equal(fake.doGenerateCalls.length, 3);
});

test('a hit runs no middleware that sits between the cache and the model', async () => {
  // Arrange
  const fake = new MockLanguageModelV4({
    doGenerate: async () => answer('hi'),
  });
  const inner: string[] = [];
  const model = wrapLanguageModel({
    model: fake,
    middleware: [
      cacheMiddleware({
        store: new ModelCacheStore(new SqliteDatabase(open(':memory:')), {
          table: 'model_cache',
        }),
      }),
      {
        specificationVersion: 'v4',
        wrapGenerate: async ({ doGenerate }) => {
          inner.push('generate');
          return doGenerate();
        },
      },
    ],
  });
  await generateText({ model, prompt: 'Say hi.' });

  // Act
  await generateText({ model, prompt: 'Say hi.' });

  // Assert
  assert.deepEqual(inner, ['generate']);
});

test('a second stream with the same params replays the parts and the response of the first exactly, with no model call, and reports the hit once', async () => {
  // Arrange
  const fake = streaming(() => parts('hi'));
  const hits: LanguageModelCacheHit[] = [];
  const model = wrapLanguageModel({
    model: fake,
    middleware: cacheMiddleware({
      store: new ModelCacheStore(new SqliteDatabase(open(':memory:')), {
        table: 'model_cache',
      }),
      onHit: (hit) => {
        hits.push(hit);
      },
    }),
  });
  const first = await model.doStream({ prompt: PROMPT });
  const firstParts = await Array.fromAsync(first.stream);

  // Act
  const second = await model.doStream({ prompt: PROMPT });
  const secondParts = await Array.fromAsync(second.stream);

  // Assert
  assert.deepEqual(firstParts, parts('hi'));
  assert.deepEqual(secondParts, parts('hi'));
  assert.deepEqual(second.response, { headers: { 'x-request': 'r-1' } });
  assert.equal(fake.doStreamCalls.length, 1);
  assert.deepEqual(hits, [{ type: 'stream', parts: parts('hi') }]);
});

test('streamText over a hit gives the text of the first stream', async () => {
  // Arrange
  const fake = streaming(() => parts('hi there'));
  const model = wrapLanguageModel({
    model: fake,
    middleware: cacheMiddleware({
      store: new ModelCacheStore(new SqliteDatabase(open(':memory:')), {
        table: 'model_cache',
      }),
    }),
  });
  await streamText({ model, prompt: 'Say hi.' }).text;

  // Act
  const text = await streamText({ model, prompt: 'Say hi.' }).text;

  // Assert
  assert.equal(text, 'hi there');
  assert.equal(fake.doStreamCalls.length, 1);
});

test('a generate answer does not answer a stream of the same params', async () => {
  // Arrange
  const fake = new MockLanguageModelV4({
    doGenerate: async () => answer('hi'),
    doStream: async () => ({ stream: ReadableStream.from(parts('hi')) }),
  });
  const model = wrapLanguageModel({
    model: fake,
    middleware: cacheMiddleware({
      store: new ModelCacheStore(new SqliteDatabase(open(':memory:')), {
        table: 'model_cache',
      }),
    }),
  });
  await model.doGenerate({ prompt: PROMPT });

  // Act
  const { stream } = await model.doStream({ prompt: PROMPT });
  await Array.fromAsync(stream);

  // Assert
  assert.equal(fake.doStreamCalls.length, 1);
});

test('a stream with an error part is not kept, so the next stream asks the model again', async () => {
  // Arrange
  const fake = streaming(() => [
    ...parts('hi').slice(0, 4),
    { type: 'error', error: 'the provider stopped' },
    ...parts('hi').slice(4),
  ]);
  const model = wrapLanguageModel({
    model: fake,
    middleware: cacheMiddleware({
      store: new ModelCacheStore(new SqliteDatabase(open(':memory:')), {
        table: 'model_cache',
      }),
    }),
  });
  await Array.fromAsync((await model.doStream({ prompt: PROMPT })).stream);

  // Act
  await Array.fromAsync((await model.doStream({ prompt: PROMPT })).stream);

  // Assert
  assert.equal(fake.doStreamCalls.length, 2);
});

test('a stream with no finish part is not kept, so the next stream asks the model again', async () => {
  // Arrange
  const fake = streaming(() => parts('hi').slice(0, 5));
  const model = wrapLanguageModel({
    model: fake,
    middleware: cacheMiddleware({
      store: new ModelCacheStore(new SqliteDatabase(open(':memory:')), {
        table: 'model_cache',
      }),
    }),
  });
  await Array.fromAsync((await model.doStream({ prompt: PROMPT })).stream);

  // Act
  await Array.fromAsync((await model.doStream({ prompt: PROMPT })).stream);

  // Assert
  assert.equal(fake.doStreamCalls.length, 2);
});

test('a stream that the reader cancels is not kept', async () => {
  // Arrange
  const writes: ReadonlyMap<string, Uint8Array>[] = [];
  const model = wrapLanguageModel({
    model: streaming(() => parts('hi')),
    middleware: cacheMiddleware({
      store: new (class extends ModelCacheStore {
        override async set(
          entries: ReadonlyMap<string, Uint8Array>,
        ): Promise<void> {
          writes.push(entries);
          await super.set(entries);
        }
      })(new SqliteDatabase(open(':memory:')), { table: 'model_cache' }),
    }),
  });
  const { stream } = await model.doStream({ prompt: PROMPT });

  // Act
  for await (const part of stream) if (part.type === 'text-delta') break;

  // Assert
  assert.deepEqual(writes, []);
});

test('an error of store.set after a stream reaches the reader at the end of the stream', async () => {
  // Arrange
  const failure = new Error('the disk is full');
  const model = wrapLanguageModel({
    model: streaming(() => parts('hi')),
    middleware: cacheMiddleware({
      store: new (class extends ModelCacheStore {
        override async set(): Promise<void> {
          throw failure;
        }
      })(new SqliteDatabase(open(':memory:')), { table: 'model_cache' }),
    }),
  });
  const { stream } = await model.doStream({ prompt: PROMPT });
  const read: LanguageModelV4StreamPart[] = [];

  // Act
  const reading = stream.pipeTo(
    new WritableStream({
      write: (part) => {
        read.push(part);
      },
    }),
  );

  // Assert
  await assert.rejects(reading, (error) => error === failure);
  assert.deepEqual(read, parts('hi'));
});

test('a generate answer that v8.serialize cannot copy fails the call with its error, and the store gets no write', async () => {
  // Arrange
  const writes: ReadonlyMap<string, Uint8Array>[] = [];
  const model = wrapLanguageModel({
    model: new MockLanguageModelV4({
      doGenerate: async () => ({
        ...answer('hi'),
        response: { body: { parse: () => 'not data' } },
      }),
    }),
    middleware: cacheMiddleware({
      store: new (class extends ModelCacheStore {
        override async set(
          entries: ReadonlyMap<string, Uint8Array>,
        ): Promise<void> {
          writes.push(entries);
        }
      })(new SqliteDatabase(open(':memory:')), { table: 'model_cache' }),
    }),
  });

  // Act
  const call = Promise.try(() => model.doGenerate({ prompt: PROMPT }));

  // Assert
  await assert.rejects(
    call,
    (error) =>
      Error.isError(error) &&
      error.message === "() => 'not data' could not be cloned.",
  );
  assert.deepEqual(writes, []);
});

test('a model error reaches the caller and stores nothing, so the next call asks the model again', async () => {
  // Arrange
  const failure = new Error('the provider is down');
  const fake = new MockLanguageModelV4({
    doGenerate: async () => {
      if (fake.doGenerateCalls.length === 1) throw failure;
      return answer('hi');
    },
  });
  const model = wrapLanguageModel({
    model: fake,
    middleware: cacheMiddleware({
      store: new ModelCacheStore(new SqliteDatabase(open(':memory:')), {
        table: 'model_cache',
      }),
    }),
  });

  // Act
  const failed = Promise.try(() => model.doGenerate({ prompt: PROMPT }));

  // Assert
  await assert.rejects(failed, (error) => error === failure);
  await model.doGenerate({ prompt: PROMPT });
  assert.equal(fake.doGenerateCalls.length, 2);
});

test('a stored value that does not decode fails the call with an error that names its key', async () => {
  // Arrange
  const fake = new MockLanguageModelV4({
    doGenerate: async () => answer('hi'),
  });
  const model = wrapLanguageModel({
    model: fake,
    middleware: cacheMiddleware({
      store: new (class extends ModelCacheStore {
        override async get(
          keys: readonly string[],
        ): Promise<ReadonlyMap<string, Uint8Array>> {
          return new Map(keys.map((key) => [key, new Uint8Array([1, 2, 3])]));
        }
      })(new SqliteDatabase(open(':memory:')), { table: 'model_cache' }),
    }),
  });

  // Act
  const call = Promise.try(() => model.doGenerate({ prompt: PROMPT }));

  // Assert
  await assert.rejects(
    call,
    (error) =>
      Error.isError(error) &&
      /^The stored value of the key [0-9a-f]{64} does not decode\.$/.test(
        error.message,
      ),
  );
  assert.equal(fake.doGenerateCalls.length, 0);
});

test('a stored value of another shape fails a generate and a stream with an error that names its key', async () => {
  // Arrange
  const fake = new MockLanguageModelV4({
    doGenerate: async () => answer('hi'),
    doStream: async () => ({ stream: ReadableStream.from(parts('hi')) }),
  });
  const model = wrapLanguageModel({
    model: fake,
    middleware: cacheMiddleware({
      store: new (class extends ModelCacheStore {
        override async get(
          keys: readonly string[],
        ): Promise<ReadonlyMap<string, Uint8Array>> {
          return new Map(keys.map((key) => [key, serialize({ other: 1 })]));
        }
      })(new SqliteDatabase(open(':memory:')), { table: 'model_cache' }),
    }),
  });

  // Act
  const generate = Promise.try(() => model.doGenerate({ prompt: PROMPT }));
  const stream = Promise.try(() => model.doStream({ prompt: PROMPT }));

  // Assert
  const refusal = {
    name: 'Error',
    message: /^The stored value of the key [0-9a-f]{64} does not decode\.$/,
  };
  await assert.rejects(generate, refusal);
  await assert.rejects(stream, refusal);
  assert.equal(fake.doGenerateCalls.length, 0);
  assert.equal(fake.doStreamCalls.length, 0);
});

test('the store gets the abort signal of the call on its get and its set', async () => {
  // Arrange
  const signals: (AbortSignal | undefined)[] = [];
  const store = new (class extends ModelCacheStore {
    override async get(
      keys: readonly string[],
      options?: { readonly signal?: AbortSignal },
    ): Promise<ReadonlyMap<string, Uint8Array>> {
      signals.push(options?.signal);
      return super.get(keys);
    }

    override async set(
      entries: ReadonlyMap<string, Uint8Array>,
      options?: { readonly signal?: AbortSignal },
    ): Promise<void> {
      signals.push(options?.signal);
      await super.set(entries);
    }
  })(new SqliteDatabase(open(':memory:')), { table: 'model_cache' });
  const model = wrapLanguageModel({
    model: new MockLanguageModelV4({ doGenerate: async () => answer('hi') }),
    middleware: cacheMiddleware({ store }),
  });
  const controller = new AbortController();

  // Act
  await model.doGenerate({ prompt: PROMPT, abortSignal: controller.signal });

  // Assert
  assert.deepEqual(signals, [controller.signal, controller.signal]);
});
