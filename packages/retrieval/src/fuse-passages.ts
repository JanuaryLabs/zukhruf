import type { Fusion, RankedDoc } from './fusion.ts';
import type { RankedPassage } from './ranked-passage.ts';
import type { Rescored } from './scored-passage.ts';

/** A list of items as a composite retriever got it, with its name and weight. */
export type PassageList<I extends RankedPassage> = {
  readonly name: string;
  readonly weight: number;
  readonly passages: readonly I[];
};

/**
 * Fuses lists of items on `Passage.id`, as Elasticsearch, OpenSearch and
 * Qdrant fuse ids and attach documents after (ADR 0007): each list becomes
 * one input of the fusion, the fusion gives the ids best first with their
 * scores, and each id gets the item of the first list that holds it, with
 * every field of that item but its score, which the fusion gives, and the
 * first vector that a list gives (ADR 0007, 2026-11-23; ADR 0024). An id
 * that no list holds, which only a host fusion can give, has no item to
 * attach, so it is a `TypeError`.
 *
 * A head of a grouping, an item with a `collapse` cell, fuses on its group
 * instead, as OpenSearch's hybrid collapse with distinct groups scores the
 * group of each subquery and fuses the groups (ADR 0028, amendment S7): the
 * doc of the fusion is the group, its id the JSON of the values of the
 * outermost field, and the group gets the head of the list that ranks it
 * highest, the first of those lists on a tie, with that head's vector, or
 * one that another list gives for the same passage.
 */
export function fusePassages<I extends RankedPassage, F>(
  fusion: Fusion<RankedDoc & F>,
  lists: readonly PassageList<I & F>[],
): Rescored<I>[] {
  const fused = fusion.fuse(
    lists.map(({ name, weight, passages }) => ({
      name,
      weight,
      docs: passages.map((item) => ({ ...item, id: keyOf(item) })),
    })),
  );
  const found = new Map<string, Found<I>>();
  const vectors = new Map<string, RankedPassage['vector']>();
  for (const { passages } of lists) {
    for (const [rank, item] of passages.entries()) {
      if (!vectors.has(item.passage.id) && item.vector !== undefined) {
        vectors.set(item.passage.id, item.vector);
      }
      const key = keyOf(item);
      const entry = found.get(key);
      if (entry === undefined || (isHead(item) && rank < entry.rank)) {
        found.set(key, { item, rank });
      }
    }
  }
  return fused.map(({ id, score }) => {
    const entry = found.get(id);
    if (entry === undefined) {
      throw new TypeError(
        `The fusion gave ${id}, which no list holds: a fusion gives only the ids of its inputs`,
      );
    }
    const { item } = entry;
    const vector = item.vector ?? vectors.get(item.passage.id);
    return vector === undefined
      ? { ...item, score }
      : { ...item, score, vector };
  });
}

type Found<I extends RankedPassage> = {
  readonly item: I;
  readonly rank: number;
};

/** An item that a grouping gave: its `collapse` cell names its group. */
const isHead = (
  item: RankedPassage,
): item is RankedPassage & {
  readonly collapse: { readonly values: readonly unknown[] };
} =>
  'collapse' in item &&
  typeof item.collapse === 'object' &&
  item.collapse !== null &&
  'values' in item.collapse &&
  Array.isArray(item.collapse.values);

/** The id of an item's doc in the fusion: its group for a head, its passage id otherwise. */
const keyOf = (item: RankedPassage): string =>
  isHead(item) ? JSON.stringify(item.collapse.values) : item.passage.id;
