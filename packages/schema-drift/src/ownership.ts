// The name of a declaration, which a JavaScript caller can leave out.
export function declarationName(
  options: { readonly name: string } | undefined,
): string {
  const name: unknown = options?.name;
  if (typeof name !== 'string' || name.length === 0 || name.length > 400)
    throw new TypeError(
      `A declaration needs a name of 1 to 400 characters: '<npm package>/<declaration>'. It got ${String(name)}.`,
    );
  return name;
}

// apply refuses, before any change, a declared object whose ledger row
// another declaration owns, as Helm refuses an object of another release.
// A schema holds the objects of several declarations, as a namespace holds
// several releases, so any declaration may name it.
export function refuseOthers(
  name: string,
  declared: Iterable<{
    readonly qualified: string;
    readonly kind: string;
    readonly owner: unknown;
  }>,
): void {
  const others: string[] = [];
  for (const object of declared)
    if (
      object.kind !== 'schema' &&
      object.owner !== null &&
      object.owner !== name
    )
      others.push(
        `${object.qualified} (${object.kind}) belongs to '${String(object.owner)}'`,
      );
  if (others.length > 0)
    throw new Error(
      `An object of the declaration belongs to another declaration: ${others.join(', ')}.`,
    );
}
