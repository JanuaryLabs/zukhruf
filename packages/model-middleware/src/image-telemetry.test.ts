import assert from 'node:assert/strict';

import {
  APICallError,
  type ImageModelV4,
  type ImageModelV4CallOptions,
  type ImageModelV4Result,
} from '@ai-sdk/provider';
import { type Telemetry, generateImage, wrapImageModel } from 'ai';

import { test } from '@zukhruf/parameterized-test';

import {
  type ImageModelCallEndEvent,
  type ImageModelCallStartEvent,
  type ImageTelemetry,
  type ImageTelemetryOptions,
  imageTelemetryMiddleware,
} from './index.ts';

// The bytes FF D8 FF E0: the start of a JPEG.
const JPEG_BASE64 = '/9j/4A==';

/**
 * An image model that answers each call with one JPEG for each image asked,
 * or rejects with `failure`. MockImageModelV4 of ai/test holds undefined
 * members, which exactOptionalPropertyTypes refuses as an ImageModelV4.
 */
const painter = (
  log: string[],
  failure?: Error,
): ImageModelV4 & { readonly calls: ImageModelV4CallOptions[] } => {
  const calls: ImageModelV4CallOptions[] = [];
  return {
    specificationVersion: 'v4',
    provider: 'openai.image',
    modelId: 'gpt-image-1',
    maxImagesPerCall: 2,
    calls,
    doGenerate: async (options): Promise<ImageModelV4Result> => {
      calls.push(options);
      log.push('model');
      if (failure !== undefined) throw failure;
      return {
        images: Array.from({ length: options.n }, () => JPEG_BASE64),
        warnings: [],
        usage: { inputTokens: 5, outputTokens: 7, totalTokens: 12 },
        providerMetadata: { openai: { images: [{ revised: 'a red cat' }] } },
        response: {
          timestamp: new Date(0),
          modelId: 'gpt-image-1-2025',
          headers: { 'x-request-id': 'r1' },
        },
      };
    },
  };
};

/** An integration that records each image hook and its event. */
const recorder = (log: string[]) => {
  const starts: ImageModelCallStartEvent[] = [];
  const ends: ImageModelCallEndEvent[] = [];
  const errors: unknown[] = [];
  const integration: ImageTelemetry = {
    onImageModelCallStart: (event) => {
      log.push('start');
      starts.push(event);
    },
    onImageModelCallEnd: (event) => {
      log.push('end');
      ends.push(event);
    },
    onError: (event) => {
      log.push('error');
      errors.push(event);
    },
  };
  return { integration, starts, ends, errors };
};

const paint = (model: ImageModelV4, options: ImageTelemetryOptions) =>
  generateImage({
    model: wrapImageModel({
      model,
      middleware: imageTelemetryMiddleware(options),
    }),
    prompt: {
      text: 'a red cat',
      images: [
        new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      ],
      mask: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    },
    size: '1024x1024',
    aspectRatio: '1:1',
    seed: 42,
    providerOptions: { openai: { quality: 'high' } },
    maxRetries: 0,
  });

test('a hook that throws or rejects does not fail the call, and the other integrations still get their events', async () => {
  // Arrange
  const log: string[] = [];
  const { integration, starts, ends } = recorder(log);
  const throwing: ImageTelemetry = {
    onImageModelCallStart: () => {
      throw new Error('start hook');
    },
    onImageModelCallEnd: async () => {
      throw new Error('end hook');
    },
  };

  // Act
  const { images } = await paint(painter(log), {
    integrations: [throwing, integration],
  });

  // Assert
  assert.equal(images.length, 1);
  assert.equal(starts.length, 1);
  assert.equal(ends.length, 1);
});

test('a failed call gives onError its callId and the model error, rejects with that error, and gives no end event', async () => {
  // Arrange
  const log: string[] = [];
  const { integration, starts, errors } = recorder(log);
  const failure = new APICallError({
    message: 'bad request',
    url: 'https://api.example/images',
    requestBodyValues: {},
    statusCode: 400,
    isRetryable: false,
  });

  // Act
  const rejection = await paint(painter(log, failure), {
    integrations: integration,
  }).catch((error: unknown) => error);

  // Assert
  assert.equal(rejection, failure);
  assert.deepEqual(log, ['start', 'model', 'error']);
  assert.deepEqual(errors, [{ callId: starts[0]?.callId, error: failure }]);
});

