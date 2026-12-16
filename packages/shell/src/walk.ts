import { isAbsolute, resolve } from 'node:path/posix';

import {
  type ArithmExpr,
  type Assign,
  BinAritOperator,
  BinCmdOperator,
  BinTestOperator,
  type BinaryCmd,
  type CaseClause,
  CaseOperator,
  type CmdSubst,
  type Command,
  type DeclClause,
  type File,
  type ForClause,
  type FuncDecl,
  type IfClause,
  type LetClause,
  type Lit,
  type Node,
  ParExpOperator,
  type ProcSubst,
  type Stmt,
  type Word as SyntaxWord,
  UnAritOperator,
  UnTestOperator,
  walk,
} from 'sh-syntax/sync';

import type {
  Assignment,
  Environment,
  EnvironmentValue,
  PathFrame,
  Place,
  ProgramCommand,
  Reached,
  Redirection,
  RemotePlace,
  Script,
  Start,
  Substitution,
  UnknownProgramCommand,
  Wrapped,
} from './reached.ts';
import {
  ABSENT,
  type Alias,
  type Declaration,
  type Frame,
  type Hidden,
  type OnPaths,
  type Ready,
  type Scope,
  type Shadowed,
  type ShellFunction,
  clone,
  everyPath,
  exportedFunction,
  join,
  joinHidden,
  joinReady,
  same,
  startScope,
  weaker,
} from './scope.ts';
import type { ShellParser } from './shell-parser.ts';
import type { ShellVariant } from './shell-variant.ts';
import {
  DECIMAL,
  DEFAULT_IFS,
  type Fed,
  type Known,
  arithmValue,
  assignedWord,
  nodeText,
  scriptText,
  stdinFed,
  stdinText,
  stdoutToFile,
  toWord,
  unescapeAnsiC,
  wordFields,
  wordValue,
} from './words.ts';
import {
  type EnvironmentEdit,
  FIND_RUNS,
  type Lexeme,
  SHELL_PRECOMMANDS,
  SSH,
  SU,
  TIME,
  WATCH,
  WRAPPERS,
  XARGS,
  baseName,
  dockerCommand,
  onPath,
  unwrap,
} from './wrappers.ts';

// The variable that a write to `name` changes: the one a nameref names, past a nameref that
// names another (`declare -n r=x` makes `r=git` write x). Null when the walk does not know
// it: a nameref of unknown target, or a loop of namerefs.
function target(scope: Scope, name: string): string | null {
  const seen = new Set<string>();
  let at = name;
  while (scope.namerefs.has(at)) {
    const next = scope.namerefs.get(at) ?? null;
    if (next === null || seen.has(at)) return null;
    seen.add(at);
    at = next;
  }
  return at;
}

// Writes the text `value` (null when the walk cannot know it) to the variable a write to
// `name` changes, as bash stores it there (see `integerValue`), or forgets every variable
// when the walk does not know which one that is.
function setVariable(scope: Scope, name: string, value: string | null): void {
  storeVariable(scope, name, (variable) =>
    stored(scope, variable, value, () => integerValue(scope, value)),
  );
}

// The value bash stores in `variable` for the text `value`, or for the number `number`
// gives when the variable has the integer attribute: when only some paths gave it the
// attribute, the walk knows the value only where the two agree.
function stored(
  scope: Scope,
  variable: string,
  value: string | null,
  number: () => string | null,
): string | null {
  const integer = scope.integers.get(variable);
  if (integer === undefined) return value;
  const evaluated = number();
  return integer === 'all' || evaluated === value ? evaluated : null;
}

// Writes the value `stored` gives for the variable a write to `name` changes.
function storeVariable(
  scope: Scope,
  name: string,
  stored: (variable: string) => string | null,
): void {
  const variable = target(scope, name);
  if (variable === null) {
    forgetAll(scope);
    return;
  }
  scope.vars.set(variable, stored(variable));
  scope.partlySet.delete(variable);
  scope.arrays.delete(variable);
  exportWritten(scope.exported, variable, scope.allexport);
}

// `set -a` exports a variable or function written after it: on every path where it holds
// on every path, and on some where the paths disagree (null).
function exportWritten(
  exported: Map<string, OnPaths>,
  name: string,
  allexport: boolean | null,
): void {
  if (allexport === true) exported.set(name, 'all');
  else if (allexport === null && !exported.has(name))
    exported.set(name, 'some');
}

// A word the walk does not know, given to `export` or `export -n` (`unexport`), may name
// any of `names`: each may now be exported, or may no longer be.
function exportAny(
  exported: Map<string, OnPaths>,
  names: Iterable<string>,
  unexport: boolean,
): void {
  for (const name of names)
    if (unexport ? exported.has(name) : exported.get(name) !== 'all')
      exported.set(name, 'some');
}

// Each name of a variable that the walk holds a fact of.
const variableNames = (scope: Scope): Set<string> =>
  new Set([
    ...scope.vars.keys(),
    ...scope.arrays.keys(),
    ...scope.exported.keys(),
    ...scope.integers.keys(),
    ...scope.namerefs.keys(),
  ]);

// A variable whose value a command sets where the walk cannot know it.
function forget(scope: Scope, name: string): void {
  setVariable(scope, name, null);
}

// A variable that arithmetic sets to a number the walk does not know: no text is
// evaluated, so the integer attribute changes nothing.
function forgetNumber(scope: Scope, name: string): void {
  storeVariable(scope, name, () => null);
}

// The array and index of an element that a builtin's word names (`a[i]`), or null.
function elementName(
  word: string | null,
): { readonly name: string; readonly index: string } | null {
  const element = /^([A-Za-z_]\w*)\[(.*)\]$/s.exec(word ?? '');
  return element === null ? null : { name: element[1]!, index: element[2]! };
}

// How deep `holdsNoWrite` follows a name whose value is another name.
const NAME_DEPTH = 16;

