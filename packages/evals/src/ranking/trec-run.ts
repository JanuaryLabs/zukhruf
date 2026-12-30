import { RefusedDataError } from '../refused-data-error.ts';
import type { RunFormat } from './run-format.ts';
import { Run } from './run.ts';
import { DECIMAL, trecId, trecLines } from './trec-lines.ts';

/** TREC run lines, `query iteration document rank score name`. */
export class TrecRun implements RunFormat {
  /**
   * Reads the lines as trec_eval reads them: the iteration and the rank are
   * dropped, and a field after the name is ignored. The caller names the run,
   * as ranx's `Run.from_file(path, name=...)` does, since a file with no line
   * holds no name: text with no line is the run that answered no query, and
   * a line whose name is another is a `RefusedDataError`, as is each line
   * that this refuses.
   */
  parse(text: string, { name }: { readonly name: string }): Run {
    const scores = new Map<string, Map<string, number>>();
    for (const { number, text: line, fields } of trecLines(text)) {
      const [query, , document, , score, runName] = fields;
      if (
        query === undefined ||
        document === undefined ||
        score === undefined ||
        runName === undefined
      )
        throw new RefusedDataError(
          `a line of a TREC run has 6 fields or more, query iteration document rank score name, not ${fields.length}: ${JSON.stringify(line)}`,
          { where: `line ${number}` },
        );
      if (runName !== name)
        throw new RefusedDataError(
          `the line names the run ${JSON.stringify(runName)}, not ${JSON.stringify(name)}`,
          { where: `line ${number}` },
        );
      const value = Number(score);
      if (!DECIMAL.test(score) || !Number.isFinite(value))
        throw new RefusedDataError(
          `the score of "${document}" is a finite decimal number, not ${JSON.stringify(score)}`,
          { where: `line ${number}` },
        );
      const scored = scores.get(query) ?? new Map<string, number>();
      // trec_eval refuses a document listed twice for a query
      // (form_res_rels.c:132-137), and pytrec_eval's parse_run asserts it.
      if (scored.has(document))
        throw new RefusedDataError(
          `the document "${document}" of the query "${query}" is listed a second time`,
          { where: `line ${number}` },
        );
      scores.set(query, scored.set(document, value));
    }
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

  /** `query Q0 document rank score name` lines in trec_eval's order with the rank from 1, each ending with a newline; a run that answered no query is no line. */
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
