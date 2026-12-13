import { hash } from 'node:crypto';

/** The middleware that keeps an entry. Each kind keeps its entries apart, so one table holds all of them. */
type Kind = 'embedding' | 'reranking' | 'generate' | 'stream';

/**
 * The key of an entry: the sha256, in hex, of the JSON array of the kind, the
 * format of the value, the provider, the model id and the input. A new value
 * encoding takes a new format, so the old entries are misses, not wrong
 * answers (docs/adr/0008).
 */
export function cacheKey(
  kind: Kind,
  format: number,
  model: { readonly provider: string; readonly modelId: string },
  ...input: unknown[]
): string {
  return hash(
    'sha256',
    JSON.stringify([kind, format, model.provider, model.modelId, ...input]),
  );
}

/** The error of a stored value that does not decode, which names its key. */
export function undecodable(key: string, cause?: unknown): Error {
  return new Error(
    `The stored value of the key ${key} does not decode.`,
    cause === undefined ? {} : { cause },
  );
}
