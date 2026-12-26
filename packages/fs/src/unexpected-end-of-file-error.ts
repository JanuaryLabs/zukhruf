import { errors } from './errors.ts';

/** The file has fewer bytes than the range names. */
export class UnexpectedEndOfFileError extends Error {
  override readonly name = 'UnexpectedEndOfFileError';
  static {
    errors.brandOperational(this, 'UnexpectedEndOfFileError');
  }
  /** The name of the file that the reader was given. */
  readonly path: string;

  /** `available` is how many bytes of the range, from `start`, the file has. */
  constructor(
    path: string,
    range: {
      readonly start: number;
      readonly end: number;
      readonly available: number;
    },
  ) {
    // An empty range lacks bytes only when it starts past the byteLength of the
    // reader, which can be less than the size of the file.
    super(
      range.start === range.end
        ? `${path} gave no bytes at ${range.start}: the range starts past the end that the reader was given, so if the file was cut, get the whole file again`
        : `${path} gave ${range.available} of the ${range.end - range.start} bytes at ${range.start}: the file ends there, so get the whole file again`,
    );
    this.path = path;
  }
}
