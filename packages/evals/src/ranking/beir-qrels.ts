import { RefusedDataError } from '../refused-data-error.ts';
import { Judgments, type QrelsFormat, gradeLines } from './qrels-format.ts';
import type { Qrels } from './qrels.ts';

/** BEIR's qrels TSV, a header and then `query<TAB>document<TAB>grade` rows, as BEIR's GenericDataLoader reads it. */
export class BeirQrels implements QrelsFormat {
  parse(tsv: string): Qrels {
    const grades = new Judgments("BEIR's qrels TSV");
    const lines = tsv.split('\n');
    // A newline ends the last row and starts no row of its own.
    if (lines.at(-1) === '') lines.pop();
    // BEIR's next(reader) skips the first line, whatever it holds
    // (beir/datasets/data_loader.py:126).
    for (const [index, line] of lines.entries()) {
      if (index === 0) continue;
      const fields = line.replace(/\r$/, '').split('\t');
      const [query, document, grade] = fields;
      if (query === undefined || document === undefined || grade === undefined)
        throw new RefusedDataError(
          `Line ${index + 1} of BEIR's qrels TSV has 3 fields split by tabs, query document grade, not ${fields.length}: ${JSON.stringify(line)}`,
        );
      // BEIR reads the file with csv.reader and its default quote character
      // (data_loader.py:121-125), so a field that starts with a double quote
      // is a quoted field there, and another text here.
      if (fields.some((field) => field.startsWith('"')))
        throw new RefusedDataError(
          `Line ${index + 1} of BEIR's qrels TSV has a field that starts with a double quote, which BEIR reads as a quoted field: ${JSON.stringify(line)}`,
        );
      grades.add(
        `Line ${index + 1} of BEIR's qrels TSV`,
        query,
        document,
        grade,
      );
    }
    return grades.qrels();
  }

  /** The header `query-id\tcorpus-id\tscore`, then a row for each grade. */
  stringify(qrels: Qrels): string {
    return (
      'query-id\tcorpus-id\tscore\n' +
      gradeLines(
        qrels,
        (query, document, grade) =>
          `${tsvId(query)}\t${tsvId(document)}\t${grade}\n`,
      )
    );
  }
}

// Python's text mode reads \r as a line break too, and BEIR's csv.reader
// splits on the tab and unquotes a field that starts with a double quote.
function tsvId(id: string): string {
  if (/[\t\n\r]/.test(id) || id.startsWith('"'))
    throw new RangeError(
      `BEIR's qrels TSV cannot hold the id ${JSON.stringify(id)}: a reader splits a row on a tab or a line break, and unquotes a field that starts with a double quote`,
    );
  return id;
}
