import type { EmbeddingModel } from 'ai';

import type { BatchRetriever } from '../batch-retriever.ts';
import { IdentityCheckedSearch } from '../identity-checked-search.ts';
import type { Metadata, StoredPassage } from '../passage.ts';
import type { QueryType } from '../query-bundle.ts';
import type { RetrievalResult } from '../retrieval-result.ts';
import type { RetrieveOptions } from '../retrieve-options.ts';
import type { ScoredPassage } from '../scored-passage.ts';
import type { PostgresVectorSearch } from './postgres-vector-search.ts';

/**
 * Ranks the passages by the cosine similarity of their vectors to the query,
 * with the vector search that it holds, in the SQL of Postgres with pgvector
 * (ADR 0003, ADR 0028). It embeds the query and checks its model against the
 * stored vectors around the search (ADR 0010).
 * It gives the passages with the metadata that its store reads (ADR 0015).
 */
export class PgvectorEmbeddingRetriever<
  // `in out M`: TypeScript cannot measure M through the filter's mapped keys,
  // and a class method checks its parameters both ways (ADR 0015).
  in out M extends Metadata = Metadata,
> implements BatchRetriever<StoredPassage<M>, ScoredPassage<StoredPassage<M>>> {
  readonly #retrieval: IdentityCheckedSearch<StoredPassage<M>>;

  constructor(options: {
    readonly model: EmbeddingModel;
    /** How the passages nearest to the query are found, such as `new PgvectorExactSearch(vectors)`. */
    readonly search: PostgresVectorSearch<M>;
    /** The least score, a cosine similarity from -1 to 1, that a passage keeps: every passage when absent (ADR 0019). */
    readonly scoreThreshold?: number;
  }) {
    const { search } = options;
    this.#retrieval = new IdentityCheckedSearch({
      model: options.model,
      storedIdentities: (signal) => search.storedIdentities(signal),
      search: (vectors, identity, retrieveOptions) =>
        search.search(vectors, identity, retrieveOptions),
      scoreThreshold: options.scoreThreshold,
    });
  }

  async retrieve(
    query: QueryType,
    options: RetrieveOptions<StoredPassage<M>> = {},
  ): Promise<
    RetrievalResult<StoredPassage<M>, ScoredPassage<StoredPassage<M>>>
  > {
    return {
      passages: await this.#retrieval.retrieve(query, options),
      failures: new Map(),
    };
  }

  async retrieveMany(
    queries: readonly QueryType[],
    options: RetrieveOptions<StoredPassage<M>> = {},
  ): Promise<
    RetrievalResult<StoredPassage<M>, ScoredPassage<StoredPassage<M>>>[]
  > {
    const lists = await this.#retrieval.retrieveMany(queries, options);
    return lists.map((passages) => ({ passages, failures: new Map() }));
  }
}
