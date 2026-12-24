import assert from 'node:assert/strict';

import {
  APICallError,
  type ImageModelV4,
  type LanguageModelV4StreamPart,
  type TranscriptionModelV4,
} from '@ai-sdk/provider';
import {
  experimental_decide,
  generateImage,
  generateSpeech,
  generateText,
  streamText,
  transcribe,
  wrapImageModel,
  wrapLanguageModel,
} from 'ai';
import {
  Experimental_DecisionMockModelV4,
  MockLanguageModelV4,
  MockSpeechModelV4,
} from 'ai/test';

import { Latch } from '@zukhruf/async';
import { test } from '@zukhruf/parameterized-test';
import { TestClock } from '@zukhruf/testing/clock';

import {
  decisionFallbackMiddleware,
  fallbackMiddleware,
  imageFallbackMiddleware,
  speechFallbackMiddleware,
  transcriptionFallbackMiddleware,
  wrapDecisionModel,
  wrapSpeechModel,
  wrapTranscriptionModel,
} from './index.ts';
import { readStream, streamParts, usage } from './scripted-text-stream.ts';

const MS = 1_000;

// The answer of one attempt of a model, as a number that each kind carries in
// its own result. The test gives it, and reads the signal that the model got.
type Respond = (abortSignal: AbortSignal | undefined) => Promise<number>;

type Cooldown = {
  readonly failures: number;
  readonly milliseconds: number;
  readonly clock: TestClock;
};

// The answer of a call, and the model id that the AI SDK reports for it.
type Answer = { readonly answer: number; readonly modelId: string };

type Call = (options: {
  readonly abortSignal?: AbortSignal;
}) => Promise<Answer>;

type Kind = {
  readonly name: string;
  // The model `model-0` that the kind's middleware wraps, with the models
  // `model-1`, `model-2` and so on as its fallbacks.
  readonly wrap: (
    responds: readonly [Respond, Respond, ...Respond[]],
    cooldown?: Cooldown,
  ) => Call;
};

const timestamp = new Date(0);

function split<Model>(
  models: readonly Model[],
): readonly [Model, readonly [Model, ...Model[]]] {
  const [first, second, ...rest] = models;
  if (first === undefined || second === undefined)
    throw new Error('split needs two models or more.');
  return [first, [second, ...rest]];
}

function languageModels(
  responds: readonly Respond[],
  stream: boolean,
): readonly MockLanguageModelV4[] {
  return responds.map(
    (respond, index) =>
      new MockLanguageModelV4({
        modelId: `model-${index}`,
        ...(stream
          ? {
              doStream: async ({ abortSignal }) => ({
                stream: ReadableStream.from(
                  streamParts(String(await respond(abortSignal))),
                ),
              }),
            }
          : {
              doGenerate: async ({ abortSignal }) => ({
                content: [
                  { type: 'text', text: String(await respond(abortSignal)) },
                ],
                finishReason: { unified: 'stop', raw: undefined },
                usage,
                warnings: [],
              }),
            }),
      }),
  );
}

// streamText gives a caller's abort as an abort part of its stream, not as a
// rejection, so the test of the caller's abort reads it on its own.
const STREAM_TEXT: Kind = {
  name: 'fallbackMiddleware with streamText',
  wrap: (responds, cooldown) => {
    const [first, models] = split(languageModels(responds, true));
    const model = wrapLanguageModel({
      model: first,
      middleware: fallbackMiddleware({
        models,
        ...(cooldown && { cooldown }),
      }),
    });
    return async (options) => {
      const result = streamText({
        model,
        prompt: 'Hi.',
        maxRetries: 0,
        ...options,
      });
      const answer = Number(await readStream(result.stream));
      return { answer, modelId: (await result.finalStep).response.modelId };
    };
  },
};

