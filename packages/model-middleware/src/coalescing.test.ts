import assert from 'node:assert/strict';
// Each call that started reaches the middleware within one turn of the
// event loop: the call functions reach it in microtasks.
import { setImmediate as turn } from 'node:timers/promises';

import type {
  ImageModelV4,
  LanguageModelV4StreamPart,
  TranscriptionModelV4,
} from '@ai-sdk/provider';
import {
  generateImage,
  generateText,
  streamText,
  wrapImageModel,
  wrapLanguageModel,
} from 'ai';
import { MockLanguageModelV4, MockSpeechModelV4 } from 'ai/test';

import { untilAborted } from '@zukhruf/async';
import { SqliteDatabase } from '@zukhruf/database/sqlite';
import { test } from '@zukhruf/parameterized-test';
import { open } from '@zukhruf/sqlite-open';

import {
  ModelCacheStore,
  cacheMiddleware,
  coalescingMiddleware,
  imageCoalescingMiddleware,
  speechCoalescingMiddleware,
  transcriptionCoalescingMiddleware,
  wrapSpeechModel,
  wrapTranscriptionModel,
} from './index.ts';
import { readStream, streamParts, usage } from './scripted-text-stream.ts';

/** What one caller reads: the answer, which names the model call that gave it, and the usage. */
type Read = { readonly answer: unknown; readonly usage: unknown };

type CallOptions = {
  readonly abortSignal?: AbortSignal;
  readonly headers?: Record<string, string>;
};

// One kind behind its coalescing middleware. No model can run in a test: a
// stand-in at the provider boundary records each call and answers once `gate`
// settles, with the number of its call, or fails with the gate's rejection. As
// a provider's request, it rejects with the reason when its call's signal
// aborts.
// Language and image are read through the call function of the AI SDK. A
// speech and a transcription call function gives no usage, so those two are
// read through their wrapped model, as a host's middleware before the
// coalescing reads them.
type Kind = {
  readonly name: string;
  readonly coalesced: (gate: Promise<void>) => {
    readonly calls: readonly unknown[];
    readonly act: (text: string, options?: CallOptions) => Promise<Read>;
  };
  /** The answer of the first model call, as its caller reads it. */
  readonly firstAnswer: unknown;
  /** The usage of the model's answer, as its caller reads it. */
  readonly leaderUsage: unknown;
  /** The usage that a joiner reads. */
  readonly joinerUsage: unknown;
};

const KINDS: readonly Kind[] = [
  {
    name: 'language',
    coalesced: (gate) => {
      const calls: unknown[] = [];
      const model = wrapLanguageModel({
        model: new MockLanguageModelV4({
          doGenerate: async (options) => {
            calls.push(options);
            const call = calls.length;
            await untilAborted(gate, options.abortSignal);
            return {
              content: [{ type: 'text', text: `call ${call}` }],
              finishReason: { unified: 'stop', raw: undefined },
              usage,
              warnings: [],
            };
          },
        }),
        middleware: coalescingMiddleware(),
      });
      return {
        calls,
        act: async (prompt, options = {}) => {
          const result = await generateText({
            model,
            prompt,
            maxRetries: 0,
            ...options,
          });
          return { answer: result.text, usage: result.usage.totalTokens };
        },
      };
    },
    firstAnswer: 'call 1',
    leaderUsage: 2,
    joinerUsage: 0,
  },
  {
    name: 'image',
    coalesced: (gate) => {
      const calls: unknown[] = [];
      const painter: ImageModelV4 = {
        specificationVersion: 'v4',
        provider: 'test',
        modelId: 'image',
        maxImagesPerCall: 1,
        doGenerate: async (options) => {
          calls.push(options);
          const call = calls.length;
          await untilAborted(gate, options.abortSignal);
          return {
            images: [new Uint8Array([call])],
            warnings: [],
            usage: { inputTokens: 3, outputTokens: 4, totalTokens: 7 },
            response: {
              timestamp: new Date(0),
              modelId: 'image',
              headers: {},
            },
          };
        },
      };
      const model = wrapImageModel({
        model: painter,
        middleware: imageCoalescingMiddleware(),
      });
      return {
        calls,
        act: async (prompt, options = {}) => {
          const result = await generateImage({
            model,
            prompt,
            maxRetries: 0,
            ...options,
          });
          return {
            answer: result.images.map(({ uint8Array }) => [...uint8Array]),
            usage: result.usage.totalTokens,
          };
        },
      };
    },
    firstAnswer: [[1]],
    leaderUsage: 7,
    joinerUsage: 0,
  },
  {
    name: 'speech',
    coalesced: (gate) => {
      const calls: unknown[] = [];
      const model = wrapSpeechModel({
        model: new MockSpeechModelV4({
          doGenerate: async (options) => {
            calls.push(options);
            const call = calls.length;
            await untilAborted(gate, options.abortSignal);
            return {
              audio: new Uint8Array([call]),
              warnings: [],
              usage: { characters: 5 },
              response: { timestamp: new Date(0), modelId: 'speech' },
            };
          },
        }),
        middleware: speechCoalescingMiddleware(),
      });
      return {
        calls,
        act: async (text, options = {}) => {
          const result = await model.doGenerate({ text, ...options });
          return { answer: result.audio, usage: result.usage };
        },
      };
    },
    firstAnswer: new Uint8Array([1]),
    leaderUsage: { characters: 5 },
    joinerUsage: undefined,
  },
  {
    name: 'transcription',
    coalesced: (gate) => {
      const calls: unknown[] = [];
      const listener: TranscriptionModelV4 = {
        specificationVersion: 'v4',
        provider: 'test',
        modelId: 'transcription',
        doGenerate: async (options) => {
          calls.push(options);
          const call = calls.length;
          await untilAborted(gate, options.abortSignal);
          return {
            text: `call ${call}`,
            segments: [],
            language: 'en',
            durationInSeconds: 1,
            warnings: [],
            usage: { seconds: 1 },
            response: { timestamp: new Date(0), modelId: 'transcription' },
          };
        },
      };
      const model = wrapTranscriptionModel({
        model: listener,
        middleware: transcriptionCoalescingMiddleware(),
      });
      return {
        calls,
        act: async (text, options = {}) => {
          const result = await model.doGenerate({
            audio: new TextEncoder().encode(text),
            mediaType: 'audio/wav',
            ...options,
          });
          return { answer: result.text, usage: result.usage };
        },
      };
    },
    firstAnswer: 'call 1',
    leaderUsage: { seconds: 1 },
    joinerUsage: undefined,
  },
];

