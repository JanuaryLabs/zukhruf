import assert from 'node:assert/strict';
import { serialize } from 'node:v8';

import type {
  Experimental_DecisionModelV4CallOptions as DecisionCallOptions,
  ImageModelV4,
  ImageModelV4CallOptions,
  SpeechModelV4CallOptions,
  TranscriptionModelV4,
  TranscriptionModelV4CallOptions,
} from '@ai-sdk/provider';
import {
  experimental_decide,
  generateImage,
  generateSpeech,
  transcribe,
  wrapImageModel,
} from 'ai';
import { Experimental_DecisionMockModelV4, MockSpeechModelV4 } from 'ai/test';

import { SqliteDatabase } from '@zukhruf/database/sqlite';
import { test } from '@zukhruf/parameterized-test';
import { open } from '@zukhruf/sqlite-open';

import {
  ModelCacheStore,
  decisionCacheMiddleware,
  imageCacheMiddleware,
  speechCacheMiddleware,
  transcriptionCacheMiddleware,
  wrapDecisionModel,
  wrapSpeechModel,
  wrapTranscriptionModel,
} from './index.ts';

// What a call of a test sends: a text, a number option and the bytes of a
// file. A kind reads only the fields that its call takes.
type Input = {
  readonly text: string;
  readonly option: number;
  readonly bytes: Uint8Array;
};

const BASE: Input = {
  text: 'a cat',
  option: 1,
  bytes: new Uint8Array([137, 80, 78, 71, 1, 2, 3]),
};

const TIMESTAMP = new Date(Date.UTC(2026, 11, 14, 9, 30));

// MockImageModelV4 and MockTranscriptionModelV4 of ai/test hold undefined
// members, which exactOptionalPropertyTypes refuses as a model of their kind.
function painter({
  doGenerate,
}: Pick<ImageModelV4, 'doGenerate'>): ImageModelV4 {
  return {
    specificationVersion: 'v4',
    provider: 'test',
    modelId: 'painter',
    maxImagesPerCall: 4,
    doGenerate,
  };
}

function listener({
  doGenerate,
}: Pick<TranscriptionModelV4, 'doGenerate'>): TranscriptionModelV4 {
  return {
    specificationVersion: 'v4',
    provider: 'test',
    modelId: 'listener',
    doGenerate,
  };
}

// One kind under its call function of the AI SDK. No model can run in a test:
// each stand-in is a mock model of ai/test at the provider boundary, which
// records each call it gets and answers with the number of that call, so an
// answer that came from the store shows the number of an earlier call.
type Kind = {
  readonly name: string;
  // The fields of Input that the call of the kind sends to the model.
  readonly reads: readonly (keyof Input)[];
  // A model of the kind wrapped with its cache over the store, called through
  // the call function of the AI SDK. `act` gives what the caller reads.
  readonly cached: (store: ModelCacheStore) => {
    readonly act: (input: Input) => Promise<unknown>;
    readonly calls: readonly unknown[];
  };
};

