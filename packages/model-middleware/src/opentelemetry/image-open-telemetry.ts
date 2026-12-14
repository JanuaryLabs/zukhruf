import { APICallError, type ImageModelV4Middleware } from '@ai-sdk/provider';
import {
  type Attributes,
  SpanKind,
  SpanStatusCode,
  type Tracer,
  trace,
} from '@opentelemetry/api';

import { imageMetadata } from '../image-telemetry.ts';

/**
 * The `gen_ai.provider.name` of an AI SDK provider id, so `openai.image` is
 * `openai`. Copied from `mapProviderName` of `@ai-sdk/otel` 1.0.196
 * (`dist/index.js:120`), which does not export it.
 */
function providerName(provider: string): string {
  const lower = provider.toLowerCase();
  for (const [prefix, mapped] of [
    ['google.vertex', 'gcp.vertex_ai'],
    ['google.generative-ai', 'gcp.gemini'],
    ['google-vertex', 'gcp.vertex_ai'],
    ['amazon-bedrock', 'aws.bedrock'],
    ['azure-openai', 'azure.ai.openai'],
    ['anthropic', 'anthropic'],
    ['openai', 'openai'],
    ['azure', 'azure.ai.inference'],
    ['google', 'gcp.gemini'],
    ['mistral', 'mistral_ai'],
    ['cohere', 'cohere'],
    ['bedrock', 'aws.bedrock'],
    ['groq', 'groq'],
    ['deepseek', 'deepseek'],
    ['perplexity', 'perplexity'],
    ['xai', 'x_ai'],
  ] as const)
    if (
      lower === prefix ||
      lower.startsWith(`${prefix}.`) ||
      lower.startsWith(`${prefix}-`)
    )
      return mapped;
  return provider;
}

/** The options of `imageOpenTelemetryMiddleware`. */
export type ImageOpenTelemetryOptions = {
  /** The tracer of the spans; by default the global tracer provider's `@zukhruf/model-middleware` tracer. */
  readonly tracer?: Tracer;
  /** Writes the prompt and the input images' media types as `gen_ai.input.messages`. Off by default, as the GenAI semantic conventions ask. */
  readonly recordInputs?: boolean;
  /** Writes the output images' media types and sizes, never their bytes, as `gen_ai.output.messages`. Off by default. */
  readonly recordOutputs?: boolean;
};

/**
 * Writes one `generate_content {model}` CLIENT span for each image model
 * call, after the OpenTelemetry GenAI semantic conventions and .NET's
 * `OpenTelemetryImageGenerator` (ADR 0026). The call runs in the span's
 * context, so the spans of its HTTP request are its children.
 */
export function imageOpenTelemetryMiddleware({
  tracer = trace.getTracer('@zukhruf/model-middleware'),
  recordInputs = false,
  recordOutputs = false,
}: ImageOpenTelemetryOptions = {}): ImageModelV4Middleware {
  return {
    specificationVersion: 'v4',
    wrapGenerate: ({ doGenerate, params, model }) => {
      const attributes: Attributes = {
        'gen_ai.operation.name': 'generate_content',
        'gen_ai.provider.name': providerName(model.provider),
        'gen_ai.request.model': model.modelId,
        'gen_ai.output.type': 'image',
        'gen_ai.request.choice.count': params.n === 1 ? undefined : params.n,
        'gen_ai.request.seed': params.seed,
        'gen_ai.request.image.size': params.size,
        'gen_ai.request.image.aspect_ratio': params.aspectRatio,
        'gen_ai.input.messages': recordInputs
          ? JSON.stringify([
              {
                role: 'user',
                parts: [
                  ...(params.prompt === undefined
                    ? []
                    : [{ type: 'text', content: params.prompt }]),
                  ...(params.files ?? []).map((file) =>
                    file.type === 'file'
                      ? {
                          type: 'blob',
                          modality: 'image',
                          mime_type: file.mediaType,
                        }
                      : { type: 'uri', modality: 'image', uri: file.url },
                  ),
                ],
              },
            ])
          : undefined,
      };
      return tracer.startActiveSpan(
        model.modelId === ''
          ? 'generate_content'
          : `generate_content ${model.modelId}`,
        { kind: SpanKind.CLIENT, attributes },
        async (span) => {
          try {
            const result = await doGenerate();
            const images = imageMetadata(result.images);
            span.setAttributes({
              'gen_ai.response.model': result.response.modelId,
              'gen_ai.usage.input_tokens': result.usage?.inputTokens,
              'gen_ai.usage.output_tokens': result.usage?.outputTokens,
              'gen_ai.response.image.count': images.length,
              'gen_ai.output.messages': recordOutputs
                ? JSON.stringify([
                    {
                      role: 'assistant',
                      parts: images.map(({ byteLength, mediaType }) => ({
                        type: 'blob',
                        modality: 'image',
                        mime_type: mediaType,
                        size: byteLength,
                      })),
                    },
                  ])
                : undefined,
            });
            return result;
          } catch (error) {
            const message = Error.isError(error)
              ? error.message
              : String(error);
            span.setAttributes({
              'error.type': Error.isError(error) ? error.name : '_OTHER',
              'http.response.status_code': APICallError.isInstance(error)
                ? error.statusCode
                : undefined,
            });
            span.recordException(Error.isError(error) ? error : message);
            span.setStatus({ code: SpanStatusCode.ERROR, message });
            throw error;
          } finally {
            span.end();
          }
        },
      );
    },
  };
}