void test.each(KINDS, ({ name, coalesced, firstAnswer }) =>
  test(`${name}: two equal calls at the same time make one model call, and both get its answer, also with other headers`, async () => {
    // Arrange
    const gate = Promise.withResolvers<void>();
    const { act, calls } = coalesced(gate.promise);
    const first = act('a cat');
    const second = act('a cat', { headers: { 'x-caller': 'second' } });
    await turn();

    // Act
    gate.resolve();
    const [leader, joiner] = await Promise.all([first, second]);

    // Assert
    assert.equal(calls.length, 1);
    assert.deepEqual(
      [leader.answer, joiner.answer],
      [firstAnswer, firstAnswer],
    );
  }),
);

void test.each(KINDS, ({ name, coalesced }) =>
  test(`${name}: calls with other params at the same time each make their own model call`, async () => {
    // Arrange
    const gate = Promise.withResolvers<void>();
    const { act, calls } = coalesced(gate.promise);
    const first = act('a cat');
    const second = act('a dog');
    await turn();

    // Act
    gate.resolve();
    const [cat, dog] = await Promise.all([first, second]);

    // Assert
    assert.equal(calls.length, 2);
    assert.notDeepEqual(dog.answer, cat.answer);
  }),
);

void test.each(KINDS, ({ name, coalesced }) =>
  test(`${name}: an equal call after the first one settled makes a new model call`, async () => {
    // Arrange
    const { act, calls } = coalesced(Promise.resolve());
    const first = await act('a cat');

    // Act
    const second = await act('a cat');

    // Assert
    assert.equal(calls.length, 2);
    assert.notDeepEqual(second.answer, first.answer);
  }),
);

void test.each(KINDS, ({ name, coalesced }) =>
  test(`${name}: a joiner rejects with the first caller's own error`, async () => {
    // Arrange
    const gate = Promise.withResolvers<void>();
    const { act } = coalesced(gate.promise);
    const failure = new Error('the model is down');
    const first = act('a cat');
    const second = act('a cat');
    await turn();

    // Act
    gate.reject(failure);
    const settled = await Promise.allSettled([first, second]);

    // Assert
    assert.deepEqual(
      settled.map(
        (outcome) =>
          outcome.status === 'rejected' && outcome.reason === failure,
      ),
      [true, true],
    );
  }),
);

