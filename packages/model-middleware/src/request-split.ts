import type {
  JSONObject,
  RerankingModelV4CallOptions,
  RerankingModelV4Result,
  SharedV4ProviderMetadata,
} from '@ai-sdk/provider';

import type { RerankingModelMiddleware } from './reranking.ts';

type Documents = RerankingModelV4CallOptions['documents'];

/** The limits of one model call: at least one of the two. */
export type RequestSplitLimits =
  | {
      readonly maxInputBytesPerCall: number;
      readonly maxDocumentsPerCall?: number;
    }
  | {
      readonly maxDocumentsPerCall: number;
      readonly maxInputBytesPerCall?: number;
    };

// The groups of documents in order, as `splitByEmbeddingLimits` of ai 7.1.5
// groups the values of `embedMany` (docs/copied-code.md): a document that
// would take a group past either limit starts the next one, so a document over
// the budget goes alone. Each call sends the query, so each group's bytes
// start at the bytes of the query.
function groups<Document>(
  documents: readonly Document[],
  bytes: (document: Document) => number,
  queryBytes: number,
  {
    maxInputBytesPerCall = Infinity,
    maxDocumentsPerCall = Infinity,
  }: RequestSplitLimits,
): Document[][] {
  const result: Document[][] = [];
  let group: Document[] = [];
  let groupBytes = queryBytes;
  for (const document of documents) {
    const size = bytes(document);
    if (
      group.length > 0 &&
      (group.length >= maxDocumentsPerCall ||
        groupBytes + size > maxInputBytesPerCall)
    ) {
      result.push(group);
      group = [];
      groupBytes = queryBytes;
    }
    group.push(document);
    groupBytes += size;
  }
  result.push(group);
  return result;
}

function split(
  documents: Documents,
  query: string,
  limits: RequestSplitLimits,
): Documents[] {
  const queryBytes = Buffer.byteLength(query);
  return documents.type === 'text'
    ? groups(
        documents.values,
        (text: string) => Buffer.byteLength(text),
        queryBytes,
        limits,
      ).map((values) => ({ type: 'text', values }))
    : groups(
        documents.values,
        (object: JSONObject) => Buffer.byteLength(JSON.stringify(object)),
        queryBytes,
        limits,
      ).map((values) => ({ type: 'object', values }));
}

/**
 * Sends the documents of a call in groups, one model call each, and gives
 * every document sorted by its score, cut to `topN`. A group holds at most
 * `maxDocumentsPerCall` documents and at most `maxInputBytesPerCall` UTF-8
 * bytes, the query's included. A call within the limits reaches the model
 * unchanged. For pointwise rerankers only: a listwise reranker scores a
 * document against the others of its call (docs/adr/0014).
 */
export function rerankingRequestSplitMiddleware(
  limits: RequestSplitLimits,
): RerankingModelMiddleware {
  return {
    specificationVersion: 'v4',
    async wrapRerank({ doRerank, params, model }) {
      const { documents, topN, ...call } = params;
      const parts = split(documents, call.query, limits);
      if (parts.length === 1) return await doRerank();

      const answers = await Promise.all(
        parts.map(async (part) => ({
          size: part.values.length,
          result: await model.doRerank({ ...call, documents: part }),
        })),
      );
      const ranking: RerankingModelV4Result['ranking'] = [];
      const warnings: NonNullable<RerankingModelV4Result['warnings']> = [];
      let providerMetadata: SharedV4ProviderMetadata | undefined;
      let offset = 0;
      for (const { size, result } of answers) {
        for (const { index: inPart, relevanceScore } of result.ranking) {
          if (!Number.isInteger(inPart) || inPart < 0 || inPart >= size)
            throw new Error(
              `The model ranked the index ${inPart} of ${size} documents.`,
            );
          ranking.push({ index: offset + inPart, relevanceScore });
        }
        warnings.push(...(result.warnings ?? []));
        // The metadata of each provider merges as `embedMany` merges it.
        for (const [provider, metadata] of Object.entries(
          result.providerMetadata ?? {},
        ))
          providerMetadata = {
            ...providerMetadata,
            [provider]: { ...providerMetadata?.[provider], ...metadata },
          };
        offset += size;
      }
      ranking.sort(
        (a, b) => b.relevanceScore - a.relevanceScore || a.index - b.index,
      );
      const first = answers[0]?.result;
      return {
        ranking: topN === undefined ? ranking : ranking.slice(0, topN),
        warnings,
        ...(providerMetadata !== undefined && { providerMetadata }),
        ...(first?.response !== undefined && { response: first.response }),
      };
    },
  };
}
