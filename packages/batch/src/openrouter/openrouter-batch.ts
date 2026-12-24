import { createOpenRouter } from '@openrouter/ai-sdk-provider';
import {
  APICallError,
  InvalidArgumentError,
  InvalidResponseDataError,
  NoContentGeneratedError,
  UnsupportedFunctionalityError,
} from 'ai';
import { z } from 'zod';

import type { BatchApi } from '../route.ts';

// OpenRouter's Batch API (POST /batches, GET /batches/{id},
// GET /batches/{id}/results) as a batch API of the AI SDK (ADR 0011). No
// published package gives one: @openrouter/ai-sdk-provider 3.1.0 has no
// batch, and @ai-sdk/openai's uploads a JSONL file that OpenRouter does not
// take. Each request body is the one that OpenRouter's own chat model builds,
// kept by a fetch that stops the call before anything is sent, and each
// result row's body is turned into a generate result by the same chat model,
// through a fetch that answers with that body. apiKey and baseURL are
// createOpenRouter's: with no apiKey, the provider reads OPENROUTER_API_KEY,
// and baseURL is OpenRouter's API by default. provider is the batch's
// routing: the providers that may run it, and whether it may move to
// another.
export class OpenRouterBatch implements BatchApi {
  readonly specificationVersion = 'v4';
  // ModelPrices prices a result under genai-prices' provider `openrouter`,
  // the part before the first `.`.
  readonly provider = 'openrouter.batch';
  readonly supportedUrls: Record<string, RegExp[]>;
  readonly #apiKey: string | undefined;
  readonly #baseURL: string | undefined;
  readonly #routing: Routing | undefined;

  constructor({
    apiKey,
    baseURL,
    provider,
  }: {
    readonly apiKey?: string;
    readonly baseURL?: string;
    readonly provider?: Routing;
  } = {}) {
    this.#apiKey = apiKey;
    this.#baseURL = baseURL;
    this.#routing = provider;
    this.supportedUrls = this.#chat(refuse, '').supportedUrls;
  }