void test.each(KINDS, ({ name, coalesced, firstAnswer }) =>
  test(`${name}: the first caller that aborts rejects with its reason at once, and the joiner still gets the answer`, async () => {
    // Arrange
    const gate = Promise.withResolvers<void>();
    const { act, calls } = coalesced(gate.promise);
    const controller = new AbortController();
    const first = act('a cat', { abortSignal: controller.signal });
    const second = act('a cat');
    await turn();
    const reason = new Error('the first caller left');

    // Act
    controller.abort(reason);
    const left = await Promise.allSettled([first]);
    gate.resolve();
    const joiner = await second;

    // Assert
    assert.deepEqual(left, [{ status: 'rejected', reason }]);
    assert.equal(calls.length, 1);
    assert.deepEqual(joiner.answer, firstAnswer);
  }),
);

void test.each(KINDS, ({ name, coalesced, leaderUsage, joinerUsage }) =>
  test(`${name}: only the first caller reads the usage of the shared call`, async () => {
    // Arrange
    const gate = Promise.withResolvers<void>();
    const { act } = coalesced(gate.promise);
    const first = act('a cat');
    const second = act('a cat');
    await turn();

    // Act
    gate.resolve();
    const [leader, joiner] = await Promise.all([first, second]);

    // Assert
    assert.deepEqual([leader.usage, joiner.usage], [leaderUsage, joinerUsage]);
  }),
);

test('language: calls of two models through one middleware never share a model call', async () => {
  // Arrange
  const middleware = coalescingMiddleware();
  const gate = Promise.withResolvers<void>();
  const calls: string[] = [];
  const model = (modelId: string) =>
    wrapLanguageModel({
      model: new MockLanguageModelV4({
        modelId,
        doGenerate: async () => {
          calls.push(modelId);
          await gate.promise;
          return {
            content: [{ type: 'text', text: modelId }],
            finishReason: { unified: 'stop', raw: undefined },
            usage,
            warnings: [],
          };
        },
      }),
      middleware,
    });
  const [one, two] = [model('mock-model-id'), model('mock-model-id')];
  const first = generateText({ model: one, prompt: 'a cat' });
  const second = generateText({ model: two, prompt: 'a cat' });
  await turn();

  // Act
  gate.resolve();
  await Promise.all([first, second]);

  // Assert
  assert.deepEqual(calls, ['mock-model-id', 'mock-model-id']);
});

/** A language model whose stream gives `text` once `gate` settles, and that counts its calls. */
function streamer(gate: Promise<void>) {
  let calls = 0;
  const model = wrapLanguageModel({
    model: new MockLanguageModelV4({
      doStream: async ({ abortSignal }) => {
        calls += 1;
        await untilAborted(gate, abortSignal);
        // A provider's stream errors with the reason when its call aborts.
        return {
          stream: ReadableStream.from(streamParts(`call ${calls}`)).pipeThrough(
            new TransformStream(),
            abortSignal === undefined ? {} : { signal: abortSignal },
          ),
        };
      },
    }),
    middleware: coalescingMiddleware(),
  });
  return { model, calls: () => calls };
}

test('language: two equal streams at the same time make one model call, and each caller reads the whole text', async () => {
  // Arrange
  const gate = Promise.withResolvers<void>();
  const { model, calls } = streamer(gate.promise);
  const first = readStream(streamText({ model, prompt: 'a cat' }).stream);
  const second = readStream(streamText({ model, prompt: 'a cat' }).stream);
  await turn();

  // Act
  gate.resolve();
  const texts = await Promise.all([first, second]);

  // Assert
  assert.equal(calls(), 1);
  assert.deepEqual(texts, ['call 1', 'call 1']);
});

test('language: a joiner that starts to read after the first caller read the whole stream reads it from its first part', async () => {
  // Arrange
  const gate = Promise.withResolvers<void>();
  const { model, calls } = streamer(gate.promise);
  const params = {
    prompt: [
      {
        role: 'user' as const,
        content: [{ type: 'text' as const, text: 'a cat' }],
      },
    ],
  };
  const first = model.doStream(params);
  const second = model.doStream(params);
  await turn();
  gate.resolve();
  const [leader, joiner] = await Promise.all([first, second]);

  // Act
  const leaderParts = await Array.fromAsync(leader.stream);
  const joinerParts = await Array.fromAsync(joiner.stream);

  // Assert
  assert.equal(calls(), 1);
  assert.deepEqual(leaderParts, streamParts('call 1'));
  assert.deepEqual(
    joinerParts,
    streamParts('call 1').map((part) =>
      part.type === 'finish'
        ? {
            ...part,
            usage: {
              inputTokens: {
                total: 0,
                noCache: 0,
                cacheRead: 0,
                cacheWrite: 0,
              },
              outputTokens: { total: 0, text: 0, reasoning: 0 },
            },
          }
        : part,
    ),
  );
});

