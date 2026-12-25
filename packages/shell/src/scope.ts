import type { Stmt } from 'sh-syntax';

import {
  MAINTAINED,
  type Maintained,
  type MaintainedVariables,
} from './maintained.ts';
import { nth } from './nth.ts';
import {
  type ShellOptions,
  isBashOptions,
  joinOptions,
  sameOptions,
  startOptions,
} from './options.ts';
import type {
  Environment,
  EnvironmentValue,
  ExecutionEnvironment,
  PathFrame,
  ProgramCommand,
  Script,
} from './reached.ts';
import type { ShellVariant } from './shell-variant.ts';
import {
  type Exported,
  type OnPaths,
  type Setting,
  UNSET,
  type Variable,
  Variables,
  joinVariable,
  sameVariable,
} from './variables.ts';
import { DEFAULT_IFS, type Known, type Positional } from './words.ts';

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
  // The script whose `alias` defined it (ScriptSource `alias`).
  readonly definedIn: Script;
}

// The action of `trap ACTION EXIT`, which the shell runs when it exits: in the folder it is
// in then, after its last command.
export interface ExitTrap {
  readonly action: string;
  readonly by: ProgramCommand;
  readonly filtered: boolean;
  // The script whose `trap` set it (ScriptSource `trap`).
  readonly in: Script;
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
// builtin or program runs), or the last one the walk read where a script it did not read
// ran since, which may have declared another or unset it (`redefinable`, an unseen layer
// in front of the body, ADR 0014), or one the walk cannot read, on every path (two paths
// declared it with two bodies, the environment gave it) or on some (the environment may
// have given it, a script the walk did not read may have declared it).
export type ShellFunction =
  | {
      readonly kind: 'declared' | 'maybe' | 'redefinable';
      readonly declaration: Declaration;
    }
  | { readonly kind: 'unknown'; readonly paths: OnPaths };

// One function call being walked: the variable of the caller that its `local` hid of each
// name, which its return gives back (null where the paths hid two different things), and,
// once `local "$n"` hid a name the walk does not know, what each variable was then (null
// where the paths differ), as any of them may be the one it hid; `unnamed` is null while
// every name it hid is known. `restores` holds the options its return may give back: bash's
// and dash's `local -` saves those that hold as it runs, and zsh saves those of the call,
// which its return gives back where local_options holds then. `positional` holds the
// caller's positional parameters, which the return gives back.
export interface Frame {
  readonly positional: Positional;
  readonly hidden: Map<string, Variable | null>;
  unnamed: ReadonlyMap<string, Variable | null> | null;
  restores: Restores | null;
}

// The shell options a call's return gives back (see frames.ts returned), on every path
// into it or on some.
export interface Restores {
  readonly saved: ShellOptions;
  readonly paths: OnPaths;
}

// The builtins a command word may not run on a path, as `enable -n` turned them off or
// `enable -f` loaded another: every name once the shell ran a script the walk could not
// read, which may have done either for any name, declared a function of it, or defined an
// alias of it, which counts from `since` (see Ready).
export type Shadowed = ReadonlySet<string> | { readonly since: Ready };

// What the walk knows at a statement on the paths that reach it: its variables (see
// Variable), the aliases, and the functions declared so far, with those that `export -f`
// gave to the shells it starts, on every path or on some. `exit` holds each EXIT trap the
// shell may run as it exits. `positional` holds the positional parameters (see
// Positional). `locals` holds a frame for each function call being walked
// (the innermost last). `shadowed` names the builtins a word may not run. `unaliased`
// gives, for each alias that `unalias` removed, when its removal counts (see Ready).
// `unknownAliases` says from when any word may be an alias whose text the walk cannot
// read, which an `alias` whose word it does not know defined (null where none did).
// `options` holds the shell options the walk reads, each in one value (see options.ts):
// `options.allexport` says whether `set -a` holds, which exports each variable and
// function written after it (null where the paths disagree). `importsAny` says whether
// any name the scope holds no function of may name a function the environment gave, whose
// body the walk does not read: bash and sh declare each `BASH_FUNC_NAME%%` of the
// environment, and a start whose rest is unknown may hold any. `passedIFS` is the IFS zsh
// passes on to the commands it starts: the one its environment gave, as given, until the
// line exports IFS (zsh 5.9.1); undefined where the environment gave none, or the shell
// exports its own. `execStdin` says an `exec` with no command may have given this shell a
// stdin that may hold a script (see execFeeds); no later `exec` takes it back, as the walk
// does not follow the descriptors, but a subshell on the right side of a pipe starts
// without it. `environment` is the shell execution environment the scope is of: a subshell
// walks a copy of the scope with an environment of its own (see subshell).
export interface Scope extends Known {
  readonly environment: ExecutionEnvironment;
  cwd: string | null;
  positional: Positional;
  options: ShellOptions;
  readonly variables: Variables;
  readonly aliases: Map<string, Alias>;
  readonly functions: Map<string, ShellFunction>;
  readonly exportedFunctions: Map<string, OnPaths>;
  readonly exit: Set<ExitTrap>;
  readonly locals: Frame[];
  shadowed: Shadowed;
  readonly unaliased: Map<string, Ready>;
  unknownAliases: Ready | null;
  readonly importsAny: boolean;
  passedIFS: EnvironmentValue | undefined;
  execStdin: boolean;
}

// The environment variable through which bash gives an exported function to the shells it
// starts, and the function such a variable names.
export const exportedFunction = (name: string): string => `BASH_FUNC_${name}%%`;
export const exportedName = (variable: string): string | undefined =>
  /^BASH_FUNC_(.+)%%$/s.exec(variable)?.[1];

const plainVariable = (
  set: Setting,
  exported: Exported | undefined,
): Variable => ({
  set,
  exported,
  integer: undefined,
  nameref: undefined,
});

// Where the environment exports a variable it gives (undefined: it gives none).
function givenExport(
  given: EnvironmentValue | undefined,
): Exported | undefined {
  if (given === undefined) return undefined;
  return given.kind === 'maybe-unset' ? 'some' : 'all';
}

// The variable an environment value gives, exported as given.
const givenVariable = (given: EnvironmentValue): Variable =>
  plainVariable(
    {
      paths: given.kind === 'maybe-unset' ? 'some' : 'all',
      text: given.kind === 'set' ? given.value : null,
      elements: undefined,
    },
    givenExport(given),
  );

// The variable one shell starts with for a name, as `rule` says (undefined or `given`: the
// shell keeps what its environment gives, as any variable; see StartRule; `unknown`: the
// shell sets its own value, which it may export where its environment gave one, see
// Untracked in maintained.ts), from what its environment gives (undefined: nothing) and
// the shell's own value. One the shell sets and no export took is exported only through
// the rest (see Exported). `exported` is not here: startExports gives those names, so
// startScope never asks for them.
function startVariable(
  rule: Exclude<Maintained['start'], 'exported'> | undefined,
  given: EnvironmentValue | undefined,
  own: Setting,
): Variable {
  switch (rule) {
    case undefined:
    case 'given':
      return given === undefined ? UNSET : givenVariable(given);
    case 'kept':
      if (given === undefined) return plainVariable(own, undefined);
      return given.kind === 'maybe-unset'
        ? plainVariable(
            { paths: 'all', text: null, elements: undefined },
            'some',
          )
        : givenVariable(given);
    case 'unknown':
      return plainVariable(own, given === undefined ? undefined : 'some');
  }
}

// The variables each shell exports as it starts, whatever its environment gives: bash
// PWD and SHLVL; zsh these, `_`, and OLDPWD, set to PWD, and HOME and LOGNAME, from the
// password file, where the environment gives none; dash PWD only, keeping the SHLVL its
// environment gives (`env -i bash -c 'exec env'` prints PWD and SHLVL; probed in a root
// with an empty /etc, bash 5.3.9, sh as bash, zsh 5.9.1 -f, dash 0.5.13). SHLVL counts the
// shells, `_` names the program that runs, and the walk knows neither. bash's `_` is
// exported only as its environment gives it (see maintained.ts).
function startExports(
  variant: ShellVariant,
  values: Map<string, EnvironmentValue>,
  exports: Map<string, EnvironmentValue>,
): void {
  const unknown: EnvironmentValue = { kind: 'unknown' };
  exports.set('PWD', unknown);
  for (const name of variant === 'zsh' ? ['SHLVL', '_'] : ['SHLVL']) {
    const given = exports.get(name);
    const value: EnvironmentValue =
      variant !== 'posix' ||
      (given !== undefined && given.kind !== 'maybe-unset')
        ? unknown
        : { kind: 'maybe-unset' };
    values.set(name, value);
    exports.set(name, value);
  }
  if (variant !== 'zsh') return;
  const pwd = values.get('PWD');
  if (pwd === undefined)
    throw new Error('zsh sets OLDPWD to PWD, which has no value');
  values.set('OLDPWD', pwd);
  exports.set('OLDPWD', unknown);
  for (const name of ['HOME', 'LOGNAME']) {
    const given = exports.get(name);
    if (given === undefined || given.kind === 'maybe-unset') {
      values.set(name, unknown);
      exports.set(name, unknown);
    }
  }
}

export function startScope(
  cwd: string | null,
  environment: Environment,
  variant: ShellVariant,
  parent: ExecutionEnvironment | null,
): Scope {
  // bash, and sh as bash in POSIX mode, declare each function the environment exports,
  // whose body the walk does not read; zsh keeps it as a variable.
  const imports = variant === 'bash' || variant === 'posix';
  const imported = new Map<string, OnPaths>();
  const exports = new Map<string, EnvironmentValue>();
  // A name the environment gives as unset is one the shell does not get, where the rest
  // may give any other.
  const unset: string[] = [];
  for (const [variable, value] of environment.variables) {
    if (value.kind === 'unset') {
      unset.push(variable);
      continue;
    }
    const name = imports ? exportedName(variable) : undefined;
    if (name === undefined) exports.set(variable, value);
    else imported.set(name, value.kind === 'maybe-unset' ? 'some' : 'all');
  }
  // A shell starts with IFS set to the default, whatever the environment holds, and `export
  // IFS` exports it (bash 5.3, zsh 5.9.1). bash and sh keep an IFS the environment gives
  // exported, with the default value; zsh keeps its own unexported and passes the
  // environment's on.
  const ifs = exports.get('IFS');
  exports.delete('IFS');
  const values = new Map<string, EnvironmentValue>(exports);
  values.set('IFS', { kind: 'set', value: DEFAULT_IFS });
  if (ifs !== undefined && imports) exports.set('IFS', ifs);
  // The shell sets PWD to its folder (`cwd`, the path the system gives, as getcwd does),
  // but keeps the environment's PWD where that names the same folder through a symlink,
  // which the walk cannot check (bash 5.3 and zsh 5.9.1, ADR 0010). So PWD is the folder
  // only where the environment gives no PWD or that same path (see startExports for its
  // export). bash keeps the environment's OLDPWD only where it names a
  // folder, which the walk does not know.
  const environmentPwd = exports.get('PWD');
  const keeps =
    environmentPwd === undefined
      ? environment.rest === 'unset' || unset.includes('PWD')
      : environmentPwd.kind === 'set' && environmentPwd.value === cwd;
  values.set(
    'PWD',
    cwd === null || !keeps ? { kind: 'unknown' } : { kind: 'set', value: cwd },
  );
  // bash enters POSIX mode as SHELLOPTS names posix, and so does sh as bash, which sets
  // POSIXLY_CORRECT to y then, unexported; dash sets none (probed).
  const options = startOptions(variant, environment);
  if (
    isBashOptions(options) &&
    options.posix !== false &&
    !exports.has('POSIXLY_CORRECT') &&
    (environment.rest === 'unset' || unset.includes('POSIXLY_CORRECT'))
  )
    values.set(
      'POSIXLY_CORRECT',
      options.posix === true && variant === 'bash'
        ? { kind: 'set', value: 'y' }
        : { kind: 'maybe-unset' },
    );
  // bash keeps SHELLOPTS and BASHOPTS as readonly mirrors of its live options, each a
  // colon list that names every option on, those the walk does not hold too, so their
  // text is not known; they stay exported where the environment gave them (bash 5.3
  // variables.c set_shellopts, set_bashopts; probed: after `set -P; export SHELLOPTS`
  // a child bash starts with physical). dash has neither.
  if (variant === 'bash' || variant === 'posix')
    for (const mirror of ['SHELLOPTS', 'BASHOPTS'])
      values.set(
        mirror,
        variant === 'bash' || exports.has(mirror)
          ? { kind: 'unknown' }
          : { kind: 'maybe-unset' },
      );
  if (exports.has('OLDPWD')) {
    values.set('OLDPWD', { kind: 'maybe-unset' });
    exports.set('OLDPWD', { kind: 'maybe-unset' });
  }
  startExports(variant, values, exports);
  // zsh's CDPATH and its tied cdpath start empty (zsh 5.9.1); cd reads them. The others
  // hold what the walk does not know: the host, the user, the time, the shell's build.
  const empty = variant === 'zsh' && environment.rest === 'unset';
  const own = (name: string): Setting => ({
    paths: 'all',
    text: empty && name === 'CDPATH' ? '' : null,
    elements: empty && name === 'cdpath' ? [] : undefined,
  });
  const shells = MAINTAINED[variant];
  // Each name a shell of the variant sets as it starts, but those startExports gives.
  const exported = (rows: MaintainedVariables, name: string) =>
    rows.get(name)?.start === 'exported';
  const starts = new Set(
    shells.flatMap((rows) =>
      [...rows.keys()].filter(
        (name) => !shells.some((other) => exported(other, name)),
      ),
    ),
  );
  // A variable the environment may not hold is set and exported on the paths that hold it,
  // and one each shell sets as it starts is what its row makes of the given one, in
  // sh the join of what dash and bash make of it.
  const variables = new Variables(
    [
      ...[...values]
        .filter(([name]) => !starts.has(name))
        .map(([name, value]): [string, Variable] => {
          const given = exports.get(name);
          return [
            name,
            {
              ...givenVariable(value),
              exported: givenExport(given),
            },
          ];
        }),
      ...[...starts].map((name): [string, Variable] => [
        name,
        shells
          .map((rows) => {
            const rule = rows.get(name)?.start;
            return startVariable(
              rule === 'exported' ? undefined : rule,
              exports.get(name),
              own(name),
            );
          })
          .reduce(joinVariable),
      ]),
    ],
    environment.rest === 'unknown' ? 'exported' : 'unset',
    unset,
  );
  // bash starts with OLDPWD exported, unset where its environment gives none or one that
  // names no folder (variables.c initialize_shell_variables: att_exported and
  // att_invisible), so a later write of it is exported; dash keeps one its environment
  // gives (probed: `OLDPWD=/b; env` passes OLDPWD=/b in bash, and in sh as bash).
  if (variant === 'bash' || variant === 'posix')
    variables.update('OLDPWD', (variable) => ({
      ...variable,
      exported:
        variant === 'bash' || variable.exported === 'all' ? 'all' : 'some',
    }));
  return {
    environment: { parent },
    cwd,
    positional: null,
    variables,
    aliases: new Map(),
    functions: new Map(
      [...imported].map(
        ([name, paths]) => [name, { kind: 'unknown', paths }] as const,
      ),
    ),
    exportedFunctions: imported,
    exit: new Set(),
    locals: [],
    shadowed: new Set(),
    unaliased: new Map(),
    unknownAliases: null,
    options,
    importsAny: imports && environment.rest === 'unknown',
    passedIFS: imports ? undefined : ifs,
    execStdin: false,
  };
}

// A copy of `scope` that one path changes on its own.
export const clone = (scope: Scope): Scope => ({
  environment: scope.environment,
  cwd: scope.cwd,
  positional: scope.positional,
  variables: scope.variables.clone(),
  aliases: new Map(scope.aliases),
  functions: new Map(scope.functions),
  exportedFunctions: new Map(scope.exportedFunctions),
  exit: new Set(scope.exit),
  locals: scope.locals.map((frame) => ({
    hidden: new Map(frame.hidden),
    unnamed: frame.unnamed,
    restores: frame.restores,
    positional: frame.positional,
  })),
  shadowed: scope.shadowed,
  unaliased: new Map(scope.unaliased),
  unknownAliases: scope.unknownAliases,
  options: scope.options,
  importsAny: scope.importsAny,
  passedIFS: scope.passedIFS,
  execStdin: scope.execStdin,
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

const sameHidden = (a: Variable | null, b: Variable | null): boolean =>
  a === null || b === null ? a === b : sameVariable(a, b);

const sameSet = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean =>
  a.size === b.size && a.isSubsetOf(b);

// What `local` hid of a variable where two paths meet: unknown (null) where either hid
// something unknown, else the join of the two (see joinVariable).
export const joinHidden = (
  a: Variable | null,
  b: Variable | null,
): Variable | null => (a === null || b === null ? null : joinVariable(a, b));

const sameRestores = (a: Restores | null, b: Restores | null): boolean =>
  a === null || b === null
    ? a === b
    : a.paths === b.paths && sameOptions(a.saved, b.saved);

const sameFrame = (a: Frame, b: Frame): boolean =>
  samePositional(a.positional, b.positional) &&
  sameRestores(a.restores, b.restores) &&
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
const samePositional = (a: Positional, b: Positional): boolean =>
  a === null || b === null
    ? a === b
    : a.length === b.length && a.every((value, i) => value === b[i]);

// The positional parameters where two paths meet: as many as both give, each the value
// both give it or unknown, or unknown in number where the paths give two numbers.
const joinPositional = (a: Positional, b: Positional): Positional =>
  b === null || a?.length !== b.length
    ? null
    : samePositional(a, b)
      ? a
      : a.map((value, i) => (value === b[i] ? value : null));

export const same = (a: Scope, b: Scope): boolean =>
  a.cwd === b.cwd &&
  samePositional(a.positional, b.positional) &&
  a.variables.same(b.variables) &&
  sameEach(a.aliases, b.aliases, sameAlias) &&
  sameEach(a.functions, b.functions, sameFunction) &&
  sameEach(a.exportedFunctions, b.exportedFunctions, (x, y) => x === y) &&
  sameTraps(a.exit, b.exit) &&
  a.locals.length === b.locals.length &&
  a.locals.every((frame, i) => sameFrame(frame, nth(b.locals, i))) &&
  ('since' in a.shadowed || 'since' in b.shadowed
    ? 'since' in a.shadowed &&
      'since' in b.shadowed &&
      sameReady(a.shadowed.since, b.shadowed.since)
    : sameSet(a.shadowed, b.shadowed)) &&
  sameEach(a.unaliased, b.unaliased, sameReady) &&
  (a.unknownAliases === null || b.unknownAliases === null
    ? a.unknownAliases === b.unknownAliases
    : sameReady(a.unknownAliases, b.unknownAliases)) &&
  sameOptions(a.options, b.options) &&
  a.importsAny === b.importsAny &&
  samePassed(a.passedIFS, b.passedIFS) &&
  a.execStdin === b.execStdin;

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

// The options a return gives back where two paths meet: what either path saved, the join
// where both did, on some paths unless both saved them on every path.
function joinRestores(a: Restores | null, b: Restores | null): Restores | null {
  if (a === null || b === null) {
    const saved = a ?? b;
    return saved && { saved: saved.saved, paths: 'some' };
  }
  return {
    saved: joinOptions(a.saved, b.saved),
    paths: a.paths === 'all' && b.paths === 'all' ? 'all' : 'some',
  };
}

// Where two paths of one call meet: what either path's `local` hid is unknown where they hid
// two different things, and a name the walk does not know that either path hid may be
// any name, with what each variable was then unknown where the paths differ.
function joinFrame(a: Frame, b: Frame | undefined): Frame {
  const unnamed =
    a.unnamed === null || b?.unnamed == null
      ? (a.unnamed ?? b?.unnamed ?? null)
      : joinEach(a.unnamed, b.unnamed, sameHidden, (x, y) =>
          joinHidden(x ?? UNSET, y ?? UNSET),
        );
  return {
    hidden: joinEach(a.hidden, b?.hidden ?? new Map(), sameHidden, () => null),
    unnamed,
    restores: joinRestores(a.restores, b?.restores ?? null),
    positional:
      b === undefined
        ? a.positional
        : joinPositional(a.positional, b.positional),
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
// some paths, and stays redefinable where either path may have redefined it; any other
// two are unknown, on every path where both declare one.
function joinFunction(
  x: ShellFunction | undefined,
  y: ShellFunction | undefined,
): ShellFunction {
  const paths = everyPath(x) && everyPath(y) ? 'all' : 'some';
  if (x?.kind === 'unknown' || y?.kind === 'unknown')
    return { kind: 'unknown', paths };
  const declared = x ?? y;
  if (declared === undefined)
    throw new Error('two paths join a function that neither declares');
  if (
    x !== undefined &&
    y !== undefined &&
    !sameDeclaration(x.declaration, y.declaration)
  )
    return { kind: 'unknown', paths };
  return {
    kind:
      x?.kind === 'redefinable' || y?.kind === 'redefinable'
        ? 'redefinable'
        : 'maybe',
    declaration: declared.declaration,
  };
}

// The scope where the paths `a` and `b` meet, the flat lattice of ShellCheck's and
// Semgrep's dataflow (ADR 0008): a fact both paths give one value keeps it, and one they
// give two values, or that one path does not set, is unknown. A folder or variable
// becomes null, an array or nameref target unknown, and an alias the paths define with
// two texts has an unknown text; an alias one path defines counts, as the walk reads a
// call both as written and with the alias. A variable one path sets and the other does
// not is set on `some` paths, and one only one path exports is exported on `some` paths, so the
// environment gives it as maybe unset (ADR 0010). A variable that has the integer
// attribute on one path only has it on `some` paths, and the shell may run any EXIT trap
// either path set. A function one path declares counts on some paths, one the paths
// declare with two bodies is unknown, and one either path exports is exported, on `some`
// paths unless both export it, as a shell started after it may run it. What `local` hid is
// unknown where the paths hid two different things. A builtin either path shadows is
// shadowed, an alias stays removed only where both paths removed it, `set -a` holds
// where both paths agree, and a stdin that an `exec` gave on either path is there. Where no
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
    // Paths that meet run in one shell.
    environment: a.environment,
    cwd: a.cwd === b.cwd ? a.cwd : null,
    positional: joinPositional(a.positional, b.positional),
    variables: a.variables.join(b.variables),
    aliases: joinEach(a.aliases, b.aliases, sameAlias, (x, y) =>
      x === undefined || y === undefined
        ? (x ?? y)
        : {
            text: x.text === y.text ? x.text : null,
            ready: joinReady(x.ready, y.ready),
            definedIn: x.definedIn,
          },
    ),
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
    locals: a.locals.map((frame, i) => joinFrame(frame, b.locals[i])),
    shadowed: joinShadowed(a.shadowed, b.shadowed),
    unaliased: joinEach(a.unaliased, b.unaliased, sameReady, (x, y) =>
      x === undefined || y === undefined ? undefined : joinRemoved(x, y),
    ),
    unknownAliases:
      a.unknownAliases === null || b.unknownAliases === null
        ? (a.unknownAliases ?? b.unknownAliases)
        : joinReady(a.unknownAliases, b.unknownAliases),
    options: joinOptions(a.options, b.options),
    importsAny: a.importsAny || b.importsAny,
    // Both paths start from one environment: they pass on its IFS, or one stopped.
    passedIFS: samePassed(a.passedIFS, b.passedIFS)
      ? a.passedIFS
      : { kind: 'maybe-unset' },
    execStdin: a.execStdin || b.execStdin,
  };
}
