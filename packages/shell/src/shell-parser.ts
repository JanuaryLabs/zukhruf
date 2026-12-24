import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import {
  BinCmdOperator,
  type BinaryCmd,
  ErrorCode,
  type File,
  type FuncDecl,
  LangVariant,
  ParseError,
  type Processor,
  ShSyntaxError,
  type Stmt,
  getProcessor,
  walk,
} from 'sh-syntax/sync';

import { nth } from './nth.ts';
import { type ShellLine, parsedLine } from './shell-line.ts';
import { ShellSyntaxError } from './shell-syntax-error.ts';
import type { ShellVariant } from './shell-variant.ts';

const LANGUAGES: Record<ShellVariant, LangVariant> = {
  bash: LangVariant.LangBash,
  posix: LangVariant.LangPOSIX,
  zsh: LangVariant.LangZsh,
};

// A language error starts with its place: `1:6: parameter expansion flags are …`.
const PLACE = /^(\d+):(\d+): (.*)$/s;

function syntaxError(
  text: string,
  variant: ShellVariant,
  error: ParseError | ShSyntaxError,
): ShellSyntaxError | null {
  // sh-syntax counts a ParseError's column from 0, mvdan/sh's messages from 1.
  if (error instanceof ParseError && error.pos)
    return new ShellSyntaxError(
      {
        text,
        variant,
        line: error.pos.line,
        column: error.pos.column + 1,
        reason: error.text,
      },
      { cause: error },
    );
  const place = PLACE.exec(error.message);
  if (
    place === null ||
    (!(error instanceof ParseError) && error.code !== ErrorCode.Language)
  )
    return null;
  return new ShellSyntaxError(
    {
      text,
      variant,
      line: Number(place[1]),
      column: Number(place[2]),
      reason: nth(place, 3),
    },
    { cause: error },
  );
}

// A declaration whose body mvdan/sh read as the rest of its and-or list:
// `f() { :; } && echo yes` is one declaration whose body is `{ :; } && echo yes`.
function swallows(
  stmt: Stmt | null,
): stmt is Stmt & { cmd: FuncDecl & { body: Stmt } } {
  return (
    stmt?.cmd?.type === 'FuncDecl' && stmt.cmd.body?.cmd?.type === 'BinaryCmd'
  );
}

const piped = (cmd: BinaryCmd): boolean =>
  cmd.op === BinCmdOperator.Pipe || cmd.op === BinCmdOperator.PipeAll;

// Whether a declaration on the operators of `stmt` swallowed the rest of its list.
function holdsSwallow(stmt: Stmt | null): boolean {
  return (
    swallows(stmt) ||
    (stmt?.cmd?.type === 'BinaryCmd' &&
      (holdsSwallow(stmt.cmd.x) || holdsSwallow(stmt.cmd.y)))
  );
}

// An `&&` or `||` of an and-or list (its BinaryCmd) and the pipeline after it.
interface Link {
  readonly by: BinaryCmd;
  readonly stmt: Stmt;
}

// `stmt` with the declaration in the place of its first statement: the body keeps the
// redirections written after its braces, which bash runs with each call.
function declaredFirst(stmt: Stmt, declaration: FuncDecl): Stmt {
  const { cmd } = stmt;
  if (cmd?.type === 'BinaryCmd' && cmd.x !== null)
    return { ...stmt, cmd: { ...cmd, x: declaredFirst(cmd.x, declaration) } };
  return {
    ...stmt,
    cmd: { ...declaration, body: stmt },
    redirs: [],
    negated: false,
    background: false,
    coprocess: false,
    disown: false,
  };
}

// `stmt` read as a pipeline of bash: a declaration that swallowed the rest of its list
// gives that list's first pipeline, with the declaration in its first place and the `!`
// written before the declaration (bash and zsh negate the pipeline), and the rest of the
// list after it, which a `|` before the declaration does not hold either.
function pipeline(stmt: Stmt): { readonly stmt: Stmt; readonly rest: Link[] } {
  const { cmd } = stmt;
  if (cmd?.type === 'BinaryCmd' && piped(cmd) && cmd.y !== null) {
    const right = pipeline(cmd.y);
    return {
      stmt: { ...stmt, cmd: { ...cmd, y: right.stmt } },
      rest: right.rest,
    };
  }
  if (!swallows(stmt)) return { stmt, rest: [] };
  const [first, ...rest] = andOr(stmt.cmd.body);
  return {
    stmt: { ...declaredFirst(first, stmt.cmd), negated: stmt.negated },
    rest,
  };
}

