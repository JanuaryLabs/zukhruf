import pMemoize from 'p-memoize';

import { untilAborted } from '@zukhruf/async';

type Declared = {
  readonly name: string;
  readonly statements: readonly string[];
};

/**
 * The provisions of one root database, one for each declaration name. Every
 * store with that name waits for the same provision; one that rejects is not
 * kept, so the next operation runs it again. The provision runs to its end
 * for every store that waits: a signal ends only the wait of its own caller,
 * as Go's singleflight ends only the wait of a canceled context.
 */
export class Provisions {
  readonly #settled = new Map<string, void>();
  readonly #statements = new Map<string, readonly string[]>();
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
    const statements = this.#statements.get(declaration.name);
    if (statements === undefined)
      this.#statements.set(declaration.name, [...declaration.statements]);
    else if (!sameStatements(statements, declaration.statements))
      throw new TypeError(
        `Two declarations have the name '${declaration.name}' and other statements: each store's declaration needs a name of its own.`,
      );
    await untilAborted(this.#run(declaration, run), signal);
  }

  /** Drops the provision of name: a rollback undid what it made. */
  forget(name: string): void {
    this.#settled.delete(name);
  }
}

function sameStatements(
  kept: readonly string[],
  given: readonly string[],
): boolean {
  return (
    kept.length === given.length &&
    kept.every((statement, at) => statement === given[at])
  );
}
