import { errors } from './errors.ts';

// The lock and the plan name each file by a string, which cannot hold the bytes
// of such a name. A string with U+FFFD in their place names another file, whose
// bytes would then be recorded as those of this one. So the field is not a
// `path`, as in LinkTextError and FileIdentityError: a host cannot open it.
export class DiskNameError extends Error {
  override readonly name = 'DiskNameError';
  static {
    errors.brandOperational(this, 'DiskNameError');
  }
  /** The path for people, with U+FFFD in place of the bytes that are not UTF-8. */
  readonly shown: string;

  constructor(shown: string) {
    super(
      `The path "${shown}" on the disk is not UTF-8, so it cannot be recorded: give each file and folder on it a UTF-8 name, then run again`,
    );
    this.shown = shown;
  }
}