// Each kind: its export, and one call of the AI SDK's own call function on a
// model that the middleware wraps.
const KINDS: readonly Kind[] = [
  {
    name: 'fallbackMiddleware with generateText',
    wrap: (responds, cooldown) => {
      const [first, models] = split(languageModels(responds, false));
      const model = wrapLanguageModel({
        model: first,
        middleware: fallbackMiddleware({
          models,
          ...(cooldown && { cooldown }),
        }),
      });
      return async (options) => {
        const { text, finalStep } = await generateText({
          model,
          prompt: 'Hi.',
          maxRetries: 0,
          ...options,
        });
        return { answer: Number(text), modelId: finalStep.response.modelId };
      };
    },
  },
  STREAM_TEXT,
  {
    name: 'decisionFallbackMiddleware with experimental_decide',
    wrap: (responds, cooldown) => {
      const [first, models] = split(
        responds.map(
          (respond, index) =>
            new Experimental_DecisionMockModelV4({
              modelId: `model-${index}`,
              supportedQuestionTypes: ['boolean'],
              doDecide: async ({ abortSignal }) => ({
                answers: {
                  relevant: {
                    type: 'boolean',
                    probability: (await respond(abortSignal)) / 10,
                  },
                },
                warnings: [],
              }),
            }),
        ),
      );
      const model = wrapDecisionModel({
        model: first,
        middleware: decisionFallbackMiddleware({
          models,
          ...(cooldown && { cooldown }),
        }),
      });
      return async (options) => {
        const { answers, response } = await experimental_decide({
          model,
          state: 'text',
          questions: { relevant: { type: 'boolean', instructions: 'Is it?' } },
          maxRetries: 0,
          ...options,
        });
        const { relevant } = answers;
        assert.equal(relevant.type, 'boolean');
        return {
          answer: Math.round(relevant.probability * 10),
          modelId: response.modelId,
        };
      };
    },
  },
  {
    name: 'imageFallbackMiddleware with generateImage',
    wrap: (responds, cooldown) => {
      // MockImageModelV4 of ai/test holds undefined members, which
      // exactOptionalPropertyTypes refuses as an ImageModelV4.
      const [first, models] = split(
        responds.map((respond, index): ImageModelV4 => ({
          specificationVersion: 'v4',
          provider: 'test-provider',
          modelId: `model-${index}`,
          maxImagesPerCall: 1,
          doGenerate: async ({ abortSignal }) => ({
            images: [new Uint8Array([await respond(abortSignal)])],
            warnings: [],
            response: {
              timestamp,
              modelId: `model-${index}`,
              headers: undefined,
            },
          }),
        })),
      );
      const model = wrapImageModel({
        model: first,
        middleware: imageFallbackMiddleware({
          models,
          ...(cooldown && { cooldown }),
        }),
      });
      return async (options) => {
        const { image, calls } = await generateImage({
          model,
          prompt: 'a cat',
          maxRetries: 0,
          ...options,
        });
        return {
          answer: image.uint8Array[0] ?? Number.NaN,
          modelId: calls[0]?.response.modelId ?? '',
        };
      };
    },
  },
  {
    name: 'speechFallbackMiddleware with generateSpeech',
    wrap: (responds, cooldown) => {
      const [first, models] = split(
        responds.map(
          (respond, index) =>
            new MockSpeechModelV4({
              modelId: `model-${index}`,
              doGenerate: async ({ abortSignal }) => ({
                audio: new Uint8Array([await respond(abortSignal)]),
                warnings: [],
                response: { timestamp, modelId: `model-${index}` },
              }),
            }),
        ),
      );
      const model = wrapSpeechModel({
        model: first,
        middleware: speechFallbackMiddleware({
          models,
          ...(cooldown && { cooldown }),
        }),
      });
      return async (options) => {
        const { audio, responses } = await generateSpeech({
          model,
          text: 'text',
          maxRetries: 0,
          ...options,
        });
        return {
          answer: audio.uint8Array[0] ?? Number.NaN,
          modelId: responses[0]?.modelId ?? '',
        };
      };
    },
  },
  {
    name: 'transcriptionFallbackMiddleware with transcribe',
    wrap: (responds, cooldown) => {
      // MockTranscriptionModelV4 of ai/test holds undefined members, which
      // exactOptionalPropertyTypes refuses as a TranscriptionModelV4.
      const [first, models] = split(
        responds.map((respond, index): TranscriptionModelV4 => ({
          specificationVersion: 'v4',
          provider: 'test-provider',
          modelId: `model-${index}`,
          doGenerate: async ({ abortSignal }) => ({
            text: String(await respond(abortSignal)),
            segments: [],
            language: undefined,
            durationInSeconds: undefined,
            warnings: [],
            response: { timestamp, modelId: `model-${index}` },
          }),
        })),
      );
      const model = wrapTranscriptionModel({
        model: first,
        middleware: transcriptionFallbackMiddleware({
          models,
          ...(cooldown && { cooldown }),
        }),
      });
      return async (options) => {
        const { text, responses } = await transcribe({
          model,
          audio: new Uint8Array([1]),
          maxRetries: 0,
          ...options,
        });
        return {
          answer: Number(text),
          modelId: responses[0]?.modelId ?? '',
        };
      };
    },
  },
];

