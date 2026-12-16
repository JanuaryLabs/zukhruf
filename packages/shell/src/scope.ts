import type { ProgramCommand, Script } from './reached.ts';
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

// The names whose builtin a command word may not run on a path, as a function of that name
// runs in its place and `enable -n` turns the builtin off: every name when the shell ran a
// script the walk could not read, which may have done either for any name.
export type Shadowed = ReadonlySet<string> | 'every';

// Whether `declare -i` gave a variable the integer attribute on every path into a
// statement (`all`), or on some of them (`some`).
export type IntegerAttribute = 'all' | 'some';

// What the walk knows at a statement on the paths that reach it, with the variables that
// `export` (or `declare -x`) gave to the commands it runs, until an `unset`, the aliases,
// the arrays whose every element it knows, the functions declared so far whose body
// changes the folder (a call of one leaves it unknown), and the aliases each function's
// body defines, by name: a call of one defines them in this shell. `written` names each
// variable this scope wrote (a function body's are written in the caller once it is
// called), and `setters` names, for each function declared so far that writes variables,
// those it writes, each with whether it exports it. `exit` holds each EXIT trap the shell
// may run as it exits. `namerefs` gives, for each variable that `declare -n` made a
// nameref, the variable it names (null when the walk does not know it). `integers` names
// each variable that `declare -i` gave the integer attribute, whose writes bash evaluates
// as arithmetic. `shadowed` names the builtins a word may not run.
export interface Scope extends Known {
  cwd: string | null;
  readonly vars: Map<string, string | null>;
  readonly exported: Set<string>;
  readonly aliases: Map<string, Alias>;
  readonly arrays: Map<string, readonly string[]>;
  readonly movers: Set<string>;
  readonly definers: Map<string, ReadonlyMap<string, string | null>>;
  readonly written: Set<string>;
  readonly setters: Map<string, ReadonlyMap<string, boolean>>;
  readonly exit: Set<ExitTrap>;
  readonly namerefs: Map<string, string | null>;
  readonly integers: Map<string, IntegerAttribute>;
  shadowed: Shadowed;
}

export const startScope = (
  cwd: string | null,
  home: string | null,
  environment: ReadonlyMap<string, string | null>,
): Scope => ({
  cwd,
  home,
  // A shell starts with the default IFS, whatever the environment holds.
  vars: new Map([...environment].filter(([name]) => name !== 'IFS')),
  exported: new Set(environment.keys()),
  aliases: new Map(),
  arrays: new Map(),
  movers: new Set(),
  definers: new Map(),
  written: new Set(),
  setters: new Map(),
  exit: new Set(),
  namerefs: new Map(),
  integers: new Map(),
  // bash runs a function that the environment exports (`BASH_FUNC_NAME%%`) in place of
  // the builtin of that name.
  shadowed: new Set(
    [...environment.keys()].flatMap(
      (name) => /^BASH_FUNC_(.+)%%$/s.exec(name)?.[1] ?? [],
    ),
  ),
});

// A copy of `scope` that one path changes on its own.
export const clone = (scope: Scope): Scope => ({
  cwd: scope.cwd,
  home: scope.home,
  vars: new Map(scope.vars),
  exported: new Set(scope.exported),
  aliases: new Map(scope.aliases),
  arrays: new Map(scope.arrays),
  movers: new Set(scope.movers),
  definers: new Map(scope.definers),
  written: new Set(scope.written),
  setters: new Map(scope.setters),
  exit: new Set(scope.exit),
  namerefs: new Map(scope.namerefs),
  integers: new Map(scope.integers),
  shadowed: scope.shadowed,
});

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

// What a call of a function declared on either path does: each name either body gives a
// value, with the value both give it, else unknown, or what `differ` gives for one that
// both name and `one` for one that only one names.
function joinBodies<V>(
  a: ReadonlyMap<string, ReadonlyMap<string, V>>,
  b: ReadonlyMap<string, ReadonlyMap<string, V>>,
  joined: (x: V | undefined, y: V | undefined) => V,
): Map<string, ReadonlyMap<string, V>> {
  const none = new Map<string, V>();
  return joinEach(
    a,
    b,
    (x, y) =>
      x.size === y.size && [...x].every(([k, v]) => y.get(k) === v && y.has(k)),
    (x = none, y = none) =>
      new Map(
        [...new Set([...x.keys(), ...y.keys()])].map((name) => [
          name,
          joined(x.get(name), y.get(name)),
        ]),
      ),
  );
}

// A definition counts at a statement when it counts there on either path: in a text both
// paths name, from the earlier of the two lines; in a text one path does not name, at once.
function joinReady(a: Ready, b: Ready): Ready {
  return new Map(
    [...a].flatMap(([script, line]) => {
      const other = b.get(script);
      return other === undefined ? [] : [[script, Math.min(line, other)]];
    }),
  );
}

// The scope where the paths `a` and `b` meet, the flat lattice of ShellCheck's and
// Semgrep's dataflow (ADR 0008): a fact both paths give one value keeps it, and one they
// give two values, or that one path does not set, is unknown. A folder or variable
// becomes null, an array or nameref target unknown, and an alias the paths define with
// two texts has an unknown text; an alias one path defines counts, as the walk reads a
// call both as written and with the alias. A variable stays exported only when both paths
// export it: `LocalPlace.environment` has no state for a variable that may be unset
// (#8791). A variable that has the integer attribute on one path only has it on `some`
// paths, and the shell may run any EXIT trap either path set. A call of a function the
// paths declare with two bodies defines each alias either body defines, with the text
// both give it, else an unknown text, and writes each variable either body writes,
// exported when both export it. A builtin that either path shadows is shadowed. Where no
// path comes from one side (undefined: unreachable, the bottom of the lattice, as after
// `exit`), the scope is the other side's.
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
    aliases: joinEach(
      a.aliases,
      b.aliases,
      (x, y) => x === y,
      (x, y) =>
        x === undefined || y === undefined
          ? (x ?? y)
          : {
              text: x.text === y.text ? x.text : null,
              ready: joinReady(x.ready, y.ready),
            },
    ),
    arrays: joinEach(
      a.arrays,
      b.arrays,
      (x, y) => x.length === y.length && x.every((value, i) => value === y[i]),
      () => undefined,
    ),
    movers: a.movers.union(b.movers),
    definers: joinBodies(a.definers, b.definers, (x, y) =>
      x === y ? (x ?? null) : null,
    ),
    written: a.written.union(b.written),
    setters: joinBodies(
      a.setters,
      b.setters,
      (x, y) => x === true && y === true,
    ),
    exit: a.exit.union(b.exit),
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
    shadowed:
      a.shadowed === 'every' || b.shadowed === 'every'
        ? 'every'
        : a.shadowed.union(b.shadowed),
  };
}
