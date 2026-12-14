import assert from 'node:assert/strict';
import { test as nodeTest } from 'node:test';

import {
  APICallError,
  type LanguageModelV4GenerateResult,
  type LanguageModelV4StreamPart,
} from '@ai-sdk/provider';
import {
  generateText,
  simulateStreamingMiddleware,
  wrapLanguageModel,
} from 'ai';
import { MockLanguageModelV4 } from 'ai/test';

import { test } from '@zukhruf/parameterized-test';

import { generateFromStreamMiddleware } from './index.ts';

const USAGE = {
  inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 7, text: 4, reasoning: 3 },
};

const RESPONSE = {
  id: 'response-1',
  timestamp: new Date(Date.UTC(2026, 11, 14, 9, 30)),
  modelId: 'test-model',
  headers: { 'x-request': 'r-1' },
};

// The answers of a model's doGenerate. The AI SDK's own
// simulateStreamingMiddleware gives the stream parts of each, so the stream
// that the middleware folds is the stream of that very answer.
const ANSWERS: readonly {
  readonly name: string;
  readonly answer: LanguageModelV4GenerateResult;
}[] = [
  {
    name: 'a text',
    answer: {
      content: [{ type: 'text', text: 'Hello.' }],
      finishReason: { unified: 'stop', raw: 'stop' },
      usage: USAGE,
      response: RESPONSE,
      warnings: [],
    },
  },
  {
    name: 'reasoning and two texts, each with its provider metadata, and the metadata of the call',
    answer: {
      content: [
        {
          type: 'reasoning',
          text: 'Think.',
          providerMetadata: { test: { signature: 's' } },
        },
        {
          type: 'text',
          text: 'One.',
          providerMetadata: { test: { item: 1 } },
        },
        { type: 'text', text: 'Two.' },
      ],
      finishReason: { unified: 'length', raw: 'max_tokens' },
      usage: USAGE,
      providerMetadata: { test: { cost: 0.25 } },
      response: RESPONSE,
      warnings: [{ type: 'other', message: 'a warning of the model' }],
    },
  },
  {
    name: 'a text with its citations, a source and a file',
    answer: {
      content: [
        {
          type: 'text',
          text: 'Cited.',
          citations: [
            {
              source: {
                type: 'source',
                sourceType: 'url',
                id: 'source-1',
                url: 'https://example.com',
              },
              startIndex: 0,
              endIndex: 5,
              citedText: 'Cited',
            },
          ],
        },
        {
          type: 'source',
          sourceType: 'url',
          id: 'source-1',
          url: 'https://example.com',
        },
        {
          type: 'file',
          mediaType: 'image/png',
          data: { type: 'data', data: new Uint8Array([1, 2, 3]) },
        },
      ],
      finishReason: { unified: 'stop', raw: undefined },
      usage: USAGE,
      response: RESPONSE,
      warnings: [],
    },
  },
];

// What a caller reads of the one step of a generateText result.
function read({ finalStep }: Awaited<ReturnType<typeof generateText>>) {
  return {
    content: finalStep.content,
    text: finalStep.text,
    reasoningText: finalStep.reasoningText,
    finishReason: finalStep.finishReason,
    rawFinishReason: finalStep.rawFinishReason,
    usage: finalStep.usage,
    providerMetadata: finalStep.providerMetadata,
    warnings: finalStep.warnings,
    response: finalStep.response,
  };
}

void test.each(ANSWERS, ({ name, answer }) =>
  test(`generateFromStreamMiddleware gives generateText what the model's doGenerate gives for the same stream: ${name}`, async () => {
    // Arrange
    const generating = new MockLanguageModelV4({
      doGenerate: async () => answer,
    });
    const streamOnly = wrapLanguageModel({
      model: generating,
      middleware: simulateStreamingMiddleware(),
    });
    const model = wrapLanguageModel({
      model: streamOnly,
      middleware: generateFromStreamMiddleware(),
    });
    const generated = await generateText({ model: generating, prompt: 'Hi.' });

    // Act
    const folded = await generateText({ model, prompt: 'Hi.' });

    // Assert
    assert.deepEqual(read(folded), read(generated));
    assert.equal(generating.doGenerateCalls.length, 2);
  }),
);

function streaming(parts: LanguageModelV4StreamPart[]) {
  const inner = new MockLanguageModelV4({
    doStream: async () => ({ stream: ReadableStream.from(parts) }),
  });
  return wrapLanguageModel({
    model: inner,
    middleware: generateFromStreamMiddleware(),
  });
}

nodeTest(
  'generateFromStreamMiddleware rejects with the error of an error part as it is, so the retry of the AI SDK reads it',
  async () => {
    // Arrange
    const error = new APICallError({
      message: 'overloaded',
      url: 'https://example.com',
      requestBodyValues: {},
      statusCode: 529,
      isRetryable: false,
    });
    const model = streaming([
      { type: 'stream-start', warnings: [] },
      { type: 'text-start', id: 't' },
      { type: 'text-delta', id: 't', delta: 'Hel' },
      { type: 'error', error },
    ]);

    // Act
    const call = generateText({ model, prompt: 'Hi.', maxRetries: 0 });

    // Assert
    await assert.rejects(call, (rejection) => rejection === error);
  },
);