  async doStartBatch({
    requests,
    headers,
    abortSignal,
    webhookUrl,
  }: StartOptions): Promise<StartResult> {
    const model = requests[0]?.modelId;
    if (model === undefined)
      throw new InvalidArgumentError({
        parameter: 'requests',
        value: requests,
        message: 'requests must not be empty',
      });
    const bodies: Create['requests'][number][] = [];
    let sent: Sent | undefined;
    for (const request of requests) {
      if (request.type !== 'text')
        throw new UnsupportedFunctionalityError({
          functionality: `batch request type: ${request.type}`,
          message: `OpenRouterBatch does not send batch requests with type "${request.type}".`,
        });
      sent = await this.#sent(request.modelId, {
        ...request.options,
        ...(headers === undefined ? {} : { headers }),
        ...(abortSignal === undefined ? {} : { abortSignal }),
      });
      // One batch holds one model: the top-level model, which each body's
      // model must equal. The body's is the request's model, or the one its
      // providerOptions.openrouter.model puts in its place.
      const body = sentBody.parse(JSON.parse(sent.body));
      if (body.model !== model)
        throw new InvalidArgumentError({
          parameter: 'requests',
          value: request.id,
          message: `OpenRouter's Batch API requires all requests in a batch to use the same model. Found "${model}" and "${body.model}" (request "${request.id}").`,
        });
      // OpenRouter's Batch API ignores a provider inside a request body, so a
      // body's routing (zdr: true among it) would pass and do nothing. The
      // body is what OpenRouter gets, so the check reads it, whatever route
      // put the provider there.
      if (body.provider !== undefined)
        throw new InvalidArgumentError({
          parameter: 'requests',
          value: request.id,
          message: `OpenRouter's Batch API ignores a provider inside a request body (request "${request.id}"). Set the batch's routing with OpenRouterBatch's provider option ({ only?, allow_fallbacks? }); zero data retention for a batch comes from the account's privacy settings or from an API key whose guardrail enforces it.`,
        });
      bodies.push({ custom_id: request.id, body });
    }
    if (sent === undefined) throw new TypeError('No request was built');
    const created = await this.#call(sent, {
      method: 'POST',
      path: 'batches',
      body: {
        endpoint: '/v1/chat/completions',
        model,
        ...(this.#routing === undefined ? {} : { provider: this.#routing }),
        ...(webhookUrl === undefined ? {} : { callback_url: webhookUrl }),
        requests: bodies,
      },
      abortSignal,
    });
    const batch = batchSchema.parse(created);
    return { batchId: batch.id, ...status(batch), warnings: [] };
  }

  // Right after the create answered 202, OpenRouter answers the batch with
  // 503 and a Retry-After header until its job row is readable (the Batch
  // quickstart's "Read results"; probed 2026-12-12 with Retry-After: 1 for
  // more than 3 retries of the AI SDK). That batch runs, so its status is
  // pending, and the caller's next poll reads it again.
  async doGetBatchStatus(options: OperationOptions): Promise<Status> {
    const sent = await this.#reach(options);
    try {
      return status(
        await this.#batch(sent, options.batchId, options.abortSignal),
      );
    } catch (error) {
      if (
        APICallError.isInstance(error) &&
        error.statusCode === 503 &&
        error.responseHeaders?.['retry-after'] !== undefined
      )
        return { status: 'pending', rawStatus: 'accepted' };
      throw error;
    }
  }

  // Reads the results pages as OpenRouter's docs do: the first page at once,
  // so that its 409 (the batch still settles) reaches the AI SDK's retry,
  // and the batch itself only when that page is empty. A failed, expired or
  // cancelled batch with no output answers an empty page: it gives no item,
  // and ProviderBatch passes its requests to the next route, or gives each a
  // failed result with the batch's status and error (ADR 0012).
  async doGetBatchResults(
    options: OperationOptions,
  ): Promise<ReadableStream<ItemResult>> {
    const { batchId, abortSignal } = options;
    const sent = await this.#reach(options);
    const path = `batches/${encodeURIComponent(batchId)}/results`;
    const read = async (cursor: string | undefined) =>
      resultsPage.parse(
        await this.#call(sent, {
          method: 'GET',
          path:
            cursor === undefined
              ? path
              : `${path}?${new URLSearchParams({ cursor }).toString()}`,
          abortSignal,
        }),
      );
    const first = await read(undefined);
    if (first.data.length === 0 && !first.has_more) {
      const batch = await this.#batch(sent, batchId, abortSignal);
      if (batch.status === 'completed')
        throw new InvalidResponseDataError({
          data: batch,
          message: `OpenRouter batch "${batchId}" completed without results.`,
        });
      return ReadableStream.from<ItemResult>([]);
    }
    return ReadableStream.from(this.#items(first, read, abortSignal));
  }

  // Each row of the first page and of each next page, as a batch item.
  async *#items(
    first: Page,
    read: (cursor: string) => Promise<Page>,
    abortSignal: AbortSignal | undefined,
  ): AsyncGenerator<ItemResult> {
    let page = first;
    for (;;) {
      for (const row of page.data) yield await this.#item(row, abortSignal);
      if (!page.has_more || page.next_cursor === null) return;
      page = await read(page.next_cursor);
    }
  }

  // A result row as a batch item: a row error, or a response that the chat
  // model turns into a generate result as it does the sync answer.
  async #item(
    row: Page['data'][number],
    abortSignal: AbortSignal | undefined,
  ): Promise<ItemResult> {
    const id = row.custom_id;
    const parsed = resultRow.safeParse(row);
    if (!parsed.success)
      return invalid(id, 'OpenRouter returned an invalid batch result row.');
    const { error, response } = parsed.data;
    if (error != null) {
      const failure = {
        message: error.message,
        ...(error.type == null ? {} : { type: error.type }),
      };
      // An OpenAI batch that was cancelled lists each unrun request with
      // error.type batch_cancelled.
      return error.type === 'batch_cancelled'
        ? { type: 'text', id, status: 'cancelled', error: failure }
        : { type: 'text', id, status: 'failed', error: failure };
    }
    if (response == null)
      return invalid(
        id,
        'OpenRouter returned a batch result with no response and no error.',
      );
    const answer = new Response(JSON.stringify(response.body), {
      status: response.status_code,
      headers: { 'content-type': 'application/json' },
    });
    // The chat model's modelId only names the URL and body of a request,
    // and the replay sends none.
    const model = this.#chat(async () => answer, '');
    try {
      const { content, finishReason, usage, warnings, providerMetadata } =
        await model.doGenerate({
          prompt: [],
          ...(abortSignal === undefined ? {} : { abortSignal }),
        });
      return {
        type: 'text',
        id,
        status: 'succeeded',
        result: {
          content,
          finishReason,
          usage,
          warnings,
          ...(providerMetadata === undefined ? {} : { providerMetadata }),
          response: answered.parse(response.body),
        },
      };
    } catch (failure) {
      // @openrouter/ai-sdk-provider bundles its own copy of the AI SDK's
      // errors, so only the marker of isInstance finds them.
      if (APICallError.isInstance(failure))
        return {
          type: 'text',
          id,
          status: 'failed',
          error: {
            message: failure.message,
            ...(failure.statusCode === undefined
              ? {}
              : { statusCode: failure.statusCode }),
          },
        };
      if (NoContentGeneratedError.isInstance(failure))
        return invalid(id, failure.message);
      throw failure;
    }
  }

  async #batch(
    sent: Sent,
    batchId: string,
    abortSignal: AbortSignal | undefined,
  ): Promise<z.infer<typeof batchSchema>> {
    return batchSchema.parse(
      await this.#call(sent, {
        method: 'GET',
        path: `batches/${encodeURIComponent(batchId)}`,
        abortSignal,
      }),
    );
  }

  // A call to the batch API beside the chat completions endpoint that sent
  // names, with its headers, which carry the API key.
  async #call(
    sent: Sent,
    {
      method,
      path,
      body,
      abortSignal,
    }: {
      readonly method: 'GET' | 'POST';
      readonly path: string;
      readonly body?: Create;
      readonly abortSignal: AbortSignal | undefined;
    },
  ): Promise<unknown> {
    // …/api/v1/chat/completions resolves ../batches to …/api/v1/batches.
    const url = new URL(`../${path}`, sent.url);
    const response = await fetch(url, {
      method,
      headers: sent.headers,
      ...(body === undefined ? {} : { body: json(body) }),
      ...(abortSignal === undefined ? {} : { signal: abortSignal }),
    });
    const text = await response.text();
    if (!response.ok) {
      const reason = refusal.safeParse(safeJson(text));
      throw new APICallError({
        message: `OpenRouter's batch API answered ${response.status} ${response.statusText}${reason.success ? `: ${reason.data.error.message}` : ''}`,
        url: url.href,
        requestBodyValues: body,
        statusCode: response.status,
        responseHeaders: Object.fromEntries(response.headers),
        responseBody: text,
      });
    }
    return JSON.parse(text);
  }

  // A request of no prompt, for the URL and headers of a batch call that
  // sends no chat request.
  #reach({ headers, abortSignal }: OperationOptions): Promise<Sent> {
    return this.#sent('', {
      prompt: [],
      ...(headers === undefined ? {} : { headers }),
      ...(abortSignal === undefined ? {} : { abortSignal }),
    });
  }

  // The request that the chat model would send for these options, kept by
  // the fetch, which throws Unsent with it so that nothing is sent.
  async #sent(modelId: string, options: CallOptions): Promise<Sent> {
    const model = this.#chat(async (input, init) => {
      const request = new Request(input, init);
      throw new Unsent({
        url: request.url,
        headers: request.headers,
        body: await request.text(),
      });
    }, modelId);
    try {
      await model.doGenerate(options);
    } catch (error) {
      if (error instanceof Unsent) return error.request;
      throw error;
    }
    throw new TypeError('The chat model ended without its request');
  }

  #chat(fetch: typeof globalThis.fetch, modelId: string) {
    return createOpenRouter({
      ...(this.#apiKey === undefined ? {} : { apiKey: this.#apiKey }),
      ...(this.#baseURL === undefined ? {} : { baseURL: this.#baseURL }),
      fetch,
    }).chat(modelId);
  }
}