test('language: only the first caller of a shared stream reads its usage in the finish part', async () => {
  // Arrange
  const gate = Promise.withResolvers<void>();
  const { model } = streamer(gate.promise);
  const first = streamText({ model, prompt: 'a cat' });
  const second = streamText({ model, prompt: 'a cat' });
  await turn();

  // Act
  gate.resolve();
  const [leader, joiner] = await Promise.all([first.usage, second.usage]);

  // Assert
  assert.deepEqual([leader.totalTokens, joiner.totalTokens], [2, 0]);
});

test('language: a stream caller that aborts mid-stream ends only its own stream, with its reason', async () => {
  // Arrange
  const gate = Promise.withResolvers<void>();
  const { model } = streamer(gate.promise);
  const params = {
    prompt: [
      {
        role: 'user' as const,
        content: [{ type: 'text' as const, text: 'a cat' }],
      },
    ],
  };
  const controller = new AbortController();
  const first = model.doStream({ ...params, abortSignal: controller.signal });
  const second = model.doStream(params);
  await turn();
  gate.resolve();
  const [leader, joiner] = await Promise.all([first, second]);
  const reader = leader.stream.getReader();
  await reader.read();
  const reason = new Error('the first caller left');

  // Act
  controller.abort(reason);
  const leaderRead = await Promise.allSettled([reader.read()]);
  const joinerParts = await Array.fromAsync(joiner.stream);

  // Assert
  assert.deepEqual(leaderRead, [{ status: 'rejected', reason }]);
  assert.equal(joinerParts.length, streamParts('call 1').length);
});

test('language: the model stream is cancelled once every caller of a shared stream has cancelled its own', async () => {
  // Arrange
  const gate = Promise.withResolvers<void>();
  let cancelled = false;
  const model = wrapLanguageModel({
    model: new MockLanguageModelV4({
      doStream: async () => {
        await gate.promise;
        return {
          stream: new ReadableStream<LanguageModelV4StreamPart>({
            start(controller) {
              controller.enqueue({ type: 'stream-start', warnings: [] });
            },
            cancel() {
              cancelled = true;
            },
          }),
        };
      },
    }),
    middleware: coalescingMiddleware(),
  });
  const params = {
    prompt: [
      {
        role: 'user' as const,
        content: [{ type: 'text' as const, text: 'a dog' }],
      },
    ],
  };
  const first = model.doStream(params);
  const second = model.doStream(params);
  await turn();
  gate.resolve();
  const [leader, joiner] = await Promise.all([first, second]);
  await turn();

  // Act
  await leader.stream.cancel();
  const afterOne = cancelled;
  await joiner.stream.cancel();
  await turn();

  // Assert
  assert.deepEqual([afterOne, cancelled], [false, true]);
});

test('language: with the cache before the coalescing, two equal misses at the same time make one model call, and a later call is a hit', async () => {
  // Arrange
  const gate = Promise.withResolvers<void>();
  let calls = 0;
  const model = wrapLanguageModel({
    model: new MockLanguageModelV4({
      doGenerate: async () => {
        calls += 1;
        await gate.promise;
        return {
          content: [{ type: 'text', text: `call ${calls}` }],
          finishReason: { unified: 'stop', raw: undefined },
          usage,
          warnings: [],
        };
      },
    }),
    middleware: [
      cacheMiddleware({
        store: new ModelCacheStore(new SqliteDatabase(open(':memory:')), {
          table: 'model_cache',
        }),
      }),
      coalescingMiddleware(),
    ],
  });
  const first = generateText({ model, prompt: 'a cat' });
  const second = generateText({ model, prompt: 'a cat' });
  await turn();
  gate.resolve();
  const misses = await Promise.all([first, second]);

  // Act
  const hit = await generateText({ model, prompt: 'a cat' });

  // Assert
  assert.equal(calls, 1);
  assert.deepEqual(
    [...misses, hit].map(({ text }) => text),
    ['call 1', 'call 1', 'call 1'],
  );
});

test('transcription: audio as base64 text and as its bytes is one input, so the calls share a model call', async () => {
  // Arrange
  const gate = Promise.withResolvers<void>();
  let calls = 0;
  const model = wrapTranscriptionModel({
    model: {
      specificationVersion: 'v4',
      provider: 'test',
      modelId: 'transcription',
      doGenerate: async () => {
        calls += 1;
        await gate.promise;
        return {
          text: 'a cat',
          segments: [],
          language: 'en',
          durationInSeconds: 1,
          warnings: [],
          response: { timestamp: new Date(0), modelId: 'transcription' },
        };
      },
    },
    middleware: transcriptionCoalescingMiddleware(),
  });
  const audio = new Uint8Array([82, 73, 70, 70]);
  const first = model.doGenerate({ audio, mediaType: 'audio/wav' });
  const second = model.doGenerate({
    audio: audio.toBase64(),
    mediaType: 'audio/wav',
  });
  await turn();

  // Act
  gate.resolve();
  await Promise.all([first, second]);

  // Assert
  assert.equal(calls, 1);
});

