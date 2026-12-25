import { type FileHandle, mkdir, open, readFile, rm } from 'node:fs/promises';
import { dirname } from 'node:path';

import { Future, Lock } from '@zukhruf/async';

import { CorruptJournalError } from './corrupt-journal-error.ts';

const newline = 0x0a;

/**
 * The lines that one write will add, in the order of the calls (ADR 0004). An
 * append can join the group until its write starts, or until a `read` or a
 * `remove` is called.
 */
interface OpenGroup {
  readonly state: 'open';
  readonly lines: string[];
  /** The outcome of the write, which each append of the group waits for. */
  readonly written: Future<void>;
}

/** No append can join the last group, so the next append makes a new one. */
interface ClosedGroup {
  readonly state: 'closed';
}

const closed: ClosedGroup = { state: 'closed' };

/**
 * An append-only JSON Lines file with one entry for each finished item of a
 * piece of work, so that a rerun skips the items that it holds (ADR 0001).
 * The host names the file and puts the identity of the work in that name
 * (ADR 0002). A journal has one writer: the calls of one `Journal` run in the
 * order of the calls, and nothing keeps a second writer out of the file.
 */
export class Journal<Entry> {
  /** The file of the journal. */
  readonly path: string;
  readonly #parse: (value: unknown) => Entry;
  readonly #lock = new Lock();
  /** The last group. While it is open, its write is the last call in the line for the lock. */
  #group: OpenGroup | ClosedGroup = closed;

  /**
   * `parse` gives the entry of the JSON value of one line, or throws, as the
   * `parse` of a zod schema does.
   */
  constructor(path: string, parse: (value: unknown) => Entry) {
    this.path = path;
    this.#parse = parse;
  }

  /**
   * The entries in the order of the file. A missing file has no entries. The
   * text after the last newline is a line whose write did not end, and is
   * not an entry. Any other line that is not an entry throws
   * `CorruptJournalError`.
   */
  read(): Promise<Entry[]> {
    this.#group = closed;
    return this.#lock.run(() => this.#read(), { signal: undefined });
  }

  /**
   * Adds the entry as one line, and resolves when the line is in the file. The
   * lines of the appends that wait for the file together go in one write, in
   * the order of the calls (ADR 0004), so a crash leaves at most a torn last
   * line. Each write first cuts a torn last line off, and makes the folder of
   * a missing file. When a write fails, each append that waits for it rejects
   * with its error, though the file can hold the first of their lines. No
   * fsync (ADR 0003). An entry that `JSON.stringify` refuses, or gives no text
   * for, rejects alone, and nothing is written for it.
   */
  async append(entry: Entry): Promise<void> {
    // Typed as a string, but it is `undefined` for a value with no JSON text,
    // such as a function, or an object whose `toJSON` gives `undefined`.
    // The null replacer changes no byte. It keeps V8 off a fast path that ends the process
    // for a flat text of 256 MiB or more: https://github.com/nodejs/node/issues/66489
    const json: unknown = JSON.stringify(entry, null);
    if (typeof json !== 'string')
      throw new TypeError(
        'The entry has no JSON text: JSON.stringify gives undefined for it',
      );
    const line = `${json}\n`;
    if (this.#group.state === 'open') this.#group.lines.push(line);
    else this.#group = this.#newGroup(line);
    await this.#group.written.wait();
  }

  /** Deletes the file when the work is done. A missing file is no error. */
  async remove(): Promise<void> {
    this.#group = closed;
    await this.#lock.run(() => rm(this.path, { force: true }), {
      signal: undefined,
    });
  }

  async #read(): Promise<Entry[]> {
    let text: string;
    try {
      text = await readFile(this.path, 'utf8');
    } catch (error) {
      if (isMissing(error)) return [];
      throw error;
    }
    return text
      .split('\n')
      .slice(0, -1)
      .map((line, index) => this.#entry(line, index + 1));
  }

  #entry(line: string, number: number): Entry {
    try {
      return this.#parse(JSON.parse(line));
    } catch (cause) {
      throw new CorruptJournalError(this.path, number, { cause });
    }
  }

  /** A new group, whose write waits in the line for the lock. */
  #newGroup(line: string): OpenGroup {
    const group: OpenGroup = {
      state: 'open',
      lines: [line],
      written: Future.run(() =>
        this.#lock.run(() => this.#write(group), { signal: undefined }),
      ),
    };
    return group;
  }

  async #write(group: OpenGroup): Promise<void> {
    // A read or a remove can have closed this group, and a later one be open.
    if (this.#group === group) this.#group = closed;
    await using file = await this.#openToAppend();
    await cutTornLine(file);
    await file.writeFile(group.lines.join(''));
  }

  async #openToAppend(): Promise<FileHandle> {
    try {
      return await open(this.path, 'a+');
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
    await mkdir(dirname(this.path), { recursive: true });
    return await open(this.path, 'a+');
  }
}

function isMissing(error: unknown): boolean {
  return Error.isError(error) && 'code' in error && error.code === 'ENOENT';
}

/**
 * A torn last line would glue to the next line, so the writer cuts it off, as
 * Redis truncates its append-only file when it loads one that ends part way
 * (src/aof.c:1687-1691, 8.0.0).
 */
async function cutTornLine(file: FileHandle): Promise<void> {
  const { size } = await file.stat();
  const end = await endOfLastLine(file, size);
  if (end < size) await file.truncate(end);
}

/** The offset just after the last newline of the file, or 0 when it has none. */
async function endOfLastLine(file: FileHandle, size: number): Promise<number> {
  const last = new Uint8Array(1);
  if (size === 0) return 0;
  await file.read(last, 0, 1, size - 1);
  if (last[0] === newline) return size;
  const chunk = new Uint8Array(64 * 1024);
  for (let end = size; end > 0;) {
    const start = Math.max(0, end - chunk.length);
    const { bytesRead } = await file.read(chunk, 0, end - start, start);
    const index = chunk.subarray(0, bytesRead).lastIndexOf(newline);
    if (index !== -1) return start + index + 1;
    end = start;
  }
  return 0;
}
