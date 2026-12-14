import assert from 'node:assert/strict';

import type {
  LanguageModelV4Middleware,
  LanguageModelV4StreamPart,
} from '@ai-sdk/provider';
import { generateText, streamText, wrapLanguageModel } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';

import { test } from '@zukhruf/parameterized-test';

import { errorTranslationMiddleware } from './index.ts';
import { readStream, streamParts, usage } from './scripted-text-stream.ts';

type FailurePath = {
  readonly name: string;
  /** Calls a model that fails with `failure`, and gives the caller's error. */
  readonly fail: (
    failure: Error,
    middleware: LanguageModelV4Middleware,
  ) => Promise<unknown>;
};

const caught = async (call: Promise<unknown>): Promise<unknown> => {
  try {
    await call;
  } catch (error) {
    return error;
  }
  assert.fail('The call must fail');
};

/**
 * A model's stream that gives `parts` and then fails its next read with
 * `failure`, as a stream whose connection drops does.
 */
const failingAfter = (
  parts: readonly LanguageModelV4StreamPart[],
  failure: Error,
): ReadableStream<LanguageModelV4StreamPart> => {
  const pending = [...parts];
  return new ReadableStream({
    pull(controller) {
      const part = pending.shift();
      if (part === undefined) controller.error(failure);
      else controller.enqueue(part);
    },
  });
};

const FAILURE_PATHS: readonly FailurePath[] = [
  {
    name: 'a rejected doGenerate',
    fail: (failure, middleware) =>
      caught(
        generateText({
          model: wrapLanguageModel({
            model: new MockLanguageModelV4({
              doGenerate: async () => {
                throw failure;
              },
            }),
            middleware,
          }),
          prompt: 'hello',
          maxRetries: 0,
        }),
      ),
  },
  {
    name: 'a rejected doStream',
    fail: (failure, middleware) =>
      caught(
        readStream(
          streamText({
            model: wrapLanguageModel({
              model: new MockLanguageModelV4({
                doStream: async () => {
                  throw failure;
                },
              }),
              middleware,
            }),
            prompt: 'hello',
            maxRetries: 0,
            onError: () => {},
          }).stream,
        ),
      ),
  },
  {
    name: 'an error part of the stream',
    fail: (failure, middleware) =>
      caught(
        readStream(
          streamText({
            model: wrapLanguageModel({
              model: new MockLanguageModelV4({
                doStream: async () => ({
                  stream: ReadableStream.from([
                    { type: 'stream-start', warnings: [] },
                    { type: 'error', error: failure },
                    {
                      type: 'finish',
                      usage,
                      finishReason: { unified: 'error', raw: undefined },
                    },
                  ]),
                }),
              }),
              middleware,
            }),
            prompt: 'hello',
            maxRetries: 0,
            onError: () => {},
          }).stream,
        ),
      ),
  },
  {
    name: 'a failed read of the stream',
    fail: (failure, middleware) =>
      caught(
        readStream(
          streamText({
            model: wrapLanguageModel({
              model: new MockLanguageModelV4({
                doStream: async () => ({
                  stream: failingAfter(
                    [{ type: 'stream-start', warnings: [] }],
                    failure,
                  ),
                }),
              }),
              middleware,
            }),
            prompt: 'hello',
            maxRetries: 0,
            onError: () => {},
          }).stream,
        ),
      ),
  },
];

void test.each(FAILURE_PATHS, ({ name, fail }) =>
  test(`errorTranslationMiddleware: ${name} reaches the caller as the error that translate gives for it`, async () => {
    // Arrange
    const failure = new Error('The provider failed');
    const translation = new Error('The host words it');
    const seen: unknown[] = [];

    // Act
    const error = await fail(
      failure,
      errorTranslationMiddleware({
        translate: (error) => {
          seen.push(error);
          return translation;
        },
      }),
    );

    // Assert
    assert.equal(error, translation);
    assert.deepEqual(seen, [failure]);
  }),
);

void test.each(FAILURE_PATHS, ({ name, fail }) =>
  test(`errorTranslationMiddleware: ${name} reaches the caller as the error that translate throws, when it throws`, async () => {
    // Arrange
    const thrown = new Error('The translation failed');

    // Act
    const error = await fail(
      new Error('The provider failed'),
      errorTranslationMiddleware({
        translate: () => {
          throw thrown;
        },
      }),
    );

    // Assert
    assert.equal(error, thrown);
  }),
);

test('errorTranslationMiddleware: an error part whose translate throws stays an error part, and the parts after it still arrive', async () => {
  // Arrange
  const thrown = new Error('The translation failed');
  const model = wrapLanguageModel({
    model: new MockLanguageModelV4({
      doStream: async () => ({
        stream: ReadableStream.from([
          { type: 'stream-start', warnings: [] },
          { type: 'error', error: new Error('The provider failed') },
          ...streamParts('after').slice(1),
        ]),
      }),
    }),
    middleware: errorTranslationMiddleware({
      translate: () => {
        throw thrown;
      },
    }),
  });
  const errors: unknown[] = [];
  let text = '';

  // Act
  for await (const part of streamText({
    model,
    prompt: 'hello',
    maxRetries: 0,
    onError: () => {},
  }).stream) {
    if (part.type === 'error') errors.push(part.error);
    if (part.type === 'text-delta') text += part.text;
  }

  // Assert
  assert.deepEqual(errors, [thrown]);
  assert.equal(text, 'after');
});

