export type Declared = {
  readonly name: string;
  readonly statements: readonly string[];
};

/**
 * The statements of each declaration name that a root database has seen. A
 * name is the key of its provision, so two stores that give one name with
 * other statements would share the provision of only one of them.
 */
export class DeclarationNames {
  readonly #statements = new Map<string, readonly string[]>();

  /** Keeps the statements of a new name; throws a TypeError when a kept name has other statements. */
  claim(declaration: Declared): void {
    const statements = this.#statements.get(declaration.name);
    if (statements === undefined)
      this.#statements.set(declaration.name, [...declaration.statements]);
    else if (!sameStatements(statements, declaration.statements))
      throw new TypeError(
        `Two declarations have the name '${declaration.name}' and other statements: each store's declaration needs a name of its own.`,
      );
  }
}

function sameStatements(
  kept: readonly string[],
  given: readonly string[],
): boolean {
  return (
    kept.length === given.length &&
    kept.every((statement, at) => statement === given[at])
  );
}