function failure(statusCode: number): APICallError {
  return new APICallError({
    message: `status ${statusCode}`,
    url: 'https://models.test/v1',
    requestBodyValues: {},
    statusCode,
  });
}

// A model that answers `answer`, or fails with `error`, and counts its calls.
function model(
  outcome: { readonly answer: number } | { readonly error: unknown },
): {
  readonly respond: Respond;
  readonly calls: () => number;
} {
  let calls = 0;
  return {
    calls: () => calls,
    respond: async () => {
      calls++;
      if ('error' in outcome) throw outcome.error;
      return outcome.answer;
    },
  };
}

void test.each(KINDS, ({ name, wrap }) =>
  test(`${name}: the wrapped model answers, and no fallback model is called`, async () => {
    // Arrange
    const first = model({ answer: 1 });
    const second = model({ answer: 2 });
    const call = wrap([first.respond, second.respond]);

    // Act
    const answer = await call({});

    // Assert
    assert.deepEqual(answer, { answer: 1, modelId: 'model-0' });
    assert.equal(second.calls(), 0);
  }),
);

void test.each(KINDS, ({ name, wrap }) =>
  test(`${name}: a failure of the wrapped model moves to the next model in order, and the result names the model that answered`, async () => {
    // Arrange
    const first = model({ error: failure(503) });
    const second = model({ error: failure(429) });
    const third = model({ answer: 3 });
    const call = wrap([first.respond, second.respond, third.respond]);

    // Act
    const answer = await call({});

    // Assert
    assert.deepEqual(answer, { answer: 3, modelId: 'model-2' });
    assert.deepEqual([first.calls(), second.calls(), third.calls()], [1, 1, 1]);
  }),
);

void test.each(KINDS, ({ name, wrap }) =>
  test(`${name}: when the last model fails too, the call rejects with the last model's failure`, async () => {
    // Arrange
    const last = failure(500);
    const call = wrap([
      model({ error: failure(503) }).respond,
      model({ error: new TypeError('fetch failed') }).respond,
      model({ error: last }).respond,
    ]);

    // Act
    const answer = call({});

    // Assert
    await assert.rejects(answer, (error) => error === last);
  }),
);

void test.each(
  KINDS.flatMap((kind) =>
    [401, 403, 404, 408, 429, 500].map((statusCode) => ({ kind, statusCode })),
  ),
  ({ kind: { name, wrap }, statusCode }) =>
    test(`${name}: a failure of status ${statusCode} belongs to the model, and moves to the next model`, async () => {
      // Arrange
      const call = wrap([
        model({ error: failure(statusCode) }).respond,
        model({ answer: 2 }).respond,
      ]);

      // Act
      const answer = await call({});

      // Assert
      assert.deepEqual(answer, { answer: 2, modelId: 'model-1' });
    }),
);

void test.each(
  KINDS.flatMap((kind) =>
    [400, 413, 422].map((statusCode) => ({ kind, statusCode })),
  ),
  ({ kind: { name, wrap }, statusCode }) =>
    test(`${name}: a bad request of status ${statusCode}, which the next model would refuse too, rejects with its failure and calls no other model`, async () => {
      // Arrange
      const bad = failure(statusCode);
      const second = model({ answer: 2 });
      const call = wrap([model({ error: bad }).respond, second.respond]);

      // Act
      const answer = call({});

      // Assert
      await assert.rejects(answer, (error) => error === bad);
      assert.equal(second.calls(), 0);
    }),
);

