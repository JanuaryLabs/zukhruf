import { errors } from './errors.ts';

// Node gives U+FFFD for the bytes of a link that are not UTF-8, so the text
// names a file that is not there. A prune that followed it would delete the
// file that the link leads to.
export class LinkTextError extends Error {
  override readonly name = 'LinkTextError';
  static {
    errors.brandOperational(this, 'LinkTextError');
  }
  /** The link. */
  readonly path: string;

  constructor(path: string) {
    super(
      `The text of the link "${path}" is not UTF-8, so a prune cannot tell which files are in use: give what it leads to a UTF-8 name, and make the link again`,
    );
    this.path = path;
  }
}
