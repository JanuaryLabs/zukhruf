import assert from 'node:assert/strict';

import type { TranscriptionModelV4 } from '@ai-sdk/provider';
import {
  UnsupportedFunctionalityError,
  experimental_decide,
  experimental_extract,
  generateSpeech,
  rerank,
  streamTranscription,
  transcribe,
} from 'ai';
import {
  Experimental_DecisionMockModelV4,
  Experimental_ExtractionMockModelV4,
  MockRerankingModelV4,
  MockSpeechModelV4,
} from 'ai/test';

import { test } from '@zukhruf/parameterized-test';

import {
  type DecisionModelMiddleware,
  type ExtractionModelMiddleware,
  type RerankingModelMiddleware,
  type SpeechModelMiddleware,
  type TranscriptionModelMiddleware,
  wrapDecisionModel,
  wrapExtractionModel,
  wrapRerankingModel,
  wrapSpeechModel,
  wrapTranscriptionModel,
} from './index.ts';

// Each middleware of a test adds its name to this header in transformParams,
// so the header that a step sees names the middlewares that transformed the
// params before it.
const TRACE = 'x-trace';

function traced<
  Params extends { headers?: Record<string, string | undefined> },
>(name: string, params: Params): Params {
  return {
    ...params,
    headers: {
      ...params.headers,
      [TRACE]: `${params.headers?.[TRACE] ?? ''}${name}`,
    },
  };
}

// What each step of a call saw: the transforms, the wraps around the model
// call, and the model, each with the trace of the params it got.
type Steps = string[];

const response = { timestamp: new Date(0), modelId: 'model' };

// MockTranscriptionModelV4 of ai/test declares doGenerateFromUrl and doStream
// as fields that hold undefined, which exactOptionalPropertyTypes refuses as a
// TranscriptionModelV4, so the tests build the model of the provider
// interface. `doGenerate` fails the test when no test gives it.
function transcriptionModel(
  members: Partial<
    Pick<TranscriptionModelV4, 'doGenerate' | 'doGenerateFromUrl' | 'doStream'>
  > = {},
): TranscriptionModelV4 {
  return {
    specificationVersion: 'v4',
    provider: 'test-provider',
    modelId: 'test-model',
    doGenerate: async () => {
      throw new Error('The test gives no doGenerate.');
    },
    ...members,
  };
}

