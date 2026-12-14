import assert from 'node:assert/strict';

import type {
  ImageModelV4,
  SharedV4ProviderOptions,
  TranscriptionModelV4,
} from '@ai-sdk/provider';
import {
  experimental_decide,
  experimental_extract,
  generateImage,
  generateSpeech,
  rerank,
  transcribe,
  wrapImageModel,
} from 'ai';
import {
  Experimental_DecisionMockModelV4,
  Experimental_ExtractionMockModelV4,
  MockRerankingModelV4,
  MockSpeechModelV4,
} from 'ai/test';

import { test } from '@zukhruf/parameterized-test';

import {
  defaultDecisionSettingsMiddleware,
  defaultExtractionSettingsMiddleware,
  defaultImageSettingsMiddleware,
  defaultRerankingSettingsMiddleware,
  defaultSpeechSettingsMiddleware,
  defaultTranscriptionSettingsMiddleware,
  wrapDecisionModel,
  wrapExtractionModel,
  wrapRerankingModel,
  wrapSpeechModel,
  wrapTranscriptionModel,
} from './index.ts';

// The settings, the call, and what the model gets of the settings that the
// row names, for one rule of mergeObjects of ai 7.1.5.
type Row<Settings, Call> = {
  readonly name: string;
  readonly settings: Settings;
  readonly call: Call;
  readonly expected: Readonly<Record<string, unknown>>;
};

type Shared = {
  readonly providerOptions?: SharedV4ProviderOptions;
  readonly headers?: Record<string, string>;
};

// The rows of provider options and headers, which every kind takes. The
// default of `gone` is an object, and the call gives null for it.
const SHARED: readonly Row<Shared, Shared>[] = [
  {
    name: 'provider options merge at every depth, the call wins on a shared key, and an array or a null of the call replaces the default whole',
    settings: {
      providerOptions: {
        p: { kept: 1, deep: { x: 1, y: 1 }, list: [1, 2], gone: { x: 1 } },
      },
    },
    call: {
      providerOptions: {
        p: { deep: { y: 2 }, list: [3], gone: null },
        q: { added: true },
      },
    },
    expected: {
      providerOptions: {
        p: { kept: 1, deep: { x: 1, y: 2 }, list: [3], gone: null },
        q: { added: true },
      },
    },
  },
  {
    name: 'headers merge, and the call wins on a shared header',
    settings: { headers: { 'x-default': 'default', 'x-shared': 'default' } },
    call: { headers: { 'x-shared': 'call' } },
    expected: { headers: { 'x-default': 'default', 'x-shared': 'call' } },
  },
];

// What the model got of the params that the row names. Of the headers, only
// those the test sets: the AI SDK adds its user agent.
function read(
  params: object,
  expected: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.keys(expected).map((key) => {
      const value: unknown = Reflect.get(params, key);
      if (key !== 'headers' || value === null || typeof value !== 'object')
        return [key, value];
      return [
        key,
        Object.fromEntries(
          Object.entries(value).filter(([name]) => name.startsWith('x-')),
        ),
      ];
    }),
  );
}

const response = { timestamp: new Date(0), modelId: 'model' };

void test.each(
  [
    {
      name: 'a setting of the call wins over its default',
      settings: { topN: 2 },
      call: { topN: 1 },
      expected: { topN: 1 },
    },
    {
      name: 'a default fills a setting that the call leaves out',
      settings: { topN: 2 },
      call: {},
      expected: { topN: 2 },
    },
    ...SHARED,
  ],
  ({ name, settings, call, expected }) =>
    test(`defaultRerankingSettingsMiddleware: ${name}`, async () => {
      // Arrange
      const received: object[] = [];
      const model = wrapRerankingModel({
        model: new MockRerankingModelV4({
          doRerank: async (params) => {
            received.push(params);
            return { ranking: [{ index: 0, relevanceScore: 0.5 }] };
          },
        }),
        middleware: defaultRerankingSettingsMiddleware({ settings }),
      });

      // Act
      await rerank({ model, query: 'query', documents: ['document'], ...call });

      // Assert
      assert.deepEqual(
        received.map((params) => read(params, expected)),
        [expected],
      );
    }),
);

void test.each(
  [
    {
      name: 'a setting of the call wins over its default',
      settings: { maxOutputTokens: 5, reasoning: 'low' as const },
      call: { maxOutputTokens: 9, reasoning: 'high' as const },
      expected: { maxOutputTokens: 9, reasoning: 'high' },
    },
    {
      name: 'a default fills a setting that the call leaves out',
      settings: { maxOutputTokens: 5, reasoning: 'low' as const },
      call: {},
      expected: { maxOutputTokens: 5, reasoning: 'low' },
    },
    ...SHARED,
  ],
  ({ name, settings, call, expected }) =>
    test(`defaultDecisionSettingsMiddleware: ${name}`, async () => {
      // Arrange
      const received: object[] = [];
      const model = wrapDecisionModel({
        model: new Experimental_DecisionMockModelV4({
          supportedQuestionTypes: ['boolean'],
          doDecide: async (params) => {
            received.push(params);
            return {
              answers: { relevant: { type: 'boolean', probability: 0.5 } },
              warnings: [],
            };
          },
        }),
        middleware: defaultDecisionSettingsMiddleware({ settings }),
      });

      // Act
      await experimental_decide({
        model,
        state: 'text',
        questions: { relevant: { type: 'boolean', instructions: 'Is it?' } },
        ...call,
      });

      // Assert
      assert.deepEqual(
        received.map((params) => read(params, expected)),
        [expected],
      );
    }),
);

