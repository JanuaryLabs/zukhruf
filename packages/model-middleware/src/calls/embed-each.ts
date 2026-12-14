import { embedMany } from 'ai';

import { isolateRefusals } from './refusal-isolation.ts';

export type EmbedEachResult =
  | { readonly status: 'fulfilled'; readonly embedding: number[] }
  | { readonly status: 'rejected'; readonly reason: unknown };

/**
 * Embeds each value and gives one result for it, in the order of the values,
 * as `Promise.allSettled` does: a value that the model refuses with an HTTP
 * 400 is `rejected` with its error, and every other value is `fulfilled`.
 * Each call is an `embedMany` of `ai`, so its options, retries and telemetry
 * are the AI SDK's own. A failure other than a 400 rejects the call.
 */
export async function embedEach({
  values,
  ...options
}: Omit<Parameters<typeof embedMany>[0], 'values'> & {
  values: readonly string[];
}): Promise<readonly EmbedEachResult[]> {
  const { accepted, rejected } = await isolateRefusals({
    count: values.length,
    signal: options.abortSignal,
    ask: async (start, end) =>
      (await embedMany({ ...options, values: values.slice(start, end) }))
        .embeddings,
  });
  const results: EmbedEachResult[] = Array.from({ length: values.length });
  for (const { offset, result } of accepted)
    for (const [index, embedding] of result.entries())
      results[offset + index] = { status: 'fulfilled', embedding };
  for (const { index, reason } of rejected)
    results[index] = { status: 'rejected', reason };
  return results;
}
