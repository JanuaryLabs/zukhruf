import assert from 'node:assert/strict';

import { APICallError } from '@ai-sdk/provider';
import {
  RetryError,
  embed,
  embedMany,
  experimental_decide,
  generateImage,
  generateSpeech,
  generateText,
  rerank,
  streamText,
  streamTranscription,
  transcribe,
  wrapLanguageModel,
} from 'ai';
import { MockLanguageModelV4 } from 'ai/test';

import { test } from '@zukhruf/parameterized-test';

import {
  fallbackMiddleware,
  unavailableDecisionModel,
  unavailableEmbeddingModel,
  unavailableImageModel,
  unavailableLanguageModel,
  unavailableRerankingModel,
  unavailableSpeechModel,
  unavailableTranscriptionModel,
} from './index.ts';
import { usage } from './scripted-text-stream.ts';

type Options = {
  readonly provider: string;
  readonly modelId: string;
  error(): Error;
};

// The options of an unavailable model whose error() makes a new error for
// each call and keeps it, in the order of the calls.
function missingKey(): { options: Options; errors: Error[] } {
  const errors: Error[] = [];
  return {
    errors,
    options: {
      provider: 'openrouter',
      modelId: 'qwen3-embedding-8b',
      error: () => {
        const error = new Error(
          `OPENROUTER_API_KEY is missing (${errors.length})`,
        );
        errors.push(error);
        return error;
      },
    },
  };
}

// A stream of the AI SDK gives its error as a part; the reader rethrows it.
async function readUntilError(
  stream: AsyncIterable<{ type: string; error?: unknown }>,
): Promise<void> {
  for await (const part of stream) if (part.type === 'error') throw part.error;
}

// One call of the AI SDK's own call function, through each method of each
// unavailable model.
type Call = {
  readonly name: string;
  readonly call: (options: Options) => (maxRetries: number) => Promise<unknown>;
};

const CALLS: readonly Call[] = [
  {
    name: 'generateText (doGenerate of a language model)',
    call: (options) => {
      const model = unavailableLanguageModel(options);
      return (maxRetries) => generateText({ model, prompt: 'Hi.', maxRetries });
    },
  },
  {
    name: 'streamText (doStream of a language model)',
    call: (options) => {
      const model = unavailableLanguageModel(options);
      return (maxRetries) =>
        readUntilError(
          streamText({ model, prompt: 'Hi.', maxRetries, onError: () => {} })
            .stream,
        );
    },
  },
  {
    name: 'embed (doEmbed of an embedding model)',
    call: (options) => {
      const model = unavailableEmbeddingModel(options);
      return (maxRetries) => embed({ model, value: 'refunds', maxRetries });
    },
  },
  {
    name: 'rerank (doRerank of a reranking model)',
    call: (options) => {
      const model = unavailableRerankingModel(options);
      return (maxRetries) =>
        rerank({ model, query: 'refunds', documents: ['a', 'b'], maxRetries });
    },
  },
  {
    name: 'experimental_decide (doDecide of a decision model)',
    call: (options) => {
      const model = unavailableDecisionModel(options);
      return (maxRetries) =>
        experimental_decide({
          model,
          state: 'Nvidia shows its next AI accelerator',
          questions: { relevant: { type: 'boolean', instructions: 'Chips?' } },
          maxRetries,
        });
    },
  },
  {
    name: 'generateImage (doGenerate of an image model)',
    call: (options) => {
      const model = unavailableImageModel(options);
      return (maxRetries) =>
        generateImage({ model, prompt: 'a lighthouse', maxRetries });
    },
  },
  {
    name: 'generateSpeech (doGenerate of a speech model)',
    call: (options) => {
      const model = unavailableSpeechModel(options);
      return (maxRetries) =>
        generateSpeech({ model, text: 'Hello.', maxRetries });
    },
  },
  {
    name: 'transcribe of bytes (doGenerate of a transcription model)',
    call: (options) => {
      const model = unavailableTranscriptionModel(options);
      return (maxRetries) =>
        transcribe({ model, audio: new Uint8Array([1]), maxRetries });
    },
  },
  {
    // Port 9 (discard) of the loopback: a download of it fails, so only the
    // model's own doGenerateFromUrl gives error().
    name: 'transcribe of a URL (doGenerateFromUrl of a transcription model)',
    call: (options) => {
      const model = unavailableTranscriptionModel(options);
      return (maxRetries) =>
        transcribe({
          model,
          audio: new URL('http://127.0.0.1:9/meeting.mp3'),
          maxRetries,
        });
    },
  },
  {
    // streamTranscription has no retry; maxRetries is not one of its options.
    // It throws at once for a model with no doStream, so the call is async to
    // read that refusal as a rejection.
    name: 'streamTranscription (doStream of a transcription model)',
    call: (options) => {
      const model = unavailableTranscriptionModel(options);
      return async () => {
        await readUntilError(
          streamTranscription({
            model,
            audio: ReadableStream.from([new Uint8Array([1])]),
            inputAudioFormat: { type: 'audio/pcm', rate: 16_000 },
          }).fullStream,
        );
      };
    },
  },
];

