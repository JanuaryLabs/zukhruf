import { compareStrings } from '@zukhruf/python';

/** One document of a run and its score (ir_measures' ScoredDoc). */
export type ScoredDocument = { readonly id: string; readonly score: number };

// trec_eval 10.0's order of the documents of a query: the score as a double
// from the highest, then the greater id by code points (form_res_rels.c;
// ranking ADR 0002). RankingComparer, Run#ranked and Run#toTrec order by it,
// so a run that the package writes reads back in the order that it scores.
export function inTrecOrder<Document extends ScoredDocument>(
  documents: readonly Document[],
): Document[] {
  return documents.toSorted(
    (left, right) =>
      right.score - left.score || compareStrings(right.id, left.id),
  );
}
