import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { RerankingModelV4CallOptions } from '@ai-sdk/provider';
import { EXPERIMENTAL_EMBEDDING_MODEL_MAX_INPUT_BYTES_PER_CALL } from '@ai-sdk/provider-utils';
import {
  embedMany,
  generateText,
  rerank,
  streamText,
  wrapEmbeddingModel,
  wrapLanguageModel,
} from 'ai';
import {
  MockEmbeddingModelV4,
  MockLanguageModelV4,
  MockRerankingModelV4,
} from 'ai/test';

import { SqliteDatabase } from '@zukhruf/database/sqlite';
import { open } from '@zukhruf/sqlite-open';

import {
  ModelCacheStore,
  embeddingCacheMiddleware,
  embeddingInstructionMiddleware,
  instructionMiddleware,
  rerankingCacheMiddleware,
  rerankingInstructionMiddleware,
  wrapRerankingModel,
} from './index.ts';
import { readStream, streamParts, usage } from './scripted-text-stream.ts';

// A real model cannot run in CI. The AI SDK's mock models stand in for one at
// the provider boundary and record what each call sent.
function embeddingModel(): MockEmbeddingModelV4 {
  return new MockEmbeddingModelV4({
    maxEmbeddingsPerCall: 100,
    doEmbed: async ({ values }) => ({
      embeddings: values.map((value) => [value.length]),
      warnings: [],
    }),
  });
}

function rerankingModel(): {
  model: MockRerankingModelV4;
  calls: RerankingModelV4CallOptions[];
} {
  const calls: RerankingModelV4CallOptions[] = [];
  const model = new MockRerankingModelV4({
    doRerank: async (options) => {
      calls.push(options);
      return {
        ranking: options.documents.values.map((_, index) => ({
          index,
          relevanceScore: options.query.length,
        })),
      };
    },
  });
  return { model, calls };
}

test('embeddingInstructionMiddleware puts the instruction before each text that reaches the model', async () => {
  // Arrange
  const inner = embeddingModel();
  const model = wrapEmbeddingModel({
    model: inner,
    middleware: embeddingInstructionMiddleware({ instruction: 'query: ' }),
  });

  // Act
  await embedMany({ model, values: ['a', 'b c'] });

  // Assert
  assert.deepEqual(
    inner.doEmbedCalls.map(({ values }) => values),
    [['query: a', 'query: b c']],
  );
});

test('embeddingInstructionMiddleware under the byte budget of the README keeps every call of embedMany within the limit of the provider', async () => {
  // Arrange: the README's rule, a count per call and a byte budget lowered by
  // the instruction bytes of that many texts.
  const instruction = 'Represent this passage for retrieval: ';
  const providerLimit = 1_000;
  const maxEmbeddingsPerCall = 8;
  const inner = new MockEmbeddingModelV4({
    maxEmbeddingsPerCall: null,
    doEmbed: async ({ values }) => ({
      embeddings: values.map(() => [1]),
      warnings: [],
    }),
  });
  const model = wrapEmbeddingModel({
    model: Object.assign(inner, {
      [EXPERIMENTAL_EMBEDDING_MODEL_MAX_INPUT_BYTES_PER_CALL]:
        providerLimit - Buffer.byteLength(instruction) * maxEmbeddingsPerCall,
    }),
    middleware: [
      {
        specificationVersion: 'v4',
        overrideMaxEmbeddingsPerCall: () => maxEmbeddingsPerCall,
      },
      embeddingInstructionMiddleware({ instruction }),
    ],
  });
  // Short texts fill a call by the count, long ones by the bytes.
  const values = [
    ...Array.from({ length: 30 }, () => 'x'.repeat(10)),
    ...Array.from({ length: 30 }, () => 'x'.repeat(150)),
  ];

  // Act
  await embedMany({ model, values });

  // Assert
  const bytes = inner.doEmbedCalls.map(({ values }) =>
    values.reduce((sum, value) => sum + Buffer.byteLength(value), 0),
  );
  assert.ok(bytes.length > 1, `one call of ${bytes.join()} bytes`);
  assert.ok(
    bytes.every((call) => call <= providerLimit),
    `calls of ${bytes.join(', ')} bytes`,
  );
});

