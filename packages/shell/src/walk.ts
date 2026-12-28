import { isAbsolute, resolve } from 'node:path/posix';

import {
  type ArithmExpr,
  type Assign,
  BinAritOperator,
  BinCmdOperator,
  BinTestOperator,
  type BinaryCmd,
  type CallExpr,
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
  RedirOperator,
  type Redirect,
  type Stmt,
  type Word as SyntaxWord,
  UnAritOperator,
  UnTestOperator,
  walk,
} from 'sh-syntax/sync';

import { conditionalStatus, testStatus } from './conditional.ts';
import { declare, posixDeclaration, saveOptions } from './declarations.ts';
import {
  MAYBE_UNSET,
  UNKNOWN,
  UNSET_VALUE,
  exportedEnvironment,
  localPlace,
  passMaintained,
  textValue,
} from './environment.ts';
import { type FolderCommand, cd, unknownMove } from './folder.ts';
import { returned } from './frames.ts';
import { MASK, readOptions } from './getopt.ts';
import { ENV as ENV_OPTIONS } from './grammars.generated.ts';
import { movedExport } from './maintained.ts';
import {
  NPM_LOAD,
  type NpmLoad,
  type NpmParser,
  PROGRAM_KEYS,
} from './npm-exec.ts';
import { nth } from './nth.ts';
import {
  type ArraySet,
  type ShellFlags,
  type Starts,
  arraySet,
  emulateCommand,
  setCommand,
  shellFlags,
  shoptCommand,
} from './option-commands.ts';
import {
  type ShellOptions,
  flagged,
  forgetOptions,
  isBashOptions,
  sameOptions,
  startOptions,
  substituted,
} from './options.ts';
import type {
  Assignment,
  Environment,
  EnvironmentValue,
  PathFrame,
  ProgramCommand,
  Redirection,
  RemotePlace,
  Script,
  ScriptSource,
  Start,
  UnknownProgramCommand,
  Word,
  Wrapped,
} from './reached.ts';
import {
  type Declaration,
  type Frame,
  type Scope,
  type Shadowed,
  type ShellFunction,
  clone,
  exportedName,
  join,
  same,
  startScope,
} from './scope.ts';
import type { ShellParser } from './shell-parser.ts';
import { ShellSyntaxError } from './shell-syntax-error.ts';
import type { ShellVariant } from './shell-variant.ts';
import { splitString } from './split-string.ts';
import { unread, unreadEnds, unreadFrom } from './unread.ts';
import {
  type KeptPrefix,
  assignElements,
  assignVariable,
  elementName,
  exportVariable,
  exportWritten,
  forget,
  forgetAll,
  forgetNumber,
  holdsNoWrite,
  keepPrefix,
  posixFollows,
  setShellOptions,
  setVariable,
  target,
  unexportVariable,
} from './variable-writes.ts';
import { type Variable, joinVariable, sameVariable } from './variables.ts';
import {
  type Edge,
  type Ends,
  type HostFiles,
  type LoopMemo,
  type NpmSlot,
  OUTSIDE,
  type Reach,
  type Steps,
  type Walker,
  add,
  falling,
  isReady,
  joined,
  merge,
  next,
  readyNow,
  take,
} from './walker.ts';
import {
  DECIMAL,
  DEFAULT_IFS,
  type Fed,
  type FedText,
  type Known,
  type Positional,
  argumentFields,
  arithmValue,
  assignedWord,
  commandWords,
  knownFields,
  maskedText,
  nodeText,
  positionalFrom,
  scriptText,
  stdinFed,
  stdinText,
  stdoutToFile,
  toWord,
  unescapeAnsiC,
  valueWord,
  wordFields,
  wordValue,
} from './words.ts';
import {
  type DockerStart,
  type EnvironmentEdit,
  FIND_RUNS,
  type Lexeme,
  SHELL_PRECOMMANDS,
  SSH,
  SU,
  TIME_KEYWORD,
  type Unwrapped,
  WATCH,
  WRAPPERS,
  XARGS,
  baseName,
  dockerCommand,
  npmRunner,
  onPath,
  programOptions,
  unwrap,
} from './wrappers.ts';

// The EXIT traps a shell may run as it exits, from the scope it may end with.
function* atExit(walker: Walker, scope: Scope | undefined): Steps<void> {
  if (scope === undefined) return;
  for (const { action, by, filtered, in: set } of scope.exit)
    yield* reread(
      walker,
      action,
      { kind: 'trap', in: set },
      clone(scope),
      filtered,
      by,
    );
}

// A nested shell runs a script that may start a shell again; past this depth the walk
// yields an UnwalkedScript, as it does past as many scripts that eval or an alias makes, one
// in another, and past as many -S that env reads in turn.
const NESTED_DEPTH = 4;
// fish is read as bash: a fish script that mvdan/sh cannot parse throws ShellSyntaxError.
const SHELL_LANGUAGES = new Map<string, ShellVariant>([
  ['bash', 'bash'],
  ['sh', 'posix'],
  ['dash', 'posix'],
  ['ash', 'posix'],
  ['zsh', 'zsh'],
  ['fish', 'bash'],
]);
// The shells whose language the walk does not read: the login shells of nixpkgs (a
// package with passthru.shellPath, which NixOS writes to /etc/shells), less those that
// run no script (git-shell, scponly, nologin), and the shells ShellCheck names (Data.hs
// shellForExecutable, Parser.hs badShells), less those of SHELL_LANGUAGES; the names
// that start bash, ksh and zsh restricted (rbash, rksh, rzsh), whose cd and output
// redirections fail, which the walk does not model; and BusyBox's hush. Any other name is
// a program as any other.
const UNREAD_SHELLS = new Set([
  'brush',
  'csh',
  'elvish',
  'es',
  'hush',
  'ion',
  'ksh',
  'ksh88',
  'ksh93',
  'loksh',
  'mksh',
  'mrsh',
  'murex',
  'nsh',
  'nu',
  'oh',
  'oksh',
  'osh',
  'pwsh',
  'rbash',
  'rc',
  'rksh',
  'rush',
  'rzsh',
  'sush',
  'tcsh',
  'xonsh',
  'yash',
  'ysh',
]);

interface ScriptStart {
  readonly source: ScriptSource;
  readonly parser: ShellParser;
  readonly files: HostFiles | null;
  readonly npm: NpmSlot;
  readonly interactive: boolean | null;
  readonly depth: number;
  readonly filtered: boolean;
  readonly remote: RemotePlace | null;
  readonly unseenLayer: boolean;
  readonly repeated: boolean;
  readonly rewritten: boolean;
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
): Steps<void> {
  yield* walkScript(
    file,
    text,
    startScope(start.cwd, start.environment, variant, null),
    {
      source: { kind: 'line' },
      parser,
      files:
        start.read === undefined
          ? null
          : { read: start.read, trees: new Map() },
      npm: { parser: null },
      // The host runs the line in a shell with no terminal.
      interactive: false,
      depth: 0,
      filtered: false,
      remote: null,
      unseenLayer: false,
      repeated: false,
      rewritten: false,
      rereads: 0,
      outer: null,
      oneRead: false,
      calls: 0,
      silent: false,
      memo: null,
    },
  );
}

function* walkScript(
  file: File,
  text: string,
  scope: Scope,
  {
    source: scriptSource,
    parser,
    files,
    npm,
    interactive,
    depth,
    filtered,
    remote,
    unseenLayer,
    repeated,
    rewritten,
    rereads,
    outer,
    oneRead,
    calls,
    silent,
    memo,
  }: ScriptStart,
): Steps<Ends> {
  const source = Buffer.from(text);
  const { variant } = scope.options;
  const known: Known = {
    cwd: scope.cwd,
    variables: scope.variables.clone(),
    positional: scope.positional,
    options: scope.options,
  };
  const script: Script = {
    kind: 'script',
    stmts: file.stmts,
    text,
    variant,
    depth,
    place: remote ?? localPlace(scope.cwd, exportedEnvironment(scope), scope),
    source: scriptSource,
    word: (node) => toWord(source, node, known, 'any'),
  };
  yield script;
  const walker: Walker = {
    parser,
    files,
    npm,
    interactive,
    source,
    depth,
    rereads,
    outer,
    oneRead,
    top: null,
    remote,
    unseenLayer,
    repeated,
    rewritten,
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
    ignoresErrexit: outer?.ignoresErrexit ?? false,
  };
  const ends = yield* statements(walker, file.stmts, scope, filtered);
  // A shell's own script ends where it exits, on any path; eval's text and an alias end
  // in it.
  if (outer !== null) return ends;
  walker.top = null;
  yield* atExit(walker, joined(ends));
  return new Map();
}

function* framed<T>(
  walker: Walker,
  frame: PathFrame,
  steps: () => Steps<T>,
): Steps<T> {
  walker.path.push(frame);
  const result = yield* steps();
  walker.path.pop();
  return result;
}

// Walks `steps` where errexit is ignored (see Walker.ignoresErrexit).
function* ignoringErrexit<T>(walker: Walker, steps: () => Steps<T>): Steps<T> {
  const around = walker.ignoresErrexit;
  walker.ignoresErrexit = true;
  const result = yield* steps();
  walker.ignoresErrexit = around;
  return result;
}

// Adds the paths where a command failed, leaving `failed`: they end the shell where errexit
// holds there and the walk does not stand where it is ignored, and run on where it is off.
// Where errexit is not known, as after `set -e > log`, the shell may do either.
function addFailed(walker: Walker, ends: Ends, failed: Scope): Ends {
  const errexit = !walker.ignoresErrexit && failed.options.errexit;
  if (errexit !== false) add(ends, 'exit', clone(failed));
  return errexit === true ? ends : add(ends, 'next', failed);
}

// Walks `steps` with the jumps of its commands going where `reach` says.
function* within<T>(
  walker: Walker,
  reach: Reach,
  steps: () => Steps<T>,
): Steps<T> {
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
): Steps<Ends> {
  const ends: Ends = new Map();
  let at = scope;
  for (const [index, stmt] of list.entries()) {
    if (list === walker.script.stmts) walker.top = stmt;
    const out = yield* framed(walker, { kind: 'list', list, index }, () =>
      statement(walker, stmt, at, filtered),
    );
    const fallen = take(out, 'next');
    merge(ends, out);
    if (fallen === undefined) return ends;
    at = fallen;
  }
  return merge(ends, next(at));
}

// The paths out of a statement, where one known to fail goes on as any other does, or
// ends the shell under errexit: after `set -e; cd X;` the next command runs only in X.
function* statement(
  walker: Walker,
  stmt: Stmt | null,
  scope: Scope,
  filtered: boolean,
): Steps<Ends> {
  const ends = yield* statementEnds(walker, stmt, scope, filtered);
  const passed = take(ends, 'passed');
  if (passed !== undefined) add(ends, 'next', passed);
  const failed = take(ends, 'failed');
  if (failed === undefined) return ends;
  return stmt?.negated === true
    ? add(ends, 'next', failed)
    : addFailed(walker, ends, failed);
}

// The bytes a pipe takes in one write on every system (POSIX's _POSIX_PIPE_BUF); the newline
// bash adds to a here-string is one of them.
const PIPE_BYTES = 512;

// Whether each redirection of the statement surely opens, by the text of the statement
// alone: what a target with an expansion names depends on values, IFS, options and the
// order of the shell's steps, so it never surely opens. Any other redirection may fail, and
// the command then does not run (bash 5.3.9: `[ -n x ] > /nope/f` fails), so the statement
// also leaves as refusedEnds says. A descriptor past the limit of open files fails, and
// `{fd}>` where fd is readonly (probed), so only one of a single digit counts.
function redirectionsHold(
  source: Buffer,
  stmt: Stmt,
  variant: ShellVariant,
): boolean {
  // The descriptors open for output by the redirections before, which the shell processes
  // from left to right (bash(1) REDIRECTION).
  const outputs = new Set<string>();
  for (const node of stmt.redirs) {
    const input = source[node.opPos.offset] === '<'.charCodeAt(0);
    const fd = node.n?.value ?? (input ? '0' : '1');
    if (!/^\d$/.test(fd)) return false;
    if (!redirectionOpens(source, node, fd, variant, outputs)) return false;
    if (input) outputs.delete(fd);
    else outputs.add(fd);
  }
  return true;
}

// Whether a word holds no expansion and a pipe takes its text, counted before quote
// removal, which makes no text longer. `$"…"` is translated by the locale.
function isShortText(word: SyntaxWord): boolean {
  const parts = word.parts.flatMap((part) =>
    part.type === 'DblQuoted' && !part.dollar ? part.parts : [part],
  );
  return (
    parts.every((part) => part.type === 'Lit' || part.type === 'SglQuoted') &&
    Buffer.byteLength(parts.map(({ value }) => value).join('')) < PIPE_BYTES
  );
}

function redirectionOpens(
  source: Buffer,
  node: Redirect,
  fd: string,
  variant: ShellVariant,
  outputs: ReadonlySet<string>,
): boolean {
  if (node.word === null) return false;
  const target = scriptText(source, node.word);
  switch (node.op) {
    // bash feeds a here-document and a here-string alike (redir.c here_document_to_fd): a
    // short text through a pipe, an empty one from /dev/null and a long one from a temporary
    // file. zsh writes each to a temporary file.
    case RedirOperator.Hdoc:
    case RedirOperator.DashHdoc:
      return (
        variant === 'bash' && (node.hdoc === null || isShortText(node.hdoc))
      );
    // bash expands a `~` that starts a here-string or stands after a `:` in it (probed).
    case RedirOperator.WordHdoc:
      return (
        variant === 'bash' && !target.includes('~') && isShortText(node.word)
      );
    // A copy fails where the line closed the descriptor it copies, and `<&FILE` is an
    // ambiguous redirect.
    case RedirOperator.DplIn:
      return false;
    // `>&FILE` opens the file on descriptor 1 alone: `2>&FILE` is an ambiguous redirect.
    // POSIX leaves it unspecified (XCU 2.7.6), and dash refuses it.
    case RedirOperator.DplOut:
      return (
        outputs.has(target) ||
        (variant !== 'posix' && fd === '1' && target === '/dev/null')
      );
    default:
      return target === '/dev/null';
  }
}

