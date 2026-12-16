import type { File } from 'sh-syntax';

import { parser } from './parser.ts';
import type { Reached, Start } from './reached.ts';
import type { ShellVariant } from './shell-variant.ts';
import { walkLine } from './walk.ts';

/** One command line, parsed in one shell variant. */
export class ShellLine {
  /** The line as the host gave it. */
  readonly text: string;
  /** The language the line was parsed in. */
  readonly variant: ShellVariant;
  /** mvdan/sh's tree of the line, through sh-syntax. */
  readonly file: File;

  private constructor(text: string, variant: ShellVariant, file: File) {
    this.text = text;
    this.variant = variant;
    this.file = file;
  }

  /**
   * Parses `text` in `variant` with mvdan/sh. A text not in the variant throws
   * `ShellSyntaxError`; any other failure of the parser propagates unchanged
   * (ADR 0005).
   */
  static parse(text: string, variant: ShellVariant): ShellLine {
    return new ShellLine(text, variant, parser.parse(text, variant));
  }

  /**
   * Yields each script and each simple command in the order the shell runs
   * them, and each script it runs that the walk does not read. A nested script
   * not in its variant throws `ShellSyntaxError` at the item where the walk
   * meets it. `break` stops the walk: no later script is parsed.
   */
  walk(start: Start): Generator<Reached, void, undefined> {
    return walkLine(this.file, this.text, this.variant, start);
  }
}
