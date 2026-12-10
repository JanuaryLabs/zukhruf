/** Joins the signal of an outer transaction and the signal of one call. */
export function joinedSignal(
  outer: AbortSignal | undefined,
  inner: AbortSignal | undefined,
): AbortSignal | undefined {
  if (inner === undefined) return outer;
  if (outer === undefined) return inner;
  return AbortSignal.any([outer, inner]);
}

/** A running transaction cannot change its isolation level, and an inner transaction joins the outer one. */
export function refuseInnerIsolationLevel(level: string | undefined): void {
  if (level !== undefined)
    throw new TypeError(
      `A transaction that runs cannot change its isolation level, and an inner transaction joins the outer one; it got '${level}'.`,
    );
}
