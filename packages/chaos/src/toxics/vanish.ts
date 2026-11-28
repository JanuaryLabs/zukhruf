import type { Link, Stream, Toxic } from '../toxic.ts';

export interface VanishOptions {
  readonly stream: Stream;
}

/**
 * Drops each chunk, the end and the error of its input: the other side never
 * learns that this side ended, as a gateway for a machine that is gone. Our
 * own fault (mutex ADR 0035): a `Timeout` of 0 still forwards the end.
 */
export class Vanish implements Toxic {
  readonly stream: Stream;

  constructor({ stream }: VanishOptions) {
    this.stream = stream;
  }

  // eslint-disable-next-line require-yield -- each chunk drops
  async *pipe(
    chunks: AsyncIterable<Buffer>,
    { signal }: Link,
  ): AsyncGenerator<Buffer> {
    try {
      for await (const _chunk of chunks);
      // eslint-disable-next-line zukhruf/no-silent-catch -- the fault: no error of the side that is gone reaches the other side
    } catch {}
    if (!signal.aborted) await new Promise<never>(() => {});
  }
}
