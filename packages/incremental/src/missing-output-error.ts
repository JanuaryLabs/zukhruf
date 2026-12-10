import type { RelativePath } from './stage.ts';

// The cause of a StageFailedError: a declared output is not there after the
// stage's run.
export class MissingOutputError extends Error {
  readonly path: RelativePath;

  constructor(path: RelativePath) {
    super(`The declared output "${path}" is not there after the run`);
    this.name = 'MissingOutputError';
    this.path = path;
  }
}
