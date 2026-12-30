import { errors } from './errors.ts';
import type { StageFailedError } from './stage-failed-error.ts';

// The end of a `keep-going` run in which a stage failed. It is not marked
// as operational: its members decide what `report` gives (ADR 0014).
export class StagesFailedError extends AggregateError {
  override readonly name = 'StagesFailedError';
  static {
    errors.brand(this, 'StagesFailedError');
  }
  /** Each failure, in run order. */
  // `declare`: a field would replace the list that AggregateError sets.
  declare errors: [StageFailedError, ...StageFailedError[]];

  constructor(errors: readonly [StageFailedError, ...StageFailedError[]]) {
    super(
      errors,
      errors.length === 1 ? '1 stage failed' : `${errors.length} stages failed`,
    );
  }
}
