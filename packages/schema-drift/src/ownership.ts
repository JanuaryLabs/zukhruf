import type { Leftover, ObjectKind } from './drift.ts';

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

const OBJECT_KINDS: ReadonlySet<string> = new Set<ObjectKind>([
  'table',
  'virtual table',
  'trigger',
  'index',
  'view',
  'sequence',
  'function',
  'procedure',
  'schema',
  'comment',
  'fulltext catalog',
  'fulltext index',
]);

// Whether a kind that a ledger row holds is a kind of the package.
export function isObjectKind(kind: string): kind is ObjectKind {
  return OBJECT_KINDS.has(kind);
}

// The leftovers among the rows of a read: the rows with no position of a
// declared statement, each with the kind and the name of its ledger row.
export function leftoversOf(
  rows: readonly Record<string, unknown>[],
): Leftover[] {
  return rows.flatMap((row): Leftover[] => {
    const kind = String(row.leftover_kind);
    return row.position === null && isObjectKind(kind)
      ? [{ name: String(row.leftover_name), kind }]
      : [];
  });
}
