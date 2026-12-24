import type { Stream, Toxic, ToxicStub } from '../toxic.ts';
import { wait } from './wait.ts';

export interface TimeoutOptions {
  readonly stream: Stream;
  /** Milliseconds. 0: drop until the removal, and never close. */
  readonly timeout: number;
}

/**
 * Drops each chunk. After `timeout` ms with no chunk, it closes the
 * connection; each dropped chunk starts the wait again, as Toxiproxy's
 * `timeout` makes a new `time.After` for each chunk. An end or a close of a
 * peer still goes through. Its close passes the later stages first, as
 * Toxiproxy's `stub.Close()`: a later stage that holds the end holds it.
 */
export class Timeout implements Toxic {
  readonly stream: Stream;
  readonly #timeout: number;

  constructor({ stream, timeout }: TimeoutOptions) {
    this.stream = stream;
    this.#timeout = timeout;
  }

  async pipe(chunks: AsyncIterable<Buffer>, input: ToxicStub): Promise<void> {
    const iterator = chunks[Symbol.asyncIterator]();
    for (;;) {
      const next = iterator.next();
      if (this.#timeout === 0) {
        if ((await next).done) return;
        continue;
      }
      const stop = new AbortController();
      const timedOut = wait(this.#timeout, {
        clock: input.clock,
        signal: stop.signal,
      });
      try {
        const first = await Promise.race([next, timedOut]);
        if (first === true) {
          input.close();
          return;
        }
        if (first !== false && first.done) return;
      } finally {
        stop.abort();
      }
    }
  }
}