const IMAGE = new Uint8Array([137, 80, 78, 71]);
const OTHER_IMAGE = new Uint8Array([137, 80, 78, 72]);

void test.each(
  [
    {
      name: 'an input image as base64 text and as its bytes is one input, so the calls share a model call',
      first: { files: [IMAGE], mask: undefined },
      second: { files: [IMAGE.toBase64()], mask: undefined },
      calls: 1,
    },
    {
      name: 'a mask as base64 text and as its bytes is one input, so the calls share a model call',
      first: { files: undefined, mask: IMAGE },
      second: { files: undefined, mask: IMAGE.toBase64() },
      calls: 1,
    },
    {
      name: 'input images that differ in one byte make their own model calls',
      first: { files: [IMAGE], mask: undefined },
      second: { files: [OTHER_IMAGE.toBase64()], mask: undefined },
      calls: 2,
    },
    {
      name: 'masks that differ in one byte make their own model calls',
      first: { files: undefined, mask: IMAGE },
      second: { files: undefined, mask: OTHER_IMAGE.toBase64() },
      calls: 2,
    },
  ],
  ({ name, first, second, calls: expected }) =>
    test(`image: ${name}`, async () => {
      // Arrange
      const gate = Promise.withResolvers<void>();
      let calls = 0;
      const model = wrapImageModel({
        model: {
          specificationVersion: 'v4',
          provider: 'test',
          modelId: 'image',
          maxImagesPerCall: 1,
          doGenerate: async () => {
            calls += 1;
            await gate.promise;
            return {
              images: [new Uint8Array([1])],
              warnings: [],
              response: {
                timestamp: new Date(0),
                modelId: 'image',
                headers: {},
              },
            };
          },
        },
        middleware: imageCoalescingMiddleware(),
      });
      const call = ({
        files,
        mask,
      }: {
        readonly files: readonly (Uint8Array | string)[] | undefined;
        readonly mask: Uint8Array | string | undefined;
      }) =>
        model.doGenerate({
          prompt: 'a cat',
          n: 1,
          size: undefined,
          aspectRatio: undefined,
          seed: undefined,
          files: files?.map((data) => ({
            type: 'file' as const,
            mediaType: 'image/png',
            data,
          })),
          mask:
            mask === undefined
              ? undefined
              : { type: 'file', mediaType: 'image/png', data: mask },
          providerOptions: {},
        });
      const results = Promise.all([call(first), call(second)]);
      await turn();

      // Act
      gate.resolve();
      await results;

      // Assert
      assert.equal(calls, expected);
    }),
);

test('language: a failed cancel of the model stream after every caller left is a CoalescingWarning, not an unhandled rejection', async () => {
  // Arrange
  const failure = new Error('the connection is gone');
  const model = wrapLanguageModel({
    model: new MockLanguageModelV4({
      provider: 'test',
      modelId: 'talker',
      doStream: async () => ({
        stream: new ReadableStream<LanguageModelV4StreamPart>({
          start(controller) {
            controller.enqueue({ type: 'stream-start', warnings: [] });
          },
          cancel() {
            throw failure;
          },
        }),
      }),
    }),
    middleware: coalescingMiddleware(),
  });
  const warnings: Error[] = [];
  const rejections: unknown[] = [];
  const onWarning = (warning: Error) => warnings.push(warning);
  const onRejection = (reason: unknown) => rejections.push(reason);
  process.on('warning', onWarning);
  process.on('unhandledRejection', onRejection);
  try {
    const { stream } = await model.doStream({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'a dog' }] }],
    });

    // Act
    await stream.cancel();
    await turn();
    await turn();

    // Assert
    assert.deepEqual(
      {
        warnings: warnings.map((warning) => ({
          name: warning.name,
          code: Reflect.get(warning, 'code'),
          detail: Reflect.get(warning, 'detail'),
          cause: warning.cause,
        })),
        rejections,
      },
      {
        warnings: [
          {
            name: 'CoalescingWarning',
            code: 'ZUKHRUF_MODEL_MIDDLEWARE_STREAM_CANCEL_FAILED',
            detail: 'model: test/talker',
            cause: failure,
          },
        ],
        rejections: [],
      },
    );
  } finally {
    process.off('warning', onWarning);
    process.off('unhandledRejection', onRejection);
  }
});
