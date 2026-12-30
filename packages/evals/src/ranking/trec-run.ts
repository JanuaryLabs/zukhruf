import {
  FieldCountError,
  OtherRunError,
  RefusedValueError,
  RepeatedEntryError,
} from '../refused-data-error.ts';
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
   * a line whose name is another is an `OtherRunError`. Each line that this
   * refuses is a `RefusedDataError`.
   */
  parse(text: string, { name }: { readonly name: string }): Run {
    const scores = new Map<string, Map<string, number>>();
    for (const { number, text: line, fields } of trecLines(text)) {
      const where = `line ${number}`;
      const [query, , document, , score, runName] = fields;
      if (
        query === undefined ||
        document === undefined ||
        score === undefined ||
        runName === undefined
      )
        throw new FieldCountError({
          where,
          format: 'trec-run',
          given: fields.length,
          line,
        });
      if (runName !== name) throw new OtherRunError(where, runName, name);
      const value = Number(score);
      if (!DECIMAL.test(score) || !Number.isFinite(value))
        throw new RefusedValueError({
          where,
          what: `the score of "${document}"`,
          expected: 'a finite decimal number',
          given: score,
        });
      const scored = scores.get(query) ?? new Map<string, number>();
      // trec_eval refuses a document listed twice for a query
      // (form_res_rels.c:132-137), and pytrec_eval's parse_run asserts it.
      if (scored.has(document))
        throw new RepeatedEntryError(where, {
          kind: 'document',
          document,
          query,
        });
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
