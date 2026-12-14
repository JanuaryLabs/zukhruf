import assert from 'node:assert/strict';

import {
  APICallError,
  type LanguageModelV4Content,
  type LanguageModelV4FinishReason,
  type LanguageModelV4StreamPart,
} from '@ai-sdk/provider';
import {
  generateText,
  jsonSchema,
  streamText,
  tool,
  wrapLanguageModel,
} from 'ai';
import { MockLanguageModelV4 } from 'ai/test';

import { test } from '@zukhruf/parameterized-test';

import { emptyResponseMiddleware, fallbackMiddleware } from './index.ts';
import { readStream, streamParts, usage } from './scripted-text-stream.ts';

type Unified = LanguageModelV4FinishReason['unified'];

const caught = async (call: Promise<unknown>): Promise<unknown> => {
  try {
    await call;
  } catch (error) {
    return error;
  }
  assert.fail('The call must fail');
};

const finish = (unified: Unified): LanguageModelV4StreamPart => ({
  type: 'finish',
  usage,
  finishReason: { unified, raw: `raw-${unified}` },
});

const emptyStream = (unified: Unified): LanguageModelV4StreamPart[] => [
  { type: 'stream-start', warnings: [] },
  finish(unified),
];

const emptyResult = (unified: Unified) => ({
  content: [],
  finishReason: { unified, raw: `raw-${unified}` },
  usage,
  warnings: [],
});

/** The tool that the content of `tool-call` calls, so the AI SDK knows it. */
const tools = {
  search: tool({
    inputSchema: jsonSchema<{ q: string }>({ type: 'object' }),
    execute: async () => 'found',
  }),
};

const FINISH_REASONS: readonly {
  readonly unified: Unified;
  readonly fails: boolean;
}[] = [
  { unified: 'error', fails: true },
  { unified: 'other', fails: true },
  { unified: 'stop', fails: false },
  { unified: 'length', fails: false },
  { unified: 'content-filter', fails: false },
  { unified: 'tool-calls', fails: false },
  { unified: 'interrupted', fails: false },
];

const assertEmptyResponse = (error: unknown, unified: Unified): void => {
  assert.ok(APICallError.isInstance(error), String(error));
  assert.equal(error.isRetryable, true);
  assert.match(error.message, /model-0/);
  assert.match(error.message, new RegExp(`raw-${unified}`));
};

void test.each(FINISH_REASONS, ({ unified, fails }) =>
  test(`emptyResponseMiddleware: a stream with no content that finishes with ${unified} ${fails ? 'fails with a retryable APICallError' : 'reaches the caller as it finished'}`, async () => {
    // Arrange
    const model = wrapLanguageModel({
      model: new MockLanguageModelV4({
        modelId: 'model-0',
        doStream: async () => ({
          stream: ReadableStream.from(emptyStream(unified)),
        }),
      }),
      middleware: emptyResponseMiddleware(),
    });

    // Act
    const result = streamText({
      model,
      prompt: 'hello',
      maxRetries: 0,
      onError: () => {},
    });
    const outcome = await readStream(result.stream).then(
      (text) => ({ text }),
      (error: unknown) => ({ error }),
    );

    // Assert
    if (fails) {
      assert.ok('error' in outcome, 'The stream must fail');
      assertEmptyResponse(outcome.error, unified);
    } else {
      assert.deepEqual(outcome, { text: '' });
      assert.equal(await result.finishReason, unified);
    }
  }),
);

void test.each(FINISH_REASONS, ({ unified, fails }) =>
  test(`emptyResponseMiddleware: a generate call with no content that finishes with ${unified} ${fails ? 'rejects with a retryable APICallError' : 'reaches the caller as it finished'}`, async () => {
    // Arrange
    const model = wrapLanguageModel({
      model: new MockLanguageModelV4({
        modelId: 'model-0',
        doGenerate: async () => emptyResult(unified),
      }),
      middleware: emptyResponseMiddleware(),
    });

    // Act
    const outcome = await generateText({
      model,
      prompt: 'hello',
      maxRetries: 0,
    }).then(
      ({ text, finishReason }) => ({ text, finishReason }),
      (error: unknown) => ({ error }),
    );

    // Assert
    if (fails) {
      assert.ok('error' in outcome, 'The call must fail');
      assertEmptyResponse(outcome.error, unified);
    } else {
      assert.deepEqual(outcome, { text: '', finishReason: unified });
    }
  }),
);

