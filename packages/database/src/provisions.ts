import pMemoize from 'p-memoize';

import { untilAborted } from '@zukhruf/async';

import { DeclarationNames, type Declared } from './declaration-names.ts';

/**
 * The provisions of one root database of a server engine, one for each
 * declaration name. Every store with that name waits for the same provision;
 * one that rejects is not kept, so the next operation runs it again. The
 * provision runs to its end for every store that waits: a signal ends only the
 * wait of its own caller, as Go's singleflight ends only the wait of a
 * canceled context.
 */
export class Provisions {
  readonly #settled = new Map<string, void>();
  readonly #names = new DeclarationNames();
  readonly #run = pMemoize(
    async (_declaration: Declared, run: () => Promise<void>) => {
      await run();
    },
    {
      cacheKey: ([declaration]) => declaration.name,
      cache: this.#settled,
    },
  );

  /** Waits for the provision of the declaration, and runs it when none is kept. */
  async wait(
    declaration: Declared,
    run: () => Promise<void>,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    signal?.throwIfAborted();
    this.#names.claim(declaration);
    await untilAborted(this.#run(declaration, run), signal);
  }
}
