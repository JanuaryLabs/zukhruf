import type { FileHandle } from 'node:fs/promises';

import {
  type AsyncBuffer,
  type FileMetaData,
  parquetMetadataAsync,
  parquetReadObjects,
} from 'hyparquet';
import { compressors } from 'hyparquet-compressors';

import type { FileSystem } from '@zukhruf/fs';

import { RefusedDataError } from '../refused-data-error.ts';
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
    const file = new Decoder(await asyncBuffer(handle, this.name), this.name);
    const metadata = await file.metadata();
    let rowStart = 0;
    for (const group of metadata.row_groups) {
      const rowEnd = rowStart + Number(group.num_rows);
      const rows = await file.rows(metadata, rowStart, rowEnd);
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
    const file = new Decoder(await asyncBuffer(handle, this.name), this.name);
    const [fields] = await file.rows(await file.metadata(), at, at + 1);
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

// What hyparquet decodes of one open file. hyparquet throws an Error, a
// TypeError or a RangeError for damaged bytes, by where they stop it, so each
// error of a decode is a refusal of what the file holds, but for the errors
// of the read of its bytes, which pass as they are.
class Decoder {
  readonly #file: AsyncBuffer;
  readonly #name: string;
  readonly #readErrors = new Set<unknown>();

  constructor(file: AsyncBuffer, name: string) {
    this.#name = name;
    this.#file = {
      byteLength: file.byteLength,
      slice: async (start, end = file.byteLength) => {
        // Damaged metadata names bytes that the file does not have.
        if (start < 0 || end < start || end > file.byteLength)
          throw new Error(
            `the bytes ${start} to ${end} are not in its ${file.byteLength} bytes`,
          );
        try {
          return await file.slice(start, end);
        } catch (error) {
          this.#readErrors.add(error);
          throw error;
        }
      },
    };
  }

  metadata(): Promise<FileMetaData> {
    return this.#decoded(() => parquetMetadataAsync(this.#file));
  }

  rows(
    metadata: FileMetaData,
    rowStart: number,
    rowEnd: number,
  ): Promise<Record<string, unknown>[]> {
    return this.#decoded(() =>
      parquetReadObjects({
        file: this.#file,
        metadata,
        rowStart,
        rowEnd,
        compressors,
      }),
    );
  }

  async #decoded<T>(decode: () => Promise<T>): Promise<T> {
    try {
      return await decode();
    } catch (error) {
      if (!Error.isError(error) || this.#readErrors.has(error)) throw error;
      const refusal = NOT_PARQUET.test(error.message)
        ? 'is not a parquet file'
        : 'cannot be decoded as parquet';
      throw new RefusedDataError(`${this.#name} ${refusal}: ${error.message}`, {
        cause: error,
      });
    }
  }
}

// The most bytes that one read asks for: Node cuts the length of a read to 32
// bits, so it refuses 2 GiB, and Linux gives less than that.
const READ_LENGTH = 2 ** 30;

// hyparquet reads a file through an AsyncBuffer: each slice is positional reads
// of the open file until it is full, since a read may give fewer bytes than it
// was asked for, and a slice that the file cannot fill is refused. A copy; see
// docs/copied-code.md.
async function asyncBuffer(
  handle: FileHandle,
  name: string,
): Promise<AsyncBuffer> {
  const { size } = await handle.stat();
  return {
    byteLength: size,
    async slice(start, end = size) {
      const bytes = new Uint8Array(end - start);
      let filled = 0;
      while (filled < bytes.length) {
        const { bytesRead } = await handle.read(
          bytes,
          filled,
          Math.min(bytes.length - filled, READ_LENGTH),
          start + filled,
        );
        if (bytesRead === 0)
          throw new Error(
            `${name} gave ${filled} of the ${bytes.length} bytes at ${start}`,
          );
        filled += bytesRead;
      }
      return bytes.buffer;
    },
  };
}
