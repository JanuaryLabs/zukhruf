import type { EncodedReason } from './error-codec.ts';

/** Throws when it cannot carry `value`; what it returns is not read. */
export type Serializer = (value: unknown) => unknown;

/**
 * `encoded` without what `serialize` refuses. Each own field is tried on its
 * own, and a thrown value that is no error is tried where it is a cause. What
 * is left out is named in `omitted`, so the other end can see it. A thrown
 * value that is no error has no part to leave out, so it stays as it is.
 */
export function omitRefused(
  encoded: EncodedReason,
  serialize: Serializer,
): EncodedReason {
  if ('domException' in encoded) {
    return { domException: omitCause(encoded.domException, serialize) };
  }
  if (!('fields' in encoded)) return encoded;
  const { carried = [], refused = [] } = Object.groupBy(
    Object.entries(encoded.fields),
    ([, value]) => (carries(serialize, value) ? 'carried' : 'refused'),
  );
  const kept = { ...encoded, fields: Object.fromEntries(carried) };
  const names = refused.map(([name]) => name);
  return omitCause(withOmitted(kept, names), serialize);
}

/** `error` with a cause that `serialize` carries, or with none and `cause` in `omitted`. */
function omitCause<
  Encoded extends { cause?: EncodedReason; omitted?: readonly string[] },
>(error: Encoded, serialize: Serializer): Encoded {
  if (!error.cause) return error;
  if ('value' in error.cause && !carries(serialize, error.cause.value)) {
    const rest = { ...error };
    delete rest.cause;
    return withOmitted(rest, ['cause']);
  }
  return { ...error, cause: omitRefused(error.cause, serialize) };
}

/** `error` with `names` after the names that an earlier channel left out. */
function withOmitted<Encoded extends { omitted?: readonly string[] }>(
  error: Encoded,
  names: readonly string[],
): Encoded {
  if (names.length === 0) return error;
  return { ...error, omitted: [...(error.omitted ?? []), ...names] };
}

/** Any throw is a refusal: a getter or a `toJSON` inside the value that throws would stop the channel's send too. */
function carries(serialize: Serializer, value: unknown): boolean {
  try {
    serialize(value);
    return true;
  } catch {
    return false;
  }
}