// A model of each kind that the package wraps, under the real call of the AI
// SDK. `call` wraps the model with the middlewares that `middleware` makes,
// one for each name, and makes one call.
const KINDS = [
  {
    kind: 'decision',
    call: async (steps: Steps, names: readonly string[]) => {
      const model = new Experimental_DecisionMockModelV4({
        supportedQuestionTypes: ['boolean'],
        doDecide: async ({ headers }) => {
          steps.push(`model ${String(headers?.[TRACE])}`);
          return {
            answers: { relevant: { type: 'boolean', probability: 0.5 } },
            warnings: [],
          };
        },
      });
      const middleware = names.map((name): DecisionModelMiddleware => ({
        specificationVersion: 'v4',
        transformParams: async ({ params }) => {
          steps.push(`${name} transforms ${params.headers?.[TRACE] ?? ''}`);
          return traced(name, params);
        },
        wrapDecide: async ({ doDecide, params }) => {
          steps.push(`${name} wraps ${String(params.headers?.[TRACE])}`);
          const result = await doDecide();
          steps.push(`${name} returns`);
          return result;
        },
      }));
      await experimental_decide({
        model: wrapDecisionModel({ model, middleware }),
        state: 'text',
        questions: { relevant: { type: 'boolean', instructions: 'Is it?' } },
      });
    },
  },
  {
    kind: 'extraction',
    call: async (steps: Steps, names: readonly string[]) => {
      const model = new Experimental_ExtractionMockModelV4({
        supportedFieldTypes: ['text'],
        doExtract: async ({ headers }) => {
          steps.push(`model ${String(headers?.[TRACE])}`);
          return {
            answers: { title: { type: 'text', value: 'text' } },
            warnings: [],
          };
        },
      });
      const middleware = names.map((name): ExtractionModelMiddleware => ({
        specificationVersion: 'v4',
        transformParams: async ({ params }) => {
          steps.push(`${name} transforms ${params.headers?.[TRACE] ?? ''}`);
          return traced(name, params);
        },
        wrapExtract: async ({ doExtract, params }) => {
          steps.push(`${name} wraps ${String(params.headers?.[TRACE])}`);
          const result = await doExtract();
          steps.push(`${name} returns`);
          return result;
        },
      }));
      await experimental_extract({
        model: wrapExtractionModel({ model, middleware }),
        state: 'text',
        fields: { title: { type: 'text' } },
      });
    },
  },
  {
    kind: 'speech',
    call: async (steps: Steps, names: readonly string[]) => {
      const model = new MockSpeechModelV4({
        doGenerate: async ({ headers }) => {
          steps.push(`model ${String(headers?.[TRACE])}`);
          return { audio: new Uint8Array([1]), warnings: [], response };
        },
      });
      const middleware = names.map((name): SpeechModelMiddleware => ({
        specificationVersion: 'v4',
        transformParams: async ({ params }) => {
          steps.push(`${name} transforms ${params.headers?.[TRACE] ?? ''}`);
          return traced(name, params);
        },
        wrapGenerate: async ({ doGenerate, params }) => {
          steps.push(`${name} wraps ${String(params.headers?.[TRACE])}`);
          const result = await doGenerate();
          steps.push(`${name} returns`);
          return result;
        },
      }));
      await generateSpeech({
        model: wrapSpeechModel({ model, middleware }),
        text: 'text',
      });
    },
  },
  {
    kind: 'transcription',
    call: async (steps: Steps, names: readonly string[]) => {
      const model = transcriptionModel({
        doGenerate: async ({ headers }) => {
          steps.push(`model ${String(headers?.[TRACE])}`);
          return {
            text: 'text',
            segments: [],
            language: undefined,
            durationInSeconds: undefined,
            warnings: [],
            response,
          };
        },
      });
      const middleware = names.map((name): TranscriptionModelMiddleware => ({
        specificationVersion: 'v4',
        transformParams: async ({ params }) => {
          steps.push(`${name} transforms ${params.headers?.[TRACE] ?? ''}`);
          return traced(name, params);
        },
        wrapGenerate: async ({ doGenerate, params }) => {
          steps.push(`${name} wraps ${String(params.headers?.[TRACE])}`);
          const result = await doGenerate();
          steps.push(`${name} returns`);
          return result;
        },
      }));
      await transcribe({
        model: wrapTranscriptionModel({ model, middleware }),
        audio: new Uint8Array([1]),
      });
    },
  },
  {
    kind: 'reranking',
    call: async (steps: Steps, names: readonly string[]) => {
      const model = new MockRerankingModelV4({
        doRerank: async ({ headers }) => {
          steps.push(`model ${String(headers?.[TRACE])}`);
          return { ranking: [{ index: 0, relevanceScore: 0.5 }] };
        },
      });
      const middleware = names.map((name): RerankingModelMiddleware => ({
        specificationVersion: 'v4',
        transformParams: async ({ params }) => {
          steps.push(`${name} transforms ${params.headers?.[TRACE] ?? ''}`);
          return traced(name, params);
        },
        wrapRerank: async ({ doRerank, params }) => {
          steps.push(`${name} wraps ${String(params.headers?.[TRACE])}`);
          const result = await doRerank();
          steps.push(`${name} returns`);
          return result;
        },
      }));
      await rerank({
        model: wrapRerankingModel({ model, middleware }),
        query: 'query',
        documents: ['document'],
      });
    },
  },
];

void test.each(KINDS, ({ kind, call }) =>
  test(`a wrapped ${kind} model: the first middleware transforms the params first, each wrap gets the params that its own transform gave, and the last middleware sits next to the model`, async () => {
    // Arrange
    const steps: Steps = [];

    // Act
    await call(steps, ['A', 'B']);

    // Assert
    assert.deepEqual(steps, [
      'A transforms ',
      'A wraps A',
      'B transforms A',
      'B wraps AB',
      'model AB',
      'B returns',
      'A returns',
    ]);
  }),
);

// The members that name a model, the same for each kind.
const renaming = {
  specificationVersion: 'v4',
  overrideModelId: ({ model }: { model: { modelId: string } }) =>
    `${model.modelId}-renamed`,
  overrideProvider: ({ model }: { model: { provider: string } }) =>
    `${model.provider}-renamed`,
} as const;
const named = { modelId: 'named', providerId: 'named-provider' };

