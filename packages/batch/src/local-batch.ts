import { AISDKError } from 'ai';

import { Cond, ErrGroup, Latch, untilAborted } from '@zukhruf/async';

import { BatchDefaults } from './batch-defaults.ts';
import {
  type PricedRequest,
  countedEstimate,
  freeEstimate,
} from './batch-estimates.ts';
import type {
  Batch,
  BatchEstimate,
  BatchOptions,
  BatchResult,
  LanguageModelProvider,
  ModelRequest,
  ProviderOptions,
  TokenCounter,
} from './batch.ts';
import { leaving } from './leaving.ts';
import { LocalCall } from './local-call.ts';
import { ModelPrices, noUsage } from './model-prices.ts';

// What comes to the reader of a send: the result of a call, which holds its
// place until it is read, or the end of all calls.
type Arrival =
  { readonly result: BatchResult; readonly read: Latch } | 'settled';

// The default of generateText, in prepareRetries of the ai package, which does
// not export it.
const sdkMaxRetries = 2;

// Sends each request as its own generateText call through the provider, at
// most concurrency at once, for a provider that has no batch API
// (OpenRouter): full price, no wait. Each result comes as soon as its call
// ends, in the shape a provider batch gives it, with its cost at the standard
// price or its costError, so either batch replaces the other. A request with no
// model or providerOptions takes the batch's, as in a provider batch. An AI SDK
// error of one call is that request's failed result. A missing or refused key,
// which would fail every request in turn, stops the batch, and so does any other
// error, such as an UnknownPriceError for a model that genai-prices has no price
// for. It leaves as every error of the package does (ADR 0015). Every answer
// that waits is read before that error, and the reader's pace holds the calls
// back (ADR 0017). counter, when given, counts the requests for an estimate
// before a send (ADR 0010), and C is its type, as in a Route. maxRetries is
// here and not in a Route, because a provider's batch API waits for capacity
// itself. A caller that records what a local batch sends reads its model,
// providerOptions, counter, concurrency and maxRetries from it (ADR 0018).
export class LocalBatch<
  C extends TokenCounter | undefined = TokenCounter | undefined,
> implements Batch {
  readonly model: string;
  readonly providerOptions: ProviderOptions | undefined;
  readonly counter: C;
  readonly concurrency: number;
  readonly maxRetries: number;
  readonly #provider: LanguageModelProvider;
  readonly #defaults: BatchDefaults;
  readonly #prices = new ModelPrices({});

  // Only a C with undefined in it lets the counter be left out, so no
  // LocalBatch says that it counts and has none.
  constructor(
    options: {
      readonly provider: LanguageModelProvider;
      readonly model: string;
      readonly providerOptions?: ProviderOptions;
      readonly concurrency: number;
      readonly maxRetries?: number;
    } & (undefined extends C
      ? { readonly counter?: C }
      : { readonly counter: C }),
  );
  constructor({
    provider,
    counter,
    model,
    providerOptions,
    concurrency,
    maxRetries = sdkMaxRetries,
  }: {
    readonly provider: LanguageModelProvider;
    readonly counter: C;
    readonly model: string;
    readonly providerOptions?: ProviderOptions;
    readonly concurrency: number;
    readonly maxRetries?: number;
  }) {
    this.model = model;
    this.providerOptions = providerOptions;
    this.counter = counter;
    this.concurrency = concurrency;
    this.maxRetries = maxRetries;
    this.#provider = provider;
    this.#defaults = new BatchDefaults({
      model,
      ...(providerOptions === undefined ? {} : { providerOptions }),
    });
  }

  // The calls start at the first read. Each one keeps its place until the reader
  // asks for the result after its own, so at most concurrency requests are in
  // flight or not yet read (ADR 0017).
  async *send({
    requests,
    output,
    signal,
  }: BatchOptions): AsyncIterable<BatchResult> {
    // The AI SDK refuses such a number with an AISDKError in each call, which
    // would make every request a failed result.
    if (!(Number.isInteger(this.maxRetries) && this.maxRetries >= 0))
      throw new RangeError(
        `maxRetries must be an integer of 0 or more, not ${this.maxRetries}`,
      );
    const left = new AbortController();
    const arrivals: Arrival[] = [];
    const arrived = new Cond();
    const arrive = (arrival: Arrival) => {
      arrivals.push(arrival);
      arrived.broadcast();
    };
    const calls = ErrGroup.map(
      requests,
      {
        limit: this.concurrency,
        signal:
          signal === undefined
            ? left.signal
            : AbortSignal.any([signal, left.signal]),
      },
      async (request, groupSignal) => {
        const call = new LocalCall({
          provider: this.#provider,
          prices: this.#prices,
          request: this.#defaults.request(request),
          output,
          maxRetries: this.maxRetries,
          signal: groupSignal,
        });
        const result = await call.result();
        const read = new Latch();
        arrive({ result, read });
        // A stop ends the wait, and the answer stays in arrivals to be read.
        await untilAborted(read.wait(), groupSignal);
      },
    );
    // The group settles once every call has, so its end arrives after the last
    // answer, and the reader gets each paid answer before the error.
    void Promise.allSettled([calls]).then(() => arrive('settled'));
    try {
      for (;;) {
        const arrival = arrivals.shift();
        if (arrival === undefined) await arrived.wait({ signal: undefined });
        else if (arrival === 'settled') break;
        else {
          yield arrival.result;
          arrival.read.open();
        }
      }
    } finally {
      left.abort();
      // Waits for the calls in flight. A reader that breaks also gets a defect or
      // the caller's abort; its own leave is no failure.
      await calls.catch((error: unknown) => {
        if (error !== left.signal.reason) throw leaving(error, signal);
      });
    }
  }

  // What send would pay for the same options, before it pays (ADR 0010): the
  // same filled requests and price lookup as each call, then their count. A
  // local batch saves no state, so it never resumes.
  async estimate({
    requests,
    output,
    signal,
  }: BatchOptions): Promise<BatchEstimate> {
    // An empty send makes no call (ADR 0008).
    if (requests.length === 0)
      return freeEstimate({ requests: 0, attempts: 0 });
    const priced = requests.flatMap((request) =>
      this.#priced(this.#defaults.request(request)),
    );
    if (this.counter === undefined)
      return { status: 'uncounted', requests: requests.length, attempts: 1 };
    return countedEstimate({
      counter: this.counter,
      prices: this.#prices,
      requests: requests.length,
      priced,
      output,
      signal,
    });
  }

  // The request with the price of its language model, looked up at zero usage
  // as LocalCall does before its call. A model that the provider does not
  // have (NoSuchModelError) is a failed result of send, which costs nothing
  // (ADR 0003), so it is not priced.
  #priced(request: ModelRequest): readonly PricedRequest[] {
    let model: ReturnType<LanguageModelProvider['languageModel']>;
    try {
      model = this.#provider.languageModel(request.model);
    } catch (error) {
      if (!AISDKError.isInstance(error)) throw error;
      return [];
    }
    this.#prices.cost({
      provider: model.provider,
      model: model.modelId,
      usage: noUsage,
    });
    return [{ request, provider: model.provider, model: model.modelId }];
  }
}
