import type {
  ImageModelV4Middleware,
  ImageModelV4Result,
  LanguageModelV4GenerateResult,
  LanguageModelV4Middleware,
  LanguageModelV4StreamPart,
  LanguageModelV4StreamResult,
  LanguageModelV4Usage,
  SpeechModelV4Result,
  TranscriptionModelV4Result,
} from '@ai-sdk/provider';

import { SingleFlight } from '@zukhruf/single-flight';
import { MemoryStore } from '@zukhruf/single-flight/memory';

import { imageKeyInput } from './image-cache.ts';
import { cacheKey } from './key.ts';
import type { SpeechModelMiddleware } from './speech.ts';
import { transcriptionKeyInput } from './transcription-cache.ts';
import type { TranscriptionModelMiddleware } from './transcription.ts';

// The key of a cache entry of format 1, so an equal call has one key in a
// cache and in a flight (docs/adr/0025).
const FORMAT = 1;

/** What the callers of one stream flight share: the result of `doStream`, and its stream as a broadcast. */
type SharedStream = Omit<LanguageModelV4StreamResult, 'stream'> & {
  readonly parts: Broadcast;
};

/**
 * Request coalescing: an equal call that comes while a call of the same model
 * runs shares that call, as `singleflight.Group` of Go's x/sync shares it, on
 * the `MemoryStore` of `@zukhruf/single-flight`. Two calls are equal when
 * their params are, apart from the abort signal and the headers: the key of
 * `cacheMiddleware`. The model gets the params of the first caller without a
 * signal, so a caller that aborts leaves alone and the call runs on for the
 * others, also when every caller has left.
 *
 * A joiner of a generate call gets the first caller's result with a usage of
 * zero tokens, so a sum over the callers is the usage of the model. Each
 * caller of a stream reads the whole stream from its first part, also when it
 * starts to read after another caller; only the first caller's `finish` part
 * holds the usage. A call that comes after the model gave its result or its
 * stream makes a new call (docs/adr/0025).
 */
export function coalescingMiddleware(): LanguageModelV4Middleware {
  const generates = flightsByModel<object, LanguageModelV4GenerateResult>();
  const streams = flightsByModel<object, SharedStream>();
  return {
    specificationVersion: 'v4',
    async wrapGenerate({ params, model }) {
      const { abortSignal, ...unsignaled } = params;
      const { headers, ...input } = unsignaled;
      const { value, joined } = await generates(model).run(
        cacheKey('generate', FORMAT, model, input),
        async () => await model.doGenerate(unsignaled),
        { signal: abortSignal },
      );
      return joined ? { ...value, usage: noUsage() } : value;
    },
    async wrapStream({ params, model }) {
      const { abortSignal, ...unsignaled } = params;
      const { headers, ...input } = unsignaled;
      const {
        value: { parts, ...result },
        joined,
      } = await streams(model).run(
        cacheKey('stream', FORMAT, model, input),
        async () => {
          const { stream, ...started } = await model.doStream(unsignaled);
          return { ...started, parts: new Broadcast(stream, model) };
        },
        { signal: abortSignal },
      );
      return {
        ...result,
        stream: parts.subscribe().pipeThrough(
          new TransformStream<
            LanguageModelV4StreamPart,
            LanguageModelV4StreamPart
          >({
            transform(part, controller) {
              controller.enqueue(
                joined && part.type === 'finish'
                  ? { ...part, usage: noUsage() }
                  : part,
              );
            },
          }),
          // The caller's own signal ends only its own stream, with its reason.
          abortSignal === undefined ? {} : { signal: abortSignal },
        ),
      };
    },
  };
}

/**
 * Request coalescing for `wrapImageModel` of the AI SDK, as
 * `coalescingMiddleware` does it for a generate call. An input image or mask
 * is keyed by the sha256 of its bytes, as `imageCacheMiddleware` keys it. A
 * joiner reports zero tokens when the result reports a usage.
 */
export function imageCoalescingMiddleware(): ImageModelV4Middleware {
  const flights = flightsByModel<object, ImageModelV4Result>();
  return {
    specificationVersion: 'v4',
    async wrapGenerate({ params, model }) {
      const { abortSignal, ...unsignaled } = params;
      const { headers, ...input } = unsignaled;
      const { value, joined } = await flights(model).run(
        cacheKey('image', FORMAT, model, imageKeyInput(input)),
        async () => await model.doGenerate(unsignaled),
        { signal: abortSignal },
      );
      if (!joined || value.usage === undefined) return value;
      return {
        ...value,
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      };
    },
  };
}

/**
 * Request coalescing for `wrapSpeechModel`, as `coalescingMiddleware` does it
 * for a generate call. A joiner's result has no usage: a speech usage is the
 * provider's own JSON, which has no count to set to zero.
 */
