import { deserialize, serialize } from 'node:v8';

import { undecodable } from './key.ts';
import type { ModelCacheStore } from './store.ts';
import { storeOptions } from './store/cache-table.ts';

/**
 * Answers one call from the store, or calls the model and writes the value
 * that `kept` gives for its result. `kept` gives `undefined` for a result that
 * the call function of the AI SDK reads as a failure, which is not kept. The
 * value is `v8.serialize` of the answer, which keeps a `Uint8Array`, a `Date`
 * and an `undefined` field (docs/adr/0011, docs/adr/0021).
 */
export async function throughCache<Result>({
  store,
  key,
  signal,
  call,
  kept,
  isAnswer,
  onHit,
}: {
  readonly store: ModelCacheStore;
  readonly key: string;
  readonly signal: AbortSignal | undefined;
  readonly call: () => PromiseLike<Result>;
  readonly kept: (result: Result) => Result | undefined;
  /** Checks a decoded value that the store holds. */
  readonly isAnswer: (value: unknown) => value is Result;
  /** Called with the stored answer of each call that the store answers. */
  readonly onHit?: (answer: Result) => void;
}): Promise<Result> {
  const options = storeOptions(signal);
  const stored = await storedAnswer(store, key, isAnswer, options);
  if (stored !== undefined) {
    onHit?.(stored);
    return stored;
  }
  const result = await call();
  const answer = kept(result);
  if (answer !== undefined)
    await store.set(new Map([[key, serialize(answer)]]), options);
  return result;
}

/**
 * The decoded answer that the store holds under a key, or `undefined` when it
 * holds none. A value that does not decode, or that `isAnswer` refuses, throws
 * the error of its key.
 */
export async function storedAnswer<Answer>(
  store: ModelCacheStore,
  key: string,
  isAnswer: (value: unknown) => value is Answer,
  options: { readonly signal?: AbortSignal },
): Promise<Answer | undefined> {
  const stored = (await store.get([key], options)).get(key);
  if (stored === undefined) return undefined;
  const decoded = decode(key, stored);
  if (!isAnswer(decoded)) throw undecodable(key);
  return decoded;
}

function decode(key: string, stored: Uint8Array): unknown {
  try {
    return deserialize(stored);
  } catch (error) {
    throw undecodable(key, error);
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
