import type { FileHandle } from 'node:fs/promises';

import { invalidArgument } from './invalid-argument.ts';
import { UnexpectedEndOfFileError } from './unexpected-end-of-file-error.ts';

// The most bytes that one read asks for: Node cuts the length of a read to 32
// bits, so it refuses 2 GiB, and Linux gives less than that.
const READ_LENGTH = 2 ** 30;

/**
 * Reads ranges of bytes of an open file. The caller keeps the handle and closes
 * it. By its members it is an `AsyncBuffer` of hyparquet, so
 * `parquetReadObjects({ file })` takes it.
 */
export class RandomAccessFile {
  /** How far the ranges may go. */
  readonly byteLength: number;
  readonly #handle: FileHandle;
  readonly #path: string;
  readonly #signal: AbortSignal | undefined;

  constructor(
    handle: FileHandle,
    {
      path,
      byteLength,
      signal,
    }: {
      /** The name for an error. */
      readonly path: string;
      /**
       * How far the ranges may go: the size of the file, or less for a section
       * from its start. A length that is no whole number of 0 or more is a
       * `TypeError`.
       */
      readonly byteLength: number;
      /** Stops a range before its first read and after each one, with its reason. */
      readonly signal: AbortSignal | undefined;
    },
  ) {
    if (!Number.isInteger(byteLength) || byteLength < 0)
      throw invalidArgument(
        `The byteLength of ${path} must be a whole number of 0 or more, not ${byteLength}`,
      );
    this.byteLength = byteLength;
    this.#handle = handle;
    this.#path = path;
    this.#signal = signal;
  }

  /**
   * The bytes from `start` to `end`, without the one at `end`. It rejects with
   * an `UnexpectedEndOfFileError` when the file does not have them all, also for
   * a `start` past `byteLength` with no `end`, and with a `TypeError` when
   * `start` or `end` is no whole number, `start` is below 0 or the `end` that
   * you give is before `start`.
   */
  async slice(
    start: number,
    end = Math.max(start, this.byteLength),
  ): Promise<ArrayBuffer> {
    if (!Number.isInteger(start) || !Number.isInteger(end))
      throw invalidArgument(
        `The range ${start} to ${end} of ${this.#path} must start and end at a whole number`,
      );
    if (start < 0 || end < start)
      throw invalidArgument(
        `The range ${start} to ${end} of ${this.#path} must start at 0 or more and end at its start or after it`,
      );
    this.#signal?.throwIfAborted();
    if (end > this.byteLength)
      throw new UnexpectedEndOfFileError(this.#path, {
        start,
        end,
        available: Math.max(0, this.byteLength - start),
      });
    const bytes = new Uint8Array(end - start);
    let filled = 0;
    // A read may give fewer bytes than it was asked for.
    while (filled < bytes.length) {
      const { bytesRead } = await this.#handle.read(
        bytes,
        filled,
        Math.min(bytes.length - filled, READ_LENGTH),
        start + filled,
      );
      this.#signal?.throwIfAborted();
      if (bytesRead === 0)
        throw new UnexpectedEndOfFileError(this.#path, {
          start,
          end,
          available: filled,
        });
      filled += bytesRead;
    }
    return bytes.buffer;
  }
}
