import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { test } from 'node:test';

import type { TranscriptionModelV4 } from '@ai-sdk/provider';
import { wrapEmbeddingModel, wrapLanguageModel } from 'ai';
import {
  MockEmbeddingModelV4,
  MockLanguageModelV4,
  MockRerankingModelV4,
} from 'ai/test';

import { SqliteDatabase } from '@zukhruf/database/sqlite';
import { open } from '@zukhruf/sqlite-open';

import {
  ModelCacheStore,
  cacheMiddleware,
  embeddingCacheMiddleware,
  rerankingCacheMiddleware,
  transcriptionCacheMiddleware,
  wrapRerankingModel,
  wrapTranscriptionModel,
} from './index.ts';

// A store that records each key that a cache reads, over a SQLite database
// in memory.
function recording(): { store: ModelCacheStore; keys: string[] } {
  const keys: string[] = [];
  return {
    keys,
    store: new (class extends ModelCacheStore {
      override async get(
        read: readonly string[],
      ): Promise<ReadonlyMap<string, Uint8Array>> {
        keys.push(...read);
        return super.get(read);
      }
    })(new SqliteDatabase(open(':memory:')), { table: 'model_cache' }),
  };
}

const USAGE = {
  inputTokens: {
    total: 1,
    noCache: 1,
    cacheRead: undefined,
    cacheWrite: undefined,
  },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};

// The keys below were printed by the caches of the commit before byte inputs
// got their digest (59ec4877), for inputs that hold no bytes. A cache that
// gives another key for them makes every stored entry of a host a miss.
test('the embedding, rerank, generate and stream caches give the keys that they gave before byte digests, for inputs with no bytes', async () => {
  // Arrange
  const { store, keys } = recording();
  const embedder = wrapEmbeddingModel({
    model: new MockEmbeddingModelV4({
      provider: 'p',
      modelId: 'e',
      doEmbed: async ({ values }) => ({
        embeddings: values.map(() => [1]),
        warnings: [],
      }),
    }),
    middleware: embeddingCacheMiddleware({ store }),
  });
  const reranker = wrapRerankingModel({
    model: new MockRerankingModelV4({
      provider: 'p',
      modelId: 'r',
      doRerank: async ({ documents }) => ({
        ranking: documents.values.map((_, index) => ({
          index,
          relevanceScore: index,
        })),
      }),
    }),
    middleware: rerankingCacheMiddleware({ store }),
  });
  const language = wrapLanguageModel({
    model: new MockLanguageModelV4({
      provider: 'p',
      modelId: 'l',
      doGenerate: async () => ({
        content: [{ type: 'text', text: 'hi' }],
        finishReason: { unified: 'stop', raw: undefined },
        usage: USAGE,
        warnings: [],
      }),
      doStream: async () => ({
        stream: ReadableStream.from([
          {
            type: 'finish' as const,
            usage: USAGE,
            finishReason: { unified: 'stop' as const, raw: undefined },
          },
        ]),
      }),
    }),
    middleware: cacheMiddleware({ store }),
  });
  const prompt = [
    {
      role: 'user' as const,
      content: [{ type: 'text' as const, text: 'Say hi.' }],
    },
  ];

  // Act
  await embedder.doEmbed({ values: ['a', 'b'] });
  await embedder.doEmbed({
    values: ['a'],
    dimensions: 2,
    providerOptions: { p: { z: 1, a: [1, { y: 2, b: 3 }] } },
  });
  await reranker.doRerank({
    query: 'q',
    documents: { type: 'text', values: ['a'] },
  });
  await reranker.doRerank({
    query: 'q',
    documents: { type: 'object', values: [{ z: 1, a: 'x' }] },
    providerOptions: { p: { k: 'v' } },
  });
  await language.doGenerate({
    prompt,
    temperature: 0,
    providerOptions: { p: { b: 1, a: 2 } },
  });
  const { stream } = await language.doStream({ prompt });
  await Array.fromAsync(stream);

  // Assert
  assert.deepEqual(keys, [
    'a7c8e21d7ffefa6a6741814558f8b473f2c7d1a64a63f47a2abd0e5a549d8d5e',
    '4d743b284eb9e75b45978604fc734835b363ea7b9a66dd2b2fe9785ba0a0bc98',
    'bddd7774eecf6bed2e0f42b7ffe3b605eabf91aeb286335b2f6d876180134de3',
    '0dac682cc8a7eaffe8d5c5ecbbedf6037ae5a22b07ed4f41fcdecd897e94bf22',
    'ff783b0d397cc839dbbf4c7c007fb306cccd78ad3ccd61fa2751d4f75e08ee74',
    '150ad7a29a6e97dfd3ab85248ffa4e50a8267cc08b5b8b69e499f433662c4e9d',
    '634d832705da152d3f6e365b39b228869f4bf0c9bb16148ccfa356953c64e530',
  ]);
});

test('a byte input is keyed by the sha256 of its bytes, in the array that the README gives', async () => {
  // Arrange
  const { store, keys } = recording();
  const transcriber: TranscriptionModelV4 = {
    specificationVersion: 'v4',
    provider: 'p',
    modelId: 't',
    doGenerate: async () => ({
      text: 'hi',
      segments: [],
      language: undefined,
      durationInSeconds: undefined,
      warnings: [],
      response: { timestamp: new Date(0), modelId: 't' },
    }),
  };
  const model = wrapTranscriptionModel({
    model: transcriber,
    middleware: transcriptionCacheMiddleware({ store }),
  });
  const audio = new Uint8Array([82, 73, 70, 70, 0, 255]);

  // Act
  await model.doGenerate({ audio, mediaType: 'audio/wav' });

  // Assert
  const digest = hash('sha256', audio);
  assert.deepEqual(keys, [
    hash(
      'sha256',
      `["transcription",1,"p","t",{"audio":{"sha256":"${digest}"},"mediaType":"audio/wav"}]`,
    ),
  ]);
});
