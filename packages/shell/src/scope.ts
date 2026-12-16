import type { Stmt } from 'sh-syntax';

import type {
  Environment,
  EnvironmentValue,
  PathFrame,
  ProgramCommand,
  Script,
} from './reached.ts';
import type { ShellVariant } from './shell-variant.ts';
import { DEFAULT_IFS, type Known } from './words.ts';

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
// builtin or program runs), or one the walk cannot read, on every path (two paths declared
// it with two bodies, the environment gave it) or on some (a script the walk did not read
// may have declared or unset it, the environment may have given it).
export type ShellFunction =
  | { readonly kind: 'declared' | 'maybe'; readonly declaration: Declaration }
  | { readonly kind: 'unknown'; readonly paths: OnPaths };

// What `local` (or `declare` in a function) hid of a variable of the caller, which the
// function's return gives back: its value, elements, export, integer attribute and nameref
// target, each undefined when the caller had none, and whether some path left it unset.
export interface Hidden {
  readonly value: string | null | undefined;
  readonly array: readonly string[] | undefined;
  readonly exported: OnPaths | undefined;
  readonly integer: OnPaths | undefined;
  readonly nameref: string | null | undefined;
  readonly partly: boolean;
}

// What a caller had of a variable it did not have at all.
export const ABSENT: Hidden = {
  value: undefined,
  array: undefined,
  exported: undefined,
  integer: undefined,
  nameref: undefined,
  partly: false,
};

// One function call being walked: what its `local` hid of each variable of the caller
// (null where the paths hid two different things), and, once `local "$n"` hid a name the
// walk does not know, what each variable was then (null where the paths differ), as any of
// them may be the one it hid; `unnamed` is null while every name it hid is known.
export interface Frame {
  readonly hidden: Map<string, Hidden | null>;
  unnamed: ReadonlyMap<string, Hidden | null> | null;
}

// The builtins a command word may not run on a path, as `enable -n` turned them off or
// `enable -f` loaded another: every name once the shell ran a script the walk could not
// read, which may have done either for any name, declared a function of it, or defined an
// alias of it, which counts from `since` (see Ready).
export type Shadowed = ReadonlySet<string> | { readonly since: Ready };

// Whether a fact holds on every path into a statement (`all`), or on some of them
// (`some`): an export, or the integer attribute of `declare -i`.
export type OnPaths = 'all' | 'some';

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

// What the walk knows at a statement on the paths that reach it, with the variables that
// `export` (or `declare -x`) gave to the commands it runs, until an `unset`, on every
// path or on some, the aliases, the arrays whose every element it knows, and the
// functions declared so far, with those that `export -f` gave to the shells it starts, on
// every path or on some. `partlySet` names each variable that some path leaves unset,
// whose value is null. `exit` holds each EXIT trap the shell may
// run as it exits. `namerefs` gives, for each variable that `declare -n` made a nameref,
// the variable it names (null when the walk does not know it). `integers` names each
// variable that `declare -i` gave the integer attribute, whose writes bash evaluates as
// arithmetic. `locals` holds a frame for each function call being walked (the innermost
// last). `shadowed` names the builtins a word may not run. `unaliased` gives, for each
// alias that `unalias` removed, when its removal counts (see Ready). `allexport` says
// whether `set -a` holds, which exports each variable and function written after it (null
// where the paths disagree), and `lastpipe` whether `shopt -s lastpipe` holds, which runs
// the last command of a pipe in this shell (null where the paths disagree). `unlisted` says
// what each variable is that the scope holds no fact of. `importsAny` says whether any name
// the scope holds no function of may name a function the environment gave, whose body the
// walk does not read: bash and sh declare each `BASH_FUNC_NAME%%` of the environment, and
// a start whose rest is unknown may hold any. `passedIFS` is the IFS zsh passes on to the
// commands it starts: the one its environment gave, as given, until the line exports IFS
// (zsh 5.9.1); undefined where the environment gave none, or the shell exports its own.
export interface Scope extends Known {
  cwd: string | null;
  readonly vars: Map<string, string | null>;
  readonly partlySet: Set<string>;
  unlisted: Unlisted;
  readonly exported: Map<string, OnPaths>;
  readonly aliases: Map<string, Alias>;
  readonly arrays: Map<string, readonly string[]>;
  readonly functions: Map<string, ShellFunction>;
  readonly exportedFunctions: Map<string, OnPaths>;
  readonly exit: Set<ExitTrap>;
  readonly namerefs: Map<string, string | null>;
  readonly integers: Map<string, OnPaths>;
  readonly locals: Frame[];
  shadowed: Shadowed;
  readonly unaliased: Map<string, Ready>;
  allexport: boolean | null;
  lastpipe: boolean | null;
  readonly importsAny: boolean;
  passedIFS: EnvironmentValue | undefined;
}

