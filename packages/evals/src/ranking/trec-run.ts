import type { RunFormat } from './run-format.ts';
import { Run } from './run.ts';
import { trecId, trecLines } from './trec-lines.ts';

// A score as both trec_eval's strtod and Python's float(), the reader of
// pytrec_eval, ranx and ir_measures, read it whole: a decimal number with an
// optional sign, fraction and exponent. strtod also reads hex, and float()
// also reads underscores, and each of them reads the other's form otherwise
// or not at all.
const DECIMAL = /^[+-]?(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$/;

/** TREC run lines, `query iteration document rank score name`. */
export class TrecRun implements RunFormat {
  /**
   * Reads the lines as trec_eval reads them: the iteration and the rank are
   * dropped, a field after the name is ignored, and the name is the one of
   * the last line.
   */
  parse(text: string): Run {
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

  /** `query Q0 document rank score name` lines in trec_eval's order with the rank from 1, each ending with a newline. */
  stringify(run: Run): string {
    return [...run.queries]
      .flatMap((query) =>
        run
          .ranked(query)
          .map(
            ({ id, score }, place) =>
              `${trecId(query)} Q0 ${trecId(id)} ${place + 1} ${score} ${run.name}\n`,
          ),
      )
      .join('');
  }
}