void test.each(
  [
    {
      kind: 'decision',
      wraps: () => {
        const model = new Experimental_DecisionMockModelV4({
          provider: 'test-provider',
          modelId: 'test-model',
          supportedQuestionTypes: ['score', 'box'],
        });
        return [
          wrapDecisionModel({ model, middleware: [] }),
          wrapDecisionModel({ model, middleware: renaming }),
          wrapDecisionModel({ model, middleware: renaming, ...named }),
        ].map(({ provider, modelId, supportedQuestionTypes }) => [
          provider,
          modelId,
          supportedQuestionTypes,
        ]);
      },
      supported: ['score', 'box'],
    },
    {
      kind: 'extraction',
      wraps: () => {
        const model = new Experimental_ExtractionMockModelV4({
          provider: 'test-provider',
          modelId: 'test-model',
          supportedFieldTypes: ['date', 'list'],
        });
        return [
          wrapExtractionModel({ model, middleware: [] }),
          wrapExtractionModel({ model, middleware: renaming }),
          wrapExtractionModel({ model, middleware: renaming, ...named }),
        ].map(({ provider, modelId, supportedFieldTypes }) => [
          provider,
          modelId,
          supportedFieldTypes,
        ]);
      },
      supported: ['date', 'list'],
    },
    {
      kind: 'speech',
      wraps: () => {
        const model = new MockSpeechModelV4({
          provider: 'test-provider',
          modelId: 'test-model',
        });
        return [
          wrapSpeechModel({ model, middleware: [] }),
          wrapSpeechModel({ model, middleware: renaming }),
          wrapSpeechModel({ model, middleware: renaming, ...named }),
        ].map(({ provider, modelId }) => [provider, modelId, undefined]);
      },
      supported: undefined,
    },
    {
      kind: 'transcription',
      wraps: () => {
        const model = transcriptionModel();
        return [
          wrapTranscriptionModel({ model, middleware: [] }),
          wrapTranscriptionModel({ model, middleware: renaming }),
          wrapTranscriptionModel({ model, middleware: renaming, ...named }),
        ].map(({ provider, modelId }) => [provider, modelId, undefined]);
      },
      supported: undefined,
    },
  ],
  ({ kind, wraps, supported }) =>
    test(`a wrapped ${kind} model takes its model id and provider from the options, else from the middleware, else from the model, and keeps what the model supports`, () => {
      // Act
      const names = wraps();

      // Assert
      assert.deepEqual(names, [
        ['test-provider', 'test-model', supported],
        ['test-provider-renamed', 'test-model-renamed', supported],
        ['named-provider', 'named', supported],
      ]);
    }),
);

test('a transcription middleware that transforms or wraps the call leaves out the URL call, which transcribe would call before doGenerate, and the stream, so streamTranscription refuses the model', () => {
  // Arrange
  const model = transcriptionModel({
    doGenerateFromUrl: async () => undefined,
    doStream: async () => ({ stream: new ReadableStream() }),
  });

  // Act
  const wrapped = [
    wrapTranscriptionModel({
      model,
      middleware: {
        specificationVersion: 'v4',
        transformParams: async ({ params }) => params,
      },
    }),
    wrapTranscriptionModel({
      model,
      middleware: {
        specificationVersion: 'v4',
        wrapGenerate: ({ doGenerate }) => doGenerate(),
      },
    }),
  ];

  // Assert
  for (const transcriber of wrapped) {
    assert.equal(typeof transcriber.doGenerateFromUrl, 'undefined');
    assert.throws(
      () =>
        streamTranscription({
          model: transcriber,
          audio: new ReadableStream(),
          inputAudioFormat: { type: 'audio/pcm', rate: 16_000 },
        }),
      (error) => UnsupportedFunctionalityError.isInstance(error),
    );
  }
});

test('a transcription middleware that only names the model passes the URL call and the stream to the model', async () => {
  // Arrange
  const calls: unknown[] = [];
  const stream = new ReadableStream();
  const model = transcriptionModel({
    doGenerateFromUrl: async (options) => {
      calls.push(options);
      return undefined;
    },
    doStream: async (options) => {
      calls.push(options);
      return { stream };
    },
  });
  const transcriber = wrapTranscriptionModel({ model, middleware: renaming });
  const url = { audio: new URL('https://example.com/a.wav') };
  const live = {
    audio: new ReadableStream<Uint8Array>(),
    inputAudioFormat: { type: 'audio/pcm', rate: 16_000 } as const,
  };

  // Act
  const fromUrl = await transcriber.doGenerateFromUrl?.(url);
  const streamed = await transcriber.doStream?.(live);

  // Assert
  assert.equal(fromUrl, undefined);
  assert.equal(streamed?.stream, stream);
  assert.deepEqual(calls, [url, live]);
});