void test.each(
  [
    {
      name: 'a stream that ends without a finish part',
      parts: [
        { type: 'stream-start', warnings: [] },
        { type: 'text-start', id: 't' },
        { type: 'text-delta', id: 't', delta: 'Hel' },
      ] satisfies LanguageModelV4StreamPart[],
      error: /ended without a finish part/,
    },
    {
      name: 'a text delta of a text that did not start',
      parts: [
        { type: 'stream-start', warnings: [] },
        { type: 'text-delta', id: 'missing', delta: 'Hel' },
      ] satisfies LanguageModelV4StreamPart[],
      error: /no text part missing/,
    },
    {
      name: 'a reasoning delta of a reasoning that did not start',
      parts: [
        { type: 'stream-start', warnings: [] },
        { type: 'reasoning-delta', id: 'missing', delta: 'Hm' },
      ] satisfies LanguageModelV4StreamPart[],
      error: /no reasoning part missing/,
    },
  ],
  ({ name, parts, error }) =>
    test(`generateFromStreamMiddleware refuses ${name}`, async () => {
      // Arrange
      const model = streaming(parts);

      // Act
      const call = generateText({ model, prompt: 'Hi.', maxRetries: 0 });

      // Assert
      await assert.rejects(call, error);
    }),
);

nodeTest(
  'generateFromStreamMiddleware keeps a tool call and leaves out its input parts and a preliminary tool result',
  async () => {
    // Arrange
    const model = streaming([
      { type: 'stream-start', warnings: [] },
      { type: 'tool-input-start', id: 'c', toolName: 'search' },
      { type: 'tool-input-delta', id: 'c', delta: '{"q":"x"}' },
      { type: 'tool-input-end', id: 'c' },
      {
        type: 'tool-call',
        toolCallId: 'c',
        toolName: 'search',
        input: '{"q":"x"}',
        providerExecuted: true,
      },
      {
        type: 'tool-result',
        toolCallId: 'c',
        toolName: 'search',
        result: { partial: true },
        preliminary: true,
      },
      {
        type: 'tool-result',
        toolCallId: 'c',
        toolName: 'search',
        result: { found: 1 },
      },
      {
        type: 'finish',
        usage: USAGE,
        finishReason: { unified: 'stop', raw: undefined },
      },
    ]);

    // Act
    const result = await model.doGenerate({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'Hi.' }] }],
    });

    // Assert
    assert.deepEqual(result.content, [
      {
        type: 'tool-call',
        toolCallId: 'c',
        toolName: 'search',
        input: '{"q":"x"}',
        providerExecuted: true,
      },
      {
        type: 'tool-result',
        toolCallId: 'c',
        toolName: 'search',
        result: { found: 1 },
      },
    ]);
  },
);

nodeTest(
  'generateFromStreamMiddleware gives a text and a reasoning the provider metadata of their last part that has one, and the request and the response headers of the stream',
  async () => {
    // Arrange
    const inner = new MockLanguageModelV4({
      doStream: async () => ({
        stream: ReadableStream.from<LanguageModelV4StreamPart>([
          { type: 'stream-start', warnings: [] },
          { type: 'response-metadata', id: 'response-1' },
          {
            type: 'reasoning-start',
            id: 'r',
            providerMetadata: { test: { at: 'start' } },
          },
          { type: 'reasoning-delta', id: 'r', delta: 'Hm' },
          {
            type: 'reasoning-end',
            id: 'r',
            providerMetadata: { test: { at: 'end' } },
          },
          {
            type: 'text-start',
            id: 't',
            providerMetadata: { test: { at: 'start' } },
          },
          {
            type: 'text-delta',
            id: 't',
            delta: 'Hi',
            providerMetadata: { test: { at: 'delta' } },
          },
          { type: 'text-end', id: 't' },
          {
            type: 'finish',
            usage: USAGE,
            finishReason: { unified: 'stop', raw: undefined },
          },
        ]),
        request: { body: { input: 'Hi.' } },
        response: { headers: { 'x-request': 'r-1' } },
      }),
    });
    const model = wrapLanguageModel({
      model: inner,
      middleware: generateFromStreamMiddleware(),
    });

    // Act
    const result = await model.doGenerate({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'Hi.' }] }],
    });

    // Assert
    assert.deepEqual(
      {
        content: result.content,
        request: result.request,
        response: result.response,
      },
      {
        content: [
          {
            type: 'reasoning',
            text: 'Hm',
            providerMetadata: { test: { at: 'end' } },
          },
          {
            type: 'text',
            text: 'Hi',
            providerMetadata: { test: { at: 'delta' } },
          },
        ],
        request: { body: { input: 'Hi.' } },
        response: { id: 'response-1', headers: { 'x-request': 'r-1' } },
      },
    );
  },
);
