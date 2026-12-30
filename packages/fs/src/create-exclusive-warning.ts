import { errors } from './errors.ts';

/** `createExclusive` has its answer, and the removal of its draft failed. The draft stays. */
export class CreateExclusiveWarning extends Error {
  override readonly name = 'CreateExclusiveWarning';
  static {
    errors.brand(this, 'CreateExclusiveWarning');
  }
  readonly code = 'ZUKHRUF_FS_DRAFT_REMOVE_FAILED';
  readonly detail: string;

  constructor(failure: unknown, { draft }: { draft: string }) {
    super(
      `The removal of the draft failed, and the draft stays: ${Error.isError(failure) ? failure.message : String(failure)}`,
      { cause: failure },
    );
    this.detail = `draft: ${draft}`;
  }
}
