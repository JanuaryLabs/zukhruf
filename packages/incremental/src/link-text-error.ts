import { errors } from './errors.ts';

// A link whose text is not UTF-8. Nothing throws this error since #10574: a
// prune follows such a link by its bytes. The export waits for the owner's word
// (#10686).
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
