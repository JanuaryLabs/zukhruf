import type { Stmt } from 'sh-syntax';

import type { PathFrame, ProgramCommand, Script } from './reached.ts';
import type { ShellVariant } from './shell-variant.ts';
import type { Known } from './words.ts';

// Where an alias takes effect. bash reads a line, or a compound command, in full before it
// runs any of it, and expands an alias as it reads (bash(1) ALIASES). So a definition
// counts in each text being read when it ran (the line, an eval text around it) from the
// next statement that starts on a later line than the one that holds it, and in any text
// read after it. The map gives, for each such text, the last line of that statement.
export type Ready = ReadonlyMap<Script, number>;

// An alias's text, null when the paths into a statement define it with two texts.
export interface Alias {
  readonly text: string | null;
  readonly ready: Ready;
}

// The action of `trap ACTION EXIT`, which the shell runs when it exits: in the folder it is
// in then, after its last command.
export interface ExitTrap {
  readonly action: string;
  readonly by: ProgramCommand;
  readonly filtered: boolean;
}

// A function as `NAME() BODY` declares it: its body in the script that holds it, the
// statement of that script's own list being read as the declaration ran and the frames
// down to it, and the aliases defined then, which bash expands in the body as it reads the
// declaration, however they change before a call (bash(1) ALIASES).
export interface Declaration {
  readonly body: Stmt;
  readonly script: Script;
  readonly source: Buffer;
  readonly oneRead: boolean;
  readonly top: Stmt | null;
  readonly path: readonly PathFrame[];
  readonly aliases: ReadonlyMap<string, Alias>;
}

// The function a call of a name runs in place of its builtin or program: the one a
// declaration gives on every path into the call, or on some of them (on the others the
// builtin or program runs), or one the walk cannot read, as two paths declared it with two
// bodies, or a script the walk did not read may have declared it.
export type ShellFunction =
  | { readonly kind: 'declared' | 'maybe'; readonly declaration: Declaration }
  | { readonly kind: 'unknown' };

// What `local` (or `declare` in a function) hid of a variable of the caller, which the
// function's return gives back: its value, elements, export, integer attribute and nameref
// target, each undefined when the caller had none.
export interface Hidden {
  readonly value: string | null | undefined;
  readonly array: readonly string[] | undefined;
  readonly exported: boolean;
  readonly integer: IntegerAttribute | undefined;
  readonly nameref: string | null | undefined;
}

// The builtins a command word may not run on a path, as `enable -n` turned them off or
// `enable -f` loaded another: every name once the shell ran a script the walk could not
// read, which may have done either for any name, declared a function of it, or defined an
// alias of it, which counts from `since` (see Ready).
export type Shadowed = ReadonlySet<string> | { readonly since: Ready };

// Whether `declare -i` gave a variable the integer attribute on every path into a
// statement (`all`), or on some of them (`some`).
export type IntegerAttribute = 'all' | 'some';

// What the walk knows at a statement on the paths that reach it, with the variables that
// `export` (or `declare -x`) gave to the commands it runs, until an `unset`, the aliases,
// the arrays whose every element it knows, and the functions declared so far, with those
// that `export -f` gave to the shells it starts. `exit` holds each EXIT trap the shell may
// run as it exits. `namerefs` gives, for each variable that `declare -n` made a nameref,
// the variable it names (null when the walk does not know it). `integers` names each
// variable that `declare -i` gave the integer attribute, whose writes bash evaluates as
// arithmetic. `locals` holds, for each function call being walked (the innermost last),
// what its `local` hid of the caller's variables (null where the paths hid two different
// things). `shadowed` names the builtins a word may not run. `unaliased` gives, for each
// alias that `unalias` removed, when its removal counts (see Ready). `allexport` says
// whether `set -a` holds, which exports each variable and function written after it (null
// where the paths disagree).
export interface Scope extends Known {
  cwd: string | null;
  readonly vars: Map<string, string | null>;
  readonly exported: Set<string>;
  readonly aliases: Map<string, Alias>;
  readonly arrays: Map<string, readonly string[]>;
  readonly functions: Map<string, ShellFunction>;
  readonly exportedFunctions: Set<string>;
  readonly exit: Set<ExitTrap>;
  readonly namerefs: Map<string, string | null>;
  readonly integers: Map<string, IntegerAttribute>;
  readonly locals: Map<string, Hidden | null>[];
  shadowed: Shadowed;
  readonly unaliased: Map<string, Ready>;
  allexport: boolean | null;
}

