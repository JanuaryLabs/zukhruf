import type { Qrels } from './qrels.ts';

type Document = { readonly title: string | undefined; readonly text: string };

/**
 * The corpus, the queries and the qrels of a retrieval eval: each query of
 * the collection is a query that the qrels judge. A `Layout` reads and
 * writes it.
 */
export class TestCollection {
  readonly corpus: ReadonlyMap<string, Document>;
  readonly queries: ReadonlyMap<string, string>;
  readonly qrels: Qrels;

  constructor({
    corpus,
    queries,
    qrels,
  }: {
    readonly corpus: ReadonlyMap<string, Document>;
    readonly queries: ReadonlyMap<string, string>;
    readonly qrels: Qrels;
  }) {
    // BEIR's load() reads the first document of the corpus
    // (beir/datasets/data_loader.py:79), so it fails on a folder with none.
    if (corpus.size === 0)
      throw new RangeError(
        'The corpus of a test collection holds one document or more, not none',
      );
    for (const query of qrels.queries)
      if (!queries.has(query))
        throw new RangeError(
          `The qrels of the test collection judge the query "${query}", which its queries lack`,
        );
    for (const query of queries.keys())
      if (!qrels.queries.has(query))
        throw new RangeError(
          `The test collection holds the query "${query}", which its qrels do not judge`,
        );
    this.corpus = new Map(corpus);
    this.queries = new Map(queries);
    this.qrels = qrels;
  }
}
