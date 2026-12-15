/**
 * The measures of a list by their names, such as the `Score`s of a comparison
 * or the `Measure`s of ./ranking: `byName(measures).get('recall')` is the
 * measure named recall, and its `higherIsBetter` the direction to read it in. A
 * measure is read by its name in a scorecard, a verdict and a decision, so a
 * list that names one measure twice is a RangeError that names it, never a
 * measure that silently takes the place of another.
 */
export function byName<S extends { readonly name: string }>(
  scores: readonly S[],
): ReadonlyMap<string, S> {
  const named = new Map<string, S>();
  const twice = new Set<string>();
  for (const score of scores)
    if (named.has(score.name)) twice.add(score.name);
    else named.set(score.name, score);
  if (twice.size > 0)
    throw new RangeError(
      `A list of measures names each measure once; named again: ${[...twice].join(', ')}`,
    );
  return named;
}
