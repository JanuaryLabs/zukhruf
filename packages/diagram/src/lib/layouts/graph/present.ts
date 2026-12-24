/** The value of a key that the map must hold. */
export function lookUp<K, V>(map: ReadonlyMap<K, V>, key: K): V {
  const value = map.get(key);
  if (value === undefined)
    throw new Error(`The map holds no value of ${String(key)}.`);
  return value;
}

/** The element at an index that the list must hold. */
export function elementAt<T>(values: ArrayLike<T>, index: number): T {
  const value = values[index];
  if (value === undefined)
    throw new RangeError(`The list holds no element at ${index}.`);
  return value;
}
