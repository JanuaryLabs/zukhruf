import { emptyId } from './empty-id.ts';
import { type ScoredDocument, inTrecOrder } from './scored-document.ts';
import { holdsTrecSpace } from './trec-lines.ts';

/**
 * One system's scored documents for each query, and the run's name (ranx
 * Run, trec_eval's run_id). A run may answer no query, as pytrec_eval and
 * trec_eval score an empty run. Each query holds one document or more, each
 * document once, with a finite score, and no id is the empty string (ranking
 * ADR 0029). An id with white space is an id, which no TREC file can hold.
 */
export class Run {
  readonly name: string;
  readonly queries: ReadonlySet<string>;
  readonly #ranked: ReadonlyMap<string, readonly ScoredDocument[]>;

  constructor(
    documents: ReadonlyMap<string, readonly ScoredDocument[]>,
    { name }: { readonly name: string },
  ) {
    if (name === '' || holdsTrecSpace(name))
      throw new RangeError(
        `The name of a run is one word, as a TREC run line holds it, not ${JSON.stringify(name)}`,
      );
    const ranked = new Map<string, readonly ScoredDocument[]>();
    for (const [query, scored] of documents) {
      if (query === '') throw new RangeError(emptyId('A query id of the run'));
      if (scored.length === 0)
        throw new RangeError(
          `The query "${query}" of the run has one document or more, not none`,
        );
      const seen = new Set<string>();
      for (const { id, score } of scored) {
        if (id === '')
          throw new RangeError(
            emptyId(`A document id of the query "${query}" of the run`),
          );
        if (seen.has(id))
          throw new RangeError(
            `The run lists the document "${id}" of the query "${query}" twice`,
          );
        seen.add(id);
        if (!Number.isFinite(score))
          throw new RangeError(
            `The score of the document "${id}" of the query "${query}" is a finite number, not ${score}`,
          );
      }
      ranked.set(
        query,
        inTrecOrder(scored).map(({ id, score }) => ({ id, score })),
      );
    }
    this.name = name;
    this.#ranked = ranked;
    this.queries = new Set(ranked.keys());
  }

  /** The documents of the query in trec_eval's order: the score from the highest, then the greater id. */
  ranked(query: string): readonly ScoredDocument[] {
    const found = this.#ranked.get(query);
    if (found === undefined)
      throw new RangeError(`The run holds no query "${query}"`);
    return found;
  }
}
