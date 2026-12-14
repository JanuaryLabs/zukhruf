import type { Stream, Toxic, ToxicStub } from '../toxic.ts';

export interface LimitDataOptions {
  readonly stream: Stream;
  /** The bytes that pass on each connection before the close. */
  readonly bytes: number;
}

/**
 * Passes `bytes` bytes of each connection, then closes the connection. The
 * chunk that crosses the count passes up to it; with `bytes` 0, the first
 * chunk closes it and no byte passes. Toxiproxy's `limit_data`.
 */
export class LimitData implements Toxic {
  readonly stream: Stream;
  readonly #bytes: number;

  constructor({ stream, bytes }: LimitDataOptions) {
    this.stream = stream;
    this.#bytes = bytes;
  }

  async pipe(
    chunks: AsyncIterable<Buffer>,
    { write, close }: ToxicStub,
  ): Promise<void> {
    let left = Math.max(this.#bytes, 0);
    for await (const chunk of chunks) {
      const passed = chunk.subarray(0, left);
      if (passed.length > 0) await write(passed);
      left -= passed.length;
      if (left === 0) {
        close();
        return;
      }
    }
  }
}
