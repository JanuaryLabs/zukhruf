// The lock file is not JSON, or not of this package's shape. A person reads
// it, or deletes it: the package never guesses what a broken lock meant.
export class LockFileError extends Error {
  readonly path: string;

  constructor(path: string, problem: string, options?: ErrorOptions) {
    super(`The lock file ${path} ${problem}`, options);
    this.name = 'LockFileError';
    this.path = path;
  }
}
