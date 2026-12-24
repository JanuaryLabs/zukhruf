import { errors } from './errors.ts';

// Another run or prune holds the file lock of the pipeline. The host decides
// whether to call again.
export class PipelineBusyError extends Error {
  override readonly name = 'PipelineBusyError';
  static {
    errors.brandOperational(this, 'PipelineBusyError');
  }
  readonly lock: string;

  constructor(lock: string) {
    super(
      `Another run or prune holds the file lock ${lock}: wait until it ends, then run again`,
    );
    this.lock = lock;
  }
}
