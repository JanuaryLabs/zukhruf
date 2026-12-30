import { errors } from './errors.ts';

// The constructor of a Pipeline got a list of stages that cannot be ordered.
// It names every problem of the list at once, so one fix round fixes them all.
export class InvalidPipelineError extends Error {
  override readonly name = 'InvalidPipelineError';
  static {
    errors.brand(this, 'InvalidPipelineError');
  }
  readonly problems: readonly string[];

  constructor(problems: readonly string[]) {
    super(
      [
        'The stages cannot form a pipeline:',
        ...problems.map((problem) => `- ${problem}`),
      ].join('\n'),
    );
    this.problems = problems;
  }
}