test('the start event before the model call and the end event after it carry the model, the settings and the result of the call', async () => {
  // Arrange
  const log: string[] = [];
  const { integration, starts, ends } = recorder(log);
  const model = painter(log);

  // Act
  await paint(model, { integrations: integration, functionId: 'avatars' });

  // Assert
  assert.deepEqual(log, ['start', 'model', 'end']);
  const callId = starts[0]?.callId;
  assert.equal(typeof callId, 'string');
  const ids = {
    callId,
    operationId: 'ai.generateImage.doGenerate',
    provider: 'openai.image',
    modelId: 'gpt-image-1',
    functionId: 'avatars',
    recordInputs: true,
    recordOutputs: true,
  };
  assert.deepEqual(starts, [
    {
      ...ids,
      prompt: 'a red cat',
      n: 1,
      size: '1024x1024',
      aspectRatio: '1:1',
      seed: 42,
      files: [{ type: 'file', mediaType: 'image/png' }],
      mask: true,
      headers: model.calls[0]?.headers,
      providerOptions: { openai: { quality: 'high' } },
    },
  ]);
  assert.deepEqual(ends, [
    {
      ...ids,
      images: [{ byteLength: 4, mediaType: 'image/jpeg' }],
      usage: { inputTokens: 5, outputTokens: 7, totalTokens: 12 },
      warnings: [],
      providerMetadata: { openai: { images: [{ revised: 'a red cat' }] } },
      response: {
        timestamp: new Date(0),
        modelId: 'gpt-image-1-2025',
        headers: { 'x-request-id': 'r1' },
      },
    },
  ]);
});

test('each model call of one generateImage gets its own callId', async () => {
  // Arrange
  const log: string[] = [];
  const { integration, starts, ends } = recorder(log);
  const model = wrapImageModel({
    model: painter(log),
    middleware: imageTelemetryMiddleware({ integrations: integration }),
  });

  // Act
  await generateImage({ model, prompt: 'a red cat', n: 3, maxRetries: 0 });

  // Assert
  assert.deepEqual(
    starts.map(({ n }) => n).toSorted((a, b) => a - b),
    [1, 2],
  );
  assert.equal(new Set(starts.map(({ callId }) => callId)).size, 2);
  assert.deepEqual(
    ends.map(({ callId }) => callId).toSorted(),
    starts.map(({ callId }) => callId).toSorted(),
  );
});

void test.each(
  [
    { name: 'recordInputs: false', recordInputs: false, recordOutputs: true },
    { name: 'recordOutputs: false', recordInputs: true, recordOutputs: false },
  ],
  ({ name, recordInputs, recordOutputs }) =>
    test(`${name} drops the provider metadata and the error, and keeps the images as metadata`, async () => {
      // Arrange
      const log: string[] = [];
      const answered = recorder(log);
      const failed = recorder(log);

      // Act
      await paint(painter(log), {
        integrations: answered.integration,
        recordInputs,
        recordOutputs,
      });
      await assert.rejects(
        paint(painter(log, new Error('secret prompt in the message')), {
          integrations: failed.integration,
          recordInputs,
          recordOutputs,
        }),
        /secret prompt in the message/,
      );

      // Assert
      assert.equal(answered.ends[0]?.providerMetadata, undefined);
      assert.deepEqual(answered.ends[0]?.images, [
        { byteLength: 4, mediaType: 'image/jpeg' },
      ]);
      assert.deepEqual(failed.errors, [
        {
          callId: failed.starts[0]?.callId,
          error: new Error('AI SDK operation failed'),
        },
      ]);
    }),
);

test('recordInputs: false blanks the prompt, the provider options and the input images', async () => {
  // Arrange
  const log: string[] = [];
  const { integration, starts } = recorder(log);

  // Act
  await paint(painter(log), { integrations: integration, recordInputs: false });

  // Assert
  assert.equal(starts[0]?.prompt, undefined);
  assert.deepEqual(starts[0]?.providerOptions, {});
  assert.deepEqual(starts[0].files, []);
  assert.equal(starts[0].recordInputs, false);
});

test('isEnabled: false calls no hook', async () => {
  // Arrange
  const log: string[] = [];
  const { integration } = recorder(log);

  // Act
  await paint(painter(log), { integrations: integration, isEnabled: false });
  await assert.rejects(
    paint(painter(log, new Error('failed')), {
      integrations: integration,
      isEnabled: false,
    }),
    /failed/,
  );

  // Assert
  assert.deepEqual(log, ['model', 'model']);
});

test('an AI SDK integration without image hooks gets no image event on its onStart or onEnd', async () => {
  // Arrange
  const log: string[] = [];
  const seen: unknown[] = [];
  const integration: Telemetry = {
    onStart: (event) => {
      seen.push(event);
    },
    onEnd: (event) => {
      seen.push(event);
    },
  };
  const images = recorder(log);

  // Act
  await paint(painter(log), {
    integrations: [integration, images.integration],
  });

  // Assert
  assert.deepEqual(seen, []);
  assert.deepEqual(log, ['start', 'model', 'end']);
});
