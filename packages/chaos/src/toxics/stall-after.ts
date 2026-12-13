import { once } from 'node:events';

import { Latch } from '@zukhruf/async';

import type { Stream, Toxic, ToxicStub } from '../toxic.ts';

export interface StallAfterOptions {
  readonly stream: Stream;
  /** The bytes that pass on each connection before the stall. */
  readonly bytes: number;
}

/**
 * Passes `bytes` bytes of each connection, then holds each later chunk and
 * the end, and keeps the connection open; at the removal, what it holds goes
 * on. Our own fault: Toxiproxy's `limit_data` closes the connection.
 */
export class StallAfter implements Toxic {
  readonly stream: Stream;
  readonly #bytes: number;
  readonly #reached = new Latch();

  constructor({ stream, bytes }: StallAfterOptions) {
    this.stream = stream;
    this.#bytes = bytes;
  }

  /** Settles when a connection has passed `bytes` bytes on the stream. */
  get reached(): Promise<void> {
    return this.#reached.wait();
  }

  async pipe(
    chunks: AsyncIterable<Buffer>,
    { signal, write }: ToxicStub,
  ): Promise<void> {
    const iterator = chunks[Symbol.asyncIterator]();
    let left = this.#bytes;
    let held: Buffer | undefined;
    while (left > 0) {
      const next = await iterator.next();
      if (next.done) return;
      const chunk = next.value;
      if (chunk.length > left) held = chunk.subarray(left);
      await write(chunk.subarray(0, left));
      left -= Math.min(left, chunk.length);
    }
    this.#reached.open();
    if (!signal.aborted) await once(signal, 'abort');
    if (held !== undefined) await write(held);
  }
}
