/**
 * The table of a model cache in one engine: its declaration, and the SQL of
 * the two verbs of the store. ModelCacheStore picks one by the engine of its
 * database (root ADR 0016).
 */
export type CacheTable = {
  /** The declaration that the database provisions before the first statement. */
  readonly declaration: {
    readonly name: string;
    readonly statements: readonly string[];
  };
  /** The value of each key that the table holds. */
  get(
    keys: readonly string[],
    signal: AbortSignal | undefined,
  ): Promise<ReadonlyMap<string, Uint8Array>>;
  /** Writes each entry whose key the table does not hold. */
  set(
    entries: ReadonlyMap<string, Uint8Array>,
    signal: AbortSignal | undefined,
  ): Promise<void>;
};

/** The options of a store call that carry the abort signal of a model call. */
export function storeOptions(signal: AbortSignal | undefined): {
  readonly signal?: AbortSignal;
} {
  return signal === undefined ? {} : { signal };
}
