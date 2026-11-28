import type { Link, Stream, Toxic } from '../toxic.ts';
import { wait } from './wait.ts';

export interface LatencyOptions {
  readonly stream: Stream;
  /** Milliseconds. */
  readonly latency: number;
}

/** What reached the toxic, and when. */
type Arrival = { readonly at: number } & (
  | { readonly kind: 'chunk'; readonly chunk: Buffer }
  | { readonly kind: 'end' }
  | { readonly kind: 'error'; readonly error: unknown }
);

/**
 * Each chunk and the end reach the other side `latency` ms after they reached
 * the toxic, in their order. Toxiproxy's `latency`, which reads ahead and
 * waits for each chunk from its own arrival; unlike Toxiproxy, the end waits
 * too (ADR 0005).
 */
export class Latency implements Toxic {
  readonly stream: Stream;
  readonly #latency: number;

  constructor({ stream, latency }: LatencyOptions) {
    this.stream = stream;
    this.#latency = latency;
  }

  async *pipe(
    chunks: AsyncIterable<Buffer>,
    link: Link,
  ): AsyncGenerator<Buffer> {
    const arrivals: Arrival[] = [];
    let arrived = Promise.withResolvers<void>();
    const now = () => link.clock.performance.now();
    void (async () => {
      try {
        for await (const chunk of chunks) {
          arrivals.push({ at: now(), kind: 'chunk', chunk });
          arrived.resolve();
        }
        arrivals.push({ at: now(), kind: 'end' });
      } catch (error) {
        arrivals.push({ at: now(), kind: 'error', error });
      }
      arrived.resolve();
    })();
    for (;;) {
      if (arrivals.length === 0) {
        arrived = Promise.withResolvers<void>();
        await arrived.promise;
        continue;
      }
      const arrival = arrivals.shift()!;
      await wait(arrival.at + this.#latency - now(), link);
      if (arrival.kind === 'end') return;
      if (arrival.kind === 'error') throw arrival.error;
      yield arrival.chunk;
    }
  }
}
