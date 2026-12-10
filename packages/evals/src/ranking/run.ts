import { type ScoredDocument, inTrecOrder } from './scored-document.ts';
import { holdsTrecSpace, trecId, trecLines } from './trec-lines.ts';

// A score as both trec_eval's strtod and Python's float(), the reader of
// pytrec_eval, ranx and ir_measures, read it whole: a decimal number with an
// optional sign, fraction and exponent. strtod also reads hex, and float()
// also reads underscores, and each of them reads the other's form otherwise
// or not at all.
const DECIMAL = /^[+-]?(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$/;

/**
 * One system's scored documents for each query, and the run's name (ranx
 * Run, trec_eval's run_id). Each query holds one document or more, each
 * document once, with a finite score, so a run can always be written to a
 * TREC file and read back the same.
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
    if (documents.size === 0)
      throw new RangeError('A run holds one query or more, not none');
    const ranked = new Map<string, readonly ScoredDocument[]>();
    for (const [query, scored] of documents) {
      if (scored.length === 0)
        throw new RangeError(
          `The query "${query}" of the run has one document or more, not none`,
        );
      const seen = new Set<string>();
      for (const { id, score } of scored) {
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

  /**
   * Reads TREC run lines, `query iteration document rank score name`, as
   * trec_eval reads them: the iteration and the rank are dropped, a field
   * after the name is ignored, and the name is the one of the last line.
   */
  static fromTrec(text: string): Run {
    const scores = new Map<string, Map<string, number>>();
    let name: string | undefined;
    for (const { number, text: line, fields } of trecLines(text)) {
      const [query, , document, , score, runName] = fields;
      if (
        query === undefined ||
        document === undefined ||
        score === undefined ||
        runName === undefined
      )
        throw new RangeError(
          `Line ${number} of the TREC run has 6 fields or more, query iteration document rank score name, not ${fields.length}: ${JSON.stringify(line)}`,
        );
      const value = Number(score);
      if (!DECIMAL.test(score) || !Number.isFinite(value))
        throw new RangeError(
          `Line ${number} of the TREC run: the score of "${document}" is a finite decimal number, not ${JSON.stringify(score)}`,
        );
      const scored = scores.get(query) ?? new Map<string, number>();
      // trec_eval refuses a document listed twice for a query
      // (form_res_rels.c:132-137), and pytrec_eval's parse_run asserts it.
      if (scored.has(document))
        throw new RangeError(
          `Line ${number} of the TREC run lists the document "${document}" of the query "${query}" a second time`,
        );
      scores.set(query, scored.set(document, value));
      name = runName;
    }
    if (name === undefined)
      throw new RangeError('The TREC run holds no result');
    return new Run(
      new Map(
        scores
          .entries()
          .map(([query, scored]) => [
            query,
            [...scored].map(([id, score]) => ({ id, score })),
          ]),
      ),
      { name },
    );
  }

  /** The documents of the query in trec_eval's order: the score from the highest, then the greater id. */
  ranked(query: string): readonly ScoredDocument[] {
    const found = this.#ranked.get(query);
    if (found === undefined)
      throw new RangeError(`The run holds no query "${query}"`);
    return found;
  }

  /** TREC run lines, `query Q0 document rank score name`, in trec_eval's order with the rank from 1, each ending with a newline. */
  toTrec(): string {
    return [...this.#ranked]
      .flatMap(([query, ranked]) =>
        ranked.map(
          ({ id, score }, place) =>
            `${trecId(query)} Q0 ${trecId(id)} ${place + 1} ${score} ${this.name}\n`,
        ),
      )
      .join('');
  }
}