// The environment variable through which bash gives an exported function to the shells it
// starts, and the function such a variable names.
export const exportedFunction = (name: string): string => `BASH_FUNC_${name}%%`;
const exportedName = (variable: string): string | undefined =>
  /^BASH_FUNC_(.+)%%$/s.exec(variable)?.[1];

export function startScope(
  cwd: string | null,
  home: string | null,
  environment: ReadonlyMap<string, string | null>,
  variant: ShellVariant,
): Scope {
  // bash, and sh as bash in POSIX mode, declare each function the environment exports,
  // whose body the walk does not read; zsh and mksh keep it as a variable.
  const imports = variant === 'bash' || variant === 'posix';
  const imported = new Set<string>();
  const variables = new Map<string, string | null>();
  for (const [variable, value] of environment) {
    const name = imports ? exportedName(variable) : undefined;
    if (name === undefined) variables.set(variable, value);
    else imported.add(name);
  }
  return {
    cwd,
    home,
    // A shell starts with the default IFS, whatever the environment holds.
    vars: new Map([...variables].filter(([name]) => name !== 'IFS')),
    exported: new Set(variables.keys()),
    aliases: new Map(),
    arrays: new Map(),
    functions: new Map(
      [...imported].map((name) => [name, { kind: 'unknown' }] as const),
    ),
    exportedFunctions: imported,
    exit: new Set(),
    namerefs: new Map(),
    integers: new Map(),
    locals: [],
    shadowed: new Set(),
    unaliased: new Map(),
    allexport: false,
  };
}

// A copy of `scope` that one path changes on its own.
export const clone = (scope: Scope): Scope => ({
  cwd: scope.cwd,
  home: scope.home,
  vars: new Map(scope.vars),
  exported: new Set(scope.exported),
  aliases: new Map(scope.aliases),
  arrays: new Map(scope.arrays),
  functions: new Map(scope.functions),
  exportedFunctions: new Set(scope.exportedFunctions),
  exit: new Set(scope.exit),
  namerefs: new Map(scope.namerefs),
  integers: new Map(scope.integers),
  locals: scope.locals.map((frame) => new Map(frame)),
  shadowed: scope.shadowed,
  unaliased: new Map(scope.unaliased),
  allexport: scope.allexport,
});

const sameEach = <K, V>(
  a: ReadonlyMap<K, V>,
  b: ReadonlyMap<K, V>,
  same: (x: V, y: V) => boolean,
): boolean =>
  a.size === b.size &&
  [...a].every(([name, x]) => {
    const y = b.get(name);
    return y !== undefined && same(x, y);
  });

const sameList = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((value, i) => value === b[i]);

const sameReady = (a: Ready, b: Ready): boolean =>
  sameEach(a, b, (x, y) => x === y);

const sameAlias = (a: Alias, b: Alias): boolean =>
  a.text === b.text && sameReady(a.ready, b.ready);

// Two traps of one action run the same, whichever command set them.
const sameTrap = (a: ExitTrap, b: ExitTrap): boolean =>
  a.action === b.action && a.filtered === b.filtered;

// Two declarations of one text in one place declare the same function: a loop that runs
// eval reads its text again, into a new tree, on each pass.
const sameDeclaration = (a: Declaration, b: Declaration): boolean =>
  a === b ||
  (a.script.variant === b.script.variant &&
    a.source.equals(b.source) &&
    a.body.start === b.body.start &&
    a.body.end === b.body.end &&
    sameEach(a.aliases, b.aliases, sameAlias));