void test.each(
  KINDS.filter((kind) => kind !== STREAM_TEXT),
  ({ name, wrap }) =>
    test(`${name}: an abort of the caller's signal rejects with the caller's reason, and calls no other model`, async () => {
      // Arrange
      const caller = new AbortController();
      const reason = new DOMException('The caller stopped', 'AbortError');
      const started = new Latch();
      const second = model({ answer: 2 });
      const call = wrap([
        (abortSignal) => {
          started.open();
          // The model rejects at the abort, as fetch does, with an error of
          // its own.
          return new Promise((_, reject) => {
            abortSignal?.addEventListener('abort', () => reject(failure(500)));
          });
        },
        second.respond,
      ]);
      const answer = call({ abortSignal: caller.signal });
      answer.catch(() => {});
      await started.wait();

      // Act
      caller.abort(reason);

      // Assert
      await assert.rejects(answer, (error) => error === reason);
      assert.equal(second.calls(), 0);
    }),
);

test("fallbackMiddleware with streamText: an abort of the caller's signal ends the stream with an abort part, and calls no other model", async () => {
  // Arrange
  const caller = new AbortController();
  const started = new Latch();
  const second = model({ answer: 2 });
  const [first, models] = split(
    languageModels(
      [
        (abortSignal) => {
          started.open();
          return new Promise((_, reject) => {
            abortSignal?.addEventListener('abort', () => reject(failure(500)));
          });
        },
        second.respond,
      ],
      true,
    ),
  );
  const { stream } = streamText({
    model: wrapLanguageModel({
      model: first,
      middleware: fallbackMiddleware({ models }),
    }),
    prompt: 'Hi.',
    maxRetries: 0,
    abortSignal: caller.signal,
  });
  const types = Array.fromAsync(stream, ({ type }) => type);
  await started.wait();

  // Act
  caller.abort(new DOMException('The caller stopped', 'AbortError'));

  // Assert
  const read = await types;
  assert.ok(read.includes('abort'), read.join());
  assert.ok(!read.includes('error'), read.join());
  assert.equal(second.calls(), 0);
});

// A language model whose stream gives `before`, then fails with `error`.
function failingStream(
  before: readonly LanguageModelV4StreamPart[],
  error: unknown,
  how: 'errors' | 'gives an error part',
): MockLanguageModelV4 {
  return new MockLanguageModelV4({
    modelId: 'model-0',
    doStream: async () => ({
      stream: ReadableStream.from(
        (async function* () {
          yield* before;
          if (how === 'gives an error part') yield { type: 'error', error };
          else throw error;
        })(),
      ),
    }),
  });
}

void test.each(['errors', 'gives an error part'] as const, (how) =>
  test(`fallbackMiddleware with streamText: a stream that ${how} before its first part after stream-start moves to the next model, whose stream the caller reads`, async () => {
    // Arrange
    const [, models] = split(
      languageModels(
        [model({ answer: 1 }).respond, model({ answer: 2 }).respond],
        true,
      ),
    );
    const result = streamText({
      model: wrapLanguageModel({
        model: failingStream(
          [{ type: 'stream-start', warnings: [] }],
          failure(503),
          how,
        ),
        middleware: fallbackMiddleware({ models }),
      }),
      prompt: 'Hi.',
      maxRetries: 0,
    });

    // Act
    const text = await readStream(result.stream);

    // Assert
    assert.equal(text, '2');
    assert.equal((await result.finalStep).response.modelId, 'model-1');
  }),
);

void test.each(['errors', 'gives an error part'] as const, (how) =>
  test(`fallbackMiddleware with streamText: a stream that ${how} after a part passes its error to the caller, and calls no other model`, async () => {
    // Arrange
    const late = failure(503);
    const second = model({ answer: 2 });
    const [, models] = split(
      languageModels([model({ answer: 1 }).respond, second.respond], true),
    );
    const [start, textStart, delta] = streamParts('1');
    assert.ok(start);
    assert.ok(textStart);
    assert.ok(delta);
    const { stream } = streamText({
      model: wrapLanguageModel({
        model: failingStream([start, textStart, delta], late, how),
        middleware: fallbackMiddleware({ models }),
      }),
      prompt: 'Hi.',
      maxRetries: 0,
    });

    // Act
    // streamText gives an error of the stream as an error part, or as a
    // rejection of the read, as it came from the model.
    const texts: string[] = [];
    const errors: unknown[] = [];
    try {
      for await (const part of stream) {
        if (part.type === 'text-delta') texts.push(part.text);
        if (part.type === 'error') errors.push(part.error);
      }
    } catch (error) {
      errors.push(error);
    }

    // Assert
    assert.deepEqual(texts, ['1']);
    assert.deepEqual(errors, [late]);
    assert.equal(second.calls(), 0);
  }),
);

