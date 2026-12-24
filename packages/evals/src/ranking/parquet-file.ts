import type { FileHandle } from 'node:fs/promises';

import {
  type AsyncBuffer,
  type FileMetaData,
  parquetMetadataAsync,
  parquetReadObjects,
} from 'hyparquet';
import { compressors } from 'hyparquet-compressors';

import type { FileSystem } from '@zukhruf/fs';

import { type Placed, Row, type RowFile } from './row.ts';

/**
 * A parquet file, which hyparquet reads one row group at a time, with every
 * codec that hyparquet-compressors adds to SNAPPY (ranking ADR 0022). The
 * place of a row is its number in the file, from 0, so a read of one row
 * decodes only the row group that holds it.
 */
export class ParquetFile implements RowFile {
  readonly name: string;

  constructor(name: string) {
    this.name = name;
  }

  async *rows(fileSystem: FileSystem): AsyncGenerator<Placed> {
    await using handle = await fileSystem.open(this.name);
    const file = await asyncBuffer(handle, this.name);
    const metadata = await readMetadata(file, this.name);
    let rowStart = 0;
    for (const group of metadata.row_groups) {
      const rowEnd = rowStart + Number(group.num_rows);
      const rows = await read(file, metadata, rowStart, rowEnd);
      for (const [index, fields] of rows.entries())
        yield {
          at: rowStart + index,
          row: this.#row(rowStart + index, fields),
        };
      rowStart = rowEnd;
    }
  }

  async row(fileSystem: FileSystem, at: number): Promise<Row | undefined> {
    await using handle = await fileSystem.open(this.name);
    const file = await asyncBuffer(handle, this.name);
    const metadata = await readMetadata(file, this.name);
    const [fields] = await read(file, metadata, at, at + 1);
    return fields === undefined ? undefined : this.#row(at, fields);
  }

  place(at: number): string {
    return `row ${at + 1}`;
  }

  // A null of parquet is a value that the row lacks, as datasets reads it as
  // None, so the row has no such field.
  #row(at: number, fields: Readonly<Record<string, unknown>>): Row {
    return new Row(
      `Row ${at + 1} of ${this.name}`,
      Object.fromEntries(
        Object.entries(fields).filter(([, value]) => value !== null),
      ),
    );
  }
}

// hyparquet refuses a file that holds no parquet footer, such as one cut short
// after the read, with these messages (src/metadata.js).
const NOT_PARQUET =
  /^parquet (?:file invalid|file is too short|metadata length)/;

async function readMetadata(
  file: AsyncBuffer,
  name: string,
): Promise<FileMetaData> {
  try {
    return await parquetMetadataAsync(file);
  } catch (error) {
    if (Error.isError(error) && NOT_PARQUET.test(error.message))
      throw new SyntaxError(`${name} is not a parquet file: ${error.message}`, {
        cause: error,
      });
    throw error;
  }
}

function read(
  file: AsyncBuffer,
  metadata: FileMetaData,
  rowStart: number,
  rowEnd: number,
): Promise<Record<string, unknown>[]> {
  return parquetReadObjects({
    file,
    metadata,
    rowStart,
    rowEnd,
    compressors,
  });
}

// hyparquet reads a file through an AsyncBuffer: each slice is one positional
// read of the open file, and a short read is refused. A copy of offers-evals'
// recordsOf (apps/sob/src/tests.ts); see docs/copied-code.md.
async function asyncBuffer(
  handle: FileHandle,
  name: string,
): Promise<AsyncBuffer> {
  const { size } = await handle.stat();
  return {
    byteLength: size,
    async slice(start, end = size) {
      const bytes = new Uint8Array(end - start);
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, start);
      if (bytesRead !== bytes.length)
        throw new Error(
          `${name} gave ${bytesRead} of the ${bytes.length} bytes at ${start}`,
        );
      return bytes.buffer;
    },
  };
}