const KINDS: readonly Kind[] = [
  {
    name: 'decision',
    reads: ['text', 'option', 'bytes'],
    cached: (store) => {
      const calls: DecisionCallOptions[] = [];
      const model = wrapDecisionModel({
        model: new Experimental_DecisionMockModelV4({
          provider: 'test',
          modelId: 'decider',
          supportedQuestionTypes: ['boolean'],
          doDecide: async (options) => {
            calls.push(options);
            return {
              answers: {
                q: { type: 'boolean', probability: calls.length / 10 },
              },
              warnings: [],
            };
          },
        }),
        middleware: decisionCacheMiddleware({ store }),
      });
      return {
        calls,
        act: async ({ text, option, bytes }) => {
          const { answers } = await experimental_decide({
            model,
            state: [
              { type: 'text', text },
              { type: 'file', data: bytes, mediaType: 'image/png' },
            ],
            questions: { q: { type: 'boolean', instructions: 'Is it a cat?' } },
            maxOutputTokens: option,
          });
          return answers;
        },
      };
    },
  },
  {
    name: 'image',
    reads: ['text', 'option', 'bytes'],
    cached: (store) => {
      const calls: ImageModelV4CallOptions[] = [];
      const model = wrapImageModel({
        model: painter({
          doGenerate: async (options) => {
            calls.push(options);
            return {
              images: [new Uint8Array([calls.length])],
              warnings: [],
              response: {
                timestamp: TIMESTAMP,
                modelId: 'painter',
                headers: {},
              },
            };
          },
        }),
        middleware: imageCacheMiddleware({ store }),
      });
      return {
        calls,
        act: async ({ text, option, bytes }) => {
          const { images } = await generateImage({
            model,
            prompt: { text, images: [bytes] },
            seed: option,
          });
          return images.map(({ uint8Array }) => [...uint8Array]);
        },
      };
    },
  },
  {
    name: 'speech',
    reads: ['text', 'option'],
    cached: (store) => {
      const calls: SpeechModelV4CallOptions[] = [];
      const model = wrapSpeechModel({
        model: new MockSpeechModelV4({
          provider: 'test',
          modelId: 'speaker',
          doGenerate: async (options) => {
            calls.push(options);
            return {
              audio: new Uint8Array([calls.length]),
              warnings: [],
              response: { timestamp: TIMESTAMP, modelId: 'speaker' },
            };
          },
        }),
        middleware: speechCacheMiddleware({ store }),
      });
      return {
        calls,
        act: async ({ text, option }) => {
          const { audio } = await generateSpeech({
            model,
            text,
            speed: option,
          });
          return [...audio.uint8Array];
        },
      };
    },
  },
  {
    name: 'transcription',
    reads: ['option', 'bytes'],
    cached: (store) => {
      const calls: TranscriptionModelV4CallOptions[] = [];
      const model = wrapTranscriptionModel({
        model: listener({
          doGenerate: async (options) => {
            calls.push(options);
            return {
              text: `call ${calls.length}`,
              segments: [],
              language: 'en',
              durationInSeconds: 1,
              warnings: [],
              response: { timestamp: TIMESTAMP, modelId: 'listener' },
            };
          },
        }),
        middleware: transcriptionCacheMiddleware({ store }),
      });
      return {
        calls,
        act: async ({ option, bytes }) => {
          const { text } = await transcribe({
            model,
            audio: bytes,
            providerOptions: { test: { temperature: option } },
          });
          return text;
        },
      };
    },
  },
];

void test.each(KINDS, ({ name, cached }) =>
  test(`the ${name} cache: a second equal call hits, and the model runs once`, async () => {
    // Arrange
    const { act, calls } = cached(
      new ModelCacheStore(new SqliteDatabase(open(':memory:')), {
        table: 'model_cache',
      }),
    );
    const first = await act(BASE);

    // Act
    const second = await act({ ...BASE, bytes: new Uint8Array(BASE.bytes) });

    // Assert
    assert.equal(calls.length, 1);
    assert.deepEqual(second, first);
  }),
);

void test.each(KINDS, ({ name, cached }) =>
  test(`the ${name} cache: a stored value of another shape fails the call with an error that names its key`, async () => {
    // Arrange
    const { act, calls } = cached(
      new (class extends ModelCacheStore {
        override async get(
          keys: readonly string[],
        ): Promise<ReadonlyMap<string, Uint8Array>> {
          return new Map(keys.map((key) => [key, serialize({ other: 1 })]));
        }
      })(new SqliteDatabase(open(':memory:')), { table: 'model_cache' }),
    );

    // Act
    const call = act(BASE);

    // Assert
    await assert.rejects(call, {
      name: 'Error',
      message: /^The stored value of the key [0-9a-f]{64} does not decode\.$/,
    });
    assert.equal(calls.length, 0);
  }),
);

// Each field that a kind sends, changed alone. A byte input changes by its
// last byte only.
const CHANGES: Readonly<Record<keyof Input, Partial<Input>>> = {
  text: { text: 'a dog' },
  option: { option: 2 },
  bytes: { bytes: new Uint8Array([137, 80, 78, 71, 1, 2, 4]) },
};

void test.each(
  KINDS.flatMap(({ name, reads, cached }) =>
    reads.map((field) => ({ name, field, cached })),
  ),
  ({ name, field, cached }) =>
    test(`the ${name} cache: a call with another ${field} misses`, async () => {
      // Arrange
      const { act, calls } = cached(
        new ModelCacheStore(new SqliteDatabase(open(':memory:')), {
          table: 'model_cache',
        }),
      );
      const first = await act(BASE);

      // Act
      const second = await act({ ...BASE, ...CHANGES[field] });

      // Assert
      assert.equal(calls.length, 2);
      assert.notDeepEqual(second, first);
    }),
);

