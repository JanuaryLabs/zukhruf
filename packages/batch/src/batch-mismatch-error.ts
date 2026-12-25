import { errors } from './errors.ts';

// The saved batches were started for other requests than the ones sent now, or
// on a route that the sending does not have, so their results would answer
// the wrong requests. One of them may still run, so the file is still needed.
export class BatchMismatchError extends Error {
  override readonly name = 'BatchMismatchError';

  static {
    errors.brandOperational(this, 'BatchMismatchError');
  }

  readonly path: string;

  constructor(path: string) {
    super(
      `${path} holds a batch that was started for other requests or on another route, and that may still run and cost money. To get its results, send the requests and routes that it was started with. To send these requests, give another path. Delete the file only when no batch in it runs and you do not need its results.`,
    );
    this.path = path;
  }
}
