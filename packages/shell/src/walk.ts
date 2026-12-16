import { isAbsolute, resolve } from 'node:path/posix';

import {
  type ArrayExpr,
  type Assign,
  BinCmdOperator,
  type BinaryCmd,
  type CmdSubst,
  type DeclClause,
  type File,
  type Node,
  type ProcSubst,
  type Stmt,
  type Word as SyntaxWord,
  walk,
} from 'sh-syntax/sync';

import { parser } from './parser.ts';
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
import type { ShellVariant } from './shell-variant.ts';
import {
  type Known,
  assignedWord,
  filledText,
  nodeText,
  scriptText,
  stdinText,
  stdoutToFile,
  toWord,
  unescapeAnsiC,
  wordValue,
} from './words.ts';
import {
  FIND_RUNS,
  type Lexeme,
  SHELL_PRECOMMANDS,
  SSH,
  TIME,
  WATCH,
  WRAPPERS,
  type Wrapper,
  XARGS,
  baseName,
  dockerCommand,
  unwrap,
} from './wrappers.ts';

// What the walk knows at a statement, with the variables that `export` (or `declare -x`)
// gave to the commands it runs, until an `unset`, the aliases and the arrays whose every
// element it knows, and the functions declared so far whose body changes the folder: a
// call of one leaves it unknown.
interface Scope extends Known {
  cwd: string | null;
  readonly vars: Map<string, string | null>;
  readonly exported: Set<string>;
  readonly aliases: Map<string, string>;
  readonly arrays: Map<string, readonly string[]>;
  readonly movers: Set<string>;
}

const startScope = (
  cwd: string | null,
  home: string | null,
  environment: ReadonlyMap<string, string | null>,
): Scope => ({
  cwd,
  home,
  vars: new Map(environment),
  exported: new Set(environment.keys()),
  aliases: new Map(),
  arrays: new Map(),
  movers: new Set(),
});

const inner = (scope: Scope): Scope => ({
  cwd: scope.cwd,
  home: scope.home,
  vars: new Map(scope.vars),
  exported: new Set(scope.exported),
  aliases: new Map(scope.aliases),
  arrays: new Map(scope.arrays),
  movers: new Set(scope.movers),
});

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
  readonly source: Buffer;
  readonly variant: ShellVariant;
  readonly depth: number;
  // How many scripts that eval, an alias or env -S make stand around this one.
  readonly rereads: number;
  // The host of ssh or the container of docker, for a script that runs there.
  readonly remote: RemotePlace | null;
  readonly repeated: boolean;
  readonly home: string | null;
  readonly script: Script;
  // The statements a `time` keyword holds, whose words begin with time's options.
  readonly timed: Set<Stmt>;
  // The script that the left side of a pipe writes as literal text, by the statement on
  // its right side: a shell there with no script of its own runs it.
  readonly piped: Map<Stmt, string>;
  path: PathFrame[];
  substitution: Substitution | null;
}

interface ScriptStart {
  readonly depth: number;
  readonly filtered: boolean;
  readonly remote: RemotePlace | null;
  readonly repeated: boolean;
  readonly rereads: number;
}