const CONTENT: readonly {
  readonly name: string;
  readonly parts: readonly LanguageModelV4StreamPart[];
  readonly content: LanguageModelV4Content;
}[] = [
  {
    name: 'a text',
    parts: [
      { type: 'text-start', id: 't' },
      { type: 'text-delta', id: 't', delta: 'partial' },
      { type: 'text-end', id: 't' },
    ],
    content: { type: 'text', text: 'partial' },
  },
  {
    name: 'a reasoning',
    parts: [
      { type: 'reasoning-start', id: 'r' },
      { type: 'reasoning-delta', id: 'r', delta: 'thinking' },
      { type: 'reasoning-end', id: 'r' },
    ],
    content: { type: 'reasoning', text: 'thinking' },
  },
  {
    name: 'a tool call',
    parts: [
      {
        type: 'tool-call',
        toolCallId: 'c',
        toolName: 'search',
        input: '{"q":"x"}',
      },
    ],
    content: {
      type: 'tool-call',
      toolCallId: 'c',
      toolName: 'search',
      input: '{"q":"x"}',
    },
  },
  {
    name: 'a file',
    parts: [
      {
        type: 'file',
        mediaType: 'image/png',
        data: { type: 'data', data: 'iVBORw0KGgo=' },
      },
    ],
    content: {
      type: 'file',
      mediaType: 'image/png',
      data: { type: 'data', data: 'iVBORw0KGgo=' },
    },
  },
];

void test.each(CONTENT, ({ name, parts }) =>
  test(`emptyResponseMiddleware: a stream that gave ${name} reaches the caller with its finish reason other`, async () => {
    // Arrange
    const model = wrapLanguageModel({
      model: new MockLanguageModelV4({
        modelId: 'model-0',
        doStream: async () => ({
          stream: ReadableStream.from([
            { type: 'stream-start', warnings: [] },
            ...parts,
            finish('other'),
          ]),
        }),
      }),
      middleware: emptyResponseMiddleware(),
    });

    // Act
    const result = streamText({
      model,
      prompt: 'hello',
      tools,
      maxRetries: 0,
      onError: () => {},
    });
    await readStream(result.stream);

    // Assert
    assert.equal(await result.finishReason, 'other');
  }),
);

void test.each(CONTENT, ({ name, content }) =>
  test(`emptyResponseMiddleware: a generate call that gave ${name} reaches the caller with its finish reason other`, async () => {
    // Arrange
    const model = wrapLanguageModel({
      model: new MockLanguageModelV4({
        modelId: 'model-0',
        doGenerate: async () => ({
          ...emptyResult('other'),
          content: [content],
        }),
      }),
      middleware: emptyResponseMiddleware(),
    });

    // Act
    const result = await generateText({
      model,
      prompt: 'hello',
      tools,
      maxRetries: 0,
    });

    // Assert
    assert.equal(result.finishReason, 'other');
  }),
);

void test('emptyResponseMiddleware: a stream that gave an error part reaches the caller with that error only', async () => {
  // Arrange
  const failure = new Error('The provider failed');
  const model = wrapLanguageModel({
    model: new MockLanguageModelV4({
      modelId: 'model-0',
      doStream: async () => ({
        stream: ReadableStream.from([
          { type: 'stream-start', warnings: [] },
          { type: 'error', error: failure },
          finish('error'),
        ]),
      }),
    }),
    middleware: emptyResponseMiddleware(),
  });
  const errors: unknown[] = [];

  // Act
  const result = streamText({
    model,
    prompt: 'hello',
    maxRetries: 0,
    onError: () => {},
  });
  for await (const part of result.stream)
    if (part.type === 'error') errors.push(part.error);

  // Assert
  assert.deepEqual(errors, [failure]);
});