void test.each(KINDS, ({ name, wrap }) =>
  test(`${name}: after failures in a row, the model is skipped for the cooldown's milliseconds, and tried again after them`, async (t) => {
    // Arrange
    await using clock = new TestClock(t, 0);
    const first = model({ error: failure(503) });
    const call = wrap([first.respond, model({ answer: 2 }).respond], {
      failures: 2,
      milliseconds: MS,
      clock,
    });
    await call({});
    await call({});

    // Act
    const cooling = await call({});
    const callsWhileCooling = first.calls();
    await clock.tick(MS - 1);
    await call({});
    const callsBeforeTheEnd = first.calls();
    await clock.tick(1);
    await call({});

    // Assert
    assert.deepEqual(cooling, { answer: 2, modelId: 'model-1' });
    assert.equal(callsWhileCooling, 2);
    assert.equal(callsBeforeTheEnd, 2);
    assert.equal(first.calls(), 3);
  }),
);

void test.each(KINDS, ({ name, wrap }) =>
  test(`${name}: when every model cools down, no model is called, and the call rejects with a retryable 503 whose retry-after-ms is the time left`, async (t) => {
    // Arrange
    await using clock = new TestClock(t, 0);
    const first = model({ error: failure(503) });
    const second = model({ error: failure(503) });
    const call = wrap([first.respond, second.respond], {
      failures: 1,
      milliseconds: MS,
      clock,
    });
    await assert.rejects(call({}), { message: 'status 503' });
    await clock.tick(MS / 4);

    // Act
    const answer = call({});

    // Assert
    await assert.rejects(answer, (error) => {
      assert.ok(APICallError.isInstance(error), String(error));
      assert.equal(error.statusCode, 503);
      assert.equal(error.isRetryable, true);
      assert.deepEqual(error.responseHeaders, { 'retry-after-ms': '750' });
      assert.match(error.message, /model-0, model-1/);
      return true;
    });
    assert.deepEqual([first.calls(), second.calls()], [1, 1]);
  }),
);

test('fallbackMiddleware: an answer between two failures starts the count of failures in a row again', async (t) => {
  // Arrange
  await using clock = new TestClock(t, 0);
  const outcomes = [failure(503), 1, failure(503), failure(503)];
  let calls = 0;
  const call = KINDS[0]?.wrap(
    [
      async () => {
        const outcome = outcomes[calls++] ?? Number.NaN;
        if (typeof outcome === 'number') return outcome;
        throw outcome;
      },
      model({ answer: 2 }).respond,
    ],
    { failures: 2, milliseconds: MS, clock },
  );
  assert.ok(call);

  // Act
  const answers = [];
  for (let index = 0; index < 4; index++) answers.push(await call({}));

  // Assert
  assert.deepEqual(
    answers.map(({ modelId }) => modelId),
    ['model-1', 'model-0', 'model-1', 'model-1'],
  );
  assert.equal(calls, 4);
});

void test.each(
  [
    { failures: 0, milliseconds: MS },
    { failures: 1.5, milliseconds: MS },
    { failures: 1, milliseconds: 0 },
    { failures: 1, milliseconds: Number.POSITIVE_INFINITY },
  ],
  (cooldown) =>
    test(`fallbackMiddleware refuses a cooldown of ${cooldown.failures} failures and ${cooldown.milliseconds} ms with a RangeError`, () => {
      // Arrange
      const [, models] = split(
        languageModels(
          [model({ answer: 1 }).respond, model({ answer: 2 }).respond],
          false,
        ),
      );

      // Act
      const make = () =>
        fallbackMiddleware({
          models,
          cooldown: { ...cooldown, clock: globalThis },
        });

      // Assert
      assert.throws(make, RangeError);
    }),
);