export function walkLine(
  file: File,
  text: string,
  variant: ShellVariant,
  start: Start,
): Generator<Reached, void, undefined> {
  return walkScript(
    file,
    text,
    variant,
    startScope(start.cwd, start.home, start.environment),
    { depth: 0, filtered: false, remote: null, repeated: false, rereads: 0 },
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
  { depth, filtered, remote, repeated, rereads }: ScriptStart,
): Generator<Reached, void, undefined> {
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
  yield* statements(
    {
      source,
      variant,
      depth,
      rereads,
      remote,
      repeated,
      home: scope.home,
      script,
      timed: new Set(),
      piped: new Map(),
      path: [],
      substitution: null,
    },
    file.stmts,
    scope,
    filtered,
  );
}

function* framed(
  walker: Walker,
  frame: PathFrame,
  steps: () => Generator<Reached, void, undefined>,
): Generator<Reached, void, undefined> {
  walker.path.push(frame);
  yield* steps();
  walker.path.pop();
}

function* statements(
  walker: Walker,
  list: readonly Stmt[],
  scope: Scope,
  filtered: boolean,
): Generator<Reached, void, undefined> {
  for (const [index, stmt] of list.entries())
    yield* framed(walker, { kind: 'list', list, index }, () =>
      statement(walker, stmt, scope, filtered),
    );
}

function* statement(
  walker: Walker,
  stmt: Stmt | null,
  scope: Scope,
  filtered: boolean,
): Generator<Reached, void, undefined> {
  if (stmt === null) return;
  const stdoutRedirected =
    filtered || stmt.redirs.some((r) => stdoutToFile(walker.source, r));
  // Substitutions in a redirect target and in an unquoted heredoc run too.
  for (const redirect of stmt.redirs)
    yield* substitutions(walker, stmt, redirect, scope);
  if (stmt.cmd) yield* command(walker, stmt, scope, stdoutRedirected);
}

// The $( ), backticks and <( ) inside `node` (a word, an assignment, a test or
// arithmetic expression of `stmt`) run in a subshell whose stdout the outer command reads.
function* substitutions(
  walker: Walker,
  stmt: Stmt,
  node: unknown,
  scope: Scope,
): Generator<Reached, void, undefined> {
  const found: (CmdSubst | ProcSubst)[] = [];
  walk(node, (child: Node) => {
    if (child.type !== 'CmdSubst' && child.type !== 'ProcSubst') return;
    found.push(child);
    return false;
  });
  for (const child of found) {
    // The substitution's script starts a path of its own.
    const { path, substitution } = walker;
    walker.substitution = { stmt, path: [...path], outer: substitution };
    walker.path = [];
    yield* statements(walker, child.stmts, inner(scope), true);
    walker.path = path;
    walker.substitution = substitution;
  }
}

function* command(
  walker: Walker,
  stmt: Stmt,
  scope: Scope,
  filtered: boolean,
): Generator<Reached, void, undefined> {
  const cmd = stmt.cmd;
  if (cmd === null) return;
  switch (cmd.type) {
    case 'CallExpr': {
      yield* substitutions(walker, stmt, cmd.assigns, scope);
      yield* substitutions(walker, stmt, cmd.args, scope);
      if (cmd.args.length === 0) {
        for (const assign of cmd.assigns) assignVariable(walker, assign, scope);
        return;
      }
      yield* call(walker, stmt, cmd.args, cmd.assigns, scope, filtered);
      return;
    }
    case 'BinaryCmd': {
      if (cmd.op === BinCmdOperator.Pipe || cmd.op === BinCmdOperator.PipeAll) {
        // Each side of a pipe runs in a subshell; the left side's stdout feeds the right.
        const script = literalOutput(walker, cmd.x, scope);
        if (script !== null && cmd.y) walker.piped.set(cmd.y, script);
        yield* framed(walker, { kind: 'binary', cmd, side: 'x' }, () =>
          statement(walker, cmd.x, inner(scope), true),
        );
        yield* framed(walker, { kind: 'binary', cmd, side: 'y' }, () =>
          statement(walker, cmd.y, inner(scope), filtered),
        );
      } else if (cmd.op === BinCmdOperator.AndStmt) {
        // `a && b && c`: each part runs only after the part before it succeeded, so an
        // export in one counts for the parts after it. After the list, only the first
        // part surely ran.
        let first: Set<string> | undefined;
        yield* andList(walker, cmd, scope, filtered, () => {
          first ??= new Set(scope.exported);
        });
        for (const name of scope.exported)
          if (first && !first.has(name)) scope.exported.delete(name);
      } else {
        yield* framed(walker, { kind: 'binary', cmd, side: 'x' }, () =>
          statement(walker, cmd.x, scope, filtered),
        );
        yield* mayRun(scope, () =>
          framed(walker, { kind: 'binary', cmd, side: 'y' }, () =>
            statement(walker, cmd.y, scope, filtered),
          ),
        );
      }
      return;
    }
    case 'Subshell':
      yield* statements(walker, cmd.stmts, inner(scope), filtered);
      return;
    case 'Block':
      yield* statements(walker, cmd.stmts, scope, filtered);
      return;
    case 'IfClause': {
      yield* statements(walker, cmd.cond, scope, filtered);
      yield* mayRun(scope, () => statements(walker, cmd.then, scope, filtered));
      // An `else` or `elif` is an IfClause of its own.
      for (let next = cmd.else; next; next = next.else) {
        const clause = next;
        yield* mayRun(scope, function* () {
          yield* statements(walker, clause.cond, scope, filtered);
          yield* statements(walker, clause.then, scope, filtered);
        });
      }
      return;
    }
    case 'WhileClause':
      yield* statements(walker, cmd.cond, scope, filtered);
      yield* mayRun(scope, () => statements(walker, cmd.do, scope, filtered));
      return;
    case 'ForClause':
      yield* substitutions(walker, stmt, cmd.loop, scope);
      yield* mayRun(scope, () => statements(walker, cmd.do, scope, filtered));
      return;
    case 'RepeatClause':
      yield* substitutions(walker, stmt, cmd.count, scope);
      yield* mayRun(scope, () => statements(walker, cmd.do, scope, filtered));
      return;
    case 'CaseClause':
      yield* substitutions(walker, stmt, cmd.word, scope);
      for (const item of cmd.items) {
        yield* substitutions(walker, stmt, item.patterns, scope);
        yield* mayRun(scope, () =>
          statements(walker, item.stmts, scope, filtered),
        );
      }
      return;
    case 'TryClause':
      if (cmd.try) yield* statements(walker, cmd.try.stmts, scope, filtered);
      if (cmd.always)
        yield* statements(walker, cmd.always.stmts, scope, filtered);
      return;
    case 'TimeClause':
      if (cmd.stmt) walker.timed.add(cmd.stmt);
      yield* statement(walker, cmd.stmt, scope, filtered);
      return;
    case 'CoprocClause':
      yield* statement(walker, cmd.stmt, scope, filtered);
      return;
    case 'FuncDecl':
      if (changesFolder(walker, cmd.body, scope))
        for (const name of [cmd.name, ...cmd.names])
          if (name) scope.movers.add(name.value);
      // The body runs when the function is called: it is read as written, where it stands.
      yield* statement(walker, cmd.body, inner(scope), filtered);
      return;
    case 'DeclClause':
      yield* substitutions(walker, stmt, cmd.args, scope);
      for (const assign of cmd.args)
        if (!assign.naked) assignVariable(walker, assign, scope);
      exportVariables(walker, cmd, scope);
      return;
    case 'TestClause':
    case 'ArithmCmd':
    case 'LetClause':
    case 'TestDecl':
      yield* substitutions(walker, stmt, cmd, scope);
      return;
  }
}

// The parts of an `&&` list, which mvdan/sh nests on the left: `afterFirst` runs once
// the first part is walked.
function* andList(
  walker: Walker,
  cmd: BinaryCmd,
  scope: Scope,
  filtered: boolean,
  afterFirst: () => void,
): Generator<Reached, void, undefined> {
  const left = cmd.x;
  yield* framed(walker, { kind: 'binary', cmd, side: 'x' }, function* () {
    if (
      left !== null &&
      left.cmd?.type === 'BinaryCmd' &&
      left.cmd.op === BinCmdOperator.AndStmt &&
      left.redirs.length === 0 &&
      !left.negated
    )
      yield* andList(walker, left.cmd, scope, filtered, afterFirst);
    else {
      yield* statement(walker, left, scope, filtered);
      afterFirst();
    }
  });
  yield* framed(walker, { kind: 'binary', cmd, side: 'y' }, () =>
    statement(walker, cmd.y, scope, filtered),
  );
}

// A branch that may not run (an if, elif or else body, a case item, a loop body, the right
// side of ||, a part of && after the first): an export in it counts for the commands
// inside it, not after it.
function* mayRun(
  scope: Scope,
  steps: () => Generator<Reached, void, undefined>,
): Generator<Reached, void, undefined> {
  const before = new Set(scope.exported);
  yield* steps();
  for (const name of scope.exported)
    if (!before.has(name)) scope.exported.delete(name);
}

function assignVariable(
  walker: Walker,
  assign: {
    readonly name: { readonly value: string } | null;
    readonly value: SyntaxWord | null;
    readonly array: ArrayExpr | null;
  },
  scope: Scope,
): void {
  if (assign.name === null) return;
  const name = assign.name.value;
  scope.arrays.delete(name);
  if (assign.array === null) {
    scope.vars.set(
      name,
      assign.value ? wordValue(walker.source, assign.value, scope) : '',
    );
    return;
  }
  scope.vars.set(name, null);
  // `a=(git reset --hard)`: an array with an index (`[2]=x`) or an element the walk does
  // not know is not kept.
  const elements = assign.array.elems.map((element) =>
    element.index === null && element.value
      ? wordValue(walker.source, element.value, scope)
      : null,
  );
  if (elements.every((element) => element !== null))
    scope.arrays.set(name, elements);
}

// `export NAME[=value]` and `declare -x` (or `typeset -x`) give NAME to the commands
// this shell runs.
function exportVariables(walker: Walker, cmd: DeclClause, scope: Scope): void {
  const flags = cmd.args.flatMap(({ name, value }) =>
    name === null && value
      ? [wordValue(walker.source, value, scope) ?? '']
      : [],
  );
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
  for (const { name } of cmd.args)
    if (name)
      if (unexport) scope.exported.delete(name.value);
      else scope.exported.add(name.value);
}

// A word before a program: its text, and its value when the walk knows it.
interface PrefixWord {
  readonly text: string;
  readonly value: string | null;
}

const ENV_VALUE_FLAGS = 'CPS';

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
      else if (/^-[^-]/.test(text)) {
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
// when the walk does not know it), or the script that a runner's -c gives sh (null when the
// walk does not know it).
type Runs =
  | { readonly kind: 'split'; readonly script: string | null }
  | { readonly kind: 'sh'; readonly script: string | null };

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
  table: ReadonlyMap<string, Wrapper> = WRAPPERS,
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
              ? words
                  .slice(next.at)
                  .map(({ node }) => filledText(walker.source, node, scope))
                  .join(' ')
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
  return program.kind === 'known'
    ? {
        ...shared,
        kind: 'program',
        program,
        name: baseName(program.value),
      }
    : { ...shared, kind: 'unknown-program', program };
}

function* call(
  walker: Walker,
  stmt: Stmt,
  args: readonly SyntaxWord[],
  assigns: readonly Assign[],
  scope: Scope,
  filtered: boolean,
): Generator<Reached, void, undefined> {
  const words = lexemes(walker.source, args, scope);
  const respelled = respell(walker.source, args, scope);
  if (respelled !== null) {
    const alias = simpleCommand(
      walker,
      stmt,
      words,
      { at: 0, wrappers: [], cwd: scope.cwd, runs: null },
      assigns,
      scope,
      filtered,
    );
    yield* reread(walker, respelled, scope, filtered, alias);
    return;
  }
  const timed = walker.timed.has(stmt);
  const found = program(walker, words, scope, WRAPPERS, timed);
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
    yield* reread(walker, found.runs.script, inner(scope), filtered, env);
    return;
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
  if (command.kind === 'unknown-program') return;
  if (found.runs !== null) {
    yield* runner(walker, found.runs, command, filtered);
    return;
  }
  // A program such as nohup or timeout runs a builtin in a child process: this shell
  // stays in its folder.
  const kept = program(walker, words, scope, SHELL_PRECOMMANDS, timed);
  const builtin = words.slice(kept.at);
  const name = builtin[0]?.written ?? '';
  if (name === 'cd') changeFolder(builtin, scope);
  // `unset NAME` ends what an export gave the commands after it; -f names a function.
  else if (
    name === 'unset' &&
    !builtin.some(({ written }) => /^-\w*f/.test(written))
  )
    for (const { written } of builtin.slice(1)) scope.exported.delete(written);
  // pushd and popd go where the stack says, and a function that changes the folder
  // leaves the caller in it.
  else if (FOLDER_STACK.has(name) || scope.movers.has(name)) scope.cwd = null;
  else if (name === 'alias') defineAliases(builtin, scope);
  else if (name === 'eval') {
    // eval joins its arguments and runs them as a script of this shell.
    const values = builtin
      .slice(builtin[1]?.written === '--' ? 2 : 1)
      .map(({ value }) => value);
    if (values.every((value) => value !== null))
      yield* reread(walker, values.join(' '), scope, filtered, command);
    else yield { kind: 'unwalked', reason: 'unknown-text', by: command };
    return;
  }
  yield* runs(walker, stmt, words.slice(found.at), command, scope, filtered);
}

// What env -S or a package runner's -c runs once the command is yielded: a string the
// walk does not know is an unwalked script.
function* runner(
  walker: Walker,
  runs: Runs,
  by: ProgramCommand,
  filtered: boolean,
): Generator<Reached, void, undefined> {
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
      }
    : { ...ELSEWHERE, remote: walker.remote };
}

