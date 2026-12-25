import { errors } from './errors.ts';

/**
 * A complete line of a journal is not an entry: it is not JSON, or the parse
 * function of the journal refused it (ADR 0001). The identity of the work and
 * the shape of its entries go in the path, so such a line is damage. Repair
 * the line, or remove the journal, which loses every entry in it, to start the
 * work again.
 */
export class CorruptJournalError extends Error {
  override readonly name = 'CorruptJournalError';
  static {
    errors.brandOperational(this, 'CorruptJournalError');
  }
  /** The file of the journal. */
  readonly path: string;
  /** The number of the line, from 1. */
  readonly line: number;

  /** `cause` is the error of `JSON.parse` or of the parse function. */
  constructor(path: string, line: number, options: { cause: unknown }) {
    super(`${path}:${line} is not an entry of the journal`, options);
    this.path = path;
    this.line = line;
  }
}
