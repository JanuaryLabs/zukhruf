import assert from 'node:assert/strict';

import {
  APICallError,
  type ImageModelV4,
  type LanguageModelV4StreamPart,
  type TranscriptionModelV4,
} from '@ai-sdk/provider';
import {
  embed,
  experimental_decide,
  generateImage,
  generateSpeech,
  generateText,
  rerank,
  streamText,
  transcribe,
  wrapEmbeddingModel,
  wrapImageModel,
  wrapLanguageModel,
} from 'ai';
import {
  Experimental_DecisionMockModelV4,
  MockEmbeddingModelV4,
  MockLanguageModelV4,
  MockRerankingModelV4,
  MockSpeechModelV4,
} from 'ai/test';

import { test } from '@zukhruf/parameterized-test';
import { TestClock } from '@zukhruf/testing/clock';

import {
  decisionTimeoutMiddleware,
  embeddingTimeoutMiddleware,
  imageTimeoutMiddleware,
  rerankingTimeoutMiddleware,
  speechTimeoutMiddleware,
  timeoutMiddleware,
  transcriptionTimeoutMiddleware,
  wrapDecisionModel,
  wrapRerankingModel,
  wrapSpeechModel,
  wrapTranscriptionModel,
} from './index.ts';

const MS = 1_000;

// The answer of one attempt of the model, as a number that each kind carries
// in its own result. The test gives it, and reads the signal that the model
// got.
type Respond = (abortSignal: AbortSignal | undefined) => Promise<number>;

type Call = {
  readonly respond: Respond;
  readonly clock: TestClock;
  readonly maxRetries: number;
  readonly abortSignal?: AbortSignal;
};

const response = { timestamp: new Date(0), modelId: 'test-model' };
const usage = {
  inputTokens: {
    total: 1,
    noCache: undefined,
    cacheRead: undefined,
    cacheWrite: undefined,
  },
  outputTokens: { total: 1, text: undefined, reasoning: undefined },
};

function streamParts(text: string): LanguageModelV4StreamPart[] {
  return [
    { type: 'stream-start', warnings: [] },
    { type: 'text-start', id: 't' },
    { type: 'text-delta', id: 't', delta: text },
    { type: 'text-end', id: 't' },
    {
      type: 'finish',
      usage,
      finishReason: { unified: 'stop', raw: undefined },
    },
  ];
}

// Reads a streamText call to its end, as a caller of the stream does: an error
// part throws its error.
async function readStream(
  stream: AsyncIterable<{ type: string; text?: string; error?: unknown }>,
): Promise<string> {
  let text = '';
  for await (const part of stream) {
    if (part.type === 'error') throw part.error;
    if (part.type === 'text-delta') text += part.text ?? '';
  }
  return text;
}

type Kind = {
  readonly name: string;
  readonly call: (call: Call) => Promise<number>;
};

// streamText gives a caller's abort as an abort part of its stream, not as a
// rejection, so the test of the caller's abort reads it on its own.
const STREAM_TEXT: Kind = {
  name: 'timeoutMiddleware with streamText',
  call: async ({ respond, clock, ...options }) => {
    const model = wrapLanguageModel({
      model: new MockLanguageModelV4({
        modelId: 'test-model',
        doStream: async ({ abortSignal }) => ({
          stream: ReadableStream.from(
            streamParts(String(await respond(abortSignal))),
          ),
        }),
      }),
      middleware: timeoutMiddleware({ milliseconds: MS, clock }),
    });
    const { stream } = streamText({ model, prompt: 'Hi.', ...options });
    return Number(await readStream(stream));
  },
};

