import { errors } from './errors.ts';

/**
 * A file holds what its reader refuses, such as qrels, a run, scores, or a
 * verdicts or decision file, or the parts of the file do not agree. A reader of
 * a host throws it for data that it refuses. Any other error of a read is a
 * failure to read the file or a mistake in the code.
 */
export class RefusedDataError extends Error {
  override readonly name = 'RefusedDataError';
  static {
    errors.brandOperational(this, 'RefusedDataError');
  }

  /**
   * `reason` says what the reader refuses and what it takes. `where` is the
   * place of it, such as `line 3`, when the reader knows one.
   */
  constructor(
    reason: string,
    { where, ...options }: ErrorOptions & { readonly where?: string } = {},
  ) {
    super(where === undefined ? reason : `${where}: ${reason}`, options);
  }
}