test('errorTranslationMiddleware: a generateText call that does not fail gives the model text, and translate is not called', async () => {
  // Arrange
  let translations = 0;
  const model = wrapLanguageModel({
    model: new MockLanguageModelV4({
      doGenerate: async () => ({
        content: [{ type: 'text', text: 'hello' }],
        finishReason: { unified: 'stop', raw: undefined },
        usage,
        warnings: [],
      }),
    }),
    middleware: errorTranslationMiddleware({
      translate: (error) => {
        translations++;
        return error;
      },
    }),
  });

  // Act
  const { text } = await generateText({ model, prompt: 'hello' });

  // Assert
  assert.equal(text, 'hello');
  assert.equal(translations, 0);
});

test('errorTranslationMiddleware: every part of a stream but an error part passes unchanged', async () => {
  // Arrange
  let translations = 0;
  const model = wrapLanguageModel({
    model: new MockLanguageModelV4({
      doStream: async () => ({
        stream: ReadableStream.from(streamParts('hello')),
      }),
    }),
    middleware: errorTranslationMiddleware({
      translate: (error) => {
        translations++;
        return error;
      },
    }),
  });

  // Act
  const result = streamText({ model, prompt: 'hello' });
  const text = await readStream(result.stream);

  // Assert
  assert.equal(text, 'hello');
  assert.deepEqual(await result.finishReason, 'stop');
  assert.equal((await result.usage).outputTokens, 1);
  assert.equal(translations, 0);
});

test("errorTranslationMiddleware: a failure after the caller's abort reaches the caller untranslated, as the abort's reason", async () => {
  // Arrange
  let translations = 0;
  const started = Promise.withResolvers<void>();
  const model = wrapLanguageModel({
    model: new MockLanguageModelV4({
      doGenerate: ({ abortSignal }) => {
        started.resolve();
        return new Promise((_, reject) => {
          abortSignal?.addEventListener('abort', () =>
            reject(abortSignal.reason),
          );
        });
      },
    }),
    middleware: errorTranslationMiddleware({
      translate: () => {
        translations++;
        return new Error('The host words it');
      },
    }),
  });
  const caller = new AbortController();
  const reason = new DOMException('The caller stopped', 'AbortError');
  const call = generateText({
    model,
    prompt: 'hello',
    maxRetries: 0,
    abortSignal: caller.signal,
  });
  call.catch(() => {});
  await started.promise;

  // Act
  caller.abort(reason);

  // Assert
  await assert.rejects(call, (error) => error === reason);
  assert.equal(translations, 0);
});

test('errorTranslationMiddleware: the parts before a failed read of the stream arrive unchanged, and the failure after them arrives translated', async () => {
  // Arrange
  const failure = new Error('The connection dropped');
  const translation = new Error('The host words it');
  const model = wrapLanguageModel({
    model: new MockLanguageModelV4({
      doStream: async () => ({
        stream: failingAfter(streamParts('before').slice(0, -2), failure),
      }),
    }),
    middleware: errorTranslationMiddleware({ translate: () => translation }),
  });
  let text = '';

  // Act
  const error = await caught(
    (async () => {
      for await (const part of streamText({
        model,
        prompt: 'hello',
        maxRetries: 0,
        onError: () => {},
      }).stream) {
        if (part.type === 'error') throw part.error;
        if (part.type === 'text-delta') text += part.text;
      }
    })(),
  );

  // Assert
  assert.equal(text, 'before');
  assert.equal(error, translation);
});

test("errorTranslationMiddleware: a failed read of the stream after the caller's abort is not translated", async () => {
  // Arrange
  const caller = new AbortController();
  const pending = streamParts('hello').slice(0, -2);
  const seen: unknown[] = [];
  const model = wrapLanguageModel({
    model: new MockLanguageModelV4({
      doStream: async ({ abortSignal }) => ({
        stream: new ReadableStream<LanguageModelV4StreamPart>({
          start(controller) {
            abortSignal?.addEventListener('abort', () =>
              controller.error(abortSignal.reason),
            );
          },
          pull(controller) {
            const part = pending.shift();
            if (part === undefined)
              caller.abort(
                new DOMException('The caller stopped', 'AbortError'),
              );
            else controller.enqueue(part);
          },
        }),
      }),
    }),
    middleware: errorTranslationMiddleware({
      translate: (error) => {
        seen.push(error);
        return new Error('The host words it');
      },
    }),
  });

  // Act
  const types = await Array.fromAsync(
    streamText({
      model,
      prompt: 'hello',
      maxRetries: 0,
      abortSignal: caller.signal,
      onError: () => {},
    }).stream,
    (part) => part.type,
  );

  // Assert
  assert.equal(types.at(-1), 'abort');
  assert.deepEqual(seen, []);
});

test("errorTranslationMiddleware: the AI SDK's cancel of the stream, on the caller's abort, reaches the model's stream", async () => {
  // Arrange
  const caller = new AbortController();
  const pending = streamParts('hello').slice(0, -2);
  let cancels = 0;
  const model = wrapLanguageModel({
    model: new MockLanguageModelV4({
      doStream: async () => ({
        stream: new ReadableStream<LanguageModelV4StreamPart>({
          pull(controller) {
            const part = pending.shift();
            if (part === undefined) caller.abort();
            else controller.enqueue(part);
          },
          cancel: () => {
            cancels++;
          },
        }),
      }),
    }),
    middleware: errorTranslationMiddleware({ translate: (error) => error }),
  });

  // Act
  await Array.fromAsync(
    streamText({
      model,
      prompt: 'hello',
      maxRetries: 0,
      abortSignal: caller.signal,
    }).stream,
  );

  // Assert
  assert.equal(cancels, 1);
});