void test.each(CALLS, ({ name, call }) =>
  test(`${name}: the model builds without error(), and each call rejects with a fresh error() of its own`, async () => {
    // Arrange
    const { options, errors } = missingKey();
    const callOnce = call(options);
    assert.deepEqual(errors, []);

    // Act
    const first = await callOnce(0).then(
      () => assert.fail('the first call resolved'),
      (error: unknown) => error,
    );
    const second = await callOnce(0).then(
      () => assert.fail('the second call resolved'),
      (error: unknown) => error,
    );

    // Assert
    assert.equal(errors.length, 2);
    assert.equal(first, errors[0]);
    assert.equal(second, errors[1]);
    assert.notEqual(first, second);
  }),
);

void test.each(CALLS, ({ name, call }) =>
  test(`${name}: the AI SDK does not retry the error, and rejects with it as it is`, async () => {
    // Arrange
    const { options, errors } = missingKey();

    // Act
    const rejection = await call(options)(2).then(
      () => assert.fail('the call resolved'),
      (error: unknown) => error,
    );

    // Assert
    assert.deepEqual(errors.length, 1);
    assert.equal(rejection, errors[0]);
  }),
);

test('the AI SDK retries an error() that is a retryable APICallError, and each attempt gets a fresh one', async () => {
  // Arrange
  const errors: APICallError[] = [];
  const model = unavailableLanguageModel({
    provider: 'openrouter',
    modelId: 'gpt-6.1-sol',
    error: () => {
      const error = new APICallError({
        message: 'Service Unavailable',
        url: 'https://openrouter.ai/api/v1/chat/completions',
        requestBodyValues: {},
        statusCode: 503,
        responseHeaders: { 'retry-after-ms': '0' },
      });
      errors.push(error);
      return error;
    },
  });

  // Act
  const rejection = await generateText({
    model,
    prompt: 'Hi.',
    maxRetries: 2,
  }).then(
    () => assert.fail('the call resolved'),
    (error: unknown) => error,
  );

  // Assert
  assert.equal(new Set(errors).size, 3);
  assert.ok(RetryError.isInstance(rejection));
  assert.deepEqual(rejection.errors, errors);
});

void test.each(
  [
    { name: 'unavailableLanguageModel', build: unavailableLanguageModel },
    { name: 'unavailableEmbeddingModel', build: unavailableEmbeddingModel },
    { name: 'unavailableRerankingModel', build: unavailableRerankingModel },
    { name: 'unavailableDecisionModel', build: unavailableDecisionModel },
    { name: 'unavailableImageModel', build: unavailableImageModel },
    { name: 'unavailableSpeechModel', build: unavailableSpeechModel },
    {
      name: 'unavailableTranscriptionModel',
      build: unavailableTranscriptionModel,
    },
  ],
  ({ name, build }) =>
    test(`${name} is a v4 model of the provider and the model id it was given`, () => {
      // Arrange
      const { options } = missingKey();

      // Act
      const { specificationVersion, provider, modelId } = build(options);

      // Assert
      assert.deepEqual(
        { specificationVersion, provider, modelId },
        {
          specificationVersion: 'v4',
          provider: 'openrouter',
          modelId: 'qwen3-embedding-8b',
        },
      );
    }),
);

