import { RefusedDataError } from '../refused-data-error.ts';
import { Judgments, type QrelsFormat, gradeLines } from './qrels-format.ts';
import type { Qrels } from './qrels.ts';
import { trecId, trecLines } from './trec-lines.ts';

/** TREC qrels lines, `query iteration document grade`, as trec_eval reads them. */
export class TrecQrels implements QrelsFormat {
  parse(text: string): Qrels {
    const grades = new Judgments();
    for (const { number, text: line, fields } of trecLines(text)) {
      const [query, , document, grade] = fields;
      if (
        fields.length !== 4 ||
        query === undefined ||
        document === undefined ||
        grade === undefined
      )
        throw new RefusedDataError(
          `a line of TREC qrels has 4 fields, query iteration document grade, not ${fields.length}: ${JSON.stringify(line)}`,
          { where: `line ${number}` },
        );
      grades.add(`line ${number}`, query, document, grade);
    }
    return grades.qrels();
  }

  /** TREC qrels lines, `query 0 document grade`, each ending with a newline. */
  stringify(qrels: Qrels): string {
    return gradeLines(
      qrels,
      (query, document, grade) =>
        `${trecId(query)} 0 ${trecId(document)} ${grade}\n`,
    );
  }
}
