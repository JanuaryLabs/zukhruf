import { errors } from './errors.ts';

/** The disposal of a `PendingFile` could not remove its draft. The draft stays. */
export class PendingFileWarning extends Error {
  override readonly name = 'PendingFileWarning';
  static {
    errors.brand(this, 'PendingFileWarning');
  }
  readonly code = 'ZUKHRUF_FS_PENDING_FILE_REMOVE_FAILED';
  readonly detail: string;

  constructor(failure: unknown, { draft }: { draft: string }) {
    super(
      `The removal of the draft failed, and the draft stays: ${Error.isError(failure) ? failure.message : String(failure)}`,
      { cause: failure },
    );
    this.detail = `draft: ${draft}`;
  }
}