// `alias name=value …` defines aliases for the commands after it.
function defineAliases(words: readonly Lexeme[], scope: Scope): void {
  for (const { value } of words.slice(1)) {
    const definition = /^([^=\s/$`'"]+)=(.*)$/s.exec(value ?? '');
    if (definition) scope.aliases.set(definition[1]!, definition[2]!);
  }
}

// The command an alias or a known array in the program's place spells out: `g reset` after
// `alias g=git`, `"${a[@]}"` after `a=(git reset --hard)`. Null for any other program.
function respell(
  source: Buffer,
  args: readonly SyntaxWord[],
  scope: Scope,
): string | null {
  const [first, ...rest] = args;
  if (first === undefined) return null;
  const words = rest.map((word) => nodeText(source, word));
  const [part, ...others] = first.parts;
  // An alias is a plain word: a quoted one, or one with an expansion, runs the program.
  if (part?.type === 'Lit' && others.length === 0) {
    const alias = scope.aliases.get(part.value);
    return alias === undefined ? null : [alias, ...words].join(' ');
  }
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
  const quote = (text: string) => `'${text.replaceAll("'", String.raw`'\''`)}'`;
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
): Generator<Reached, void, undefined> {
  if (walker.rereads >= NESTED_DEPTH) {
    // A known program word reads the text; an array in the program's place leaves it
    // unknown, so the command is yielded as one whose program the walk cannot name.
    yield by.kind === 'program'
      ? { kind: 'unwalked', reason: 'depth', by }
      : by;
    return;
  }
  yield* walkScript(
    parser.parse(script, walker.variant),
    script,
    walker.variant,
    scope,
    {
      depth: walker.depth,
      filtered,
      remote: walker.remote,
      repeated: walker.repeated,
      rereads: walker.rereads + 1,
    },
  );
}

interface NestedStart {
  readonly cwd: string | null;
  readonly environment: ReadonlyMap<string, string | null>;
  readonly home: string | null;
  readonly remote: RemotePlace | null;
  readonly repeated: boolean;
}

// Another machine's shell starts with nothing of this one: no folder the walk knows, none
// of its variables and no home the host knows.
const ELSEWHERE = {
  cwd: null,
  home: null,
  environment: new Map<string, string | null>(),
  repeated: false,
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
    parser.parse(script, variant),
    script,
    variant,
    startScope(start.cwd, start.home, start.environment),
    {
      depth: walker.depth + 1,
      filtered,
      remote: start.remote,
      repeated: walker.repeated || start.repeated,
      rereads: 0,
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
    if (after?.kind === 'next')
      yield* started(walker, stmt, words.slice(after.at), cwd, scope, filtered);
  } else if (name === 'ssh') {
    const after = unwrap(SSH, words, 1, written);
    if (after?.kind !== 'next') return;
    const command = words.slice(after.at);
    const script =
      command.length > 0
        ? command
            .map(({ node }) => filledText(walker.source, node, scope))
            .join(' ')
        : (stdinText(walker.source, stmt) ?? walker.piped.get(stmt) ?? null);
    if (script !== null)
      yield* nested(
        walker,
        script,
        'bash',
        { ...ELSEWHERE, remote: { kind: 'remote', via: 'ssh' } },
        filtered,
        by,
      );
  } else if (name === 'watch') {
    // watch joins its words and runs them through `sh -c`, again and again.
    const after = unwrap(WATCH, words, 1, written);
    if (after?.kind !== 'next' || after.at >= words.length) return;
    const script = words
      .slice(after.at)
      .map(({ node }) => filledText(walker.source, node, scope))
      .join(' ');
    yield* nested(
      walker,
      script,
      'posix',
      { ...shellStart(walker, by), repeated: true },
      filtered,
      by,
    );
  } else if (name === 'docker') {
    const at = dockerCommand(words.map(({ written }) => written));
    if (at === null) return;
    const inside = words.slice(at);
    const found = program(walker, inside, scope);
    const command = inside.slice(found.at);
    const variant = SHELL_LANGUAGES.get(baseName(command[0]?.written ?? ''));
    if (variant !== undefined)
      yield* nestedShell(
        walker,
        stmt,
        command,
        variant,
        { ...ELSEWHERE, remote: { kind: 'remote', via: 'docker' } },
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
  const child = { ...inner(scope), cwd };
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
// Null for anything else.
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
  if (name?.written === 'cat')
    return operands.length === 0 ? stdinText(walker.source, stmt) : null;
  const values = operands.map(({ value }) => value);
  if (!values.every((value) => value !== null)) return null;
  if (name?.written === 'echo')
    // An option such as -e or -n changes what echo writes.
    return values.some((value) => value.startsWith('-'))
      ? null
      : `${values.join(' ')}\n`;
  if (name?.written !== 'printf') return null;
  const [format, ...rest] = values;
  // printf repeats its format for each argument.
  if (format === '%s') return rest.join('');
  if (format === String.raw`%s\n`)
    return rest.map((value) => `${value}\n`).join('');
  // A format with no conversion and no argument is printed with its escapes decoded.
  return format !== undefined && rest.length === 0 && !format.includes('%')
    ? unescapeAnsiC(format)
    : null;
}

// Long options of bash and zsh that take the next word as their value.
const SHELL_VALUE_OPTIONS = new Set(['--rcfile', '--init-file', '--emulate']);
// A long option with no value: bash's --norc, --login, --posix, zsh's --no-rcs and
// any zsh option by name, `--option-name` or `+-option-name`.
const LONG_OPTION = /^(?:--|\+-)[A-Za-z][\w-]*$/;

// `bash -c '<script>'`, and a heredoc, here-string or piped text fed to a shell, run a
// script of their own: it is parsed in that shell's language and walked from `start`.
function* nestedShell(
  walker: Walker,
  stmt: Stmt,
  words: readonly Lexeme[],
  variant: ShellVariant,
  start: NestedStart,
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
    // The option sets pipefail before the string runs, as a first `set` line does.
    const script = scriptText(walker.source, operand.node);
    yield* nested(
      walker,
      pipefail ? `set -o pipefail\n${script}` : script,
      variant,
      start,
      filtered,
      by,
    );
    return;
  }
  // Without -c or -s the first operand is a script file: stdin is its data. With -s the
  // operands are positional parameters and stdin is the script.
  if (operand !== undefined && !readsStdin) return;
  // A heredoc or here-string on the shell replaces the pipe as its stdin.
  const script =
    stdinText(walker.source, stmt) ?? walker.piped.get(stmt) ?? null;
  if (script !== null)
    yield* nested(walker, script, variant, start, filtered, by);
}
