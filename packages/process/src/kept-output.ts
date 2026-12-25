import type { Socket } from 'node:net';
import type { Interface } from 'node:readline';
import { PassThrough, type Readable } from 'node:stream';
import { setImmediate } from 'node:timers/promises';

import { OutputCutError } from './output-cut-error.ts';

/**
 * The bytes of one output that this program holds and that its reader has not
 * taken, give or take one chunk on each side of the stream. It is more than a
 * socket buffer holds: at most 8 MiB by the defaults of Linux (twice
 * net.core.wmem_max) and of macOS (kern.ipc.maxsockbuf). So a 'stream',
 * which a stop reads on once the program has exited and no member of the group
 * can run on, loses nothing that the group wrote. A piped stdout is read on
 * from the exit, so a member of the group that outlives the program can come to
 * the limit too.
 */
const UNREAD_LIMIT = 16 * 1024 * 1024;

/**
 * Ends an output of a stopped group that a process outside the group still
 * holds, with the `push(null)` that Node.js itself does when the writers close
 * a pipe. So the reader gets the bytes held, a last line with no newline too,
 * and then an ordinary end. `destroy()` would drop both.
 */
export async function endOutput(output: Socket): Promise<void> {
  await readRest(output);
  output.push(null);
}

/**
 * The bytes that libuv asks for in each read of a pipe (`uv__read`). No API
 * gives this number: the high-water mark of a stream only has the same default.
 */
const FULL_READ = 64 * 1024;

/**
 * Waits until this program has read what a writer that is gone left in the
 * pipe, which it can have been too busy to read. libuv reads on after a full
 * read, so a turn of the event loop that brings less than one has emptied the
 * pipe. A turn that brings no byte may never come: a writer that lives on can
 * add some in each. One that fills each turn ends the wait at the limit, past
 * which nothing that comes is from the writer that is gone.
 */
export async function readRest(output: Socket): Promise<void> {
  const start = output.bytesRead;
  // Node.js finds the exit of each child at one SIGCHLD, so this turn can have
  // polled the pipes before the writer wrote its last bytes and exited.
  await setImmediate();
  let before: number;
  do {
    before = output.bytesRead;
    await setImmediate();
  } while (
    output.bytesRead - before >= FULL_READ &&
    before - start < UNREAD_LIMIT
  );
  // The poll that gives the last bytes does not give the end of the pipe, and
  // only the end gives a last line with no line end.
  await setImmediate();
}

/**
 * A 'stream' output, or a piped stdout, as its reader takes it (ADR 0016): it
 * keeps what the output gave until then. Build it in the tick of the spawn:
 * Node.js drops what a stream with no reader holds when the child exits.
 */
export class KeptOutput extends PassThrough {
  readonly #output: Readable;
  /** Runs when nothing is left to read. Before a cut it does nothing: more bytes, or the end, still come. */
  #nothingLeft: () => void = () => {};
  /** The bytes that readline took since its last line end. No reader has them before the next one. */
  #unfinishedLine = 0;

  constructor(output: Readable) {
    super();
    this.#output = output;
    output.pipe(this);
  }

  /** Whether more bytes can come: no writer closed the output, and no stop cut or ended it. */
  get open(): boolean {
    return !this.#output.destroyed && !this.writableEnded;
  }

  /**
   * Whether the bytes held can still bring a whole line. Bytes of an unfinished
   * line that readline has taken bring none by themselves, and at the limit the
   * output stands still, so the line end of such a line never comes.
   */
  get holdsMore(): boolean {
    return (
      this.readableLength + this.writableLength > 0 &&
      this.#unfinishedLine < UNREAD_LIMIT
    );
  }

  /**
   * Reads the output on, whatever the reader of `lines` takes, until it has
   * left the limit unread. The writers then wait until the reader has taken
   * enough lines to be below it again. `lines` gets one chunk at a time: alone
   * it reads on until 1,024 lines wait, however long they are, and never stops
   * in a line that has no end. A `resume()` asks for the next line.
   */
  readAhead(lines: Interface): void {
    // Before readline, so a line end in the chunk comes after the count.
    this.prependListener('data', (chunk: Buffer) => {
      this.#unfinishedLine += chunk.length;
      if (this.#unfinishedLine >= UNREAD_LIMIT && !this.#output.destroyed)
        this.pause();
    });
    lines.on('line', () => {
      this.#unfinishedLine = 0;
      this.pause();
      // Only a line end lowers the count: a chunk that leaves the writable side
      // is in the unfinished line until then.
      if (this.#hasRoom()) this.#output.resume();
    });
    // What is held is then the rest, which a reader at the limit waits for.
    this.#output.once('close', () => {
      this.resume();
    });
    this.#readToLimit(() => {});
  }

  /**
   * Reads the output on, whatever the caller takes. When the caller has left
   * the limit unread, it closes the output, and the caller gets the bytes held
   * and then an error that names `process` and `stream`. A caller that keeps up
   * comes to the limit only in a line of a piped stdout that is that long.
   */
  readOn(process: string, stream: 'stdout' | 'stderr'): void {
    this.#readToLimit(() => {
      this.#output.destroy();
      // Not now: an error drops the bytes held, also after end(), and it ends a
      // program that never reads them.
      this.#nothingLeft = () => {
        this.destroy(new OutputCutError(process, stream, UNREAD_LIMIT));
      };
      // The writable side counts a chunk until its write is done, also when a
      // read has given it. So the read that takes the last byte can miss that
      // nothing is left, and no 'readable' would come for one more.
      this.once('drain', () => {
        if (this.readableLength === 0) this.#nothingLeft();
      });
    });
  }

  #readToLimit(atLimit: () => void): void {
    const output = this.#output;
    output.on('data', () => {
      if (this.#hasRoom()) output.resume();
      else atLimit();
    });
    output.resume();
  }

  /**
   * Counts all that the caller has not asked for. A read(n) of more than the
   * limit moves its bytes to the readable side, and the caller gets them.
   */
  #hasRoom(): boolean {
    return this.writableLength + this.#unfinishedLine < UNREAD_LIMIT;
  }

  /**
   * Node.js only unpipes the output of a destroyed stream. Left open, it blocks
   * the process at a full pipe, and holds a stop while a child outside the
   * group writes on.
   */
  override _destroy(
    error: Error | null,
    callback: (error?: Error | null) => void,
  ): void {
    this.#output.destroy();
    super._destroy(error, callback);
  }

  override read(size?: number): unknown {
    const chunk: unknown = super.read(size);
    if (
      // Node.js itself calls read(0) between the reads of the caller, and gets
      // null while bytes are held.
      size !== 0 &&
      // A frame can lack bytes that the next reads bring from this side.
      this.writableLength === 0 &&
      // null: the caller waits for a frame that can't come any more. Empty: the
      // caller has all, and no 'readable' would come to make it read again.
      (chunk === null || this.readableLength === 0)
    )
      this.#nothingLeft();
    return chunk;
  }
}