// The environment variable through which bash gives an exported function to the shells it
// starts, and the function such a variable names.
export const exportedFunction = (name: string): string => `BASH_FUNC_${name}%%`;
const exportedName = (variable: string): string | undefined =>
  /^BASH_FUNC_(.+)%%$/s.exec(variable)?.[1];

export function startScope(
  cwd: string | null,
  home: string | null,
  environment: Environment,
  variant: ShellVariant,
): Scope {
  // bash, and sh as bash in POSIX mode, declare each function the environment exports,
  // whose body the walk does not read; zsh and mksh keep it as a variable.
  const imports = variant === 'bash' || variant === 'posix';
  const imported = new Map<string, OnPaths>();
  const variables = new Map<string, EnvironmentValue>();
  for (const [variable, value] of environment.variables) {
    const name = imports ? exportedName(variable) : undefined;
    if (name === undefined) variables.set(variable, value);
    else imported.set(name, value.kind === 'maybe-unset' ? 'some' : 'all');
  }
  // A shell starts with IFS set to the default, whatever the environment holds, and `export
  // IFS` exports it (bash 5.3, zsh 5.9.1). bash and sh keep an IFS the environment gives
  // exported, with the default value; zsh keeps its own unexported and passes the
  // environment's on. mksh was not probed: its IFS and what it passes on are not known.
  const ifs = variables.get('IFS');
  variables.delete('IFS');
  const vars = new Map<string, EnvironmentValue>(variables);
  vars.set(
    'IFS',
    ifs !== undefined && variant === 'mksh'
      ? { kind: 'unknown' }
      : { kind: 'set', value: DEFAULT_IFS },
  );
  if (ifs !== undefined && imports) variables.set('IFS', ifs);
  return {
    cwd,
    home,
    vars: new Map(
      [...vars].map(([name, value]) => [
        name,
        value.kind === 'set' ? value.value : null,
      ]),
    ),
    partlySet: new Set(
      [...vars].flatMap(([name, value]) =>
        value.kind === 'maybe-unset' ? [name] : [],
      ),
    ),
    unlisted: environment.rest === 'unknown' ? 'exported' : 'unset',
    // A variable the environment may not hold is exported on the paths that hold it.
    exported: new Map(
      [...variables].map(([name, value]) => [
        name,
        value.kind === 'maybe-unset' ? 'some' : 'all',
      ]),
    ),
    aliases: new Map(),
    arrays: new Map(),
    functions: new Map(
      [...imported].map(
        ([name, paths]) => [name, { kind: 'unknown', paths }] as const,
      ),
    ),
    exportedFunctions: imported,
    exit: new Set(),
    namerefs: new Map(),
    integers: new Map(),
    locals: [],
    shadowed: new Set(),
    unaliased: new Map(),
    allexport: false,
    lastpipe: false,
    importsAny: imports && environment.rest === 'unknown',
    passedIFS:
      ifs === undefined || imports
        ? undefined
        : variant === 'zsh'
          ? ifs
          : { kind: 'maybe-unset' },
  };
}

