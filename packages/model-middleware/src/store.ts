/**
 * Where a cache middleware keeps each key and its value. A key is 64 hex
 * characters. The first value written for a key stays: a later set of that
 * key changes nothing. A host can write one over its own storage.
 */
export interface ModelCacheStore {
  /** The value of each key that the store holds. A key it does not hold is absent. */
  get(
    keys: readonly string[],
    options?: { readonly signal?: AbortSignal },
  ): Promise<ReadonlyMap<string, Uint8Array>>;
  /** Keeps each value under its key, unless the store holds the key. */
  set(
    entries: ReadonlyMap<string, Uint8Array>,
    options?: { readonly signal?: AbortSignal },
  ): Promise<void>;
}

/** Keeps each value in a Map of the process. Copies the bytes on set and on get. */
export class MemoryModelCacheStore implements ModelCacheStore {
  readonly #entries = new Map<string, Uint8Array>();

  async get(
    keys: readonly string[],
    options?: { readonly signal?: AbortSignal },
  ): Promise<ReadonlyMap<string, Uint8Array>> {
    options?.signal?.throwIfAborted();
    return new Map(
      keys.flatMap((key) => {
        const value = this.#entries.get(key);
        return value === undefined ? [] : [[key, new Uint8Array(value)]];
      }),
    );
  }

  async set(
    entries: ReadonlyMap<string, Uint8Array>,
    options?: { readonly signal?: AbortSignal },
  ): Promise<void> {
    options?.signal?.throwIfAborted();
    for (const [key, value] of entries)
      if (!this.#entries.has(key))
        this.#entries.set(key, new Uint8Array(value));
  }
}

/** The options of a store call that carry the abort signal of a model call. */
export function storeOptions(signal: AbortSignal | undefined): {
  readonly signal?: AbortSignal;
} {
  return signal === undefined ? {} : { signal };
}
