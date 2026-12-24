import type {
  EmbeddingModelV4,
  EmbeddingModelV4CallOptions,
  EmbeddingModelV4Middleware,
  EmbeddingModelV4Result,
  SharedV4ProviderMetadata,
} from '@ai-sdk/provider';
import { EXPERIMENTAL_EMBEDDING_MODEL_MAX_INPUT_BYTES_PER_CALL } from '@ai-sdk/provider-utils';

import { type SendBatch, requestBatching } from './batching.ts';
import { canonicalJson } from './key.ts';

/**
 * Request batching, the pattern of Facebook's DataLoader: the calls that
 * reach the middleware in one turn of the event loop with equal options go to
 * the model as one call with all their values, and each caller gets the
 * vectors of its own values. The embed calls of many callers, one text each,
 * then cost one request (docs/adr/0016, docs/adr/0022).
 *
 * A merged call stays within the limits that the model declares, as
 * `embedMany` does: at most `maxEmbeddingsPerCall` values and the UTF-8 byte
 * budget of `EXPERIMENTAL_EMBEDDING_MODEL_MAX_INPUT_BYTES_PER_CALL`. More
 * values go in several calls, in parallel. A call goes to the model unchanged,
 * with its own signal, when it is alone in its window or when its options
 * differ from those of every other call. Calls to two models never merge.
 */
export function embeddingBatchingMiddleware(): EmbeddingModelV4Middleware {
  const load = requestBatching(send);
  return {
    specificationVersion: 'v4',
    wrapEmbed({ doEmbed, params, model }) {
      const { dimensions, headers, providerOptions } = params;
      return load(
        model,
        canonicalJson({ dimensions, headers, providerOptions }),
        {
          request: params,
          signal: params.abortSignal,
          alone: doEmbed,
        },
      );
    },
  };
}

const send: SendBatch<
  EmbeddingModelV4,
  EmbeddingModelV4CallOptions,
  EmbeddingModelV4Result
> = async (model, requests, abortSignal) => {
  const maxEmbeddingsPerCall = (await model.maxEmbeddingsPerCall) ?? Infinity;
  const budget: unknown = Reflect.get(
    model,
    EXPERIMENTAL_EMBEDDING_MODEL_MAX_INPUT_BYTES_PER_CALL,
  );
  const maxInputBytesPerCall = typeof budget === 'number' ? budget : Infinity;
  const results = await Promise.all(
    groups(
      requests.flatMap(({ values }) => values),
      maxEmbeddingsPerCall,
      maxInputBytesPerCall,
    ).map((values) => model.doEmbed({ ...requests[0], values, abortSignal })),
  );

  // The results join as `embedMany` joins the results of its calls.
  const embeddings = results.flatMap((result) => result.embeddings);
  const warnings = results.flatMap((result) => result.warnings);
  let providerMetadata: SharedV4ProviderMetadata | undefined;
  for (const result of results)
    for (const [provider, metadata] of Object.entries(
      result.providerMetadata ?? {},
    ))
      providerMetadata = {
        ...providerMetadata,
        [provider]: { ...providerMetadata?.[provider], ...metadata },
      };
  const usage = results.some((result) => result.usage !== undefined)
    ? {
        tokens: results.reduce(
          (sum, result) => sum + (result.usage?.tokens ?? 0),
          0,
        ),
      }
    : undefined;
  const [first] = results;

  // The vectors of each caller, by its index: its values are a run of the
  // merged values, in the order of the callers.
  let start = 0;
  const vectors = requests.map(({ values }) =>
    embeddings.slice(start, (start += values.length)),
  );
  return (_request, index) => {
    const own = vectors[index];
    if (own === undefined)
      throw new RangeError(`The merged call has no caller ${index}.`);
    return {
      embeddings: own,
      warnings,
      ...(providerMetadata !== undefined && { providerMetadata }),
      ...(first?.response !== undefined && { response: first.response }),
      // The model used these tokens once for all the callers. Only the first
      // caller reports them, and the others report none, as a cache hit does,
      // so a sum over the callers equals the real usage. Without a count of
      // zero, `embed` would report NaN tokens, which a sum cannot add.
      ...(usage !== undefined && {
        usage: index === 0 ? usage : { tokens: 0 },
      }),
    };
  };
};

// The groups of values in order, as `splitByEmbeddingLimits` of ai 7.1.3
// groups the values of `embedMany` (docs/copied-code.md): a value that would
// take a group past either limit starts the next one, so a value over the
// budget goes alone.
function groups(
  values: readonly string[],
  maxEmbeddingsPerCall: number,
  maxInputBytesPerCall: number,
): string[][] {
  const result: string[][] = [];
  let group: string[] = [];
  let groupBytes = 0;
  for (const value of values) {
    const size = Buffer.byteLength(value);
    if (
      group.length > 0 &&
      (group.length >= maxEmbeddingsPerCall ||
        groupBytes + size > maxInputBytesPerCall)
    ) {
      result.push(group);
      group = [];
      groupBytes = 0;
    }
    group.push(value);
    groupBytes += size;
  }
  result.push(group);
  return result;
}
