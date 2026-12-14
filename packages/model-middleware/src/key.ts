import { hash } from 'node:crypto';
import { types } from 'node:util';

import { convertBase64ToUint8Array } from '@ai-sdk/provider-utils';

/** The middleware that keeps an entry. Each kind keeps its entries apart, so one table holds all of them. */
type Kind =
  | 'embedding'
  | 'reranking'
  | 'generate'
  | 'stream'
  | 'decision'
  | 'image'
  | 'speech'
  | 'transcription';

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

/**
 * The input of the key of a call: its call options without the abort signal
 * and the headers. The signal belongs to one caller, and the headers carry the
 * transport (the `user-agent` of `ai`, a trace id), not the question, so two
 * calls that differ only in them have one key in a cache and in a flight
 * (docs/adr/0011, docs/adr/0025).
 */
export function keyInput<
  Options extends {
    readonly abortSignal?: unknown;
    readonly headers?: unknown;
  },
>(options: Options): Omit<Options, 'abortSignal' | 'headers'> {
  const { abortSignal, headers, ...input } = options;
  return input;
}

/**
 * The canonical JSON (RFC 8785) of a value, so equal values whose objects list
 * their keys in another order give one text. A byte value (a typed array, a
 * `DataView`, a `Buffer` or an `ArrayBuffer`) is `{"sha256": <hex>}`, the
 * digest of its bytes, so the text does not hold the bytes (docs/adr/0021).
 */
export function canonicalJson(value: unknown): string {
  // The round trip through JSON reads the value as JSON.stringify does (toJSON,
  // no undefined field), so the canonical form sees only JSON values.
  const json: unknown = JSON.parse(JSON.stringify(value, digestOfBytes));
  return canonical(json);
}

/** The bytes of a file field of the AI SDK, which holds bytes or their base64 text. */
export function bytesOf(data: Uint8Array | string): Uint8Array {
  return typeof data === 'string' ? convertBase64ToUint8Array(data) : data;
}

// A replacer of JSON.stringify gets a value after its toJSON (a Buffer gives
// an object of its bytes), so it reads the value from its holder.
function digestOfBytes(this: object, key: string, value: unknown): unknown {
  const original: unknown = Reflect.get(this, key);
  if (ArrayBuffer.isView(original))
    return {
      sha256: hash(
        'sha256',
        new Uint8Array(
          original.buffer,
          original.byteOffset,
          original.byteLength,
        ),
      ),
    };
  if (types.isAnyArrayBuffer(original))
    return { sha256: hash('sha256', new Uint8Array(original)) };
  return value;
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
