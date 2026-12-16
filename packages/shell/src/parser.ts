import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  ErrorCode,
  type File,
  LangVariant,
  ParseError,
  type Processor,
  ShSyntaxError,
  processor as firstProcessor,
  getProcessor,
} from 'sh-syntax/sync';

import { ShellSyntaxError } from './shell-syntax-error.ts';
import type { ShellVariant } from './shell-variant.ts';

const LANGUAGES: Record<ShellVariant, LangVariant> = {
  bash: LangVariant.LangBash,
  posix: LangVariant.LangPOSIX,
  mksh: LangVariant.LangMirBSDKorn,
  zsh: LangVariant.LangZsh,
};

// One Go runtime of sh-syntax serves the parses. A throw from inside it, such as a stack
// overflow in its allocator, can stop it in the middle of its own work, and a later parse
// on it then fails as well ("memory access out of bounds", "Invalid DataView length 4")
// or ends it ("fatal error: bad sweepgen in refill"). Such a throw drops the runtime, and
// the next parse starts a new one. A ParseError or ShSyntaxError is the runtime's answer,
// which leaves it whole.
const startRuntime = (): Processor =>
  getProcessor(
    readFileSync(fileURLToPath(import.meta.resolve('sh-syntax/main.wasm'))),
  );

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

class ShellParser {
  // The runtime of the next parse: the one the last parse ran on, or a new one.
  #next: () => Processor = () => firstProcessor;

  parse(text: string, variant: ShellVariant): File {
    const processor = this.#next();
    this.#next = () => processor;
    try {
      return processor(text, { variant: LANGUAGES[variant] });
    } catch (error) {
      if (!(error instanceof ParseError || error instanceof ShSyntaxError)) {
        this.#next = startRuntime;
        throw error;
      }
      throw syntaxError(text, variant, error) ?? error;
    }
  }
}

/** Parses each text of the package: the line, and each script that the walk reads. */
export const parser = new ShellParser();
