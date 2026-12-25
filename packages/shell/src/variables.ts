// Whether a fact holds on every path into a statement (`all`), or on some of them
// (`some`): a variable's value, an export, or the integer attribute of `declare -i`.
export type OnPaths = 'all' | 'some';

// Where a variable is set and to what: on every path into a statement or on some (the
// others leave it unset), to a text (null when the walk does not know it), and, for an
// array whose every element the walk knows, its elements.
export interface Setting {
  readonly paths: OnPaths;
  readonly text: string | null;
  readonly elements: readonly string[] | undefined;
}

// Where `export` (or `declare -x`) gave a variable, by its name, to the commands the
// shell runs: on every path or on some. A variable no export took by name (undefined) is
// exported only where an export of a name the walk does not know may have taken it, which
// `unlisted` says of every name, so the environment gives it through its rest.
export type Exported = OnPaths;

// What the walk knows of one variable on the paths into a statement: where it is set
// (undefined: on no path), where it is exported (see Exported), where `declare -i` gave
// it the integer attribute, whose writes bash evaluates as arithmetic, and, when
// `declare -n` made it a nameref, the variable it names (null when the walk does not know
// it). Each is undefined where no path has it.
export interface Variable {
  readonly set: Setting | undefined;
  readonly exported: Exported | undefined;
  readonly integer: OnPaths | undefined;
  readonly nameref: string | null | undefined;
}

// A variable no path sets, exports or gives an attribute.
export const UNSET: Variable = {
  set: undefined,
  exported: undefined,
  integer: undefined,
  nameref: undefined,
};

// What each variable the scope holds no fact of is: `unset` on every path; `set`, set or
// not to a value the walk does not know, after a write to a name the walk does not know
// (`read "$n"`); or `exported`, set or not and exported or not, after a command that may
// export a name the walk does not know (`export "$n"`, such a write under `set -a`, a
// script the walk does not read), or in a shell whose start environment's rest is unknown.
export type Unlisted = 'unset' | 'set' | 'exported';

const UNLISTED_ORDER: readonly Unlisted[] = ['unset', 'set', 'exported'];

// The weaker of two facts of the unlisted variables, as where two paths meet.
export const weaker = (a: Unlisted, b: Unlisted): Unlisted =>
  UNLISTED_ORDER.indexOf(a) > UNLISTED_ORDER.indexOf(b) ? a : b;

const sameList = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((value, i) => value === b[i]);

const sameElements = (
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
): boolean => (a === undefined || b === undefined ? a === b : sameList(a, b));

const sameSetting = (
  a: Setting | undefined,
  b: Setting | undefined,
): boolean =>
  a === undefined || b === undefined
    ? a === b
    : a.paths === b.paths &&
      a.text === b.text &&
      sameElements(a.elements, b.elements);

export const sameVariable = (a: Variable, b: Variable): boolean =>
  sameSetting(a.set, b.set) &&
  a.exported === b.exported &&
  a.integer === b.integer &&
  a.nameref === b.nameref;

// Where a variable is exported by name where two paths meet: as both paths give it, else
// on `some` paths.
const joinExported = (
  a: Exported | undefined,
  b: Exported | undefined,
): Exported | undefined => (a === b ? a : 'some');

// What a variable is where two paths meet (ADR 0008, ADR 0010): each fact the paths give
// alike, and the others unknown. It is set on `some` paths where one path does not set it
// or sets it on some only, its text is unknown and its elements are not kept where the
// paths give two, it is exported or has the integer attribute on `some` paths where one
// path gives it and the other does not, and it names an unknown variable where the paths
// give two nameref targets, or one path makes it a nameref and the other does not.
export function joinVariable(a: Variable, b: Variable): Variable {
  const set =
    a.set === undefined && b.set === undefined
      ? undefined
      : {
          paths:
            a.set?.paths === 'all' && b.set?.paths === 'all'
              ? ('all' as const)
              : ('some' as const),
          text:
            a.set !== undefined && a.set.text === b.set?.text
              ? a.set.text
              : null,
          elements:
            a.set?.elements !== undefined &&
            b.set?.elements !== undefined &&
            sameList(a.set.elements, b.set.elements)
              ? a.set.elements
              : undefined,
        };
  return {
    set,
    exported: joinExported(a.exported, b.exported),
    integer: a.integer === b.integer ? a.integer : 'some',
    nameref: a.nameref === b.nameref ? a.nameref : null,
  };
}

const isUnset = (variable: Variable): boolean =>
  variable.set === undefined &&
  variable.exported === undefined &&
  variable.integer === undefined &&
  variable.nameref === undefined;

