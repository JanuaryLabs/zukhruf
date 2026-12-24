/** The item at an index, which the list must hold; -1 is the last one. */
export function itemAt<T>(items: readonly T[], index: number): T {
  const item = items.at(index);
  if (item === undefined)
    throw new RangeError(`No item at ${index} of ${items.length} items`);
  return item;
}

/** A value that must be there. `what` names it in the error. */
export function present<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`The test expects ${what}`);
  return value;
}
