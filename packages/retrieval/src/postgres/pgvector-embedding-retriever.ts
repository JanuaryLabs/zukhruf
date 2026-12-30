import type { EmbeddingModel } from 'ai';

import type { BatchRetriever } from '../batch-retriever.ts';
import type { GroupKeys, Grouping, Head, ItemOf } from '../grouping.ts';
import { IdentityCheckedSearch } from '../identity-checked-search.ts';
import { ModelUnavailableError } from '../model-unavailable-error.ts';
import type { Metadata, StoredPassage } from '../passage.ts';
import type { QueryType } from '../query-bundle.ts';
import type { RetrievalResult } from '../retrieval-result.ts';
import type { RetrieveOptions } from '../retrieve-options.ts';
import type { ScoredPassage } from '../scored-passage.ts';
import type { UnavailableErrorClass } from '../unavailable-error.ts';
import { postgresUnavailable } from './postgres-unavailable.ts';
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
  G extends Grouping<StoredPassage<M>, 'similarity', GroupKeys> | undefined =
    undefined,
> implements BatchRetriever<StoredPassage<M>, ItemOf<StoredPassage<M>, G>> {
  readonly unavailable: readonly UnavailableErrorClass[] = [
    ...postgresUnavailable,
    ModelUnavailableError,
  ];
  readonly #retrieval: IdentityCheckedSearch<
    StoredPassage<M>,
    | ScoredPassage<StoredPassage<M>>
    | Head<ScoredPassage<StoredPassage<M>>, GroupKeys>
  >;

  constructor(options: {
    readonly model: EmbeddingModel;
    /**
     * How the passages nearest to the query are found, such as
     * `new PgvectorExactSearch(vectors)`; under a grouping, a search that
     * runs it: `PgvectorExactSearch` groups every hit, `HnswSearch` one
     * `FieldCollapse` of `MaxScore`, best effort (ADR 0028).
     */
    readonly search: PostgresVectorSearch<M, NoInfer<NonNullable<G>>>;
    /** The least score, a cosine similarity from -1 to 1, that a passage keeps: every passage when absent (ADR 0019). */
    readonly scoreThreshold?: number;
    /**
     * Groups the hits into heads, such as a `FieldCollapse`, so `topK`
     * counts heads and each item carries the groups it stands for. A
     * similarity does not add up, so `SumScore` does not compile here (ADR
     * 0028); with a `scoreThreshold`, a head keeps its group's score.
     */
    readonly grouping?: G;
  }) {
    const { search, grouping } = options;
    this.#retrieval = new IdentityCheckedSearch({
      model: options.model,
      storedIdentities: (signal) => search.storedIdentities(signal),
      search: (vectors, identity, retrieveOptions) =>
        search.search(vectors, identity, retrieveOptions, grouping),
      scoreThreshold: options.scoreThreshold,
    });
  }

  retrieve(
    query: QueryType,
    options?: RetrieveOptions<StoredPassage<M>>,
  ): Promise<RetrievalResult<StoredPassage<M>, ItemOf<StoredPassage<M>, G>>>;
  // The signatures of retrieve and retrieveMany give the item of G:
  // TypeScript cannot narrow a conditional type on a generic, so the
  // implementations give either item.
  async retrieve(
    query: QueryType,
    options: RetrieveOptions<StoredPassage<M>> = {},
  ): Promise<
    RetrievalResult<
      StoredPassage<M>,
      | ScoredPassage<StoredPassage<M>>
      | Head<ScoredPassage<StoredPassage<M>>, GroupKeys>
    >
  > {
    return {
      passages: await this.#retrieval.retrieve(query, options),
      failures: new Map(),
    };
  }

  retrieveMany(
    queries: readonly QueryType[],
    options?: RetrieveOptions<StoredPassage<M>>,
  ): Promise<RetrievalResult<StoredPassage<M>, ItemOf<StoredPassage<M>, G>>[]>;
  async retrieveMany(
    queries: readonly QueryType[],
    options: RetrieveOptions<StoredPassage<M>> = {},
  ): Promise<
    RetrievalResult<
      StoredPassage<M>,
      | ScoredPassage<StoredPassage<M>>
      | Head<ScoredPassage<StoredPassage<M>>, GroupKeys>
    >[]
  > {
    const lists = await this.#retrieval.retrieveMany(queries, options);
    return lists.map((passages) => ({ passages, failures: new Map() }));
  }
}