// A copy of `scope` that one path changes on its own.
export const clone = (scope: Scope): Scope => ({
  cwd: scope.cwd,
  home: scope.home,
  vars: new Map(scope.vars),
  partlySet: new Set(scope.partlySet),
  unlisted: scope.unlisted,
  exported: new Map(scope.exported),
  aliases: new Map(scope.aliases),
  arrays: new Map(scope.arrays),
  functions: new Map(scope.functions),
  exportedFunctions: new Map(scope.exportedFunctions),
  exit: new Set(scope.exit),
  namerefs: new Map(scope.namerefs),
  integers: new Map(scope.integers),
  locals: scope.locals.map((frame) => ({
    hidden: new Map(frame.hidden),
    unnamed: frame.unnamed,
  })),
  shadowed: scope.shadowed,
  unaliased: new Map(scope.unaliased),
  allexport: scope.allexport,
  lastpipe: scope.lastpipe,
  importsAny: scope.importsAny,
  passedIFS: scope.passedIFS,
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
    ? a.kind === 'unknown' && b.kind === 'unknown' && a.paths === b.paths
    : a.kind === b.kind && sameDeclaration(a.declaration, b.declaration);

const sameHidden = (a: Hidden | null, b: Hidden | null): boolean =>
  a === null || b === null
    ? a === b
    : a.value === b.value &&
      a.exported === b.exported &&
      a.integer === b.integer &&
      a.nameref === b.nameref &&
      a.partly === b.partly &&
      (a.array === undefined || b.array === undefined
        ? a.array === b.array
        : sameList(a.array, b.array));

const sameSet = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean =>
  a.size === b.size && a.isSubsetOf(b);

// What a variable holds where two paths meet: each fact the paths give alike, and the
// others unknown. It is partly set where one path sets it and the other does not, and
// exported on `some` paths where one exports it and the other does not.
export function joinHidden(a: Hidden | null, b: Hidden | null): Hidden | null {
  if (a === null || b === null) return null;
  return {
    value: a.value === b.value ? a.value : null,
    array:
      a.array !== undefined &&
      b.array !== undefined &&
      sameList(a.array, b.array)
        ? a.array
        : undefined,
    exported: a.exported === b.exported ? a.exported : 'some',
    integer: a.integer === b.integer ? a.integer : 'some',
    nameref: a.nameref === b.nameref ? a.nameref : null,
    partly:
      a.partly ||
      b.partly ||
      (a.value === undefined) !== (b.value === undefined),
  };
}

const sameFrame = (a: Frame, b: Frame): boolean =>
  sameEach(a.hidden, b.hidden, sameHidden) &&
  (a.unnamed === null || b.unnamed === null
    ? a.unnamed === b.unnamed
    : sameEach(a.unnamed, b.unnamed, sameHidden));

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
  sameSet(a.partlySet, b.partlySet) &&
  a.unlisted === b.unlisted &&
  sameEach(a.exported, b.exported, (x, y) => x === y) &&
  sameEach(a.aliases, b.aliases, sameAlias) &&
  sameEach(a.arrays, b.arrays, sameList) &&
  sameEach(a.functions, b.functions, sameFunction) &&
  sameEach(a.exportedFunctions, b.exportedFunctions, (x, y) => x === y) &&
  sameTraps(a.exit, b.exit) &&
  sameEach(a.namerefs, b.namerefs, (x, y) => x === y) &&
  sameEach(a.integers, b.integers, (x, y) => x === y) &&
  a.locals.length === b.locals.length &&
  a.locals.every((frame, i) => sameFrame(frame, b.locals[i]!)) &&
  ('since' in a.shadowed || 'since' in b.shadowed
    ? 'since' in a.shadowed &&
      'since' in b.shadowed &&
      sameReady(a.shadowed.since, b.shadowed.since)
    : sameSet(a.shadowed, b.shadowed)) &&
  sameEach(a.unaliased, b.unaliased, sameReady) &&
  a.allexport === b.allexport &&
  a.lastpipe === b.lastpipe &&
  a.importsAny === b.importsAny &&
  samePassed(a.passedIFS, b.passedIFS);

const samePassed = (
  a: EnvironmentValue | undefined,
  b: EnvironmentValue | undefined,
): boolean =>
  a === undefined || b === undefined
    ? a === b
    : a.kind === b.kind &&
      (a.kind !== 'set' || (b.kind === 'set' && a.value === b.value));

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

// Where two paths of one call meet: what either path's `local` hid is unknown where they hid
// two different things, and a name the walk does not know that either path hid may be
// any name, with what each variable was then unknown where the paths differ.
function joinFrame(a: Frame, b: Frame | undefined): Frame {
  const unnamed =
    a.unnamed === null || b?.unnamed == null
      ? (a.unnamed ?? b?.unnamed ?? null)
      : joinEach(a.unnamed, b.unnamed, sameHidden, (x, y) =>
          joinHidden(x ?? ABSENT, y ?? ABSENT),
        );
  return {
    hidden: joinEach(a.hidden, b?.hidden ?? new Map(), sameHidden, () => null),
    unnamed,
  };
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

// Whether a function of a name is declared on every path.
export const everyPath = (f: ShellFunction | undefined): boolean =>
  f !== undefined &&
  (f.kind === 'declared' || (f.kind === 'unknown' && f.paths === 'all'));

// The function of a name that the paths give two ways: the declaration of one path where
// the other declares none, or declares the same one on only some of its paths, counts on
// some paths; any other two are unknown, on every path where both declare one.
function joinFunction(
  x: ShellFunction | undefined,
  y: ShellFunction | undefined,
): ShellFunction {
  const paths = everyPath(x) && everyPath(y) ? 'all' : 'some';
  if (x?.kind === 'unknown' || y?.kind === 'unknown')
    return { kind: 'unknown', paths };
  const declared = x ?? y!;
  return x === undefined ||
    y === undefined ||
    sameDeclaration(x.declaration, y.declaration)
    ? { kind: 'maybe', declaration: declared.declaration }
    : { kind: 'unknown', paths };
}

// The scope where the paths `a` and `b` meet, the flat lattice of ShellCheck's and
// Semgrep's dataflow (ADR 0008): a fact both paths give one value keeps it, and one they
// give two values, or that one path does not set, is unknown. A folder or variable
// becomes null, an array or nameref target unknown, and an alias the paths define with
// two texts has an unknown text; an alias one path defines counts, as the walk reads a
// call both as written and with the alias. A variable one path sets and the other does
// not is partly set, and one only one path exports is exported on `some` paths, so the
// environment gives it as maybe unset (ADR 0010). A variable that has the integer
// attribute on one path only has it on `some` paths, and the shell may run any EXIT trap
// either path set. A function one path declares counts on some paths, one the paths
// declare with two bodies is unknown, and one either path exports is exported, on `some`
// paths unless both export it, as a shell started after it may run it. What `local` hid is
// unknown where the paths hid two different things. A builtin either path shadows is
// shadowed, an alias stays removed only where both paths removed it, and `set -a` holds
// where both paths agree. Where no path comes from one side (undefined:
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
    partlySet: new Set([
      ...a.partlySet,
      ...b.partlySet,
      ...[...a.vars.keys()].filter((name) => !b.vars.has(name)),
      ...[...b.vars.keys()].filter((name) => !a.vars.has(name)),
    ]),
    unlisted: weaker(a.unlisted, b.unlisted),
    exported: joinEach(
      a.exported,
      b.exported,
      (x, y) => x === y,
      () => 'some',
    ),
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
    exportedFunctions: joinEach(
      a.exportedFunctions,
      b.exportedFunctions,
      (x, y) => x === y,
      () => 'some',
    ),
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
    locals: a.locals.map((frame, i) => joinFrame(frame, b.locals[i])),
    shadowed: joinShadowed(a.shadowed, b.shadowed),
    unaliased: joinEach(a.unaliased, b.unaliased, sameReady, (x, y) =>
      x === undefined || y === undefined ? undefined : joinRemoved(x, y),
    ),
    allexport: a.allexport === b.allexport ? a.allexport : null,
    lastpipe: a.lastpipe === b.lastpipe ? a.lastpipe : null,
    importsAny: a.importsAny || b.importsAny,
    // Both paths start from one environment: they pass on its IFS, or one stopped.
    passedIFS: samePassed(a.passedIFS, b.passedIFS)
      ? a.passedIFS
      : { kind: 'maybe-unset' },
  };
}
