import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import {
  ErrorCode,
  type File,
  LangVariant,
  ParseError,
  type Processor,
  ShSyntaxError,
  getProcessor,
} from 'sh-syntax/sync';

import { type ShellLine, parsedLine } from './shell-line.ts';
import { ShellSyntaxError } from './shell-syntax-error.ts';
import type { ShellVariant } from './shell-variant.ts';

const LANGUAGES: Record<ShellVariant, LangVariant> = {
  bash: LangVariant.LangBash,
  posix: LangVariant.LangPOSIX,
  mksh: LangVariant.LangMirBSDKorn,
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
      reason: place[3]!,
    },
    { cause: error },
  );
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
    return parsedLine(this, text, variant, file);
  }
}