// Each kind: its export, and one call of the AI SDK's own call function on a
// model that the middleware wraps.
const KINDS: readonly Kind[] = [
  {
    name: 'timeoutMiddleware with generateText',
    call: async ({ respond, clock, ...options }) => {
      const model = wrapLanguageModel({
        model: new MockLanguageModelV4({
          modelId: 'test-model',
          doGenerate: async ({ abortSignal }) => ({
            content: [
              { type: 'text', text: String(await respond(abortSignal)) },
            ],
            finishReason: { unified: 'stop', raw: undefined },
            usage,
            warnings: [],
          }),
        }),
        middleware: timeoutMiddleware({ milliseconds: MS, clock }),
      });
      const { text } = await generateText({ model, prompt: 'Hi.', ...options });
      return Number(text);
    },
  },
  STREAM_TEXT,
  {
    name: 'embeddingTimeoutMiddleware with embed',
    call: async ({ respond, clock, ...options }) => {
      const model = wrapEmbeddingModel({
        model: new MockEmbeddingModelV4({
          modelId: 'test-model',
          doEmbed: async ({ abortSignal }) => ({
            embeddings: [[await respond(abortSignal)]],
            warnings: [],
          }),
        }),
        middleware: embeddingTimeoutMiddleware({ milliseconds: MS, clock }),
      });
      const { embedding } = await embed({ model, value: 'text', ...options });
      return embedding[0] ?? Number.NaN;
    },
  },
  {
    name: 'rerankingTimeoutMiddleware with rerank',
    call: async ({ respond, clock, ...options }) => {
      const model = wrapRerankingModel({
        model: new MockRerankingModelV4({
          modelId: 'test-model',
          doRerank: async ({ abortSignal }) => ({
            ranking: [{ index: 0, relevanceScore: await respond(abortSignal) }],
          }),
        }),
        middleware: rerankingTimeoutMiddleware({ milliseconds: MS, clock }),
      });
      const { ranking } = await rerank({
        model,
        query: 'query',
        documents: ['document'],
        ...options,
      });
      return ranking[0]?.score ?? Number.NaN;
    },
  },
  {
    name: 'decisionTimeoutMiddleware with experimental_decide',
    call: async ({ respond, clock, ...options }) => {
      const model = wrapDecisionModel({
        model: new Experimental_DecisionMockModelV4({
          modelId: 'test-model',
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
        middleware: decisionTimeoutMiddleware({ milliseconds: MS, clock }),
      });
      const { answers } = await experimental_decide({
        model,
        state: 'text',
        questions: { relevant: { type: 'boolean', instructions: 'Is it?' } },
        ...options,
      });
      const { relevant } = answers;
      return relevant.type === 'boolean'
        ? Math.round(relevant.probability * 10)
        : Number.NaN;
    },
  },
  {
    name: 'imageTimeoutMiddleware with generateImage',
    call: async ({ respond, clock, ...options }) => {
      // MockImageModelV4 of ai/test holds undefined members, which
      // exactOptionalPropertyTypes refuses as an ImageModelV4.
      const painter: ImageModelV4 = {
        specificationVersion: 'v4',
        provider: 'test-provider',
        modelId: 'test-model',
        maxImagesPerCall: 1,
        doGenerate: async ({ abortSignal }) => ({
          images: [new Uint8Array([await respond(abortSignal)])],
          warnings: [],
          response: { ...response, headers: undefined },
        }),
      };
      const model = wrapImageModel({
        model: painter,
        middleware: imageTimeoutMiddleware({ milliseconds: MS, clock }),
      });
      const { image } = await generateImage({
        model,
        prompt: 'a cat',
        ...options,
      });
      return image.uint8Array[0] ?? Number.NaN;
    },
  },
  {
    name: 'speechTimeoutMiddleware with generateSpeech',
    call: async ({ respond, clock, ...options }) => {
      const model = wrapSpeechModel({
        model: new MockSpeechModelV4({
          modelId: 'test-model',
          doGenerate: async ({ abortSignal }) => ({
            audio: new Uint8Array([await respond(abortSignal)]),
            warnings: [],
            response,
          }),
        }),
        middleware: speechTimeoutMiddleware({ milliseconds: MS, clock }),
      });
      const { audio } = await generateSpeech({
        model,
        text: 'text',
        ...options,
      });
      return audio.uint8Array[0] ?? Number.NaN;
    },
  },
  {
    name: 'transcriptionTimeoutMiddleware with transcribe',
    call: async ({ respond, clock, ...options }) => {
      // MockTranscriptionModelV4 of ai/test holds undefined members, which
      // exactOptionalPropertyTypes refuses as a TranscriptionModelV4.
      const transcriber: TranscriptionModelV4 = {
        specificationVersion: 'v4',
        provider: 'test-provider',
        modelId: 'test-model',
        doGenerate: async ({ abortSignal }) => ({
          text: String(await respond(abortSignal)),
          segments: [],
          language: undefined,
          durationInSeconds: undefined,
          warnings: [],
          response,
        }),
      };
      const model = wrapTranscriptionModel({
        model: transcriber,
        middleware: transcriptionTimeoutMiddleware({ milliseconds: MS, clock }),
      });
      const { text } = await transcribe({
        model,
        audio: new Uint8Array([1]),
        ...options,
      });
      return Number(text);
    },
  },
];

// A model that never answers: it keeps the signal of each attempt, and
// `started` resolves when the first attempt reaches it.
function hung(): {
  readonly respond: Respond;
  readonly signals: (AbortSignal | undefined)[];
  readonly started: Promise<void>;
} {
  const signals: (AbortSignal | undefined)[] = [];
  const started = Promise.withResolvers<void>();
  return {
    signals,
    started: started.promise,
    respond: (abortSignal) => {
      signals.push(abortSignal);
      started.resolve();
      return new Promise(() => {});
    },
  };
}

void test.each(KINDS, ({ name, call }) =>
  test(`${name}: an attempt within the time gives the model's answer, and leaves no timer on the clock`, async (t) => {
    // Arrange
    await using clock = new TestClock(t, 0);

    // Act
    const answer = await call({ respond: async () => 7, clock, maxRetries: 0 });

    // Assert
    assert.equal(answer, 7);
    assert.equal(clock.countTimers(), 0, 'The attempt must stop its timer');
  }),
);

void test.each(KINDS, ({ name, call }) =>
  test(`${name}: an attempt with no answer within the time aborts the model's signal and rejects with a retryable 408 APICallError`, async (t) => {
    // Arrange
    await using clock = new TestClock(t, 0);
    const model = hung();
    const attempt = call({ respond: model.respond, clock, maxRetries: 0 });
    attempt.catch(() => {});
    await model.started;

    // Act
    await clock.tick(MS - 1);
    const abortedEarly = model.signals[0]?.aborted;
    await clock.tick(1);

    // Assert
    await assert.rejects(attempt, (error) => {
      assert.ok(APICallError.isInstance(error), String(error));
      assert.equal(error.statusCode, 408);
      assert.equal(error.isRetryable, true);
      assert.match(error.message, /test-model/);
      assert.match(error.message, /1000 ms/);
      assert.equal(
        Object.hasOwn(Object(error.requestBodyValues), 'abortSignal'),
        false,
      );
      return true;
    });
    assert.equal(
      abortedEarly,
      false,
      'The signal must not abort before 1000 ms',
    );
    assert.equal(model.signals[0]?.aborted, true);
    assert.equal(model.signals.length, 1);
  }),
);

void test.each(KINDS, ({ name, call }) =>
  test(`${name}: with maxRetries 1, the call function tries again after an attempt with no answer and gives the second answer`, async (t) => {
    // Arrange
    await using clock = new TestClock(t, 0);
    const first = hung();
    let attempts = 0;
    const respond: Respond = (abortSignal) => {
      attempts++;
      return attempts === 1 ? first.respond(abortSignal) : Promise.resolve(2);
    };
    const answer = call({ respond, clock, maxRetries: 1 });
    await first.started;

    // Act: the AI SDK waits its own back-off of 2 s on the real clock before
    // the second attempt.
    await clock.tick(MS);

    // Assert
    assert.equal(await answer, 2);
    assert.equal(attempts, 2);
    assert.equal(clock.countTimers(), 0, 'Each attempt must stop its timer');
  }),
);

void test.each(
  KINDS.filter((kind) => kind !== STREAM_TEXT),
  ({ name, call }) =>
    test(`${name}: an abort of the caller's signal rejects with the caller's reason, and the call function does not try again`, async (t) => {
      // Arrange
      await using clock = new TestClock(t, 0);
      const model = hung();
      const caller = new AbortController();
      const reason = new DOMException('The caller stopped', 'AbortError');
      const attempt = call({
        respond: model.respond,
        clock,
        maxRetries: 1,
        abortSignal: caller.signal,
      });
      attempt.catch(() => {});
      await model.started;

      // Act
      caller.abort(reason);

      // Assert
      await assert.rejects(attempt, (error) => error === reason);
      assert.equal(model.signals.length, 1);
      assert.equal(model.signals[0]?.aborted, true);
      assert.equal(clock.countTimers(), 0, 'The attempt must stop its timer');
    }),
);

test('embeddingTimeoutMiddleware: an attempt with no answer within the time rejects with a 408 also when the caller gives a signal that does not abort', async (t) => {
  // Arrange
  await using clock = new TestClock(t, 0);
  const hungModel = hung();
  const caller = new AbortController();
  const model = wrapEmbeddingModel({
    model: new MockEmbeddingModelV4({
      doEmbed: async ({ abortSignal }) => ({
        embeddings: [[await hungModel.respond(abortSignal)]],
        warnings: [],
      }),
    }),
    middleware: embeddingTimeoutMiddleware({ milliseconds: MS, clock }),
  });
  const attempt = embed({
    model,
    value: 'text',
    maxRetries: 0,
    abortSignal: caller.signal,
  });
  attempt.catch(() => {});
  await hungModel.started;

  // Act
  await clock.tick(MS);

  // Assert
  await assert.rejects(
    attempt,
    (error) => APICallError.isInstance(error) && error.statusCode === 408,
  );
  assert.equal(hungModel.signals[0]?.aborted, true);
  assert.equal(caller.signal.aborted, false);
});

test("timeoutMiddleware with streamText: an abort of the caller's signal ends the stream with an abort part, not a 408, and the call function does not try again", async (t) => {
  // Arrange
  await using clock = new TestClock(t, 0);
  const hungModel = hung();
  const caller = new AbortController();
  const model = wrapLanguageModel({
    model: new MockLanguageModelV4({
      doStream: async ({ abortSignal }) => ({
        stream: ReadableStream.from(
          streamParts(String(await hungModel.respond(abortSignal))),
        ),
      }),
    }),
    middleware: timeoutMiddleware({ milliseconds: MS, clock }),
  });
  const { stream } = streamText({
    model,
    prompt: 'Hi.',
    maxRetries: 1,
    abortSignal: caller.signal,
  });
  const types = Array.fromAsync(stream, ({ type }) => type);
  await hungModel.started;

  // Act
  caller.abort(new DOMException('The caller stopped', 'AbortError'));

  // Assert
  const read = await types;
  assert.ok(read.includes('abort'), read.join());
  assert.ok(!read.includes('error'), read.join());
  assert.equal(hungModel.signals.length, 1);
  assert.equal(hungModel.signals[0]?.aborted, true);
  assert.equal(clock.countTimers(), 0, 'The attempt must stop its timer');
});

test('timeoutMiddleware does not cut a stream that started within the time', async (t) => {
  // Arrange
  await using clock = new TestClock(t, 0);
  const rest = Promise.withResolvers<void>();
  let signal: AbortSignal | undefined;
  const model = wrapLanguageModel({
    model: new MockLanguageModelV4({
      doStream: async ({ abortSignal }) => {
        signal = abortSignal;
        const [start, textStart, ...after] = streamParts('late');
        return {
          stream: ReadableStream.from(
            (async function* () {
              yield* [start, textStart].filter((part) => part !== undefined);
              await rest.promise;
              yield* after;
            })(),
          ),
        };
      },
    }),
    middleware: timeoutMiddleware({ milliseconds: MS, clock }),
  });
  const { stream } = streamText({ model, prompt: 'Hi.', maxRetries: 0 });
  const text = readStream(stream);

  // Act
  await clock.tick(MS * 2);
  rest.resolve();

  // Assert
  assert.equal(await text, 'late');
  assert.equal(signal?.aborted, false);
});
