import type { Stream, Toxic, ToxicStub } from '../toxic.ts';
import { wait } from './wait.ts';

export interface SlicerOptions {
  readonly stream: Stream;
  /** Whole bytes; more than 0. */
  readonly averageSize: number;
  /** Whole bytes; from 0 to `averageSize`. */
  readonly sizeVariation: number;
  /** Whole microseconds after each piece, as Toxiproxy's `delay`. */
  readonly delay: number;
}

/**
 * Splits each chunk into pieces of about `averageSize` bytes, and waits
 * `delay` after each piece. Toxiproxy's `slicer`: it halves a chunk until a
 * piece is at most `averageSize + sizeVariation`, and moves each cut by a
 * random amount below `sizeVariation`; at the removal, the rest of the chunk
 * goes on in one piece.
 */
export class Slicer implements Toxic {
  readonly stream: Stream;
  readonly #averageSize: number;
  readonly #sizeVariation: number;
  readonly #delay: number;

  constructor({ stream, averageSize, sizeVariation, delay }: SlicerOptions) {
    if (!(Number.isInteger(averageSize) && averageSize > 0))
      throw new RangeError(
        `averageSize must be a whole number more than 0: ${averageSize}`,
      );
    if (!(
      Number.isInteger(sizeVariation) &&
      sizeVariation >= 0 &&
      sizeVariation <= averageSize
    ))
      throw new RangeError(
        `sizeVariation must be a whole number from 0 to averageSize: ${sizeVariation}`,
      );
    if (!Number.isInteger(delay))
      throw new RangeError(
        `delay must be a whole number of microseconds: ${delay}`,
      );
    this.stream = stream;
    this.#averageSize = averageSize;
    this.#sizeVariation = sizeVariation;
    this.#delay = delay;
  }

  async pipe(chunks: AsyncIterable<Buffer>, stub: ToxicStub): Promise<void> {
    for await (const chunk of chunks) {
      const cuts = this.#cuts(0, chunk.length);
      for (let start = 0, index = 0; index < cuts.length; index++) {
        const end = cuts[index]!;
        await stub.write(chunk.subarray(start, end));
        start = end;
        if (!(await wait(this.#delay / 1000, stub))) {
          if (start < chunk.length) await stub.write(chunk.subarray(start));
          return;
        }
      }
    }
  }

  /**
   * The end of each piece of `[start, end)`: Toxiproxy's `chunk`. When
   * `sizeVariation` is `averageSize`, a piece of `2 * averageSize + 1` bytes
   * can draw its cut at `start`; Toxiproxy then keeps the piece whole, one
   * byte over the bound, so the cut moves to `start + 1` here.
   *
   * Toxiproxy's `mid >= end` has no branch here, since the sizes are whole
   * numbers: a piece that is cut holds n bytes, with n at least
   * averageSize + sizeVariation + 1, so at least 2 and at least
   * 2 * sizeVariation + 1. Its cut is at most floor(n / 2) bytes in when
   * sizeVariation is 0, and floor(n / 2) + sizeVariation - 1 otherwise; both
   * are below n.
   */
  #cuts(start: number, end: number): number[] {
    if (end - start - this.#averageSize <= this.#sizeVariation) return [end];
    let middle = start + Math.floor((end - start) / 2);
    if (this.#sizeVariation > 0)
      middle +=
        Math.floor(Math.random() * this.#sizeVariation * 2) -
        this.#sizeVariation;
    middle = Math.max(middle, start + 1);
    return [...this.#cuts(start, middle), ...this.#cuts(middle, end)];
  }
}
