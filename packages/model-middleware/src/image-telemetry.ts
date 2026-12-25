import type {
  ImageModelV4CallOptions,
  ImageModelV4Middleware,
  ImageModelV4Result,
} from '@ai-sdk/provider';
import {
  convertBase64ToUint8Array,
  detectMediaType,
} from '@ai-sdk/provider-utils';
import type { Telemetry, TelemetryOptions } from 'ai';

/** What the end event and a span give of a generated image: never its bytes. */
export type ImageMetadata = {
  readonly byteLength: number;
  /** The media type that `generateImage` gives the image: from its bytes, or `image/png`. */
  readonly mediaType: string;
};

/** The size and the media type of each image of a result, as `generateImage` detects them. */
export function imageMetadata(
  images: ImageModelV4Result['images'],
): ImageMetadata[] {
  return images.map((image) => ({
    byteLength: (typeof image === 'string'
      ? convertBase64ToUint8Array(image)
      : image
    ).byteLength,
    mediaType:
      detectMediaType({ data: image, topLevelType: 'image' }) ?? 'image/png',
  }));
}

/** The fields that the start and the end event of one image model call share. */
export type ImageModelCallEventBase = {
  /** A new id for each model call: each attempt and each `maxImagesPerCall` chunk of `generateImage` has its own. */
  readonly callId: string;
  /** The inner model call, as `ai.embed.doEmbed` is the inner call of `embed`. */
  readonly operationId: 'ai.generateImage.doGenerate';
  readonly provider: string;
  readonly modelId: string;
  readonly functionId: string | undefined;
  readonly recordInputs: boolean;
  readonly recordOutputs: boolean;
};

/** An input image of the call, without its bytes. */
export type ImageModelCallFile =
  | { readonly type: 'file'; readonly mediaType: string }
  | { readonly type: 'url'; readonly url: string };

/**
 * The event of `onImageModelCallStart`, before the model is called, in the
 * shape of the AI SDK's `GenerateSpeechStartEvent`.
 */
export type ImageModelCallStartEvent = ImageModelCallEventBase & {
  /** `undefined` when `recordInputs` is `false`. */
  readonly prompt: string | undefined;
  readonly n: number;
  readonly size: ImageModelV4CallOptions['size'];
  readonly aspectRatio: ImageModelV4CallOptions['aspectRatio'];
  readonly seed: number | undefined;
  /** The input images, without their bytes; empty when `recordInputs` is `false`. */
  readonly files: readonly ImageModelCallFile[];
  /** Whether the call has a mask. */
  readonly mask: boolean;
  readonly headers: ImageModelV4CallOptions['headers'];
  /** `{}` when `recordInputs` is `false`. */
  readonly providerOptions: ImageModelV4CallOptions['providerOptions'];
};

/**
 * The event of `onImageModelCallEnd`, after the model answered, in the shape
 * of the AI SDK's `GenerateSpeechEndEvent`: the images as metadata, never
 * their bytes, as speech gives its audio.
 */
export type ImageModelCallEndEvent = ImageModelCallEventBase & {
  readonly images: readonly ImageMetadata[];
  readonly usage: ImageModelV4Result['usage'];
  readonly warnings: ImageModelV4Result['warnings'];
  /** `undefined` when `recordInputs` or `recordOutputs` is `false`. */
  readonly providerMetadata: ImageModelV4Result['providerMetadata'];
  readonly response: ImageModelV4Result['response'];
};

/**
 * The image hooks of a telemetry integration. The AI SDK traces no image call
 * (vercel/ai #4704), so these are new hooks beside its own; a host adds them
 * to the integration that it gives `generateText`, which ignores them.
 * `onError` is the AI SDK's own and gets `{ callId, error }`.
 */
export type ImageTelemetry = Pick<Telemetry, 'onError'> & {
  onImageModelCallStart?(
    event: ImageModelCallStartEvent,
  ): PromiseLike<void> | void;
  onImageModelCallEnd?(event: ImageModelCallEndEvent): PromiseLike<void> | void;
};

/** The options of `imageTelemetryMiddleware`: the AI SDK's own telemetry options, and the integrations to call. */
export type ImageTelemetryOptions = Pick<
  TelemetryOptions,
  'isEnabled' | 'recordInputs' | 'recordOutputs' | 'functionId'
> & {
  readonly integrations: ImageTelemetry | readonly ImageTelemetry[];
};

/**
 * Calls the image hooks of the host's integrations around each image model
 * call, as the AI SDK calls its own hooks around a speech call (ADR 0026):
 * `onImageModelCallStart` before the call, `onImageModelCallEnd` after its
 * answer, and `onError` with `{ callId, error }` when it rejects. The hooks of
 * all integrations run at once and are awaited; one that throws is ignored.
 * Inputs and outputs are recorded unless `recordInputs` or `recordOutputs` is
 * `false`, which blank them as the AI SDK's telemetry does.
 */
export function imageTelemetryMiddleware({
  isEnabled,
  recordInputs = true,
  recordOutputs = true,
  functionId,
  integrations,
}: ImageTelemetryOptions): ImageModelV4Middleware {
  if (isEnabled === false) return { specificationVersion: 'v4' };
  const all = [integrations].flat();
  const each = async (
    call: (integration: ImageTelemetry) => PromiseLike<void> | void,
  ): Promise<void> => {
    await Promise.allSettled(
      all.map(async (integration) => {
        await call(integration);
      }),
    );
  };
  const recordsAll = recordInputs && recordOutputs;
  return {
    specificationVersion: 'v4',
    wrapGenerate: async ({ doGenerate, params, model }) => {
      const base: ImageModelCallEventBase = {
        callId: crypto.randomUUID(),
        operationId: 'ai.generateImage.doGenerate',
        provider: model.provider,
        modelId: model.modelId,
        functionId,
        recordInputs,
        recordOutputs,
      };
      const start: ImageModelCallStartEvent = {
        ...base,
        prompt: recordInputs ? params.prompt : undefined,
        n: params.n,
        size: params.size,
        aspectRatio: params.aspectRatio,
        seed: params.seed,
        files: recordInputs
          ? (params.files ?? []).map((file) =>
              file.type === 'file'
                ? { type: 'file', mediaType: file.mediaType }
                : { type: 'url', url: file.url },
            )
          : [],
        mask: params.mask !== undefined,
        headers: params.headers,
        providerOptions: recordInputs ? params.providerOptions : {},
      };
      await each((integration) => integration.onImageModelCallStart?.(start));
      let result: ImageModelV4Result;
      try {
        result = await doGenerate();
      } catch (error) {
        const event = {
          callId: base.callId,
          error: recordsAll ? error : new Error('AI SDK operation failed'),
        };
        await each((integration) => integration.onError?.(event));
        throw error;
      }
      const end: ImageModelCallEndEvent = {
        ...base,
        images: imageMetadata(result.images),
        usage: result.usage,
        warnings: result.warnings,
        providerMetadata: recordsAll ? result.providerMetadata : undefined,
        response: result.response,
      };
      await each((integration) => integration.onImageModelCallEnd?.(end));
      return result;
    },
  };
}
