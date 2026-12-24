import assert from 'node:assert/strict';

import {
  APICallError,
  type ImageModelV4,
  type ImageModelV4CallOptions,
  type ImageModelV4Result,
} from '@ai-sdk/provider';
import { SpanKind, SpanStatusCode, context, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from '@opentelemetry/sdk-trace';
import { generateImage, wrapImageModel } from 'ai';

import { test } from '@zukhruf/parameterized-test';

import {
  type ImageOpenTelemetryOptions,
  imageOpenTelemetryMiddleware,
} from './index.ts';

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** A tracer provider that keeps its finished spans in memory, shut down on dispose. */
const traced = () => {
  const exporter = new InMemorySpanExporter();
  const provider = new TracerProvider({
    spanProcessors: [new SimpleSpanProcessor({ exporter })],
  });
  return {
    exporter,
    tracer: provider.getTracer('test'),
    [Symbol.asyncDispose]: () => provider.shutdown(),
  };
};

/**
 * An image model that answers each call with one PNG for each image asked,
 * reporting its usage unless told not to, or rejects with the next of
 * `failures`. MockImageModelV4 of ai/test holds
 * undefined members, which exactOptionalPropertyTypes refuses as an
 * ImageModelV4.
 */
const painter = ({
  modelId = 'gpt-image-1',
  failures = [],
  reportsUsage = true,
  during = () => undefined,
}: {
  readonly modelId?: string;
  readonly failures?: Error[];
  readonly reportsUsage?: boolean;
  readonly during?: () => void;
} = {}): ImageModelV4 => ({
  specificationVersion: 'v4',
  provider: 'openai.image',
  modelId,
  maxImagesPerCall: 2,
  doGenerate: async (
    options: ImageModelV4CallOptions,
  ): Promise<ImageModelV4Result> => {
    during();
    const failure = failures.shift();
    if (failure !== undefined) throw failure;
    return {
      images: Array.from({ length: options.n }, () => PNG),
      warnings: [],
      ...(reportsUsage
        ? { usage: { inputTokens: 5, outputTokens: 7, totalTokens: 12 } }
        : {}),
      response: {
        timestamp: new Date(0),
        modelId: `${modelId}-2025`,
        headers: undefined,
      },
    };
  },
});

const paint = (
  model: ImageModelV4,
  options: ImageOpenTelemetryOptions,
  call: Partial<Parameters<typeof generateImage>[0]> = {},
) =>
  generateImage({
    model: wrapImageModel({
      model,
      middleware: imageOpenTelemetryMiddleware(options),
    }),
    prompt: { text: 'a red cat', images: [PNG] },
    maxRetries: 0,
    ...call,
  });

test('a failed call ends its span with the error status, the error type, the status code and the exception, and rejects with the error', async () => {
  // Arrange
  await using spans = traced();
  const failure = new APICallError({
    message: 'bad request',
    url: 'https://api.example/images',
    requestBodyValues: {},
    statusCode: 400,
    isRetryable: false,
  });

  // Act
  const rejection = await paint(painter({ failures: [failure] }), {
    tracer: spans.tracer,
  }).catch((error: unknown) => error);

  // Assert
  assert.equal(rejection, failure);
  const [span, ...rest] = spans.exporter.getFinishedSpans();
  assert.deepEqual(rest, []);
  assert.deepEqual(span?.status, {
    code: SpanStatusCode.ERROR,
    message: 'bad request',
  });
  assert.equal(span.attributes['error.type'], 'AI_APICallError');
  assert.equal(span.attributes['http.response.status_code'], 400);
  assert.deepEqual(
    span.events.map(({ name, attributes }) => [
      name,
      attributes?.['exception.message'],
    ]),
    [['exception', 'bad request']],
  );
});

test('each attempt of a retried call has its own span', async () => {
  // Arrange
  await using spans = traced();
  const failure = new APICallError({
    message: 'overloaded',
    url: 'https://api.example/images',
    requestBodyValues: {},
    statusCode: 503,
    isRetryable: true,
  });

  // Act
  await paint(
    painter({ failures: [failure] }),
    { tracer: spans.tracer },
    { maxRetries: 1 },
  );

  // Assert
  assert.deepEqual(
    spans.exporter
      .getFinishedSpans()
      .map(({ status, attributes }) => [
        status.code,
        attributes['http.response.status_code'],
      ]),
    [
      [SpanStatusCode.ERROR, 503],
      [SpanStatusCode.UNSET, undefined],
    ],
  );
});

void test.each(
  [
    { modelId: 'gpt-image-1', name: 'generate_content gpt-image-1' },
    { modelId: '', name: 'generate_content' },
  ],
  ({ modelId, name }) =>
    test(`a call of the model "${modelId}" gives one CLIENT span named "${name}" with the request and the response, and no prompt or output`, async () => {
      // Arrange
      await using spans = traced();

      // Act
      await paint(
        painter({ modelId }),
        { tracer: spans.tracer },
        { size: '1024x1024', aspectRatio: '1:1', seed: 42 },
      );

      // Assert
      assert.deepEqual(
        spans.exporter
          .getFinishedSpans()
          .map(({ name, kind, attributes, status }) => ({
            name,
            kind,
            attributes,
            status,
          })),
        [
          {
            name,
            kind: SpanKind.CLIENT,
            attributes: {
              'gen_ai.operation.name': 'generate_content',
              'gen_ai.provider.name': 'openai',
              'gen_ai.request.model': modelId,
              'gen_ai.output.type': 'image',
              'gen_ai.request.seed': 42,
              'gen_ai.request.image.size': '1024x1024',
              'gen_ai.request.image.aspect_ratio': '1:1',
              'gen_ai.response.model': `${modelId}-2025`,
              'gen_ai.usage.input_tokens': 5,
              'gen_ai.usage.output_tokens': 7,
              'gen_ai.response.image.count': 1,
            },
            status: { code: SpanStatusCode.UNSET },
          },
        ],
      );
    }),
);

test('a generateImage of 3 images through a model of 2 images per call gives a span for each model call, with its choice count when it is not 1', async () => {
  // Arrange
  await using spans = traced();

  // Act
  await paint(
    painter({ reportsUsage: false }),
    { tracer: spans.tracer },
    { n: 3 },
  );

  // Assert
  assert.deepEqual(
    spans.exporter
      .getFinishedSpans()
      .map(({ attributes }) => [
        attributes['gen_ai.request.choice.count'],
        attributes['gen_ai.response.image.count'],
        attributes['gen_ai.usage.input_tokens'],
      ])
      .toSorted(([, a], [, b]) => Number(a) - Number(b)),
    [
      [undefined, 1, undefined],
      [2, 2, undefined],
    ],
  );
});

void test.each(
  [
    {
      name: 'recordInputs',
      recordInputs: true,
      recordOutputs: false,
      input: true,
      output: false,
    },
    {
      name: 'recordOutputs',
      recordInputs: false,
      recordOutputs: true,
      input: false,
      output: true,
    },
    {
      name: 'both',
      recordInputs: true,
      recordOutputs: true,
      input: true,
      output: true,
    },
    {
      name: 'neither',
      recordInputs: false,
      recordOutputs: false,
      input: false,
      output: false,
    },
  ],
  ({ name, recordInputs, recordOutputs, input, output }) =>
    test(`with ${name} the span holds the messages asked for, and no image bytes`, async () => {
      // Arrange
      await using spans = traced();

      // Act
      await paint(painter(), {
        tracer: spans.tracer,
        recordInputs,
        recordOutputs,
      });

      // Assert
      const { attributes } = spans.exporter.getFinishedSpans()[0] ?? {};
      assert.deepEqual(
        [
          attributes?.['gen_ai.input.messages'],
          attributes?.['gen_ai.output.messages'],
        ],
        [
          input
            ? JSON.stringify([
                {
                  role: 'user',
                  parts: [
                    { type: 'text', content: 'a red cat' },
                    { type: 'blob', modality: 'image', mime_type: 'image/png' },
                  ],
                },
              ])
            : undefined,
          output
            ? JSON.stringify([
                {
                  role: 'assistant',
                  parts: [
                    {
                      type: 'blob',
                      modality: 'image',
                      mime_type: 'image/png',
                      size: 8,
                    },
                  ],
                },
              ])
            : undefined,
        ],
      );
    }),
);

test('the span of a call is a child of the active span, and the spans that the model call starts are its children', async () => {
  // Arrange
  await using spans = traced();
  const manager = new AsyncLocalStorageContextManager().enable();
  context.setGlobalContextManager(manager);
  try {
    // Act
    await spans.tracer.startActiveSpan('outer', async (outer) => {
      await paint(
        painter({
          during: () => spans.tracer.startSpan('http request').end(),
        }),
        { tracer: spans.tracer },
      );
      outer.end();
    });

    // Assert
    const byName = new Map(
      spans.exporter
        .getFinishedSpans()
        .map((span) => [span.name, span] as const),
    );
    const image = byName.get('generate_content gpt-image-1');
    assert.equal(
      image?.parentSpanContext?.spanId,
      byName.get('outer')?.spanContext().spanId,
    );
    assert.equal(
      byName.get('http request')?.parentSpanContext?.spanId,
      image?.spanContext().spanId,
    );
  } finally {
    context.disable();
  }
});

test('without a tracer the spans go to the global tracer provider under the tracer @zukhruf/model-middleware', async () => {
  // Arrange
  const exporter = new InMemorySpanExporter();
  const provider = new TracerProvider({
    spanProcessors: [new SimpleSpanProcessor({ exporter })],
  });
  trace.setGlobalTracerProvider(provider);
  try {
    // Act
    await paint(painter(), {});

    // Assert
    assert.deepEqual(
      exporter
        .getFinishedSpans()
        .map(({ name, instrumentationScope }) => [
          name,
          instrumentationScope.name,
        ]),
      [['generate_content gpt-image-1', '@zukhruf/model-middleware']],
    );
  } finally {
    trace.disable();
    await provider.shutdown();
  }
});
