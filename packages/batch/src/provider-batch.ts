import { hash } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import {
  type Experimental_BatchProvider,
  type Experimental_BatchReference,
  experimental_getBatchResults as getBatchResults,
  experimental_getBatchStatus as getBatchStatus,
  experimental_startBatch as startBatch,
} from 'ai';
import { z } from 'zod';

import { type Clock, poll } from '@zukhruf/async';

import { BatchDefaults } from './batch-defaults.ts';
import { BatchMismatchError } from './batch-mismatch-error.ts';
import { BatchPrices, noUsage } from './batch-prices.ts';
import type {
  Batch,
  BatchOptions,
  BatchResult,
  ModelRequest,
  ProviderOptions,
} from './batch.ts';

// Sends the requests through the provider's batch API (Anthropic's Message
// Batches, OpenAI's Batch API) at its batch price, waits until the batch
// ends, and gives its results. The running batch is saved to reference, with
// the SHA-256 of its requests (the batch's model and provider options filled
// in) and output, so a rerun after a crash reattaches to it and pays nothing
// twice; the file is deleted once every result was read. provider is always
// given: startBatch with no provider sends to the Vercel AI Gateway. It is
// the batch API (anthropic.experimental_batch()), whose provider id names
// the provider that a result is priced for.
export class ProviderBatch implements Batch {
  readonly #provider: BatchApi;
  readonly #defaults: BatchDefaults;
  readonly #prices = new BatchPrices({ processing: 'batch' });
  readonly #reference: string;
  readonly #interval: number;
  readonly #clock: Clock;

  constructor({
    provider,
    reference,
    interval,
    clock,
    ...defaults
  }: {
    readonly provider: BatchApi;
    readonly model: string;
    readonly providerOptions?: ProviderOptions;
    readonly reference: string;
    readonly interval: number;
    readonly clock: Clock;
  }) {
    this.#provider = provider;
    this.#defaults = new BatchDefaults(defaults);
    this.#reference = reference;
    this.#interval = interval;
    this.#clock = clock;
  }

  async *send({
    requests,
    output,
    signal,
  }: BatchOptions): AsyncIterable<BatchResult> {
    // startBatch refuses an empty list, and an empty send has nothing to pay
    // for or to resume, so it touches neither the provider nor the file.
    if (requests.length === 0) return;
    const provider = this.#provider;
    const filled = requests.map((request) => this.#defaults.request(request));
    // The lookup of each model's price at zero usage is the real lookup and
    // costs nothing; the batch is what costs. So a model with no price stops
    // the send before a batch starts or a file is written.
    for (const model of new Set(filled.map(({ model }) => model)))
      this.#prices.cost({ provider: provider.provider, model, usage: noUsage });
    const models = new Map(filled.map(({ id, model }) => [id, model]));
    // The AI SDK names the signal `abortSignal`.
    const abort = signal === undefined ? {} : { abortSignal: signal };
    const batch = await this.#start({ requests: filled, output, signal });
    await poll(
      async () => {
        const { status } = await getBatchStatus({ provider, batch, ...abort });
        return status === 'pending' ? undefined : status;
      },
      { interval: this.#interval, signal, clock: this.#clock },
    );
    for await (const result of getBatchResults({
      provider,
      batch,
      output,
      ...abort,
    })) {
      // Only text requests were sent, so no other item comes back.
      if (result.type !== 'text')
        throw new TypeError(
          `Batch ${batch.id} gave a ${result.type} result for request ${result.id}`,
        );
      if (result.status !== 'succeeded') {
        yield result;
        continue;
      }
      const model = models.get(result.id);
      // The saved batch's sha256 is the one of these requests, so each result
      // answers one of them.
      if (model === undefined)
        throw new TypeError(
          `Batch ${batch.id} gave a result for ${result.id}, which it was not sent`,
        );
      yield {
        ...result,
        cost: this.#prices.cost({
          provider: provider.provider,
          model,
          usage: result.usage,
        }),
      };
    }
    await rm(this.#reference);
  }

  // The saved batch of these requests, or a new batch, saved before its first
  // wait.
  async #start({
    requests,
    output,
    signal,
  }: {
    readonly requests: readonly ModelRequest[];
    readonly output: BatchOptions['output'];
    readonly signal: AbortSignal | undefined;
  }): Promise<Experimental_BatchReference> {
    const sha256 = hash(
      'sha256',
      JSON.stringify({
        requests,
        format: await output.responseFormat,
      }),
    );
    const saved = await this.#saved();
    if (saved !== undefined) {
      if (saved.sha256 !== sha256)
        throw new BatchMismatchError(this.#reference);
      return saved.batch;
    }
    const { version, id, provider } = await startBatch({
      provider: this.#provider,
      requests,
      output,
      ...(signal === undefined ? {} : { abortSignal: signal }),
    });
    const batch = { version, id, provider };
    await mkdir(dirname(this.#reference), { recursive: true });
    await writeFile(
      this.#reference,
      `${JSON.stringify({ batch, sha256 }, undefined, 2)}\n`,
    );
    return batch;
  }

  async #saved(): Promise<z.infer<typeof saved> | undefined> {
    try {
      return saved.parse(JSON.parse(await readFile(this.#reference, 'utf8')));
    } catch (error) {
      if (Error.isError(error) && 'code' in error && error.code === 'ENOENT')
        return undefined;
      throw error;
    }
  }
}

// The batch API of a provider, as anthropic.experimental_batch() gives it,
// and not the provider whose batch API startBatch would look up.
type BatchApi = Extract<Experimental_BatchProvider, { doStartBatch: unknown }>;

const saved = z.object({
  batch: z.object({
    version: z.literal(2),
    id: z.string(),
    provider: z.string(),
  }),
  sha256: z.string(),
});
