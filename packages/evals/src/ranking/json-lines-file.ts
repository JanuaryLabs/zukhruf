import type { FileHandle } from 'node:fs/promises';

import type { FileSystem } from '@zukhruf/fs';

import { type Placed, Row, type RowFile } from './row.ts';

// The bytes that one read takes: a pass reads the file in these steps, and a
// row read takes more until its line ends.
const PASS = 1 << 20;
const LINE = 1 << 14;
const NEWLINE = 0x0a;

/**
 * A JSON Lines file, each line a JSON object, as BEIR reads it with
 * json.loads line by line. The place of a row is the byte offset of its
 * line, as ir_datasets' docstore keeps the position of each document.
 */
export class JsonLinesFile implements RowFile {
  readonly name: string;

  constructor(name: string) {
    this.name = name;
  }

  async *rows(fileSystem: FileSystem): AsyncGenerator<Placed> {
    await using file = await fileSystem.open(this.name);
    yield* jsonLines(file, this.name);
  }

  async row(fileSystem: FileSystem, at: number): Promise<Row | undefined> {
    await using file = await fileSystem.open(this.name);
    let line = Buffer.alloc(0);
    for (;;) {
      const bytes = Buffer.allocUnsafe(LINE);
      const { bytesRead } = await file.read(bytes, 0, LINE, at + line.length);
      const end = bytes.subarray(0, bytesRead).indexOf(NEWLINE);
      if (end !== -1 || bytesRead === 0) {
        line = Buffer.concat([
          line,
          bytes.subarray(0, end === -1 ? bytesRead : end),
        ]);
        break;
      }
      line = Buffer.concat([line, bytes.subarray(0, bytesRead)]);
    }
    if (line.length === 0) return undefined;
    return parsed(this.place(at), line.toString('utf8'));
  }

  place(at: number): string {
    return `the line at byte ${at}`;
  }
}

/** The rows of an open JSON Lines file, each with the byte offset of its line. */
export async function* jsonLines(
  file: FileHandle,
  name: string,
): AsyncGenerator<Placed> {
  let carry = Buffer.alloc(0);
  // The byte offset of the first byte of `carry`.
  let base = 0;
  let line = 0;
  for (;;) {
    const read = Buffer.allocUnsafe(PASS);
    const { bytesRead } = await file.read(read, 0, PASS, base + carry.length);
    if (bytesRead === 0) break;
    const bytes = Buffer.concat([carry, read.subarray(0, bytesRead)]);
    let start = 0;
    for (
      let end = bytes.indexOf(NEWLINE);
      end !== -1;
      end = bytes.indexOf(NEWLINE, start)
    ) {
      line += 1;
      yield {
        at: base + start,
        row: parsed(
          `Line ${line} of ${name}`,
          bytes.toString('utf8', start, end),
        ),
      };
      start = end + 1;
    }
    carry = bytes.subarray(start);
    base += start;
  }
  // A newline ends the last line and starts no line of its own.
  if (carry.length > 0)
    yield {
      at: base,
      row: parsed(`Line ${line + 1} of ${name}`, carry.toString('utf8')),
    };
}

/**
 * The rows of JSON Lines text, each named by its line, as `jsonLines` reads
 * a file: a newline ends the last line and starts no line of its own, and
 * any other line that is not a JSON object is refused.
 */
export function* textRows(text: string, name: string): Generator<Row> {
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  for (const [index, line] of lines.entries())
    yield parsed(`Line ${index + 1} of ${name}`, line);
}

function parsed(where: string, line: string): Row {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new SyntaxError(`${where} is not JSON: ${JSON.stringify(line)}`, {
      cause: error,
    });
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new TypeError(
      `${where} is a JSON object, not ${JSON.stringify(value)}`,
    );
  return new Row(where, value);
}
