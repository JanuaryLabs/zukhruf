import { createAnthropic } from '@ai-sdk/anthropic';
import {
  createJsonErrorResponseHandler,
  createJsonResponseHandler,
  postToApi,
} from '@ai-sdk/provider-utils';
import { experimental_startBatch as startBatch } from 'ai';
import { z } from 'zod';

import { ErrGroup } from '@zukhruf/async';

import type { TokenCount, TokenCounter } from '../batch.ts';
import { errors } from '../errors.ts';
import type { BatchApi } from '../route.ts';

// Counts each request through Anthropic's free count endpoint
// (POST /v1/messages/count_tokens), with the body that a Message Batch sends
// for it (ADR 0010). The AI SDK has no count API (vercel/ai#19376), so the
// counter runs the same startBatch that ProviderBatch runs, through a batch
// API of its own. That one starts each request as a batch of one, whose fetch
// keeps the body and stops the call before anything is sent, because the body
// of a large send is longer than a JavaScript string can be (ADR 0013).
// apiKey and baseURL are createAnthropic's: with no apiKey, the provider
// reads ANTHROPIC_API_KEY, and baseURL is Anthropic's API by default.
export class AnthropicTokenCounter implements TokenCounter {
  readonly #apiKey: string | undefined;
  readonly #baseURL: string | undefined;

  constructor({
    apiKey,
    baseURL,
  }: {
    readonly apiKey?: string;
    readonly baseURL?: string;
  } = {}) {
    this.#apiKey = apiKey;
    this.#baseURL = baseURL;
  }

  async count({
    requests,
    output,
    signal,
  }: Parameters<TokenCounter['count']>[0]): Promise<
    ReadonlyMap<string, TokenCount>
  > {
    const batches = await this.#batchRequests({ requests, output, signal });
    // One batch carries the betas of all its requests, so each count does.
    const betas = new Set(
      batches.flatMap(
        ({ headers }) => headers.get('anthropic-beta')?.split(',') ?? [],
      ),
    );
    const counts = await ErrGroup.map(
      batches,
      { limit: concurrency, signal },
      async (batch, groupSignal) => {
        const {
          requests: [{ custom_id, params }],
        } = batchBody.parse(JSON.parse(batch.body));
        // The count endpoint sits beside the batch endpoint:
        // …/v1/messages/batches resolves count_tokens to
        // …/v1/messages/count_tokens.
        const url = new URL('count_tokens', batch.url).href;
        const headers = new Headers(batch.headers);
        if (betas.size > 0) headers.set('anthropic-beta', [...betas].join(','));
        const body = JSON.stringify(
          Object.fromEntries(
            Object.entries(params).filter(([field]) => countable.has(field)),
          ),
        );
        // postJsonToApi puts the body on its errors, which a host that calls
        // this counter itself gets as they are (ADR 0014).
        const { value } = await postToApi({
          url,
          headers: Object.fromEntries(headers),
          body: { content: body, values: undefined },
          successfulResponseHandler: createJsonResponseHandler(counted),
          failedResponseHandler: countFailed,
          abortSignal: groupSignal,
        });
        const count: TokenCount = {
          inputTokens: value.input_tokens,
          maxOutputTokens: params.max_tokens,
        };
        return [custom_id, count] as const;
      },
    );
    return new Map(counts);
  }