// The result of each kind as its model gives it, with what JSON does not
// keep: a Date, bytes and an undefined field. `request` is left out of the
// stored value.
const ROUND_TRIPS = [
  {
    name: 'decision',
    twice: async (store: ModelCacheStore) => {
      let calls = 0;
      const model = wrapDecisionModel({
        model: new Experimental_DecisionMockModelV4({
          supportedQuestionTypes: ['score'],
          doDecide: async () => {
            calls += 1;
            return {
              answers: {
                q: { type: 'score', score: 0.1 + 0.2 },
              },
              rounding: { probabilityDecimals: 3 },
              usage: { inputTokens: 7, outputTokens: 1 },
              warnings: [{ type: 'other', message: 'rounded' }],
              providerMetadata: { test: { trace: 'x' } },
              response: { id: 'r1', timestamp: TIMESTAMP, body: { raw: [1] } },
            };
          },
        }),
        middleware: decisionCacheMiddleware({ store }),
      });
      const params: DecisionCallOptions = {
        state: [{ type: 'text', text: 'a cat' }],
        questions: { q: { type: 'score', criteria: ['no', 'yes'] } },
      };
      const first = await model.doDecide(params);
      const second = await model.doDecide(params);
      return { first, second, calls };
    },
  },
  {
    name: 'image',
    twice: async (store: ModelCacheStore) => {
      let calls = 0;
      const model = wrapImageModel({
        model: painter({
          doGenerate: async () => {
            calls += 1;
            return {
              images: [new Uint8Array([0, 255, 7]), new Uint8Array([9])],
              warnings: [],
              providerMetadata: { test: { images: [{ revised: 'a cat' }] } },
              response: {
                timestamp: TIMESTAMP,
                modelId: 'painter',
                headers: undefined,
              },
              usage: {
                inputTokens: 3,
                outputTokens: undefined,
                totalTokens: 3,
              },
            };
          },
        }),
        middleware: imageCacheMiddleware({ store }),
      });
      const params: ImageModelV4CallOptions = {
        prompt: 'a cat',
        n: 2,
        size: undefined,
        aspectRatio: undefined,
        seed: undefined,
        files: undefined,
        mask: undefined,
        providerOptions: {},
      };
      const first = await model.doGenerate(params);
      const second = await model.doGenerate(params);
      return { first, second, calls };
    },
  },
  {
    name: 'speech',
    twice: async (store: ModelCacheStore) => {
      let calls = 0;
      const model = wrapSpeechModel({
        model: new MockSpeechModelV4({
          doGenerate: async () => {
            calls += 1;
            return {
              audio: new Uint8Array([73, 68, 51, 0, 255]),
              warnings: [],
              usage: { characters: 5 },
              request: { body: { text: 'the whole request' } },
              response: {
                timestamp: TIMESTAMP,
                modelId: 'speaker',
                headers: { 'content-type': 'audio/mpeg' },
                body: undefined,
              },
              providerMetadata: { test: { voice: 'alloy' } },
            };
          },
        }),
        middleware: speechCacheMiddleware({ store }),
      });
      const first = await model.doGenerate({ text: 'hi' });
      const second = await model.doGenerate({ text: 'hi' });
      return { first, second, calls };
    },
  },
  {
    name: 'transcription',
    twice: async (store: ModelCacheStore) => {
      let calls = 0;
      const model = wrapTranscriptionModel({
        model: listener({
          doGenerate: async () => {
            calls += 1;
            return {
              text: 'hello there',
              segments: [
                { text: 'hello there', startSecond: 0, endSecond: 1.5 },
              ],
              words: [{ text: 'hello', startSecond: 0, endSecond: 0.5 }],
              language: undefined,
              durationInSeconds: 1.5,
              warnings: [],
              request: { body: 'the whole request' },
              response: { timestamp: TIMESTAMP, modelId: 'listener' },
            };
          },
        }),
        middleware: transcriptionCacheMiddleware({ store }),
      });
      const params: TranscriptionModelV4CallOptions = {
        audio: new Uint8Array([1, 2, 3]),
        mediaType: 'audio/wav',
      };
      const first = await model.doGenerate(params);
      const second = await model.doGenerate(params);
      return { first, second, calls };
    },
  },
];

void test.each(ROUND_TRIPS, ({ name, twice }) =>
  test(`the ${name} cache over a SQLite store gives on a hit the result of the model without its request, byte for byte, with its Date and its undefined fields`, async () => {
    // Arrange
    using database = open(':memory:');
    const store = new ModelCacheStore(new SqliteDatabase(database), {
      table: 'model_cache',
    });

    // Act
    const { first, second, calls } = await twice(store);

    // Assert
    assert.equal(calls, 1);
    const { request, ...answer } = { request: undefined, ...first };
    assert.deepEqual(second, answer);
  }),
);