test('embeddingInstructionMiddleware before the cache puts the instruction in the key, so two instructions over one store keep their vectors apart', async () => {
  // Arrange
  const inner = embeddingModel();
  const store = new ModelCacheStore(new SqliteDatabase(open(':memory:')), {
    table: 'model_cache',
  });
  const instructed = (instruction: string) =>
    wrapEmbeddingModel({
      model: inner,
      middleware: [
        embeddingInstructionMiddleware({ instruction }),
        embeddingCacheMiddleware({ store }),
      ],
    });
  await embedMany({ model: instructed('query: '), values: ['a'] });

  // Act
  const { embeddings } = await embedMany({
    model: instructed('passage: '),
    values: ['a'],
  });

  // Assert
  assert.deepEqual(
    inner.doEmbedCalls.map(({ values }) => values),
    [['query: a'], ['passage: a']],
  );
  assert.deepEqual(embeddings, [['passage: a'.length]]);
});

test('rerankingInstructionMiddleware puts the instruction before the query and leaves the documents whole', async () => {
  // Arrange
  const { model: inner, calls } = rerankingModel();
  const model = wrapRerankingModel({
    model: inner,
    middleware: rerankingInstructionMiddleware({ instruction: 'Find bugs: ' }),
  });

  // Act
  await rerank({ model, query: 'crash', documents: ['a', 'b'] });

  // Assert
  assert.deepEqual(
    calls.map(({ query, documents }) => [query, documents.values]),
    [['Find bugs: crash', ['a', 'b']]],
  );
});

test('rerankingInstructionMiddleware before the cache puts the instruction in the key, so two instructions over one store keep their scores apart', async () => {
  // Arrange
  const { model: inner, calls } = rerankingModel();
  const store = new ModelCacheStore(new SqliteDatabase(open(':memory:')), {
    table: 'model_cache',
  });
  const instructed = (instruction: string) =>
    wrapRerankingModel({
      model: inner,
      middleware: [
        rerankingInstructionMiddleware({ instruction }),
        rerankingCacheMiddleware({ store }),
      ],
    });
  await rerank({ model: instructed('A: '), query: 'q', documents: ['d'] });

  // Act
  const { ranking } = await rerank({
    model: instructed('Longer: '),
    query: 'q',
    documents: ['d'],
  });

  // Assert
  assert.deepEqual(
    calls.map(({ query }) => query),
    ['A: q', 'Longer: q'],
  );
  assert.deepEqual(
    ranking.map(({ score }) => score),
    ['Longer: q'.length],
  );
});

test('instructionMiddleware puts its system message before the system message of the caller, which stays', async () => {
  // Arrange
  const inner = new MockLanguageModelV4({
    doGenerate: async () => ({
      content: [{ type: 'text', text: 'answer' }],
      finishReason: { unified: 'stop', raw: undefined },
      usage,
      warnings: [],
    }),
  });
  const model = wrapLanguageModel({
    model: inner,
    middleware: instructionMiddleware({ instructions: 'You are the agent.' }),
  });

  // Act
  await generateText({
    model,
    instructions: 'You review code.',
    prompt: 'Hi.',
  });

  // Assert
  assert.deepEqual(
    inner.doGenerateCalls.map(({ prompt }) => prompt),
    [
      [
        { role: 'system', content: 'You are the agent.' },
        { role: 'system', content: 'You review code.' },
        {
          role: 'user',
          content: [{ type: 'text', text: 'Hi.' }],
          providerOptions: undefined,
        },
      ],
    ],
  );
});

test('instructionMiddleware puts a list of system messages, with their provider options, first in a streamed call', async () => {
  // Arrange
  const inner = new MockLanguageModelV4({
    doStream: async () => ({ stream: ReadableStream.from(streamParts('a')) }),
  });
  const model = wrapLanguageModel({
    model: inner,
    middleware: instructionMiddleware({
      instructions: [
        {
          role: 'system',
          content: 'You are the agent.',
          providerOptions: { p: { cache: true } },
        },
        { role: 'system', content: 'Answer briefly.' },
      ],
    }),
  });

  // Act
  await readStream(streamText({ model, prompt: 'Hi.' }).stream);

  // Assert
  assert.deepEqual(
    inner.doStreamCalls.map(({ prompt }) => prompt),
    [
      [
        {
          role: 'system',
          content: 'You are the agent.',
          providerOptions: { p: { cache: true } },
        },
        { role: 'system', content: 'Answer briefly.' },
        {
          role: 'user',
          content: [{ type: 'text', text: 'Hi.' }],
          providerOptions: undefined,
        },
      ],
    ],
  );
});

test('instructionMiddleware takes at least one system message', () => {
  // Arrange
  const options = { instructions: [] as const };

  // Act
  // @ts-expect-error a middleware with no message would change no call
  const middleware = () => instructionMiddleware(options);

  // Assert
  assert.equal(typeof middleware, 'function');
});
