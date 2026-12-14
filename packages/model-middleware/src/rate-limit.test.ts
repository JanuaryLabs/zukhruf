import assert from 'node:assert/strict';
import { setImmediate as afterPendingReactions } from 'node:timers/promises';

import {
  APICallError,
  type ImageModelV4,
  type LanguageModelV4,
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

import {
  type RateLimiter,
  SemaphoreSlim,
  TokenBucketRateLimiter,
} from '@zukhruf/async';
import { test } from '@zukhruf/parameterized-test';
import { TestClock } from '@zukhruf/testing/clock';

import {
  decisionRateLimitMiddleware,
  embeddingRateLimitMiddleware,
  imageRateLimitMiddleware,
  rateLimitMiddleware,
  rerankingRateLimitMiddleware,
  speechRateLimitMiddleware,
  transcriptionRateLimitMiddleware,
  wrapDecisionModel,
  wrapRerankingModel,
  wrapSpeechModel,
  wrapTranscriptionModel,
} from './index.ts';

// The answer of one attempt of the model, as a number that each kind carries
// in its own result.
type Respond = (abortSignal: AbortSignal | undefined) => Promise<number>;

type Call = {
  readonly limiter: RateLimiter;
  readonly respond: Respond;
  readonly maxRetries: number;
  readonly abortSignal?: AbortSignal;
};

type Kind = {
  readonly name: string;
  readonly call: (call: Call) => Promise<number>;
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
const finish: LanguageModelV4StreamPart = {
  type: 'finish',
  usage,
  finishReason: { unified: 'stop', raw: undefined },
};

function streamParts(text: string): LanguageModelV4StreamPart[] {
  return [
    { type: 'stream-start', warnings: [] },
    { type: 'text-start', id: 't' },
    { type: 'text-delta', id: 't', delta: text },
    { type: 'text-end', id: 't' },
    finish,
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

// streamText gives a caller's abort as an abort part of its stream, not as a
// rejection, so the test of the caller's abort reads it on its own.
const STREAM_TEXT: Kind = {
  name: 'rateLimitMiddleware with streamText',
  call: async ({ limiter, respond, ...options }) => {
    const model = wrapLanguageModel({
      model: new MockLanguageModelV4({
        doStream: async ({ abortSignal }) => ({
          stream: ReadableStream.from(
            streamParts(String(await respond(abortSignal))),
          ),
        }),
      }),
      middleware: rateLimitMiddleware({ limiter }),
    });
    // readStream reads the error part, so streamText need not log it.
    const { stream } = streamText({
      model,
      prompt: 'Hi.',
      onError: () => {},
      ...options,
    });
    return Number(await readStream(stream));
  },
};

// Each kind: its export, and one call of the AI SDK's own call function on a
// model that the middleware wraps.
const KINDS: readonly Kind[] = [
  {
    name: 'rateLimitMiddleware with generateText',
    call: async ({ limiter, respond, ...options }) => {
      const model = wrapLanguageModel({
        model: new MockLanguageModelV4({
          doGenerate: async ({ abortSignal }) => ({
            content: [
              { type: 'text', text: String(await respond(abortSignal)) },
            ],
            finishReason: { unified: 'stop', raw: undefined },
            usage,
            warnings: [],
          }),
        }),
        middleware: rateLimitMiddleware({ limiter }),
      });
      const { text } = await generateText({ model, prompt: 'Hi.', ...options });
      return Number(text);
    },
  },
  STREAM_TEXT,
  {
    name: 'embeddingRateLimitMiddleware with embed',
    call: async ({ limiter, respond, ...options }) => {
      const model = wrapEmbeddingModel({
        model: new MockEmbeddingModelV4({
          doEmbed: async ({ abortSignal }) => ({
            embeddings: [[await respond(abortSignal)]],
            warnings: [],
          }),
        }),
        middleware: embeddingRateLimitMiddleware({ limiter }),
      });
      const { embedding } = await embed({ model, value: 'text', ...options });
      return embedding[0] ?? Number.NaN;
    },
  },
  {
    name: 'rerankingRateLimitMiddleware with rerank',
    call: async ({ limiter, respond, ...options }) => {
      const model = wrapRerankingModel({
        model: new MockRerankingModelV4({
          doRerank: async ({ abortSignal }) => ({
            ranking: [{ index: 0, relevanceScore: await respond(abortSignal) }],
          }),
        }),
        middleware: rerankingRateLimitMiddleware({ limiter }),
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
    name: 'decisionRateLimitMiddleware with experimental_decide',
    call: async ({ limiter, respond, ...options }) => {
      const model = wrapDecisionModel({
        model: new Experimental_DecisionMockModelV4({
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
        middleware: decisionRateLimitMiddleware({ limiter }),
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
    name: 'imageRateLimitMiddleware with generateImage',
    call: async ({ limiter, respond, ...options }) => {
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
        middleware: imageRateLimitMiddleware({ limiter }),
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
    name: 'speechRateLimitMiddleware with generateSpeech',
    call: async ({ limiter, respond, ...options }) => {
      const model = wrapSpeechModel({
        model: new MockSpeechModelV4({
          doGenerate: async ({ abortSignal }) => ({
            audio: new Uint8Array([await respond(abortSignal)]),
            warnings: [],
            response,
          }),
        }),
        middleware: speechRateLimitMiddleware({ limiter }),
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
    name: 'transcriptionRateLimitMiddleware with transcribe',
    call: async ({ limiter, respond, ...options }) => {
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
        middleware: transcriptionRateLimitMiddleware({ limiter }),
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

// A model whose attempts wait for the test: each attempt that reaches it
// keeps its signal and the answer that the test gives it.
function gated(): {
  readonly respond: Respond;
  readonly attempts: {
    readonly signal: AbortSignal | undefined;
    readonly answer: PromiseWithResolvers<number>;
  }[];
  readonly reached: (count: number) => Promise<void>;
} {
  const attempts: {
    signal: AbortSignal | undefined;
    answer: PromiseWithResolvers<number>;
  }[] = [];
  const waits: { count: number; resolve: () => void }[] = [];
  return {
    attempts,
    respond: (signal) => {
      const answer = Promise.withResolvers<number>();
      attempts.push({ signal, answer });
      for (const wait of waits)
        if (attempts.length >= wait.count) wait.resolve();
      return answer.promise;
    },
    reached: (count) => {
      if (attempts.length >= count) return Promise.resolve();
      const { promise, resolve } = Promise.withResolvers<void>();
      waits.push({ count, resolve });
      return promise;
    },
  };
}

// A limiter that keeps each acquire, then asks the real limiter, so a test
// knows when a call has reached the line.
function observed(limiter: RateLimiter): {
  readonly limiter: RateLimiter;
  readonly acquired: (count: number) => Promise<void>;
} {
  let acquires = 0;
  const waits: { count: number; resolve: () => void }[] = [];
  return {
    limiter: {
      acquire: (options) => {
        acquires++;
        for (const wait of waits) if (acquires >= wait.count) wait.resolve();
        return limiter.acquire(options);
      },
    },
    acquired: (count) => {
      if (acquires >= count) return Promise.resolve();
      const { promise, resolve } = Promise.withResolvers<void>();
      waits.push({ count, resolve });
      return promise;
    },
  };
}

void test.each(KINDS, ({ name, call }) =>
  test(`${name}: with a SemaphoreSlim of 2, at most 2 calls reach the model at once, and a call that settles with its answer gives its permit to the next one`, async () => {
    // Arrange
    const limiter = new SemaphoreSlim(2);
    const model = gated();
    const answers = [1, 2, 3].map(() =>
      call({ limiter, respond: model.respond, maxRetries: 0 }),
    );
    await model.reached(2);
    await afterPendingReactions();
    const atOnce = model.attempts.length;

    // Act
    model.attempts[0]?.answer.resolve(1);
    await model.reached(3);
    model.attempts[1]?.answer.resolve(2);
    model.attempts[2]?.answer.resolve(3);

    // Assert
    assert.equal(atOnce, 2, 'The third call must wait for a permit');
    assert.deepEqual(await Promise.all(answers), [1, 2, 3]);
  }),
);

void test.each(KINDS, ({ name, call }) =>
  test(`${name}: a call whose model fails gives its permit back, so the next call reaches the model`, async () => {
    // Arrange
    const limiter = new SemaphoreSlim(1);
    const model = gated();
    const failure = new Error('The server is down.');
    const failed = call({ limiter, respond: model.respond, maxRetries: 0 });
    failed.catch(() => {});
    const next = call({ limiter, respond: model.respond, maxRetries: 0 });
    await model.reached(1);
    await afterPendingReactions();
    const beforeTheFailure = model.attempts.length;

    // Act
    model.attempts[0]?.answer.reject(failure);
    await model.reached(2);
    model.attempts[1]?.answer.resolve(5);

    // Assert
    assert.equal(beforeTheFailure, 1, 'The second call must wait');
    await assert.rejects(failed, (error) => error === failure);
    assert.equal(await next, 5);
  }),
);

void test.each(
  KINDS.filter((kind) => kind !== STREAM_TEXT),
  ({ name, call }) =>
    test(`${name}: a caller who aborts while it waits for a permit leaves the line and rejects with its reason, the model never gets its call, and the permit goes to the next caller`, async () => {
      // Arrange
      const limiter = new SemaphoreSlim(1);
      const model = gated();
      const caller = new AbortController();
      const reason = new DOMException('The caller stopped', 'AbortError');
      const first = call({ limiter, respond: model.respond, maxRetries: 0 });
      const leaving = call({
        limiter,
        respond: model.respond,
        maxRetries: 0,
        abortSignal: caller.signal,
      });
      leaving.catch(() => {});
      const last = call({ limiter, respond: model.respond, maxRetries: 0 });
      await model.reached(1);

      // Act
      caller.abort(reason);
      await assert.rejects(leaving, (error) => error === reason);
      model.attempts[0]?.answer.resolve(1);
      await model.reached(2);
      model.attempts[1]?.answer.resolve(3);

      // Assert
      assert.deepEqual(await Promise.all([first, last]), [1, 3]);
      assert.equal(model.attempts.length, 2);
      assert.equal(model.attempts[1]?.signal?.aborted ?? false, false);
    }),
);

test('rateLimitMiddleware with streamText: a caller who aborts while it waits for a permit ends its stream with an abort part, and the model never gets its call', async () => {
  // Arrange
  const limiter = new SemaphoreSlim(1);
  const model = gated();
  const caller = new AbortController();
  const first = STREAM_TEXT.call({
    limiter,
    respond: model.respond,
    maxRetries: 0,
  });
  const wrapped = wrapLanguageModel({
    model: new MockLanguageModelV4({
      doStream: async ({ abortSignal }) => ({
        stream: ReadableStream.from(
          streamParts(String(await model.respond(abortSignal))),
        ),
      }),
    }),
    middleware: rateLimitMiddleware({ limiter }),
  });
  const { stream } = streamText({
    model: wrapped,
    prompt: 'Hi.',
    maxRetries: 0,
    abortSignal: caller.signal,
  });
  const types = Array.fromAsync(stream, ({ type }) => type);
  await model.reached(1);

  // Act
  caller.abort(new DOMException('The caller stopped', 'AbortError'));
  const read = await types;
  model.attempts[0]?.answer.resolve(1);

  // Assert
  assert.ok(read.includes('abort'), read.join());
  assert.equal(await first, 1);
  assert.equal(model.attempts.length, 1);
});

void test.each(KINDS, ({ name, call }) =>
  test(`${name}: with maxRetries 1, the retry of a retryable failure takes a permit of its own, so with a token bucket of one token it waits for the next period`, async (t) => {
    // Arrange
    await using clock = new TestClock(t, 0);
    const bucket = observed(
      new TokenBucketRateLimiter({
        tokenLimit: 1,
        tokensPerPeriod: 1,
        replenishmentPeriod: 1_000,
        clock,
      }),
    );
    const model = gated();
    const answer = call({
      limiter: bucket.limiter,
      respond: model.respond,
      maxRetries: 1,
    });
    await model.reached(1);

    // Act: a 429 that asks for no back-off, so the retry comes at once.
    model.attempts[0]?.answer.reject(
      new APICallError({
        message: 'Too many requests',
        url: '',
        requestBodyValues: {},
        statusCode: 429,
        responseHeaders: { 'retry-after-ms': '0' },
        isRetryable: true,
      }),
    );
    await bucket.acquired(2);
    await afterPendingReactions();
    const beforeTheToken = model.attempts.length;
    await clock.tick(1_000);
    await model.reached(2);
    model.attempts[1]?.answer.resolve(4);

    // Assert
    assert.equal(beforeTheToken, 1, 'The retry must wait for a token');
    assert.equal(await answer, 4);
  }),
);

test('embeddingRateLimitMiddleware with a TokenBucketRateLimiter of 2 tokens and 1 token each second lets 2 calls through at once, then 1 each second', async (t) => {
  // Arrange
  await using clock = new TestClock(t, 0);
  const limiter = new TokenBucketRateLimiter({
    tokenLimit: 2,
    tokensPerPeriod: 1,
    replenishmentPeriod: 1_000,
    clock,
  });
  const times: number[] = [];
  const model = wrapEmbeddingModel({
    model: new MockEmbeddingModelV4({
      doEmbed: async () => {
        times.push(clock.performance.now());
        return { embeddings: [[1]], warnings: [] };
      },
    }),
    middleware: embeddingRateLimitMiddleware({ limiter }),
  });
  const calls = [1, 2, 3, 4].map(() =>
    embed({ model, value: 'text', maxRetries: 0 }),
  );

  // Act
  await afterPendingReactions();
  await clock.tick(1_000);
  await clock.tick(1_000);
  await Promise.all(calls);

  // Assert
  assert.deepEqual(times, [0, 0, 1_000, 2_000]);
});

test('one limiter spans two models: a call of an embedding model holds the permit of a SemaphoreSlim of 1, and a call of a language model that shares it waits for it', async () => {
  // Arrange
  const limiter = new SemaphoreSlim(1);
  const embedder = gated();
  const writer = gated();
  const embedding = KINDS[2]?.call({
    limiter,
    respond: embedder.respond,
    maxRetries: 0,
  });
  const text = KINDS[0]?.call({
    limiter,
    respond: writer.respond,
    maxRetries: 0,
  });
  await embedder.reached(1);
  await afterPendingReactions();
  const whileTheEmbeddingRuns = writer.attempts.length;

  // Act
  embedder.attempts[0]?.answer.resolve(1);
  await writer.reached(1);
  writer.attempts[0]?.answer.resolve(2);

  // Assert
  assert.equal(whileTheEmbeddingRuns, 0, 'The language call must wait');
  assert.deepEqual(await Promise.all([embedding, text]), [1, 2]);
});

// A language model whose stream gives its first part and then waits for the
// test to end it: `rest` gives the other parts, `fail` errors the stream.
function openStream(): {
  readonly model: LanguageModelV4;
  readonly rest: () => void;
  readonly fail: (error: Error) => void;
  readonly calls: () => number;
} {
  const end = Promise.withResolvers<Error | undefined>();
  let calls = 0;
  return {
    model: new MockLanguageModelV4({
      doStream: async () => {
        calls++;
        const [start, ...after] = streamParts('text');
        return {
          stream: new ReadableStream<LanguageModelV4StreamPart>({
            async start(controller) {
              if (start !== undefined) controller.enqueue(start);
              const error = await end.promise;
              if (error !== undefined) return controller.error(error);
              for (const part of after) controller.enqueue(part);
              controller.close();
            },
          }),
        };
      },
    }),
    rest: () => end.resolve(undefined),
    fail: (error) => end.resolve(error),
    calls: () => calls,
  };
}

const STREAM_ENDS = [
  {
    end: 'finishes',
    act: async (
      source: ReturnType<typeof openStream>,
      reader: ReadableStreamDefaultReader<LanguageModelV4StreamPart>,
    ) => {
      source.rest();
      while (!(await reader.read()).done);
    },
  },
  {
    end: 'errors',
    act: async (
      source: ReturnType<typeof openStream>,
      reader: ReadableStreamDefaultReader<LanguageModelV4StreamPart>,
    ) => {
      const failure = new Error('The connection dropped.');
      source.fail(failure);
      await assert.rejects(reader.read(), (error) => error === failure);
    },
  },
  {
    end: 'is cancelled by its reader',
    act: async (
      _source: ReturnType<typeof openStream>,
      reader: ReadableStreamDefaultReader<LanguageModelV4StreamPart>,
    ) => {
      await reader.cancel(new Error('The reader stopped.'));
    },
  },
];

void test.each(STREAM_ENDS, ({ end, act }) =>
  test(`rateLimitMiddleware: a stream holds its permit until it ${end}, and only then does the next call of a SemaphoreSlim of 1 reach the model`, async () => {
    // Arrange
    const limiter = new SemaphoreSlim(1);
    const source = openStream();
    const model = wrapLanguageModel({
      model: source.model,
      middleware: rateLimitMiddleware({ limiter }),
    });
    const { stream } = await model.doStream({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'Hi.' }] }],
    });
    const reader = stream.getReader();
    assert.equal((await reader.read()).value?.type, 'stream-start');
    const next = model.doStream({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'Hi.' }] }],
    });
    await afterPendingReactions();
    const whileTheStreamIsOpen = source.calls();

    // Act
    await act(source, reader);
    await next;

    // Assert
    assert.equal(whileTheStreamIsOpen, 1, 'The next call must wait');
    assert.equal(source.calls(), 2);
  }),
);