test('a transcription of the base64 text of the audio hits the entry of its bytes', async () => {
  // Arrange
  let calls = 0;
  const model = wrapTranscriptionModel({
    model: listener({
      doGenerate: async () => {
        calls += 1;
        return {
          text: `call ${calls}`,
          segments: [],
          language: undefined,
          durationInSeconds: undefined,
          warnings: [],
          response: { timestamp: TIMESTAMP, modelId: 'listener' },
        };
      },
    }),
    middleware: transcriptionCacheMiddleware({
      store: new ModelCacheStore(new SqliteDatabase(open(':memory:')), {
        table: 'model_cache',
      }),
    }),
  });
  const audio = new Uint8Array([82, 73, 70, 70, 250]);
  await model.doGenerate({ audio, mediaType: 'audio/wav' });

  // Act
  const { text } = await model.doGenerate({
    audio: Buffer.from(audio).toString('base64'),
    mediaType: 'audio/wav',
  });

  // Assert
  assert.equal(calls, 1);
  assert.equal(text, 'call 1');
});

// A result that the call function of the AI SDK reads as a failure, and a
// call that fails, are not kept: the next equal call runs the model again.
const NEVER_KEPT = [
  {
    name: 'a decision with a refusal, which experimental_decide throws on',
    twice: async (store: ModelCacheStore) => {
      let calls = 0;
      const model = wrapDecisionModel({
        model: new Experimental_DecisionMockModelV4({
          supportedQuestionTypes: ['boolean'],
          doDecide: async () => {
            calls += 1;
            return {
              answers: {
                q: { type: 'boolean', probability: 0.5 },
                r: { type: 'refusal' },
              },
              warnings: [],
            };
          },
        }),
        middleware: decisionCacheMiddleware({ store }),
      });
      const params: DecisionCallOptions = {
        state: [{ type: 'text', text: 'a cat' }],
        questions: {
          q: { type: 'boolean', instructions: 'Is it a cat?' },
          r: { type: 'boolean', instructions: 'Is it sad?' },
        },
      };
      await model.doDecide(params);
      await model.doDecide(params);
      return calls;
    },
  },
  {
    name: 'an image result with no image, which generateImage retries or throws on',
    twice: async (store: ModelCacheStore) => {
      let calls = 0;
      const model = wrapImageModel({
        model: painter({
          doGenerate: async () => {
            calls += 1;
            return {
              images: [],
              warnings: [],
              response: {
                timestamp: TIMESTAMP,
                modelId: 'painter',
                headers: undefined,
              },
            };
          },
        }),
        middleware: imageCacheMiddleware({ store }),
      });
      const params: ImageModelV4CallOptions = {
        prompt: 'a cat',
        n: 1,
        size: undefined,
        aspectRatio: undefined,
        seed: undefined,
        files: undefined,
        mask: undefined,
        providerOptions: {},
      };
      await model.doGenerate(params);
      await model.doGenerate(params);
      return calls;
    },
  },
  {
    name: 'a speech result with no audio, which generateSpeech throws on',
    twice: async (store: ModelCacheStore) => {
      let calls = 0;
      const model = wrapSpeechModel({
        model: new MockSpeechModelV4({
          doGenerate: async () => {
            calls += 1;
            return {
              audio: new Uint8Array(),
              warnings: [],
              response: { timestamp: TIMESTAMP, modelId: 'speaker' },
            };
          },
        }),
        middleware: speechCacheMiddleware({ store }),
      });
      await model.doGenerate({ text: 'hi' });
      await model.doGenerate({ text: 'hi' });
      return calls;
    },
  },
  {
    name: 'a transcription call that fails',
    twice: async (store: ModelCacheStore) => {
      let calls = 0;
      const model = wrapTranscriptionModel({
        model: listener({
          doGenerate: async () => {
            calls += 1;
            throw new Error('the service is down');
          },
        }),
        middleware: transcriptionCacheMiddleware({ store }),
      });
      const params: TranscriptionModelV4CallOptions = {
        audio: new Uint8Array([1]),
        mediaType: 'audio/wav',
      };
      await assert.rejects(
        Promise.try(() => model.doGenerate(params)),
        /the service is down/,
      );
      await assert.rejects(
        Promise.try(() => model.doGenerate(params)),
        /the service is down/,
      );
      return calls;
    },
  },
];

void test.each(NEVER_KEPT, ({ name, twice }) =>
  test(`not kept: ${name}`, async () => {
    // Act
    const calls = await twice(
      new ModelCacheStore(new SqliteDatabase(open(':memory:')), {
        table: 'model_cache',
      }),
    );

    // Assert
    assert.equal(calls, 2);
  }),
);
