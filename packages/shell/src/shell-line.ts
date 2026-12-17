import type { File } from 'sh-syntax';

import type { Reached, Start } from './reached.ts';
import type { ShellParser } from './shell-parser.ts';
import type { ShellVariant } from './shell-variant.ts';
import { walkLine } from './walk.ts';

// ShellParser builds each line through the bridge, which the class fills in its static
// block, so a host cannot make a line whose tree is not its text's.
const bridge: {
  line: (
    parser: ShellParser,
    text: string,
    variant: ShellVariant,
    file: File,
  ) => ShellLine;
} = {
  line: () => {
    throw new Error('shell: the ShellLine class has not loaded');
  },
};

/** The line of a text that `parser` parsed into `file`. Not exported from the package. */
export function parsedLine(
  parser: ShellParser,
  text: string,
  variant: ShellVariant,
  file: File,
): ShellLine {
  return bridge.line(parser, text, variant, file);
}

/** One command line, parsed in one shell variant by `ShellParser.parse`. */
export class ShellLine {
  /** The line as the host gave it. */
  readonly text: string;
  /** The language the line was parsed in. */
  readonly variant: ShellVariant;
  /**
   * mvdan/sh's tree of the line, through sh-syntax, as bash reads it: mvdan/sh reads
   * `f() { :; } && next` as a declaration whose body is `{ :; } && next`, and the tree
   * holds the `&&` list with the declaration as its first statement.
   */
  readonly file: File;
  // Parses each script that the walk reads.
  readonly #parser: ShellParser;

  static {
    bridge.line = (parser, text, variant, file) =>
      new ShellLine(parser, text, variant, file);
  }

  private constructor(
    parser: ShellParser,
    text: string,
    variant: ShellVariant,
    file: File,
  ) {
    this.#parser = parser;
    this.text = text;
    this.variant = variant;
    this.file = file;
  }

  /**
   * Yields each script and each simple command in the order the shell runs
   * them, and each script it runs that the walk does not read. A nested script
   * is parsed by the parser of the line; one not in its variant throws
   * `ShellSyntaxError` at the item where the walk meets it. `break` stops the
   * walk: no later script is parsed.
   */
  walk(start: Start): Generator<Reached, void, undefined> {
    return walkLine(this.#parser, this.file, this.text, this.variant, start);
  }
}