// The pipelines of the and-or list `stmt` and the operators between them, as bash reads
// them.
function andOr(stmt: Stmt): [Stmt, ...Link[]] {
  const { cmd } = stmt;
  if (
    cmd?.type === 'BinaryCmd' &&
    !piped(cmd) &&
    cmd.x !== null &&
    cmd.y !== null
  ) {
    const right = pipeline(cmd.y);
    return [...andOr(cmd.x), { by: cmd, stmt: right.stmt }, ...right.rest];
  }
  const first = pipeline(stmt);
  return [first.stmt, ...first.rest];
}

// mvdan/sh reads `f() { :; } && echo yes` as one declaration whose body is the whole
// list, and `false && g() { :; } || echo no` as `false && (g || echo no)`. bash declares
// f with `{ :; }` and runs the list with the declaration in its first place, where it
// passes; `&&` and `||` group from the left (bash's grammar). The tree is changed to
// bash's reading as it is parsed, so the line's tree, its scripts' statements and each
// path frame are one tree. The statement keeps what applies to the whole list: its
// redirections, `&`, zsh's `&!` and `&|`.
function declarationsFirst(file: File): void {
  walk(file, (node) => {
    if (node.type !== 'Stmt' || !holdsSwallow(node)) return;
    const [first, ...links] = andOr({
      ...node,
      redirs: [],
      background: false,
      coprocess: false,
      disown: false,
    });
    const list = links.reduce<Stmt>(
      (x, { by, stmt: y }) => ({
        ...x,
        cmd: { ...by, x, y, start: x.start, end: y.end },
        start: x.start,
        end: y.end,
        redirs: [],
        negated: false,
      }),
      first,
    );
    node.cmd = list.cmd;
    node.negated = list.negated;
  });
}

/**
 * mvdan/sh's parser, compiled to WebAssembly, on a Go runtime started from the
 * module that the host gives: the host loads sh-syntax's `main.wasm` from its
 * own files or bundle (ADR 0007). Each line it parses, and each script that
 * the line's walk reads, is parsed here.
 */
export class ShellParser {
  readonly #module: WebAssembly.Module;
  // The runtime of the next parse: the one the last parse ran on, or a new one.
  #next: () => Processor;

  /**
   * Starts a Go runtime from `module`, sh-syntax's `main.wasm` compiled, as
   * `WebAssembly.compile(bytes)` gives it. A module that is not that program
   * throws here.
   */
  constructor(module: WebAssembly.Module) {
    this.#module = module;
    const first = getProcessor(module);
    this.#next = () => first;
  }

  /**
   * A parser from the `main.wasm` of the sh-syntax installed beside this package, read
   * from the disk and compiled, as esbuild-wasm's `initialize()` and web-tree-sitter's
   * `Parser.init()` find their wasm by default. A bundle that ships no
   * `node_modules/sh-syntax` gives its own module to the constructor (ADR 0007).
   */
  static async load(): Promise<ShellParser> {
    return new ShellParser(
      await WebAssembly.compile(
        await readFile(
          fileURLToPath(import.meta.resolve('sh-syntax/main.wasm')),
        ),
      ),
    );
  }

  /**
   * Parses `text` in `variant` with mvdan/sh. A text not in the variant throws
   * `ShellSyntaxError`; any other failure of the parser propagates unchanged
   * (ADR 0005), and the next parse starts a new Go runtime from the same
   * module.
   */
  parse(text: string, variant: ShellVariant): ShellLine {
    const processor = this.#next();
    this.#next = () => processor;
    let file: File;
    try {
      file = processor(text, { variant: LANGUAGES[variant] });
    } catch (error) {
      if (!(error instanceof ParseError || error instanceof ShSyntaxError)) {
        // A throw from inside the runtime, such as a stack overflow in its allocator,
        // can stop it in the middle of its own work, and a later parse on it then fails
        // as well ("memory access out of bounds", "Invalid DataView length 4") or ends
        // it ("fatal error: bad sweepgen in refill"). The new runtime starts at the next
        // parse, not here, where the stack may still be nearly full. A ParseError or
        // ShSyntaxError is the runtime's answer, which leaves it whole.
        this.#next = () => getProcessor(this.#module);
        throw error;
      }
      throw syntaxError(text, variant, error) ?? error;
    }
    declarationsFirst(file);
    return parsedLine(this, text, variant, file);
  }
}
