import type {
  JSONObject,
  RerankingModelV4CallOptions,
  RerankingModelV4Result,
  SharedV4ProviderMetadata,
} from '@ai-sdk/provider';

import type { RerankingModelMiddleware } from './reranking.ts';

type Documents = RerankingModelV4CallOptions['documents'];

// The groups of documents in order, as `splitByEmbeddingLimits` of ai 7.1.5
// groups the values of `embedMany` (docs/copied-code.md): a document that
// would take a group over the budget starts the next one, so a document over
// the budget goes alone.
function groups<Document>(
  documents: readonly Document[],
  bytes: (document: Document) => number,
  maxInputBytesPerCall: number,
): Document[][] {
  const result: Document[][] = [];
  let group: Document[] = [];
  let groupBytes = 0;
  for (const document of documents) {
    const size = bytes(document);
    if (group.length > 0 && groupBytes + size > maxInputBytesPerCall) {
      result.push(group);
      group = [];
      groupBytes = 0;
    }
    group.push(document);
    groupBytes += size;
  }
  result.push(group);
  return result;
}

function split(
  documents: Documents,
  maxInputBytesPerCall: number,
): Documents[] {
  return documents.type === 'text'
    ? groups(
        documents.values,
        (text: string) => Buffer.byteLength(text),
        maxInputBytesPerCall,
      ).map((values) => ({ type: 'text', values }))
    : groups(
        documents.values,
        (object: JSONObject) => Buffer.byteLength(JSON.stringify(object)),
        maxInputBytesPerCall,
      ).map((values) => ({ type: 'object', values }));
}

/**
 * Sends the documents of a call in groups of at most `maxInputBytesPerCall`
 * UTF-8 bytes, one model call each, and gives every document sorted by its
 * score, cut to `topN`. A call within the budget reaches the model unchanged.
 * For pointwise rerankers only: a listwise reranker scores a document against
 * the others of its call (docs/adr/0014).
 */
export function rerankingRequestSplitMiddleware({
  maxInputBytesPerCall,
}: {
  readonly maxInputBytesPerCall: number;
}): RerankingModelMiddleware {
  return {
    specificationVersion: 'v4',
    async wrapRerank({ doRerank, params, model }) {
      const { documents, topN, ...call } = params;
      const parts = split(documents, maxInputBytesPerCall);
      if (parts.length === 1) return await doRerank();

      const results = await Promise.all(
        parts.map((part) => model.doRerank({ ...call, documents: part })),
      );
      const ranking: RerankingModelV4Result['ranking'] = [];
      const warnings: NonNullable<RerankingModelV4Result['warnings']> = [];
      let providerMetadata: SharedV4ProviderMetadata | undefined;
      let offset = 0;
      for (const [index, result] of results.entries()) {
        const size = parts[index]!.values.length;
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
      const [first] = results;
      return {
        ranking: topN === undefined ? ranking : ranking.slice(0, topN),
        warnings,
        ...(providerMetadata !== undefined && { providerMetadata }),
        ...(first?.response !== undefined && { response: first.response }),
      };
    },
  };
}
