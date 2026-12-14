import type { Stream, Toxic, ToxicStub } from '../toxic.ts';
import { wait } from './wait.ts';

export interface SlowCloseOptions {
  readonly stream: Stream;
  /** Milliseconds from the end of the stream to its close. */
  readonly delay: number;
}

/**
 * Each chunk passes at once; the end of the stream, or its error, reaches the
 * other side `delay` ms after it reached the toxic. Toxiproxy's `slow_close`,
 * which holds the close of its input for `delay`, and whose input closes for
 * an end and for an error of the read alike.
 */
export class SlowClose implements Toxic {
  readonly stream: Stream;
  readonly #delay: number;

  constructor({ stream, delay }: SlowCloseOptions) {
    this.stream = stream;
    this.#delay = delay;
  }

  async pipe(chunks: AsyncIterable<Buffer>, stub: ToxicStub): Promise<void> {
    try {
      for await (const chunk of chunks) await stub.write(chunk);
    } catch (error) {
      if (await wait(this.#delay, stub)) throw error;
      return;
    }
    await wait(this.#delay, stub);
  }
}
