import { PassThrough, type Readable } from 'node:stream';

import { OutputCutError } from './output-cut-error.ts';

/**
 * The bytes of one 'stream' output that a stop holds for its reader, give or
 * take one chunk on each side of the stream. It is more than a socket buffer
 * holds: at most 8 MiB by the defaults of Linux (twice net.core.wmem_max) and
 * of macOS (kern.ipc.maxsockbuf). So it cuts nothing that the group wrote, only
 * a writer that left the group.
 */
const UNREAD_LIMIT = 16 * 1024 * 1024;

/**
 * A 'stream' output as its caller reads it (ADR 0016): it keeps what the output
 * gave until the caller takes it. Build it in the tick of the spawn: Node.js
 * drops what a stream with no reader holds when the child exits.
 */
export class KeptOutput extends PassThrough {
  readonly #output: Readable;
  /** Runs when nothing is left to read. Before a cut it does nothing: more bytes, or the end, still come. */
  #nothingLeft: () => void = () => {};

  constructor(output: Readable) {
    super();
    this.#output = output;
    output.pipe(this);
  }

  /**
   * Reads the output on, whatever the caller takes. When the caller has left
   * the limit unread, it closes the output, and the caller gets the bytes held
   * and then an error that names `process` and `stream`. A caller that keeps up
   * never comes to the limit.
   */
  readOn(process: string, stream: 'stdout' | 'stderr'): void {
    const output = this.#output;
    output.on('data', () => {
      // All that the caller has not asked for. A read(n) of more than the limit
      // moves its bytes to the readable side, and the caller gets them.
      if (this.writableLength < UNREAD_LIMIT) {
        output.resume();
        return;
      }
      output.destroy();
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
    output.resume();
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
