import type { Passage, StoredPassage } from './passage.ts';
import type { Postprocessor } from './postprocessor.ts';
import type { RankedPassage } from './ranked-passage.ts';
import type { UnavailableErrorClass } from './unavailable-error.ts';

/**
 * A passage field or `metadata.<key>` of the passage type: the keys of
 * `FilterFields<P>`, written as a union so that TypeScript 7.0 reads a key of
 * a generic `P` from its constraint, where it leaves the keys of the mapped
 * type unresolved (ADR 0033).
 */
export type PassageField<P extends Passage> =
  | (keyof P & ('source' | 'seq' | 'start' | 'end'))
  | `metadata.${keyof P['metadata'] & string}`;

/**
 * The passages that `postprocess` takes: those of `P` whose metadata has the
 * key of `F`. Each key is optional, so a key that the passages hold as
 * optional passes, and a metadata type that has none of the keys fails, as
 * TypeScript refuses an object with no property of a type whose properties
 * are all optional. It is a constraint, not a conditional type, so it holds
 * for passages of a type parameter too (ADR 0033).
 */
export type PassageWithField<P extends Passage, F extends string> = Omit<
  P,
  'metadata'
> & {
  readonly metadata: {
    readonly [K in F extends `metadata.${infer Key}` ? Key : never]?: unknown;
  };
};

/** The options of a Collapse. */
export type CollapseOptions<F extends string> = {
  /**
   * A passage field or `metadata.<key>` of the passage type, as in a filter:
   * `'source'` when absent, the passages of one document, which every
   * passage names (ADR 0031).
   */
  readonly field?: F;
  /** How many passages each value keeps: 1 when absent. */
  readonly size?: number;
  /**
   * What a passage without a value for the field (absent or null) is, as
   * Solr's `nullPolicy`: `'collapse'` (when absent) puts them in one group,
   * of which `size` passages stay; `'expand'` makes each its own group, so
   * each stays.
   */
  readonly nullPolicy?: 'collapse' | 'expand';
};

/**
 * Keeps the first `size` passages of each value of a field, in the order of
 * the list, as Elasticsearch's `collapse` keeps the top hit of each key in
 * the order of the search's sort and Vespa's `collapsesize` keeps that many
 * (ADR 0008). A list is best first, so the first passages of a value are its
 * best; it reads no score, so it keeps the order of a postprocessor before
 * it, such as the picks of `MaximalMarginalRelevance`, and serves a list of
 * order only as a scored one (#5400). The field is a passage field or
 * `metadata.<key>` of the passage type, as in a filter, so a field that the
 * passages lack does not compile: neither in the constructor with a type
 * argument `P`, nor in `postprocess`, which takes only passages that have the
 * field `F` (ADR 0015, ADR 0033). The passages without a value for the field
 * (absent or null) are one group, as Elasticsearch and OpenSearch put a hit
 * without a value in the group null (their grouping collectors; their docs
 * do not say). With `nullPolicy: 'expand'` each is its own group, as Solr's
 * `nullPolicy=expand` and as Vespa keeps a hit without a value: a list fused
 * from sources where only some passages carry the field keeps every
 * passage without it (ADR 0025).
 *
 * It serves lists that no engine holds: a live source, a host retriever over
 * an API, a fusion of mixed sources. An engine retriever collapses stored
 * passages in its SQL with a `FieldCollapse` (ADR 0028).
 *
 * In a `PostprocessingRetriever` it runs on the rank window, so a window
 * that one value fills leaves fewer passages than the call's `topK`, and the
 * call gives that short list, as OpenSearch's collapse processor gives fewer
 * than `size` hits. A wider `rankWindowSize` reads past them, as OpenSearch's
 * `oversample` does; for N groups of stored passages, collapse in the engine
 * retriever, which counts groups in its SQL (ADR 0028).
 *
 * A Collapse is a `Postprocessor<P>`, also for a `P` that is a type
 * parameter, so a composition generic over its passage type holds one
 * (ADR 0033).
 */
export class Collapse<
  P extends Passage = StoredPassage,
  F extends PassageField<P> = PassageField<P>,
> implements Postprocessor<P> {
  readonly unavailable: readonly UnavailableErrorClass[] = [];
  readonly #field: string;
  readonly #size: number;
  readonly #expandNulls: boolean;

  // TypeScript cannot read `P` back from a field name, so `P` is the type
  // argument, or `StoredPassage` when there is none; `F` is the field as
  // written.
  constructor(options?: CollapseOptions<F>) {
    this.#field = options?.field ?? 'source';
    this.#size = options?.size ?? 1;
    this.#expandNulls = options?.nullPolicy === 'expand';
  }

  async postprocess<I extends RankedPassage<PassageWithField<P, F>>>(
    passages: readonly I[],
    _query?: string,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<I[]> {
    options.signal?.throwIfAborted();
    const kept = new Map<unknown, number>();
    return passages.filter(({ passage }) => {
      const key = this.#value(passage) ?? null;
      if (key === null && this.#expandNulls) return true;
      const count = kept.get(key) ?? 0;
      kept.set(key, count + 1);
      return count < this.#size;
    });
  }

  #value(passage: Passage): unknown {
    const field = this.#field;
    // A stored field is a field of the passage; a passage type without it
    // gives no such field to the constructor.
    const fields: Readonly<Record<string, unknown>> = passage;
    return field === 'source' ||
      field === 'seq' ||
      field === 'start' ||
      field === 'end'
      ? fields[field]
      : passage.metadata[field.slice('metadata.'.length)];
  }
}
