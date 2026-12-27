import type { FileHandle } from 'node:fs/promises';

import {
  type AsyncBuffer,
  type ColumnMetaData,
  type FileMetaData,
  type SchemaTree,
  parquetMetadataAsync,
  parquetReadObjects,
  parquetSchema,
} from 'hyparquet';
import { compressors } from 'hyparquet-compressors';

import { type FileSystem, RandomAccessFile } from '@zukhruf/fs';

import { RefusedDataError } from '../refused-data-error.ts';
import type { Placed, RowFile } from './row-file.ts';
import { Row, valueText } from './row.ts';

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
    const file = new Decoder(await this.#file(handle), this.name);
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
    const file = new Decoder(await this.#file(handle), this.name);
    const [fields] = await file.rows(await file.metadata(), at, at + 1);
    return fields === undefined ? undefined : this.#row(at, fields);
  }

  place(at: number): string {
    return `${this.name}: row ${at + 1}`;
  }

  async #file(handle: FileHandle): Promise<RandomAccessFile> {
    const { size } = await handle.stat();
    return new RandomAccessFile(handle, {
      path: this.name,
      byteLength: size,
      signal: undefined,
    });
  }

  // A null of parquet is a value that the row lacks, as datasets reads it as
  // None, so the row has no such field.
  #row(at: number, fields: Readonly<Record<string, unknown>>): Row {
    return new Row(
      this.place(at),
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

// hyparquet does not check the place of a column chunk: for one that lacks its
// offset and its size it asks for the bytes at NaN.
function assertChunksBeforeFooter(
  { row_groups }: FileMetaData,
  footerStart: bigint,
): void {
  for (const [group, { columns }] of row_groups.entries())
    for (const [place, { file_path, meta_data }] of columns.entries()) {
      // hyparquet refuses both when it plans the read of the row group.
      const inAnotherFile = file_path !== undefined && file_path !== '';
      if (inAnotherFile || meta_data === undefined) continue;
      if (!endsBefore(footerStart, meta_data))
        throw new Error(
          `column chunk ${place} of row group ${group} is not in the bytes before the footer`,
        );
    }
}

function endsBefore(
  footerStart: bigint,
  {
    data_page_offset: data,
    dictionary_page_offset: dictionary = 0n,
    total_compressed_size: size,
  }: ColumnMetaData,
): boolean {
  if (!isCount(data) || !isCount(dictionary) || !isCount(size)) return false;
  // Some writers give the offset 0 for no dictionary.
  return data <= footerStart && (dictionary || data) + size <= footerStart;
}

// hyparquet does not check the counts either: it builds as many rows as a row
// group counts, so a count that is far too high ends the process by memory.
// The row count of the whole file is not checked: some writers leave it at 0.
function assertCounts(metadata: FileMetaData): void {
  const leaves = parquetSchema(metadata).children.flatMap((column) =>
    leavesIn(column, false),
  );
  for (const [group, { num_rows, columns }] of metadata.row_groups.entries()) {
    if (!isCount(num_rows))
      throw new Error(
        `the row count of row group ${group} is a whole number of 0 or more, not ${valueText(num_rows)}`,
      );
    if (columns.length !== leaves.length)
      throw new Error(
        `row group ${group} has ${leaves.length} column chunks, one for each column of the schema, not ${columns.length}`,
      );
    for (const [place, { name, repeated }] of leaves.entries()) {
      const chunk = columns[place]?.meta_data;
      // hyparquet refuses it when it plans the read of the row group.
      if (chunk === undefined) continue;
      const { num_values } = chunk;
      // A function, since the text of each good chunk costs far more than its
      // checks.
      const counts = () =>
        `column chunk ${place} of row group ${group}, ${valueText(name)}, counts ${num_rows} values`;
      // A null counts as a value, and so does an empty list.
      if (!isCount(num_values) || num_values < num_rows)
        throw new Error(
          `${counts()} or more, at least one for each row, not ${valueText(num_values)}`,
        );
      if (!repeated && num_values !== num_rows)
        throw new Error(
          `${counts()}, one for each row, not ${valueText(num_values)}`,
        );
    }
  }
}

// A column of the schema that has a column chunk of its own.
interface Leaf {
  readonly name: string;
  // Whether one row can hold several of its values, as a list does.
  readonly repeated: boolean;
}

// The format gives the column chunks of a row group in the order of the leaves.
function leavesIn(
  { path, element, children }: SchemaTree,
  inRepeated: boolean,
): Leaf[] {
  const repeated = inRepeated || element.repetition_type === 'REPEATED';
  if (children.length > 0)
    return children.flatMap((child) => leavesIn(child, repeated));
  // Only a group has no type, and a group with no children has no chunk.
  return element.type === undefined ? [] : [{ name: path.join('.'), repeated }];
}

// hyparquet types a field that damaged metadata lacks as if it were there.
function isCount(field: unknown): field is bigint {
  return typeof field === 'bigint' && field >= 0n;
}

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
      slice: (start, end) => {
        const bytes = this.#slice(file, start, end);
        // hyparquet starts the reads of a row group at once and, after an error,
        // awaits no more of them. Without a handler, the rejection of such a
        // read ends the process.
        bytes.catch(() => {});
        return bytes;
      },
    };
  }

  metadata(): Promise<FileMetaData> {
    return this.#decoded(async () => {
      const metadata = await parquetMetadataAsync(this.#file);
      assertChunksBeforeFooter(
        metadata,
        BigInt(this.#file.byteLength - 8 - metadata.metadata_length),
      );
      assertCounts(metadata);
      return metadata;
    });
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

  async #slice(
    file: AsyncBuffer,
    start: number,
    end: number | undefined,
  ): Promise<ArrayBuffer> {
    try {
      return await file.slice(start, end);
    } catch (error) {
      this.#readErrors.add(error);
      throw error;
    }
  }

  async #decoded<T>(decode: () => Promise<T>): Promise<T> {
    try {
      return await decode();
    } catch (error) {
      if (!Error.isError(error) || this.#readErrors.has(error)) throw error;
      const refusal = NOT_PARQUET.test(error.message)
        ? 'not a parquet file'
        : 'cannot be decoded as parquet';
      throw new RefusedDataError(
        `${this.#name}: ${refusal}: ${error.message}`,
        {
          cause: error,
        },
      );
    }
  }
}