void test('emptyResponseMiddleware: generateText sends an empty response again and gives the answer of the retry', async () => {
  // Arrange
  const answers = [
    emptyResult('other'),
    {
      ...emptyResult('stop'),
      content: [{ type: 'text' as const, text: 'answer' }],
    },
  ];
  let calls = 0;
  const model = wrapLanguageModel({
    model: new MockLanguageModelV4({
      modelId: 'model-0',
      doGenerate: async () => {
        const answer = answers[calls++];
        assert.ok(answer !== undefined, 'The model is called twice at most');
        return answer;
      },
    }),
    middleware: emptyResponseMiddleware(),
  });

  // Act
  const { text } = await generateText({
    model,
    prompt: 'hello',
    maxRetries: 1,
  });

  // Assert
  assert.deepEqual({ text, calls }, { text: 'answer', calls: 2 });
});

void test('emptyResponseMiddleware: streamText sends an empty stream again and gives the answer of the retry', async () => {
  // Arrange
  const streams = [emptyStream('other'), streamParts('answer')];
  let calls = 0;
  const model = wrapLanguageModel({
    model: new MockLanguageModelV4({
      modelId: 'model-0',
      doStream: async () => {
        const parts = streams[calls++];
        assert.ok(parts !== undefined, 'The model is called twice at most');
        return { stream: ReadableStream.from(parts) };
      },
    }),
    middleware: emptyResponseMiddleware(),
  });

  // Act
  const text = await readStream(
    streamText({ model, prompt: 'hello', maxRetries: 1, onError: () => {} })
      .stream,
  );

  // Assert
  assert.deepEqual({ text, calls }, { text: 'answer', calls: 2 });
});

void test('emptyResponseMiddleware: inside fallbackMiddleware, an empty stream of the wrapped model moves to the next model', async () => {
  // Arrange
  const next = wrapLanguageModel({
    model: new MockLanguageModelV4({
      modelId: 'model-1',
      doStream: async () => ({
        stream: ReadableStream.from(streamParts('answer')),
      }),
    }),
    middleware: emptyResponseMiddleware(),
  });
  const model = wrapLanguageModel({
    model: new MockLanguageModelV4({
      modelId: 'model-0',
      doStream: async () => ({
        stream: ReadableStream.from(emptyStream('other')),
      }),
    }),
    middleware: [
      fallbackMiddleware({ models: [next] }),
      emptyResponseMiddleware(),
    ],
  });

  // Act
  const result = streamText({
    model,
    prompt: 'hello',
    maxRetries: 0,
    onError: () => {},
  });
  const text = await readStream(result.stream);

  // Assert
  assert.deepEqual(
    { text, modelId: (await result.finalStep).response.modelId },
    { text: 'answer', modelId: 'model-1' },
  );
});

void test('emptyResponseMiddleware: inside fallbackMiddleware, an empty generate result of the wrapped model moves to the next model', async () => {
  // Arrange
  const next = wrapLanguageModel({
    model: new MockLanguageModelV4({
      modelId: 'model-1',
      doGenerate: async () => ({
        ...emptyResult('stop'),
        content: [{ type: 'text', text: 'answer' }],
      }),
    }),
    middleware: emptyResponseMiddleware(),
  });
  const model = wrapLanguageModel({
    model: new MockLanguageModelV4({
      modelId: 'model-0',
      doGenerate: async () => emptyResult('error'),
    }),
    middleware: [
      fallbackMiddleware({ models: [next] }),
      emptyResponseMiddleware(),
    ],
  });

  // Act
  const result = await generateText({ model, prompt: 'hello', maxRetries: 0 });

  // Assert
  assert.deepEqual(
    { text: result.text, modelId: result.finalStep.response.modelId },
    { text: 'answer', modelId: 'model-1' },
  );
});
