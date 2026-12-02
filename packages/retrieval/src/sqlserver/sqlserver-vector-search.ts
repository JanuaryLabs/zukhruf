import type { CheckedRetrieveOptions } from '../count.ts';
import type { GroupKeys, Grouping, Head } from '../grouping.ts';
import type { ModelIdentity } from '../model-identity.ts';
import type { Metadata, StoredPassage } from '../passage.ts';
import type { ScoredPassage } from '../scored-passage.ts';
import type { SqlServerPassageVectors } from './sqlserver-passage-vectors.ts';

/**
 * Strategy (GoF): one way to find, in SQL Server, the passages whose vectors
 * are nearest to the query vectors; `SqlServerEmbeddingRetriever` holds one
 * and runs the steps around it (ADR 0010). `ExactSearch` compares every
 * vector, so it groups every hit; `ApproximateSearch` walks a DiskANN index
 * of version 3, and groups by Qdrant's best-effort walk, one `FieldCollapse`
 * of `MaxScore` only (ADR 0028). `G` is the groupings that the search runs:
 * `never` for none.
 */
export interface SqlServerVectorSearch<M extends Metadata, in G = never> {
  /** The passage vectors that the search reads; a search of another engine reads another class, so the retriever refuses it. */
  readonly vectors: SqlServerPassageVectors<M>;
  /** A type only, never set: the groupings that the search runs. */
  readonly groupings?: (grouping: G) => void;
  /** The model identities of the vectors that the search reads, in binary order of their text. */
  storedIdentities(signal: AbortSignal | undefined): Promise<ModelIdentity[]>;
  /**
   * One list for each query vector, in the order of the vectors, among the
   * vectors of the identity: the `topK` nearest that pass the filter, best
   * first, each scored by its cosine similarity to the query vector; under a
   * grouping, the `topK` heads, each scored by its group.
   */
  search(
    vectors: readonly (readonly number[])[],
    identity: ModelIdentity,
    options: CheckedRetrieveOptions<StoredPassage<M>>,
    grouping: G | undefined,
  ): Promise<
    (
      | ScoredPassage<StoredPassage<M>>
      | Head<ScoredPassage<StoredPassage<M>>, GroupKeys>
    )[][]
  >;
}
