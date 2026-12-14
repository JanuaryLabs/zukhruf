import { type RerankResult, rerank } from 'ai';

import { isolateRefusals } from './refusal-isolation.ts';

export type RankedDocument = RerankResult<string>['ranking'][number];

export interface RerankEachResult {
  /** The accepted documents, by score, with their indexes in `documents`. */
  readonly ranking: RankedDocument[];
  /** Each document that the model refused with an HTTP 400, in order. */
  readonly rejected: readonly {
    readonly index: number;
    readonly reason: unknown;
  }[];
}

/**
 * Reranks the documents and isolates the ones that the model refuses with an
 * HTTP 400, as `embedEach` isolates refused texts. Each call is a `rerank` of
 * `ai`, so its options, retries and telemetry are the AI SDK's own. A failure
 * other than a 400 rejects the call. For pointwise rerankers only: the ranking
 * merges the scores of several calls, which a listwise reranker gives
 * relative to the other documents of one call (docs/adr/0020). Take the top
 * documents with `ranking.slice`, as `topN` would cut each call.
 */
export async function rerankEach({
  documents,
  ...options
}: Omit<Parameters<typeof rerank<string>>[0], 'documents' | 'topN'> & {
  documents: readonly string[];
}): Promise<RerankEachResult> {
  const { accepted, rejected } = await isolateRefusals({
    count: documents.length,
    signal: options.abortSignal,
    ask: async (start, end) =>
      (await rerank({ ...options, documents: documents.slice(start, end) }))
        .ranking,
  });
  const ranking = accepted
    .flatMap(({ offset, result }) =>
      result.map((ranked) => ({
        ...ranked,
        originalIndex: offset + ranked.originalIndex,
      })),
    )
    .sort((a, b) => b.score - a.score || a.originalIndex - b.originalIndex);
  return { ranking, rejected };
}