// OpenRouter's batch routing: a batch takes only `only` and `allow_fallbacks`,
// each optional, and rejects every other preference of the sync API's provider
// object (`order`, `sort`, `zdr` and `data_collection` among them). ZDR comes
// from the account's privacy settings or the API key's guardrail, not from
// routing (Batch API quickstart, "Choose a provider", read 2026-12-15).
type Routing = {
  readonly only?: readonly string[];
  readonly allow_fallbacks?: boolean;
};

type StartOptions = Parameters<BatchApi['doStartBatch']>[0];
type StartResult = Awaited<ReturnType<BatchApi['doStartBatch']>>;
type OperationOptions = Parameters<BatchApi['doGetBatchStatus']>[0];
type Status = Awaited<ReturnType<BatchApi['doGetBatchStatus']>>;
type ItemResult =
  Awaited<ReturnType<BatchApi['doGetBatchResults']>> extends ReadableStream<
    infer Item
  >
    ? Extract<Item, { readonly type: 'text' }>
    : never;
type CallOptions = Parameters<
  ReturnType<ReturnType<typeof createOpenRouter>['chat']>['doGenerate']
>[0];

// The body of a batch create.
type Create = {
  readonly endpoint: string;
  readonly model: string;
  readonly provider?: Routing;
  readonly callback_url?: string;
  readonly requests: readonly {
    readonly custom_id: string;
    readonly body: unknown;
  }[];
};

