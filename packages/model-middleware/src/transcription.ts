import type {
  TranscriptionModelV4,
  TranscriptionModelV4CallOptions,
  TranscriptionModelV4Result,
} from '@ai-sdk/provider';

import {
  type AtLeastOne,
  mergeObjects,
  overrideObjects,
} from './merge-objects.ts';
import { type WrapOptions, wrapModel } from './wrap.ts';

/**
 * A middleware of a transcription model, member for member as
 * `ImageModelV4Middleware` of `@ai-sdk/provider`. The AI SDK has none for a
 * transcription model (docs/adr/0013).
 */
export type TranscriptionModelMiddleware = {
  readonly specificationVersion: 'v4';
  /** Overrides the provider of the wrapped model. */
  overrideProvider?: (options: { model: TranscriptionModelV4 }) => string;
  /** Overrides the model id of the wrapped model. */
  overrideModelId?: (options: { model: TranscriptionModelV4 }) => string;
  /** Transforms the params before they reach the next middleware or the model. */
  transformParams?: (options: {
    params: TranscriptionModelV4CallOptions;
    model: TranscriptionModelV4;
  }) => PromiseLike<TranscriptionModelV4CallOptions>;
  /** Wraps the generate call. `params` are the transformed params. */
  wrapGenerate?: (options: {
    doGenerate: () => PromiseLike<TranscriptionModelV4Result>;
    params: TranscriptionModelV4CallOptions;
    model: TranscriptionModelV4;
  }) => PromiseLike<TranscriptionModelV4Result>;
};

/**
 * Wraps a transcription model with middleware, as `wrapImageModel` of the AI
 * SDK wraps an image model: the first middleware transforms the params first,
 * and the last one sits next to the model.
 *
 * A middleware sees the `doGenerate` call only. A layer whose middleware
 * transforms the params or wraps the call leaves out `doGenerateFromUrl`, so
 * `transcribe` downloads the audio of a URL and calls `doGenerate`
 * (`transcription-model-v4.ts`: "fall back to downloading it locally and
 * calling `doGenerate`"), and leaves out `doStream`, so `streamTranscription`
 * refuses the model instead of streaming past the middleware. A layer that
 * only names the model keeps both (docs/adr/0013).
 */
export function wrapTranscriptionModel(
  options: WrapOptions<TranscriptionModelV4, TranscriptionModelMiddleware>,
): TranscriptionModelV4 {
  return wrapModel(
    options,
    (inner, { transformParams, wrapGenerate }, name) => {
      const doGenerate: TranscriptionModelV4['doGenerate'] = async (params) => {
        const transformed =
          transformParams === undefined
            ? params
            : await transformParams({ params, model: inner });
        const generate = () => inner.doGenerate(transformed);
        return wrapGenerate === undefined
          ? await generate()
          : await wrapGenerate({
              doGenerate: generate,
              params: transformed,
              model: inner,
            });
      };
      if (transformParams !== undefined || wrapGenerate !== undefined)
        return { ...name, doGenerate };
      const { doGenerateFromUrl, doStream } = inner;
      return {
        ...name,
        doGenerate,
        ...(doGenerateFromUrl !== undefined && {
          doGenerateFromUrl: (params) => doGenerateFromUrl.call(inner, params),
        }),
        ...(doStream !== undefined && {
          doStream: (params) => doStream.call(inner, params),
        }),
      };
    },
  );
}

/**
 * Gives each call the settings that it does not set, as
 * `defaultSettingsMiddleware` of the AI SDK does for a language model.
 */
export function defaultTranscriptionSettingsMiddleware({
  settings,
}: {
  readonly settings: Partial<
    Pick<
      TranscriptionModelV4CallOptions,
      'timestampGranularities' | 'headers' | 'providerOptions'
    >
  >;
}): TranscriptionModelMiddleware {
  return {
    specificationVersion: 'v4',
    transformParams: async ({ params }) => mergeObjects(settings, params),
  };
}

/**
 * Gives each call the settings over its own, as `overrideSettingsMiddleware`
 * does for a language model (docs/adr/0029).
 */
export function overrideTranscriptionSettingsMiddleware({
  settings,
}: {
  readonly settings: AtLeastOne<
    Pick<
      TranscriptionModelV4CallOptions,
      'timestampGranularities' | 'headers' | 'providerOptions'
    >
  >;
}): TranscriptionModelMiddleware {
  return {
    specificationVersion: 'v4',
    transformParams: async ({ params }) => overrideObjects(params, settings),
  };
}
