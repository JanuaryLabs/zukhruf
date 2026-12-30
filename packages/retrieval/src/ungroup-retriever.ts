import type { NullPolicy } from './grouping.ts';
import type { StoredPassage } from './passage.ts';
import type { QueryType } from './query-bundle.ts';
import type { RankedPassage } from './ranked-passage.ts';
import type { RetrievalResult } from './retrieval-result.ts';
import type { RetrieveOptions } from './retrieve-options.ts';
import type { Retriever } from './retriever.ts';
import {
  type UnavailableErrorClass,
  unavailableOf,
} from './unavailable-error.ts';

/** An item of a grouping: a head, with its groups and, under an `InnerHits`, its members. */
export type GroupedPassage<P extends StoredPassage> = RankedPassage<P> & {
  readonly collapse: {
    readonly field: string;
    readonly nullPolicy: NullPolicy;
    readonly values: readonly unknown[];
  };
  readonly innerHits?: unknown;
};

/** A head as a plain item: every field but its groups and its members. */
export type Ungrouped<I extends RankedPassage> = Omit<
  I,
  'collapse' | 'innerHits' | 'vector'
> & { readonly vector?: readonly number[] };

/**
 * Gives the heads of a grouped retriever as plain items, as dplyr's
 * `ungroup()` keeps the rows and drops their grouping: each head keeps every
 * field but `collapse` and `innerHits`, its score included, in the order of
 * its retriever (ADR 0024). A fusion merges grouped retrievers on the group
 * and plain ones on the passage id, and does not compile over both (ADR
 * 0028, amendment S7); under it a grouped retriever fuses beside plain ones,
 * on the passage id, so a host opts into a fusion where a group can come
 * back more than once. The call, its options and its failures pass through
 * unchanged.
 */
export class UngroupRetriever<
  in Q extends QueryType,
  // `in out P`: a filter puts P in a parameter as well (ADR 0015).
  in out P extends StoredPassage,
  out I extends GroupedPassage<P>,
> implements Retriever<Q, P, Ungrouped<I>> {
  readonly unavailable: readonly UnavailableErrorClass[];
  readonly #retriever: Retriever<Q, P, I>;

  constructor(options: { readonly retriever: Retriever<Q, P, I> }) {
    this.#retriever = options.retriever;
    this.unavailable = unavailableOf(
      'The retriever of an UngroupRetriever',
      options.retriever,
    );
  }

  async retrieve(
    query: Q,
    options?: RetrieveOptions<P>,
  ): Promise<RetrievalResult<P, Ungrouped<I>>> {
    const { passages, failures } = await this.#retriever.retrieve(
      query,
      options,
    );
    return {
      passages: passages.map(({ collapse, innerHits, vector, ...item }) =>
        vector === undefined ? item : { ...item, vector },
      ),
      failures,
    };
  }
}
