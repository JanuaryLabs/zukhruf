import type { AbsTaskRetrieval } from '../abstasks/retrieval.ts';
import type { QueryRow } from '../types/encoder-io.ts';
import {
  type RetrievalSplitOptions,
  loadRetrievalSplit,
} from './retrieval-split.ts';

// The vars of the promptfoo test of one query: its text, its id, which
// RetrievalProvider answers, and its qrels as the object of document ids and
// grades that QrelsVarsCase of @zukhruf/evals/ranking reads.
export type RetrievalTestVars = {
  readonly query: QueryRow['text'];
  readonly queryId: string;
  readonly expected: Readonly<Record<string, number>>;
};

export type RetrievalTest = { readonly vars: RetrievalTestVars };

// One promptfoo test for each query of a split that has qrels. MTEB evaluates
// only those (filterQueriesWithoutPositives); a query whose qrels all have the
// grade 0 keeps its test.
export async function retrievalTests(
  task: AbsTaskRetrieval,
  options: RetrievalSplitOptions = {},
): Promise<RetrievalTest[]> {
  const { data } = await loadRetrievalSplit(task, options);
  return data.queries.flatMap((query) => {
    const qrels = data.relevantDocs.get(query.id);
    if (qrels === undefined || qrels.size === 0) return [];
    return [
      {
        vars: {
          query: query.text,
          queryId: query.id,
          expected: Object.fromEntries(qrels),
        },
      },
    ];
  });
}
