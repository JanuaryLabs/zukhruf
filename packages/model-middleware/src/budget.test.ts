import assert from 'node:assert/strict';
import { setImmediate as afterPendingReactions } from 'node:timers/promises';

import {
  APICallError,
  type ImageModelV4,
  type LanguageModelV4StreamPart,
  type LanguageModelV4Usage,
  type TranscriptionModelV4,
} from '@ai-sdk/provider';
import {
  RetryError,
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

import {
  BudgetExceededError,
  UsageBudget,
  budgetMiddleware,
  decisionBudgetMiddleware,
  embeddingBudgetMiddleware,
  imageBudgetMiddleware,
  rerankingBudgetMiddleware,
  speechBudgetMiddleware,
  transcriptionBudgetMiddleware,
  wrapDecisionModel,
  wrapRerankingModel,
  wrapSpeechModel,
  wrapTranscriptionModel,
} from './index.ts';
import { readStream, streamParts, usage } from './scripted-text-stream.ts';

// One attempt of the model: it gives the number of tokens that its result
// reports, which a kind with no token usage leaves out of its result.
type Respond = () => Promise<number>;

type Call = {
  readonly budget: UsageBudget;
  readonly respond: Respond;
  readonly maxRetries: number;
};

type Kind = {
  readonly name: string;
  readonly call: (call: Call) => Promise<unknown>;
};

const response = { timestamp: new Date(0), modelId: 'test-model' };

// The usage of a language model of `tokens` tokens: all but one of them input.
const languageUsage = (tokens: number): LanguageModelV4Usage => ({
  inputTokens: { ...usage.inputTokens, total: tokens - 1 },
  outputTokens: { ...usage.outputTokens, total: 1 },
});

const finishing = (tokens: number): LanguageModelV4StreamPart[] =>
  streamParts('answer').map((part) =>
    part.type === 'finish' ? { ...part, usage: languageUsage(tokens) } : part,
  );

const GENERATE_TEXT: Kind = {
  name: 'budgetMiddleware with generateText',
  call: async ({ budget, respond, ...options }) => {
    const model = wrapLanguageModel({
      model: new MockLanguageModelV4({
        doGenerate: async () => ({
          content: [{ type: 'text', text: 'answer' }],
          finishReason: { unified: 'stop', raw: undefined },
          usage: languageUsage(await respond()),
          warnings: [],
        }),
      }),
      middleware: budgetMiddleware({ budget }),
    });
    return await generateText({ model, prompt: 'Hi.', ...options });
  },
};

// Each kind whose result reports tokens: its export, and one call of the AI
// SDK's own call function on a model that the middleware wraps.
const TOKEN_KINDS: readonly Kind[] = [
  GENERATE_TEXT,
  {
    name: 'budgetMiddleware with streamText',
    call: async ({ budget, respond, ...options }) => {
      const model = wrapLanguageModel({
        model: new MockLanguageModelV4({
          doStream: async () => ({
            stream: ReadableStream.from(finishing(await respond())),
          }),
        }),
        middleware: budgetMiddleware({ budget }),
      });
      // readStream reads the error part, so streamText need not log it.
      const { stream } = streamText({
        model,
        prompt: 'Hi.',
        onError: () => {},
        ...options,
      });
      return await readStream(stream);
    },
  },
  {
    name: 'embeddingBudgetMiddleware with embed',
    call: async ({ budget, respond, ...options }) => {
      const model = wrapEmbeddingModel({
        model: new MockEmbeddingModelV4({
          doEmbed: async () => ({
            embeddings: [[1]],
            usage: { tokens: await respond() },
            warnings: [],
          }),
        }),
        middleware: embeddingBudgetMiddleware({ budget }),
      });
      return await embed({ model, value: 'text', ...options });
    },
  },
  {
    name: 'decisionBudgetMiddleware with experimental_decide',
    call: async ({ budget, respond, ...options }) => {
      const model = wrapDecisionModel({
        model: new Experimental_DecisionMockModelV4({
          supportedQuestionTypes: ['boolean'],
          doDecide: async () => {
            const tokens = await respond();
            return {
              answers: { relevant: { type: 'boolean', probability: 0.5 } },
              usage: { inputTokens: tokens - 1, outputTokens: 1 },
              warnings: [],
            };
          },
        }),
        middleware: decisionBudgetMiddleware({ budget }),
      });
      return await experimental_decide({
        model,
        state: 'text',
        questions: { relevant: { type: 'boolean', instructions: 'Is it?' } },
        ...options,
      });
    },
  },
  {
    name: 'imageBudgetMiddleware with generateImage, whose provider gives no total',
    call: async ({ budget, respond, ...options }) => {
      // MockImageModelV4 of ai/test holds undefined members, which
      // exactOptionalPropertyTypes refuses as an ImageModelV4.
      const painter: ImageModelV4 = {
        specificationVersion: 'v4',
        provider: 'test-provider',
        modelId: 'test-model',
        maxImagesPerCall: 1,
        doGenerate: async () => {
          const tokens = await respond();
          return {
            images: [new Uint8Array([1])],
            warnings: [],
            response: { ...response, headers: undefined },
            usage: {
              inputTokens: tokens - 1,
              outputTokens: 1,
              totalTokens: undefined,
            },
          };
        },
      };
      const model = wrapImageModel({
        model: painter,
        middleware: imageBudgetMiddleware({ budget }),
      });
      return await generateImage({ model, prompt: 'a cat', ...options });
    },
  },
];

// Each kind whose result reports no tokens the AI SDK names.
const CALL_KINDS: readonly Kind[] = [
  {
    name: 'rerankingBudgetMiddleware with rerank',
    call: async ({ budget, respond, ...options }) => {
      const model = wrapRerankingModel({
        model: new MockRerankingModelV4({
          doRerank: async () => {
            await respond();
            return { ranking: [{ index: 0, relevanceScore: 1 }] };
          },
        }),
        middleware: rerankingBudgetMiddleware({ budget }),
      });
      return await rerank({
        model,
        query: 'query',
        documents: ['document'],
        ...options,
      });
    },
  },
  {
    name: 'speechBudgetMiddleware with generateSpeech',
    call: async ({ budget, respond, ...options }) => {
      const model = wrapSpeechModel({
        model: new MockSpeechModelV4({
          doGenerate: async () => ({
            audio: new Uint8Array([1]),
            warnings: [],
            usage: { tokens: await respond() },
            response,
          }),
        }),
        middleware: speechBudgetMiddleware({ budget }),
      });
      return await generateSpeech({ model, text: 'text', ...options });
    },
  },
  {
    name: 'transcriptionBudgetMiddleware with transcribe',
    call: async ({ budget, respond, ...options }) => {
      // MockTranscriptionModelV4 of ai/test holds undefined members, which
      // exactOptionalPropertyTypes refuses as a TranscriptionModelV4.
      const transcriber: TranscriptionModelV4 = {
        specificationVersion: 'v4',
        provider: 'test-provider',
        modelId: 'test-model',
        doGenerate: async () => ({
          text: 'text',
          segments: [],
          language: undefined,
          durationInSeconds: undefined,
          warnings: [],
          usage: { tokens: await respond() },
          response,
        }),
      };
      const model = wrapTranscriptionModel({
        model: transcriber,
        middleware: transcriptionBudgetMiddleware({ budget }),
      });
      return await transcribe({
        model,
        audio: new Uint8Array([1]),
        ...options,
      });
    },
  },
];

const KINDS: readonly Kind[] = [...TOKEN_KINDS, ...CALL_KINDS];

const tooManyRequests = () =>
  new APICallError({
    message: 'Too many requests',
    url: '',
    requestBodyValues: {},
    statusCode: 429,
    responseHeaders: { 'retry-after-ms': '0' },
    isRetryable: true,
  });

void test.each(KINDS, ({ name, call }) =>
  test(`${name}: with maxCalls 2, the third call rejects with BudgetExceededError before it reaches the model`, async () => {
    // Arrange
    const budget = new UsageBudget({ maxCalls: 2 });
    let attempts = 0;
    const respond = async () => {
      attempts++;
      return 1;
    };
    await call({ budget, respond, maxRetries: 0 });
    await call({ budget, respond, maxRetries: 0 });

    // Act
    const third = call({ budget, respond, maxRetries: 0 });

    // Assert
    await assert.rejects(
      third,
      (error) =>
        error instanceof BudgetExceededError && error.budget === budget,
    );
    assert.equal(attempts, 2);
    assert.equal(budget.calls, 2);
    assert.equal(budget.remainingCalls, 0);
  }),
);

void test.each(KINDS, ({ name, call }) =>
  test(`${name}: with maxCalls 2, of 3 calls that run at once, 2 reach the model and the third rejects while they run`, async () => {
    // Arrange
    const budget = new UsageBudget({ maxCalls: 2 });
    // The model answers once the third call settles or reaches it, so the
    // first two run until then.
    const answer = Promise.withResolvers<number>();
    let attempts = 0;
    const respond = () => {
      attempts++;
      if (attempts === 3) answer.resolve(1);
      return answer.promise;
    };
    const running = [1, 2].map(() => call({ budget, respond, maxRetries: 0 }));

    // Act
    const third = call({ budget, respond, maxRetries: 0 });
    void third.catch(() => {}).finally(() => answer.resolve(1));

    // Assert
    await assert.rejects(third, BudgetExceededError);
    await Promise.all(running);
    assert.equal(attempts, 2);
  }),
);

void test.each(TOKEN_KINDS, ({ name, call }) =>
  test(`${name}: with maxTokens 5, a call starts while fewer than 5 tokens are spent, its own tokens may pass the limit, and the next call rejects before it reaches the model`, async () => {
    // Arrange
    const budget = new UsageBudget({ maxTokens: 5 });
    let attempts = 0;
    const respond = async () => {
      attempts++;
      return 3;
    };
    await call({ budget, respond, maxRetries: 0 });
    const afterOne = { tokens: budget.tokens, left: budget.remainingTokens };
    await call({ budget, respond, maxRetries: 0 });

    // Act
    const third = call({ budget, respond, maxRetries: 0 });

    // Assert
    await assert.rejects(third, BudgetExceededError);
    assert.deepEqual(afterOne, { tokens: 3, left: 2 });
    assert.equal(attempts, 2);
    assert.equal(budget.tokens, 6);
    assert.equal(budget.remainingTokens, 0);
  }),
);

void test.each(CALL_KINDS, ({ name, call }) =>
  test(`${name}: the call charges no tokens, and once a language model spent the tokens of a shared budget, the call rejects before it reaches its model`, async () => {
    // Arrange
    const budget = new UsageBudget({ maxTokens: 5 });
    let attempts = 0;
    const respond = async () => {
      attempts++;
      return 5;
    };
    await call({ budget, respond, maxRetries: 0 });
    const tokensOfTheCall = budget.tokens;
    await GENERATE_TEXT.call({ budget, respond: async () => 5, maxRetries: 0 });

    // Act
    const refused = call({ budget, respond, maxRetries: 0 });

    // Assert
    await assert.rejects(refused, BudgetExceededError);
    assert.equal(tokensOfTheCall, 0);
    assert.equal(attempts, 1);
    assert.equal(budget.calls, 2);
  }),
);

test('a budget that an embedding and a language model share counts the calls and the tokens of both', async () => {
  // Arrange
  const budget = new UsageBudget({ maxCalls: 2, maxTokens: 100 });
  const embedder = wrapEmbeddingModel({
    model: new MockEmbeddingModelV4({
      doEmbed: async () => ({
        embeddings: [[1]],
        usage: { tokens: 4 },
        warnings: [],
      }),
    }),
    middleware: embeddingBudgetMiddleware({ budget }),
  });
  await embed({ model: embedder, value: 'text', maxRetries: 0 });
  await GENERATE_TEXT.call({ budget, respond: async () => 7, maxRetries: 0 });

  // Act
  const third = embed({ model: embedder, value: 'text', maxRetries: 0 });

  // Assert
  await assert.rejects(third, BudgetExceededError);
  assert.equal(budget.calls, 2);
  assert.equal(budget.tokens, 11);
});

test('budgetMiddleware with streamText charges the tokens of the stream when its finish part arrives', async () => {
  // Arrange
  const budget = new UsageBudget({ maxTokens: 100 });
  const parts =
    Promise.withResolvers<
      ReadableStreamDefaultController<LanguageModelV4StreamPart>
    >();
  const model = wrapLanguageModel({
    model: new MockLanguageModelV4({
      doStream: async () => ({
        stream: new ReadableStream<LanguageModelV4StreamPart>({
          start: (controller) => parts.resolve(controller),
        }),
      }),
    }),
    middleware: budgetMiddleware({ budget }),
  });
  const { stream } = streamText({ model, prompt: 'Hi.', maxRetries: 0 });
  const read = readStream(stream);
  const controller = await parts.promise;
  const answer = finishing(9);
  for (const part of answer.slice(0, -1)) controller.enqueue(part);
  await afterPendingReactions();
  const tokensBeforeTheFinish = budget.tokens;

  // Act: the finish part, while the stream stays open.
  for (const part of answer.slice(-1)) controller.enqueue(part);
  await afterPendingReactions();
  const tokensAtTheFinish = budget.tokens;
  controller.close();

  // Assert
  assert.equal(await read, 'answer');
  assert.equal(tokensBeforeTheFinish, 0);
  assert.equal(tokensAtTheFinish, 9);
});

void test.each(KINDS, ({ name, call }) =>
  test(`${name}: with maxRetries 2, a spent budget rejects with BudgetExceededError itself, which the AI SDK does not retry`, async () => {
    // Arrange
    const budget = new UsageBudget({ maxCalls: 0 });
    let attempts = 0;
    const respond = async () => {
      attempts++;
      return 1;
    };

    // Act
    const refused = call({ budget, respond, maxRetries: 2 });

    // Assert
    await assert.rejects(
      refused,
      (error) =>
        error instanceof BudgetExceededError && error.budget === budget,
    );
    assert.equal(attempts, 0);
    assert.equal(budget.calls, 0);
  }),
);

void test.each(KINDS, ({ name, call }) =>
  test(`${name}: each retry of the AI SDK counts as a call, so with maxCalls 1 the retry of a 429 is refused and the call rejects with a RetryError whose last error is BudgetExceededError`, async () => {
    // Arrange
    const budget = new UsageBudget({ maxCalls: 1 });
    let attempts = 0;
    const respond = async () => {
      attempts++;
      throw tooManyRequests();
    };

    // Act
    const refused = call({ budget, respond, maxRetries: 2 });

    // Assert
    await assert.rejects(
      refused,
      (error) =>
        RetryError.isInstance(error) &&
        error.errors.length === 2 &&
        error.lastError instanceof BudgetExceededError,
    );
    assert.equal(attempts, 1);
    assert.equal(budget.calls, 1);
  }),
);

test('a new budget has spent nothing, and a limit it was not given has no end', () => {
  // Act
  const calls = new UsageBudget({ maxCalls: 3 });
  const tokens = new UsageBudget({ maxTokens: 10 });

  // Assert
  assert.deepEqual(
    [calls.calls, calls.tokens, calls.remainingCalls, calls.remainingTokens],
    [0, 0, 3, Infinity],
  );
  assert.deepEqual(
    [
      tokens.calls,
      tokens.tokens,
      tokens.remainingCalls,
      tokens.remainingTokens,
    ],
    [0, 0, Infinity, 10],
  );
});

void test.each(
  [
    { limits: { maxCalls: -1 }, name: 'maxCalls' },
    { limits: { maxCalls: 1.5 }, name: 'maxCalls' },
    { limits: { maxTokens: Number.NaN }, name: 'maxTokens' },
    { limits: { maxCalls: 1, maxTokens: Infinity }, name: 'maxTokens' },
  ],
  ({ limits, name }) =>
    test(`a budget of ${JSON.stringify(limits)} throws a RangeError that names ${name}`, () => {
      // Act
      const make = () => new UsageBudget(limits);

      // Assert
      assert.throws(
        make,
        (error) => error instanceof RangeError && error.message.includes(name),
      );
    }),
);