// Whether bash, evaluating `text` as arithmetic, writes no variable. It evaluates the value
// of a variable an expression reads as an expression too (`y='x=5'; (( y ))` sets x), so
// only an empty text, a number, or a name whose known value is one of these is known to
// hold no assignment.
function holdsNoWrite(scope: Scope, text: string, depth = 0): boolean {
  const value = text.trim();
  if (value === '' || /^(?:0[Xx][\dA-Fa-f]+|\d+(?:#[\w@]+)?)$/.test(value))
    return true;
  if (!/^[A-Za-z_]\w*$/.test(value) || depth === NAME_DEPTH) return false;
  const named = scope.vars.get(value) ?? null;
  return named !== null && holdsNoWrite(scope, named, depth + 1);
}

// The value bash stores for the text `value` in a variable with the integer attribute: the
// text evaluated as arithmetic (`declare -i n; n=git` stores git's value, 0 when unset).
// The walk knows it for a decimal integer, or an empty text (0); any other text leaves it
// unknown and, when it may hold an assignment, forgets every variable.
function integerValue(scope: Scope, value: string | null): string | null {
  const text = value?.trim() ?? null;
  if (text === '') return '0';
  if (text !== null && DECIMAL.test(text))
    return BigInt.asIntN(64, BigInt(text)).toString();
  if (text === null || !holdsNoWrite(scope, text)) forgetAll(scope);
  return null;
}

// A write to a variable the walk cannot name: any variable may hold anything after it, one
// the scope holds no fact of too, and under `set -a` (on some paths, where it may hold) any
// may be exported after it.
function forgetAll(scope: Scope): void {
  for (const name of scope.vars.keys()) scope.vars.set(name, null);
  scope.arrays.clear();
  if (scope.allexport !== false) {
    exportAny(scope.exported, scope.vars.keys(), false);
    scope.unlisted = 'exported';
  } else scope.unlisted = weaker(scope.unlisted, 'set');
}

// The scope after a script the walk did not read ran in this shell, or once the passes of
// a loop or the calls one in another run out: the folder, each variable, alias text,
// nameref target, integer attribute, function, what `local` hid and `set -a` are
// unknown, each variable may be unset or exported, one the scope holds no fact of too, and
// each export and exported function may be taken back, an alias counts from the next line
// and none is removed, any builtin may be shadowed, and each call being walked may have
// hidden any variable.
function unread(walker: Walker, scope: Scope): Scope {
  return unreadFrom(readyNow(walker), scope);
}

// The scope after a script the walk did not read, which ran at `now` (see Ready).
function unreadFrom(now: Ready, scope: Scope): Scope {
  scope.cwd = null;
  forgetAll(scope);
  for (const [name, alias] of scope.aliases)
    scope.aliases.set(name, { text: null, ready: joinReady(alias.ready, now) });
  scope.unaliased.clear();
  scope.allexport = null;
  for (const name of scope.namerefs.keys()) scope.namerefs.set(name, null);
  for (const name of scope.integers.keys()) scope.integers.set(name, 'some');
  for (const name of scope.functions.keys())
    scope.functions.set(name, { kind: 'unknown', paths: 'some' });
  for (const name of scope.vars.keys()) scope.partlySet.add(name);
  scope.unlisted = 'exported';
  for (const name of variableNames(scope)) scope.exported.set(name, 'some');
  for (const name of scope.exportedFunctions.keys())
    scope.exportedFunctions.set(name, 'some');
  for (const frame of scope.locals) {
    for (const name of frame.hidden.keys()) frame.hidden.set(name, null);
    frame.unnamed = new Map(
      [...variableNames(scope), ...(frame.unnamed?.keys() ?? [])].map(
        (name) => [name, null],
      ),
    );
  }
  if (!('since' in scope.shadowed)) scope.shadowed = { since: now };
  return scope;
}

// The paths out of a script the walk did not read that ran in this shell, each with the
// scope `unread` gives: it may run on, exit, or jump where `reach` lets a command of it
// jump (`eval "$x"` may break the loop around it). A function it calls returns to it, so
// a call of one the walk does not read runs on or exits.
function unreadEnds(walker: Walker, scope: Scope, reach: Reach): Ends {
  const at = unread(walker, scope);
  const ends: Ends = new Map([
    ['next', at],
    ['exit', clone(at)],
  ]);
  if (reach.function) ends.set('return', clone(at));
  for (let level = 1; level <= reach.loops; level += 1) {
    ends.set(`break ${level}`, clone(at));
    ends.set(`continue ${level}`, clone(at));
  }
  return ends;
}

// Where a path leaves a statement: to the next one, out of the shell (`exit`), out of the
// function (`return`), or out of the loop that many loops up (`break N`, `continue N`).
type Edge =
  'next' | 'exit' | 'return' | `break ${number}` | `continue ${number}`;

// The paths out of a statement, by the edge each leaves on, with the join of their scopes.
// An edge no path takes is absent: its paths are unreachable (bottom, which joins to the
// other side).
type Ends = Map<Edge, Scope>;

const next = (scope: Scope): Ends => new Map([['next', scope]]);

// Adds a path to `ends` on `edge`: where one already reaches it, their scopes join.
function add(ends: Ends, edge: Edge, scope: Scope): Ends {
  ends.set(edge, join(ends.get(edge), scope));
  return ends;
}

// Adds the paths of `more` to `ends`.
function merge(ends: Ends, more: Ends): Ends {
  for (const [edge, scope] of more) add(ends, edge, scope);
  return ends;
}

// Takes the paths that fall through to the next statement out of `ends`, leaving its jumps.
function takeNext(ends: Ends): Scope | undefined {
  const fallen = ends.get('next');
  ends.delete('next');
  return fallen;
}

// The scope of every path out of a statement, whatever edge it leaves on; undefined when
// none leaves it.
const joined = (ends: Ends): Scope | undefined =>
  [...ends.values()].reduce<Scope | undefined>(join, undefined);

// The paths that fall through to the next statement after `scope` and the jumps of `ends`.
const falling = (ends: Ends, scope: Scope | undefined): Ends =>
  scope === undefined ? ends : merge(ends, next(scope));

// Where the jumps of a command go: how many loops of this shell stand around it, and
// whether a function's body holds it. bash ignores a `break` or `continue` outside a loop,
// and a `return` outside a function, with an error (bash 5.3). A function's body, a
// subshell and each side of a pipe start in no loop; a nested shell starts in neither.
interface Reach {
  readonly loops: number;
  readonly function: boolean;
}

const OUTSIDE: Reach = { loops: 0, function: false };

// The EXIT traps a shell may run as it exits, from the scope it may end with.
function* atExit(
  walker: Walker,
  scope: Scope | undefined,
): Generator<Reached, void, undefined> {
  if (scope === undefined) return;
  for (const { action, by, filtered } of scope.exit)
    yield* reread(walker, action, clone(scope), filtered, by);
}

// The line, from 1, of a byte offset in a script's text.
const lineNumber = (source: Buffer, offset: number): number =>
  source.subarray(0, offset).toString().split('\n').length;

// The moment a definition runs in `walker`: the last line of the statement being read in
// its text and in each text around it that eval, an alias or env -S read.
function readyNow(walker: Walker): Ready {
  const ready = new Map<Script, number>();
  for (let at: Walker | null = walker; at !== null; at = at.outer)
    if (at.top !== null)
      ready.set(
        at.script,
        at.oneRead ? Infinity : lineNumber(at.source, at.top.end),
      );
  return ready;
}

// Whether a definition counts at the statement `walker` reads: its text was read after the
// definition ran, or its statement starts on a later line.
function isReady(walker: Walker, ready: Ready): boolean {
  const line = ready.get(walker.script);
  return (
    line === undefined ||
    (walker.top !== null && lineNumber(walker.source, walker.top.start) > line)
  );
}

const UNKNOWN: EnvironmentValue = { kind: 'unknown' };
const MAYBE_UNSET: EnvironmentValue = { kind: 'maybe-unset' };

// What the environment holds where two paths meet: set where both set it alike, unknown
// where both set it, else maybe unset (undefined: set on no path).
function joinValues(
  a: EnvironmentValue | undefined,
  b: EnvironmentValue | undefined,
): EnvironmentValue | undefined {
  if (a === undefined && b === undefined) return undefined;
  if (a?.kind === 'set' && b?.kind === 'set' && a.value === b.value) return a;
  return a === undefined ||
    b === undefined ||
    a.kind === 'maybe-unset' ||
    b.kind === 'maybe-unset'
    ? MAYBE_UNSET
    : UNKNOWN;
}

// One variable context of a name: what the shell holds of it there, null where the paths
// hold two different things, and whether the context may not hold it at all (a call's
// `local "$n"` of a name the walk does not know may have hidden it or not).
interface Context {
  readonly held: Hidden | null;
  readonly maybe: boolean;
}

// The variable contexts of `name`, the innermost first: the one the scope sees, then what
// each call being walked hid of its caller's, from the innermost call out.
const contexts = (scope: Scope, name: string): Context[] => [
  { held: hide(scope, name), maybe: false },
  ...scope.locals
    .toReversed()
    .flatMap((frame): Context[] =>
      frame.hidden.has(name)
        ? [{ held: frame.hidden.get(name)!, maybe: false }]
        : frame.unnamed === null
          ? []
          : [{ held: frame.unnamed.get(name) ?? ABSENT, maybe: true }],
    ),
];

// What the environment holds of a name from its contexts. bash builds the environment from
// every variable context, the innermost first, and passes over one that is not exported
// or not set (bash 5.3): `export G=1; f(){ local G=2; unset G; git c; }` runs git with
// G=1. A variable the scope holds no fact of may be set where `unlisted` says so.
function contextValue(
  [context, ...outer]: readonly Context[],
  unlisted: Scope['unlisted'],
): EnvironmentValue | undefined {
  if (context === undefined) return undefined;
  const below = () => contextValue(outer, unlisted);
  const { held, maybe } = context;
  const own = (): EnvironmentValue | undefined => {
    if (held === null) return MAYBE_UNSET;
    if (held.exported === undefined) return below();
    if (held.value === undefined)
      return unlisted === 'unset' ? below() : joinValues(UNKNOWN, below());
    const set: EnvironmentValue =
      held.value === null ? UNKNOWN : { kind: 'set', value: held.value };
    return held.exported === 'all' && !held.partly
      ? set
      : joinValues(set, below());
  };
  return maybe ? joinValues(below(), own()) : own();
}

// The environment a command starts with (ADR 0010): each exported variable, maybe unset
// where a path does not export it or does not set it, each export a call's `local` hides,
// the exported functions, whose text the walk does not give, and `unknown` for every other
// name where a name the walk does not know may have been exported.
function exportedEnvironment(scope: Scope): Environment {
  const variables = new Map<string, EnvironmentValue>();
  const names = new Set([
    ...scope.exported.keys(),
    ...scope.locals.flatMap((frame) => [
      ...frame.hidden.keys(),
      ...(frame.unnamed?.keys() ?? []),
    ]),
  ]);
  for (const name of names) {
    const value = contextValue(contexts(scope, name), scope.unlisted);
    if (value !== undefined) variables.set(name, value);
  }
  for (const [name, paths] of scope.exportedFunctions)
    variables.set(
      exportedFunction(name),
      paths === 'all' ? UNKNOWN : MAYBE_UNSET,
    );
  // zsh passes its environment's IFS on, whatever the line does to its own, until the
  // line exports IFS; it then passes the one the line exports, or none (zsh 5.9.1).
  if (scope.passedIFS !== undefined)
    variables.set(
      'IFS',
      scope.exported.has('IFS') ? MAYBE_UNSET : scope.passedIFS,
    );
  return {
    variables,
    rest: scope.unlisted === 'exported' ? 'unknown' : 'unset',
  };
}

// A nested shell runs a script that may start a shell again; past this depth the walk
// yields an UnwalkedScript, as it does past as many scripts that eval, an alias or env -S
// make, one in another.
const NESTED_DEPTH = 4;
// fish is read as bash: a fish script that mvdan/sh cannot parse throws ShellSyntaxError.
const SHELL_LANGUAGES = new Map<string, ShellVariant>([
  ['bash', 'bash'],
  ['sh', 'posix'],
  ['dash', 'posix'],
  ['ash', 'posix'],
  ['zsh', 'zsh'],
  ['ksh', 'mksh'],
  ['mksh', 'mksh'],
  ['fish', 'bash'],
]);

interface Walker {
  readonly parser: ShellParser;
  readonly source: Buffer;
  readonly variant: ShellVariant;
  readonly depth: number;
  // How many scripts that eval, an alias or env -S make stand around this one, and the
  // walker of the one around it (null for a line or a nested shell's script).
  readonly rereads: number;
  readonly outer: Walker | null;
  // zsh reads a -c string in one go, as one line.
  readonly oneRead: boolean;
  // The statement of the script's own list being walked.
  top: Stmt | null;
  // The host of ssh or the container of docker, for a script that runs there.
  readonly remote: RemotePlace | null;
  readonly repeated: boolean;
  readonly home: string | null;
  readonly script: Script;
  // The statements a `time` keyword holds, whose words begin with time's options.
  readonly timed: Set<Stmt>;
  // The script that the left side of a pipe writes, by the statement on its right side
  // (null when it is not literal text): a shell there with no script of its own runs it.
  readonly piped: Map<Stmt, string | null>;
  path: PathFrame[];
  substitution: Substitution | null;
  reach: Reach;
  // How many function calls stand around the commands (see CALL_DEPTH).
  readonly calls: number;
  // A pass of a loop that only finds the scope at its head (see `fixpoint`).
  silent: boolean;
  // The aliases bash expanded in a function's body as it read the declaration; null for
  // any other text, which expands the aliases of its scope.
  readonly expands: ReadonlyMap<string, Alias> | null;
  // The loop whose pass is being walked, null outside any loop of this shell (see
  // LoopMemo).
  memo: LoopMemo | null;
}

// What the walk keeps of a loop of this shell while the loops around it run their passes:
// the head its last fixpoint reached, and the loops one pass of its body reaches, in the
// order it reaches them (a loop in a function the body calls twice counts twice). The
// next time a pass reaches it, its fixpoint starts from that head (see `fixpoint`).
interface LoopMemo {
  head: Scope | undefined;
  readonly inner: LoopMemo[];
  visits: number;
}

interface ScriptStart {
  readonly parser: ShellParser;
  readonly depth: number;
  readonly filtered: boolean;
  readonly remote: RemotePlace | null;
  readonly repeated: boolean;
  readonly rereads: number;
  readonly outer: Walker | null;
  readonly oneRead: boolean;
  readonly calls: number;
  readonly silent: boolean;
  readonly memo: LoopMemo | null;
}

export function* walkLine(
  parser: ShellParser,
  file: File,
  text: string,
  variant: ShellVariant,
  start: Start,
): Generator<Reached, void, undefined> {
  yield* walkScript(
    file,
    text,
    variant,
    startScope(start.cwd, start.home, start.environment, variant),
    {
      parser,
      depth: 0,
      filtered: false,
      remote: null,
      repeated: false,
      rereads: 0,
      outer: null,
      oneRead: false,
      calls: 0,
      silent: false,
      memo: null,
    },
  );
}

function localPlace(
  cwd: string | null,
  environment: Environment,
  scope: Scope,
): Place {
  return { kind: 'local', cwd, environment, variables: new Map(scope.vars) };
}

function* walkScript(
  file: File,
  text: string,
  variant: ShellVariant,
  scope: Scope,
  {
    parser,
    depth,
    filtered,
    remote,
    repeated,
    rereads,
    outer,
    oneRead,
    calls,
    silent,
    memo,
  }: ScriptStart,
): Generator<Reached, Ends, undefined> {
  const source = Buffer.from(text);
  const known: Known = {
    cwd: scope.cwd,
    home: scope.home,
    vars: new Map(scope.vars),
  };
  const script: Script = {
    kind: 'script',
    stmts: file.stmts,
    text,
    variant,
    depth,
    place: remote ?? localPlace(scope.cwd, exportedEnvironment(scope), scope),
    word: (node) => toWord(source, node, known),
  };
  yield script;
  const walker: Walker = {
    parser,
    source,
    variant,
    depth,
    rereads,
    outer,
    oneRead,
    top: null,
    remote,
    repeated,
    home: scope.home,
    script,
    timed: new Set(),
    piped: new Map(),
    path: [],
    substitution: null,
    reach: outer?.reach ?? OUTSIDE,
    calls,
    silent,
    expands: null,
    memo,
  };
  const ends = yield* statements(walker, file.stmts, scope, filtered);
  // A shell's own script ends where it exits, on any path; eval's text, an alias or env -S
  // end in it.
  if (outer !== null) return ends;
  walker.top = null;
  yield* atExit(walker, joined(ends));
  return new Map();
}

function* framed<T>(
  walker: Walker,
  frame: PathFrame,
  steps: () => Generator<Reached, T, undefined>,
): Generator<Reached, T, undefined> {
  walker.path.push(frame);
  const result = yield* steps();
  walker.path.pop();
  return result;
}

// Walks `steps` with the jumps of its commands going where `reach` says.
function* within<T>(
  walker: Walker,
  reach: Reach,
  steps: () => Generator<Reached, T, undefined>,
): Generator<Reached, T, undefined> {
  const around = walker.reach;
  walker.reach = reach;
  const result = yield* steps();
  walker.reach = around;
  return result;
}

// The statements of a list, one after another, each from the scope the one before it
// falls through with. A path that jumps leaves the list; once none falls through, the rest
// of the list is not reached and not walked.
function* statements(
  walker: Walker,
  list: readonly Stmt[],
  scope: Scope,
  filtered: boolean,
): Generator<Reached, Ends, undefined> {
  const ends: Ends = new Map();
  let at = scope;
  for (const [index, stmt] of list.entries()) {
    if (list === walker.script.stmts) walker.top = stmt;
    const out = yield* framed(walker, { kind: 'list', list, index }, () =>
      statement(walker, stmt, at, filtered),
    );
    const fallen = takeNext(out);
    merge(ends, out);
    if (fallen === undefined) return ends;
    at = fallen;
  }
  return merge(ends, next(at));
}

function* statement(
  walker: Walker,
  stmt: Stmt | null,
  scope: Scope,
  filtered: boolean,
): Generator<Reached, Ends, undefined> {
  if (stmt === null) return next(scope);
  const stdoutRedirected =
    filtered || stmt.redirs.some((r) => stdoutToFile(walker.source, r));
  // Substitutions in a redirect target and in an unquoted heredoc run too.
  for (const redirect of stmt.redirs)
    yield* substitutions(walker, stmt, redirect, scope);
  if (!stmt.cmd) return next(scope);
  if (!stmt.background)
    return yield* command(walker, stmt, scope, stdoutRedirected);
  // `cmd &` runs in a subshell: no path of this shell leaves through it.
  yield* subshell(walker, scope, (own) =>
    command(walker, stmt, own, stdoutRedirected),
  );
  return next(scope);
}

// The arithmetic operators that assign to their left side: `=`, `+=` and the others.
const ARITHMETIC_ASSIGNS: ReadonlySet<number> = new Set(
  Object.entries(BinAritOperator)
    .filter(([name]) => name.endsWith('Assgn'))
    .map(([, op]) => op),
);

// A variable that expanding a word or evaluating arithmetic writes, which the walk forgets
// before the statement reads its words: `${x:=v}` or `${x=v}` that may assign (x is not
// known to hold a value they keep), and `=`, `+=`, `++` or `--` in arithmetic. An indirect
// `${!x:=v}`, or arithmetic whose left side names no variable, forgets every variable.
function expansionWrite(walker: Walker, node: Node, scope: Scope): void {
  if (node.type === 'ParamExp') {
    const op = node.exp?.op;
    if (
      op !== ParExpOperator.AssignUnset &&
      op !== ParExpOperator.AssignUnsetOrNull
    )
      return;
    if (node.excl || node.param === null) {
      forgetAll(scope);
      return;
    }
    const value = scope.vars.get(node.param.value) ?? null;
    const kept =
      node.index === null &&
      value !== null &&
      (value !== '' || op === ParExpOperator.AssignUnset);
    if (!kept) forget(scope, node.param.value);
    return;
  }
  const assigned =
    node.type === 'BinaryArithm' && ARITHMETIC_ASSIGNS.has(node.op)
      ? node.x
      : node.type === 'UnaryArithm' &&
          (node.op === UnAritOperator.Inc || node.op === UnAritOperator.Dec)
        ? node.x
        : undefined;
  if (assigned === undefined) return;
  const name =
    assigned === null
      ? undefined
      : /^[A-Za-z_]\w*(?=\[|$)/.exec(nodeText(walker.source, assigned))?.[0];
  if (name === undefined) forgetAll(scope);
  else forgetNumber(scope, name);
}

// A word of arithmetic that is one plain name or number, which no write hides in.
const isPlainArithm = (expr: SyntaxWord): boolean =>
  expr.parts.length === 1 && expr.parts[0]!.type === 'Lit';

// The values that `(( ))` or `let` gives, in order, once `substitutions` forgot each
// variable it writes: `NAME = EXPR`, alone or in a `,` list, of an expression the walk
// knows the value of.
function arithmeticAssignments(
  walker: Walker,
  exprs: readonly (ArithmExpr | null)[],
  scope: Scope,
): void {
  for (const expr of exprs) {
    if (expr?.type !== 'BinaryArithm') continue;
    if (expr.op === BinAritOperator.Comma) {
      arithmeticAssignments(walker, [expr.x, expr.y], scope);
      continue;
    }
    const [part, ...others] = expr.x?.type === 'Word' ? expr.x.parts : [];
    if (
      expr.op !== BinAritOperator.Assgn ||
      part?.type !== 'Lit' ||
      others.length > 0 ||
      !/^[A-Za-z_]\w*$/.test(part.value)
    )
      continue;
    const value = arithmValue(walker.source, expr.y, scope);
    if (value !== null) setVariable(scope, part.value, value.toString());
  }
}

// The `[[ ]]` operators that compare their sides as arithmetic: -eq, -ne, -lt and the others.
const ARITHMETIC_TESTS: ReadonlySet<number> = new Set([
  BinTestOperator.TsEql,
  BinTestOperator.TsNeq,
  BinTestOperator.TsLss,
  BinTestOperator.TsLeq,
  BinTestOperator.TsGtr,
  BinTestOperator.TsGeq,
]);

// The arithmetic that `node` evaluates: of `$(( ))`, `(( ))`, let and a C-style for, an
// index (`${a[i]}`, `a[i]=v`, `([i]=v)`) or offset (`${s:i:n}`), and the sides of
// `[[ a -eq b ]]`. `@` and `*` name every element.
function arithmeticOf(node: Node): readonly (ArithmExpr | null)[] {
  switch (node.type) {
    case 'ArithmExp':
    case 'ArithmCmd':
      return [node.x];
    case 'LetClause':
      return node.exprs;
    case 'CStyleLoop':
      return [node.init, node.cond, node.post];
    case 'Assign':
    case 'ArrayElem':
      return [node.index];
    case 'ParamExp': {
      const index =
        node.index?.type === 'Word' &&
        node.index.parts.length === 1 &&
        node.index.parts[0]!.type === 'Lit' &&
        /^[@*]$/.test(node.index.parts[0]!.value)
          ? null
          : node.index;
      return [index, node.slice?.offset ?? null, node.slice?.length ?? null];
    }
    case 'BinaryTest':
      return ARITHMETIC_TESTS.has(node.op)
        ? [node.x, node.y].map((side) => (side?.type === 'Word' ? side : null))
        : [];
    default:
      return [];
  }
}

// Whether `[[ -v a[i] ]]` may write a variable: bash evaluates the index as arithmetic.
function testedElementHidesWrites(
  walker: Walker,
  node: Node,
  scope: Scope,
): boolean {
  if (
    node.type !== 'UnaryTest' ||
    node.op !== UnTestOperator.TsVarSet ||
    node.x?.type !== 'Word'
  )
    return false;
  const value = wordValue(walker.source, node.x, scope);
  const element = elementName(value);
  return (
    value === null || (element !== null && !holdsNoWrite(scope, element.index))
  );
}

// Whether evaluating `exprs` may write a variable its text does not name, as a value it
// reads holds an assignment (see `holdsNoWrite`). The left side of `=` is not read.
function hidesWrites(
  walker: Walker,
  exprs: readonly (ArithmExpr | null)[],
  scope: Scope,
): boolean {
  return exprs.some((expr) => {
    if (expr === null) return false;
    switch (expr.type) {
      case 'Word': {
        const value = wordValue(walker.source, expr, scope);
        return value === null || !holdsNoWrite(scope, value);
      }
      case 'ParenArithm':
      case 'UnaryArithm':
        return hidesWrites(walker, [expr.x], scope);
      case 'BinaryArithm':
        return hidesWrites(
          walker,
          expr.op === BinAritOperator.Assgn ? [expr.y] : [expr.x, expr.y],
          scope,
        );
      default:
        return true;
    }
  });
}

// The $( ), backticks and <( ) inside `node` (a word, an assignment, a test or
// arithmetic expression of `stmt`) run in a subshell whose stdout the outer command reads.
// A variable an expansion in it writes is forgotten (see `expansionWrite`).
function* substitutions(
  walker: Walker,
  stmt: Stmt,
  node: unknown,
  scope: Scope,
): Generator<Reached, void, undefined> {
  const found: (CmdSubst | ProcSubst)[] = [];
  walk(node, (child: Node) => {
    if (child.type !== 'CmdSubst' && child.type !== 'ProcSubst') {
      if (
        hidesWrites(walker, arithmeticOf(child), scope) ||
        testedElementHidesWrites(walker, child, scope)
      )
        forgetAll(scope);
      expansionWrite(walker, child, scope);
      return;
    }
    found.push(child);
    return false;
  });
  for (const child of found) {
    // The substitution's script starts a path of its own.
    const { path, substitution } = walker;
    walker.substitution = { stmt, path: [...path], outer: substitution };
    walker.path = [];
    yield* subshell(walker, scope, (own) =>
      statements(walker, child.stmts, own, true),
    );
    walker.path = path;
    walker.substitution = substitution;
  }
}

// A subshell of the shell in `scope`, which `steps` walks from a copy of it with no EXIT
// trap of its parent's: a path out of it, on any edge, ends where the subshell exits and
// runs its EXIT traps, and no loop of this shell stands around it (`( break )` breaks no
// loop).
function* subshell(
  walker: Walker,
  scope: Scope,
  steps: (own: Scope) => Generator<Reached, Ends, undefined>,
): Generator<Reached, void, undefined> {
  const own = clone(scope);
  own.exit.clear();
  const ends = yield* within(walker, { ...walker.reach, loops: 0 }, () =>
    steps(own),
  );
  yield* atExit(walker, joined(ends));
}

function* command(
  walker: Walker,
  stmt: Stmt,
  scope: Scope,
  filtered: boolean,
): Generator<Reached, Ends, undefined> {
  const cmd = stmt.cmd;
  if (cmd === null) return next(scope);
  feedGroup(walker, stmt, compoundLists(cmd), scope);
  switch (cmd.type) {
    case 'CallExpr': {
      yield* substitutions(walker, stmt, cmd.assigns, scope);
      yield* substitutions(walker, stmt, cmd.args, scope);
      if (cmd.args.length === 0) {
        for (const assign of cmd.assigns) assignVariable(walker, assign, scope);
        return next(scope);
      }
      return yield* call(walker, stmt, cmd.args, cmd.assigns, scope, filtered);
    }
    case 'BinaryCmd': {
      const pipe =
        cmd.op === BinCmdOperator.Pipe || cmd.op === BinCmdOperator.PipeAll;
      passStdin(walker, stmt, pipe ? [cmd.x] : [cmd.x, cmd.y]);
      if (pipe) {
        // Each side of a pipe runs in a subshell; the left side's stdout feeds the right.
        if (cmd.y) walker.piped.set(cmd.y, literalOutput(walker, cmd.x, scope));
        yield* framed(walker, { kind: 'binary', cmd, side: 'x' }, () =>
          subshell(walker, scope, (own) => statement(walker, cmd.x, own, true)),
        );
        // zsh runs the last command of a pipe in this shell: `echo git | read x` sets x;
        // so do bash and sh under `shopt -s lastpipe`, and where it may hold, the paths
        // that run it in a subshell leave this shell as it was.
        const lastpipe =
          walker.variant === 'zsh' ||
          (walker.variant !== 'mksh' && scope.lastpipe !== false);
        if (lastpipe) {
          const before = clone(scope);
          const ends = yield* framed(
            walker,
            { kind: 'binary', cmd, side: 'y' },
            () => statement(walker, cmd.y, scope, filtered),
          );
          return walker.variant === 'zsh' || scope.lastpipe === true
            ? ends
            : merge(ends, next(before));
        }
        yield* framed(walker, { kind: 'binary', cmd, side: 'y' }, () =>
          subshell(walker, scope, (own) =>
            statement(walker, cmd.y, own, filtered),
          ),
        );
        return next(scope);
      }
      const { passed, failed, jumped } = yield* andOr(
        walker,
        cmd,
        scope,
        filtered,
      );
      return falling(jumped, join(passed, failed));
    }
    case 'Subshell':
      yield* subshell(walker, scope, (own) =>
        statements(walker, cmd.stmts, own, filtered),
      );
      return next(scope);
    case 'Block':
      return yield* statements(walker, cmd.stmts, scope, filtered);
    case 'IfClause':
      return yield* ifClause(walker, cmd, scope, filtered);
    case 'WhileClause':
      // The condition runs, and the body after it on the paths where it passes (fails, for
      // `until`); the others leave the loop. A `continue` in either tries it again.
      return yield* loop(walker, scope, function* (head) {
        const status = yield* within(walker, inLoop(walker), () =>
          condition(walker, cmd.cond, head, filtered),
        );
        const checked = rounded(status.jumped);
        const [runs, stops] = cmd.until
          ? [status.failed, status.passed]
          : [status.passed, status.failed];
        if (runs === undefined) return { ...checked, stops };
        const body = yield* round(walker, runs, (at) =>
          statements(walker, cmd.do, at, filtered),
        );
        return {
          again: join(checked.again, body.again),
          out: merge(checked.out, body.out),
          stops,
        };
      });
    case 'ForClause': {
      if (cmd.loop?.type === 'CStyleLoop') {
        // `for ((init; cond; post))`: init runs once, then cond, the body and post in turn.
        const { init, cond, post } = cmd.loop;
        yield* arithmetic(walker, stmt, init, scope);
        return yield* loop(walker, scope, function* (head) {
          yield* arithmetic(walker, stmt, cond, head);
          const stops = clone(head);
          const pass = yield* round(walker, head, (at) =>
            statements(walker, cmd.do, at, filtered),
          );
          if (pass.again !== undefined)
            yield* arithmetic(walker, stmt, post, pass.again);
          return { ...pass, stops };
        });
      }
      yield* substitutions(walker, stmt, cmd.loop, scope);
      const over = loopValues(walker, cmd, scope);
      if (over === null || over.values === null) {
        const names = over?.names ?? [];
        return yield* mayRepeat(walker, scope, (at) => {
          for (const name of names) forget(at, name);
          return statements(walker, cmd.do, at, filtered);
        });
      }
      // A list the walk knows runs the body once for each of its fields, in order.
      const ends: Ends = new Map();
      let at: Scope | undefined = scope;
      for (const value of over.values) {
        if (at === undefined) return ends;
        for (const name of over.names) setVariable(at, name, value);
        const pass: Round = yield* round(walker, at, (from) =>
          statements(walker, cmd.do, from, filtered),
        );
        merge(ends, pass.out);
        at = pass.again;
      }
      return falling(ends, at);
    }
    case 'RepeatClause':
      yield* substitutions(walker, stmt, cmd.count, scope);
      return yield* mayRepeat(walker, scope, (at) =>
        statements(walker, cmd.do, at, filtered),
      );
    case 'CaseClause':
      return yield* caseClause(walker, stmt, cmd, scope, filtered);
    case 'TryClause': {
      // zsh runs the `always` list on every path out of the `try` list, and each path then
      // leaves the way it left the `try` list.
      const tried = cmd.try
        ? yield* statements(walker, cmd.try.stmts, scope, filtered)
        : next(scope);
      const all = joined(tried);
      if (!cmd.always || all === undefined) return tried;
      const always = yield* statements(walker, cmd.always.stmts, all, filtered);
      const after = takeNext(always);
      if (after !== undefined)
        for (const edge of tried.keys()) add(always, edge, clone(after));
      return always;
    }
    case 'TimeClause':
      if (cmd.stmt) walker.timed.add(cmd.stmt);
      return yield* statement(walker, cmd.stmt, scope, filtered);
    case 'CoprocClause':
      // A coprocess runs in a subshell, beside this shell.
      yield* subshell(walker, scope, (own) =>
        statement(walker, cmd.stmt, own, filtered),
      );
      return next(scope);
    case 'FuncDecl': {
      // mvdan/sh reads `f() { :; } && echo yes` as one declaration whose body is the
      // whole list. bash declares f with `{ :; }` and runs the list with the declaration
      // in its first place, where it passes.
      if (cmd.body?.cmd?.type === 'BinaryCmd')
        return yield* command(
          walker,
          { ...stmt, cmd: declaredFirst(cmd.body.cmd, cmd) },
          scope,
          filtered,
        );
      // The body runs at each call (see `functionCall`), and not here.
      if (cmd.body === null) return next(scope);
      const declaration: Declaration = {
        body: cmd.body,
        script: walker.script,
        source: walker.source,
        oneRead: walker.oneRead,
        top: walker.top,
        path: [...walker.path],
        aliases: new Map(
          [...(walker.expands ?? scope.aliases)].filter(
            ([name]) => !isRemoved(walker, scope, name),
          ),
        ),
      };
      // Under `set -a` bash exports each function it declares, to bash and sh.
      const exports = walker.variant === 'bash' || walker.variant === 'posix';
      for (const name of [cmd.name, ...cmd.names]) {
        if (!name) continue;
        scope.functions.set(name.value, { kind: 'declared', declaration });
        if (exports)
          exportWritten(scope.exportedFunctions, name.value, scope.allexport);
      }
      return next(scope);
    }
    case 'DeclClause': {
      yield* substitutions(walker, stmt, cmd.args, scope);
      // mvdan/sh reads `export`, `declare`, `local`, `typeset` and `readonly` as a clause,
      // but bash runs a function of the name in their place.
      const called =
        cmd.variant === null
          ? undefined
          : lookupFunction(walker, cmd.variant.value, scope);
      if (called === undefined || cmd.variant === null)
        return next(declare(walker, cmd, scope));
      return yield* clauseCall(
        walker,
        stmt,
        [litWord(cmd.variant), ...cmd.args.map(assignWord)],
        cmd.assigns,
        called,
        scope,
        filtered,
        (other) => next(declare(walker, cmd, other)),
      );
    }
    case 'ArithmCmd': {
      // A write a value hides may come after an assignment the text shows, and change it.
      const hidden = hidesWrites(walker, [cmd.x], scope);
      yield* substitutions(walker, stmt, cmd, scope);
      if (!hidden) arithmeticAssignments(walker, [cmd.x], scope);
      return next(scope);
    }
    case 'LetClause': {
      const called = lookupFunction(walker, 'let', scope);
      if (called !== undefined) {
        yield* substitutions(walker, stmt, cmd, scope);
        return yield* clauseCall(
          walker,
          stmt,
          [letWord(cmd), ...cmd.exprs.map(arithmWord)],
          [],
          called,
          scope,
          filtered,
          next,
        );
      }
      const hidden = hidesWrites(walker, cmd.exprs, scope);
      yield* substitutions(walker, stmt, cmd, scope);
      // let evaluates the text of a word it did not parse (`let "x = 1"`) as arithmetic,
      // which can write any variable.
      if (
        cmd.exprs.some((expr) => expr.type === 'Word' && !isPlainArithm(expr))
      )
        forgetAll(scope);
      else if (!hidden) arithmeticAssignments(walker, cmd.exprs, scope);
      return next(scope);
    }
    case 'TestClause':
    case 'TestDecl':
      yield* substitutions(walker, stmt, cmd, scope);
      return next(scope);
  }
}

// The paths out of a statement by its status: those where it passes, those where it fails,
// and those that jump out of it.
interface Tested {
  readonly passed: Scope | undefined;
  readonly failed: Scope | undefined;
  readonly jumped: Ends;
}

// `a && b` and `a || b`: b runs on the paths where a passes (`&&`) or fails (`||`), and
// the list passes or fails by the status of the part that ran last. The walk cannot tell a
// command's status, so both come out of each command, and a list in a list (mvdan/sh
// nests `a && b && c` on the left) keeps them apart: c runs only after b.
function* andOr(
  walker: Walker,
  cmd: BinaryCmd,
  scope: Scope,
  filtered: boolean,
): Generator<Reached, Tested, undefined> {
  const left = yield* framed(walker, { kind: 'binary', cmd, side: 'x' }, () =>
    tested(walker, cmd.x, scope, filtered),
  );
  const and = cmd.op === BinCmdOperator.AndStmt;
  const through = and ? left.passed : left.failed;
  if (through === undefined)
    return and
      ? { ...left, passed: undefined }
      : { ...left, failed: undefined };
  const right = yield* framed(walker, { kind: 'binary', cmd, side: 'y' }, () =>
    tested(walker, cmd.y, through, filtered),
  );
  const jumped = merge(left.jumped, right.jumped);
  return and
    ? { passed: right.passed, failed: join(left.failed, right.failed), jumped }
    : { passed: join(left.passed, right.passed), failed: right.failed, jumped };
}

// The list of a declaration whose body mvdan/sh read as a list, with the declaration of
// the list's first statement in that statement's place.
function declaredFirst(list: BinaryCmd, declaration: FuncDecl): BinaryCmd {
  const first = list.x;
  if (first === null) return list;
  return {
    ...list,
    x:
      first.cmd?.type === 'BinaryCmd'
        ? { ...first, cmd: declaredFirst(first.cmd, declaration) }
        : {
            ...first,
            cmd: { ...declaration, body: first },
            redirs: [],
            negated: false,
            background: false,
            coprocess: false,
            disown: false,
          },
  };
}

// A part of an `&&` or `||` list by its status: a list in it keeps them apart (swapped by
// `!`); for any other statement both are the paths that fall through it.
function* tested(
  walker: Walker,
  stmt: Stmt | null,
  scope: Scope,
  filtered: boolean,
): Generator<Reached, Tested, undefined> {
  if (
    stmt?.cmd?.type === 'BinaryCmd' &&
    (stmt.cmd.op === BinCmdOperator.AndStmt ||
      stmt.cmd.op === BinCmdOperator.OrStmt) &&
    stmt.redirs.length === 0 &&
    !stmt.background
  ) {
    passStdin(walker, stmt, [stmt.cmd.x, stmt.cmd.y]);
    const list = yield* andOr(walker, stmt.cmd, scope, filtered);
    return stmt.negated
      ? { passed: list.failed, failed: list.passed, jumped: list.jumped }
      : list;
  }
  const cwd = scope.cwd;
  const jumped = yield* statement(walker, stmt, scope, filtered);
  const fallen = takeNext(jumped);
  if (fallen === undefined)
    return { passed: undefined, failed: undefined, jumped };
  // A declaration of a function passes.
  if (stmt?.cmd?.type === 'FuncDecl')
    return stmt.negated
      ? { passed: undefined, failed: fallen, jumped }
      : { passed: fallen, failed: undefined, jumped };
  // A command that fails may have failed before it changed the folder: a `cd` that
  // fails stays where it was.
  const failed = clone(fallen);
  if (failed.cwd !== cwd) failed.cwd = null;
  return stmt?.negated
    ? { passed: failed, failed: fallen, jumped }
    : { passed: fallen, failed, jumped };
}

// A list whose status is the one of its last statement, as an if or a loop tests it.
function* condition(
  walker: Walker,
  list: readonly Stmt[],
  scope: Scope,
  filtered: boolean,
): Generator<Reached, Tested, undefined> {
  const jumped: Ends = new Map();
  let at = scope;
  for (const [index, stmt] of list.entries()) {
    const frame: PathFrame = { kind: 'list', list, index };
    if (index === list.length - 1) {
      const status = yield* framed(walker, frame, () =>
        tested(walker, stmt, at, filtered),
      );
      return { ...status, jumped: merge(jumped, status.jumped) };
    }
    const out = yield* framed(walker, frame, () =>
      statement(walker, stmt, at, filtered),
    );
    const fallen = takeNext(out);
    merge(jumped, out);
    if (fallen === undefined)
      return { passed: undefined, failed: undefined, jumped };
    at = fallen;
  }
  return { passed: at, failed: clone(at), jumped };
}

// An if from its condition: the `then` body and the rest of the clause (its elif, its
// else, or no branch at all) are each walked from the scope the condition falls through
// with, and their paths meet after it.
function* ifClause(
  walker: Walker,
  cmd: IfClause,
  scope: Scope,
  filtered: boolean,
): Generator<Reached, Ends, undefined> {
  const checked = yield* condition(walker, cmd.cond, scope, filtered);
  const ends = checked.jumped;
  if (checked.passed !== undefined)
    merge(ends, yield* statements(walker, cmd.then, checked.passed, filtered));
  if (checked.failed === undefined) return ends;
  // An `else` is an IfClause with no condition; an `elif` one with its own.
  return merge(
    ends,
    cmd.else === null
      ? next(checked.failed)
      : cmd.else.cond.length === 0
        ? yield* statements(walker, cmd.else.then, checked.failed, filtered)
        : yield* ifClause(walker, cmd.else, checked.failed, filtered),
  );
}

// Whether a case pattern matches any word: `*` alone.
const matchesAll = (pattern: SyntaxWord): boolean =>
  pattern.parts.length === 1 &&
  pattern.parts[0]!.type === 'Lit' &&
  pattern.parts[0]!.value === '*';

// A case: the paths that no item before took try the patterns of each item in turn, and
// an item with a pattern of `*` alone takes every one of them. Its body runs from those
// paths and from the body before it that `;&` ends; `;;&` sends the paths out of its body
// on to the patterns after it. The paths no item takes go on after the case.
function* caseClause(
  walker: Walker,
  stmt: Stmt,
  cmd: CaseClause,
  scope: Scope,
  filtered: boolean,
): Generator<Reached, Ends, undefined> {
  yield* substitutions(walker, stmt, cmd.word, scope);
  const ends: Ends = new Map();
  let trying: Scope | undefined = scope;
  let fallen: Scope | undefined;
  for (const item of cmd.items) {
    let entry = fallen;
    fallen = undefined;
    if (trying !== undefined) {
      yield* substitutions(walker, stmt, item.patterns, trying);
      entry = join(entry, clone(trying));
      if (item.patterns.some(matchesAll)) trying = undefined;
    }
    if (entry === undefined) continue;
    const ran = yield* statements(walker, item.stmts, entry, filtered);
    const after = takeNext(ran);
    merge(ends, ran);
    if (after === undefined) continue;
    if (item.op === CaseOperator.Fallthrough) fallen = after;
    else if (
      item.op === CaseOperator.Resume ||
      item.op === CaseOperator.ResumeKorn
    )
      trying = join(trying, after);
    else add(ends, 'next', after);
  }
  return falling(ends, join(trying, fallen));
}

// The paths out of one pass of a loop's body (or condition): the scope they go round with,
// falling through or by `continue` (undefined when none does), and the paths that leave
// the loop, `break` as falling through after it.
interface Round {
  readonly again: Scope | undefined;
  readonly out: Ends;
}

// One pass of a loop's body (or condition) from `scope`, in one loop more.
function* round(
  walker: Walker,
  scope: Scope,
  steps: (at: Scope) => Generator<Reached, Ends, undefined>,
): Generator<Reached, Round, undefined> {
  return rounded(yield* within(walker, inLoop(walker), () => steps(scope)));
}

// Where the jumps of a loop's body (or condition) go: in one loop more.
const inLoop = (walker: Walker): Reach => ({
  ...walker.reach,
  loops: walker.reach.loops + 1,
});

// The paths out of one pass of a loop's body (or condition), `ends`, by where they go.
function rounded(ends: Ends): Round {
  const out: Ends = new Map();
  let again: Scope | undefined;
  for (const [edge, at] of ends)
    if (edge === 'next' || edge === 'continue 1') again = join(again, at);
    else add(out, outOfLoop(edge), at);
  return { again, out };
}

// The edge out of a loop of a path that leaves its body on `edge`: `break 1` falls through
// after the loop, and a `break` or `continue` of a loop further out counts one loop less.
function outOfLoop(edge: Edge): Edge {
  if (edge.startsWith('break ')) {
    const levels = Number(edge.slice('break '.length));
    return levels === 1 ? 'next' : `break ${levels - 1}`;
  }
  if (edge.startsWith('continue '))
    return `continue ${Number(edge.slice('continue '.length)) - 1}`;
  return edge;
}

// A loop whose body runs a number of times the walk does not know: from its head, the
// paths that end the list leave it, and the others run the body.
function* mayRepeat(
  walker: Walker,
  scope: Scope,
  steps: (at: Scope) => Generator<Reached, Ends, undefined>,
): Generator<Reached, Ends, undefined> {
  return yield* loop(walker, scope, function* (head) {
    const stops = clone(head);
    return { ...(yield* round(walker, head, steps)), stops };
  });
}

// One pass of a loop from its head: the paths it goes round with and the ones that leave
// the loop (see Round), and the paths its test ends, which fall through after it.
interface Lap extends Round {
  readonly stops: Scope | undefined;
}

// A loop that runs `lap` from its head again and again: once the head reaches its
// fixpoint, one more lap from it yields the commands, and its paths cover every pass.
function* loop(
  walker: Walker,
  scope: Scope,
  lap: (head: Scope) => Generator<Reached, Lap, undefined>,
): Generator<Reached, Ends, undefined> {
  const around = walker.memo;
  const memo = reached(around);
  walker.memo = memo;
  try {
    const head = fixpoint(walker, memo, scope, function* (at) {
      return (yield* lap(at)).again;
    });
    memo.head = clone(head);
    memo.visits = 0;
    const last = yield* lap(head);
    return falling(last.out, last.stops);
  } finally {
    walker.memo = around;
  }
}

// The memo of the loop a pass of the loop `around` reaches next, or of a loop outside any
// loop of this shell, which starts with none.
function reached(around: LoopMemo | null): LoopMemo {
  const fresh = (): LoopMemo => ({ head: undefined, inner: [], visits: 0 });
  if (around === null) return fresh();
  const memo = (around.inner[around.visits] ??= fresh());
  around.visits += 1;
  return memo;
}

// How many silent passes a loop gets to reach its fixpoint before its head becomes
// unknown. Each pass that does not reach it changes a fact of the flat lattice, which
// changes at most once, so a body that writes fewer facts needs fewer.
const LOOP_PASSES = 16;

// The scope at the head of a loop whose body may run any number of times, the fixpoint of
// ShellCheck's and Semgrep's dataflow: from `entry`, each pass joins the scope it goes
// round with (`again`, walked from a copy of the head) into the head, until a pass changes
// nothing. A pass is silent: what it yields is dropped and it starts no nested shell,
// though it reads eval, alias and source texts, which change this shell. Past
// LOOP_PASSES each head is unknown (`unread`), and the passes go on until the facts
// `unread` cannot make unknown (exports, EXIT traps, alias readiness) stop changing too.
// A loop that a pass of a loop around it reached before starts from the head it reached
// then, joined with `entry`: the heads of the loop around only grow from pass to pass, so
// that head lies under the fixpoint from `entry`, and a head that `entry` adds nothing to
// is that fixpoint already. Each loop then walks its body about once per pass of the loop
// around it, where starting from `entry` walked it once per pass of its own fixpoint, a
// cost that multiplied with each loop in a loop.
function fixpoint(
  walker: Walker,
  memo: LoopMemo,
  entry: Scope,
  again: (head: Scope) => Generator<Reached, Scope | undefined, undefined>,
): Scope {
  const silent = walker.silent;
  walker.silent = true;
  try {
    let head = memo.head === undefined ? entry : join(clone(memo.head), entry);
    if (memo.head !== undefined && same(head, memo.head)) return head;
    for (let pass = 1; ; pass += 1) {
      memo.visits = 0;
      const widened = join(head, drain(again(clone(head))));
      if (same(widened, head)) return head;
      head = pass < LOOP_PASSES ? widened : unread(walker, widened);
    }
  } finally {
    walker.silent = silent;
  }
}

// What `steps` returns once it runs to its end, with what it yields dropped.
function drain<T>(steps: Generator<Reached, T, undefined>): T {
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

// Arithmetic of a C-style for: a write that a value it reads hides forgets every
// variable, and its substitutions run (see `substitutions`).
function* arithmetic(
  walker: Walker,
  stmt: Stmt,
  expr: ArithmExpr | null,
  scope: Scope,
): Generator<Reached, void, undefined> {
  if (expr === null) return;
  if (hidesWrites(walker, [expr], scope)) forgetAll(scope);
  yield* substitutions(walker, stmt, expr, scope);
}

// The variables of `for NAME in WORD…` and the value each round of the loop gives them:
// the fields of the words when the walk knows them all, else null, as for `for NAME` (the
// positional parameters), `select` (the user's choice) and zsh, which splits no unquoted
// expansion and reads `for a b in …` two at a time. Null for a C-style loop.
function loopValues(
  walker: Walker,
  cmd: ForClause,
  scope: Scope,
): {
  readonly names: readonly string[];
  readonly values: readonly string[] | null;
} | null {
  const loop = cmd.loop;
  if (loop?.type !== 'WordIter' || loop.name === null) return null;
  const names = [loop.name, ...loop.names].map(({ value }) => value);
  const fields =
    loop.inPos.line === 0 || cmd.select || walker.variant === 'zsh'
      ? null
      : loop.items.map((item) =>
          wordFields(walker.source, item, scope, walker.variant),
        );
  return {
    names,
    values: fields?.every((field) => field !== null) ? fields.flat() : null,
  };
}

// The statements of a compound command, each of which reads the stdin of the command: the
// lists of a `{ }`, `( )`, if (each condition and body), while or until, for or select,
// case, zsh's repeat and `{ } always { }`, and the statement that `time` holds.
function compoundLists(cmd: Command): readonly Stmt[] {
  switch (cmd.type) {
    case 'Subshell':
    case 'Block':
      return cmd.stmts;
    case 'IfClause': {
      const lists: Stmt[] = [];
      for (let clause: typeof cmd | null = cmd; clause; clause = clause.else)
        lists.push(...clause.cond, ...clause.then);
      return lists;
    }
    case 'WhileClause':
      return [...cmd.cond, ...cmd.do];
    case 'ForClause':
    case 'RepeatClause':
      return cmd.do;
    case 'CaseClause':
      return cmd.items.flatMap((item) => item.stmts);
    case 'TryClause':
      return [...(cmd.try?.stmts ?? []), ...(cmd.always?.stmts ?? [])];
    case 'TimeClause':
      return cmd.stmt === null ? [] : [cmd.stmt];
    default:
      return [];
  }
}

// The commands of a compound command read its stdin: its own heredoc, here-string or
// file, else what the left side of a pipe writes. Each shell in it with no stdin of its
// own is read as one fed that text, since any of them may be the one that reads it.
function feedGroup(
  walker: Walker,
  stmt: Stmt,
  inside: readonly Stmt[],
  known: Known,
): void {
  if (inside.length === 0) return;
  const fed = stdinScript(walker, stmt, known);
  if (fed.kind === 'none') return;
  for (const each of inside)
    walker.piped.set(each, fed.kind === 'text' ? fed.text : null);
}

// The sides of a list or pipe that read the stdin a pipe gives `stmt`: both sides of
// `&&`, `||` and `;`, the left side of a pipe.
function passStdin(
  walker: Walker,
  stmt: Stmt,
  sides: readonly (Stmt | null)[],
): void {
  if (!walker.piped.has(stmt)) return;
  const text = walker.piped.get(stmt) ?? null;
  for (const side of sides) if (side !== null) walker.piped.set(side, text);
}

// The value a write of `text` stores in `name`: the text as bash stores it there (see
// `integerValue`), or with `+=` that value added to `old`, the one it holds (a sum for an
// integer).
function writtenValue(
  scope: Scope,
  name: string,
  text: string | null,
  old: string | null | undefined,
  append: boolean,
): string | null {
  const value = !append
    ? text
    : old == null || text === null
      ? null
      : old + text;
  return stored(scope, name, value, () => {
    const number = integerValue(scope, text);
    if (!append) return number;
    const before = integerValue(scope, old ?? null);
    return before === null || number === null
      ? null
      : BigInt.asIntN(64, BigInt(before) + BigInt(number)).toString();
  });
}

// `NAME=v`, `NAME+=v`, `NAME[i]=v` and `NAME=(…)` write NAME, or the variable a nameref
// NAME names. `$NAME` reads element 0 of an array, which `vars` holds.
function assignVariable(walker: Walker, assign: Assign, scope: Scope): void {
  if (assign.name === null) return;
  const name = target(scope, assign.name.value);
  if (name === null) {
    forgetAll(scope);
    return;
  }
  // Each write sets the variable, on every path.
  scope.partlySet.delete(name);
  exportWritten(scope.exported, name, scope.allexport);
  if (assign.array !== null) {
    // `a=(git reset --hard)`: an array with an index (`[2]=x`) or an element the walk does
    // not know is not kept. `a+=(…)` adds elements after the last and keeps element 0.
    const values = assign.array.elems.map((element) => {
      const value = writtenValue(
        scope,
        name,
        element.value ? wordValue(walker.source, element.value, scope) : '',
        undefined,
        false,
      );
      return element.index === null ? value : null;
    });
    const before = assign.append ? scope.arrays.get(name) : [];
    if (!assign.append) scope.vars.set(name, null);
    if (before !== undefined && values.every((value) => value !== null))
      scope.arrays.set(name, [...before, ...values]);
    else scope.arrays.delete(name);
    return;
  }
  const text = assign.value
    ? wordValue(walker.source, assign.value, scope)
    : '';
  if (assign.index === null) {
    scope.vars.set(
      name,
      writtenValue(scope, name, text, scope.vars.get(name), assign.append),
    );
    scope.arrays.delete(name);
    return;
  }
  // `a[1]=git` writes one element. Only a decimal index is read: bash evaluates any other
  // as arithmetic in an indexed array but takes it as text in an associative one
  // (`a[i]`), and a negative one counts from the end. zsh counts from 1, and indexes the
  // characters of a scalar.
  const written = nodeText(walker.source, assign.index);
  if (walker.variant === 'zsh' || !/^(?:0|[1-9]\d*)$/.test(written)) {
    writtenValue(scope, name, text, undefined, false);
    scope.vars.set(name, null);
    scope.arrays.delete(name);
    return;
  }
  const index = Number(written);
  const elements = scope.arrays.get(name);
  const value = writtenValue(
    scope,
    name,
    text,
    elements === undefined
      ? index === 0
        ? scope.vars.get(name)
        : undefined
      : elements[index],
    assign.append,
  );
  if (index === 0) scope.vars.set(name, value);
  if (elements === undefined) return;
  if (value === null || index > elements.length) scope.arrays.delete(name);
  else
    scope.arrays.set(
      name,
      index < elements.length
        ? elements.with(index, value)
        : [...elements, value],
    );
}

// What `declare`, `export`, `local`, `typeset` or `readonly` does to the scope. bash and
// sh refuse `local` outside a function, which then assigns nothing (bash 5.3); zsh and
// mksh take it there.
function declare(walker: Walker, cmd: DeclClause, scope: Scope): Scope {
  if (
    cmd.variant?.value === 'local' &&
    scope.locals.length === 0 &&
    (walker.variant === 'bash' || walker.variant === 'posix')
  )
    return scope;
  const written = writtenArgs(walker, cmd, scope);
  // `export -f`, and `declare -f` or `typeset -f`, name functions.
  if (declaresFunctions(walker, cmd, scope)) {
    exportFunctions(walker, cmd, scope, written);
    return scope;
  }
  if (declares(walker, cmd, scope, /^-\w*g/) && scope.locals.length > 0)
    globally(scope, declNames(cmd, written), written === null, () =>
      declareVariables(walker, cmd, scope, written),
    );
  else declareVariables(walker, cmd, scope, written);
  return scope;
}

// `declare -g` in a function writes the global variable of each name: where a call being
// walked hides it, the outermost such call's record of what it hid (bash 5.3), and the
// variable the scope sees stays the local one. A name the walk does not know may be any
// that a call hides, and one that `local "$n"` may have hidden may be the local one.
function globally(
  scope: Scope,
  names: readonly string[],
  unnamed: boolean,
  clause: () => void,
): void {
  if (unnamed)
    for (const frame of scope.locals)
      for (const name of frame.hidden.keys()) frame.hidden.set(name, null);
  const moved = names.flatMap((name) => {
    const frame = scope.locals.find((call) => call.hidden.has(name));
    if (frame === undefined) return [];
    const local = hide(scope, name);
    reveal(scope, name, frame.hidden.get(name)!);
    return [{ name, frame, local }];
  });
  clause();
  for (const { name, frame, local } of moved) {
    frame.hidden.set(name, hide(scope, name));
    reveal(scope, name, local);
  }
  if (scope.locals.some((frame) => frame.unnamed !== null))
    for (const name of names)
      if (!moved.some((global) => global.name === name))
        scope.vars.set(name, null);
}

// The variables `declare`, `export`, `local`, `typeset` or `readonly` writes, hides,
// exports or gives attributes.
function declareVariables(
  walker: Walker,
  cmd: DeclClause,
  scope: Scope,
  written: readonly WrittenArg[] | null,
): void {
  // A word the walk does not know may assign any variable.
  if (written === null) forgetAll(scope);
  localize(walker, cmd, scope, written);
  // `-i` and `+i` count for the values the clause assigns.
  setIntegers(walker, cmd, scope, written);
  if (declares(walker, cmd, scope, /^-\w*n/))
    defineNamerefs(walker, cmd, scope, written);
  else {
    for (const assign of cmd.args)
      if (!assign.naked) assignVariable(walker, assign, scope);
    for (const word of written ?? []) assignWritten(scope, word);
    // `+n` takes the nameref back after the clause writes through it.
    if (declares(walker, cmd, scope, /^\+\w*n/)) dropNamerefs(cmd, scope);
  }
  exportVariables(walker, cmd, scope, written);
}

// A word of a clause that names a variable only once expanded (`declare "$n=git"`): the
// name, and the value after the first `=` (undefined when it holds none).
interface WrittenArg {
  readonly name: string;
  readonly value: string | undefined;
  readonly append: boolean;
}

// The words of a clause, past its options, that bash reads as a name or an assignment once
// expanded; null when one of them is a word the walk does not know.
function writtenArgs(
  walker: Walker,
  cmd: DeclClause,
  scope: Scope,
): WrittenArg[] | null {
  const written: WrittenArg[] = [];
  for (const { name, value } of cmd.args) {
    if (name !== null || value === null) continue;
    const text = wordValue(walker.source, value, scope);
    if (text === null) return null;
    if (/^[-+]/.test(text)) continue;
    const assignment = /^([^=]*?)(\+?)=(.*)$/s.exec(text);
    written.push(
      assignment === null
        ? { name: text, value: undefined, append: false }
        : {
            name: assignment[1]!,
            value: assignment[3]!,
            append: assignment[2] === '+',
          },
    );
  }
  return written;
}

// The names a clause gives: each literal one, and each word that names one once expanded.
const declNames = (
  cmd: DeclClause,
  written: readonly WrittenArg[] | null,
): string[] => [
  ...cmd.args.flatMap(({ name }) => (name === null ? [] : [name.value])),
  ...(written ?? []).map(({ name }) => name),
];

// `declare "$n=git"` writes the variable n names, as `NAME=v` does (`+=` adds to it); an
// element (`a[i]=v`) is not kept, and a name bash refuses writes nothing.
function assignWritten(
  scope: Scope,
  { name, value, append }: WrittenArg,
): void {
  if (value === undefined) return;
  const element = elementName(name);
  if (element !== null) {
    if (!holdsNoWrite(scope, element.index)) forgetAll(scope);
    forgetNumber(scope, element.name);
    return;
  }
  if (!/^[A-Za-z_]\w*$/.test(name)) return;
  storeVariable(scope, name, (variable) =>
    writtenValue(scope, variable, value, scope.vars.get(variable), append),
  );
}

// The option words of a `declare`, `export`, `local`… clause.
const declFlags = (walker: Walker, cmd: DeclClause, scope: Scope): string[] =>
  cmd.args.flatMap(({ name, value }) =>
    name === null && value
      ? [wordValue(walker.source, value, scope) ?? '']
      : [],
  );

// Whether `declare`, `typeset` or `local` has an option word that `option` matches:
// `/^-\w*n/` for `-n`, which makes its names namerefs.
function declares(
  walker: Walker,
  cmd: DeclClause,
  scope: Scope,
  option: RegExp,
): boolean {
  const variant = cmd.variant?.value;
  return (
    (variant === 'declare' || variant === 'typeset' || variant === 'local') &&
    declFlags(walker, cmd, scope).some((flag) => option.test(flag))
  );
}

// `declare -i n` gives n the integer attribute, and `declare +i n` takes it back.
function setIntegers(
  walker: Walker,
  cmd: DeclClause,
  scope: Scope,
  written: readonly WrittenArg[] | null,
): void {
  const gives = declares(walker, cmd, scope, /^-\w*i/);
  if (!gives && !declares(walker, cmd, scope, /^\+\w*i/)) return;
  for (const name of declNames(cmd, written)) {
    const variable = target(scope, name);
    if (variable === null) continue;
    if (gives) scope.integers.set(variable, 'all');
    else scope.integers.delete(variable);
  }
}

// `declare +n r` makes r a plain variable again, which holds the name it referred to.
function dropNamerefs(cmd: DeclClause, scope: Scope): void {
  for (const { name } of cmd.args) {
    if (name === null || !scope.namerefs.has(name.value)) continue;
    scope.vars.set(name.value, scope.namerefs.get(name.value) ?? null);
    scope.partlySet.delete(name.value);
    scope.namerefs.delete(name.value);
    scope.arrays.delete(name.value);
  }
}

// `declare -n r=x` makes r a nameref of x: a write to r writes x, and `$r` reads x, which
// the walk leaves unknown. A nameref with no value, or one the walk does not know, names a
// variable the walk does not know.
function defineNamerefs(
  walker: Walker,
  cmd: DeclClause,
  scope: Scope,
  written: readonly WrittenArg[] | null,
): void {
  const refs = [
    ...cmd.args.flatMap(({ name, value, naked }) =>
      name === null
        ? []
        : [
            {
              name: name.value,
              named:
                naked || value === null
                  ? null
                  : wordValue(walker.source, value, scope),
            },
          ],
    ),
    ...(written ?? []).map(({ name, value }) => ({
      name,
      named: value ?? null,
    })),
  ];
  for (const { name, named } of refs) {
    scope.namerefs.set(
      name,
      named !== null && /^[A-Za-z_]\w*$/.test(named) ? named : null,
    );
    scope.vars.set(name, null);
    scope.partlySet.delete(name);
    scope.arrays.delete(name);
  }
}

// `export NAME[=value]` and `declare -x` (or `typeset -x` or `local -x`) give NAME to
// the commands this shell runs, or the variable a nameref NAME names. A word the walk does
// not know may name any variable, one the scope holds no fact of too.
function exportVariables(
  walker: Walker,
  cmd: DeclClause,
  scope: Scope,
  written: readonly WrittenArg[] | null,
): void {
  const flags = declFlags(walker, cmd, scope);
  const variant = cmd.variant?.value;
  const declares =
    variant === 'declare' || variant === 'typeset' || variant === 'local';
  const exports =
    variant === 'export' ||
    (declares && flags.some((flag) => /^[-+]\w*x/.test(flag)));
  if (!exports) return;
  // `export -n`, and `declare +x`, `typeset +x` or `local +x`, take the export back.
  const unexport =
    (variant === 'export' && flags.some((flag) => /^-\w*n/.test(flag))) ||
    (declares && flags.some((flag) => /^\+\w*x/.test(flag)));
  for (const name of declNames(cmd, written)) {
    const variable = target(scope, name);
    if (variable === null) continue;
    if (unexport) unexportVariable(scope, variable);
    else scope.exported.set(variable, 'all');
  }
  if (written === null) {
    exportAny(scope.exported, variableNames(scope), unexport);
    if (!unexport) scope.unlisted = 'exported';
  }
}

// Whether `export`, `declare` or `typeset` has the option -f, which makes its names
// functions.
const declaresFunctions = (
  walker: Walker,
  cmd: DeclClause,
  scope: Scope,
): boolean =>
  ['export', 'declare', 'typeset'].includes(cmd.variant?.value ?? '') &&
  declFlags(walker, cmd, scope).some((flag) => /^[-+]\w*f/.test(flag));

// `export -f NAME` and `declare -fx NAME` give the function NAME to the shells this one
// starts, through the environment; `export -nf` and `declare -f +x` take it back. bash
// exports no name that is not a function.
function exportFunctions(
  walker: Walker,
  cmd: DeclClause,
  scope: Scope,
  written: readonly WrittenArg[] | null,
): void {
  const flags = declFlags(walker, cmd, scope);
  const variant = cmd.variant?.value;
  const unexport =
    variant === 'export'
      ? flags.some((flag) => /^-\w*n/.test(flag))
      : flags.some((flag) => /^\+\w*x/.test(flag));
  if (
    variant !== 'export' &&
    !unexport &&
    !flags.some((flag) => /^-\w*x/.test(flag))
  )
    return;
  for (const name of declNames(cmd, written)) {
    const declared = scope.functions.get(name);
    if (unexport) scope.exportedFunctions.delete(name);
    else if (everyPath(declared)) scope.exportedFunctions.set(name, 'all');
    else if (scope.functions.has(name) || 'since' in scope.shadowed)
      exportAny(scope.exportedFunctions, [name], false);
  }
  if (written === null)
    exportAny(
      scope.exportedFunctions,
      unexport ? scope.exportedFunctions.keys() : scope.functions.keys(),
      unexport,
    );
}

// `local NAME`, and `declare` or `typeset` without -g, in a function make NAME a variable
// of the call, with no integer attribute or nameref of the caller's (bash 5.3): its value
// is the caller's again once the call returns. `local NAME` with no value leaves it unset,
// though a shell started in the call still gets the caller's exported value. An option
// the walk does not know may be -g, so what the call does to NAME is unknown after it.
function localize(
  walker: Walker,
  cmd: DeclClause,
  scope: Scope,
  written: readonly WrittenArg[] | null,
): void {
  const frame = scope.locals.at(-1);
  const variant = cmd.variant?.value;
  const flags = declFlags(walker, cmd, scope);
  if (
    frame === undefined ||
    (variant !== 'local' && variant !== 'declare' && variant !== 'typeset') ||
    flags.some((flag) => /^-\w*[gpF]/.test(flag))
  )
    return;
  const naked = new Set([
    ...cmd.args.flatMap(({ name, naked }) =>
      name !== null && naked ? [name.value] : [],
    ),
    ...(written ?? []).flatMap(({ name, value }) =>
      value === undefined ? [name] : [],
    ),
  ]);
  // A word the walk does not know may name any variable.
  if (written === null) frame.unnamed ??= snapshot(scope);
  for (const name of declNames(cmd, written)) {
    if (written === null) {
      frame.hidden.set(name, null);
      continue;
    }
    if (!frame.hidden.has(name))
      frame.hidden.set(name, hidden(frame, scope, name));
    scope.integers.delete(name);
    scope.namerefs.delete(name);
    if (!naked.has(name)) continue;
    scope.vars.set(name, null);
    scope.arrays.delete(name);
  }
}

// What a variable of the caller holds, which `local` or an assignment in front of a
// function call hides until the call returns.
const hide = (scope: Scope, name: string): Hidden => ({
  value: scope.vars.get(name),
  array: scope.arrays.get(name),
  exported: scope.exported.get(name),
  integer: scope.integers.get(name),
  nameref: scope.namerefs.get(name),
  partly: scope.partlySet.has(name),
});

// What each variable holds as `local "$n"` hides a name the walk does not know.
const snapshot = (scope: Scope): Map<string, Hidden> =>
  new Map([...variableNames(scope)].map((name) => [name, hide(scope, name)]));

// What `local` hides of `name` in the call of `frame`: what it holds now, or, once a
// name the walk does not know was hidden, the join of that with what it held then, as
// that may have hidden this one already.
function hidden(frame: Frame, scope: Scope, name: string): Hidden | null {
  const now = hide(scope, name);
  return frame.unnamed === null
    ? now
    : joinHidden(now, frame.unnamed.get(name) ?? ABSENT);
}

// A word before a program: its text, and its value when the walk knows it.
interface PrefixWord {
  readonly text: string;
  readonly value: string | null;
}

// What an env wrapper does to the environment, with the word of each NAME=value.
type Change =
  | Exclude<EnvironmentEdit, { kind: 'set' }>
  | { readonly kind: 'set'; readonly word: PrefixWord };

// The environment a program starts with: `base`, then its own assignments (`NAME=value
// cmd`), then what each wrapper in front of it does: env -i, --ignore-environment or `-`
// empty it; -u NAME and --unset=NAME drop NAME, and a NAME the walk does not know may be
// any variable; NAME=value operands set NAME; env --env0-from and the policy of sudo and
// doas make every variable one the walk does not know; stdbuf sets the variables it
// names.
function processEnvironment(
  base: Environment,
  assigns: readonly PrefixWord[],
  changes: readonly Change[],
): Environment {
  const environment = new Map(base.variables);
  let rest = base.rest;
  const assign = ({ text, value }: PrefixWord) => {
    const name = /^([A-Za-z_]\w*)=/.exec(text)?.[1];
    if (name === undefined) return;
    environment.set(
      name,
      value === null
        ? UNKNOWN
        : { kind: 'set', value: value.slice(name.length + 1) },
    );
  };
  for (const word of assigns) assign(word);
  for (const change of changes)
    switch (change.kind) {
      case 'set':
        assign(change.word);
        break;
      case 'unset':
        if (change.name !== null) environment.delete(change.name);
        else
          for (const name of environment.keys())
            environment.set(name, MAYBE_UNSET);
        break;
      case 'unknown':
        for (const name of environment.keys()) environment.set(name, UNKNOWN);
        rest = 'unknown';
        break;
      case 'vary':
        for (const name of change.names) environment.set(name, UNKNOWN);
        break;
      case 'clear':
        environment.clear();
        rest = 'unset';
        break;
    }
  return { variables: environment, rest };
}

const lexemes = (
  source: Buffer,
  args: readonly SyntaxWord[],
  known: Known,
): Lexeme[] =>
  args.map((node) => {
    const value = wordValue(source, node, known);
    return { node, value, written: value ?? nodeText(source, node) };
  });

// A wrapper the walk took off: its name, the range of its own words, and what it does to
// the environment of the command.
interface Taken {
  readonly name: string;
  readonly from: number;
  readonly to: number;
  readonly edits: readonly EnvironmentEdit[];
}

// What a script runs besides the program: env -S's string, read again in this shell (null
// when the walk does not know it); the script that a runner's -c gives sh (null when the
// walk does not know it); the shell npm starts with no command, which reads its script
// from stdin; or the words after an option that the wrapper's synopsis does not have,
// which the walk cannot read.
type Runs =
  | { readonly kind: 'split'; readonly script: string | null }
  | { readonly kind: 'sh'; readonly script: string | null }
  | { readonly kind: 'stdin' }
  | { readonly kind: 'unknown-option' };

// The program word of a simple command, past wrappers such as sudo, env and timeout, or
// past only the precommands that keep a builtin in this shell (command, builtin, noglob,
// time), with the folder that env -C, sudo -D or pnpm -C gives it. `timed` says a `time`
// keyword holds the statement, whose words begin with time's options. `words` are the
// words as the wrappers pass them on, which npm reorders. `reads` is the end of the words
// the wrappers read before the program runs: the words up to the program word, or every
// word for npm, which reads its options anywhere before a `--`.
interface Found {
  readonly at: number;
  readonly wrappers: readonly Taken[];
  readonly cwd: string | null;
  readonly runs: Runs | null;
  readonly words: readonly Lexeme[];
  readonly reads: number;
}

function moved(
  cwd: string | null,
  folders: readonly (string | null)[],
): string | null {
  let at = cwd;
  for (const folder of folders) {
    if (folder === null) at = null;
    else if (isAbsolute(folder)) at = resolve(folder);
    else if (at !== null) at = resolve(at, folder);
  }
  return at;
}

function program(
  walker: Walker,
  given: readonly Lexeme[],
  scope: Known,
  table: typeof WRAPPERS = WRAPPERS,
  timed = false,
): Found {
  let words = given;
  const written = (i: number) => nodeText(walker.source, words[i]!.node);
  const wrappers: Taken[] = [];
  let at = 0;
  let cwd = scope.cwd;
  let npm = false;
  const found = (runs: Runs | null, folder = cwd): Found => ({
    at,
    wrappers,
    cwd: folder,
    runs,
    words,
    reads: npm ? words.length : at + 1,
  });
  if (timed) {
    const options = unwrap(TIME, words, 0, written);
    if (options?.kind === 'next' && options.at < words.length) {
      wrappers.push({ name: 'time', from: 0, to: options.at, edits: [] });
      at = options.at;
    }
  }
  for (;;) {
    const name = baseName(words[at]!.written);
    const wrapper = table.get(name);
    if (
      wrapper === undefined ||
      (name !== words[at]!.written && !onPath(wrapper))
    )
      break;
    if (wrapper.kind === 'npm') npm = true;
    const next = unwrap(wrapper, words, at + 1, written);
    if (next === null) break;
    if (next.kind === 'unknown-option')
      return found({ kind: 'unknown-option' });
    if (next.kind === 'split')
      return found({
        kind: 'split',
        script:
          next.string === null
            ? null
            : [
                'env',
                ...next.options,
                next.string,
                ...words.slice(next.at).map((_, i) => written(next.at + i)),
              ].join(' '),
      });
    if (next.kind === 'call')
      return found(
        { kind: 'sh', script: next.script },
        moved(cwd, next.folders),
      );
    if (next.kind === 'shell')
      return found(
        {
          kind: 'sh',
          script:
            next.at < words.length
              ? joinedScript(walker, words.slice(next.at), scope)
              : null,
        },
        moved(cwd, next.folders),
      );
    if (next.kind === 'stdin')
      return found({ kind: 'stdin' }, moved(cwd, next.folders));
    // A wrapper with no command after it runs on its own: it is the program.
    if (next.at >= words.length) break;
    cwd = moved(cwd, next.folders);
    if (next.kind === 'reordered') words = next.words;
    wrappers.push({
      name,
      from: at + 1,
      to: next.at,
      edits: next.kind === 'next' ? next.edits : [],
    });
    at = next.at;
  }
  return found(null);
}

function redirection(
  walker: Walker,
  node: Stmt['redirs'][number],
  known: Known,
): Redirection {
  const end = node.word?.start ?? node.end;
  return {
    fd: node.n === null ? null : Number(node.n.value),
    op: walker.source.subarray(node.opPos.offset, end).toString().trim(),
    target: node.word === null ? null : toWord(walker.source, node.word, known),
    node,
  };
}

// The simple command whose program word stands at `found.at` of `words`. `assigns` are
// its own `NAME=value` prefix (none for a command that find or xargs starts).
function simpleCommand(
  walker: Walker,
  stmt: Stmt,
  words: readonly Lexeme[],
  found: Found,
  assigns: readonly Assign[],
  scope: Scope,
  filtered: boolean,
): ProgramCommand | UnknownProgramCommand {
  const word = (lexeme: Lexeme) => toWord(walker.source, lexeme.node, scope);
  const wrappers: Wrapped[] = found.wrappers.map(({ name, from, to }) => ({
    name,
    words: words.slice(from, to).map(word),
  }));
  const assignments: Assignment[] = assigns.flatMap((assign) =>
    assign.name === null || assign.array !== null
      ? []
      : [
          {
            name: assign.name.value,
            value: assignedWord(walker.source, assign, scope),
          },
        ],
  );
  const environment = processEnvironment(
    exportedEnvironment(scope),
    assigns.map((assign) => {
      const text = nodeText(walker.source, assign);
      if (assign.name === null || assign.array !== null)
        return { text, value: null };
      const value = assign.value
        ? wordValue(walker.source, assign.value, scope)
        : '';
      return {
        text,
        value: value === null ? null : `${assign.name.value}=${value}`,
      };
    }),
    found.wrappers.flatMap(({ edits }) =>
      edits.map((edit): Change => {
        if (edit.kind !== 'set') return edit;
        const { node, value } = words[edit.at]!;
        return {
          kind: 'set',
          word: { text: value ?? scriptText(walker.source, node), value },
        };
      }),
    ),
  );
  const shared = {
    script: walker.script,
    stmt,
    depth: walker.depth,
    place: walker.remote ?? localPlace(found.cwd, environment, scope),
    assignments,
    wrappers,
    args: words.slice(found.at + 1).map(word),
    redirects: stmt.redirs.map((node) => redirection(walker, node, scope)),
    stdin: stdinText(walker.source, stmt),
    stdout: filtered ? 'redirected' : 'inherited',
    repeated: walker.repeated,
    path: [...walker.path],
    substitution: walker.substitution,
  } as const;
  const program = word(words[found.at]!);
  if (program.kind === 'unknown')
    return { ...shared, kind: 'unknown-program', program };
  // A brace expansion, a pattern or a split in the program word makes words that the walk
  // does not name (a split one is read again as its fields before it gets here).
  const fields = wordFields(walker.source, program.node, scope, walker.variant);
  return fields?.length === 1 && fields[0] === program.value
    ? { ...shared, kind: 'program', program, name: baseName(program.value) }
    : {
        ...shared,
        kind: 'unknown-program',
        program: { kind: 'unknown', text: program.text, node: program.node },
      };
}

const quote = (text: string) => `'${text.replaceAll("'", String.raw`'\''`)}'`;

// The words a command joins with spaces into a script for another shell (ssh's command,
// watch's, a runner's in shell mode), each one's fields as this shell makes them. Null when
// the walk does not know them.
function joinedScript(
  walker: Walker,
  words: readonly Lexeme[],
  known: Known,
): string | null {
  const parts = words.map(
    ({ node }) =>
      wordFields(walker.source, node, known, walker.variant)?.join(' ') ?? null,
  );
  return parts.every((part) => part !== null) ? parts.join(' ') : null;
}

// The command as text again when field splitting changes a word the wrappers read
// (`found.reads`: up to the program word, or every word npm reads): `x="rm -rf"; $x /`.
// That word becomes its fields, quoted, and every other word and assignment stays as
// written. Null when no word changes.
function splitCommand(
  walker: Walker,
  words: readonly Lexeme[],
  found: Found,
  assigns: readonly Assign[],
  scope: Known,
): string | null {
  const written = (node: Assign | SyntaxWord) => nodeText(walker.source, node);
  let split = false;
  const head = words.slice(0, found.reads).map((lexeme) => {
    const fields = wordFields(
      walker.source,
      lexeme.node,
      scope,
      walker.variant,
    );
    if (
      lexeme.value === null ||
      fields === null ||
      (fields.length === 1 && fields[0] === lexeme.value)
    )
      return written(lexeme.node);
    split = true;
    return fields.map(quote).join(' ');
  });
  return split
    ? [
        ...assigns.map(written),
        ...head,
        ...words.slice(found.reads).map(({ node }) => written(node)),
      ].join(' ')
    : null;
}

function* call(
  walker: Walker,
  stmt: Stmt,
  args: readonly SyntaxWord[],
  assigns: readonly Assign[],
  scope: Scope,
  filtered: boolean,
): Generator<Reached, Ends, undefined> {
  const words = lexemes(walker.source, args, scope);
  const respelled =
    arrayCommand(walker, args, scope) ?? aliasCommand(walker, args, scope);
  if (respelled === null)
    return yield* programCall(walker, stmt, words, assigns, scope, filtered);
  const by = simpleCommand(
    walker,
    stmt,
    words,
    { at: 0, wrappers: [], cwd: scope.cwd, runs: null, words, reads: 1 },
    assigns,
    scope,
    filtered,
  );
  if (typeof respelled === 'string')
    return yield* reread(walker, respelled, scope, filtered, by);
  // Whether the shell expands aliases the walk cannot know: bash does not unless
  // `shopt -s expand_aliases` ran, and a sourced snapshot can run it where the line does
  // not show it. So the call is walked as written and with the alias in its place, each
  // from the scope before it, and the paths of the two meet after it. bash does not expand
  // an alias again inside its own text.
  const expanded = clone(scope);
  const written = yield* programCall(
    walker,
    stmt,
    words,
    assigns,
    scope,
    filtered,
  );
  const alias = expanded.aliases.get(respelled.name);
  expanded.aliases.delete(respelled.name);
  let read: Ends;
  if (respelled.command !== null)
    read = yield* reread(walker, respelled.command, expanded, filtered, by);
  else {
    yield by.kind === 'program'
      ? { kind: 'unwalked', reason: 'unknown-text', by }
      : by;
    read = unreadEnds(walker, expanded, walker.reach);
  }
  for (const end of read.values())
    if (alias !== undefined && !end.aliases.has(respelled.name))
      end.aliases.set(respelled.name, alias);
  return merge(written, read);
}

// A call of the function its first word names, or else of the program its words name,
// past the wrappers in front of it: bash looks the first word up as a function before it
// runs a wrapper (`sudo(){ git push; }; sudo ls` runs git push).
function* programCall(
  walker: Walker,
  stmt: Stmt,
  given: readonly Lexeme[],
  assigns: readonly Assign[],
  scope: Scope,
  filtered: boolean,
): Generator<Reached, Ends, undefined> {
  const timed = walker.timed.has(stmt);
  const found = program(walker, given, scope, WRAPPERS, timed);
  const { words } = found;
  const split = splitCommand(walker, words, found, assigns, scope);
  if (split !== null) {
    const unsplit = simpleCommand(
      walker,
      stmt,
      words,
      found,
      assigns,
      scope,
      filtered,
    );
    return yield* reread(walker, split, scope, filtered, unsplit);
  }
  const lookup = functionAt(walker, words, timed, scope);
  if (lookup === undefined)
    return yield* programRuns(
      walker,
      stmt,
      words,
      found,
      assigns,
      scope,
      filtered,
    );
  const other = clone(scope);
  // A function a script the walk did not read may have declared: that script was
  // reported where it ran, and the call leaves the scope as it does.
  if (lookup.called.kind === 'any')
    return merge(
      yield* programRuns(walker, stmt, words, found, assigns, scope, filtered),
      unreadEnds(walker, other, OUTSIDE),
    );
  const command = simpleCommand(
    walker,
    stmt,
    words,
    lookup.found,
    assigns,
    scope,
    filtered,
  );
  yield command;
  if (command.kind === 'unknown-program')
    return unreadEnds(walker, scope, walker.reach);
  const ran = yield* functionRuns(
    walker,
    stmt,
    lookup.called,
    command,
    assigns,
    scope,
    filtered,
  );
  if (lookup.called.kind === 'declared') return ran;
  // Where the function may not be declared, the builtin or program of the name runs.
  return merge(
    ran,
    lookup.found.at === found.at && found.runs === null
      ? yield* builtinCall(walker, stmt, words, found, command, other, filtered)
      : yield* programRuns(
          walker,
          stmt,
          words,
          found,
          assigns,
          other,
          filtered,
        ),
  );
}

// The program the words name past the wrappers in front of it, when no function runs.
function* programRuns(
  walker: Walker,
  stmt: Stmt,
  words: readonly Lexeme[],
  found: Found,
  assigns: readonly Assign[],
  scope: Scope,
  filtered: boolean,
): Generator<Reached, Ends, undefined> {
  if (found.runs?.kind === 'split' && found.runs.script !== null) {
    const env = simpleCommand(
      walker,
      stmt,
      words,
      found,
      assigns,
      scope,
      filtered,
    );
    yield* reread(walker, found.runs.script, clone(scope), filtered, env);
    return next(scope);
  }
  const command = simpleCommand(
    walker,
    stmt,
    words,
    found,
    assigns,
    scope,
    filtered,
  );
  yield command;
  // A program word the walk does not know may name any builtin or function, which may
  // change anything of this shell, unless a wrapper runs it in a process of its own.
  if (command.kind === 'unknown-program')
    return found.wrappers.every(({ name }) => SHELL_PRECOMMANDS.has(name))
      ? unreadEnds(walker, scope, walker.reach)
      : next(scope);
  const runs = configuredRuns(found, command);
  if (runs !== null) {
    yield* runner(walker, stmt, runs, command, scope, filtered);
    return next(scope);
  }
  return yield* builtinCall(
    walker,
    stmt,
    words,
    found,
    command,
    scope,
    filtered,
  );
}

// The words before a program word after which bash may still run a function of its name:
// zsh's noglob and nocorrect, and the `time` keyword. `command`, `builtin` and any
// wrapper that starts a program run none.
const FUNCTION_PRECOMMANDS: ReadonlySet<string> = new Set([
  'noglob',
  'nocorrect',
]);

// The special builtins of POSIX.1-2024 (XCU 2.9.1.4), which a POSIX shell finds before a
// function of the same name.
const POSIX_SPECIAL = [
  'break',
  ':',
  '.',
  'continue',
  'eval',
  'exec',
  'exit',
  'export',
  'readonly',
  'return',
  'set',
  'shift',
  'times',
  'trap',
  'unset',
];

// The builtins each shell finds before a function of the same name, as probed: bash in
// POSIX mode (sh) and dash 0.5.13 find each special builtin first, mksh R59c those and
// local, zsh 5.9 the clauses export, readonly, typeset, local and declare, and bash 5.3
// none.
const BUILTINS_FIRST: ReadonlyMap<ShellVariant, ReadonlySet<string>> = new Map([
  ['bash', new Set<string>()],
  ['posix', new Set(POSIX_SPECIAL)],
  ['mksh', new Set([...POSIX_SPECIAL, 'local'])],
  ['zsh', new Set(['export', 'readonly', 'typeset', 'local', 'declare'])],
]);

// The names that one shell read as sh runs as a builtin and another as a function of the
// name: bash in POSIX mode finds `source` first, and dash `local`.
const POSIX_EITHER: ReadonlySet<string> = new Set(['source', 'local']);

// The function a call of `name` runs (bash looks a word up after its expansions, `x=f;
// $x` calls f, unless it holds a `/`): one of the scope, or any function a script the
// walk did not read declared (see Shadowed). Undefined when the builtin or program runs.
type Called = ShellFunction | { readonly kind: 'any' };

function lookupFunction(
  walker: Walker,
  name: string,
  scope: Scope,
): Called | undefined {
  if (name.includes('/') || BUILTINS_FIRST.get(walker.variant)?.has(name))
    return undefined;
  const declared = scope.functions.get(name);
  if (declared === undefined) {
    if ('since' in scope.shadowed) return { kind: 'any' };
    // The environment may have given a function of any name.
    return scope.importsAny ? { kind: 'unknown', paths: 'some' } : undefined;
  }
  return declared.kind === 'declared' &&
    walker.variant === 'posix' &&
    POSIX_EITHER.has(name)
    ? { kind: 'maybe', declaration: declared.declaration }
    : declared;
}

// The first word of a command that names a function, past the `time` keyword's options
// and zsh's noglob and nocorrect, with the words before it, and the function.
function functionAt(
  walker: Walker,
  words: readonly Lexeme[],
  timed: boolean,
  scope: Scope,
): { readonly found: Found; readonly called: Called } | undefined {
  const written = (i: number) => nodeText(walker.source, words[i]!.node);
  const wrappers: Taken[] = [];
  let at = 0;
  if (timed) {
    const options = unwrap(TIME, words, 0, written);
    if (options?.kind === 'next' && options.at < words.length) {
      wrappers.push({ name: 'time', from: 0, to: options.at, edits: [] });
      at = options.at;
    }
  }
  for (; at < words.length; at += 1) {
    const name = words[at]!.value;
    if (name === null) return undefined;
    const called = lookupFunction(walker, name, scope);
    if (called !== undefined)
      return {
        found: {
          at,
          wrappers,
          cwd: scope.cwd,
          runs: null,
          words,
          reads: at + 1,
        },
        called,
      };
    if (!FUNCTION_PRECOMMANDS.has(name)) return undefined;
    wrappers.push({ name, from: at + 1, to: at + 1, edits: [] });
  }
  return undefined;
}

// The call of a function, one the walk reads at the call, or one it does not.
function* functionRuns(
  walker: Walker,
  stmt: Stmt,
  called: Called,
  by: ProgramCommand,
  assigns: readonly Assign[],
  scope: Scope,
  filtered: boolean,
): Generator<Reached, Ends, undefined> {
  if (called.kind === 'unknown') return yield* unknownCall(walker, by, scope);
  if (called.kind === 'any') return unreadEnds(walker, scope, OUTSIDE);
  return yield* functionCall(
    walker,
    stmt,
    called.declaration,
    by,
    assigns,
    scope,
    filtered,
  );
}

// A clause that mvdan/sh reads (`export`, `declare`, `local`, `typeset`, `readonly`,
// `let`) where a function of its name may run: the call is yielded as a command of its
// words, and on the paths where no function of the name is declared the clause does what
// `clause` gives.
function* clauseCall(
  walker: Walker,
  stmt: Stmt,
  args: readonly SyntaxWord[],
  assigns: readonly Assign[],
  called: Called,
  scope: Scope,
  filtered: boolean,
  clause: (scope: Scope) => Ends,
): Generator<Reached, Ends, undefined> {
  const other = clone(scope);
  // A function a script the walk did not read may have declared: that script was
  // reported where it ran, and the call leaves the scope as it does.
  if (called.kind === 'any')
    return merge(clause(scope), unreadEnds(walker, other, OUTSIDE));
  const words = lexemes(walker.source, args, scope);
  const command = simpleCommand(
    walker,
    stmt,
    words,
    { at: 0, wrappers: [], cwd: scope.cwd, runs: null, words, reads: 1 },
    assigns,
    scope,
    filtered,
  );
  yield command;
  const ran =
    command.kind === 'program'
      ? yield* functionRuns(
          walker,
          stmt,
          called,
          command,
          assigns,
          scope,
          filtered,
        )
      : unreadEnds(walker, scope, walker.reach);
  return called.kind === 'declared' ? ran : merge(ran, clause(other));
}

// The word a literal of the tree spells.
const litWord = (lit: Lit): SyntaxWord => ({
  type: 'Word',
  start: lit.start,
  end: lit.end,
  parts: [lit],
});

// The word `let` of a let clause, which mvdan/sh keeps as a position.
const letWord = (cmd: LetClause): SyntaxWord =>
  litWord({
    type: 'Lit',
    start: cmd.let.offset,
    end: cmd.let.offset + 'let'.length,
    valuePos: cmd.let,
    valueEnd: { ...cmd.let, offset: cmd.let.offset + 'let'.length },
    value: 'let',
  });

// A word whose value the walk does not give, as written at `node`: an index or an array of
// a clause's assignment, or an expression of let, which mvdan/sh does not keep as a word.
// Its one part is a brace expansion with no element, which has no value.
const unspelled = (node: Node): SyntaxWord => {
  const at = { offset: node.start, line: 0, column: 0 };
  return {
    type: 'Word',
    start: node.start,
    end: node.end,
    parts: [
      {
        type: 'BraceExp',
        start: node.start,
        end: node.end,
        lbrace: at,
        rbrace: at,
        sequence: false,
        elems: [],
      },
    ],
  };
};

// The word an argument of a clause is as a command's argument: an option or a name as
// written, and `NAME=value` as the name, `=` and the value's parts.
function assignWord(assign: Assign): SyntaxWord {
  if (assign.naked)
    return (
      assign.value ??
      (assign.name === null ? unspelled(assign) : litWord(assign.name))
    );
  if (assign.name === null || assign.index !== null || assign.array !== null)
    return unspelled(assign);
  return {
    type: 'Word',
    start: assign.start,
    end: assign.end,
    parts: [
      {
        ...assign.name,
        value: `${assign.name.value}${assign.append ? '+=' : '='}`,
      },
      ...(assign.value?.parts ?? []),
    ],
  };
}

// An expression of let as a command's argument: a word as it is, any other unspelled.
const arithmWord = (expr: ArithmExpr): SyntaxWord =>
  expr.type === 'Word' ? expr : unspelled(expr);

// How many function calls, one in another, the walk reads: past them, as in a function
// that calls itself without end, a call is an unwalked script and the scope after it
// unknown.
const CALL_DEPTH = 8;

// A call of the function `declaration` declares, walked where it is called, ShellCheck's
// rule (CFGAnalysis.hs): its body runs in this shell, with the caller's folder, variables
// and traps, read in the script that holds it as bash read it there, and with the stdin
// of the call. A `return` leaves it, and what its `local` hid is the caller's again.
function* functionCall(
  walker: Walker,
  stmt: Stmt,
  declaration: Declaration,
  by: ProgramCommand,
  assigns: readonly Assign[],
  scope: Scope,
  filtered: boolean,
): Generator<Reached, Ends, undefined> {
  if (walker.calls >= CALL_DEPTH) {
    yield { kind: 'unwalked', reason: 'depth', by };
    return unreadEnds(walker, scope, OUTSIDE);
  }
  const stdin = stdinScript(walker, stmt, scope);
  const body: Walker = {
    parser: walker.parser,
    source: declaration.source,
    variant: declaration.script.variant,
    depth: walker.depth,
    rereads: walker.rereads,
    outer: walker,
    oneRead: declaration.oneRead,
    top: declaration.top,
    remote: walker.remote,
    repeated: walker.repeated,
    home: walker.home,
    script: declaration.script,
    timed: new Set(),
    piped: new Map(
      stdin.kind === 'none'
        ? []
        : [[declaration.body, stdin.kind === 'text' ? stdin.text : null]],
    ),
    path: [...declaration.path],
    substitution: walker.substitution,
    reach: { loops: 0, function: true },
    calls: walker.calls + 1,
    silent: walker.silent,
    expands: declaration.aliases,
    memo: walker.memo,
  };
  // The call's own assignments (`x=git f`) hold for the call, exported to what it runs,
  // as a `local -x` would (bash 5.3, and sh).
  const frame: Frame = { hidden: new Map(), unnamed: null };
  scope.locals.push(frame);
  for (const assign of assigns) {
    const name = assign.name === null ? null : target(scope, assign.name.value);
    if (name === null) {
      forgetAll(scope);
      continue;
    }
    if (!frame.hidden.has(name)) frame.hidden.set(name, hide(scope, name));
    assignVariable(walker, assign, scope);
    scope.exported.set(name, 'all');
  }
  const ends = yield* statement(body, declaration.body, scope, filtered);
  const out: Ends = new Map();
  for (const [edge, at] of ends)
    if (edge === 'exit') add(out, edge, returned(at, false));
    else add(out, edge === 'return' ? 'next' : edge, returned(at, true));
  return out;
}

// The scope `at` once a call returns: what its `local` hid is the caller's again, unless
// the path exits the shell, whose EXIT traps run inside the call. Once it hid a name the
// walk does not know, each variable it did not hide by name is what it was then or what
// it is now: the join of the two.
function returned(at: Scope, gives: boolean): Scope {
  const scope = clone(at);
  const frame = scope.locals.pop();
  if (!gives || frame === undefined) return scope;
  for (const [name, was] of frame.hidden) reveal(scope, name, was);
  const { unnamed } = frame;
  if (unnamed === null) return scope;
  for (const name of new Set([...unnamed.keys(), ...variableNames(scope)]))
    if (!frame.hidden.has(name))
      reveal(
        scope,
        name,
        joinHidden(hide(scope, name), unnamed.get(name) ?? ABSENT),
      );
  return scope;
}

// Gives back to the caller what `local` hid of its variable `name`: when the paths hid
// two different things, its value is unknown, and it may be unset and may be exported
// (ADR 0008, ADR 0010).
function reveal(scope: Scope, name: string, was: Hidden | null): void {
  if (was === null) {
    scope.vars.set(name, null);
    scope.partlySet.add(name);
    scope.arrays.delete(name);
    scope.exported.set(name, 'some');
    if (scope.integers.has(name)) scope.integers.set(name, 'some');
    if (scope.namerefs.has(name)) scope.namerefs.set(name, null);
    return;
  }
  restore(scope.vars, name, was.value);
  restore(scope.arrays, name, was.array);
  if (was.exported === undefined) unexportVariable(scope, name);
  else scope.exported.set(name, was.exported);
  restore(scope.integers, name, was.integer);
  restore(scope.namerefs, name, was.nameref);
  if (was.partly) scope.partlySet.add(name);
  else scope.partlySet.delete(name);
}

const restore = <V>(
  map: Map<string, V>,
  name: string,
  value: V | undefined,
): void => {
  if (value === undefined) map.delete(name);
  else map.set(name, value);
};

// A call of a function whose body the walk does not read: an unwalked script, after which
// the scope is unknown.
function* unknownCall(
  walker: Walker,
  by: ProgramCommand,
  scope: Scope,
): Generator<Reached, Ends, undefined> {
  yield { kind: 'unwalked', reason: 'unknown-text', by };
  return unreadEnds(walker, scope, OUTSIDE);
}

// A call of the builtin or program the words name, past the precommands that keep a
// builtin in this shell (command, builtin, noglob, time): what a builtin the walk reads
// does to this shell, or the commands a program starts. A builtin that may be turned off
// (see Shadowed) may not run, and its path also runs on as it was.
function* builtinCall(
  walker: Walker,
  stmt: Stmt,
  words: readonly Lexeme[],
  found: Found,
  command: ProgramCommand,
  scope: Scope,
  filtered: boolean,
): Generator<Reached, Ends, undefined> {
  // A program such as nohup or timeout runs a builtin in a child process: this shell
  // stays in its folder.
  const kept = program(
    walker,
    words,
    scope,
    SHELL_PRECOMMANDS,
    walker.timed.has(stmt),
  );
  const builtin = words.slice(kept.at);
  const skipped = isShadowed(scope.shadowed, builtin[0]?.written ?? '')
    ? next(clone(scope))
    : new Map<Edge, Scope>();
  return merge(
    yield* builtinRuns(
      walker,
      stmt,
      words,
      found,
      builtin,
      command,
      scope,
      filtered,
    ),
    skipped,
  );
}

function* builtinRuns(
  walker: Walker,
  stmt: Stmt,
  words: readonly Lexeme[],
  found: Found,
  builtin: readonly Lexeme[],
  command: ProgramCommand,
  scope: Scope,
  filtered: boolean,
): Generator<Reached, Ends, undefined> {
  const name = builtin[0]?.written ?? '';
  const edges = jumps(walker, builtin);
  if (edges !== null)
    return new Map(
      edges.map((edge, i) => [edge, i === 0 ? scope : clone(scope)]),
    );
  if (name === 'cd') changeFolder(builtin, scope);
  else if (name === 'unset') unset(builtin, scope);
  else if (WRITERS.has(name)) writeVariables(walker, stmt, builtin, scope);
  // pushd and popd go where the stack says.
  else if (FOLDER_STACK.has(name)) scope.cwd = null;
  else if (name === 'alias') defineAliases(walker, builtin, scope);
  else if (name === 'unalias') unalias(walker, builtin, scope);
  else if (name === 'set') setOptions(builtin, scope);
  else if (name === 'shopt') shopt(walker, builtin, scope);
  else if (name === 'enable') enable(walker, builtin, scope);
  // A script the walk does not read runs in this shell; its `return` ends it.
  else if (name === 'source' || name === '.')
    return unreadEnds(walker, scope, { ...walker.reach, function: false });
  else if (name === 'trap') {
    yield* trap(walker, builtin, command, scope, filtered);
    return next(scope);
  } else if (name === 'eval') {
    // eval joins its arguments and runs them as a script of this shell.
    const values = builtin
      .slice(builtin[1]?.written === '--' ? 2 : 1)
      .map(({ value }) => value);
    if (values.every((value) => value !== null))
      return yield* reread(walker, values.join(' '), scope, filtered, command);
    yield { kind: 'unwalked', reason: 'unknown-text', by: command };
    return unreadEnds(walker, scope, walker.reach);
  }
  yield* runs(walker, stmt, words.slice(found.at), command, scope, filtered);
  return next(scope);
}

// `unset NAME` removes the variable NAME, with its export and attributes, or, when it has
// no variable of that name, its function; -f names functions only and -v variables only.
// A name the walk does not know may be any. An unset IFS splits as the default one does.
function unset(words: readonly Lexeme[], scope: Scope): void {
  let at = 1;
  let only = '';
  for (; at < words.length; at += 1) {
    const flags = words[at]!.value;
    if (flags === '--') {
      at += 1;
      break;
    }
    if (flags === null || !/^-[fvn]+$/.test(flags)) break;
    only += flags;
  }
  const functions = only.includes('f');
  for (const { value } of words.slice(at)) {
    if (value === null) {
      if (!functions) {
        forgetAll(scope);
        for (const name of scope.vars.keys()) scope.partlySet.add(name);
      }
      if (!only.includes('v')) maybeUnset(scope, [...scope.functions.keys()]);
      continue;
    }
    if (functions) {
      scope.functions.delete(value);
      scope.exportedFunctions.delete(value);
      continue;
    }
    // `unset 'a[i]'` removes one element, at an index bash evaluates as arithmetic.
    const element = elementName(value);
    if (element !== null) {
      if (!holdsNoWrite(scope, element.index)) forgetAll(scope);
      forgetNumber(scope, element.name);
      continue;
    }
    // A nameref's unset removes the variable it names, and its attributes.
    const variable = target(scope, value);
    if (variable === null) {
      forgetAll(scope);
      continue;
    }
    // A variable the walk does not hold, or holds as unknown, may not be set, and then its
    // function goes.
    if ((scope.vars.get(variable) ?? null) === null && !only.includes('v'))
      maybeUnset(scope, [variable]);
    scope.vars.delete(variable);
    scope.partlySet.delete(variable);
    scope.arrays.delete(variable);
    unexportVariable(scope, variable);
    scope.integers.delete(variable);
  }
}

// The variable `name` is no longer exported. Once zsh exported IFS, it passes no IFS on
// where the export is taken back (zsh 5.9.1): whether it passes one is no longer known.
function unexportVariable(scope: Scope, name: string): void {
  if (
    name === 'IFS' &&
    scope.passedIFS !== undefined &&
    scope.exported.has(name)
  )
    scope.passedIFS = MAYBE_UNSET;
  scope.exported.delete(name);
}

// The functions of `names` may have been unset: each is declared, and exported, on some
// paths only.
function maybeUnset(scope: Scope, names: readonly string[]): void {
  for (const name of names) {
    const declared = scope.functions.get(name);
    if (declared?.kind === 'declared')
      scope.functions.set(name, {
        kind: 'maybe',
        declaration: declared.declaration,
      });
    else if (declared?.kind === 'unknown')
      scope.functions.set(name, { kind: 'unknown', paths: 'some' });
    if (scope.exportedFunctions.has(name))
      scope.exportedFunctions.set(name, 'some');
  }
}

// `enable NAME` gives the builtin NAME back, `enable -n NAME` turns it off, and
// `enable -f FILE NAME` loads another and `-d` removes a loaded one. -a, -p and -s list
// them, and may give them back, which the walk does not count on. A word the walk does
// not know may name any builtin.
function enable(walker: Walker, words: readonly Lexeme[], scope: Scope): void {
  const values = words
    .slice(1)
    .flatMap(({ value }) => (value === null ? [] : [value]));
  if (values.length < words.length - 1) {
    unread(walker, scope);
    return;
  }
  let at = 0;
  let options = '';
  for (; at < values.length; at += 1) {
    const value = values[at]!;
    if (value === '--') {
      at += 1;
      break;
    }
    if (!/^-[adfnps]+$/.test(value)) break;
    options += value;
    // -f takes the file to load as its value.
    if (value.includes('f')) at += 1;
  }
  const names = values.slice(at);
  if (/[dfn]/.test(options)) shadow(scope, names);
  else if (options === '' && !('since' in scope.shadowed))
    scope.shadowed = scope.shadowed.difference(new Set(names));
}

// Whether a word may run something other than the builtin `name` (see Shadowed).
const isShadowed = (shadowed: Shadowed, name: string): boolean =>
  'since' in shadowed || shadowed.has(name);

// A builtin turned off, or loaded, now runs for each of `names`.
function shadow(scope: Scope, names: Iterable<string>): void {
  if (!('since' in scope.shadowed))
    scope.shadowed = scope.shadowed.union(new Set(names));
}

// A script the walk does not read ran in this shell: any builtin may be shadowed from
// now, and any word an alias from the next statement on a later line (see Ready).
function shadowEvery(walker: Walker, scope: Scope): void {
  if (!('since' in scope.shadowed))
    scope.shadowed = { since: readyNow(walker) };
}

// The edges `exit`, `return`, `break` or `continue` sends its path on: out of the shell;
// out of the function, inside one; out of the loop N loops up (1 when no N is given, the
// outermost when fewer stand around it, and the innermost for an N under 1), inside one.
// Null for any other command, and for a jump that bash ignores where it stands. An operand
// that is not one decimal integer, or that the walk does not know, may also be refused,
// which bash 5.3 does by running on after `exit abc`, returning after `return abc`, and
// exiting a non-interactive shell after `break abc` or any jump with two operands.
function jumps(
  walker: Walker,
  words: readonly Lexeme[],
): readonly Edge[] | null {
  const name = words[0]?.written;
  const { loops, function: inFunction } = walker.reach;
  const [operand, ...others] = words.slice(1).map(({ value }) => value);
  const count =
    operand === undefined
      ? 1
      : others.length === 0 && operand !== null && isIntmax(operand)
        ? Number(operand)
        : null;
  switch (name) {
    case 'exit':
      return count === null ? ['exit', 'next'] : ['exit'];
    case 'return':
      if (!inFunction) return null;
      return count === null ? ['return', 'exit'] : ['return'];
    case 'break':
    case 'continue':
      if (loops === 0) return null;
      if (count === null)
        return [
          'exit',
          'break 1',
          ...Array.from(
            { length: loops },
            (_, i) => `${name} ${i + 1}` as const,
          ),
        ];
      if (count < 1) return ['break 1'];
      return [`${name} ${Math.min(count, loops)}`];
    default:
      return null;
  }
}

// Whether bash 5.3 reads `text` as the count of a jump: a decimal integer that fits in its
// intmax_t; `exit 99999999999999999999` is "numeric argument required".
const isIntmax = (text: string): boolean =>
  DECIMAL.test(text) && BigInt.asIntN(64, BigInt(text)) === BigInt(text);

// What env -S or a package runner's -c runs once the command is yielded: a string the
// walk does not know is an unwalked script.
const npmRuns = (name: string) => {
  return WRAPPERS.get(name)?.kind === 'npm';
};

// Whether npm's environment may set a key of its config: @npmcli/config's loadEnv reads
// each non-empty npm_config_* variable, in any case, with `_` for `-`.
function npmConfigMaySet(by: ProgramCommand, key: string): boolean {
  if (by.place.kind === 'remote') return true;
  const { variables, rest } = by.place.environment;
  if (rest !== 'unset') return true;
  const name = new RegExp(`^npm_config_${key.replaceAll('-', '[-_]')}$`, 'i');
  return [...variables].some(
    ([variable, value]) =>
      name.test(variable) && !(value.kind === 'set' && value.value === ''),
  );
}

// What runs past the wrappers, with npm's config from its environment: a script-shell
// there makes npm run that program with the command as its script (npm exec runs each
// command through it), and a call there gives npm with no command its script.
function configuredRuns(found: Found, by: ProgramCommand): Runs | null {
  const npm =
    found.wrappers.some(({ name }) => npmRuns(name)) ||
    (found.runs !== null && npmRuns(by.name));
  if (!npm) return found.runs;
  if (found.runs?.kind === 'unknown-option') return found.runs;
  if (npmConfigMaySet(by, 'script-shell')) return { kind: 'unknown-option' };
  if (found.runs?.kind === 'stdin' && npmConfigMaySet(by, 'call'))
    return { kind: 'sh', script: null };
  return found.runs;
}

function* runner(
  walker: Walker,
  stmt: Stmt,
  runs: Runs,
  by: ProgramCommand,
  known: Known,
  filtered: boolean,
): Generator<Reached, void, undefined> {
  if (runs.kind === 'unknown-option') {
    yield { kind: 'unwalked', reason: 'unknown-option', by };
    return;
  }
  if (runs.kind === 'stdin') {
    // The shell of npm exec with no command: with no tty, sh reads its script from stdin.
    const script = stdinScript(walker, stmt, known);
    if (script.kind === 'unknown')
      yield { kind: 'unwalked', reason: 'unknown-text', by };
    else if (script.kind === 'text')
      yield* nested(
        walker,
        script.text,
        'posix',
        shellStart(walker, by),
        filtered,
        by,
      );
    return;
  }
  if (runs.script === null) {
    yield { kind: 'unwalked', reason: 'unknown-text', by };
    return;
  }
  yield* nested(
    walker,
    runs.script,
    'posix',
    shellStart(walker, by),
    filtered,
    by,
  );
}

// Where a shell that `by` starts begins: its folder and environment, on this machine or on
// the one `by` runs on.
function shellStart(walker: Walker, by: ProgramCommand): NestedStart {
  return by.place.kind === 'local'
    ? {
        cwd: by.place.cwd,
        environment: by.place.environment,
        home: walker.home,
        remote: null,
        repeated: false,
        oneRead: false,
      }
    : { ...ELSEWHERE, remote: walker.remote };
}

// The builtins that write the variables their words name, with the ones they write
// besides: read (REPLY when it names none), mapfile and readarray (MAPFILE), getopts
// (OPTARG and OPTIND), and printf -v.
const WRITERS: ReadonlyMap<string, readonly string[]> = new Map([
  ['read', ['REPLY']],
  ['mapfile', ['MAPFILE']],
  ['readarray', ['MAPFILE']],
  ['getopts', ['OPTARG', 'OPTIND']],
  ['printf', []],
]);

// The variables a builtin writes become unknown, each word that holds a name (an option's
// value too, which costs nothing), or every variable when a word is not known. The value
// is known for `read NAME` and `read -r NAME` of a heredoc, a here-string or `< /dev/null`
// (an empty text) while IFS is the default (its first line without the blanks around it),
// and for `printf -v NAME` of text the walk knows. printf without -v writes none.
function writeVariables(
  walker: Walker,
  stmt: Stmt,
  words: readonly Lexeme[],
  scope: Scope,
): void {
  const [first, ...rest] = words;
  const extra = WRITERS.get(first!.written) ?? [];
  const printfTarget = /^-v(.*)$/s.exec(rest[0]?.written ?? '');
  if (first!.written === 'printf' && printfTarget === null) return;
  if (rest.some(({ value }) => value === null)) {
    forgetAll(scope);
    return;
  }
  const values = rest.map(({ value }) => value!);
  for (const name of [...extra, ...values]) {
    // `read 'a[i]'` evaluates the index as arithmetic.
    const element = elementName(name);
    if (element !== null && !holdsNoWrite(scope, element.index))
      forgetAll(scope);
    if (/^[A-Za-z_]/.test(name)) forget(scope, /^\w+/.exec(name)![0]);
  }
  if (printfTarget !== null) {
    const [name, ...printed] = printfTarget[1]
      ? [printfTarget[1], ...values.slice(1)]
      : values.slice(1);
    const output = printfOutput(printed);
    if (name !== undefined && output !== null) setVariable(scope, name, output);
    return;
  }
  const fed = stdinFed(walker.source, stmt, scope);
  const named = values.at(-1)!;
  if (
    first!.written === 'read' &&
    fed.kind === 'text' &&
    (scope.vars.get('IFS') ?? DEFAULT_IFS) === DEFAULT_IFS &&
    scope.vars.get('IFS') !== null &&
    (values.length === 1 || (values.length === 2 && values[0] === '-r')) &&
    /^[A-Za-z_]\w*$/.test(named)
  ) {
    const line = fed.text.split('\n')[0]!.replaceAll(/^[ \t]+|[ \t]+$/g, '');
    if (values[0] === '-r' || !line.includes('\\'))
      setVariable(scope, named, line);
  }
}

// What printf writes for a format and its arguments when the walk knows it: `%s` and
// `%s\n`, which printf repeats for each argument, or a format with no conversion and no
// argument, printed with its escapes decoded. Null for any other.
function printfOutput(values: readonly string[]): string | null {
  const [format, ...rest] = values;
  if (format === '%s') return rest.join('');
  if (format === String.raw`%s\n`)
    return rest.map((value) => `${value}\n`).join('');
  return format !== undefined && rest.length === 0 && !format.includes('%')
    ? unescapeAnsiC(format)
    : null;
}

// `alias name=value …` defines aliases for the commands read after it.
function defineAliases(
  walker: Walker,
  words: readonly Lexeme[],
  scope: Scope,
): void {
  for (const { value } of words.slice(1)) {
    // A word the walk does not know may define any alias, of a text it does not know.
    if (value === null) {
      shadowEvery(walker, scope);
      continue;
    }
    const definition = /^([^=\s/$`'"]+)=(.*)$/s.exec(value);
    if (!definition) continue;
    scope.aliases.set(definition[1]!, {
      text: definition[2]!,
      ready: readyNow(walker),
    });
    scope.unaliased.delete(definition[1]!);
  }
}

// `unalias NAME…` removes the aliases it names, and `unalias -a` every one, for the
// commands read after it (see Ready). A word the walk does not know may name any alias,
// which then stays.
function unalias(walker: Walker, words: readonly Lexeme[], scope: Scope): void {
  const values = words.slice(1).map(({ value }) => value);
  const names =
    values[0] === '-a'
      ? [...scope.aliases.keys()]
      : values.filter((value) => value !== null && value !== '--');
  for (const name of names)
    if (name !== null && scope.aliases.has(name))
      scope.unaliased.set(name, readyNow(walker));
}

// Whether `unalias` removed the alias `name` for the statement `walker` reads.
function isRemoved(walker: Walker, scope: Scope, name: string): boolean {
  const removed = scope.unaliased.get(name);
  return removed !== undefined && isReady(walker, removed);
}

// `set -a` and `set -o allexport` export each variable and function written after them,
// and `set +a` and `set +o allexport` stop it. A word the walk does not know may be any
// option, or end them.
function setOptions(words: readonly Lexeme[], scope: Scope): void {
  for (let at = 1; at < words.length; at += 1) {
    const value = words[at]!.value;
    if (value === null) {
      scope.allexport = null;
      return;
    }
    if (!/^[-+][^-+]/.test(value)) return;
    const on = value.startsWith('-');
    for (const option of value.slice(1)) {
      if (option === 'a') scope.allexport = on;
      if (option !== 'o') continue;
      at += 1;
      const name = words[at]?.value;
      if (name === null) scope.allexport = null;
      else if (name === 'allexport') scope.allexport = on;
    }
  }
}

// `shopt -s lastpipe` runs the last command of a pipe in this shell, as bash runs a script
// with no job control, and `shopt -u lastpipe` stops it; with -o the names are `set -o`'s,
// as `shopt -so allexport`. A word the walk does not know may name either. sh may be dash,
// which has no shopt, so there it may or may not hold.
function shopt(walker: Walker, words: readonly Lexeme[], scope: Scope): void {
  const flags = words
    .slice(1)
    .filter(({ value }) => /^-\w+$/.test(value ?? ''));
  const options = flags.map(({ value }) => value!).join('');
  const on = options.includes('s');
  if (!on && !options.includes('u')) return;
  const names = words.slice(1 + flags.length).map(({ value }) => value);
  const set = (current: boolean | null): boolean | null => {
    if (walker.variant === 'bash' && !names.includes(null)) return on;
    return current === on ? on : null;
  };
  if (options.includes('o')) {
    if (names.includes('allexport') || names.includes(null))
      scope.allexport = set(scope.allexport);
  } else if (names.includes('lastpipe') || names.includes(null))
    scope.lastpipe = set(scope.lastpipe);
}

// `trap ACTION SIGNAL…` runs ACTION as a script of this shell when a signal comes or the
// shell exits: the walk reads it as it reads eval's text, for a signal where the trap
// stands, in a copy of the scope, and for EXIT (or 0) as the shell exits, in place of the
// EXIT trap set before it on its path. An action of `-` or of nothing, one operand alone,
// or a first operand that is a number (POSIX) resets the signals it names: on EXIT, no
// trap runs as the shell exits. A signal the walk does not know may be EXIT, which may
// replace or reset the trap before it, so that one is kept. -l and -p set nothing.
function* trap(
  walker: Walker,
  words: readonly Lexeme[],
  by: ProgramCommand,
  scope: Scope,
  filtered: boolean,
): Generator<Reached, void, undefined> {
  const operands = words.slice(words[1]?.written === '--' ? 2 : 1);
  const [action] = operands;
  if (action === undefined || /^-./.test(action.written)) return;
  const resetsAll =
    operands.length === 1 ||
    (action.value !== null && /^\d+$/.test(action.value));
  const resets =
    resetsAll || (action.value !== null && /^-?$/.test(action.value));
  const signals = (resetsAll ? operands : operands.slice(1)).map(({ value }) =>
    value === null ? null : exitSignal(walker.variant, value),
  );
  const namesExit = signals.some((exits) => exits === true);
  if (resets) {
    if (namesExit) scope.exit.clear();
    return;
  }
  if (action.value === null) {
    yield { kind: 'unwalked', reason: 'unknown-text', by };
    unread(walker, scope);
    return;
  }
  if (namesExit) scope.exit.clear();
  if (signals.some((exits) => exits !== false))
    scope.exit.add({ action: action.value, by, filtered });
  if (signals.some((exits) => exits === false))
    yield* reread(walker, action.value, clone(scope), filtered, by);
}

// Whether trap's operand `signal` names EXIT: bash takes EXIT and 0 in any case and
// refuses SIGEXIT ("invalid signal specification", bash 5.3), and zsh takes EXIT, SIGEXIT
// and 0 in capitals only (zsh 5.9). For dash and mksh, which the walk was not checked
// against, another spelling of EXIT may name it (null).
function exitSignal(variant: ShellVariant, signal: string): boolean | null {
  if (signal === 'EXIT' || signal === '0') return true;
  if (!/^(?:SIG)?EXIT$/i.test(signal)) return false;
  if (variant === 'bash') return !/^SIG/i.test(signal);
  if (variant === 'zsh') return signal === 'SIGEXIT';
  return null;
}

// The command an alias in the program's place spells out: `g reset` after `alias g=git`
// was read. Null for any other program. An alias is a plain word: a quoted one, or one
// with an expansion, runs the program. An alias whose value ends in a blank makes bash
// expand the word after it as an alias too (bash(1) ALIASES): `sudo g` after
// `alias sudo='sudo '` and `alias g=git`. The command is null when the text of an alias in
// it is not known.
function aliasCommand(
  walker: Walker,
  args: readonly SyntaxWord[],
  scope: Scope,
): { readonly name: string; readonly command: string | null } | null {
  const readyAlias = (word: SyntaxWord | undefined) => {
    const [part, ...others] = word?.parts ?? [];
    if (part?.type !== 'Lit' || others.length > 0) return null;
    const alias = (walker.expands ?? scope.aliases).get(part.value);
    if (alias !== undefined)
      return isReady(walker, alias.ready) &&
        (walker.expands !== null || !isRemoved(walker, scope, part.value))
        ? { name: part.value, text: alias.text }
        : null;
    // A script the walk did not read may have defined any alias.
    return 'since' in scope.shadowed && isReady(walker, scope.shadowed.since)
      ? { name: part.value, text: null }
      : null;
  };
  const first = readyAlias(args[0]);
  if (first === null) return null;
  let command = first.text;
  let at = 1;
  for (
    let following = readyAlias(args[at]);
    command !== null && following !== null && /[ \t]$/.test(command);
    following = readyAlias(args[at])
  ) {
    command = following.text === null ? null : command + following.text;
    at += 1;
  }
  return {
    name: first.name,
    command:
      command === null
        ? null
        : [
            command,
            ...args.slice(at).map((word) => nodeText(walker.source, word)),
          ].join(' '),
  };
}

// The command a known array in the program's place spells out: `"${a[@]}"` after
// `a=(git reset --hard)`. Null for any other program.
function arrayCommand(
  walker: Walker,
  args: readonly SyntaxWord[],
  scope: Scope,
): string | null {
  const { source } = walker;
  const [first, ...rest] = args;
  if (first === undefined) return null;
  const words = rest.map((word) => nodeText(source, word));
  const [part, ...others] = first.parts;
  const expansion =
    part?.type === 'DblQuoted' && part.parts.length === 1
      ? part.parts[0]
      : part;
  if (others.length > 0 || expansion?.type !== 'ParamExp') return null;
  const index = expansion.index;
  if (
    index?.type !== 'Word' ||
    nodeText(source, index) !== '@' ||
    expansion.excl ||
    expansion.length ||
    expansion.slice !== null ||
    expansion.repl !== null ||
    expansion.exp !== null
  )
    return null;
  const elements = scope.arrays.get(expansion.param?.value ?? '');
  if (elements === undefined) return null;
  return [...elements.map(quote), ...words].join(' ');
}

// Walks the text that eval, an alias, an array or env -S makes into a command, in `scope`:
// the same shell, at the same depth. `by` is the command that makes it.
function* reread(
  walker: Walker,
  script: string,
  scope: Scope,
  filtered: boolean,
  by: ProgramCommand | UnknownProgramCommand,
): Generator<Reached, Ends, undefined> {
  if (walker.rereads >= NESTED_DEPTH) {
    // A known program word reads the text; an array in the program's place leaves it
    // unknown, so the command is yielded as one whose program the walk cannot name.
    yield by.kind === 'program'
      ? { kind: 'unwalked', reason: 'depth', by }
      : by;
    return unreadEnds(walker, scope, walker.reach);
  }
  return yield* walkScript(
    walker.parser.parse(script, walker.variant).file,
    script,
    walker.variant,
    scope,
    {
      parser: walker.parser,
      depth: walker.depth,
      filtered,
      remote: walker.remote,
      repeated: walker.repeated,
      rereads: walker.rereads + 1,
      outer: walker,
      oneRead: false,
      calls: walker.calls,
      silent: walker.silent,
      memo: walker.memo,
    },
  );
}

interface NestedStart {
  readonly cwd: string | null;
  readonly environment: Environment;
  readonly home: string | null;
  readonly remote: RemotePlace | null;
  readonly repeated: boolean;
  readonly oneRead: boolean;
}

// Another machine's shell starts with nothing of this one: no folder the walk knows, none
// of its variables, an environment the walk does not know and no home the host knows.
const ELSEWHERE = {
  cwd: null,
  home: null,
  environment: {
    variables: new Map<string, EnvironmentValue>(),
    rest: 'unknown',
  },
  repeated: false,
  oneRead: false,
} as const;

// What a shell does as it starts, before its script: run a startup file the walk does not
// read (`sourced`), and, started with -a, export each variable it sets then, which the walk
// does not list (bash 5.3 exports BASH, IFS, UID and more), so every name may be exported.
interface Startup {
  readonly sourced: boolean;
  readonly allexport: boolean;
}

// Walks the script that a shell started by `by` runs, from `start` and its `startup`.
function* nested(
  walker: Walker,
  script: string,
  variant: ShellVariant,
  start: NestedStart,
  filtered: boolean,
  by: ProgramCommand,
  startup: Startup = { sourced: false, allexport: false },
): Generator<Reached, void, undefined> {
  // A nested shell changes nothing of this one: a pass that only finds a scope skips it.
  if (walker.silent) return;
  if (walker.depth >= NESTED_DEPTH) {
    yield { kind: 'unwalked', reason: 'depth', by };
    return;
  }
  const scope = startScope(start.cwd, start.home, start.environment, variant);
  if (startup.allexport) scope.unlisted = 'exported';
  yield* walkScript(
    walker.parser.parse(script, variant).file,
    script,
    variant,
    // The file ran before the script was read: what it defines counts from its first line.
    startup.sourced ? unreadFrom(new Map(), scope) : scope,
    {
      parser: walker.parser,
      depth: walker.depth + 1,
      filtered,
      remote: start.remote,
      repeated: walker.repeated || start.repeated,
      rereads: 0,
      outer: null,
      oneRead: start.oneRead,
      calls: 0,
      silent: false,
      memo: null,
    },
  );
}

// The commands a command starts beside its own: a shell's script; the command of find
// -exec, -execdir, -ok or -okdir, up to `;` or `+`; xargs' command; the script ssh's host
// runs (its words, or else its stdin), read as bash; the script watch runs through sh -c,
// again and again; and the shell that docker run or exec starts in a container.
function* runs(
  walker: Walker,
  stmt: Stmt,
  words: readonly Lexeme[],
  by: ProgramCommand,
  scope: Scope,
  filtered: boolean,
): Generator<Reached, void, undefined> {
  const name = by.name;
  const cwd = by.place.kind === 'local' ? by.place.cwd : null;
  const shell = SHELL_LANGUAGES.get(name);
  if (shell !== undefined) {
    yield* nestedShell(
      walker,
      stmt,
      words,
      shell,
      shellStart(walker, by),
      scope,
      filtered,
      by,
    );
    return;
  }
  const written = (i: number) => nodeText(walker.source, words[i]!.node);
  if (name === 'find') {
    for (let i = 1; i < words.length; i += 1) {
      const where = FIND_RUNS.get(words[i]!.written);
      if (where === undefined) continue;
      const end = words.findIndex(
        ({ written }, j) => j > i && (written === ';' || written === '+'),
      );
      const command = words.slice(i + 1, end === -1 ? words.length : end);
      yield* started(
        walker,
        stmt,
        command,
        where === 'here' ? cwd : null,
        scope,
        filtered,
      );
      if (end === -1) return;
      i = end;
    }
  } else if (name === 'xargs') {
    const after = unwrap(XARGS, words, 1, written);
    if (after?.kind === 'unknown-option')
      yield { kind: 'unwalked', reason: 'unknown-option', by };
    else if (after?.kind === 'next')
      yield* started(walker, stmt, words.slice(after.at), cwd, scope, filtered);
  } else if (name === 'ssh') {
    const after = unwrap(SSH, words, 1, written);
    if (after?.kind === 'unknown-option') {
      yield { kind: 'unwalked', reason: 'unknown-option', by };
      return;
    }
    if (after?.kind !== 'next') return;
    // ProxyCommand, LocalCommand and KnownHostsCommand run on this machine, through the
    // user's shell, read as bash (ssh_config(5)); RemoteCommand is the script of the host
    // when no command words follow. A config file -F names may hold any of them.
    let remoteCommand: string | null | undefined;
    for (const { name: option, value } of after.options) {
      if (option === '-F' && value !== 'none') {
        yield { kind: 'unwalked', reason: 'unknown-text', by };
        continue;
      }
      if (option !== '-o') continue;
      if (value === null) {
        yield { kind: 'unwalked', reason: 'unknown-text', by };
        continue;
      }
      const [, keyword, text] =
        /^(ProxyCommand|LocalCommand|KnownHostsCommand|RemoteCommand)\s*[=\s]\s*(.*)$/is.exec(
          value,
        ) ?? [];
      if (keyword === undefined || text === undefined) continue;
      // ssh keeps the first value of each keyword (readconf.c).
      if (/^RemoteCommand$/i.test(keyword)) {
        remoteCommand ??= text === 'none' ? null : text;
        continue;
      }
      if (text === 'none') continue;
      // $SHELL, which the walk does not name, may be bash under a BASH_ENV or zsh.
      yield { kind: 'unwalked', reason: 'unknown-text', by };
      yield* nested(
        walker,
        text,
        'bash',
        shellStart(walker, by),
        filtered,
        by,
        { sourced: true, allexport: false },
      );
    }
    const remote = {
      ...ELSEWHERE,
      remote: { kind: 'remote', via: 'ssh' },
    } as const;
    const command = words.slice(after.at);
    const script: Fed =
      command.length > 0
        ? fedText(joinedScript(walker, command, scope))
        : typeof remoteCommand === 'string'
          ? { kind: 'text', text: remoteCommand }
          : stdinScript(walker, stmt, scope);
    if (script.kind === 'unknown')
      yield { kind: 'unwalked', reason: 'unknown-text', by };
    else if (script.kind === 'text')
      yield* nested(walker, script.text, 'bash', remote, filtered, by);
  } else if (name === 'watch') {
    // watch joins its words and runs them through `sh -c`, again and again; with -x it
    // runs them as a command of their own.
    const after = unwrap(WATCH, words, 1, written);
    if (after?.kind === 'unknown-option') {
      yield { kind: 'unwalked', reason: 'unknown-option', by };
      return;
    }
    if (after?.kind !== 'next' || after.at >= words.length) return;
    if (after.options.some((option) => option.name === '-x')) {
      yield* started(
        { ...walker, repeated: true },
        stmt,
        words.slice(after.at),
        cwd,
        scope,
        filtered,
      );
      return;
    }
    const script = joinedScript(walker, words.slice(after.at), scope);
    if (script === null) yield { kind: 'unwalked', reason: 'unknown-text', by };
    else
      yield* nested(
        walker,
        script,
        'posix',
        { ...shellStart(walker, by), repeated: true },
        filtered,
        by,
      );
  } else if (name === 'su') {
    // su's -c gives the user's shell a script, and the words after the user are that
    // shell's arguments; a login (-, -l) starts in that user's home. su sets HOME, SHELL,
    // USER and LOGNAME, a login empties the rest, and login.defs may set more: an
    // environment the walk does not know.
    const after = unwrap(SU, words, 1, written);
    if (after?.kind === 'unknown-option') {
      yield { kind: 'unwalked', reason: 'unknown-option', by };
      return;
    }
    if (after?.kind !== 'call' && after?.kind !== 'next') return;
    const start = shellStart(walker, by);
    const user = {
      ...start,
      cwd: moved(start.cwd, after.folders),
      environment: {
        variables: new Map(
          [...start.environment.variables.keys()].map((key) => [key, UNKNOWN]),
        ),
        rest: 'unknown',
      },
    } as const;
    if (after.kind === 'call' && after.script === null)
      yield { kind: 'unwalked', reason: 'unknown-text', by };
    else if (after.kind === 'call' && after.script !== null) {
      // The user's login shell, which the walk does not name, may read a startup file.
      yield { kind: 'unwalked', reason: 'unknown-text', by };
      yield* nested(walker, after.script, 'posix', user, filtered, by, {
        sourced: true,
        allexport: false,
      });
    } else if (after.kind === 'next')
      yield* nestedShell(
        walker,
        stmt,
        [words[0]!, ...words.slice(after.at)],
        'posix',
        user,
        scope,
        filtered,
        by,
        'login',
      );
  } else if (name === 'docker' || name === 'docker-compose') {
    const at = dockerCommand(words.map(({ written }) => written));
    if (at?.kind === 'unknown-option') {
      yield { kind: 'unwalked', reason: 'unknown-option', by };
      return;
    }
    if (at === null) return;
    const inside = words.slice(at.at);
    const found = program(walker, inside, scope);
    const command = found.words.slice(found.at);
    const variant = SHELL_LANGUAGES.get(baseName(command[0]?.written ?? ''));
    const container = {
      ...ELSEWHERE,
      remote: { kind: 'remote', via: 'docker' },
    } as const;
    if (variant !== undefined)
      yield* nestedShell(
        walker,
        stmt,
        command,
        variant,
        container,
        scope,
        filtered,
        by,
      );
    else
      // docker starts any other program with no shell: its words, each quoted, are the
      // script the walk reads in the container. A word whose value the walk does not know
      // is `"$_"` there, a word of unknown value.
      yield* nested(
        walker,
        inside
          .map(({ value }) => (value === null ? '"$_"' : quote(value)))
          .join(' '),
        'bash',
        container,
        filtered,
        by,
      );
  }
}

// A command that find or xargs runs: a simple command of its own, in a child process,
// past the wrappers in front of it.
function* started(
  walker: Walker,
  stmt: Stmt,
  given: readonly Lexeme[],
  cwd: string | null,
  scope: Scope,
  filtered: boolean,
): Generator<Reached, void, undefined> {
  if (given.length === 0) return;
  const child = { ...clone(scope), cwd };
  const found = program(walker, given, child);
  const { words } = found;
  const split = splitCommand(walker, words, found, [], child);
  if (split !== null) {
    const unsplit = simpleCommand(
      walker,
      stmt,
      words,
      found,
      [],
      child,
      filtered,
    );
    yield* reread(walker, split, child, filtered, unsplit);
    return;
  }
  if (found.runs?.kind === 'split' && found.runs.script !== null) {
    const env = simpleCommand(walker, stmt, words, found, [], child, filtered);
    yield* reread(walker, found.runs.script, child, filtered, env);
    return;
  }
  const command = simpleCommand(
    walker,
    stmt,
    words,
    found,
    [],
    child,
    filtered,
  );
  yield command;
  if (command.kind === 'unknown-program') return;
  const configured = configuredRuns(found, command);
  if (configured !== null) {
    yield* runner(walker, stmt, configured, command, child, filtered);
    return;
  }
  yield* runs(walker, stmt, words.slice(found.at), command, child, filtered);
}

const FOLDER_STACK = new Set(['pushd', 'popd']);

function changeFolder(words: readonly Lexeme[], scope: Scope): void {
  const target = words
    .slice(1)
    .find(({ written }) => written !== '--' && !/^-[qsLP]+$/.test(written));
  const folder = target ? target.value : scope.home;
  if (folder === null || folder === '-') scope.cwd = null;
  else if (isAbsolute(folder)) scope.cwd = resolve(folder);
  else scope.cwd = scope.cwd === null ? null : resolve(scope.cwd, folder);
}

// The text a statement writes to stdout when the command says it in full: the heredoc
// or here-string of a bare `cat`, the words of an `echo`, or a `printf` of literal text.
// Null for anything else, which the walk does not know.
function literalOutput(
  walker: Walker,
  stmt: Stmt | null,
  scope: Scope,
): string | null {
  if (stmt?.cmd?.type !== 'CallExpr' || stmt.cmd.args.length === 0) return null;
  const words = lexemes(walker.source, stmt.cmd.args, scope);
  const found = program(walker, words, scope);
  if (found.runs !== null) return null;
  const [name, ...operands] = found.words.slice(found.at);
  if (name?.written === 'cat') {
    const fed = stdinFed(walker.source, stmt, scope);
    return operands.length === 0 && fed.kind === 'text' ? fed.text : null;
  }
  const values = operands.map(({ value }) => value);
  if (!values.every((value) => value !== null)) return null;
  if (name?.written === 'echo')
    // An option such as -e or -n changes what echo writes.
    return values.some((value) => value.startsWith('-'))
      ? null
      : `${values.join(' ')}\n`;
  return name?.written === 'printf' ? printfOutput(values) : null;
}

// Long options of bash and zsh that take the next word as their value.
const SHELL_VALUE_OPTIONS = new Set(['--rcfile', '--init-file', '--emulate']);
// A long option with no value: bash's --norc, --login, --posix, zsh's --no-rcs and
// any zsh option by name, `--option-name` or `+-option-name`.
const LONG_OPTION = /^(?:--|\+-)[A-Za-z][\w-]*$/;

const fedText = (text: string | null): Fed =>
  text === null ? { kind: 'unknown' } : { kind: 'text', text };

// What a shell or ssh with no script of its own reads as its script from stdin: a heredoc,
// a here-string or a file on it, else what the left side of a pipe writes.
function stdinScript(walker: Walker, stmt: Stmt, known: Known): Fed {
  const fed = stdinFed(walker.source, stmt, known);
  if (fed.kind !== 'none' || !walker.piped.has(stmt)) return fed;
  return fedText(walker.piped.get(stmt) ?? null);
}

// `bash -c '<script>'`, and a heredoc, here-string or piped text fed to a shell, run a
// script of their own: it is parsed in that shell's language and walked from `start`. This
// shell fills in the -c word first, so a value with `;` in it changes the script. A
// `login` shell is the user's own (su's), which the walk cannot name: it may run any
// startup file, and its script is read as sh.
function* nestedShell(
  walker: Walker,
  stmt: Stmt,
  words: readonly Lexeme[],
  variant: ShellVariant,
  start: NestedStart,
  known: Known,
  filtered: boolean,
  by: ProgramCommand,
  shell: 'named' | 'login' = 'named',
): Generator<Reached, void, undefined> {
  let runsString = false;
  let readsStdin = false;
  let operand: Lexeme | undefined;
  // The options that change the walk, as `set` and `shopt` lines before the script; an
  // option name the walk does not know may be any, allexport and lastpipe too.
  const sets = new Map<string, string>();
  let allexport = false;
  // zsh emulating sh or ksh reads no zshenv; a word the walk does not know may name zsh.
  let emulation: string | null = 'zsh';
  for (let i = 1; i < words.length; i += 1) {
    const text = words[i]!.value;
    // A word the walk does not know may be any option cluster (-x, -c, -s, -a, --rcfile)
    // or none (an empty word is a script file): the shell may still run the -c word or
    // stdin after it, so the walk reads on past it as options it does not know. After -c
    // it is read as the script, which the walk does not know either.
    if (text === null && !runsString) {
      yield { kind: 'unwalked', reason: 'unknown-option', by };
      sets.set(
        `unknown ${i}`,
        variant === 'bash' || variant === 'posix'
          ? 'set -o "$_"; shopt -s "$_"'
          : 'set -o "$_"',
      );
      allexport = true;
      readsStdin = true;
      emulation = null;
      continue;
    }
    if (text === null) {
      operand = words[i];
      break;
    }
    // `--` and `-` end the options.
    if (text === '--' || text === '-') {
      operand = words[i + 1];
      break;
    }
    if (SHELL_VALUE_OPTIONS.has(text)) {
      if (text === '--emulate') emulation = words[i + 1]?.value ?? null;
      i += 1;
      continue;
    }
    if (LONG_OPTION.test(text)) continue;
    if (/^[-+][A-Za-z]+$/.test(text)) {
      const on = text.startsWith('-');
      if (on && text.includes('c')) runsString = true;
      if (on && text.includes('s')) readsStdin = true;
      if (on && text.includes('a')) {
        sets.set('allexport', 'set -a');
        allexport = true;
      }
      // -o and -O take an option name, one word each.
      const takes = text.match(/[oO]/g) ?? [];
      takes.forEach((option, k) => {
        const word = words[i + 1 + k];
        if (!on || word === undefined) return;
        const name = word.value;
        if (name === null) {
          sets.set(
            `${option} ${i + 1 + k}`,
            `${option === 'O' ? 'shopt -s' : 'set -o'} "$_"`,
          );
          if (option === 'o') allexport = true;
        } else if (option === 'O' && name === 'lastpipe')
          sets.set(name, 'shopt -s lastpipe');
        else if (
          option === 'o' &&
          (name === 'pipefail' || name === 'allexport')
        ) {
          sets.set(name, `set -o ${name}`);
          if (name === 'allexport') allexport = true;
        }
      });
      i += takes.length;
      continue;
    }
    operand = words[i];
    break;
  }
  if (runsString) {
    if (operand === undefined) return;
    const fields = wordFields(
      walker.source,
      operand.node,
      known,
      walker.variant,
    );
    if (fields === null) {
      yield { kind: 'unwalked', reason: 'unknown-text', by };
      return;
    }
    const [script] = fields;
    if (script === undefined) return;
    const sourced =
      shell === 'login' ||
      readsStartupFile(variant, start.environment, emulation);
    if (sourced) yield { kind: 'unwalked', reason: 'unknown-text', by };
    // The options hold before the string runs, as first `set` and `shopt` lines do.
    yield* nested(
      walker,
      [...sets.values(), script].join('\n'),
      variant,
      { ...start, oneRead: variant === 'zsh' },
      filtered,
      by,
      { sourced, allexport },
    );
    return;
  }
  // Without -c or -s the first operand is a script file: stdin is its data. With -s the
  // operands are positional parameters and stdin is the script.
  if (operand !== undefined && !readsStdin) return;
  // A heredoc, here-string or file on the shell replaces the pipe as its stdin.
  const script = stdinScript(walker, stmt, known);
  if (script.kind === 'unknown')
    yield { kind: 'unwalked', reason: 'unknown-text', by };
  else if (script.kind === 'text') {
    const sourced =
      shell === 'login' ||
      readsStartupFile(variant, start.environment, emulation);
    if (sourced) yield { kind: 'unwalked', reason: 'unknown-text', by };
    yield* nested(
      walker,
      [...sets.values(), script.text].join('\n'),
      variant,
      start,
      filtered,
      by,
      { sourced, allexport },
    );
  }
}

// Whether a shell runs a file the walk does not read before its script. bash with no
// terminal runs the file its environment's BASH_ENV names, after expanding it (`$(…)` runs
// too), where BASH_ENV may be set to a text that is not empty (bash 5.3); sh, bash in POSIX
// mode, reads none. zsh reads /etc/zshenv, which -f and NO_RCS do not stop, then
// $ZDOTDIR/.zshenv, unless it emulates sh or ksh (zsh 5.9.1).
function readsStartupFile(
  variant: ShellVariant,
  environment: Environment,
  emulation: string | null,
): boolean {
  if (variant === 'zsh') return emulation !== 'sh' && emulation !== 'ksh';
  if (variant !== 'bash') return false;
  const value = environment.variables.get('BASH_ENV');
  if (value === undefined) return environment.rest === 'unknown';
  return value.kind !== 'set' || value.value !== '';
}
