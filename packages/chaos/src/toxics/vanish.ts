import { once } from 'node:events';

import type { Stream, Toxic, ToxicStub } from '../toxic.ts';

export interface VanishOptions {
  readonly stream: Stream;
}

/**
 * Drops each chunk of its input, and holds the end and the reset: the other
 * side does not learn that this side ended, as a gateway for a machine that is
 * gone; at the removal, the end or the reset goes on. Our own fault (mutex ADR
 * 0035): a `Timeout` of 0 still forwards the end.
 */
export class Vanish implements Toxic {
  readonly stream: Stream;

  constructor({ stream }: VanishOptions) {
    this.stream = stream;
  }

  async pipe(
    chunks: AsyncIterable<Buffer>,
    { signal }: ToxicStub,
  ): Promise<void> {
    try {
      for await (const _chunk of chunks);
    } catch (error) {
      if (!isReset(error)) throw error;
    }
    if (!signal.aborted) await once(signal, 'abort');
  }
}

/**
 * A reset of the side that is gone, the one error that its socket gives when
 * it vanishes (`destroy()` gives an end): it stays here, as the fault.
 */
function isReset(error: unknown): boolean {
  return Error.isError(error) && Reflect.get(error, 'code') === 'ECONNRESET';
}