const sameFunction = (a: ShellFunction, b: ShellFunction): boolean =>
  a.kind === 'unknown' || b.kind === 'unknown'
    ? a.kind === b.kind
    : a.kind === b.kind && sameDeclaration(a.declaration, b.declaration);

const sameHidden = (a: Hidden | null, b: Hidden | null): boolean =>
  a === null || b === null
    ? a === b
    : a.value === b.value &&
      a.exported === b.exported &&
      a.integer === b.integer &&
      a.nameref === b.nameref &&
      (a.array === undefined || b.array === undefined
        ? a.array === b.array
        : sameList(a.array, b.array));

const sameSet = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean =>
  a.size === b.size && a.isSubsetOf(b);

const sameTraps = (
  a: ReadonlySet<ExitTrap>,
  b: ReadonlySet<ExitTrap>,
): boolean =>
  [...a].every((x) => [...b].some((y) => sameTrap(x, y))) &&
  [...b].every((y) => [...a].some((x) => sameTrap(x, y)));

// Whether `a` and `b` hold the same facts: a loop whose pass leaves the scope at its head
// the same has reached its fixpoint.
export const same = (a: Scope, b: Scope): boolean =>
  a.cwd === b.cwd &&
  sameEach(a.vars, b.vars, (x, y) => x === y) &&
  sameSet(a.exported, b.exported) &&
  sameEach(a.aliases, b.aliases, sameAlias) &&
  sameEach(a.arrays, b.arrays, sameList) &&
  sameEach(a.functions, b.functions, sameFunction) &&
  sameSet(a.exportedFunctions, b.exportedFunctions) &&
  sameTraps(a.exit, b.exit) &&
  sameEach(a.namerefs, b.namerefs, (x, y) => x === y) &&
  sameEach(a.integers, b.integers, (x, y) => x === y) &&
  a.locals.length === b.locals.length &&
  a.locals.every((frame, i) => sameEach(frame, b.locals[i]!, sameHidden)) &&
  ('since' in a.shadowed || 'since' in b.shadowed
    ? 'since' in a.shadowed &&
      'since' in b.shadowed &&
      sameReady(a.shadowed.since, b.shadowed.since)
    : sameSet(a.shadowed, b.shadowed)) &&
  sameEach(a.unaliased, b.unaliased, sameReady) &&
  a.allexport === b.allexport;

// Each name that `a` or `b` holds, with the value both give it, else what `differ` gives
// for the two (undefined for a name one does not hold); `differ` returning undefined drops
// the name.
function joinEach<V>(
  a: ReadonlyMap<string, V>,
  b: ReadonlyMap<string, V>,
  same: (x: V, y: V) => boolean,
  differ: (x: V | undefined, y: V | undefined) => V | undefined,
): Map<string, V> {
  const joined = new Map<string, V>();
  for (const name of new Set([...a.keys(), ...b.keys()])) {
    const x = a.get(name);
    const y = b.get(name);
    const value =
      x !== undefined && y !== undefined && same(x, y) ? x : differ(x, y);
    if (value !== undefined) joined.set(name, value);
  }
  return joined;
}

// A definition counts at a statement when it counts there on either path: in a text both
// paths name, from the earlier of the two lines; in a text one path does not name, at once.
export function joinReady(a: Ready, b: Ready): Ready {
  return new Map(
    [...a].flatMap(([script, line]) => {
      const other = b.get(script);
      return other === undefined ? [] : [[script, Math.min(line, other)]];
    }),
  );
}

// A removal counts at a statement only when it counts there on both paths: in a text both
// paths name, from the later of the two lines; in a text one path does not name, from
// the other's line.
function joinRemoved(a: Ready, b: Ready): Ready {
  return new Map(
    [...new Set([...a.keys(), ...b.keys()])].map((script) => [
      script,
      Math.max(a.get(script) ?? -Infinity, b.get(script) ?? -Infinity),
    ]),
  );
}