// The variables of a scope: what the walk knows of each it holds a fact of, what every
// other name is (`unlisted`), and the names surely unset where `unlisted` says any name may
// be set (`#unset`: `unset G` after `export "$n"`, or a start environment that gives a
// name as unset under an unknown rest, as sudo gives BASH_ENV). A name whose variable no
// path sets, exports or gives an attribute is not listed, so two scopes that know the same
// hold the same names.
export class Variables {
  readonly #listed: Map<string, Variable>;
  readonly #unset: Set<string>;
  unlisted: Unlisted;

  constructor(
    listed: Iterable<readonly [string, Variable]>,
    unlisted: Unlisted,
    unset: Iterable<string> = [],
  ) {
    this.#listed = new Map();
    this.#unset = new Set();
    this.unlisted = unlisted;
    for (const name of unset) this.unset(name);
    for (const [name, variable] of listed) this.put(name, variable);
  }

  // What the walk knows of the variable `name`: UNSET when it holds no fact of it.
  get(name: string): Variable {
    return this.#listed.get(name) ?? UNSET;
  }

  // The text of `name` where a path sets it (null when the walk does not know it), or
  // undefined when no path sets it.
  value(name: string): string | null | undefined {
    return this.#listed.get(name)?.set?.text;
  }

  // The variable that a read of or a write to `name` reaches: the one a nameref names, past a
  // nameref that names another (`declare -n r=x` makes `r=git` write x). Null when the walk
  // does not know it: a nameref of unknown target, or a loop of namerefs.
  target(name: string): string | null {
    const seen = new Set<string>();
    let at = name;
    for (
      let named = this.get(at).nameref;
      named !== undefined;
      named = this.get(at).nameref
    ) {
      if (named === null || seen.has(at)) return null;
      seen.add(at);
      at = named;
    }
    return at;
  }

  // Whether some path may export `name`: by its name, or through the rest where a name
  // the walk does not know may have been exported.
  mayExport(name: string): boolean {
    return (
      this.#listed.get(name)?.exported !== undefined ||
      this.unlisted === 'exported'
    );
  }

  // Whether no path sets `name` and nothing the walk did not read may have: unset on every
  // path where `unlisted` is `unset`, or unset by name since.
  surelyUnset(name: string): boolean {
    return (
      this.#listed.get(name)?.set === undefined &&
      (this.unlisted === 'unset' || this.#unset.has(name))
    );
  }

  // The names unset by name where any other may be set (see #unset).
  unsetNames(): string[] {
    return [...this.#unset];
  }

  put(name: string, variable: Variable): void {
    this.#unset.delete(name);
    if (isUnset(variable)) this.#listed.delete(name);
    else this.#listed.set(name, variable);
  }

  // Removes the variable `name`, with its export and attributes: it is unset on every path.
  unset(name: string): void {
    this.#listed.delete(name);
    if (this.unlisted !== 'unset') this.#unset.add(name);
  }

  // A write the walk cannot name may have set any variable, those unset by name too.
  forgetUnset(): void {
    this.#unset.clear();
  }

  update(name: string, change: (variable: Variable) => Variable): void {
    this.put(name, change(this.get(name)));
  }

  // Each name the walk holds a fact of.
  names(): string[] {
    return [...this.#listed.keys()];
  }

  // The text of each variable some path sets, as a place gives its shell variables.
  texts(): Map<string, string | null> {
    return new Map(
      [...this.#listed].flatMap(([name, { set }]) =>
        set === undefined ? [] : [[name, set.text] as const],
      ),
    );
  }

  clone(): Variables {
    return new Variables(this.#listed, this.unlisted, this.#unset);
  }

  same(other: Variables): boolean {
    return (
      this.unlisted === other.unlisted &&
      this.#unset.size === other.#unset.size &&
      [...this.#unset].every((name) => other.#unset.has(name)) &&
      this.#listed.size === other.#listed.size &&
      [...this.#listed].every(([name, variable]) => {
        const theirs = other.#listed.get(name);
        return theirs !== undefined && sameVariable(variable, theirs);
      })
    );
  }

  // The variables where the paths of `this` and `other` meet: each joined (see
  // joinVariable), what every other name is the weaker of the two, and unset by name each
  // that both paths leave surely unset.
  join(other: Variables): Variables {
    const surelyAbsent = (variables: Variables, name: string) =>
      !variables.#listed.has(name) && variables.surelyUnset(name);
    return new Variables(
      [...new Set([...this.#listed.keys(), ...other.#listed.keys()])].map(
        (name) =>
          [name, joinVariable(this.get(name), other.get(name))] as const,
      ),
      weaker(this.unlisted, other.unlisted),
      [...new Set([...this.#unset, ...other.#unset])].filter(
        (name) => surelyAbsent(this, name) && surelyAbsent(other, name),
      ),
    );
  }
}
