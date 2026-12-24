/**
 * The key of the names on a rebuilt error. A symbol cannot collide with a
 * field of the error's class, and Node prints it with the error in a log.
 */
const omittedKey = Symbol.for('@zukhruf/rpc.omittedFields');

/**
 * The names of what was left out of `error`. The codec leaves out what it
 * cannot read: an own field whose getter throws, a function `toJSON`,
 * `'message'` for one that has no text, `'stack'` for one that is no string,
 * and `'cause'` for one that is a getter, that closes a circle or that comes
 * after 256 errors. It also leaves out the own fields that a serializer or a
 * channel refuses, such as a function on a thread's port, and `'cause'` for a
 * refused cause. Empty when the whole error was read and nothing refused it,
 * which does not say that every value arrived as it was thrown: a channel can
 * change or drop a value and refuse nothing. IPC gives a `Response` as `{}`,
 * and JSON drops a function (rpc ADR 0008).
 */
export function omittedFields(error: Error): readonly string[] {
  const names: unknown = Object.getOwnPropertyDescriptor(
    error,
    omittedKey,
  )?.value;
  return isNames(names) ? names : [];
}

/** Marks a rebuilt `error` with the names that `omittedFields` reads. */
export function markOmitted(error: Error, names: readonly string[]) {
  Object.defineProperty(error, omittedKey, {
    value: names,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

/** Whether `value` is a list of names, checked before a received one is read. */
export function isNames(value: unknown): value is readonly string[] {
  return (
    Array.isArray(value) && value.every((name) => typeof name === 'string')
  );
}
