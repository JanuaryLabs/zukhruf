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
  type IfClause,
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
  type Ready,
  type Scope,
  type Shadowed,
  clone,
  join,
  startScope,
} from './scope.ts';
import type { ShellParser } from './shell-parser.ts';
import type { ShellVariant } from './shell-variant.ts';
import {
  DECIMAL,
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
  scope.arrays.delete(variable);
  scope.written.add(variable);
}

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

// A write to a variable the walk cannot name: any variable may hold anything after it.
function forgetAll(scope: Scope): void {
  for (const name of scope.vars.keys()) {
    scope.vars.set(name, null);
    scope.written.add(name);
  }
  scope.arrays.clear();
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

// The exported variables, with their values (null when the walk does not know one).
function exportedEnvironment(scope: Scope): Map<string, string | null> {
  return new Map([...scope.vars].filter(([name]) => scope.exported.has(name)));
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
    startScope(start.cwd, start.home, start.environment),
    {
      parser,
      depth: 0,
      filtered: false,
      remote: null,
      repeated: false,
      rereads: 0,
      outer: null,
      oneRead: false,
    },
  );
}

function localPlace(
  cwd: string | null,
  environment: ReadonlyMap<string, string | null>,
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
        // zsh runs the last command of a pipe in this shell: `echo git | read x` sets x.
        if (walker.variant === 'zsh')
          return yield* framed(walker, { kind: 'binary', cmd, side: 'y' }, () =>
            statement(walker, cmd.y, scope, filtered),
          );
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
    case 'WhileClause': {
      // The condition runs, and the body after it on the paths where it passes (fails, for
      // `until`); the others leave the loop. A `continue` in it tries it again.
      const status = yield* within(walker, inLoop(walker), () =>
        condition(walker, cmd.cond, scope, filtered),
      );
      const checked = rounded(status.jumped);
      const [runs, stops] = cmd.until
        ? [status.failed, status.passed]
        : [status.passed, status.failed];
      const out = falling(checked.out, join(stops, checked.again));
      const entry = join(runs, checked.again);
      if (entry === undefined) return out;
      const body = yield* round(walker, clone(entry), (at) =>
        statements(walker, cmd.do, at, filtered),
      );
      return falling(merge(out, body.out), body.again);
    }
    case 'ForClause': {
      yield* substitutions(walker, stmt, cmd.loop, scope);
      const loop = loopValues(walker, cmd, scope);
      if (loop === null || loop.values === null) {
        const names = loop?.names ?? [];
        return yield* mayRepeat(walker, scope, (at) => {
          for (const name of names) forget(at, name);
          return statements(walker, cmd.do, at, filtered);
        });
      }
      // A list the walk knows runs the body once for each of its fields, in order.
      const ends: Ends = new Map();
      let at: Scope | undefined = scope;
      for (const value of loop.values) {
        if (at === undefined) return ends;
        for (const name of loop.names) setVariable(at, name, value);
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
      shadow(
        scope,
        [cmd.name, ...cmd.names].flatMap((name) => (name ? [name.value] : [])),
      );
      if (changesFolder(walker, cmd.body, scope))
        for (const name of [cmd.name, ...cmd.names])
          if (name) scope.movers.add(name.value);
      // The body runs when the function is called: it is read as written, where it stands.
      // An alias it defines counts in this shell once the function is called.
      const body = clone(scope);
      body.written.clear();
      const end = joined(
        yield* within(walker, { loops: 0, function: true }, () =>
          statement(walker, cmd.body, body, filtered),
        ),
      );
      if (end === undefined) return next(scope);
      const defined = new Map(
        [...end.aliases]
          .filter(([name, alias]) => scope.aliases.get(name) !== alias)
          .map(([name, alias]) => [name, alias.text]),
      );
      for (const name of [cmd.name, ...cmd.names])
        if (name)
          if (defined.size > 0) scope.definers.set(name.value, defined);
          else scope.definers.delete(name.value);
      // An EXIT trap it sets runs as the shell exits once the function is called, and a
      // builtin it shadows is shadowed.
      for (const trap of end.exit) scope.exit.add(trap);
      shadow(scope, end.shadowed);
      const writes = new Map(
        [...end.written].map((name) => [name, end.exported.has(name)]),
      );
      for (const name of [cmd.name, ...cmd.names])
        if (name)
          if (writes.size > 0) scope.setters.set(name.value, writes);
          else scope.setters.delete(name.value);
      return next(scope);
    }
    case 'DeclClause':
      yield* substitutions(walker, stmt, cmd.args, scope);
      // `-i` and `+i` count for the values the clause assigns.
      setIntegers(walker, cmd, scope);
      if (declares(walker, cmd, scope, /^-\w*n/))
        defineNamerefs(walker, cmd, scope);
      else {
        for (const assign of cmd.args)
          if (!assign.naked) assignVariable(walker, assign, scope);
        // `+n` takes the nameref back after the clause writes through it.
        if (declares(walker, cmd, scope, /^\+\w*n/)) dropNamerefs(cmd, scope);
      }
      exportVariables(walker, cmd, scope);
      return next(scope);
    case 'ArithmCmd': {
      // A write a value hides may come after an assignment the text shows, and change it.
      const hidden = hidesWrites(walker, [cmd.x], scope);
      yield* substitutions(walker, stmt, cmd, scope);
      if (!hidden) arithmeticAssignments(walker, [cmd.x], scope);
      return next(scope);
    }
    case 'LetClause': {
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

// A loop whose body runs a number of times the walk does not know: the paths that skip it
// meet the ones through one pass; a second pass is not walked (#8791).
function* mayRepeat(
  walker: Walker,
  scope: Scope,
  steps: (at: Scope) => Generator<Reached, Ends, undefined>,
): Generator<Reached, Ends, undefined> {
  const pass = yield* round(walker, clone(scope), steps);
  return falling(merge(pass.out, next(scope)), pass.again);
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
  scope.written.add(name);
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
function setIntegers(walker: Walker, cmd: DeclClause, scope: Scope): void {
  const gives = declares(walker, cmd, scope, /^-\w*i/);
  if (!gives && !declares(walker, cmd, scope, /^\+\w*i/)) return;
  for (const { name } of cmd.args) {
    const variable = name === null ? null : target(scope, name.value);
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
    scope.namerefs.delete(name.value);
    scope.arrays.delete(name.value);
    scope.written.add(name.value);
  }
}

// `declare -n r=x` makes r a nameref of x: a write to r writes x, and `$r` reads x, which
// the walk leaves unknown. A nameref with no value, or one the walk does not know, names a
// variable the walk does not know.
function defineNamerefs(walker: Walker, cmd: DeclClause, scope: Scope): void {
  for (const { name, value, naked } of cmd.args) {
    if (name === null) continue;
    const named =
      naked || value === null ? null : wordValue(walker.source, value, scope);
    scope.namerefs.set(
      name.value,
      named !== null && /^[A-Za-z_]\w*$/.test(named) ? named : null,
    );
    scope.vars.set(name.value, null);
    scope.arrays.delete(name.value);
    scope.written.add(name.value);
  }
}

// `export NAME[=value]` and `declare -x` (or `typeset -x`) give NAME to the commands
// this shell runs, or the variable a nameref NAME names.
function exportVariables(walker: Walker, cmd: DeclClause, scope: Scope): void {
  const flags = declFlags(walker, cmd, scope);
  const variant = cmd.variant?.value;
  const declares = variant === 'declare' || variant === 'typeset';
  const exports =
    variant === 'export' ||
    (declares && flags.some((flag) => /^[-+]\w*x/.test(flag)));
  if (!exports) return;
  // `export -n`, and `declare +x` or `typeset +x`, take the export back.
  const unexport =
    (variant === 'export' && flags.some((flag) => /^-\w*n/.test(flag))) ||
    (declares && flags.some((flag) => /^\+\w*x/.test(flag)));
  for (const { name } of cmd.args) {
    const variable = name === null ? null : target(scope, name.value);
    if (variable === null) continue;
    if (unexport) scope.exported.delete(variable);
    else scope.exported.add(variable);
  }
}

// A word before a program: its text, and its value when the walk knows it.
interface PrefixWord {
  readonly text: string;
  readonly value: string | null;
}

const ENV_VALUE_FLAGS = 'CPSa';
// env's long options that take the next word as their value when no `=` follows.
const ENV_LONG_VALUES = new Set(['--chdir', '--split-string', '--argv0']);

// The environment a program starts with: `base`, then the words in front of it, its own
// assignments (`NAME=value cmd`) and each env wrapper: -i, --ignore-environment or `-`
// empty it, -u NAME and --unset[=]NAME drop NAME, and its NAME=value operands set NAME.
function processEnvironment(
  base: ReadonlyMap<string, string | null>,
  words: readonly PrefixWord[],
): Map<string, string | null> {
  const environment = new Map(base);
  const assign = ({ text, value }: PrefixWord) => {
    const name = /^([A-Za-z_]\w*)=/.exec(text)?.[1];
    if (name === undefined) return false;
    environment.set(name, value === null ? null : value.slice(name.length + 1));
    return true;
  };
  for (let i = 0; i < words.length; i += 1) {
    if (assign(words[i]!)) continue;
    if (baseName(words[i]!.text) !== 'env') continue;
    for (i += 1; i < words.length; i += 1) {
      const text = words[i]!.text;
      if (text === '--') break;
      if (text === '-' || text === '--ignore-environment') environment.clear();
      else if (text === '--unset')
        environment.delete(words[(i += 1)]?.text ?? '');
      else if (text.startsWith('--unset='))
        environment.delete(text.slice('--unset='.length));
      else if (text.startsWith('--')) {
        if (ENV_LONG_VALUES.has(text)) i += 1;
      } else if (/^-[^-]/.test(text)) {
        for (let k = 1; k < text.length; k += 1) {
          const flag = text[k]!;
          if (flag === 'i') environment.clear();
          else if (flag === 'u' || ENV_VALUE_FLAGS.includes(flag)) {
            const value =
              k === text.length - 1
                ? (words[(i += 1)]?.text ?? '')
                : text.slice(k + 1);
            if (flag === 'u') environment.delete(value);
            break;
          }
        }
      } else if (!assign(words[i]!)) {
        i -= 1;
        break;
      }
    }
  }
  return environment;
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

// A wrapper the walk took off: its name and the range of its own words.
interface Taken {
  readonly name: string;
  readonly from: number;
  readonly to: number;
}

// What a script runs besides the program: env -S's string, read again in this shell (null
// when the walk does not know it); the script that a runner's -c gives sh (null when the
// walk does not know it); or the words after an option that the wrapper's synopsis does
// not have, which the walk cannot read.
type Runs =
  | { readonly kind: 'split'; readonly script: string | null }
  | { readonly kind: 'sh'; readonly script: string | null }
  | { readonly kind: 'unknown-option' };

// The program word of a simple command, past wrappers such as sudo, env and timeout, or
// past only the precommands that keep a builtin in this shell (command, builtin, noglob,
// time), with the folder that env -C, sudo -D or pnpm -C gives it. `timed` says a `time`
// keyword holds the statement, whose words begin with time's options.
interface Found {
  readonly at: number;
  readonly wrappers: readonly Taken[];
  readonly cwd: string | null;
  readonly runs: Runs | null;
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
  words: readonly Lexeme[],
  scope: Known,
  table: typeof WRAPPERS = WRAPPERS,
  timed = false,
): Found {
  const written = (i: number) => nodeText(walker.source, words[i]!.node);
  const wrappers: Taken[] = [];
  let at = 0;
  let cwd = scope.cwd;
  if (timed) {
    const options = unwrap(TIME, words, 0, written);
    if (options?.kind === 'next' && options.at < words.length) {
      wrappers.push({ name: 'time', from: 0, to: options.at });
      at = options.at;
    }
  }
  for (;;) {
    const name = baseName(words[at]!.written);
    const wrapper = table.get(name);
    if (wrapper === undefined || (name !== words[at]!.written && !wrapper.path))
      break;
    const next = unwrap(wrapper, words, at + 1, written);
    if (next === null) break;
    if (next.kind === 'unknown-option')
      return { at, wrappers, cwd, runs: { kind: 'unknown-option' } };
    if (next.kind === 'split')
      return {
        at,
        wrappers,
        cwd,
        runs: {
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
        },
      };
    if (next.kind === 'call')
      return {
        at,
        wrappers,
        cwd: moved(cwd, next.folders),
        runs: { kind: 'sh', script: next.script },
      };
    if (next.kind === 'shell')
      return {
        at,
        wrappers,
        cwd: moved(cwd, next.folders),
        runs: {
          kind: 'sh',
          script:
            next.at < words.length
              ? joinedScript(walker, words.slice(next.at), scope)
              : null,
        },
      };
    // A wrapper with no command after it runs on its own: it is the program.
    if (next.at >= words.length) break;
    cwd = moved(cwd, next.folders);
    wrappers.push({ name, from: at + 1, to: next.at });
    at = next.at;
  }
  return { at, wrappers, cwd, runs: null };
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
  const environment = processEnvironment(exportedEnvironment(scope), [
    ...assigns.map((assign) => {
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
    ...words.slice(0, found.at).map(({ node, value }) => ({
      text: value ?? scriptText(walker.source, node),
      value,
    })),
  ]);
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

// The command as text again when field splitting changes a word up to its program word
// (`x="rm -rf"; $x /`): that word becomes its fields, quoted, and every other word and
// assignment stays as written. Null when no word changes.
function splitCommand(
  walker: Walker,
  words: readonly Lexeme[],
  found: Found,
  assigns: readonly Assign[],
  scope: Known,
): string | null {
  const written = (node: Assign | SyntaxWord) => nodeText(walker.source, node);
  let split = false;
  const head = words.slice(0, found.at + 1).map((lexeme) => {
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
        ...words.slice(found.at + 1).map(({ node }) => written(node)),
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
    { at: 0, wrappers: [], cwd: scope.cwd, runs: null },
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
  const alias = expanded.aliases.get(respelled.name)!;
  expanded.aliases.delete(respelled.name);
  let read: Ends;
  if (respelled.command !== null)
    read = yield* reread(walker, respelled.command, expanded, filtered, by);
  else {
    yield by.kind === 'program'
      ? { kind: 'unwalked', reason: 'unknown-text', by }
      : by;
    shadow(expanded, 'every');
    read = next(expanded);
  }
  for (const end of read.values())
    if (!end.aliases.has(respelled.name))
      end.aliases.set(respelled.name, alias);
  return merge(written, read);
}

// A call of the program its words name, past the wrappers in front of it.
function* programCall(
  walker: Walker,
  stmt: Stmt,
  words: readonly Lexeme[],
  assigns: readonly Assign[],
  scope: Scope,
  filtered: boolean,
): Generator<Reached, Ends, undefined> {
  const timed = walker.timed.has(stmt);
  const found = program(walker, words, scope, WRAPPERS, timed);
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
  if (command.kind === 'unknown-program') return next(scope);
  if (found.runs !== null) {
    yield* runner(walker, found.runs, command, filtered);
    return next(scope);
  }
  // A program such as nohup or timeout runs a builtin in a child process: this shell
  // stays in its folder.
  const kept = program(walker, words, scope, SHELL_PRECOMMANDS, timed);
  const builtin = words.slice(kept.at);
  const name = builtin[0]?.written ?? '';
  const edges = jumps(walker, builtin) ?? [];
  // A function or a builtin turned off may run for the name instead, and its path runs on.
  if (edges.length > 0 && !isShadowed(scope.shadowed, name))
    return new Map(
      edges.map((edge, i) => [edge, i === 0 ? scope : clone(scope)]),
    );
  const jumped: Ends = new Map(edges.map((edge) => [edge, clone(scope)]));
  for (const [alias, text] of scope.definers.get(name) ?? [])
    scope.aliases.set(alias, { text, ready: readyNow(walker) });
  // A function's body runs in this shell: what it writes the walk cannot know here, as it
  // read the body where the function was declared.
  for (const [variable, exported] of scope.setters.get(name) ?? []) {
    forget(scope, variable);
    if (exported) scope.exported.add(variable);
  }
  if (name === 'cd') changeFolder(builtin, scope);
  // `unset NAME` removes the variable and ends what an export gave the commands after it;
  // -f names a function. An unset IFS splits as the default one does.
  else if (
    name === 'unset' &&
    !builtin.some(({ written }) => /^-\w*f/.test(written))
  )
    for (const { written, value } of builtin.slice(1)) {
      // `unset 'a[i]'` removes one element, at an index bash evaluates as arithmetic.
      const element = elementName(value);
      if (element !== null) {
        if (!holdsNoWrite(scope, element.index)) forgetAll(scope);
        forgetNumber(scope, element.name);
        continue;
      }
      // A nameref's unset removes the variable it names, and its attributes.
      const variable = target(scope, written);
      if (variable === null) {
        forgetAll(scope);
        continue;
      }
      scope.vars.delete(variable);
      scope.arrays.delete(variable);
      scope.exported.delete(variable);
      scope.integers.delete(variable);
      scope.written.add(variable);
    }
  else if (WRITERS.has(name)) writeVariables(walker, stmt, builtin, scope);
  // pushd and popd go where the stack says, and a function that changes the folder
  // leaves the caller in it.
  else if (FOLDER_STACK.has(name) || scope.movers.has(name)) scope.cwd = null;
  else if (name === 'alias') defineAliases(walker, builtin, scope);
  // `enable -n NAME` turns a builtin off, and `enable -f FILE NAME` loads one.
  else if (name === 'enable')
    shadow(
      scope,
      builtin.slice(1).every(({ value }) => value !== null)
        ? builtin.slice(1).map(({ value }) => value!)
        : 'every',
    );
  // A script the walk does not read runs in this shell.
  else if (name === 'source' || name === '.') shadow(scope, 'every');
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
    shadow(scope, 'every');
    return next(scope);
  }
  yield* runs(walker, stmt, words.slice(found.at), command, scope, filtered);
  return merge(jumped, next(scope));
}

// Whether a word may run something other than the builtin `name` (see Shadowed).
const isShadowed = (shadowed: Shadowed, name: string): boolean =>
  shadowed === 'every' || shadowed.has(name);

// A function or a builtin turned off now runs for each of `names`.
function shadow(scope: Scope, names: Iterable<string> | 'every'): void {
  scope.shadowed =
    names === 'every' || scope.shadowed === 'every'
      ? 'every'
      : scope.shadowed.union(new Set(names));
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
function* runner(
  walker: Walker,
  runs: Runs,
  by: ProgramCommand,
  filtered: boolean,
): Generator<Reached, void, undefined> {
  if (runs.kind === 'unknown-option') {
    yield { kind: 'unwalked', reason: 'unknown-option', by };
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
    !scope.vars.has('IFS') &&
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
    const definition = /^([^=\s/$`'"]+)=(.*)$/s.exec(value ?? '');
    if (definition)
      scope.aliases.set(definition[1]!, {
        text: definition[2]!,
        ready: readyNow(walker),
      });
  }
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
    shadow(scope, 'every');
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
    const alias = scope.aliases.get(part.value);
    return alias !== undefined && isReady(walker, alias.ready)
      ? { name: part.value, text: alias.text }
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
    shadow(scope, 'every');
    return next(scope);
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
    },
  );
}

interface NestedStart {
  readonly cwd: string | null;
  readonly environment: ReadonlyMap<string, string | null>;
  readonly home: string | null;
  readonly remote: RemotePlace | null;
  readonly repeated: boolean;
  readonly oneRead: boolean;
}

// Another machine's shell starts with nothing of this one: no folder the walk knows, none
// of its variables and no home the host knows.
const ELSEWHERE = {
  cwd: null,
  home: null,
  environment: new Map<string, string | null>(),
  repeated: false,
  oneRead: false,
} as const;

// Walks the script that a shell started by `by` runs, from `start`.
function* nested(
  walker: Walker,
  script: string,
  variant: ShellVariant,
  start: NestedStart,
  filtered: boolean,
  by: ProgramCommand,
): Generator<Reached, void, undefined> {
  if (walker.depth >= NESTED_DEPTH) {
    yield { kind: 'unwalked', reason: 'depth', by };
    return;
  }
  yield* walkScript(
    walker.parser.parse(script, variant).file,
    script,
    variant,
    startScope(start.cwd, start.home, start.environment),
    {
      parser: walker.parser,
      depth: walker.depth + 1,
      filtered,
      remote: start.remote,
      repeated: walker.repeated || start.repeated,
      rereads: 0,
      outer: null,
      oneRead: start.oneRead,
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
    // user's shell, read as bash (ssh_config(5)).
    for (const [option, value] of after.options) {
      if (option !== '-o') continue;
      if (value === null) {
        yield { kind: 'unwalked', reason: 'unknown-text', by };
        continue;
      }
      const local =
        /^(?:ProxyCommand|LocalCommand|KnownHostsCommand)\s*[=\s]\s*(.*)$/is.exec(
          value,
        )?.[1];
      if (local !== undefined && local !== 'none')
        yield* nested(
          walker,
          local,
          'bash',
          shellStart(walker, by),
          filtered,
          by,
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
        : stdinScript(walker, stmt, scope);
    if (script.kind === 'unknown')
      yield { kind: 'unwalked', reason: 'unknown-text', by };
    else if (script.kind === 'text')
      yield* nested(walker, script.text, 'bash', remote, filtered, by);
  } else if (name === 'watch') {
    // watch joins its words and runs them through `sh -c`, again and again.
    const after = unwrap(WATCH, words, 1, written);
    if (after?.kind === 'unknown-option') {
      yield { kind: 'unwalked', reason: 'unknown-option', by };
      return;
    }
    if (after?.kind !== 'next' || after.at >= words.length) return;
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
    // su's -c gives the user's shell a script; a login (-, -l) starts in that user's home.
    const after = unwrap(SU, words, 1, written);
    if (after?.kind === 'unknown-option')
      yield { kind: 'unwalked', reason: 'unknown-option', by };
    else if (after?.kind === 'call' && after.script === null)
      yield { kind: 'unwalked', reason: 'unknown-text', by };
    else if (after?.kind === 'call' && after.script !== null) {
      const login = words.some(({ written }) =>
        ['-', '-l', '--login'].includes(written),
      );
      const start = shellStart(walker, by);
      yield* nested(
        walker,
        after.script,
        'posix',
        login ? { ...start, cwd: null } : start,
        filtered,
        by,
      );
    }
  } else if (name === 'docker' || name === 'docker-compose') {
    const at = dockerCommand(words.map(({ written }) => written));
    if (at?.kind === 'unknown-option') {
      yield { kind: 'unwalked', reason: 'unknown-option', by };
      return;
    }
    if (at === null) return;
    const inside = words.slice(at.at);
    const found = program(walker, inside, scope);
    const command = inside.slice(found.at);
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
  words: readonly Lexeme[],
  cwd: string | null,
  scope: Scope,
  filtered: boolean,
): Generator<Reached, void, undefined> {
  if (words.length === 0) return;
  const child = { ...clone(scope), cwd };
  const found = program(walker, words, child);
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
  if (found.runs !== null) {
    yield* runner(walker, found.runs, command, filtered);
    return;
  }
  yield* runs(walker, stmt, words.slice(found.at), command, child, filtered);
}

const FOLDER_STACK = new Set(['pushd', 'popd']);

// Whether a function body runs a cd, pushd or popd, or calls a function that does.
function changesFolder(
  walker: Walker,
  body: Stmt | null,
  scope: Scope,
): boolean {
  let changes = false;
  const known: Known = { cwd: null, home: scope.home, vars: new Map() };
  walk(body, (child: Node) => {
    if (changes) return false;
    if (child.type !== 'CallExpr' || child.args.length === 0) return;
    const words = lexemes(walker.source, child.args, known);
    const found = program(walker, words, known);
    const name = found.runs === null ? (words[found.at]?.written ?? '') : '';
    changes = name === 'cd' || FOLDER_STACK.has(name) || scope.movers.has(name);
    return;
  });
  return changes;
}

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
  const [name, ...operands] = words.slice(found.at);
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
// shell fills in the -c word first, so a value with `;` in it changes the script.
function* nestedShell(
  walker: Walker,
  stmt: Stmt,
  words: readonly Lexeme[],
  variant: ShellVariant,
  start: NestedStart,
  known: Known,
  filtered: boolean,
  by: ProgramCommand,
): Generator<Reached, void, undefined> {
  let runsString = false;
  let readsStdin = false;
  let pipefail = false;
  let operand: Lexeme | undefined;
  for (let i = 1; i < words.length; i += 1) {
    const text = words[i]!.written;
    // `--` and `-` end the options.
    if (text === '--' || text === '-') {
      operand = words[i + 1];
      break;
    }
    if (SHELL_VALUE_OPTIONS.has(text)) {
      i += 1;
      continue;
    }
    if (LONG_OPTION.test(text)) continue;
    if (/^[-+][A-Za-z]+$/.test(text)) {
      if (text.startsWith('-') && text.includes('c')) runsString = true;
      if (text.startsWith('-') && text.includes('s')) readsStdin = true;
      // -o and -O take an option name, one word each.
      const names = words
        .slice(i + 1, i + 1 + (text.match(/[oO]/g)?.length ?? 0))
        .map((word) => word.written);
      if (text.startsWith('-') && names.includes('pipefail')) pipefail = true;
      i += names.length;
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
    // The option sets pipefail before the string runs, as a first `set` line does.
    yield* nested(
      walker,
      pipefail ? `set -o pipefail\n${script}` : script,
      variant,
      { ...start, oneRead: variant === 'zsh' },
      filtered,
      by,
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
  else if (script.kind === 'text')
    yield* nested(walker, script.text, variant, start, filtered, by);
}
