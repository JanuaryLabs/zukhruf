import { errors } from './errors.ts';

// A stage threw, or did not write a declared output. The lock keeps its old
// entry, and the failure policy of the run says which stages still run.
export class StageFailedError extends Error {
  override readonly name = 'StageFailedError';
  static {
    errors.brand(this, 'StageFailedError');
  }
  readonly stage: string;

  constructor(stage: string, options: { readonly cause: unknown }) {
    super(`The stage "${stage}" failed`, options);
    this.stage = stage;
  }
}