// The JSON of a create, one request at a time, because the JSON of a large
// batch is longer than a JavaScript string can be. OpenRouter reads the batch
// as a stream, and answers 400 unless every other field comes before requests.
function json({ requests, ...head }: Create): Blob {
  return new Blob([
    JSON.stringify(head).slice(0, -1),
    ',"requests":[',
    ...requests.flatMap((request, index) => [
      index === 0 ? '' : ',',
      JSON.stringify(request),
    ]),
    ']}',
  ]);
}

type Sent = {
  readonly url: string;
  readonly headers: Headers;
  readonly body: string;
};

// Thrown by the chat model's fetch with its request, so that the request is
// kept and never sent.
class Unsent extends Error {
  readonly request: Sent;

  constructor(request: Sent) {
    super('The chat request is kept for a batch and not sent');
    this.name = 'Unsent';
    this.request = request;
  }
}

async function refuse(input: string | URL | Request): Promise<Response> {
  const target = input instanceof Request ? input.url : String(input);
  throw new TypeError(`OpenRouterBatch does not send ${target}`);
}

function invalid(id: string, message: string): ItemResult {
  return {
    type: 'text',
    id,
    status: 'failed',
    error: { message, code: 'invalid_response' },
  };
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

// OpenRouter's batch statuses: validating, in_progress and finalizing run;
// completed ended, though some of its requests can have failed; failed,
// expired and cancelled ended without each result.
function status(batch: z.infer<typeof batchSchema>): Status {
  const counts = batch.request_counts;
  const pending =
    counts == null
      ? undefined
      : counts.total - counts.completed - counts.failed;
  return {
    status: batchState(batch.status),
    rawStatus: batch.status,
    ...(counts == null || pending === undefined || pending < 0
      ? {}
      : {
          requestCounts: {
            total: counts.total,
            pending,
            completed: counts.completed,
            failed: counts.failed,
          },
        }),
    ...(batch.error == null ? {} : { error: { message: batch.error.message } }),
    ...(batch.created_at == null ? {} : { createdAt: iso(batch.created_at) }),
    ...(batch.expires_at == null ? {} : { expiresAt: iso(batch.expires_at) }),
  };
}

const ended: ReadonlySet<string> = new Set(['failed', 'expired', 'cancelled']);

function batchState(rawStatus: string): Status['status'] {
  if (rawStatus === 'completed') return 'completed';
  if (ended.has(rawStatus)) return 'failed';
  return 'pending';
}

// OpenRouter gives times as Unix seconds; the AI SDK's batch status takes ISO
// strings.
function iso(seconds: number): string {
  return new Date(seconds * 1000).toISOString();
}

const sentBody = z.looseObject({
  model: z.string(),
  provider: z.unknown().optional(),
});

const batchSchema = z.object({
  id: z.string(),
  status: z.string(),
  created_at: z.number().nullish(),
  expires_at: z.number().nullish(),
  request_counts: z
    .object({
      total: z.number().int(),
      completed: z.number().int(),
      failed: z.number().int(),
    })
    .nullish(),
  error: z.object({ message: z.string() }).nullish(),
});

const resultsPage = z.object({
  data: z.array(z.looseObject({ custom_id: z.string() })),
  has_more: z.boolean(),
  next_cursor: z.string().nullable(),
});

type Page = z.infer<typeof resultsPage>;

const resultRow = z.object({
  response: z
    .object({ status_code: z.number().int(), body: z.unknown() })
    .nullish(),
  error: z
    .object({ message: z.string(), type: z.string().nullish() })
    .nullish(),
});

// The response metadata of a generate result: the generation id and the
// model that answered, as the sync chat completion names them.
const answered = z
  .object({ id: z.string().optional(), model: z.string().optional() })
  .transform(({ id, model }) => ({
    ...(id === undefined ? {} : { id }),
    ...(model === undefined ? {} : { modelId: model }),
  }));

const refusal = z.object({ error: z.object({ message: z.string() }) });