void test.each(
  [
    {
      name: 'a setting of the call wins over its default',
      settings: { referenceDate: '2026-01-01', maxOutputTokens: 5 },
      call: { referenceDate: '2026-12-14', maxOutputTokens: 9 },
      expected: { referenceDate: '2026-12-14', maxOutputTokens: 9 },
    },
    {
      name: 'a default fills a setting that the call leaves out',
      settings: { referenceDate: '2026-01-01', maxOutputTokens: 5 },
      call: {},
      expected: { referenceDate: '2026-01-01', maxOutputTokens: 5 },
    },
    ...SHARED,
  ],
  ({ name, settings, call, expected }) =>
    test(`defaultExtractionSettingsMiddleware: ${name}`, async () => {
      // Arrange
      const received: object[] = [];
      const model = wrapExtractionModel({
        model: new Experimental_ExtractionMockModelV4({
          supportedFieldTypes: ['text'],
          doExtract: async (params) => {
            received.push(params);
            return {
              answers: { title: { type: 'text', value: 'text' } },
              warnings: [],
            };
          },
        }),
        middleware: defaultExtractionSettingsMiddleware({ settings }),
      });

      // Act
      await experimental_extract({
        model,
        state: 'text',
        fields: { title: { type: 'text' } },
        ...call,
      });

      // Assert
      assert.deepEqual(
        received.map((params) => read(params, expected)),
        [expected],
      );
    }),
);

void test.each(
  [
    {
      name: 'a setting of the call wins over its default',
      settings: { size: '256x256' as const, seed: 1 },
      call: { size: '512x512' as const, seed: 2 },
      expected: { size: '512x512', seed: 2 },
    },
    {
      name: 'a default fills a setting that the call leaves out',
      settings: { size: '256x256' as const, seed: 1 },
      call: {},
      expected: { size: '256x256', seed: 1 },
    },
    ...SHARED,
  ],
  ({ name, settings, call, expected }) =>
    test(`defaultImageSettingsMiddleware: ${name}`, async () => {
      // Arrange
      const received: object[] = [];
      // MockImageModelV4 of ai/test holds undefined members, which
      // exactOptionalPropertyTypes refuses as an ImageModelV4.
      const painter: ImageModelV4 = {
        specificationVersion: 'v4',
        provider: 'test-provider',
        modelId: 'test-model',
        maxImagesPerCall: 1,
        doGenerate: async (params) => {
          received.push(params);
          return {
            images: [new Uint8Array([1])],
            warnings: [],
            response: { ...response, headers: undefined },
          };
        },
      };
      const model = wrapImageModel({
        model: painter,
        middleware: defaultImageSettingsMiddleware({ settings }),
      });

      // Act
      await generateImage({ model, prompt: 'a cat', ...call });

      // Assert
      assert.deepEqual(
        received.map((params) => read(params, expected)),
        [expected],
      );
    }),
);

void test.each(
  [
    {
      name: 'a setting of the call wins over its default',
      settings: { voice: 'alloy', speed: 1 },
      call: { voice: 'echo', speed: 2 },
      expected: { voice: 'echo', speed: 2 },
    },
    {
      name: 'a default fills a setting that the call leaves out',
      settings: { voice: 'alloy', speed: 1 },
      call: {},
      expected: { voice: 'alloy', speed: 1 },
    },
    ...SHARED,
  ],
  ({ name, settings, call, expected }) =>
    test(`defaultSpeechSettingsMiddleware: ${name}`, async () => {
      // Arrange
      const received: object[] = [];
      const model = wrapSpeechModel({
        model: new MockSpeechModelV4({
          doGenerate: async (params) => {
            received.push(params);
            return { audio: new Uint8Array([1]), warnings: [], response };
          },
        }),
        middleware: defaultSpeechSettingsMiddleware({ settings }),
      });

      // Act
      await generateSpeech({ model, text: 'text', ...call });

      // Assert
      assert.deepEqual(
        received.map((params) => read(params, expected)),
        [expected],
      );
    }),
);

void test.each(
  [
    {
      name: 'an array of the call replaces its default whole',
      settings: { timestampGranularities: ['word' as const] },
      call: { timestampGranularities: ['segment' as const] },
      expected: { timestampGranularities: ['segment'] },
    },
    {
      name: 'a default fills a setting that the call leaves out',
      settings: { timestampGranularities: ['word' as const] },
      call: {},
      expected: { timestampGranularities: ['word'] },
    },
    ...SHARED,
  ],
  ({ name, settings, call, expected }) =>
    test(`defaultTranscriptionSettingsMiddleware: ${name}`, async () => {
      // Arrange
      const received: object[] = [];
      // MockTranscriptionModelV4 of ai/test holds undefined members, which
      // exactOptionalPropertyTypes refuses as a TranscriptionModelV4.
      const transcriber: TranscriptionModelV4 = {
        specificationVersion: 'v4',
        provider: 'test-provider',
        modelId: 'test-model',
        doGenerate: async (params) => {
          received.push(params);
          return {
            text: 'text',
            segments: [],
            language: undefined,
            durationInSeconds: undefined,
            warnings: [],
            response,
          };
        },
      };
      const model = wrapTranscriptionModel({
        model: transcriber,
        middleware: defaultTranscriptionSettingsMiddleware({ settings }),
      });

      // Act
      await transcribe({ model, audio: new Uint8Array([1]), ...call });

      // Assert
      assert.deepEqual(
        received.map((params) => read(params, expected)),
        [expected],
      );
    }),
);
