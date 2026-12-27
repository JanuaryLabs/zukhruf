import type { FileSystem } from '@zukhruf/fs';

import { RefusedDataError } from '../refused-data-error.ts';
import { QrelsBuilder } from './qrels-builder.ts';
import type { Qrels } from './qrels.ts';
import type { RowFile } from './row-file.ts';

/** The qrels of a Hugging Face retrieval dataset from the rows of their files. */
export async function readQrels(
  fileSystem: FileSystem,
  files: readonly RowFile[],
): Promise<Qrels> {
  const qrels = new QrelsBuilder();
  for (const file of files)
    for await (const { row } of file.rows(fileSystem)) qrels.add(row);
  // A refused row names its file, and the builder knows none.
  try {
    return qrels.build();
  } catch (error) {
    if (!(error instanceof RefusedDataError)) throw error;
    const names = files.map(({ name }) => name).join(', ');
    throw new RefusedDataError(`${names}: ${error.message}`);
  }
}
