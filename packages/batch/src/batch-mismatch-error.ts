// The saved batch was started for other requests than the ones sent now, so
// its results would answer them. Delete the file to start a new batch.
export class BatchMismatchError extends Error {
  readonly path: string;

  constructor(path: string) {
    super(
      `${path} holds a batch started for other requests; delete it to start a new batch`,
    );
    this.name = 'BatchMismatchError';
    this.path = path;
  }
}