  // The batch request of each request, as startBatch would send it alone. All
  // are built before the first count, so a request that cannot be sent rejects
  // the count before any call.
  async #batchRequests({
    requests,
    output,
    signal,
  }: Parameters<TokenCounter['count']>[0]): Promise<readonly BatchRequest[]> {
    // With no apiKey, @ai-sdk/anthropic 4.0.119's getHeaders
    // (src/anthropic-provider.ts) calls provider-utils' loadApiKey, which
    // reads process.env.ANTHROPIC_API_KEY when a batch request's headers are
    // built, and throws LoadAPIKeyError when it is missing. The count calls
    // reuse those headers.
    const api = createAnthropic({
      ...(this.#apiKey === undefined ? {} : { apiKey: this.#apiKey }),
      ...(this.#baseURL === undefined ? {} : { baseURL: this.#baseURL }),
      async fetch(input, init) {
        const request = new Request(input, init);
        if (
          request.method !== 'POST' ||
          !new URL(request.url).pathname.endsWith('/messages/batches')
        )
          throw new TypeError(
            `The token counter does not send ${request.method} ${request.url}`,
          );
        throw new UnsentBatchRequestError({
          url: request.url,
          headers: request.headers,
          body: await request.text(),
        });
      },
    }).experimental_batch();
    const kept: BatchRequest[] = [];
    await startBatch({
      provider: {
        specificationVersion: api.specificationVersion,
        provider: api.provider,
        supportedUrls: api.supportedUrls,
        doStartBatch: async (options) => {
          for (const request of options.requests)
            kept.push(await unsent(api, { ...options, requests: [request] }));
          // startBatch wants a batch; nothing reads this one.
          return { batchId: 'unsent', status: 'pending', warnings: [] };
        },
        doGetBatchStatus: (options) => api.doGetBatchStatus(options),
        doGetBatchResults: (options) => api.doGetBatchResults(options),
      },
      requests,
      output,
      ...(signal === undefined ? {} : { abortSignal: signal }),
    });
    return kept;
  }
}

// The request that api would send to start the batch, kept by its fetch.
async function unsent(
  api: BatchApi,
  options: Parameters<BatchApi['doStartBatch']>[0],
): Promise<BatchRequest> {
  try {
    await api.doStartBatch(options);
  } catch (error) {
    if (error instanceof UnsentBatchRequestError) return error.request;
    throw error;
  }
  throw new TypeError('The batch started without its request');
}

type BatchRequest = {
  readonly url: string;
  readonly headers: Headers;
  readonly body: string;
};

// Thrown by the counter's fetch with the batch request, so that the request
// is kept and never sent.
class UnsentBatchRequestError extends Error {
  override readonly name = 'UnsentBatchRequestError';

  static {
    errors.brand(this, 'UnsentBatchRequestError');
  }

  readonly request: BatchRequest;

  constructor(request: BatchRequest) {
    super('The batch request is kept for a count and not sent');
    this.request = request;
  }
}

// Count calls at once. Anthropic's lowest tier allows 5,000 count calls a
// minute, separate from message calls; 10 at once stays below it unless one
// call takes less than 120 ms.
const concurrency = 10;

// The body fields of a count: those of @anthropic-ai/sdk 1.6.0's
// MessageCountTokensParams (the beta one, which holds the others). The count
// endpoint refuses every other field of a batch request, such as max_tokens
// and temperature, with 400 "Extra inputs are not permitted" (probed
// 2026-12-11), so the fields are allowed by name, never dropped by name.
const countable: ReadonlySet<string> = new Set([
  'messages',
  'model',
  'cache_control',
  'compaction',
  'context_management',
  'mcp_servers',
  'output_config',
  'output_format',
  'speed',
  'system',
  'thinking',
  'tool_choice',
  'tools',
]);

// The body of a Message Batch that holds one request: its custom_id is the
// request's id, and its params are the Messages body, with the max_tokens
// that the AI SDK filled in (the model's maximum output when the request sets
// no maxOutputTokens).
const batchBody = z.object({
  requests: z.tuple([
    z.object({
      custom_id: z.string(),
      params: z.looseObject({ max_tokens: z.number().int().positive() }),
    }),
  ]),
});

const counted = z.object({ input_tokens: z.number().int().nonnegative() });

// A refused count, with Anthropic's words. @ai-sdk/anthropic 4.0.120 has this
// handler for its own calls and does not export it. The name of the endpoint is
// in the message, because a person knows of no count call.
const countFailed = createJsonErrorResponseHandler({
  errorSchema: z.object({
    type: z.literal('error'),
    error: z.object({ message: z.string() }),
  }),
  errorToMessage: ({ error }) => `count_tokens: ${error.message}`,
});
