import type { StageFailedError } from './stage-failed-error.ts';

// The end of a `keep-going` run in which a stage failed. It has no mark of
// @zukhruf/errors: its members decide what `report` gives (ADR 0014).
export class StagesFailedError extends AggregateError {
  /** Each failure, in run order. */
  // `declare`: a field would replace the list that AggregateError sets.
  declare errors: [StageFailedError, ...StageFailedError[]];

  constructor(errors: readonly [StageFailedError, ...StageFailedError[]]) {
    super(
      errors,
      errors.length === 1 ? '1 stage failed' : `${errors.length} stages failed`,
    );
    this.name = 'StagesFailedError';
  }
}
