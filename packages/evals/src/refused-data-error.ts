import { errors } from './errors.ts';

/**
 * A file holds what its reader refuses, such as a file of a test collection, a
 * run, scores, a verdicts or decision file or a dataset card, or the parts read
 * from the files do not agree. A `Layout` or a `QueryFormat` of a host throws
 * it for data that it refuses. Any other error of a read is a failure to read
 * the file or a mistake in the code.
 */
export class RefusedDataError extends Error {
  override readonly name = 'RefusedDataError';
  static {
    errors.brandOperational(this, 'RefusedDataError');
  }
}
