import type { CheckedRetrieveOptions } from '../count.ts';
import type { ModelIdentity } from '../model-identity.ts';
import type { Metadata, StoredPassage } from '../passage.ts';
import type { ScoredPassage } from '../scored-passage.ts';
import type { SqlServerPassageVectors } from './sqlserver-passage-vectors.ts';

/**
 * Strategy (GoF): one way to find, in SQL Server, the passages whose vectors
 * are nearest to the query vectors; `SqlServerEmbeddingRetriever` holds one
 * and runs the steps around it (ADR 0010). `ExactSearch` compares every
 * vector; `ApproximateSearch` walks a DiskANN index of version 3.
 */
export interface SqlServerVectorSearch<M extends Metadata> {
  /** The passage vectors that the search reads; a search of another engine reads another class, so the retriever refuses it. */
  readonly vectors: SqlServerPassageVectors<M>;
  /** The model identities of the vectors that the search reads, in binary order of their text. */
  storedIdentities(signal: AbortSignal | undefined): Promise<ModelIdentity[]>;
  /**
   * One list for each query vector, in the order of the vectors, among the
   * vectors of the identity: the `topK` nearest that pass the filter, best
   * first, each scored by its cosine similarity to the query vector.
   */
  search(
    vectors: readonly (readonly number[])[],
    identity: ModelIdentity,
    options: CheckedRetrieveOptions<StoredPassage<M>>,
  ): Promise<ScoredPassage<StoredPassage<M>>[][]>;
}