export function speechCoalescingMiddleware(): SpeechModelMiddleware {
  const flights = flightsByModel<object, SpeechModelV4Result>();
  return {
    specificationVersion: 'v4',
    async wrapGenerate({ params, model }) {
      const { abortSignal, ...unsignaled } = params;
      const { headers, ...input } = unsignaled;
      const { value, joined } = await flights(model).run(
        cacheKey('speech', FORMAT, model, input),
        async () => await model.doGenerate(unsignaled),
        { signal: abortSignal },
      );
      return joined ? withoutUsage(value) : value;
    },
  };
}

/**
 * Request coalescing for `wrapTranscriptionModel`, as `coalescingMiddleware`
 * does it for a generate call. The audio is keyed by the sha256 of its bytes,
 * as `transcriptionCacheMiddleware` keys it. A joiner's result has no usage,
 * as for a speech model.
 */
export function transcriptionCoalescingMiddleware(): TranscriptionModelMiddleware {
  const flights = flightsByModel<object, TranscriptionModelV4Result>();
  return {
    specificationVersion: 'v4',
    async wrapGenerate({ params, model }) {
      const { abortSignal, ...unsignaled } = params;
      const { headers, ...input } = unsignaled;
      const { value, joined } = await flights(model).run(
        cacheKey('transcription', FORMAT, model, transcriptionKeyInput(input)),
        async () => await model.doGenerate(unsignaled),
        { signal: abortSignal },
      );
      return joined ? withoutUsage(value) : value;
    },
  };
}

/**
 * One stream that each caller of a flight reads whole, from its first part,
 * on the native `tee` of a stream. Each `subscribe` tees the rest, a branch
 * that nobody reads and so keeps every part that came; a caller that starts
 * to read late still gets the first part. A tee reads its source as fast as
 * its fastest branch, and each branch queues the parts that its reader has
 * not read yet.
 *
 * The rest is cancelled in the next macrotask. Every caller of the flight has
 * subscribed by then: the leader and each joiner subscribe in the microtasks
 * after the flight lands. A tee cancels its source when every branch is
 * cancelled, so the model's stream stops once every caller has cancelled its
 * own, or at once when no caller is left, and no part is kept for a caller
 * that cannot come.
 *
 * No caller awaits the cancel of the rest. It rejects when the model stream's
 * own cancel fails, and that failure is a `CoalescingWarning`, not an
 * unhandled rejection, which would end the process (docs/adr/0025).
 */
class Broadcast {
  #rest: ReadableStream<LanguageModelV4StreamPart>;

  constructor(
    stream: ReadableStream<LanguageModelV4StreamPart>,
    model: { readonly provider: string; readonly modelId: string },
  ) {
    this.#rest = stream;
    setImmediate(() => {
      this.#rest.cancel().catch((failure: unknown) => {
        process.emitWarning(new CoalescingWarning(failure, model));
      });
    });
  }

  /** A stream of every part, from the first. */
  subscribe(): ReadableStream<LanguageModelV4StreamPart> {
    const [branch, rest] = this.#rest.tee();
    this.#rest = rest;
    return branch;
  }
}

/**
 * The flights of each model, so the calls to two models never share a call,
 * even when one middleware wraps both.
 */
function flightsByModel<Model extends object, Result>(): (
  model: Model,
) => SingleFlight<Result> {
  const flights = new WeakMap<Model, SingleFlight<Result>>();
  return (model) => {
    const existing = flights.get(model);
    if (existing !== undefined) return existing;
    const created = new SingleFlight(new MemoryStore<Result>());
    flights.set(model, created);
    return created;
  };
}

/** The usage of a joiner of a language call: the model used its tokens for the first caller. */
function noUsage(): LanguageModelV4Usage {
  return {
    inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 0, text: 0, reasoning: 0 },
  };
}

function withoutUsage<Result extends { readonly usage?: unknown }>(
  result: Result,
): Omit<Result, 'usage'> {
  const { usage, ...rest } = result;
  return rest;
}

/** Every caller of a shared stream has left, and the cancel of the model's stream failed. */
export class CoalescingWarning extends Error {
  readonly code = 'ZUKHRUF_MODEL_MIDDLEWARE_STREAM_CANCEL_FAILED';
  readonly detail: string;

  constructor(
    failure: unknown,
    {
      provider,
      modelId,
    }: { readonly provider: string; readonly modelId: string },
  ) {
    super(
      `The cancel of a shared model stream failed after every caller left: ${Error.isError(failure) ? failure.message : String(failure)}`,
      { cause: failure },
    );
    this.name = 'CoalescingWarning';
    this.detail = `model: ${provider}/${modelId}`;
  }
}
