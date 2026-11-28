import type { Link, Stream, Toxic } from '../toxic.ts';
import { wait } from './wait.ts';

export interface ResetPeerOptions {
  readonly stream: Stream;
  /** Milliseconds from the first chunk to the reset. */
  readonly timeout: number;
}

/**
 * At the first chunk, or at the end, it waits `timeout` ms and ends the
 * connection with a TCP reset; the chunk drops. Toxiproxy's `reset_peer`,
 * which takes the end as it takes a chunk.
 */
export class ResetPeer implements Toxic {
  readonly stream: Stream;
  readonly #timeout: number;

  constructor({ stream, timeout }: ResetPeerOptions) {
    this.stream = stream;
    this.#timeout = timeout;
  }

  // eslint-disable-next-line require-yield -- the first chunk drops
  async *pipe(
    chunks: AsyncIterable<Buffer>,
    link: Link,
  ): AsyncGenerator<Buffer> {
    await chunks[Symbol.asyncIterator]().next();
    if (await wait(this.#timeout, link)) link.reset();
  }
}