test('embedMany sends all its values in one call, because the embedding model states no limit', async () => {
  // Arrange
  const { options, errors } = missingKey();
  const model = unavailableEmbeddingModel(options);

  // Act
  const rejection = await embedMany({
    model,
    values: ['refunds', 'returns', 'exchanges'],
    maxRetries: 0,
  }).then(
    () => assert.fail('the call resolved'),
    (error: unknown) => error,
  );

  // Assert
  assert.equal(errors.length, 1);
  assert.equal(rejection, errors[0]);
});

test('generateImage takes its default of one image a call, because the image model states no limit', async () => {
  // Arrange
  const { options, errors } = missingKey();
  const model = unavailableImageModel(options);

  // Act
  const rejection = await generateImage({
    model,
    prompt: 'a lighthouse',
    n: 3,
    maxRetries: 0,
  }).then(
    () => assert.fail('the call resolved'),
    (error: unknown) => error,
  );

  // Assert
  assert.equal(errors.length, 3);
  assert.ok(errors.some((error) => error === rejection));
});

void test.each(
  [
    { type: 'boolean', question: { type: 'boolean', instructions: 'Chips?' } },
    { type: 'box', question: { type: 'box', instructions: 'The chip?' } },
    {
      type: 'choice',
      question: { type: 'choice', criteria: { chips: null, phones: null } },
    },
    { type: 'score', question: { type: 'score', criteria: ['low', 'high'] } },
  ] as const,
  ({ type, question }) =>
    test(`experimental_decide calls the decision model with a ${type} question, and rejects with its error()`, async () => {
      // Arrange
      const { options, errors } = missingKey();
      const model = unavailableDecisionModel(options);

      // Act
      const rejection = await experimental_decide({
        model,
        state: 'Nvidia shows its next AI accelerator',
        questions: { question },
        maxRetries: 0,
      }).then(
        () => assert.fail('the call resolved'),
        (error: unknown) => error,
      );

      // Assert
      assert.equal(rejection, errors[0]);
    }),
);

test('the language model supports no URL, so the AI SDK downloads a file before it calls the model', async () => {
  // Arrange
  const { options, errors } = missingKey();
  const model = unavailableLanguageModel(options);
  const asked: boolean[] = [];

  // Act
  const rejection = await generateText({
    model,
    messages: [
      {
        role: 'user',
        content: [
          {
            type: 'file',
            mediaType: 'image/png',
            data: new URL('https://example.com/receipt.png'),
          },
        ],
      },
    ],
    maxRetries: 0,
    experimental_download: async (downloads) => {
      asked.push(
        ...downloads.map(({ isUrlSupportedByModel }) => isUrlSupportedByModel),
      );
      return downloads.map(() => ({
        data: new Uint8Array([137, 80, 78, 71]),
        mediaType: 'image/png',
      }));
    },
  }).then(
    () => assert.fail('the call resolved'),
    (error: unknown) => error,
  );

  // Assert
  assert.deepEqual(asked, [false]);
  assert.equal(rejection, errors[0]);
});

test('doStream of the language model rejects, and gives no stream with an error part', async () => {
  // Arrange
  const { options, errors } = missingKey();
  const model = unavailableLanguageModel(options);

  // Act
  const rejection = await model.doStream({ prompt: [] }).then(
    () => assert.fail('doStream gave a stream'),
    (error: unknown) => error,
  );

  // Assert
  assert.equal(rejection, errors[0]);
});

test('a fallback middleware on an unavailable language model answers with its next model', async () => {
  // Arrange
  const { options, errors } = missingKey();
  const model = wrapLanguageModel({
    model: unavailableLanguageModel(options),
    middleware: fallbackMiddleware({
      models: [
        new MockLanguageModelV4({
          modelId: 'backup',
          doGenerate: async () => ({
            content: [{ type: 'text', text: 'Hello.' }],
            finishReason: { unified: 'stop', raw: undefined },
            usage,
            warnings: [],
          }),
        }),
      ],
    }),
  });

  // Act
  const { text, finalStep } = await generateText({
    model,
    prompt: 'Hi.',
    maxRetries: 0,
  });

  // Assert
  assert.equal(errors.length, 1);
  assert.deepEqual([text, finalStep.response.modelId], ['Hello.', 'backup']);
});
