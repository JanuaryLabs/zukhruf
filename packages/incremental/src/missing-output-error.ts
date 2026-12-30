import { errors } from './errors.ts';
import type { RelativePath } from './stage.ts';

// The cause of a StageFailedError: a declared output is not there after the
// stage's run.
export class MissingOutputError extends Error {
  override readonly name = 'MissingOutputError';
  static {
    errors.brand(this, 'MissingOutputError');
  }
  readonly path: RelativePath;

  constructor(path: RelativePath) {
    super(`The declared output "${path}" is not there after the run`);
    this.path = path;
  }
}
