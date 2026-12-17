import type { FileSystem } from '@zukhruf/fs';

import { Judgments, gradeLines } from './qrels-format.ts';
import type { Qrels } from './qrels.ts';
import type { RowFile } from './row.ts';

/**
 * The qrels of a Hugging Face retrieval dataset from the rows of their files,
 * each row a grade with `query-id`, `corpus-id` and `score`, as MTEB's
 * RetrievalDatasetLoader reads them (retrieval_dataset_loaders.py:203-211):
 * an id that is a number is its string, and a score is a whole number or its
 * string, as mteb/scifact writes "1", or a whole parquet `DOUBLE` or `INT64`.
 */
export async function readQrels(
  fileSystem: FileSystem,
  files: readonly RowFile[],
): Promise<Qrels> {
  const grades = new Judgments(files.map(({ name }) => name).join(', '));
  for (const file of files)
    for await (const { row } of file.rows(fileSystem)) {
      const score = row.field('score');
      if (
        typeof score !== 'number' &&
        typeof score !== 'string' &&
        typeof score !== 'bigint'
      )
        throw row.typeError('score', 'a whole number or its string', score);
      grades.add(
        row.where,
        row.id(['query-id']),
        row.id(['corpus-id']),
        String(score),
      );
    }
  return grades.qrels();
}

/** A line `{"query-id":…,"corpus-id":…,"score":…}` for each grade, the score a number. */
export function qrelsLines(qrels: Qrels): string {
  return gradeLines(
    qrels,
    (query, document, score) =>
      `${JSON.stringify({ 'query-id': query, 'corpus-id': document, score })}\n`,
  );
}