// Every name is shadowed where either path shadows every name, from the earlier statement.
function joinShadowed(a: Shadowed, b: Shadowed): Shadowed {
  if ('since' in a && 'since' in b)
    return { since: joinReady(a.since, b.since) };
  if ('since' in a) return a;
  if ('since' in b) return b;
  return a.union(b);
}

// The function of a name that the paths give two ways: the declaration of one path where
// the other declares none, or declares the same one on only some of its paths, counts on
// some paths; any other two are unknown.
function joinFunction(
  x: ShellFunction | undefined,
  y: ShellFunction | undefined,
): ShellFunction {
  if (x?.kind === 'unknown' || y?.kind === 'unknown')
    return { kind: 'unknown' };
  const declared = x ?? y!;
  return x === undefined ||
    y === undefined ||
    sameDeclaration(x.declaration, y.declaration)
    ? { kind: 'maybe', declaration: declared.declaration }
    : { kind: 'unknown' };
}

// The scope where the paths `a` and `b` meet, the flat lattice of ShellCheck's and
// Semgrep's dataflow (ADR 0008): a fact both paths give one value keeps it, and one they
// give two values, or that one path does not set, is unknown. A folder or variable
// becomes null, an array or nameref target unknown, and an alias the paths define with
// two texts has an unknown text; an alias one path defines counts, as the walk reads a
// call both as written and with the alias. A variable stays exported only when both paths
// export it: `LocalPlace.environment` has no state for a variable that may be unset
// (#8791). A variable that has the integer attribute on one path only has it on `some`
// paths, and the shell may run any EXIT trap either path set. A function one path
// declares counts on some paths, one the paths declare with two bodies is unknown, and
// one either path exports is exported, as a shell started after it may run it. What
// `local` hid is unknown where the paths hid two different things. A builtin either path
// shadows is shadowed, an alias stays removed only where both paths removed it, and
// `set -a` holds where both paths agree. Where no path comes from one side (undefined:
// unreachable, the bottom of the lattice, as after `exit`), the scope is the other side's.
export function join(a: Scope, b: Scope | undefined): Scope;
export function join(a: Scope | undefined, b: Scope): Scope;
export function join(
  a: Scope | undefined,
  b: Scope | undefined,
): Scope | undefined;
export function join(
  a: Scope | undefined,
  b: Scope | undefined,
): Scope | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return {
    cwd: a.cwd === b.cwd ? a.cwd : null,
    home: a.home,
    vars: joinEach(
      a.vars,
      b.vars,
      (x, y) => x === y,
      () => null,
    ),
    exported: a.exported.intersection(b.exported),
    aliases: joinEach(a.aliases, b.aliases, sameAlias, (x, y) =>
      x === undefined || y === undefined
        ? (x ?? y)
        : {
            text: x.text === y.text ? x.text : null,
            ready: joinReady(x.ready, y.ready),
          },
    ),
    arrays: joinEach(a.arrays, b.arrays, sameList, () => undefined),
    functions: joinEach(a.functions, b.functions, sameFunction, joinFunction),
    exportedFunctions: a.exportedFunctions.union(b.exportedFunctions),
    exit: new Set([
      ...a.exit,
      ...[...b.exit].filter((y) => ![...a.exit].some((x) => sameTrap(x, y))),
    ]),
    namerefs: joinEach(
      a.namerefs,
      b.namerefs,
      (x, y) => x === y,
      () => null,
    ),
    integers: joinEach(
      a.integers,
      b.integers,
      (x, y) => x === y,
      () => 'some',
    ),
    locals: a.locals.map((frame, i) =>
      joinEach(frame, b.locals[i] ?? new Map(), sameHidden, () => null),
    ),
    shadowed: joinShadowed(a.shadowed, b.shadowed),
    unaliased: joinEach(a.unaliased, b.unaliased, sameReady, (x, y) =>
      x === undefined || y === undefined ? undefined : joinRemoved(x, y),
    ),
    allexport: a.allexport === b.allexport ? a.allexport : null,
  };
}