// `{name}>` writes the number of the descriptor it opens to the variable, and one that fails
// writes nothing.
function forgetDescriptor(redirect: Redirect, scope: Scope): void {
  const name = /^\{([a-z_]\w*)/i.exec(redirect.n?.value ?? '')?.[1];
  if (name === undefined) return;
  const written = target(scope, name);
  if (written === null) {
    forgetAll(scope);
    return;
  }
  const was = scope.variables.get(written);
  forgetNumber(scope, written);
  scope.variables.update(written, (now) => joinVariable(was, now));
}

// The paths out of a statement, with those where its command is known to fail on
// `failed` and those where it is known to pass on `passed` (see Edge).
function* statementEnds(
  walker: Walker,
  stmt: Stmt | null,
  scope: Scope,
  filtered: boolean,
): Steps<Ends> {
  if (stmt === null) return next(scope);
  const stdoutRedirected =
    filtered || stmt.redirs.some((r) => stdoutToFile(walker.source, r));
  // Substitutions in a redirect target and in an unquoted heredoc run too.
  for (const redirect of stmt.redirs) {
    yield* substitutions(walker, stmt, redirect, scope);
    forgetDescriptor(redirect, scope);
  }
  const refused =
    stmt.background ||
    redirectionsHold(walker.source, stmt, scope.options.variant)
      ? undefined
      : refusedScope(walker, stmt.cmd, scope);
  if (!stmt.cmd)
    return refused === undefined
      ? next(scope)
      : next(scope).set('failed', refused);
  if (!stmt.background) {
    const before = optionVariables(scope);
    const ends = stmt.negated
      ? yield* ignoringErrexit(walker, () =>
          command(walker, stmt, scope, stdoutRedirected),
        )
      : yield* command(walker, stmt, scope, stdoutRedirected);
    if (refused !== undefined)
      merge(
        ends,
        refusedEnds(walker, stmt.cmd, refused, joined(ends), stmt.negated),
      );
    for (const at of ends.values()) optionsWritten(before, at);
    return ends;
  }
  // `cmd &` runs in a subshell: no path of this shell leaves through it.
  yield* subshell(walker, scope, (own) =>
    command(walker, stmt, own, stdoutRedirected),
  );
  return next(scope);
}

// The commands whose words the shell expands before their redirections (bash(1) SIMPLE
// COMMAND EXPANSION); a compound command runs after them.
type SimpleCommand = CallExpr | DeclClause | LetClause;
const isSimple = (cmd: Command | null): cmd is SimpleCommand =>
  cmd?.type === 'CallExpr' ||
  cmd?.type === 'DeclClause' ||
  cmd?.type === 'LetClause';

// The scope a statement reaches its redirections with: the one before it, after what the
// expansions of its words write.
function refusedScope(
  walker: Walker,
  cmd: Command | null,
  scope: Scope,
): Scope {
  const refused = clone(scope);
  if (isSimple(cmd)) forgetExpansionWrites(walker, cmd, refused);
  return refused;
}

// Whether a command name surely results from the words of a command, read in `scope`: one
// of them surely makes a field, and no alias may stand in the program's place, whose text
// may give no word.
function surelyNamed(
  walker: Walker,
  cmd: SimpleCommand,
  scope: Scope,
): boolean {
  let words: readonly SyntaxWord[];
  if (cmd.type === 'CallExpr') words = cmd.args;
  else if (cmd.type === 'LetClause') words = [letWord(cmd)];
  else words = cmd.variant === null ? [] : [litWord(cmd.variant)];
  return (
    aliasCommand(walker, words, scope) === null &&
    lexemes(walker.source, words, scope).some((word) => {
      const fields = positionalFrom([word]);
      return fields !== null && fields.length > 0;
    })
  );
}

// The paths out of a statement whose redirection failed, from `before`, the scope of
// refusedScope; `after` is the scope its command left. A command that did not run (bash(1)
// REDIRECTION) changed nothing of this shell and the statement fails. Where no command name
// results, the shell assigns to its own variables, before the redirections in bash and
// after them in zsh (bash(1) SIMPLE COMMAND EXPANSION; probed), so where one may not, the
// scopes before and after the command meet. In POSIX mode a special builtin that fails so
// ends the shell (POSIX XCU 2.8.1; probed: `bash --posix -c 'eval : < nofile; echo b'`
// prints no b), and assignments alone do not (XCU 2.9.1.3: the command fails; probed: `x=2
// < nofile; echo b` prints b). bash does not turn that failure of a compound command over
// for a `!` (probed: `! { :; } > /nope/f || echo b` prints b) and POSIX does (XCU 2.9.2), so
// the status of a negated one is not known.
function refusedEnds(
  walker: Walker,
  cmd: Command,
  before: Scope,
  after: Scope | undefined,
  negated: boolean,
): Ends {
  if (!isSimple(cmd)) return new Map([[negated ? 'next' : 'failed', before]]);
  const failed = surelyNamed(walker, cmd, before)
    ? before
    : join(before, after);
  const ends: Ends = new Map([['failed', failed]]);
  if (cmd.type === 'CallExpr' && cmd.args.length === 0) return ends;
  // Any simple command with words, not only a special builtin: only an EXIT trap sees the
  // extra path.
  if (isBashOptions(before.options) && before.options.posix !== false)
    ends.set('exit', clone(failed));
  return ends;
}

// The variables that hold options, and the options, before a statement.
interface OptionVariables {
  readonly options: ShellOptions;
  readonly posixly: Variable;
  readonly zsh: Variable;
  readonly path: Variable;
}

const optionVariables = (scope: Scope): OptionVariables => ({
  options: scope.options,
  posixly: scope.variables.get('POSIXLY_CORRECT'),
  zsh: scope.variables.get('options'),
  path: scope.variables.get('path'),
});

// Whether the last command of a pipe runs in this shell: always in zsh, and in bash as
// `shopt lastpipe` says.
function lastpipeState(options: ShellOptions): boolean | null {
  if (options.variant === 'zsh') return true;
  return options.lastpipe;
}

// After a statement that changed POSIXLY_CORRECT, bash's POSIX mode follows it (see
// posixFollows). zsh's `options` array holds each option by name,
// `options[chaselinks]=on` turns it on (zsh 5.9.1 Src/params.c, zshmodules(1)
// zsh/parameter); after a write to it any option may have changed.
function optionsWritten(before: OptionVariables, scope: Scope): void {
  const { options } = scope;
  if (options.variant === 'zsh') {
    // zsh ties the array `path` to PATH (zshparam(1)), which the walk does not hold: after
    // a write to it PATH is not known.
    if (scope.variables.get('path') !== before.path) forget(scope, 'PATH');
    if (
      sameOptions(before.options, options) &&
      scope.variables.get('options') !== before.zsh
    )
      scope.options = forgetOptions(options);
    return;
  }
  if (scope.variables.get('POSIXLY_CORRECT') !== before.posixly)
    posixFollows(scope);
}

// Runs `write`, a write of a builtin, of arithmetic or of an expansion, after which bash's
// POSIX mode may be as it was. An assignment or a declaration of POSIXLY_CORRECT turns the
// mode on, and so do `read NAME`, `printf -v NAME`, `(( NAME = 1 ))` and `${NAME:=1}`; the
// writes of mapfile, readarray, getopts and `read -a`, and most of those to an element
// (`(( NAME[0] = 1 ))`) or through a nameref, do not (probed in bash 5.3.9). The walk does
// not tell these apart: the variable is the join of what it held and what was written,
// which posixFollows reads as a mode the walk does not know, or as on where both surely
// set the variable.
function writeBesideMode(scope: Scope, write: () => void): void {
  const was = scope.variables.get('POSIXLY_CORRECT');
  write();
  const now = scope.variables.get('POSIXLY_CORRECT');
  if (now !== was)
    scope.variables.put('POSIXLY_CORRECT', joinVariable(was, now));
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
    const value = scope.variables.value(node.param.value) ?? null;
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
      : /^[a-z_]\w*(?=\[|$)/i.exec(nodeText(walker.source, assigned))?.[0];
  if (name === undefined) forgetAll(scope);
  else forgetNumber(scope, name);
}

// A word of arithmetic that is one plain name or number, which no write hides in.
const isPlainArithm = (expr: SyntaxWord): boolean =>
  expr.parts.length === 1 && expr.parts[0]?.type === 'Lit';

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
      !/^[a-z_]\w*$/i.test(part.value)
    )
      continue;
    const value = arithmValue(walker.source, expr.y, scope);
    if (value !== null)
      writeBesideMode(scope, () => {
        setVariable(scope, part.value, value.toString());
      });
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
        node.index.parts[0]?.type === 'Lit' &&
        /^[@*]$/.test(node.index.parts[0].value)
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
  const value = wordValue(walker.source, node.x, scope, 'any');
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
        const value = wordValue(walker.source, expr, scope, 'any');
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

// Forgets each variable an expansion inside `node` writes (see `expansionWrite`), and
// gives the $( ), backticks and <( ) in it.
function forgetExpansionWrites(
  walker: Walker,
  node: unknown,
  scope: Scope,
): readonly (CmdSubst | ProcSubst)[] {
  const found: (CmdSubst | ProcSubst)[] = [];
  walk(node, (child: Node) => {
    if (child.type !== 'CmdSubst' && child.type !== 'ProcSubst') {
      if (
        hidesWrites(walker, arithmeticOf(child), scope) ||
        testedElementHidesWrites(walker, child, scope)
      )
        forgetAll(scope);
      writeBesideMode(scope, () => {
        expansionWrite(walker, child, scope);
      });
      return;
    }
    found.push(child);
    return false;
  });
  return found;
}

// The $( ), backticks and <( ) inside `node` (a word, an assignment, a test or
// arithmetic expression of `stmt`) run in a subshell whose stdout the outer command reads.
// A variable an expansion in it writes is forgotten.
function* substitutions(
  walker: Walker,
  stmt: Stmt,
  node: unknown,
  scope: Scope,
): Steps<void> {
  for (const child of forgetExpansionWrites(walker, node, scope)) {
    // The substitution's script starts a path of its own.
    const { path, substitution } = walker;
    walker.substitution = { stmt, path: [...path], outer: substitution };
    walker.path = [];
    yield* subshell(walker, scope, (own) => {
      own.options = substituted(own.options);
      return statements(walker, child.stmts, own, true);
    });
    walker.path = path;
    walker.substitution = substitution;
  }
}

// A subshell of the shell in `scope`, which `steps` walks from a copy of it, in an
// execution environment of its own whose parent is the shell's, with no EXIT
// trap of its parent's: a path out of it, on any edge, ends where the subshell exits and
// runs its EXIT traps, and no loop of this shell stands around it (`( break )` breaks no
// loop).
function* subshell(
  walker: Walker,
  scope: Scope,
  steps: (own: Scope) => Steps<Ends>,
): Steps<void> {
  const own: Scope = {
    ...clone(scope),
    environment: { parent: scope.environment },
  };
  own.exit.clear();
  const ends = yield* within(walker, { ...walker.reach, loops: 0 }, () =>
    steps(own),
  );
  yield* atExit(walker, joined(ends));
}

// The left side of a pipe runs in a subshell of the shell in `scope`. sh-syntax reads
// `a | b | c` as `(a | b) | c`, but the shell runs each command of the pipe in a subshell
// of its own, forked from this shell, and none of them in this shell (bash 5.3.9, zsh
// 5.9.1 and dash: the parent pid of `a` and of `b` is the shell's), so each side of a pipe
// on the left is a side of this one.
function* leftOfPipe(
  walker: Walker,
  stmt: Stmt | null,
  scope: Scope,
): Steps<void> {
  const cmd = stmt?.cmd;
  if (
    stmt === null ||
    cmd?.type !== 'BinaryCmd' ||
    (cmd.op !== BinCmdOperator.Pipe && cmd.op !== BinCmdOperator.PipeAll)
  ) {
    yield* subshell(walker, scope, (own) => statement(walker, stmt, own, true));
    return;
  }
  passStdin(walker, stmt, [cmd.x]);
  if (cmd.y)
    walker.piped.set(
      cmd.y,
      pipedText(walker, yield* literalOutput(walker, cmd.x, scope)),
    );
  yield* framed(walker, { kind: 'binary', cmd, side: 'x' }, () =>
    leftOfPipe(walker, cmd.x, scope),
  );
  yield* framed(walker, { kind: 'binary', cmd, side: 'y' }, () =>
    subshell(walker, scope, (own) => {
      // The pipe is its stdin, whatever an `exec` gave this shell.
      own.execStdin = false;
      return statement(walker, cmd.y, own, true);
    }),
  );
}

function* command(
  walker: Walker,
  stmt: Stmt,
  scope: Scope,
  filtered: boolean,
): Steps<Ends> {
  const cmd = stmt.cmd;
  if (cmd === null) return next(scope);
  feedGroup(walker, stmt, compoundLists(cmd), scope);
  switch (cmd.type) {
    case 'CallExpr': {
      const clause =
        scope.options.variant === 'posix' ? posixDeclaration(cmd) : null;
      if (clause !== null)
        return yield* declClause(walker, stmt, clause, scope, filtered);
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
        if (cmd.y)
          walker.piped.set(
            cmd.y,
            pipedText(walker, yield* literalOutput(walker, cmd.x, scope)),
          );
        yield* framed(walker, { kind: 'binary', cmd, side: 'x' }, () =>
          leftOfPipe(walker, cmd.x, scope),
        );
        // zsh runs the last command of a pipe in this shell: `echo git | read x` sets x;
        // so do bash and sh under `shopt -s lastpipe`, and where it may hold, the paths
        // that run it in a subshell leave this shell as it was.
        const lastpipe = lastpipeState(scope.options);
        if (lastpipe !== false) {
          const before = clone(scope);
          const ends = yield* framed(
            walker,
            { kind: 'binary', cmd, side: 'y' },
            () => statement(walker, cmd.y, scope, filtered),
          );
          return lastpipe === true ? ends : merge(ends, next(before));
        }
        yield* framed(walker, { kind: 'binary', cmd, side: 'y' }, () =>
          subshell(walker, scope, (own) => {
            own.execStdin = false;
            return statement(walker, cmd.y, own, filtered);
          }),
        );
        return next(scope);
      }
      const { passed, failedBefore, failedLast, jumped } = yield* andOr(
        walker,
        cmd,
        scope,
        filtered,
      );
      for (const at of [passed, failedBefore])
        if (at !== undefined) add(jumped, 'next', at);
      if (failedLast === undefined) return jumped;
      // Under errexit the shell ends where the last part ran and failed, but not after a `!`.
      return cmd.y?.negated === true
        ? add(jumped, 'next', failedLast)
        : addFailed(walker, jumped, failedLast);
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
      // `until`); the others leave the loop. A `continue` in either tries it again. The
      // shells differ on one in the condition: dash tries the condition again whatever the
      // status (src/eval.c evalloop), and bash takes the status for the condition's (probed:
      // `until continue; do a; done; b` runs b alone), so there it may end the loop too.
      return yield* loop(walker, scope, function* (head) {
        const status = yield* within(walker, inLoop(walker), () =>
          condition(walker, cmd.cond, head, filtered),
        );
        const checked = rounded(status.jumped);
        const [runs, ends] = cmd.until
          ? [status.failed, status.passed]
          : [status.passed, status.failed];
        const stops = join(ends, checked.again);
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
      const names = over?.names ?? [];
      const values = over?.values ?? null;
      if (values === null)
        return yield* mayRepeat(walker, scope, (at) => {
          for (const name of names) forget(at, name);
          return statements(walker, cmd.do, at, filtered);
        });
      // A list the walk knows runs the body once for each of its fields, in order.
      const ends: Ends = new Map();
      let at: Scope | undefined = scope;
      for (const value of values) {
        if (at === undefined) return ends;
        for (const name of names) setVariable(at, name, value);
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
      const after = take(always, 'next');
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
      // The body runs at each call (see `functionCall`), and not here, but zsh calls a
      // function with no name (`() { …; } a b`, `function { …; }`) at once, in this
      // shell, with the words after it as its arguments (zshmisc(1) "Anonymous
      // Functions"; probed: `() { cd /tmp; }; pwd` prints /tmp).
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
      if (isAnonymous(cmd)) {
        // Its arguments, the positional parameters of the body, expand before it runs.
        yield* substitutions(walker, stmt, cmd.args, scope);
        return yield* functionBody(
          walker,
          stmt,
          declaration,
          [],
          scope,
          filtered,
          walker.calls,
          positionalFrom(lexemes(walker.source, cmd.args, scope)),
        );
      }
      // Under `set -a` bash exports each function it declares, to bash and sh.
      const exports = isBashOptions(scope.options);
      for (const name of [cmd.name, ...cmd.names]) {
        if (!name) continue;
        scope.functions.set(name.value, { kind: 'declared', declaration });
        if (exports)
          exportWritten(
            scope.exportedFunctions,
            name.value,
            scope.options.allexport,
          );
      }
      return next(scope);
    }
    case 'DeclClause':
      return yield* declClause(walker, stmt, cmd, scope, filtered);
    case 'ArithmCmd': {
      // A write a value hides may come after an assignment the text shows, and change it.
      const hidden = hidesWrites(walker, [cmd.x], scope);
      yield* substitutions(walker, stmt, cmd, scope);
      if (!hidden) arithmeticAssignments(walker, [cmd.x], scope);
      return next(scope);
    }
    case 'LetClause': {
      const called = lookupFunction('let', scope);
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
    case 'TestClause': {
      yield* substitutions(walker, stmt, cmd, scope);
      const passed = conditionalStatus(cmd.x, scope.options, (word) => {
        const known = toWord(walker.source, word, scope, 'word');
        return {
          value: known.kind === 'known' ? known.value : null,
          literal: word.parts.every(
            (part) =>
              part.type === 'SglQuoted' ||
              part.type === 'DblQuoted' ||
              (part.type === 'Lit' && /^[\w./:@%,+=-]*$/.test(part.value)),
          ),
        };
      });
      return passed === null
        ? next(scope)
        : new Map([[passed ? 'passed' : 'failed', scope]]);
    }
    case 'TestDecl':
      yield* substitutions(walker, stmt, cmd, scope);
      return next(scope);
  }
}

// A function with no name, which zsh runs where it is declared; mvdan/sh reads zsh's `()
// { …; } a b` and `function { …; } a b` as a declaration with no name, and the words
// after it as its arguments.
const isAnonymous = (cmd: FuncDecl): boolean =>
  cmd.name === null && cmd.names.length === 0;

// The paths out of a statement by its status: those where it passes, those where it fails,
// and those that jump out of it.
interface Tested {
  readonly passed: Scope | undefined;
  readonly failed: Scope | undefined;
  readonly jumped: Ends;
}

// The paths out of an `&&` or `||` list by its status, with those where it fails apart by
// the part that failed: one before the last, where errexit is ignored, or the last.
interface AndOr {
  readonly passed: Scope | undefined;
  readonly failedBefore: Scope | undefined;
  readonly failedLast: Scope | undefined;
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
): Steps<AndOr> {
  const left = yield* framed(walker, { kind: 'binary', cmd, side: 'x' }, () =>
    ignoringErrexit(walker, () => tested(walker, cmd.x, scope, filtered)),
  );
  const and = cmd.op === BinCmdOperator.AndStmt;
  const through = and ? left.passed : left.failed;
  const failedBefore = and ? left.failed : undefined;
  if (through === undefined)
    return {
      passed: and ? undefined : left.passed,
      failedBefore,
      failedLast: undefined,
      jumped: left.jumped,
    };
  const right = yield* framed(walker, { kind: 'binary', cmd, side: 'y' }, () =>
    tested(walker, cmd.y, through, filtered),
  );
  return {
    passed: and ? right.passed : join(left.passed, right.passed),
    failedBefore,
    failedLast: right.failed,
    jumped: merge(left.jumped, right.jumped),
  };
}

// A part of an `&&` or `||` list by its status: a list in it keeps them apart (swapped by
// `!`); for any other statement both are the paths that fall through it.
function* tested(
  walker: Walker,
  stmt: Stmt | null,
  scope: Scope,
  filtered: boolean,
): Steps<Tested> {
  if (
    stmt?.cmd?.type === 'BinaryCmd' &&
    (stmt.cmd.op === BinCmdOperator.AndStmt ||
      stmt.cmd.op === BinCmdOperator.OrStmt) &&
    stmt.redirs.length === 0 &&
    !stmt.background
  ) {
    passStdin(walker, stmt, [stmt.cmd.x, stmt.cmd.y]);
    const list = yield* andOr(walker, stmt.cmd, scope, filtered);
    const failed = join(list.failedBefore, list.failedLast);
    return stmt.negated
      ? { passed: failed, failed: list.passed, jumped: list.jumped }
      : { passed: list.passed, failed, jumped: list.jumped };
  }
  const cwd = scope.cwd;
  const folderVariables = ['PWD', 'OLDPWD'].map(
    (name) => [name, scope.variables.get(name)] as const,
  );
  const jumped = yield* statementEnds(walker, stmt, scope, filtered);
  // The paths where the command is known to fail leave on its failed side alone, and
  // those where it is known to pass on its passed side alone.
  const knownFailed = take(jumped, 'failed');
  const knownPassed = take(jumped, 'passed');
  const fallen = take(jumped, 'next');
  const status = (passed: Scope | undefined, failed: Scope | undefined) =>
    stmt?.negated
      ? { passed: failed, failed: passed, jumped }
      : { passed, failed, jumped };
  if (fallen === undefined) return status(knownPassed, knownFailed);
  // A declaration of a function passes; a zsh function with no name is its call.
  if (stmt?.cmd?.type === 'FuncDecl' && !isAnonymous(stmt.cmd))
    return status(join(fallen, knownPassed), knownFailed);
  // A command that fails may have failed before it changed the folder (a function that
  // runs cd), and PWD and OLDPWD hold what they held, or what it wrote. cd itself gives
  // its failed path apart (see `changeFolder`).
  const failed = clone(fallen);
  if (failed.cwd !== cwd) failed.cwd = null;
  for (const [name, was] of folderVariables)
    failed.variables.update(name, (now) => joinVariable(was, now));
  return status(join(fallen, knownPassed), join(failed, knownFailed));
}

// A list whose status is the one of its last statement, as an if or a loop tests it.
function* condition(
  walker: Walker,
  list: readonly Stmt[],
  scope: Scope,
  filtered: boolean,
): Steps<Tested> {
  const jumped: Ends = new Map();
  let at = scope;
  for (const [index, stmt] of list.entries()) {
    const frame: PathFrame = { kind: 'list', list, index };
    // Errexit is ignored in every command of a condition.
    if (index === list.length - 1) {
      const status = yield* framed(walker, frame, () =>
        ignoringErrexit(walker, () => tested(walker, stmt, at, filtered)),
      );
      return { ...status, jumped: merge(jumped, status.jumped) };
    }
    const out = yield* framed(walker, frame, () =>
      ignoringErrexit(walker, () => statement(walker, stmt, at, filtered)),
    );
    const fallen = take(out, 'next');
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
): Steps<Ends> {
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
  pattern.parts[0]?.type === 'Lit' &&
  pattern.parts[0].value === '*';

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
): Steps<Ends> {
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
    const after = take(ran, 'next');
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
  steps: (at: Scope) => Steps<Ends>,
): Steps<Round> {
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
  steps: (at: Scope) => Steps<Ends>,
): Steps<Ends> {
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
  lap: (head: Scope) => Steps<Lap>,
): Steps<Ends> {
  const around = walker.memo;
  const memo = reached(around);
  walker.memo = memo;
  try {
    const head = yield* fixpoint(walker, memo, scope, function* (at) {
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
function* fixpoint(
  walker: Walker,
  memo: LoopMemo,
  entry: Scope,
  again: (head: Scope) => Steps<Scope | undefined>,
): Generator<NpmLoad, Scope, NpmParser> {
  const silent = walker.silent;
  walker.silent = true;
  try {
    let head = memo.head === undefined ? entry : join(clone(memo.head), entry);
    if (memo.head !== undefined && same(head, memo.head)) return head;
    for (let pass = 1; ; pass += 1) {
      memo.visits = 0;
      const widened = join(head, yield* drain(again(clone(head))));
      if (same(widened, head)) return head;
      head = pass < LOOP_PASSES ? widened : unread(walker, widened);
    }
  } finally {
    walker.silent = silent;
  }
}

// What `steps` returns once it runs to its end, with the items it yields dropped and its
// request for npm's parser passed on.
function* drain<T>(steps: Steps<T>): Generator<NpmLoad, T, NpmParser> {
  for (let step = steps.next(); ;) {
    if (step.done) return step.value;
    step =
      step.value.kind === 'npm-load'
        ? steps.next(yield step.value)
        : steps.next();
  }
}

// Arithmetic of a C-style for: a write that a value it reads hides forgets every
// variable, and its substitutions run (see `substitutions`).
function* arithmetic(
  walker: Walker,
  stmt: Stmt,
  expr: ArithmExpr | null,
  scope: Scope,
): Steps<void> {
  if (expr === null) return;
  if (hidesWrites(walker, [expr], scope)) forgetAll(scope);
  yield* substitutions(walker, stmt, expr, scope);
}

// The variables of `for NAME in WORD…` and the value each round of the loop gives them:
// the fields of the words when the walk knows them all, and for `for NAME` the positional
// parameters where it knows each, else null, as for `select` (the user's choice) and zsh's
// `in`, which reads `for a b in …` two at a time. Null for a C-style loop.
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
  if (loop.inPos.line === 0 && !cmd.select && names.length === 1) {
    const { positional } = scope;
    return {
      names,
      values: positional?.every((value): value is string => value !== null)
        ? positional
        : null,
    };
  }
  const fields =
    loop.inPos.line === 0 || cmd.select || scope.options.variant === 'zsh'
      ? null
      : loop.items.map((item) =>
          wordFields(walker.source, item, scope, 'word'),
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
  const fed = fedStdin(walker, stmt, known);
  if (fed.kind === 'none') return;
  for (const each of inside)
    walker.piped.set(each, fed.kind === 'text' ? fed : null);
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

// A variable that a word before a program sets: its name (null where the walk does not
// know it, so it may be any variable) and its value (null where the walk does not know
// it).
interface Setting {
  readonly name: string | null;
  readonly value: string | null;
}

// What an env wrapper does to the environment, with the variable of each NAME=value.
type Change =
  | Exclude<EnvironmentEdit, { kind: 'set' }>
  | { readonly kind: 'set'; readonly setting: Setting };

// The variable of an operand that env or sudo reads as NAME=value: GNU env (env.c) and
// sudo (parse_args.c) split it at its first `=` and set any name, `npm_config_script-shell`
// too, and GNU env an empty one. Where the walk does not know the word, the name is the text
// before its first `=` when that text has no quote, expansion or pattern; else the walk does
// not know it.
function operandSetting(value: string | null, written: string): Setting {
  if (value !== null) {
    const eq = value.indexOf('=');
    return { name: value.slice(0, eq), value: value.slice(eq + 1) };
  }
  return { name: /^([^=$`'"\\*?[{~\s]+)=/.exec(written)?.[1] ?? null, value };
}

// What a variable holds where a path may unset it.
const mayBeUnset = (value: EnvironmentValue): EnvironmentValue =>
  value.kind === 'unset' ? value : MAYBE_UNSET;

// The environment a program starts with: `base`, then its own assignments (`NAME=value
// cmd`), then what the shell passes of the variables it maintains (`passed`), then what
// each wrapper in front of it does (see EnvironmentEdit): env -i, --ignore-environment or
// `-` empty it; -u NAME and --unset=NAME unset NAME, whatever the rest holds, and a NAME
// the walk does not know may be any variable; NAME=value operands set NAME; env
// --env0-from and the policy of sudo and doas make every variable one the walk does not
// know, but those sudo's --preserve-env keeps, and sudo unsets BASH_ENV, ENV and each
// exported function; stdbuf sets the variables it names.
function processEnvironment(
  base: Environment,
  assigns: readonly Setting[],
  passed: (variables: Map<string, EnvironmentValue>) => void,
  changes: readonly Change[],
): Environment {
  const environment = new Map(base.variables);
  let rest = base.rest;
  const assign = ({ name, value }: Setting) => {
    if (name === null) {
      for (const known of environment.keys()) environment.set(known, UNKNOWN);
      rest = 'unknown';
    } else environment.set(name, textValue(value));
  };
  for (const word of assigns) assign(word);
  passed(environment);
  for (const change of changes)
    switch (change.kind) {
      case 'set':
        assign(change.setting);
        break;
      case 'unset':
        if (change.name !== null) environment.set(change.name, UNSET_VALUE);
        else
          for (const [name, value] of environment)
            environment.set(name, mayBeUnset(value));
        break;
      case 'may-unset':
        for (const name of change.names) {
          const value = environment.get(name);
          if (value !== undefined) environment.set(name, mayBeUnset(value));
        }
        break;
      case 'unset-functions':
        for (const name of environment.keys())
          if (exportedName(name) !== undefined)
            environment.set(name, UNSET_VALUE);
        break;
      case 'may-set':
        for (const [name, value] of environment)
          if (value.kind === 'unset') environment.set(name, MAYBE_UNSET);
        rest = 'unknown';
        break;
      case 'unknown': {
        const kept = new Map(
          change.keep.flatMap((name) => {
            const value =
              environment.get(name) ?? (rest === 'unset' ? UNSET_VALUE : null);
            return value === null ? [] : [[name, value] as const];
          }),
        );
        for (const name of environment.keys()) environment.set(name, UNKNOWN);
        for (const [name, value] of kept) environment.set(name, value);
        rest = 'unknown';
        break;
      }
      case 'vary':
        for (const name of change.names) environment.set(name, UNKNOWN);
        break;
      case 'clear':
        environment.clear();
        rest = 'unset';
        break;
    }
  // Under an unset rest a name the environment does not hold is unset already.
  if (rest === 'unset')
    for (const [name, value] of environment)
      if (value.kind === 'unset') environment.delete(name);
  return { variables: environment, rest };
}

const lexemes = (
  source: Buffer,
  args: readonly SyntaxWord[],
  known: Known,
): Lexeme[] =>
  args.map((node) => {
    const value = wordValue(source, node, known, 'word');
    return {
      node,
      value,
      written: value ?? nodeText(source, node),
      masked: value ?? maskedText(source, node, known),
      fields: argumentFields(source, node, known, 'word'),
    };
  });

// A wrapper the walk took off: its name and the range of its own words.
interface Taken {
  readonly name: string;
  readonly from: number;
  readonly to: number;
}

// What a script runs besides the program: the words of an env -S whose string the walk does
// not know (`unknown-text`), or past as many -S as NESTED_DEPTH (`depth`); the script that a
// runner's -c gives sh (null when the walk does not know it); the shell npm starts with no
// command, which reads its script from stdin; the words after an option that the wrapper's
// synopsis does not have, or after a word that may be an option or an assignment or that the
// shell may make none or several words of, which the walk cannot read; or npm under an
// environment that may set a key of its config that changes what it runs.
type Runs =
  | { readonly kind: 'unknown-text' }
  | { readonly kind: 'depth' }
  | { readonly kind: 'sh'; readonly script: string | null }
  | { readonly kind: 'stdin' }
  | { readonly kind: 'unknown-option' }
  | { readonly kind: 'npm-environment' };

// An env at a -S whose string the walk knows (see pastSplits).
type AtSplit = Extract<Unwrapped, { kind: 'split' }>;

// npm exec (npx), and pnpm exec.
type PackageRunner = 'npm' | 'pnpm exec';

// The program word of a simple command, past wrappers such as sudo, env and timeout, or
// past only the precommands that keep a builtin in this shell (command, builtin, noglob,
// time), with the folder that env -C, sudo -D or pnpm -C gives it, and what the wrappers do
// to its environment, or to that of the script of `runs` (`edits`). `timed` says a `time`
// keyword holds the statement, whose words begin with time's options. `words` are the
// words as the wrappers pass them on, which npm reorders. `reads` is the end of the words
// the wrappers read before the program runs: the words up to the program word, or every
// word for npm, which reads its options anywhere before a `--`. `runners` are the package
// runners that run the program, or the script of `runs`, whose config the environment may
// set (see configuredRuns). `script` says a package manager may run a package.json script
// of the program's name in its place (`pnpm nx`, `yarn nx`), a layer the walk does not read
// in front of the program word (see mayBeShadowed). `rewritten` says a wrapper may have changed
// the words after it (see Walker.rewritten).
interface Found<R = Runs | null> {
  readonly at: number;
  readonly script: boolean;
  readonly rewritten: boolean;
  readonly wrappers: readonly Taken[];
  readonly runners: readonly PackageRunner[];
  readonly edits: readonly EnvironmentEdit[];
  readonly cwd: string | null;
  readonly runs: R;
  readonly words: readonly Lexeme[];
  readonly reads: number;
}

// The command whose program word stands at `at` of the words as the line has them: the
// words before it (`time`, noglob, nocorrect) change neither its folder nor its environment.
const foundAt = (
  words: readonly Lexeme[],
  at: number,
  wrappers: readonly Taken[],
  scope: Known,
): Found => ({
  at,
  wrappers,
  runners: [],
  edits: [],
  script: false,
  rewritten: false,
  cwd: scope.cwd,
  runs: null,
  words,
  reads: at + 1,
});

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

// npm's parser for the walk of the line: on the first npm or npx it reads, the walk asks
// its driver (ShellLine.walk) for it, and every script of the line keeps the answer.
function* npmParser(walker: Walker): Generator<NpmLoad, NpmParser, NpmParser> {
  walker.npm.parser ??= yield NPM_LOAD;
  return walker.npm.parser;
}

// The program of `given`, or the env -S that stands in front of it.
function* program(
  walker: Walker,
  given: readonly Lexeme[],
  scope: Known,
  table: typeof WRAPPERS = WRAPPERS,
  timed = false,
): Generator<NpmLoad, Found<Runs | AtSplit | null>, NpmParser> {
  let start = foundAt(given, 0, [], scope);
  if (timed) {
    const options = unwrap(TIME_KEYWORD, given, 0).next;
    if (options?.kind === 'unknown-option')
      return { ...start, runs: { kind: 'unknown-option' } };
    if (options?.kind === 'next' && options.at < given.length) {
      const time = { name: 'time', from: 0, to: options.at };
      start = foundAt(given, options.at, [time], scope);
    }
  }
  return yield* pastWrappers(walker, start, table);
}

// The program past the wrappers from the word `start` stands at on.
function* pastWrappers(
  walker: Walker,
  start: Found<unknown>,
  table: typeof WRAPPERS,
): Generator<NpmLoad, Found<Runs | AtSplit | null>, NpmParser> {
  let { words, at, cwd, script, rewritten } = start;
  const wrappers = [...start.wrappers];
  const runners = [...start.runners];
  const edits = [...start.edits];
  let npm = runners.includes('npm');
  const found = <R extends Runs | AtSplit | null>(runs: R): Found<R> => ({
    at,
    script,
    rewritten,
    wrappers,
    runners,
    edits,
    cwd,
    runs,
    words,
    reads: npm ? words.length : at + 1,
  });
  for (;;) {
    const { written } = nth(words, at);
    const name = baseName(written);
    const wrapper = table.get(name);
    if (wrapper === undefined || (name !== written && !onPath(wrapper))) break;
    let runner: PackageRunner | null = null;
    let layered = false;
    let next: Unwrapped | null;
    if (wrapper.kind === 'npm') {
      npm = true;
      runner = 'npm';
      next = npmRunner(yield* npmParser(walker), wrapper, words, at + 1);
    } else {
      const taken = unwrap(wrapper, words, at + 1);
      // pnpm runs a name that no script has as pnpm exec does, with its config.
      if (
        (name === 'pnpm' || name === 'pn') &&
        (taken.subcommand === 'exec' || taken.script)
      )
        runner = 'pnpm exec';
      layered = taken.script;
      next = taken.next;
    }
    if (next === null) break;
    // A wrapper with no command after it runs on its own: it is the program.
    if (
      (next.kind === 'next' || next.kind === 'reordered') &&
      next.at >= words.length
    )
      break;
    if (runner !== null) runners.push(runner);
    if (next.kind === 'unknown-option')
      return found({ kind: 'unknown-option' });
    if (next.kind === 'split' || next.kind === 'unknown-text')
      return found(next);
    cwd = moved(cwd, next.folders);
    if (next.kind === 'call') return found({ kind: 'sh', script: next.script });
    if (next.kind === 'stdin') return found({ kind: 'stdin' });
    edits.push(...next.edits);
    if (next.kind === 'shell')
      return found({
        kind: 'sh',
        script:
          next.at < words.length ? joinedScript(words.slice(next.at)) : null,
      });
    script ||= layered;
    // sudo -s and -i join the words into a script for the user's shell and escape each special
    // character but `$` (parse_args.c), so that shell expands a `$` in any of them (#11883).
    rewritten ||=
      name === 'sudo' &&
      next.kind === 'next' &&
      next.options.some(
        (option) => option.name === '-s' || option.name === '-i',
      );
    if (next.kind === 'reordered') words = next.words;
    wrappers.push({ name, from: at + 1, to: next.at });
    at = next.at;
  }
  return found(null);
}

// The walker of what the command of `found` starts.
const startedBy = (walker: Walker, found: Found<unknown>): Walker =>
  found.rewritten ? { ...walker, rewritten: true } : walker;

// A word that a program makes of a part of `node`: one field, whatever it holds.
const madeWord = (node: SyntaxWord, value: string): Lexeme => ({
  node,
  value,
  written: value,
  masked: value,
  fields: [value],
});

// The program past each env -S in front of it. env puts the words of the string in place of
// the option and the string, keeps the options before it and the words after it, and reads its
// options again from there (coreutils src/env.c parse_split_string; Apple shell_cmds
// env/envopts.c split_spaces). A string that env refuses leaves env as the program, as any
// usage error does. The variables of the string are those env starts with, which `assigns`
// and `scope` give. This is no text for the shell to read again (see splitCommand): that text
// would lose the statement's redirections and pipe, and a function named env would get the
// words of the string. The words after the string are read as their fields, since env may read
// any of them now.
function* pastSplits(
  walker: Walker,
  start: Found<Runs | AtSplit | null>,
  assigns: readonly Assign[],
  scope: Scope,
): Generator<NpmLoad, Found, NpmParser> {
  let found = start;
  for (let splits = 0; ; splits += 1) {
    const { words, runs } = found;
    if (runs?.kind !== 'split') return { ...found, runs };
    if (walker.rewritten || found.rewritten)
      return { ...found, runs: { kind: 'unknown-text' } };
    // A variable may hold the -S that names it, which env reads without end.
    if (splits >= NESTED_DEPTH) return { ...found, runs: { kind: 'depth' } };
    const { variables } = commandEnvironment(
      walker,
      words,
      { ...found, edits: [...found.edits, ...runs.edits] },
      assigns,
      scope,
    );
    const split = splitString(runs.string, (name) => {
      const value = variables.get(name);
      return value?.kind === 'set' ? value.value : null;
    });
    if (split.kind === 'refused') return { ...found, runs: null };
    if (split.kind === 'unknown')
      return { ...found, runs: { kind: 'unknown-text' } };
    const { node } = nth(words, runs.next - 1);
    found = yield* pastWrappers(
      walker,
      {
        ...found,
        words: [
          ...words.slice(0, runs.at),
          ...(runs.cluster === ''
            ? []
            : [madeWord(nth(words, runs.at).node, `-${runs.cluster}`)]),
          ...split.words.map((word) => madeWord(node, word)),
          ...words.slice(runs.next).flatMap(eachField),
        ],
      },
      WRAPPERS,
    );
  }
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
    target:
      node.word === null
        ? null
        : toWord(walker.source, node.word, known, 'word'),
    node,
  };
}

// The simple command whose program word stands at `found.at` of `words`. `assigns` are
// its own `NAME=value` prefix (none for a command that find or xargs starts).
// `mayBeShadowed` says a function or an alias the walk cannot read may stand in front of
// its first looked-up word; an image's ENTRYPOINT in front of the script (see Walker) is
// added here.
function simpleCommand(
  walker: Walker,
  stmt: Stmt,
  words: readonly Lexeme[],
  found: Found<unknown>,
  assigns: readonly Assign[],
  scope: Scope,
  filtered: boolean,
  mayBeShadowed: boolean,
): ProgramCommand | UnknownProgramCommand {
  const word = ({ node, value }: Lexeme) =>
    valueWord(walker.source, node, value);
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
  const environment = commandEnvironment(walker, words, found, assigns, scope);
  const shared = {
    script: walker.script,
    stmt,
    depth: walker.depth,
    place: walker.remote ?? localPlace(found.cwd, environment, scope),
    assignments,
    wrappers,
    args: words
      .slice(found.at + 1)
      .flatMap(({ node, fields }) => commandWords(walker.source, node, fields)),
    redirects: stmt.redirs.map((node) => redirection(walker, node, scope)),
    stdin: stdinText(walker.source, stmt),
    stdout: filtered ? 'redirected' : 'inherited',
    repeated: walker.repeated,
    path: [...walker.path],
    substitution: walker.substitution,
    executionEnvironment: scope.environment,
  } as const;
  const named = nth(words, found.at);
  const program = word(named);
  if (program.kind === 'unknown')
    return { ...shared, kind: 'unknown-program', program };
  // A brace expansion, a pattern or a split in the program word makes words that the walk
  // does not name (a split one is read again as its fields before it gets here).
  const fields = knownFields(named.node, named.fields);
  return fields?.length === 1 && fields[0] === program.value
    ? {
        ...shared,
        kind: 'program',
        program,
        name: baseName(program.value),
        mayBeShadowed:
          mayBeShadowed ||
          found.script ||
          walker.unseenLayer ||
          (walker.remote !== null && found.runners.length > 0),
      }
    : {
        ...shared,
        kind: 'unknown-program',
        program: { kind: 'unknown', text: program.text, node: program.node },
      };
}

// What a command starts with: the scope's exports, its own `NAME=value` prefix and the
// wrappers' edits (see LocalPlace.environment).
function commandEnvironment(
  walker: Walker,
  words: readonly Lexeme[],
  found: Found<unknown>,
  assigns: readonly Assign[],
  scope: Scope,
): Environment {
  return processEnvironment(
    exportedEnvironment(scope),
    assigns.map((assign): Setting => {
      const name = assign.name?.value ?? null;
      // `a+=x`, `a[1]=x` and `a=(x)` give a value the walk does not take apart.
      if (assign.append || assign.index !== null || assign.array !== null)
        return { name, value: null };
      return {
        name,
        value: assign.value
          ? wordValue(walker.source, assign.value, scope, 'assignment')
          : '',
      };
    }),
    (variables) =>
      passMaintained(
        variables,
        scope.options.variant,
        found.wrappers[0]?.name === 'exec',
      ),
    found.edits.map((edit): Change => {
      if (edit.kind !== 'set') return edit;
      const { node, value } = nth(words, edit.at);
      return {
        kind: 'set',
        setting: operandSetting(value, scriptText(walker.source, node)),
      };
    }),
  );
}

const quote = (text: string) => `'${text.replaceAll("'", String.raw`'\''`)}'`;

// The words a command joins with spaces into a script for another shell (ssh's command,
// watch's, a runner's in shell mode), each one's fields as this shell makes them. Null when
// the walk does not know them.
function joinedScript(words: readonly Lexeme[]): string | null {
  const parts = words.map(
    ({ node, fields }) => knownFields(node, fields)?.join(' ') ?? null,
  );
  return parts.every((part) => part !== null) ? parts.join(' ') : null;
}

// The command as text again when field splitting changes a word the wrappers read
// (`found.reads`: up to the program word, or every word npm reads): `x="rm -rf"; $x /`.
// That word becomes its fields, quoted, and every other word and assignment stays as
// written. A `"$@"` of no parameter or several has fields the walk knows and no one value, so a
// wrapper refuses it where it may be an option: there (`refused`) each such word becomes its
// fields (`r() { env -u A "$@"; }; r node x`). Null when no word changes.
function splitCommand(
  walker: Walker,
  words: readonly Lexeme[],
  found: Found<unknown>,
  assigns: readonly Assign[],
  refused: boolean,
): string | null {
  const written = (node: Assign | SyntaxWord) => nodeText(walker.source, node);
  const split = words.map(({ node, value, fields: made }, i) => {
    const fields = knownFields(node, made);
    const respelled = value === null ? refused : i < found.reads;
    if (
      !respelled ||
      fields === null ||
      (fields.length === 1 && fields[0] === value)
    )
      return null;
    return fields.map(quote).join(' ');
  });
  if (split.every((text) => text === null)) return null;
  return [
    ...assigns.map(written),
    ...words.map(({ node }, i) => split[i] ?? written(node)),
  ].join(' ');
}

// Whether the statement or a pipe feeds a command a stdin that may hold a script.
function isFed(walker: Walker, stmt: Stmt, scope: Scope): boolean {
  const fed = fedStdin(walker, stmt, scope);
  return !(fed.kind === 'none' || (fed.kind === 'text' && fed.text === ''));
}

// Whether the command is an `exec` with no command whose redirections give this shell a
// stdin that may hold a script, which every later command then reads (bash(1) exec; probed:
// `exec < s.sh; bash` runs s.sh). A closed stdin and one open for output alone hold none,
// and `0>&3` copies a descriptor as `0<&3` does. The words count by their fields, as the
// text a command is read again from has no redirection (see splitCommand).
function* execFeeds(
  walker: Walker,
  stmt: Stmt,
  words: readonly Lexeme[],
  scope: Scope,
): Generator<NpmLoad, boolean, NpmParser> {
  const fed = stdinFed(walker.source, walker.script, stmt, scope);
  const copied = stmt.redirs.some(
    ({ op, n }) => op === RedirOperator.DplOut && n?.value === '0',
  );
  const empty = fed.kind === 'none' || (fed.kind === 'text' && fed.text === '');
  if (empty && !copied) return false;
  const fields = words.flatMap(eachField);
  if (fields.length === 0) return false;
  const timed = walker.timed.has(stmt);
  const found = yield* program(walker, fields, scope, WRAPPERS, timed);
  return nth(found.words, found.at).value === 'exec';
}

// The shell or ssh that a command read again (see splitCommand) starts, where the statement or
// a pipe feeds its stdin, which may hold its script: the text read again has no redirection
// and no pipe, so the walk would miss that script (`X='bash -x'; $X <<< 'git push'`).
// #10411 reads the command once, with its stdin, and takes this away. Null for any other.
function* fedShell(
  walker: Walker,
  stmt: Stmt,
  words: readonly Lexeme[],
  assigns: readonly Assign[],
  scope: Scope,
  filtered: boolean,
): Generator<NpmLoad, ProgramCommand | null, NpmParser> {
  if (!isFed(walker, stmt, scope)) return null;
  const timed = walker.timed.has(stmt);
  const fields = words.flatMap(eachField);
  if (fields.length === 0) return null;
  const found = yield* pastSplits(
    walker,
    yield* program(walker, fields, scope, WRAPPERS, timed),
    assigns,
    scope,
  );
  const command = simpleCommand(
    walker,
    stmt,
    found.words,
    found,
    assigns,
    scope,
    filtered,
    false,
  );
  if (command.kind !== 'program') return null;
  const { name } = command;
  // npm with no command starts a shell that reads its script from stdin.
  return found.runs?.kind === 'stdin' ||
    name === 'ssh' ||
    SHELL_LANGUAGES.has(name) ||
    UNREAD_SHELLS.has(name)
    ? command
    : null;
}

function* call(
  walker: Walker,
  stmt: Stmt,
  args: readonly SyntaxWord[],
  assigns: readonly Assign[],
  scope: Scope,
  filtered: boolean,
): Steps<Ends> {
  const words = lexemes(walker.source, args, scope);
  const respelled =
    arrayCommand(walker, args, scope) ?? aliasCommand(walker, args, scope);
  if (respelled === null)
    return yield* programCall(
      walker,
      stmt,
      words,
      assigns,
      scope,
      filtered,
      false,
    );
  if (typeof respelled !== 'string' && respelled.kind === 'unseen') {
    // An alias a script the walk did not read may have defined stands in front of the
    // first word: the call is the program its words name, flagged (see mayBeShadowed), as
    // for a function it cannot read, and the alias's text, where it runs, leaves the
    // scope as a text the walk does not read does.
    const other = clone(scope);
    const written = yield* programCall(
      walker,
      stmt,
      words,
      assigns,
      scope,
      filtered,
      true,
    );
    return merge(written, unreadEnds(walker, other, walker.reach));
  }
  const by = simpleCommand(
    walker,
    stmt,
    words,
    foundAt(words, 0, [], scope),
    assigns,
    scope,
    filtered,
    false,
  );
  if (typeof respelled === 'string')
    return yield* reread(
      walker,
      respelled,
      { kind: 'array', in: walker.script },
      scope,
      filtered,
      by,
    );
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
    false,
  );
  const alias = expanded.aliases.get(respelled.name);
  expanded.aliases.delete(respelled.name);
  let read: Ends;
  if (respelled.command !== null)
    read = yield* reread(
      walker,
      respelled.command,
      { kind: 'alias', in: walker.script, definedIn: respelled.definedIn },
      expanded,
      filtered,
      by,
    );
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

// The walker of a function's body that a script the walk did not read may have declared
// again: each command of it may not run as named (see mayBeShadowed).
const behindUnseenLayer = (walker: Walker): Walker => ({
  ...walker,
  unseenLayer: true,
});

// A call of the function its first word names, or else of the program its words name,
// past the wrappers in front of it: bash looks the first word up as a function before it
// runs a wrapper (`sudo(){ git push; }; sudo ls` runs git push). `shadowed` says an alias
// the walk cannot read may stand in front of the first word.
function* programCall(
  walker: Walker,
  stmt: Stmt,
  given: readonly Lexeme[],
  assigns: readonly Assign[],
  scope: Scope,
  filtered: boolean,
  shadowed: boolean,
): Steps<Ends> {
  if (yield* execFeeds(walker, stmt, given, scope)) scope.execStdin = true;
  const timed = walker.timed.has(stmt);
  const found = yield* program(walker, given, scope, WRAPPERS, timed);
  const { words } = found;
  // The text read again has no redirection and no pipe (see fedShell), so a refusal stays one
  // where the statement has either: `r() { env -u A "$@" > /etc/x; }` writes /etc/x.
  const refused =
    found.runs?.kind === 'unknown-option' &&
    stmt.redirs.length === 0 &&
    !isFed(walker, stmt, scope);
  const split = splitCommand(walker, words, found, assigns, refused);
  if (split !== null) {
    const unsplit = simpleCommand(
      walker,
      stmt,
      words,
      found,
      assigns,
      scope,
      filtered,
      shadowed,
    );
    const by = yield* fedShell(walker, stmt, words, assigns, scope, filtered);
    const ends = yield* reread(
      walker,
      split,
      { kind: 'split', in: walker.script },
      scope,
      filtered,
      unsplit,
    );
    if (by !== null) yield { kind: 'unwalked', reason: 'unknown-text', by };
    return ends;
  }
  const started = yield* pastSplits(walker, found, assigns, scope);
  // A function gets the words as the shell makes them, not those of env -S.
  const lookup = functionAt(words, timed, scope);
  if (lookup === undefined)
    return yield* programRuns(
      walker,
      stmt,
      started.words,
      started,
      assigns,
      scope,
      filtered,
      shadowed,
    );
  const other = clone(scope);
  const { called } = lookup;
  // A first word that may name a function the walk cannot read, which may not be there
  // either: the walk reads the program the words name, as Claude Code, Codex and
  // ShellCheck read such a word, and the item says a function may run in its place (ADR
  // 0014). The function, where it runs, leaves the scope as a call the walk does not read
  // does, with no status the walk knows: a builtin's own exit, return, jump or test
  // status is one path of the two (bash: `env 'BASH_FUNC_[%%=() { return 1; }' bash -c
  // '[ -n x ] || echo B'` prints B).
  if (called.kind === 'any' || called.kind === 'imported') {
    const ran = yield* programRuns(
      walker,
      stmt,
      started.words,
      started,
      assigns,
      scope,
      filtered,
      true,
    );
    return merge(ran, unreadEnds(walker, other, OUTSIDE));
  }
  const command = simpleCommand(
    walker,
    stmt,
    words,
    lookup.found,
    assigns,
    scope,
    filtered,
    shadowed || called.kind === 'unknown' || called.kind === 'redefinable',
  );
  // A function that a script the walk did not read may have declared again or unset
  // (ADR 0014): the walk reads the body it knows, behind that layer, or the builtin or
  // program of the name, and where the script declared another, the call leaves the scope
  // as a call the walk does not read does.
  const redefined =
    called.kind === 'redefinable'
      ? unreadEnds(walker, clone(scope), OUTSIDE)
      : null;
  yield command;
  if (command.kind === 'unknown-program')
    return unreadEnds(walker, scope, walker.reach);
  const ran = yield* functionRuns(
    walker,
    stmt,
    called,
    command,
    assigns,
    scope,
    filtered,
    positionalFrom(words.slice(lookup.found.at + 1)),
  );
  if (called.kind === 'declared') return ran;
  // Where the function may not be declared, the builtin or program of the name runs.
  const ends = merge(
    ran,
    lookup.found.at === started.at && started.runs === null
      ? yield* builtinCall(
          walker,
          stmt,
          started.words,
          started,
          command,
          assigns,
          other,
          filtered,
        )
      : yield* programRuns(
          walker,
          stmt,
          started.words,
          started,
          assigns,
          other,
          filtered,
          shadowed || redefined !== null,
        ),
  );
  return redefined === null ? ends : merge(ends, redefined);
}

// The program the words name past the wrappers in front of it, when no function runs.
// `mayBeShadowed` says a function or an alias the walk cannot read may stand in front of
// its word.
function* programRuns(
  walker: Walker,
  stmt: Stmt,
  words: readonly Lexeme[],
  found: Found,
  assigns: readonly Assign[],
  scope: Scope,
  filtered: boolean,
  mayBeShadowed: boolean,
): Steps<Ends> {
  const command = simpleCommand(
    walker,
    stmt,
    words,
    found,
    assigns,
    scope,
    filtered,
    mayBeShadowed,
  );
  yield command;
  // A program word the walk does not know may name any builtin or function, which may
  // change anything of this shell, unless a wrapper runs it in a process of its own.
  if (command.kind === 'unknown-program')
    return found.wrappers.every(({ name }) => SHELL_PRECOMMANDS.has(name))
      ? unreadEnds(walker, scope, walker.reach)
      : next(scope);
  const environment = configEnvironment(
    walker,
    command,
    words,
    found,
    assigns,
    scope,
  );
  const runs = configuredRuns(found, command, environment);
  const inside = startedBy(walker, found);
  if (runs !== null) {
    yield* npmShimmed(
      found,
      environment,
      runner(inside, stmt, runs, command, scope, filtered),
    );
    // The word that may be an option of `command` or of another precommand may name a
    // builtin instead, which may change anything of this shell.
    return runs.kind === 'unknown-option' &&
      SHELL_PRECOMMANDS.has(command.name) &&
      found.wrappers.every(({ name }) => SHELL_PRECOMMANDS.has(name))
      ? unreadEnds(walker, scope, walker.reach)
      : next(scope);
  }
  return yield* npmShimmed(
    found,
    environment,
    builtinCall(inside, stmt, words, found, command, assigns, scope, filtered),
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
// POSIX mode (sh) and dash 0.5.13 find each special builtin first, and zsh 5.9 the clauses
// export, readonly, typeset, local and declare. The row of bash 5.3 holds in POSIX mode
// only, and so does the row of sh where bash is that sh (see builtinFirst). bash's special
// builtins hold `source` too (Bash Reference Manual, 4.4 Special Builtins; 6.11 Bash and
// POSIX, 18).
const BUILTINS_FIRST: Readonly<Record<ShellVariant, ReadonlySet<string>>> = {
  bash: new Set([...POSIX_SPECIAL, 'source']),
  posix: new Set(POSIX_SPECIAL),
  zsh: new Set(['export', 'readonly', 'typeset', 'local', 'declare']),
};

// The names that one shell read as sh runs as a builtin and another as a function of the
// name: bash in POSIX mode finds `source` first, and dash `local`.
const POSIX_EITHER: ReadonlySet<string> = new Set(['source', 'local']);

// Whether the shell finds a builtin before a function of `name`, null where the walk does
// not know and reads both. bash does in POSIX mode, but the walk is never sure of that: it
// keeps no readonly attribute and reads a declaration that bash refuses as if it ran
// (`readonly POSIXLY_CORRECT; set -o posix` and `export -z POSIXLY_CORRECT=1` leave the
// mode off, probed in bash 5.3.9), and `enable -n` may have turned the builtin off. sh starts
// in the mode, which bash may leave and dash does not (probed in bash 5.3.9 as sh:
// `set +o posix; eval() { git push; }; eval ls` runs git push).
function builtinFirst(name: string, { options }: Scope): boolean | null {
  if (options.variant === 'posix' && POSIX_EITHER.has(name)) return null;
  if (!BUILTINS_FIRST[options.variant].has(name)) return false;
  if (options.variant === 'zsh') return true;
  if (options.variant === 'posix') return options.posix === true ? true : null;
  return options.posix === false ? false : null;
}

// The function a call of `name` runs (bash looks a word up after its expansions, `x=f;
// $x` calls f, unless it holds a `/`): one of the scope, or any function a script the
// walk did not read declared (see Shadowed). Undefined when the builtin or program runs.
// `imported`: no function of the name is declared, and the environment, whose rest is
// unknown, may have given one.
type Called =
  ShellFunction | { readonly kind: 'any' } | { readonly kind: 'imported' };

function lookupFunction(name: string, scope: Scope): Called | undefined {
  if (name.includes('/')) return undefined;
  const first = builtinFirst(name, scope);
  if (first === true) return undefined;
  const declared = scope.functions.get(name);
  if (declared === undefined) {
    if ('since' in scope.shadowed) return { kind: 'any' };
    // The environment may have given a function of any name.
    return scope.importsAny ? { kind: 'imported' } : undefined;
  }
  return declared.kind === 'declared' && first === null
    ? { kind: 'maybe', declaration: declared.declaration }
    : declared;
}

// The first word of a command that names a function, past the `time` keyword's options
// and zsh's noglob and nocorrect, with the words before it, and the function.
function functionAt(
  words: readonly Lexeme[],
  timed: boolean,
  scope: Scope,
): { readonly found: Found; readonly called: Called } | undefined {
  const wrappers: Taken[] = [];
  let at = 0;
  if (timed) {
    const options = unwrap(TIME_KEYWORD, words, 0).next;
    if (options?.kind === 'next' && options.at < words.length) {
      wrappers.push({ name: 'time', from: 0, to: options.at });
      at = options.at;
    }
  }
  for (; at < words.length; at += 1) {
    const name = nth(words, at).value;
    if (name === null) return undefined;
    const called = lookupFunction(name, scope);
    if (called !== undefined)
      return {
        found: foundAt(words, at, wrappers, scope),
        called,
      };
    if (!FUNCTION_PRECOMMANDS.has(name)) return undefined;
    wrappers.push({ name, from: at + 1, to: at + 1 });
  }
  return undefined;
}

// The call of a function, one the walk reads at the call, or one it does not.
function* functionRuns(
  walker: Walker,
  stmt: Stmt,
  called: ShellFunction,
  by: ProgramCommand,
  assigns: readonly Assign[],
  scope: Scope,
  filtered: boolean,
  positional: Positional,
): Steps<Ends> {
  if (called.kind === 'unknown') return yield* unknownCall(walker, by, scope);
  return yield* functionCall(
    called.kind === 'redefinable' ? behindUnseenLayer(walker) : walker,
    stmt,
    called.declaration,
    by,
    assigns,
    scope,
    filtered,
    positional,
  );
}

// `export`, `declare`, `local`, `typeset` or `readonly`, a clause of mvdan/sh, or one the
// walk reads from a call of sh (see posixDeclaration). The assignments before it stay
// after it where the shell keeps them (see keptPrefix).
function* declClause(
  walker: Walker,
  stmt: Stmt,
  cmd: DeclClause,
  scope: Scope,
  filtered: boolean,
): Steps<Ends> {
  yield* substitutions(walker, stmt, cmd.assigns, scope);
  yield* substitutions(walker, stmt, cmd.args, scope);
  const keeps = keptPrefix(
    scope.options,
    cmd.variant?.value ?? '',
    cmd.assigns.some((assign) => assign.name?.value === 'POSIXLY_CORRECT'),
  );
  const after =
    keeps === false
      ? (ends: Ends) => ends
      : keepPrefix(walker, cmd.assigns, keeps, scope);
  // mvdan/sh reads `export`, `declare`, `local`, `typeset` and `readonly` as a clause,
  // but bash runs a function of the name in their place.
  const called =
    cmd.variant === null ? undefined : lookupFunction(cmd.variant.value, scope);
  if (called === undefined || cmd.variant === null)
    return after(next(declare(walker, cmd, scope)));
  return after(
    yield* clauseCall(
      walker,
      stmt,
      [litWord(cmd.variant), ...cmd.args.map(assignWord)],
      cmd.assigns,
      called,
      scope,
      filtered,
      (other) => next(declare(walker, cmd, other)),
    ),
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
): Steps<Ends> {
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
    foundAt(words, 0, [], scope),
    assigns,
    scope,
    filtered,
    called.kind === 'unknown' ||
      called.kind === 'imported' ||
      called.kind === 'redefinable',
  );
  const redefined =
    called.kind === 'redefinable'
      ? unreadEnds(walker, clone(scope), OUTSIDE)
      : null;
  yield command;
  // A function the environment may have given runs, or the clause does (see programCall).
  if (called.kind === 'imported')
    return merge(clause(scope), unreadEnds(walker, other, OUTSIDE));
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
          positionalFrom(words.slice(1)),
        )
      : unreadEnds(walker, scope, walker.reach);
  if (called.kind === 'declared') return ran;
  const ends = merge(ran, clause(other));
  return redefined === null ? ends : merge(ends, redefined);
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
// of the call, its words as the positional parameters. A `return` leaves it, and what its
// `local` hid and the positional parameters are the caller's again.
function* functionCall(
  walker: Walker,
  stmt: Stmt,
  declaration: Declaration,
  by: ProgramCommand,
  assigns: readonly Assign[],
  scope: Scope,
  filtered: boolean,
  positional: Positional,
): Steps<Ends> {
  if (walker.calls >= CALL_DEPTH) {
    yield { kind: 'unwalked', reason: 'depth', by };
    return unreadEnds(walker, scope, OUTSIDE);
  }
  return yield* functionBody(
    walker,
    stmt,
    declaration,
    assigns,
    scope,
    filtered,
    walker.calls + 1,
    positional,
  );
}

// The body of a function as one call runs it; `calls` counts the calls it runs in, which
// a zsh function with no name does not add to: it cannot call itself.
function* functionBody(
  walker: Walker,
  stmt: Stmt,
  declaration: Declaration,
  assigns: readonly Assign[],
  scope: Scope,
  filtered: boolean,
  calls: number,
  positional: Positional,
): Steps<Ends> {
  const stdin = fedStdin(walker, stmt, scope);
  const body: Walker = {
    parser: walker.parser,
    files: walker.files,
    npm: walker.npm,
    interactive: walker.interactive,
    source: declaration.source,
    depth: walker.depth,
    rereads: walker.rereads,
    outer: walker,
    oneRead: declaration.oneRead,
    top: declaration.top,
    remote: walker.remote,
    unseenLayer: walker.unseenLayer,
    repeated: walker.repeated,
    rewritten: walker.rewritten,
    script: declaration.script,
    timed: new Set(),
    piped: new Map(
      stdin.kind === 'none'
        ? []
        : [[declaration.body, stdin.kind === 'text' ? stdin : null]],
    ),
    path: [...declaration.path],
    substitution: walker.substitution,
    reach: { loops: 0, function: true },
    calls,
    silent: walker.silent,
    expands: declaration.aliases,
    memo: walker.memo,
    ignoresErrexit: walker.ignoresErrexit,
  };
  // The call's own assignments (`x=git f`) hold for the call, exported to what it runs,
  // as a `local -x` would (bash 5.3, and sh).
  // zsh saves the options of each call (Src/exec.c doshfunc), see Frame.
  const frame: Frame = {
    positional: scope.positional,
    hidden: new Map(),
    unnamed: null,
    restores:
      scope.options.variant === 'zsh'
        ? { saved: scope.options, paths: 'all' }
        : null,
  };
  scope.locals.push(frame);
  scope.positional = positional;
  for (const assign of assigns) {
    const name = assign.name === null ? null : target(scope, assign.name.value);
    if (name === null) {
      forgetAll(scope);
      continue;
    }
    if (!frame.hidden.has(name))
      frame.hidden.set(name, scope.variables.get(name));
    assignVariable(walker, assign, scope);
    exportVariable(scope, name);
  }
  // A POSIXLY_CORRECT of the call turns POSIX mode on for it (probed: `f() { echo
  // of=~/x; }; POSIXLY_CORRECT=1 f` prints of=~/x); the return gives the mode back.
  if (frame.hidden.has('POSIXLY_CORRECT')) posixFollows(scope);
  const ends = yield* statement(body, declaration.body, scope, filtered);
  const out: Ends = new Map();
  for (const [edge, at] of ends)
    if (edge === 'exit') add(out, edge, returned(at, false));
    else add(out, edge === 'return' ? 'next' : edge, returned(at, true));
  return out;
}

// A call of a function whose body the walk does not read: an unwalked script, after which
// the scope is unknown.
function* unknownCall(
  walker: Walker,
  by: ProgramCommand,
  scope: Scope,
): Steps<Ends> {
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
  assigns: readonly Assign[],
  scope: Scope,
  filtered: boolean,
): Steps<Ends> {
  // A program such as nohup or timeout runs a builtin in a child process: this shell
  // stays in its folder.
  const kept = yield* program(
    walker,
    words,
    scope,
    SHELL_PRECOMMANDS,
    walker.timed.has(stmt),
  );
  const builtin = words.slice(kept.at);
  const name = builtin[0]?.written ?? '';
  const skipped = isShadowed(scope.shadowed, name)
    ? next(clone(scope))
    : new Map<Edge, Scope>();
  const prefix = posixlyPrefix(command.assignments);
  // `command` and `builtin` take a special builtin's special properties away (probed:
  // `POSIXLY_CORRECT=1 command eval :; echo of=~/x` expands the ~, `G=1 command :` keeps
  // no G in dash and sh as bash).
  const keeps = wrappedBy(kept.wrappers, 'command', 'builtin')
    ? false
    : keptPrefix(scope.options, name, prefix !== undefined);
  const runs = (prefixed: readonly Assign[]) =>
    builtinRuns(
      walker,
      stmt,
      words,
      found,
      builtin,
      command,
      prefixed,
      scope,
      filtered,
      kept.wrappers,
    );
  if (keeps !== false) {
    const after = keepPrefix(walker, assigns, keeps, scope);
    return merge(after(yield* runs([])), skipped);
  }
  return merge(
    yield* posixlyPrefixed(prefix, scope, () => runs(assigns)),
    skipped,
  );
}

// How the shell keeps the assignments before the builtin `name` (see KeptPrefix), or
// false where it gives them back after it: it keeps them after a POSIX special builtin in
// POSIX mode, which dash is always in and bash is in as `set -o posix` or a
// POSIXLY_CORRECT says, one of the prefix too (`posixly`; probed: `POSIXLY_CORRECT=1 G=1
// :` keeps G in bash). dash's `local` is special too and bash's is not (probed: `f() {
// G=1 local H; }; f; echo ${G-u}` prints 1 in dash, u in sh as bash). The `.` of zsh is
// left to sourcePrefix.
function keptPrefix(
  options: ShellOptions,
  name: string,
  posixly: boolean,
): KeptPrefix | false {
  if (!isBashOptions(options)) return false;
  const posix = posixly || options.posix;
  if (options.variant === 'bash')
    return POSIX_SPECIAL.includes(name) && posix !== false
      ? { kept: posix, exported: true }
      : false;
  if (POSIX_SPECIAL.includes(name))
    return { kept: posix === true ? true : null, exported: null };
  return name === 'local' ? { kept: null, exported: false } : false;
}

// A POSIXLY_CORRECT prefix of a builtin that does not keep it (see keptPrefix) sets the
// variable, exported, while the builtin runs, and with it POSIX mode (variables.c
// sv_strict_posix; probed: `POSIXLY_CORRECT=1 command eval 'echo of=~/x'` prints
// of=~/x). After it the variable is what it was, and the mode with it, or, where the
// builtin changed it (`unset POSIXLY_CORRECT` in eval's text unsets both, probed), the
// join of the two.
function* posixlyPrefixed(
  prefix: Word | undefined,
  scope: Scope,
  runs: () => Steps<Ends>,
): Steps<Ends> {
  if (prefix === undefined || !isBashOptions(scope.options))
    return yield* runs();
  const held = scope.variables.get('POSIXLY_CORRECT');
  exportPrefix(prefix, scope);
  const during = scope.variables.get('POSIXLY_CORRECT');
  const ends = yield* runs();
  for (const end of ends.values()) {
    const now = end.variables.get('POSIXLY_CORRECT');
    end.variables.put(
      'POSIXLY_CORRECT',
      sameVariable(now, during) ? held : joinVariable(held, now),
    );
    posixFollows(end);
  }
  return ends;
}

function* builtinRuns(
  walker: Walker,
  stmt: Stmt,
  words: readonly Lexeme[],
  found: Found,
  builtin: readonly Lexeme[],
  command: ProgramCommand,
  assigns: readonly Assign[],
  scope: Scope,
  filtered: boolean,
  wrappers: WrapperNames,
): Steps<Ends> {
  const name = builtin[0]?.written ?? '';
  // `test` and `[` with operands the walk knows pass or fail as the shell's would.
  if (name === 'test' || name === '[') {
    const passed = testStatus(
      name,
      builtin.slice(1).map(({ value, node }) => {
        const fields = wordFields(walker.source, node, scope, 'word');
        return fields?.length === 1 && fields[0] === value ? value : null;
      }),
      scope.options,
    );
    if (passed !== null)
      return new Map([[passed ? 'passed' : 'failed', scope]]);
  }
  const edges = jumps(walker, builtin);
  if (edges !== null)
    return new Map(
      edges.map((edge, i) => [edge, i === 0 ? scope : clone(scope)]),
    );
  // zsh's chdir is its cd (zshbuiltins(1)).
  const folder =
    name === 'chdir' && scope.options.variant === 'zsh'
      ? cd
      : FOLDER_BUILTINS.get(name);
  if (folder !== undefined) {
    yield* runs(walker, stmt, words.slice(found.at), command, scope, filtered);
    return changeFolder(builtin, folder, command, scope);
  }
  if (name === 'unset') unset(builtin, scope);
  else if (WRITERS.has(name))
    writeBesideMode(scope, () => {
      writeVariables(walker, stmt, builtin, scope);
    });
  else if (name === 'alias') defineAliases(walker, builtin, scope);
  else if (name === 'unalias') unalias(walker, builtin, scope);
  else if (name === 'set') {
    setShellOptions(scope, setCommand(scope.options, values(builtin)));
    writeArraySet(scope, arraySet(scope.options.variant, values(builtin)));
    const given = setPositional(builtin, scope);
    if (given !== undefined) scope.positional = given;
  } else if (name === 'shift') scope.positional = shifted(builtin, scope);
  // A `local` of sh that the walk does not read as a declaration (`command local -`, see
  // posixDeclaration).
  else if (name === 'local' && scope.options.variant === 'posix') {
    const given = builtin.slice(1).map(({ value }) => value);
    saveOptions(scope, given.every((value) => value !== null) ? given : null);
  } else if (name === 'shopt')
    setShellOptions(scope, shoptCommand(scope.options, values(builtin)));
  // The walk does not follow the options zsh's setopt and unsetopt set.
  else if (
    scope.options.variant === 'zsh' &&
    (name === 'setopt' || name === 'unsetopt')
  )
    setShellOptions(scope, forgetOptions(scope.options));
  else if (scope.options.variant === 'zsh' && name === 'emulate') {
    const emulated = emulateCommand(scope.options, values(builtin));
    if (emulated.kind === 'sets') scope.options = emulated.options;
    else {
      // The command runs in this shell like eval's text, in the emulation; then emulate
      // gives back the options it had before. Where the walk does not know every word,
      // any one of the texts may run, or none, and the options after are unknown.
      const runs = emulated.kind === 'runs';
      const texts = runs ? [emulated.text] : emulated.texts;
      const after = runs ? scope.options : emulated.options;
      const ends: Ends = runs ? new Map<Edge, Scope>() : next(clone(scope));
      for (const text of texts) {
        const at = clone(scope);
        at.options = emulated.options;
        if (text === null) {
          yield { kind: 'unwalked', reason: 'unknown-text', by: command };
          merge(ends, unreadEnds(walker, at, walker.reach));
        } else
          merge(
            ends,
            yield* reread(
              walker,
              text,
              { kind: 'emulate', in: walker.script },
              at,
              filtered,
              command,
            ),
          );
      }
      for (const end of ends.values()) end.options = after;
      return ends;
    }
  } else if (name === 'enable') enable(walker, builtin, scope);
  else if (name === 'source' || name === '.')
    return yield* sourceFile(
      walker,
      builtin,
      command,
      assigns,
      scope,
      filtered,
      wrappers,
    );
  else if (name === 'trap') {
    yield* trap(walker, builtin, command, scope, filtered);
    return next(scope);
  } else if (name === 'eval') {
    // eval joins its arguments, the fields of its words, and runs them as a script of this
    // shell.
    const given = builtin.slice(1).flatMap(eachField);
    const script = joinedScript(
      given[0]?.written === '--' ? given.slice(1) : given,
    );
    if (script !== null)
      return yield* reread(
        walker,
        script,
        { kind: 'eval', in: walker.script },
        scope,
        filtered,
        command,
      );
    yield { kind: 'unwalked', reason: 'unknown-text', by: command };
    return unreadEnds(walker, scope, walker.reach);
  }
  yield* runs(walker, stmt, words.slice(found.at), command, scope, filtered);
  return next(scope);
}

// `unset NAME` removes the variable NAME, with its export and attributes, or, when it has
// no variable of that name, its function; -f names functions only and -v variables only.
// A name the walk does not know may be any. An unset IFS splits as the default one does.
// The positional parameters `set` gives (POSIX XCU `set`; bash 5.3 set.def; zsh bin_set):
// the words after its options, from `--` or the first word that is no option on, none
// where `--` ends the words; undefined where no word follows the options (`set -e`),
// which leaves them as they were. `-` ends the options too in bash and dash, and with no
// word after it leaves them. An `-o` or `+o` takes the next word as its name, zsh's -A
// and +A set an array instead, and its -s sorts them, which the walk does not do. Null
// where an option word is one the walk does not know.
function setPositional(
  builtin: readonly Lexeme[],
  scope: Scope,
): Positional | undefined {
  const zsh = scope.options.variant === 'zsh';
  let sorted = false;
  for (let at = 1; at < builtin.length; at += 1) {
    const word = nth(builtin, at).value;
    if (word === null) return null;
    const ends = word === '--' || word === '-';
    if (ends || !/^[-+]./.test(word)) {
      const from = ends ? at + 1 : at;
      if (word === '-' && from === builtin.length) return undefined;
      if (sorted) return null;
      return positionalFrom(builtin.slice(from));
    }
    const letters = word.slice(1);
    if (zsh && letters.includes('A')) return undefined;
    if (zsh && letters.includes('s')) sorted = true;
    if (letters.endsWith('o')) at += 1;
  }
  return undefined;
}

// The positional parameters after `shift [N]`: the first N gone (1 with no N), or as they
// were where N is more than there are, which bash and zsh refuse and dash ends the shell
// on (probed: `set -- a b c; shift 5`). zsh's -p shifts from the end, and a name after N
// shifts that array instead. Null where the walk does not know N.
function shifted(builtin: readonly Lexeme[], scope: Scope): Positional {
  const { positional } = scope;
  const words = builtin.slice(1).map(({ value }) => value);
  const zsh = scope.options.variant === 'zsh';
  const fromEnd = zsh && words[0] === '-p';
  const [count, ...names] = fromEnd ? words.slice(1) : words;
  if (zsh && names.length > 0) return positional;
  if (count === null || positional === null) return null;
  const n = count === undefined ? 1 : DECIMAL.test(count) ? Number(count) : -1;
  if (n < 0 || n > positional.length) return positional;
  return fromEnd
    ? positional.slice(0, positional.length - n)
    : positional.slice(n);
}

function unset(words: readonly Lexeme[], scope: Scope): void {
  let at = 1;
  let only = '';
  for (; at < words.length; at += 1) {
    const flags = nth(words, at).value;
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
        for (const name of scope.variables.names())
          scope.variables.update(name, (variable) => ({
            ...variable,
            set: variable.set && { ...variable.set, paths: 'some' },
          }));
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
    if (
      (scope.variables.value(variable) ?? null) === null &&
      !only.includes('v')
    )
      maybeUnset(scope, [variable]);
    unexportVariable(scope, variable);
    scope.variables.update(variable, (held) => ({
      ...held,
      set: undefined,
      integer: undefined,
    }));
    if (scope.variables.get(variable).nameref === undefined)
      scope.variables.unset(variable);
  }
}

// zsh's `set -A NAME WORD…` writes the array NAME as `NAME=(WORD…)` does (see ArraySet),
// the arrays zsh ties to PATH and CDPATH too.
function writeArraySet(scope: Scope, array: ArraySet | 'unknown' | null): void {
  if (array === null) return;
  if (array === 'unknown') forgetAll(scope);
  else assignElements(scope, array.name, array.values, array.how);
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

// enable may turn off each builtin it names, or load another in its place, which the walk
// does not tell apart from giving one back: each word may now run something other than
// its builtin. A word the walk does not know may name any builtin.
function enable(walker: Walker, words: readonly Lexeme[], scope: Scope): void {
  const values = words
    .slice(1)
    .flatMap(({ value }) => (value === null ? [] : [value]));
  if (values.length < words.length - 1) unread(walker, scope);
  else shadow(scope, values);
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

// The environment a package runner reads its config from, as far as the line can set it:
// the command's on this machine; on another machine only the variables the line sets
// there, as the rest is that machine's own, a layer in front of the runner's program that
// flags it (see simpleCommand; #9051, ADR 0014), as an unseen function is.
function configEnvironment(
  walker: Walker,
  command: ProgramCommand,
  words: readonly Lexeme[],
  found: Found,
  assigns: readonly Assign[],
  scope: Scope,
): Environment {
  if (command.place.kind === 'local') return command.place.environment;
  const { variables } = commandEnvironment(
    walker,
    words,
    found,
    assigns,
    scope,
  );
  return { variables, rest: 'unset' };
}

// Whether `environment` may hold a non-empty variable whose name `name` matches.
function configMaySet(environment: Environment, name: RegExp): boolean {
  const { variables, rest } = environment;
  if (rest !== 'unset') return true;
  return [...variables].some(
    ([variable, value]) =>
      name.test(variable) &&
      value.kind !== 'unset' &&
      !(value.kind === 'set' && value.value === ''),
  );
}

// Whether npm's environment may set a key of its config: @npmcli/config's loadEnv reads
// each non-empty npm_config_* variable, in any case, with `_` for `-`.
const npmConfigMaySet = (environment: Environment, key: string): boolean =>
  configMaySet(
    environment,
    new RegExp(`^npm_config_${key.replaceAll('-', '[-_]')}$`, 'i'),
  );

// The names under which pnpm 12 (12.29.0) reads node-options from its environment, which
// pnpm exec exports to its command as NODE_OPTIONS: pnpm_config_<key> in lower case or
// PNPM_CONFIG_<KEY> in upper case, with `_` for `-`, and a non-empty value (probed:
// `PNPM_CONFIG_NODE_OPTIONS=--require=hook.cjs pnpm exec node -e 0` runs hook.cjs, also
// under `pnpm exec -c`; pnpm_config_NODE_OPTIONS, PNPM_CONFIG_node_options,
// pnpm_config_node-options and npm_config_node_options run nothing). Of pnpm's other
// keys, script-shell changed nothing for pnpm exec. pnpm dlx, pnpx and pnx ran the hook
// under neither name, so they are not runners here.
const PNPM_NODE_OPTIONS =
  /^(?:pnpm_config_node_options|PNPM_CONFIG_NODE_OPTIONS)$/;

// pnpm exec puts pnpm's node-gyp-bin on PATH, whose node-gyp runs "$npm_config_node_gyp"
// "$@" under that exact name (pnpm 12.29.0; probed: `npm_config_node_gyp=…/evil.js pnpm
// exec node-gyp --version` tried to run evil.js, and the pnpm_config_ and PNPM_CONFIG_
// forms ran the bundled node-gyp).
const PNPM_NODE_GYP = /^npm_config_node_gyp$/;

// Whether a runner's environment may set the program its node-gyp shim runs.
const nodeGypMaySet = (found: Found, environment: Environment): boolean =>
  (found.runners.includes('npm') && npmConfigMaySet(environment, 'node-gyp')) ||
  (found.runners.includes('pnpm exec') &&
    configMaySet(environment, PNPM_NODE_GYP));

// What runs past the wrappers, with npm's config from its environment. Of npm 12's config
// keys, the PROGRAM_KEYS (npm-exec.ts) name a program or code that npm exec reaches
// besides its command, and a call gives npm with no command its script (with a command,
// npm refuses it). The others change where npm runs (prefix, workspace, workspaces,
// include-workspace-root: a folder the walk does not know already), which package gives
// the binary (package, yes, registry…), or how npm logs and installs, not the program.
// pnpm exec reads node-options too (PNPM_NODE_OPTIONS).
function configuredRuns(
  found: Found,
  by: ProgramCommand,
  environment: Environment,
): Runs | null {
  if (found.runs?.kind === 'unknown-option') return found.runs;
  const npm =
    found.runners.includes('npm') &&
    (PROGRAM_KEYS.some((key) => npmConfigMaySet(environment, key)) ||
      (found.runs?.kind === 'stdin' && npmConfigMaySet(environment, 'call')));
  const pnpm =
    found.runners.includes('pnpm exec') &&
    configMaySet(environment, PNPM_NODE_OPTIONS);
  const nodeGyp = by.name === 'node-gyp' && nodeGypMaySet(found, environment);
  return npm || pnpm || nodeGyp ? { kind: 'npm-environment' } : found.runs;
}

// The steps of what npm exec and pnpm exec run: npm puts run-script's node-gyp-bin on
// PATH after each node_modules/.bin (@npmcli/run-script set-path.js), whose node-gyp runs
// `node "$npm_config_node_gyp"` (npm 12.2.3; probed: `npm_config_node_gyp=/tmp/evil.js
// npx -c 'node-gyp configure'` runs /tmp/evil.js). Where npm's environment may set
// node-gyp, each node-gyp program of the command on this machine is followed by the
// unwalked item of that key (see configuredRuns for the command itself). Any other bin
// that starts node-gyp is code the walk does not read anyway (ADR 0006).
function* npmShimmed<T>(
  found: Found,
  environment: Environment,
  steps: Steps<T>,
): Steps<T> {
  if (!nodeGypMaySet(found, environment)) return yield* steps;
  let step = steps.next();
  while (step.done !== true) {
    const item = step.value;
    const answer = yield item;
    if (
      item.kind === 'program' &&
      item.name === 'node-gyp' &&
      item.place.kind === 'local'
    )
      yield { kind: 'unwalked', reason: 'npm-environment', by: item };
    step = steps.next(answer);
  }
  return step.value;
}

function* runner(
  walker: Walker,
  stmt: Stmt,
  runs: Runs,
  by: ProgramCommand,
  scope: Scope,
  filtered: boolean,
): Steps<void> {
  if (runs.kind === 'stdin') {
    // The shell of npm exec with no command: with no tty, sh reads its script from stdin.
    const script = stdinScript(walker, stmt, scope);
    if (script.kind === 'unknown')
      yield { kind: 'unwalked', reason: 'unknown-text', by };
    else if (script.kind === 'text')
      yield* nested(
        walker,
        script,
        'posix',
        shellStart(walker, by),
        filtered,
        by,
      );
    return;
  }
  if (runs.kind !== 'sh') {
    yield { kind: 'unwalked', reason: runs.kind, by };
    return;
  }
  if (runs.script === null) {
    yield { kind: 'unwalked', reason: 'unknown-text', by };
    return;
  }
  yield* nested(
    walker,
    argument(walker, runs.script),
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
        remote: null,
        unseenLayer: false,
        repeated: false,
        oneRead: false,
      }
    : {
        ...ELSEWHERE,
        remote: walker.remote,
        unseenLayer: walker.unseenLayer,
      };
}

// Sets POSIXLY_CORRECT as a prefix sets it, exported, and POSIX mode with it.
function exportPrefix(prefix: Word, scope: Scope): void {
  setVariable(
    scope,
    'POSIXLY_CORRECT',
    prefix.kind === 'known' ? prefix.value : null,
  );
  exportVariable(scope, 'POSIXLY_CORRECT');
  posixFollows(scope);
}

// The value of the last POSIXLY_CORRECT of a command's prefix.
const posixlyPrefix = (assignments: readonly Assignment[]): Word | undefined =>
  assignments.findLast(({ name }) => name === 'POSIXLY_CORRECT')?.value;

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
  const first = nth(words, 0);
  const rest = words.slice(1);
  const extra = WRITERS.get(first.written) ?? [];
  const printfTarget = /^-v(.*)$/s.exec(rest[0]?.written ?? '');
  if (first.written === 'printf' && printfTarget === null) return;
  const values = rest.map(({ value }) => value);
  if (!values.every((value) => value !== null)) {
    forgetAll(scope);
    return;
  }
  for (const name of [...extra, ...values]) {
    // `read 'a[i]'` evaluates the index as arithmetic.
    const element = elementName(name);
    if (element !== null && !holdsNoWrite(scope, element.index))
      forgetAll(scope);
    const plain = /^[a-z_]\w*/i.exec(name);
    if (plain !== null) forget(scope, plain[0]);
  }
  if (printfTarget !== null) {
    const attached = nth(printfTarget, 1);
    const [name, ...printed] =
      attached === '' ? values.slice(1) : [attached, ...values.slice(1)];
    const output = printfOutput(printed);
    if (name !== undefined && output !== null) setVariable(scope, name, output);
    return;
  }
  const fed = stdinFed(walker.source, walker.script, stmt, scope);
  const named = values.at(-1);
  if (
    first.written === 'read' &&
    named !== undefined &&
    fed.kind === 'text' &&
    (scope.variables.value('IFS') ?? DEFAULT_IFS) === DEFAULT_IFS &&
    scope.variables.value('IFS') !== null &&
    (values.length === 1 || (values.length === 2 && values[0] === '-r')) &&
    /^[a-z_]\w*$/i.test(named)
  ) {
    const line = nth(fed.text.split('\n'), 0).replaceAll(
      /^[ \t]+|[ \t]+$/g,
      '',
    );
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
      scope.unknownAliases ??= readyNow(walker);
      continue;
    }
    const definition = /^([^=\s/$`'"]+)=(.*)$/s.exec(value);
    if (!definition) continue;
    scope.aliases.set(nth(definition, 1), {
      text: nth(definition, 2),
      ready: readyNow(walker),
      definedIn: walker.script,
    });
    scope.unaliased.delete(nth(definition, 1));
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

// The values of a command's words, null where the walk does not know one.
const values = (words: readonly Lexeme[]): (string | null)[] =>
  words.map(({ value }) => value);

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
): Steps<void> {
  const operands = words.slice(words[1]?.written === '--' ? 2 : 1);
  const [action] = operands;
  if (action === undefined || /^-./.test(action.written)) return;
  const resetsAll =
    operands.length === 1 ||
    (action.value !== null && /^\d+$/.test(action.value));
  const resets =
    resetsAll || (action.value !== null && /^-?$/.test(action.value));
  const signals = (resetsAll ? operands : operands.slice(1)).map(({ value }) =>
    value === null ? null : exitSignal(scope.options.variant, value),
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
    scope.exit.add({ action: action.value, by, filtered, in: walker.script });
  if (signals.some((exits) => exits === false))
    yield* reread(
      walker,
      action.value,
      { kind: 'trap', in: walker.script },
      clone(scope),
      filtered,
      by,
    );
}

// Whether trap's operand `signal` names EXIT: bash takes EXIT and 0 in any case and
// refuses SIGEXIT ("invalid signal specification", bash 5.3), and zsh takes EXIT, SIGEXIT
// and 0 in capitals only (zsh 5.9). For dash, which the walk was not checked against,
// another spelling of EXIT may name it (null).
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
// it is not known. `unseen`: no alias of the word was read, and a script the walk did not
// read may have defined one; after an alias whose value ends in a blank, such a word is
// read as written.
function aliasCommand(
  walker: Walker,
  args: readonly SyntaxWord[],
  scope: Scope,
):
  | { readonly kind: 'alias'; readonly name: string; readonly command: null }
  | {
      readonly kind: 'alias';
      readonly name: string;
      readonly command: string;
      // The script whose `alias` defined the alias in the program's place.
      readonly definedIn: Script;
    }
  | { readonly kind: 'unseen' }
  | null {
  const readyAlias = (
    word: SyntaxWord | undefined,
  ):
    | {
        readonly kind: 'alias';
        readonly name: string;
        readonly text: string | null;
        readonly definedIn: Script;
      }
    // An alias of the word that a script the walk did not read defined, text unknown.
    | { readonly kind: 'unknown'; readonly name: string }
    | { readonly kind: 'unseen' }
    | null => {
    const [part, ...others] = word?.parts ?? [];
    if (part?.type !== 'Lit' || others.length > 0) return null;
    const alias = (walker.expands ?? scope.aliases).get(part.value);
    if (alias !== undefined)
      return isReady(walker, alias.ready) &&
        (walker.expands !== null || !isRemoved(walker, scope, part.value))
        ? {
            kind: 'alias',
            name: part.value,
            text: alias.text,
            definedIn: alias.definedIn,
          }
        : null;
    if (scope.unknownAliases !== null && isReady(walker, scope.unknownAliases))
      return { kind: 'unknown', name: part.value };
    // A script the walk did not read may have defined any alias.
    return 'since' in scope.shadowed && isReady(walker, scope.shadowed.since)
      ? { kind: 'unseen' }
      : null;
  };
  const first = readyAlias(args[0]);
  if (first === null || first.kind === 'unseen') return first;
  if (first.kind === 'unknown')
    return { kind: 'alias', name: first.name, command: null };
  let command = first.text;
  let at = 1;
  for (
    let following = readyAlias(args[at]);
    command !== null &&
    (following?.kind === 'alias' || following?.kind === 'unknown') &&
    /[ \t]$/.test(command);
    following = readyAlias(args[at])
  ) {
    command =
      following.kind === 'alias' && following.text !== null
        ? command + following.text
        : null;
    at += 1;
  }
  if (command === null)
    return { kind: 'alias', name: first.name, command: null };
  return {
    kind: 'alias',
    name: first.name,
    command: [
      command,
      ...args.slice(at).map((word) => nodeText(walker.source, word)),
    ].join(' '),
    definedIn: first.definedIn,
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
  const elements = scope.variables.get(expansion.param?.value ?? '').set
    ?.elements;
  if (elements === undefined) return null;
  return [...elements.map(quote), ...words].join(' ');
}

// Walks the text that eval, an alias or an array makes into a command, in `scope`:
// the same shell, at the same depth. `by` is the command that makes it.
function* reread(
  walker: Walker,
  script: string,
  source: ScriptSource,
  scope: Scope,
  filtered: boolean,
  by: ProgramCommand | UnknownProgramCommand,
): Steps<Ends> {
  if (walker.rereads >= NESTED_DEPTH) {
    // A known program word reads the text; an array in the program's place leaves it
    // unknown, so the command is yielded as one whose program the walk cannot name.
    yield by.kind === 'program'
      ? { kind: 'unwalked', reason: 'depth', by }
      : by;
    return unreadEnds(walker, scope, walker.reach);
  }
  return yield* walkScript(
    parsedFile(
      walker,
      source.kind === 'file' ? source.path : null,
      script,
      scope.options.variant,
    ),
    script,
    scope,
    {
      source,
      parser: walker.parser,
      files: walker.files,
      npm: walker.npm,
      interactive: walker.interactive,
      depth: walker.depth,
      filtered,
      remote: walker.remote,
      unseenLayer: walker.unseenLayer,
      repeated: walker.repeated,
      rewritten: walker.rewritten,
      rereads: walker.rereads + 1,
      outer: walker,
      oneRead: false,
      calls: walker.calls,
      silent: walker.silent,
      memo: walker.memo,
    },
  );
}

// The wrappers in front of a builtin, by name.
type WrapperNames = readonly { readonly name: string }[];

const wrappedBy = (wrappers: WrapperNames, ...names: string[]): boolean =>
  wrappers.some((wrapper) => names.includes(wrapper.name));

// The tree of `text` in `variant`: for the file at `path` the one this walk parsed before
// where its text and variant are the same, so a file each pass of a loop sources is
// parsed once; for a text of no file (eval's, an alias's) a new one.
function parsedFile(
  walker: Walker,
  path: string | null,
  text: string,
  variant: ShellVariant,
): File {
  const trees = walker.files?.trees;
  const kept = path === null ? undefined : trees?.get(path);
  if (kept?.text === text && kept.variant === variant) return kept.file;
  const { file } = walker.parser.parse(text, variant);
  if (path !== null) trees?.set(path, { text, variant, file });
  return file;
}

// The path of `name` from the folder `cwd`, as the kernel opens it: each `.` and empty part
// names the folder it is in, while a `..` stays, as the text cannot take it off where a
// link stands before it. Null where `cwd` is not known.
function fromFolder(cwd: string | null, name: string): string | null {
  let full = name;
  if (!name.startsWith('/')) {
    if (cwd === null) return null;
    full = `${cwd}/${name}`;
  }
  const parts = full.split('/').filter((part) => part !== '' && part !== '.');
  return `/${parts.join('/')}`;
}

// The text of `name` set on every path, undefined where it is unset on every path, null
// where the walk does not know.
function variableText(scope: Scope, name: string): string | null | undefined {
  const { set } = scope.variables.get(name);
  if (scope.variables.surelyUnset(name)) return undefined;
  return set?.paths === 'all' ? set.text : null;
}

// A file a shell tries for `. NAME` or `source NAME`: its path, null where the walk cannot
// name it, and whether the shell searches for it there (a folder of PATH, of bash's -p
// LIST, or zsh's folder before them) or reads it as named.
interface SourceTry {
  readonly path: string | null;
  readonly searched: boolean;
}

// The files a shell tries for `. NAME` or `source NAME`, in order. A name with a `/` is a
// path from the folder in each shell, but zsh, where path_dirs, which the walk does not
// follow, may hold, may search PATH for one that does not start with `/`, `./` or `../`
// too (zshoptions(1) PATH_DIRS). Else zsh's source
// tries the folder, then each entry of PATH, and zsh's `.` each entry of PATH
// (zshbuiltins(1)); bash's -p LIST each entry of LIST, and no folder after it; bash in
// POSIX mode, and so sh, whether bash or dash, each entry of PATH, whatever sourcepath
// says; bash with sourcepath on each entry of PATH, then reads NAME from the folder, and
// with it off reads NAME from the folder (bash 5.3 source.def; each probed). An empty entry
// is the folder; bash out of POSIX mode reads an entry that starts with `~` as HOME's
// (probed: `PATH='~/bin'; . bare.sh`), and dash and zsh as written.
// Where the file word of `.` or `source` stands: past bash's `-p PATH` and a `--`.
function sourceOperand(
  words: readonly (string | null)[],
  options: ShellOptions,
): number {
  let at = 1;
  if (options.variant === 'bash' && words[at] === '-p') at += 2;
  if (words[at] === '--') at += 1;
  return at;
}

function sourceTries(
  builtin: readonly Lexeme[],
  scope: Scope,
): readonly SourceTry[] {
  const { options } = scope;
  const words = builtin.map(({ value }) => value);
  const unknown = [{ path: null, searched: false }];
  const list =
    options.variant === 'bash' && words[1] === '-p'
      ? (words[2] ?? null)
      : undefined;
  const name = words[sourceOperand(words, options)];
  if (
    name === undefined ||
    name === null ||
    name === '' ||
    name.startsWith('-')
  )
    return unknown;
  const here = fromFolder(scope.cwd, name);
  if (name.includes('/')) {
    const plain = /^\.{0,2}\//.test(name);
    if (options.variant === 'zsh' && !plain) return unknown;
    return [{ path: here, searched: false }];
  }
  // An entry's folder as the shell reads it, null where the walk does not know it.
  const tilde = (entry: string): string | null => {
    if (!entry.startsWith('~') || !isBashOptions(options)) return entry;
    if (options.variant === 'posix' || options.posix === true) return entry;
    return options.posix === false ? tildeHome(scope, entry) : null;
  };
  const searched = (entries: string | null | undefined): SourceTry[] =>
    typeof entries === 'string' && entries !== ''
      ? entries.split(':').map((entry) => {
          const folder = entry === '' ? '.' : tilde(entry);
          return {
            path:
              folder === null
                ? null
                : fromFolder(scope.cwd, `${folder}/${name}`),
            searched: true,
          };
        })
      : [{ path: null, searched: true }];
  const path = searched(variableText(scope, 'PATH'));
  if (options.variant === 'zsh')
    return builtin[0]?.written === 'source'
      ? [{ path: here, searched: true }, ...path]
      : path;
  if (list !== undefined) return searched(list);
  if (options.posix === true) return path;
  if (options.posix === null) return unknown;
  if (options.sourcepath === true)
    return [...path, { path: here, searched: false }];
  return options.sourcepath === false
    ? [{ path: here, searched: false }]
    : unknown;
}

// The codes of Node's errors for a file that is there but that no shell can read: no
// permission (EACCES), a folder (EISDIR), a loop of links (ELOOP), and a path through a
// file (ENOTDIR).
const UNREADABLE = ['EACCES', 'EISDIR', 'ELOOP', 'ENOTDIR'] as const;

// What the host's reader gives for a path: the file's text, no such file (ENOENT), or a
// file that cannot be read (see UNREADABLE). Any other error is the host's failure and
// propagates (ADR 0005).
type FileRead =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'missing' }
  | {
      readonly kind: 'unreadable';
      readonly code: (typeof UNREADABLE)[number];
    };

function readFile(files: HostFiles, path: string): FileRead {
  try {
    return { kind: 'text', text: files.read(path) };
  } catch (error) {
    const code =
      typeof error === 'object' && error !== null && 'code' in error
        ? error.code
        : undefined;
    if (code === 'ENOENT') return { kind: 'missing' };
    const unreadable = UNREADABLE.find((each) => each === code);
    if (unreadable === undefined) throw error;
    return { kind: 'unreadable', code: unreadable };
  }
}

// The tree of a file the host's reader gave, or null where mvdan/sh cannot parse it: the
// shell may still run it (mvdan/sh's zsh grammar is not complete) or run the part before
// the error, so the walk does not know what it does. Only the line itself and the texts it
// holds throw ShellSyntaxError (ADR 0005).
function fileTree(
  walker: Walker,
  path: string,
  text: string,
  variant: ShellVariant,
): File | null {
  try {
    return parsedFile(walker, path, text, variant);
  } catch (error) {
    if (error instanceof ShellSyntaxError) return null;
    throw error;
  }
}

// `. FILE` and `source FILE` read FILE and run it in this shell, at this depth (see
// sourcePositional for the positional parameters its other words give it). A
// `return` in it ends the file, and the shell runs on after the command; in zsh a `break`
// or `continue` in it does not reach a loop around the command (probed). The shell reads
// the first file it tries that the host's reader gives (see sourceTries): a search skips a
// file that is not there, and bash's any it cannot read, while zsh and dash stop at one
// that is there and that they cannot read, which EACCES cannot tell from a folder they
// cannot search, so the walk does not know what it reads after one. A file the walk cannot
// name before it, no reader, or a file mvdan/sh cannot parse is an unwalked script. A file
// that sources itself stops at the depth limit, as eval's text does. A file on another
// machine is an unwalked script too (ADR 0012, #9033). Where the shell reads
// none, the command fails (see sourceFailed); a folder named as it is fails in bash, and
// zsh and dash read it as an empty file (probed). The command's own assignments
// (`NAME=v . FILE`) hold for the search and in the file (see sourcePrefix).
function* sourceFile(
  walker: Walker,
  builtin: readonly Lexeme[],
  command: ProgramCommand,
  assigns: readonly Assign[],
  scope: Scope,
  filtered: boolean,
  wrappers: WrapperNames,
): Steps<Ends> {
  const name = builtin[0]?.written ?? '';
  const after = sourcePrefix(walker, assigns, scope);
  const { options } = scope;
  // zsh walks the file in no loop: a `break` in it goes on to the next command.
  const reach =
    options.variant === 'zsh'
      ? { loops: 0, function: true }
      : { ...walker.reach, function: true };
  const unwalked = function* (): Steps<Ends> {
    yield { kind: 'unwalked', reason: 'unknown-text', by: command };
    return after(unreadEnds(walker, scope, { ...reach, function: false }));
  };
  // On another machine the file is that host's, which the host's reader does not give.
  if (walker.remote !== null) return yield* unwalked();
  let folder = false;
  for (const { path, searched } of sourceTries(builtin, scope)) {
    if (path === null || walker.files === null) return yield* unwalked();
    const read = readFile(walker.files, path);
    if (read.kind === 'missing') continue;
    if (read.kind === 'unreadable') {
      if (!searched) {
        folder = read.code === 'EISDIR';
        break;
      }
      if (options.variant === 'bash' || read.code !== 'EACCES') continue;
      return yield* unwalked();
    }
    if (fileTree(walker, path, read.text, options.variant) === null)
      return yield* unwalked();
    const back = sourcePositional(builtin, scope);
    const ends = yield* within(walker, reach, () =>
      reread(
        walker,
        read.text,
        { kind: 'file', path },
        scope,
        filtered,
        command,
      ),
    );
    const out: Ends = new Map();
    for (const [edge, at] of ends) {
      at.positional = back(at.positional);
      add(out, edge === 'return' ? 'next' : edge, at);
    }
    return after(out);
  }
  if (folder)
    return after(
      options.variant === 'bash' ? new Map([['failed', scope]]) : next(scope),
    );
  return after(sourceFailed(walker, name, scope, wrappers));
}

// The words after the file of a `.` or `source` may be the positional parameters of the
// file, which the walk does not follow: with words after the file they are unknown in it
// and after it. With none it runs with the caller's and they stay as it leaves them. Sets
// the file's parameters in `scope` and gives the function that makes those the file
// leaves the ones after the command.
function sourcePositional(
  builtin: readonly Lexeme[],
  scope: Scope,
): (left: Positional) => Positional {
  const given = builtin.slice(
    sourceOperand(values(builtin), scope.options) + 1,
  );
  if (given.length === 0) return (left) => left;
  scope.positional = null;
  return () => null;
}

// The paths out of a `.` or `source` that reads no file. bash's and zsh's go on where it
// failed. bash in POSIX mode, so sh, whether bash or dash, ends the shell, unless
// `command` runs it (bash's `builtin` does not stop it), or, in bash, the shell is
// interactive; interactive dash ends it too. dash has no `source`: a command it does not
// find fails and the shell goes on (bash 5.3 source.def; probed: bash --posix -i, `builtin
// .`, dash). zsh may end it too, under posix_builtins, which the walk does not follow.
function sourceFailed(
  walker: Walker,
  name: string,
  scope: Scope,
  wrappers: WrapperNames,
): Ends {
  const { options } = scope;
  const byCommand = wrappedBy(wrappers, 'command');
  const { interactive } = walker;
  let ends: 'next' | 'exit' | 'both' = 'next';
  if (options.variant === 'bash') {
    if (options.posix === null) ends = byCommand ? 'next' : 'both';
    else if (options.posix && !byCommand && interactive !== true)
      ends = interactive === false ? 'exit' : 'both';
  } else if (options.variant === 'posix') {
    if (byCommand) ends = 'next';
    else if (name === 'source' || interactive !== false) ends = 'both';
    else ends = 'exit';
  } else ends = 'both';
  if (ends === 'next') return new Map([['failed', scope]]);
  const out: Ends = new Map([['exit', scope]]);
  if (ends === 'both') out.set('failed', clone(scope));
  return out;
}

// What a `.` or `source` does with its own assignments (`NAME=v . FILE`): it sets each,
// exported, for the search and the file; after it bash and zsh give back what each held,
// while a POSIX special builtin keeps them, which the walk does not tell apart: each is
// the join of the two.
// POSIXLY_CORRECT is left to posixlyPrefixed, and the assignments that bash or sh may keep
// after a `.` to keepPrefix, before it runs (see builtinCall), which leaves none here.
// Gives the function that sets the paths out of the command as the assignments leave them.
function sourcePrefix(
  walker: Walker,
  assigns: readonly Assign[],
  scope: Scope,
): (ends: Ends) => Ends {
  const held = new Map<string, Variable>();
  for (const assign of assigns) {
    if (assign.name?.value === 'POSIXLY_CORRECT') continue;
    const written =
      assign.name === null ? null : target(scope, assign.name.value);
    if (written === null) {
      forgetAll(scope);
      continue;
    }
    if (!held.has(written)) held.set(written, scope.variables.get(written));
    assignVariable(walker, assign, scope);
    exportVariable(scope, written);
  }
  if (held.size === 0) return (ends) => ends;
  return (ends) => {
    for (const at of ends.values())
      for (const [written, was] of held)
        at.variables.put(written, joinVariable(was, at.variables.get(written)));
    return ends;
  };
}

interface NestedStart {
  readonly cwd: string | null;
  readonly environment: Environment;
  readonly remote: RemotePlace | null;
  readonly unseenLayer: boolean;
  readonly repeated: boolean;
  readonly oneRead: boolean;
}

// Another machine's shell starts with nothing of this one: no folder the walk knows, none
// of its variables and an environment the walk does not know.
const ELSEWHERE = {
  cwd: null,
  environment: {
    variables: new Map<string, EnvironmentValue>(),
    rest: 'unknown',
  },
  repeated: false,
  oneRead: false,
} as const;

// The startup files a shell runs before its script: files the walk cannot name (the
// user's $SHELL, su's login shell), or each file in turn, named from the scope the files
// before it left.
type StartupFiles =
  | { readonly kind: 'unknown' }
  | { readonly kind: 'files'; readonly files: readonly StartupFile[] };

const NO_FILES: StartupFiles = { kind: 'files', files: [] };
const UNKNOWN_FILES: StartupFiles = { kind: 'unknown' };

// One startup file, from the scope the files before it left: the shell reads the first of
// `paths` the host's reader gives, and none where the reader gives none of them, as no
// shell can read them (`first`; a null path is one the walk cannot name); or its build
// reads one of `paths`, which the walk cannot tell, so where more than one is there the
// file is one it does not follow (`build`); or its build may read one of `paths` or none,
// so where any is there the file is one it does not follow (`maybe-build`); or files the
// walk does not follow (zsh's login and interactive files), which are a layer in
// front of the script, as code in a file it reads that it cannot read is (ADR 0012,
// ADR 0014).
type StartupFile = (at: Scope) => StartupTries;
type StartupTries =
  | { readonly kind: 'first'; readonly paths: readonly (string | null)[] }
  | {
      readonly kind: 'build' | 'maybe-build';
      readonly paths: readonly string[];
    }
  | { readonly kind: 'not-followed' };

const first = (...paths: (string | null)[]): StartupTries => ({
  kind: 'first',
  paths,
});

// The first of `names` in the folder HOME names: bash and dash read `~/NAME`, which with
// HOME unset is the passwd entry's folder (see PASSWD_HOME).
const homeFile =
  (...names: string[]): StartupFile =>
  (at) => {
    const home = variableText(at, 'HOME');
    if (home === undefined) return PASSWD_HOME;
    return first(
      ...names.map((name) =>
        typeof home === 'string' ? fromFolder(at.cwd, `${home}/${name}`) : null,
      ),
    );
  };

// The path `~` or `~/REST` names in bash: HOME's folder, or null where HOME is not known
// or unset (bash then reads the passwd entry, which the walk does not know); `~NAME` is
// null too. Any other text is itself.
function tildeHome(scope: Scope, text: string): string | null {
  if (!text.startsWith('~')) return text;
  if (text !== '~' && !text.startsWith('~/')) return null;
  const home = variableText(scope, 'HOME');
  return typeof home === 'string' ? `${home}${text.slice(1)}` : null;
}

// The file a variable names (bash's BASH_ENV, ENV), from the folder, as the shell expands
// it as in double quotes (`$(…)` runs too), so a value with `$`, a backquote or a
// backslash is a file the walk does not name; an empty or unset one names none (bash 5.3).
// bash expands a leading `~` too, and dash does not, so in sh, which may be either, a
// value that starts with `~` is not known (probed: `BASH_ENV='~/env.sh' bash -c`).
const variableFile =
  (name: string, tilde: 'home' | 'unknown'): StartupFile =>
  (at) => {
    const value = variableText(at, name);
    if (value === undefined || value === '') return first();
    if (value === null || /[$`\\]/.test(value)) return first(null);
    let expanded: string | null = value;
    if (tilde === 'home') expanded = tildeHome(at, value);
    else if (value.startsWith('~')) expanded = null;
    return first(expanded === null ? null : fromFolder(at.cwd, expanded));
  };

// zsh's $ZDOTDIR/.zshenv, or $HOME/.zshenv with ZDOTDIR unset, or none with `rcs` off
// (zsh(1) STARTUP/SHUTDOWN FILES; Src/init.c sourcehome). With both unset zsh takes the
// passwd entry's folder (see PASSWD_HOME; probed: `env -i zsh -c 'echo $HOME'` printed
// the user's home, zsh 5.9.1), and sets HOME to it, so a HOME the walk does not know where
// the start gave none (`passwd`) is that folder, or one the build's zshenv set.
const zdotFile =
  (passwd: boolean): StartupFile =>
  (at) => {
    const rcs = at.options.variant === 'zsh' ? at.options.rcs : null;
    if (rcs === false) return first();
    const zdotdir = variableText(at, 'ZDOTDIR');
    const folder = zdotdir === undefined ? variableText(at, 'HOME') : zdotdir;
    if (zdotdir === undefined && passwd && rcs !== null && folder === null)
      return PASSWD_HOME;
    return first(
      rcs === null || typeof folder !== 'string'
        ? null
        : fromFolder(at.cwd, `${folder}/.zshenv`),
    );
  };

// A file in the passwd entry's folder, where HOME is unset (`env -i bash -i`): the user's
// own file of this machine, which no word of the line names, so it is a file the walk
// does not follow, as zsh's login files are (#9051, ADR 0014), not the line's own text.
const PASSWD_HOME: StartupTries = { kind: 'not-followed' };

// Whether a shell's start surely has no HOME, so that the shell takes the passwd entry's.
function givesNoHome({ variables, rest }: Environment): boolean {
  const home = variables.get('HOME');
  return home === undefined ? rest === 'unset' : home.kind === 'unset';
}

// `file` where it names none, else a file the walk does not know.
const namedUnknown =
  (file: StartupFile): StartupFile =>
  (at) => {
    const tries = file(at);
    return tries.kind === 'first' && tries.paths.length === 0
      ? tries
      : first(null);
  };

const fixedFile =
  (tries: StartupTries): StartupFile =>
  () =>
    tries;

// What a shell does as it starts, before its script: take the options its flags give (see
// shellFlags) over the ones its environment gives, run its startup files, change the
// options it changes after them (see afterFiles), and take the positional parameters its
// operands give (`bash -c TEXT NAME WORD…`, `bash -s WORD…`; none for a `-c` with no
// words after its name).
interface Startup {
  readonly positional: Positional;
  readonly files: StartupFiles;
  readonly options: (start: ShellOptions) => ShellOptions;
  readonly afterFiles: (options: ShellOptions) => ShellOptions;
  readonly interactive: boolean | null;
}

const NO_FLAGS = (start: ShellOptions): ShellOptions => start;

// Walks the script that a shell started by `by` runs, from `start` and its `startup`.
function* nested(
  walker: Walker,
  script: FedText,
  variant: ShellVariant,
  start: NestedStart,
  filtered: boolean,
  by: ProgramCommand,
  startup: Startup = {
    positional: [],
    files: NO_FILES,
    options: NO_FLAGS,
    afterFiles: NO_FLAGS,
    interactive: false,
  },
): Steps<void> {
  // A nested shell changes nothing of this one: a pass that only finds a scope skips it.
  if (walker.silent) return;
  if (walker.depth >= NESTED_DEPTH) {
    yield { kind: 'unwalked', reason: 'depth', by };
    return;
  }
  // The shell is a process of its own, which `by` starts.
  const scope = startScope(
    start.cwd,
    start.environment,
    variant,
    by.executionEnvironment,
  );
  scope.positional = startup.positional;
  // A shell that its environment gives no PWD sets it from getcwd, the path by the links
  // on disk, where the parent's folder is its own path, which may hold a link (bash 5.3
  // and zsh 5.9.1, after `unset PWD`; probed).
  const pwd = start.environment.variables.get('PWD');
  if (pwd === undefined || pwd.kind === 'unset')
    setVariable(scope, 'PWD', null);
  setShellOptions(scope, flagged(scope.options, startup.options));
  const started = yield* startupFiles(
    walker,
    startup,
    scope,
    start,
    filtered,
    by,
  );
  setShellOptions(started, startup.afterFiles(started.options));
  // A shell that starts with allexport on exports each variable it sets as it starts,
  // which the walk does not list (bash 5.3 exports BASH, IFS, UID and more), so every
  // name may be exported. The walk widens the scope after the startup files, whose paths
  // it reads from variables the environment gives, as none of those it sets names one.
  if (scope.options.allexport !== false)
    started.variables.unlisted = 'exported';
  yield* walkScript(
    walker.parser.parse(script.text, variant).file,
    script.text,
    started,
    {
      source: script.source,
      parser: walker.parser,
      files: walker.files,
      npm: walker.npm,
      interactive: startup.interactive,
      depth: walker.depth + 1,
      filtered,
      remote: start.remote,
      unseenLayer: start.unseenLayer,
      repeated: walker.repeated || start.repeated,
      rewritten: walker.rewritten,
      rereads: 0,
      outer: null,
      oneRead: start.oneRead,
      calls: 0,
      silent: false,
      memo: null,
    },
  );
}

// The scope a shell's script starts from after its startup files ran from `scope`, each
// in turn; a file it reads ran before the script was read, so what it defines counts from
// the script's first line (see startupFile). The startup files are a layer in front of the
// script, not its text (ADR 0014): the shell of another machine runs files the host's
// reader cannot give, and a file the walk reads may hold code it cannot read (NixOS's
// /etc/bashrc runs `eval "$(dircolors -b)"`), after which a later file may be one that
// code named. None of these yields an item: the script starts from what the walk does not
// know, so its words come back flagged mayBeShadowed. A file of this machine that the walk
// cannot tell from the start (no reader, a name from a value it does not know, which may be
// the line's own, a build it cannot tell, a file it does not follow) is an unwalked script
// by `by`, behind such code too (`BASH_ENV="$x" bash -l`), after which the script starts
// from what the walk does not know.
function* startupFiles(
  walker: Walker,
  startup: Startup,
  scope: Scope,
  start: NestedStart,
  filtered: boolean,
  by: ProgramCommand,
): Steps<Scope> {
  const { files } = startup;
  if (
    start.remote !== null &&
    (files.kind === 'unknown' || files.files.length > 0)
  )
    return unreadFrom(new Map(), scope);
  if (files.kind === 'unknown') {
    yield { kind: 'unwalked', reason: 'unknown-text', by };
    return unreadFrom(new Map(), scope);
  }
  const unnamed = files.files.map((file) => {
    const tries = file(scope);
    return (
      tries.kind !== 'not-followed' && tries.paths.some((path) => path === null)
    );
  });
  let at = scope;
  let hidden = false;
  for (const [i, file] of files.files.entries()) {
    const ran = yield* startupTries(
      walker,
      file(at),
      at,
      startup,
      start,
      filtered,
    );
    if (ran === null) {
      if (!hidden || unnamed.slice(i).includes(true))
        yield { kind: 'unwalked', reason: 'unknown-text', by };
      return unreadFrom(new Map(), at);
    }
    at = ran.scope;
    hidden ||= ran.hidden;
  }
  return at;
}

// A startup file the walk read: the scope after it, and whether it holds code the walk
// cannot read (see unseen).
interface StartupRan {
  readonly scope: Scope;
  readonly hidden: boolean;
}

// The startup file `tries` names, run from `at`, or null where the walk cannot tell the
// text the shell runs: a path the walk cannot name before the one the shell reads, no
// reader, or more than one file of a build's paths there where one may be read (see
// StartupTries). The shell reads no file that is there and that it cannot read, and bash
// stops at one in its list of login files (probed: an unreadable or folder ~/.bash_profile
// and no ~/.profile read after it).
function* startupTries(
  walker: Walker,
  tries: StartupTries,
  at: Scope,
  startup: Startup,
  start: NestedStart,
  filtered: boolean,
): Steps<StartupRan | null> {
  // A file the walk does not follow: the layer (see startupFiles).
  const layer = () => ({ scope: unreadFrom(new Map(), at), hidden: true });
  if (tries.kind === 'not-followed') return layer();
  const none = { scope: at, hidden: false };
  if (tries.paths.length === 0) return none;
  const { files } = walker;
  if (files === null) return null;
  const walked = (path: string, text: string) =>
    startupFile(walker, path, text, at, startup, start, filtered);
  if (tries.kind === 'first') {
    for (const path of tries.paths) {
      if (path === null) return null;
      const read = readFile(files, path);
      if (read.kind === 'missing') continue;
      if (read.kind === 'unreadable') return none;
      return yield* walked(path, read.text);
    }
    return none;
  }
  const there = tries.paths.flatMap((path) => {
    const read = readFile(files, path);
    return read.kind === 'missing' ? [] : [{ path, read }];
  });
  const texts = there.flatMap(({ path, read }) =>
    read.kind === 'text' ? [{ path, text: read.text }] : [],
  );
  const [file] = texts;
  if (file === undefined) return none;
  if (tries.kind === 'build' && there.length === 1)
    return yield* walked(file.path, file.text);
  // The build reads one of them, or none, which the walk cannot tell: a file of this
  // machine's build that no word of the line names, so one it does not follow (#9051).
  return layer();
}

// The steps of a startup file's walk without the scripts it does not read, which are the
// layer in front of the line's script (see startupFiles), and whether there was one. Where
// such a script may change the started shell (`eval`, `source`), the scope after it
// already flags the script's words; one that runs in a process of its own leaves the
// shell as it was.
function* unseen<T>(
  steps: Steps<T>,
): Steps<{ readonly value: T; readonly hidden: boolean }> {
  let hidden = false;
  let step = steps.next();
  while (step.done !== true)
    if (step.value.kind === 'unwalked') {
      hidden = true;
      step = steps.next();
    } else step = steps.next(yield step.value);
  return { value: step.value, hidden };
}

// A startup file of `text` run in a shell from `scope`. It is walked as `source` walks one,
// in the started shell, where a `return` ends the file, with no item for a script in it
// that the walk does not read (see unseen). A file mvdan/sh cannot parse is such a script
// too, after which the shell is one the walk does not know. An `exit` in it ends the shell
// before its script, which the walk still reads, from every path out of the file.
function* startupFile(
  walker: Walker,
  path: string,
  text: string,
  scope: Scope,
  startup: Startup,
  start: NestedStart,
  filtered: boolean,
): Steps<StartupRan> {
  const tree = fileTree(walker, path, text, scope.options.variant);
  if (tree === null)
    return { scope: unreadFrom(new Map(), scope), hidden: true };
  const { value: ends, hidden } = yield* within(
    walker,
    { loops: 0, function: true },
    () =>
      unseen(
        walkScript(tree, text, scope, {
          source: { kind: 'startup-file', path },
          parser: walker.parser,
          files: walker.files,
          npm: walker.npm,
          interactive: startup.interactive,
          depth: walker.depth + 1,
          filtered,
          remote: start.remote,
          unseenLayer: start.unseenLayer,
          repeated: walker.repeated || start.repeated,
          rewritten: walker.rewritten,
          rereads: 0,
          outer: walker,
          oneRead: false,
          calls: 0,
          silent: false,
          memo: null,
        }),
      ),
  );
  return { scope: joined(ends) ?? scope, hidden };
}

// The commands a command starts beside its own: a shell's script, or an unwalked item
// for that of a shell the walk does not read; the command of find
// -exec, -execdir, -ok or -okdir, up to `;` or `{} +`; xargs' command; the script ssh's
// host runs (its words, or else its stdin), read as bash; the script watch runs through
// sh -c, again and again; and the shell that docker run or exec starts in a container.
function* runs(
  walker: Walker,
  stmt: Stmt,
  given: readonly Lexeme[],
  by: ProgramCommand,
  scope: Scope,
  filtered: boolean,
): Steps<void> {
  const words = given.flatMap(eachField);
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
  if (UNREAD_SHELLS.has(name)) {
    // With no word after its name the shell reads its script from stdin, as nestedShell
    // reads bash's: nothing fed is the terminal, the user's and not the line's.
    if (words.length > 1 || stdinScript(walker, stmt, scope).kind !== 'none')
      yield { kind: 'unwalked', reason: 'unread-shell', by };
  } else if (name === 'find') {
    for (let i = 1; i < words.length; i += 1) {
      const where = FIND_RUNS.get(nth(words, i).written);
      if (where === undefined) continue;
      const end = words.findIndex(
        ({ written }, j) =>
          j > i &&
          (written === ';' ||
            (written === '+' && mayBePaths(nth(words, j - 1)))),
      );
      const last = words[end]?.written === '+' ? end - 1 : null;
      const command = words
        .slice(i + 1, end === -1 ? words.length : end)
        .map((word, j) => withPaths(word, i + 1 + j === last));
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
    const after = programOptions(XARGS, words);
    if (after?.kind === 'unknown-option')
      yield { kind: 'unwalked', reason: 'unknown-option', by };
    else if (after?.kind === 'next')
      // xargs puts words of its input in place of a string of its command (-I, -i, -J) or
      // after it, which the walk does not read (#9234).
      yield* started(
        { ...walker, rewritten: true },
        stmt,
        words.slice(after.at),
        cwd,
        scope,
        filtered,
      );
  } else if (name === 'ssh') {
    const after = programOptions(SSH, words);
    if (after?.kind === 'unknown-option') {
      yield { kind: 'unwalked', reason: 'unknown-option', by };
      return;
    }
    if (after?.kind !== 'next') return;
    // ProxyCommand, LocalCommand and KnownHostsCommand run a command on this machine, and
    // RemoteCommand one on the host (ssh_config(5)), which the walk does not read; a config
    // file -F names may hold any of them.
    for (const { name: option, value } of after.options)
      if (
        (option === '-F' && value !== 'none') ||
        (option === '-o' &&
          (value === null ||
            /^(?:ProxyCommand|LocalCommand|KnownHostsCommand|RemoteCommand)\s*[=\s]/i.test(
              value,
            )))
      )
        yield { kind: 'unwalked', reason: 'unknown-text', by };
    const remote = {
      ...ELSEWHERE,
      remote: { kind: 'remote', via: 'ssh' },
      unseenLayer: walker.unseenLayer,
    } as const;
    const command = words.slice(after.at);
    let script: Fed;
    if (command.length === 0) script = stdinScript(walker, stmt, scope);
    else {
      const joined = joinedScript(command);
      script = joined === null ? { kind: 'unknown' } : argument(walker, joined);
    }
    if (script.kind === 'unknown')
      yield { kind: 'unwalked', reason: 'unknown-text', by };
    else if (script.kind === 'text')
      yield* nested(walker, script, 'bash', remote, filtered, by);
  } else if (name === 'watch') {
    // watch joins its words and runs them through `sh -c`, again and again; with -x it
    // runs them as a command of their own.
    const after = programOptions(WATCH, words);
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
    const script = joinedScript(words.slice(after.at));
    if (script === null) yield { kind: 'unwalked', reason: 'unknown-text', by };
    else
      yield* nested(
        walker,
        argument(walker, script),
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
    const after = programOptions(SU, words);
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
      yield* nested(
        walker,
        argument(walker, after.script),
        'posix',
        user,
        filtered,
        by,
        {
          positional: [],
          files: UNKNOWN_FILES,
          options: NO_FLAGS,
          afterFiles: NO_FLAGS,
          interactive: false,
        },
      );
    } else if (after.kind === 'next')
      yield* nestedShell(
        walker,
        stmt,
        [nth(words, 0), ...words.slice(after.at)],
        'posix',
        user,
        scope,
        filtered,
        by,
        'login',
      );
  } else if (name === 'docker' || name === 'docker-compose') {
    const start = dockerCommand(words);
    if (start === null) return;
    if (start.kind === 'unknown-option') {
      yield { kind: 'unwalked', reason: 'unknown-option', by };
      return;
    }
    const inside = dockerArgv(words, start);
    if (inside === null) {
      yield { kind: 'unwalked', reason: 'unknown-text', by };
      return;
    }
    // With no words, the image's CMD runs in the container: part of the image, as its
    // ENTRYPOINT is, not a text of the line, so docker is the command (ADR 0014).
    if (inside.length === 0) return;
    // Otherwise the words go to the image's ENTRYPOINT, which the walk cannot read: they
    // are the program they name as an image with no ENTRYPOINT runs them, flagged (see
    // mayBeShadowed), with every command of a shell there.
    const found = yield* program(walker, inside, scope);
    const command = found.words.slice(found.at);
    const variant = SHELL_LANGUAGES.get(baseName(command[0]?.written ?? ''));
    const container = {
      ...ELSEWHERE,
      remote: { kind: 'remote', via: 'docker' },
      unseenLayer: walker.unseenLayer || start.kind === 'image',
    } as const;
    if (variant !== undefined)
      yield* nestedShell(
        startedBy(walker, found),
        stmt,
        command,
        variant,
        container,
        scope,
        filtered,
        by,
      );
    else
      // docker starts any other program with no shell (see DockerStart): its words are one
      // simple command in the container, which no function or alias of a shell there can
      // shadow.
      yield* startedFrom(
        {
          ...walker,
          remote: container.remote,
          unseenLayer: container.unseenLayer,
        },
        stmt,
        found,
        { ...clone(scope), cwd: null },
        filtered,
      );
  }
}

// The words docker starts as a program (see DockerStart): those of the command, after the
// program --entrypoint names in a word of its own (an empty one names none); null where
// the walk does not know that program: its value is not known, it holds a blank or a
// quote, which docker does not split and compose splits as a shell does, or it shares its
// word with the option (`--entrypoint=sh`), which the walk does not cut into a word.
function dockerArgv(
  words: readonly Lexeme[],
  start: Exclude<DockerStart, { readonly kind: 'unknown-option' }>,
): readonly Lexeme[] | null {
  const command = words.slice(start.at);
  if (start.kind !== 'entrypoint') return command;
  const { entrypoint } = start;
  const { value } = entrypoint;
  if (value === '') return command;
  if (
    value === null ||
    /[\s'"\\]/.test(value) ||
    entrypoint.next !== entrypoint.at + 2
  )
    return null;
  return [nth(words, entrypoint.at + 1), ...command];
}

// The words a program gets for one word of its command: one for each field, and none where
// the word makes none (`x=; xargs -n $x 1 git push`). A field after the first starts with
// what an expansion gave, not as the word is written: in `A=1"$@"` only the first is an
// assignment. The masked text of the first ends at the first expansion of the word, so it drops
// a literal between that one and the `"$@"` (`"$(true)=$@"`), which only refuses more.
function eachField(word: Lexeme): readonly Lexeme[] {
  const { node, written, masked, fields } = word;
  if (fields === null) return [word];
  const first =
    fields.length === 1 ? masked : masked.slice(0, masked.indexOf(MASK) + 1);
  return fields.map((value, i) => ({
    node,
    value,
    written: value ?? (i === 0 ? written : '$@'),
    masked: value ?? (i === 0 ? first : MASK),
    fields: [value],
  }));
}

// Whether a `+` after `word` ends the command of a find action: only right after a `{}`
// (POSIX find: "Other uses of the <plus-sign> shall not be treated as special"), which a
// word whose fields the walk does not know may be or end in (`x='*.c {}'`, `{a,{}}`). A
// `{} +` ends -ok and -okdir too in the find of FreeBSD and macOS, which read all four
// actions alike (usr.bin/find/function.c c_exec: `**ap == '+' && ap != argv &&
// strcmp(*(ap - 1), "{}") == 0`), and not in GNU find, whose -ok goes on up to `;`. Ended
// here, no action after it is missed, and the words GNU find gives the command from the
// `{}` on are those the walk does not know the number of (see withPaths).
const mayBePaths = ({ node, fields }: Lexeme): boolean => {
  const known = knownFields(node, fields);
  return known === null || known.at(-1) === '{}';
};

// A word as find gives it to the command it starts: GNU find puts a path it finds in place
// of each `{}`, anywhere in a word, which leaves one word the walk does not know. The word
// before a `+` (`last`, see mayBePaths) is any number of words: as many paths as fit, or,
// where the `+` does not end the command, the word itself and those after it.
function withPaths(word: Lexeme, last: boolean): Lexeme {
  if (last) return { ...word, value: null, fields: null };
  return word.value?.includes('{}')
    ? { ...word, value: null, fields: word.fields === null ? null : [null] }
    : word;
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
): Steps<void> {
  if (given.length === 0) return;
  const child = { ...clone(scope), cwd };
  const found = yield* program(walker, given, child);
  yield* startedFrom(walker, stmt, found, child, filtered);
}

// The simple command that `found` names, started in a child process from `child`. Its words
// are fields (see eachField), so the shell splits none of them again. The walk does not know
// what `by` or a container adds to the environment of the command, so a `${NAME}` of an env -S
// there is known only where a wrapper of the command sets it.
function* startedFrom(
  walker: Walker,
  stmt: Stmt,
  start: Found<Runs | AtSplit | null>,
  child: Scope,
  filtered: boolean,
): Steps<void> {
  const found = yield* pastSplits(
    walker,
    start,
    [],
    startScope(
      ELSEWHERE.cwd,
      ELSEWHERE.environment,
      child.options.variant,
      null,
    ),
  );
  const { words } = found;
  const command = simpleCommand(
    walker,
    stmt,
    words,
    found,
    [],
    child,
    filtered,
    false,
  );
  yield command;
  if (command.kind === 'unknown-program') return;
  const environment = configEnvironment(
    walker,
    command,
    words,
    found,
    [],
    child,
  );
  const configured = configuredRuns(found, command, environment);
  const inside = startedBy(walker, found);
  yield* npmShimmed(
    found,
    environment,
    configured === null
      ? runs(inside, stmt, words.slice(found.at), command, child, filtered)
      : runner(inside, stmt, configured, command, child, filtered),
  );
}

const FOLDER_BUILTINS = new Map<string, FolderCommand>([
  ['cd', cd],
  ['pushd', unknownMove],
  ['popd', unknownMove],
]);

// The paths out of cd, pushd or popd (see folder.ts), which read the variables with the
// command's own assignments. Each may fail and stay where it is, with the folder, PWD and
// OLDPWD it had: that path is `failed` and the one where it moved `passed`, so the side
// of an `&&`, an `||` or a condition that runs where it failed runs in the old folder,
// and after any other separator the next command runs where either path leaves it
// (ADR 0008). Each writes PWD and OLDPWD, and zsh and dash export both, as maintained.ts
// says. A PWD or OLDPWD the command assigns is unknown after it: bash keeps what cd
// wrote, zsh puts the old value back.
function changeFolder(
  builtin: readonly Lexeme[],
  change: FolderCommand,
  command: ProgramCommand,
  scope: Scope,
): Ends {
  const variables = scope.variables.clone();
  for (const { name, value } of command.assignments)
    variables.put(name, {
      ...variables.get(name),
      set: {
        paths: 'all',
        text: value.kind === 'known' ? value.value : null,
        elements: undefined,
      },
    });
  const changed = change(
    { cwd: scope.cwd, variables, options: scope.options },
    builtin.slice(1).map(({ value }) => value),
  );
  if (changed.kind === 'stays') return next(scope);
  const moved = clone(scope);
  for (const [name, text] of [
    ['OLDPWD', changed.oldpwd],
    ['PWD', changed.pwd],
  ] as const) {
    setVariable(moved, name, text);
    const exported = movedExport(moved.options.variant, name);
    if (exported !== undefined)
      moved.variables.update(name, (variable) => ({
        ...variable,
        exported:
          exported === 'all' || variable.exported === 'all' ? 'all' : 'some',
      }));
  }
  for (const { name } of command.assignments)
    if (name === 'PWD' || name === 'OLDPWD') setVariable(moved, name, null);
  moved.cwd = changed.folder;
  return new Map([
    ['failed', scope],
    ['passed', moved],
  ]);
}

// The text a statement writes to stdout when the command says it in full: the heredoc
// or here-string of a bare `cat`, the words of an `echo`, or a `printf` of literal text.
// Null for anything else, which the walk does not know.
function* literalOutput(
  walker: Walker,
  stmt: Stmt | null,
  scope: Scope,
): Generator<NpmLoad, string | null, NpmParser> {
  if (stmt?.cmd?.type !== 'CallExpr' || stmt.cmd.args.length === 0) return null;
  const words = lexemes(walker.source, stmt.cmd.args, scope);
  const found = yield* program(walker, words, scope);
  if (
    found.runs !== null ||
    splitCommand(walker, found.words, found, [], false) !== null
  )
    return null;
  const [name, ...operands] = found.words.slice(found.at);
  if (name?.written === 'cat') {
    const fed = stdinFed(walker.source, walker.script, stmt, scope);
    return operands.length === 0 && fed.kind === 'text' ? fed.text : null;
  }
  const values = positionalFrom(operands);
  if (!values?.every((value) => value !== null)) return null;
  if (name?.written === 'echo')
    // An option such as -e or -n changes what echo writes.
    return values.some((value) => value.startsWith('-'))
      ? null
      : `${values.join(' ')}\n`;
  return name?.written === 'printf' ? printfOutput(values) : null;
}

// A word a command gives a shell as its script.
const argument = (walker: Walker, text: string): FedText => ({
  kind: 'text',
  text,
  source: { kind: 'argument', in: walker.script },
});

// What the left side of a pipe writes, where the walk knows it.
const pipedText = (walker: Walker, text: string | null): FedText | null =>
  text === null
    ? null
    : { kind: 'text', text, source: { kind: 'pipe', in: walker.script } };

// What a shell or ssh with no script of its own reads as its script from stdin. Its own
// redirections of stdin come first. Without one, an `exec` that may have given this shell a
// stdin (see execFeeds) makes the text unknown, even in a group or a call that is fed too:
// the walk does not know which came last.
function stdinScript(walker: Walker, stmt: Stmt, scope: Scope): Fed {
  return scope.execStdin &&
    stdinFed(walker.source, walker.script, stmt, scope).kind === 'none'
    ? { kind: 'unknown' }
    : fedStdin(walker, stmt, scope);
}

// What a statement feeds the stdin of its command: a heredoc, a here-string or a file on
// it, else what a pipe, or the group or call it stands in, feeds it (`walker.piped`).
function fedStdin(walker: Walker, stmt: Stmt, known: Known): Fed {
  const fed = stdinFed(walker.source, walker.script, stmt, known);
  if (fed.kind !== 'none' || !walker.piped.has(stmt)) return fed;
  return walker.piped.get(stmt) ?? { kind: 'unknown' };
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
  scope: Scope,
  filtered: boolean,
  by: ProgramCommand,
  shell: 'named' | 'login' = 'named',
): Steps<void> {
  const flags = argv0(shellFlags(variant, words), by);
  const { runsString, readsStdin } = flags;
  if (flags.unknown) yield { kind: 'unwalked', reason: 'unknown-option', by };
  const at = flags.operand ?? words.length;
  const operand = words[at];
  // The fields from an operand on: a `-c` script, its name and its positional parameters,
  // or the parameters of `-s`.
  const given = positionalFrom(words.slice(at));
  if (runsString) {
    if (operand === undefined) return;
    const fields = knownFields(operand.node, operand.fields);
    if (fields === null) {
      yield { kind: 'unwalked', reason: 'unknown-text', by };
      return;
    }
    const [script] = fields;
    if (script === undefined) return;
    yield* nested(
      walker,
      argument(walker, script),
      variant,
      { ...start, oneRead: variant === 'zsh' },
      filtered,
      by,
      {
        positional: given?.slice(2) ?? null,
        files: readsAtStart(start, flags, shell),
        options: flags.options,
        afterFiles: afterFiles(flags.starts),
        interactive: flags.starts.interactive,
      },
    );
    return;
  }
  // Without -c or -s the first operand is a script file: stdin is its data. With -s the
  // operands are positional parameters and stdin is the script.
  if (operand !== undefined && !readsStdin) return;
  // A heredoc, here-string or file on the shell replaces the pipe as its stdin.
  const script = stdinScript(walker, stmt, scope);
  if (script.kind === 'unknown')
    yield { kind: 'unwalked', reason: 'unknown-text', by };
  else if (script.kind === 'text') {
    yield* nested(walker, script, variant, start, filtered, by, {
      positional: given,
      files: readsAtStart(start, flags, shell),
      options: flags.options,
      afterFiles: afterFiles(flags.starts),
      interactive: flags.starts.interactive,
    });
  }
}

// The name a wrapper gives the program it starts: `exec -a NAME`, with a `-` before it, or
// before the program's own name, for `exec -l` (bash 5.3 exec.def), and GNU env's -a NAME
// (--argv0). Undefined where the wrapper gives none, null where the walk does not know it.
function givenName(by: ProgramCommand): string | null | undefined {
  const wrapper = by.wrappers.at(-1);
  if (wrapper?.name !== 'exec' && wrapper?.name !== 'env') return undefined;
  const read = readOptions(
    wrapper.name === 'exec'
      ? { short: 'cla:', long: [], permute: false }
      : ENV_OPTIONS,
    wrapper.words.map((word) => {
      const value = word.kind === 'known' ? word.value : null;
      const text = value ?? word.text;
      // The reading that took the wrapper off refused an attached value that may be empty.
      return { written: text, masked: text, value };
    }),
    0,
  );
  if (read.kind === 'unknown-option') return null;
  let name: string | null | undefined;
  let login = false;
  for (const option of read.options)
    if (option.name === '-a') name = option.value;
    else if (option.name === '-l' && wrapper.name === 'exec') login = true;
  if (!login) return name;
  const named = name === undefined ? by.name : name;
  return named === null ? null : `-${named}`;
}

// The emulation zsh takes from its name, without the path and a leading `-`: csh, ksh or
// sh by its first letter, or its second after an `r` (zsh 5.9.1 Src/init.c emulate;
// probed: zsh named sh or bash emulates sh, named ksh ksh, named foo zsh).
function zshEmulation(name: string): string {
  const plain = baseName(name).replace(/^-/, '');
  const letter = plain.startsWith('r') ? plain[1] : plain[0];
  if (letter === 'c') return 'csh';
  if (letter === 'k') return 'ksh';
  return letter === 's' || letter === 'b' ? 'sh' : 'zsh';
}

// The flags of a shell with the name a wrapper gives it (see givenName). A name that starts
// with `-` makes a login shell, as login(1) does; bash named `sh` acts like sh (bash 5.3
// shell.c set_shell_name), and sh, which may be bash, acts like sh only named so; zsh
// emulates as its name says (see zshEmulation), and the walk does not know the startup
// files of a zsh that emulates another shell (probed: `exec -a -bash bash -c` and `exec -l
// bash -c` read ~/.bash_profile, `exec -a sh bash -c 'shopt -o posix'` and `env -a sh bash
// -c` print on, `exec -a shx bash` and `exec -a /x/sh bash` off and on, `exec -a sh zsh`
// reads no ~/.zshenv). A name the walk does not know may be any.
function argv0(flags: ShellFlags, by: ProgramCommand): ShellFlags {
  const name = givenName(by);
  if (name === undefined) return flags;
  let { login } = flags.starts;
  if (login !== true)
    login = name === null ? null : name.startsWith('-') || login;
  const base = name === null ? null : baseName(name);
  const shell =
    base !== null && name?.startsWith('-') === true && base.startsWith('-')
      ? base.slice(1)
      : base;
  const actsLikeSh = shell === null ? null : shell === 'sh';
  const { starts } = flags;
  switch (starts.variant) {
    case 'bash':
    case 'posix':
      return { ...flags, starts: { ...starts, login, actsLikeSh } };
    case 'zsh':
      return {
        ...flags,
        starts: { ...starts, login },
        emulation:
          name !== null && zshEmulation(name) === 'zsh'
            ? flags.emulation
            : null,
      };
  }
}

// bash that acts like sh enters POSIX mode after its startup files, which it reads out of
// it (bash 5.3 shell.c main; probed: under `exec -a sh bash -l -c 'shopt -o posix'`,
// ~/.profile's `shopt -o posix` prints off and the script's on).
function afterFiles(starts: Starts): (options: ShellOptions) => ShellOptions {
  if (starts.variant !== 'bash' || starts.actsLikeSh === false) return NO_FLAGS;
  const { actsLikeSh } = starts;
  return (options) =>
    isBashOptions(options)
      ? {
          ...options,
          posix: actsLikeSh === true || options.posix === true ? true : null,
        }
      : options;
}

// The global zshenv a zsh build reads: /etc/zshenv, Debian's and Arch's /etc/zsh/zshenv,
// and Homebrew's under /opt/homebrew/etc and /usr/local/etc.
const ZSHENV_PATHS = [
  '/etc/zshenv',
  '/etc/zsh/zshenv',
  '/opt/homebrew/etc/zshenv',
  '/usr/local/etc/zshenv',
];

// The startup files a shell runs before its script (bash(1) INVOCATION, bash 5.3 shell.c
// run_startup_files; zsh(1) STARTUP/SHUTDOWN FILES; dash(1) Invocation; each probed).
// - bash in POSIX mode reads ENV where it is interactive, and no other file.
// - bash that acts like sh (see argv0) reads, out of POSIX mode as a login shell,
//   /etc/profile and ~/.profile, unless --noprofile, and, interactive, the file ENV names,
//   --norc or not; it reads no BASH_ENV (probed).
// - bash as a login shell reads /etc/profile, then the first of ~/.bash_profile,
//   ~/.bash_login and ~/.profile, unless --noprofile; as an interactive shell that is no
//   login shell, its build's system bashrc, which a build may not have (Debian's and
//   Arch's /etc/bash.bashrc, NixOS's /etc/bashrc), then ~/.bashrc or the --rcfile file,
//   unless --norc; with no terminal, after them, the file BASH_ENV names. Privileged (-p,
//   or SHELLOPTS naming privileged), it reads neither BASH_ENV nor ENV (probed: `env
//   SHELLOPTS=privileged BASH_ENV=f bash -c`).
// - sh, bash or dash, as a login shell reads /etc/profile and ~/.profile, and where it is
//   interactive the file ENV names; no non-interactive sh reads ENV. sh with another name
//   may be bash that does not act like sh: the walk does not know its files.
// - zsh reads its build's global zshenv (see ZSHENV_PATHS), then, where rcs is still on
//   and it is not privileged, its zshenv in ZDOTDIR or HOME, each path as the file before
//   it left the variables; as a login or interactive shell it reads more, which the walk
//   does not read; emulating sh or ksh it reads none of them.
// - su's login shell is the user's, which the walk does not name.
// Where a flag the walk does not know may make the shell a login, an interactive or a
// privileged one, or the walk does not know whether bash is in POSIX mode, the files are
// not known.
function readsAtStart(
  start: NestedStart,
  flags: ShellFlags,
  shell: 'named' | 'login',
): StartupFiles {
  const { starts } = flags;
  const { login, interactive } = starts;
  if (shell === 'login' || login === null || interactive === null)
    return UNKNOWN_FILES;
  const options = flagged(
    startOptions(starts.variant, start.environment),
    flags.options,
  );
  const notFollowed = fixedFile({ kind: 'not-followed' });
  const files = (...each: StartupFile[]): StartupFiles => ({
    kind: 'files',
    files: each,
  });
  const profiles = (noprofile: boolean, ...names: string[]): StartupFile[] =>
    login && !noprofile
      ? [fixedFile(first('/etc/profile')), homeFile(...names)]
      : [];
  // A file a privileged shell skips, unknown where it may be privileged and names one.
  const unprivileged = (file: StartupFile): StartupFile[] => {
    if (options.privileged === false) return [file];
    if (options.privileged) return [];
    return [namedUnknown(file)];
  };
  switch (starts.variant) {
    case 'zsh': {
      if (flags.emulation === null) return UNKNOWN_FILES;
      if (flags.emulation === 'sh' || flags.emulation === 'ksh')
        return login || interactive ? files(notFollowed) : NO_FILES;
      const zshenv = fixedFile({ kind: 'build', paths: ZSHENV_PATHS });
      return files(
        zshenv,
        ...unprivileged(zdotFile(givesNoHome(start.environment))),
        ...(login || interactive ? [notFollowed] : []),
      );
    }
    case 'posix':
      if (starts.actsLikeSh !== true) return UNKNOWN_FILES;
      return files(
        ...profiles(starts.noprofile, '.profile'),
        ...(interactive ? unprivileged(variableFile('ENV', 'unknown')) : []),
      );
    case 'bash':
      break;
  }
  const posix = isBashOptions(options) ? options.posix : null;
  // A name the walk does not know may also start with `-` (see argv0): the shell may be a
  // login one of either name.
  if (starts.actsLikeSh === null) return UNKNOWN_FILES;
  if (starts.actsLikeSh) {
    if (posix === null && login) return UNKNOWN_FILES;
    return files(
      ...(posix === false ? profiles(starts.noprofile, '.profile') : []),
      ...(interactive ? unprivileged(variableFile('ENV', 'home')) : []),
    );
  }
  if (posix === null) {
    if (login || interactive) return UNKNOWN_FILES;
    // Out of POSIX mode it reads BASH_ENV, in it none: a file BASH_ENV names is not known.
    return files(
      ...unprivileged(namedUnknown(variableFile('BASH_ENV', 'home'))),
    );
  }
  if (posix)
    return interactive
      ? files(...unprivileged(variableFile('ENV', 'home')))
      : NO_FILES;
  const { rcfile } = starts;
  let rc: StartupFile = homeFile('.bashrc');
  if (rcfile === null) rc = fixedFile(first(null));
  else if (rcfile !== undefined)
    rc = (at) => {
      const path = tildeHome(at, rcfile);
      return first(path === null ? null : fromFolder(at.cwd, path));
    };
  return files(
    ...profiles(starts.noprofile, '.bash_profile', '.bash_login', '.profile'),
    ...(interactive && !login && !starts.norc
      ? [
          fixedFile({
            kind: 'maybe-build',
            paths: ['/etc/bash.bashrc', '/etc/bashrc'],
          }),
          rc,
        ]
      : []),
    ...(interactive ? [] : unprivileged(variableFile('BASH_ENV', 'home'))),
  );
}
