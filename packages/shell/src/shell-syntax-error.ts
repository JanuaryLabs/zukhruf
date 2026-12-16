import type { ShellVariant } from './shell-variant.ts';

/**
 * The text is not in its shell variant: an unclosed quote, `${(f)x}` in bash,
 * `${!x}` in zsh (ADR 0005). A guard refuses the command; a counter skips the
 * line. Any other failure of the parser propagates unchanged.
 */
export class ShellSyntaxError extends Error {
  /** Tells this error from other errors in a log. */
  override readonly name = 'ShellSyntaxError';
  /** The text that did not parse: the line, or a nested script. */
  readonly text: string;
  /** The language the text was parsed in. */
  readonly variant: ShellVariant;
  /** From 1. */
  readonly line: number;
  /** From 1. */
  readonly column: number;
  /** mvdan/sh's message, without its place: ``reached EOF without closing quote `"` ``. */
  readonly reason: string;

  /** `reason` is mvdan/sh's message; `cause` is the error of sh-syntax. */
  constructor(
    where: {
      readonly text: string;
      readonly variant: ShellVariant;
      readonly line: number;
      readonly column: number;
      readonly reason: string;
    },
    options: { cause: unknown },
  ) {
    super(
      `${where.variant} ${where.line}:${where.column}: ${where.reason}`,
      options,
    );
    this.text = where.text;
    this.variant = where.variant;
    this.line = where.line;
    this.column = where.column;
    this.reason = where.reason;
  }
}
