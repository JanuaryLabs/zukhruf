import { hash } from 'node:crypto';

/** The middleware that keeps an entry. Each kind keeps its entries apart, so one table holds all of them. */
type Kind = 'embedding' | 'reranking' | 'generate' | 'stream';

/**
 * The key of an entry: the sha256, in hex, of the canonical JSON (RFC 8785) of
 * the array of the kind, the format of the value, the provider, the model id
 * and the input, so equal options in another key order give the same key. A
 * new value encoding takes a new format, so the old entries are misses, not
 * wrong answers (docs/adr/0008).
 */
export function cacheKey(
  kind: Kind,
  format: number,
  model: { readonly provider: string; readonly modelId: string },
  ...input: unknown[]
): string {
  return hash(
    'sha256',
    canonicalJson([kind, format, model.provider, model.modelId, ...input]),
  );
}

/** The canonical JSON (RFC 8785) of a value, so equal values whose objects list their keys in another order give one text. */
export function canonicalJson(value: unknown): string {
  // The round trip through JSON reads the value as JSON.stringify does (toJSON,
  // no undefined field), so the canonical form sees only JSON values.
  const json: unknown = JSON.parse(JSON.stringify(value));
  return canonical(json);
}

// RFC 8785: object keys sorted by their UTF-16 code units at every depth, and
// strings and numbers as JSON.stringify writes them. A lone surrogate, which
// RFC 8785 refuses, keeps the escape of JSON.stringify, so a text cut inside
// an emoji still has a key (docs/adr/0008).
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const members = Object.entries(value)
      .toSorted(([a], [b]) => (a < b ? -1 : 1))
      .map(([key, member]) => `${JSON.stringify(key)}:${canonical(member)}`);
    return `{${members.join(',')}}`;
  }
  return JSON.stringify(value);
}

/** The error of a stored value that does not decode, which names its key. */
export function undecodable(key: string, cause?: unknown): Error {
  return new Error(
    `The stored value of the key ${key} does not decode.`,
    cause === undefined ? {} : { cause },
  );
}
