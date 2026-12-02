/**
 * The disposables that a class has issued and their holders have not
 * disposed yet. Only the first dispose of each one takes it out and calls
 * `onDispose`, so a second dispose counts nothing.
 */
export class OutstandingDisposables {
  readonly #issued = new Set<Disposable>();
  readonly #onDispose: () => void;

  /** `onDispose` runs after each first dispose, when `size` no longer counts that disposable. */
  constructor(onDispose: () => void) {
    this.#onDispose = onDispose;
  }

  /** How many issued disposables are not disposed yet. */
  get size(): number {
    return this.#issued.size;
  }

  /** Gives a new disposable, counted in `size` until its first dispose. */
  issue(): Disposable {
    const disposable: Disposable = {
      [Symbol.dispose]: () => {
        if (this.#issued.delete(disposable)) this.#onDispose();
      },
    };
    this.#issued.add(disposable);
    return disposable;
  }
}
