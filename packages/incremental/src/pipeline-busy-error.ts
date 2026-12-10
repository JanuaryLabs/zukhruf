// Another run holds the file lock of the pipeline. The host decides whether
// to call again: the other run makes the same outputs.
export class PipelineBusyError extends Error {
  readonly lock: string;

  constructor(lock: string) {
    super(`Another run holds the file lock ${lock}`);
    this.name = 'PipelineBusyError';
    this.lock = lock;
  }
}
