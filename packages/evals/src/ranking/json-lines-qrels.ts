import { JsonLines } from './json-lines.ts';
import { Judgments, type QrelsFormat, gradeLines } from './qrels-format.ts';
import type { Qrels } from './qrels.ts';

// The qrels of a Hugging Face retrieval dataset, a JSON object for each grade
// with `query-id`, `corpus-id` and `score`, as MTEB's RetrievalDatasetLoader
// reads them (retrieval_dataset_loaders.py:203-211): an id that is a number
// is its string, and a score is a whole number or its string, as mteb/scifact
// writes "1".
export class JsonLinesQrels implements QrelsFormat {
  readonly #name: string;

  constructor(name: string) {
    this.#name = name;
  }

  parse(text: string): Qrels {
    const grades = new Judgments(this.#name);
    for (const row of new JsonLines(this.#name, text)) {
      const score = row.field('score');
      if (typeof score !== 'number' && typeof score !== 'string')
        throw row.typeError('score', 'a whole number or its string', score);
      grades.add(
        row.line,
        row.id(['query-id']),
        row.id(['corpus-id']),
        String(score),
      );
    }
    return grades.qrels();
  }

  /** A line `{"query-id":…,"corpus-id":…,"score":…}` for each grade, the score a number. */
  stringify(qrels: Qrels): string {
    return gradeLines(
      qrels,
      (query, document, score) =>
        `${JSON.stringify({ 'query-id': query, 'corpus-id': document, score })}\n`,
    );
  }
}
