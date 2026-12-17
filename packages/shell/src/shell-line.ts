import type { File } from 'sh-syntax';

import { loadNpm } from './npm-exec.ts';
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
   * walk: no later script is parsed. The walk is asynchronous only to load npm's
   * option parser on the first npm or npx it reads (ADR 0013).
   */
  async *walk(start: Start): AsyncGenerator<Reached, void, undefined> {
    using steps = walkLine(
      this.#parser,
      this.file,
      this.text,
      this.variant,
      start,
    );
    for (let step = steps.next(); !step.done;) {
      if (step.value.kind === 'npm-load') step = steps.next(await loadNpm());
      else {
        yield step.value;
        step = steps.next();
      }
    }
  }
}
